// Origin, in shape: sbe-reference/botoscope-engine/app.js bootstrap and its
// SIGTERM/SIGINT/SIGQUIT handling (ADAPT, via core/shutdown.js)
//
// The worker process. Same codebase as the web process, different entry point:
// everything slow, everything that talks to Shopify, everything that can be
// retried happens here, and the web side only enqueues
// (ARCHITECTURE, section 2).
//
// Stage 0 runs one queue, `webhook`. The sync and write queues arrive at stages
// 1 and 3; they mount the same way.
//
// Redis connections are not shared with the producer side: BullMQ requires
// maxRetriesPerRequest null on a Worker's connection, and core/redis.js keeps
// the two clients apart (DECISIONS S-13).

import {pathToFileURL} from 'node:url';

import {Worker, QueueEvents} from 'bullmq';

import {getConfig} from './config.js';
import {getLogger} from './core/log.js';
import {Hooks} from './core/hooks.js';
import {getBusinessConfig, billingEnabled} from './core/points/business.js';
import {loadCoreTools} from './core/tools/registry.js';
import {registerShutdown} from './core/shutdown.js';
import {getConsumerClient, closeRedis} from './core/redis.js';
import {closePools} from './core/db/pool.js';
import {assertDatabaseServers} from './core/db/server-checks.js';
import {closeQueues, QUEUE_WEBHOOK, QUEUE_SYNC, QUEUE_WRITE, QUEUE_PREVIEW} from './core/queue.js';
import {createPreviewProcessor} from './workers/preview.js';
import {loadExtensions} from './core/extensions/loader.js';
import {createWebhookProcessor} from './workers/webhook.js';
import {createSyncProcessor, registerReconcileSchedule, RECONCILE_EVERY_MS} from './workers/sync.js';
import {createWriteProcessor, registerWriteSweepSchedule, SWEEP_EVERY_MS} from './workers/write.js';
import {getShopifyApi} from './connectors/shopify/api.js';
import {createAuth} from './connectors/shopify/auth.js';
import {createGraphqlClient} from './connectors/shopify/graphql.js';
import {createPartnerClient} from './connectors/shopify/partner.js';
import {createPartnerLimiter} from './connectors/shopify/partner-limit.js';
import {createPlanCheck} from './core/points/plan-check.js';
import {requestMoment} from './core/db/points.js';
import {createPlanJobs, registerPlanSchedules, registerPlanTriggers} from './workers/plan.js';
import {getProducerClient} from './core/redis.js';
import {rememberBudget} from './core/operations/budget.js';

// One webhook at a time per process: ~38 jobs/s on a normal processor
// (PERF.md 9.3). Raising it waits for a decision after Q-039 - a write and a
// delete of one product running at once is what Q-039 was about (D-087).
export const WEBHOOK_CONCURRENCY = 1;

export function createWebhookWorker({config, log, hooks}) {
  const worker = new Worker(
    QUEUE_WEBHOOK,
    createWebhookProcessor({config, log, hooks}),
    {
      connection: getConsumerClient(config),
      prefix: config.redis.queuePrefix,
      concurrency: WEBHOOK_CONCURRENCY,
    }
  );

  worker.on('failed', (job, error) => {
    log.error('Webhook job failed', {
      job: job?.name ?? null,
      attempts: job?.attemptsMade ?? null,
      error,
    });
  });

  worker.on('error', (error) => {
    // Connection-level trouble, not a job failing. Worth seeing on its own.
    log.error('Webhook worker error', {error});
  });

  return worker;
}

// Sync jobs at once in this process: SYNC_CONCURRENCY, 1 unless the
// environment says otherwise (config.js, D-087). A full sync is mostly waiting,
// but the waiting holds a slot for ~40 s; one slot reconciles ~2 080 shops an
// hour (PERF.md 9.7).

// A dropped duplicate is not an error - it is the mechanism working - but it
// is worth being able to see. "The shop asked for a sync and nothing happened"
// has exactly two explanations, and this is one of them.
//
// QueueEvents is its own class with its own connection because it reads the
// queue's event stream; there is no way to hear this on the Worker.
export function createSyncQueueEvents({config, log}) {
  const events = new QueueEvents(QUEUE_SYNC, {
    connection: getConsumerClient(config),
    prefix: config.redis.queuePrefix,
  });

  // Full syncs, re-fetches and reconciliations all deduplicate; the id says
  // which kind and which shop (full_sync-<id>, refetch-<id>-<product>,
  // reconcile-<id>).
  events.on('deduplicated', ({jobId, deduplicationId}) => {
    log.debug('Sync request dropped: an identical one is already queued', {
      deduplicationId,
      runningJobId: jobId,
    });
  });

  return events;
}

export function createSyncWorker({config, log, hooks, client, redis, planJobs = null}) {
  const worker = new Worker(
    QUEUE_SYNC,
    createSyncProcessor({config, log, hooks, client, redis, planJobs}),
    {
      connection: getConsumerClient(config),
      prefix: config.redis.queuePrefix,
      concurrency: config.queues.syncConcurrency,
      // NOT because a long job stalls on its own - it does not. A worker
      // renews the job lock while the processor runs, and a job is declared
      // stalled only when that renewal fails: a dead process, or an event loop
      // blocked for longer than this (BullMQ, Stalled Jobs). This is headroom
      // for a rare long synchronous pause, and the real protection is that the
      // sync yields between batches (I-030).
      lockDuration: 120_000,
    }
  );

  worker.on('failed', (job, error) => {
    log.error('Sync job failed', {
      job: job?.name ?? null,
      shop: job?.data?.shopDomain ?? null,
      attempts: job?.attemptsMade ?? null,
      error,
    });
  });

  worker.on('error', (error) => {
    log.error('Sync worker error', {error});
  });

  // A stalled job is a job BullMQ has given to somebody else because this
  // process stopped renewing its lock - a dead process, or an event loop
  // blocked longer than lockDuration. It means the same sync may now be
  // running twice, which is the one thing the shop lock has to survive, so it
  // is logged at error level rather than left to be inferred from a duplicate
  // run in the journal.
  worker.on('stalled', (jobId) => {
    log.error('Sync job stalled: it may now be running in two places', {jobId});
  });

  return worker;
}

// Write jobs at once in this process: WRITE_CONCURRENCY, 8 unless the
// environment says otherwise (config.js, D-087). A shop has one write job
// (I-100), so this is how many shops write at once. A batch holds a database
// connection ~3% of its time (S-64); eight jobs, plus sync and webhook, fit
// the pool of 20 even at two connections each.
export function createWriteWorker({config, log, hooks, client, redis}) {
  const worker = new Worker(
    QUEUE_WRITE,
    createWriteProcessor({config, log, hooks, client, redis}),
    {
      connection: getConsumerClient(config),
      prefix: config.redis.queuePrefix,
      concurrency: config.queues.writeConcurrency,
    }
  );

  worker.on('failed', (job, error) => {
    log.error('Write job failed', {
      job: job?.name ?? null,
      shop: job?.data?.shopDomain ?? null,
      batchId: job?.data?.batchId ?? null,
      attempts: job?.attemptsMade ?? null,
      error,
    });
  });

  worker.on('error', (error) => {
    log.error('Write worker error', {error});
  });

  // A stalled write job may be running in two places. The shop lock keeps
  // the two from writing at once, and an edit left `sending` is settled by
  // reading (D-048), but it is worth seeing.
  worker.on('stalled', (jobId) => {
    log.error('Write job stalled: it may now be running in two places', {jobId});
  });

  return worker;
}

// Large previews (D-128): PREVIEW_CONCURRENCY at once, 2 unless the
// environment says otherwise. Reading only; a stalled build starts again from
// nothing (workers/preview.js), so a stall is a warning, not two writers.
export function createPreviewWorker({config, log, hooks}) {
  const worker = new Worker(
    QUEUE_PREVIEW,
    createPreviewProcessor({config, log, hooks}),
    {
      connection: getConsumerClient(config),
      prefix: config.redis.queuePrefix,
      concurrency: config.queues.previewConcurrency,
    }
  );
  worker.on('failed', (job, error) => {
    log.error('Preview job failed', {job: job?.name ?? null, shopId: job?.data?.shopId ?? null, draftId: job?.data?.draftId ?? null, error});
  });
  worker.on('error', (error) => {
    log.error('Preview worker error', {error});
  });
  worker.on('stalled', (jobId) => {
    log.warn('Preview job stalled: it starts again from nothing', {jobId});
  });
  return worker;
}

async function main() {
  const config = getConfig();
  // Named: the log file is logs/worker-<day>.log (D-076).
  const log = getLogger(config, {processName: 'worker'});

  // As in the web process: a wrong config/business.json stops the start
  // (AUTOPILOT §4).
  const business = getBusinessConfig({tools: loadCoreTools()});
  log.info('Business settings read', {plans: Object.keys(business.plans.handles), default: business.plans.default});

  // As in the web process: a database server that would refuse this code's
  // transactions stops the start (DECISIONS D-072).
  await assertDatabaseServers(config, {log});

  const hooks = new Hooks({log});

  // Extensions are loaded here too, so an action listener fires whether the
  // event came from a request or from a job. Registration is per process, and
  // the worker is a second process.
  await loadExtensions({config, log, hooks});

  // After app/uninstalled - a direct check of the shop's plan (stage 7, step
  // 4c): registered before the webhook worker takes its first job.
  // BILLING - off in the open edition (D-129): no plan is asked after it.
  if (billingEnabled()) registerPlanTriggers({config, hooks, log});

  const webhookWorker = createWebhookWorker({config, log, hooks});

  // The sync side needs a way to talk to Shopify. It is built here, once, so
  // every job shares one throttle budget per shop rather than each starting
  // from a blank picture of the bucket.
  const shopify = getShopifyApi(config, log);
  const auth = createAuth({config, log, shopify, hooks});
  // The bucket after each answer is kept for the preview's time estimate:
  // the web process never asks Shopify for it (operations/budget.js).
  const client = createGraphqlClient({
    config,
    log,
    auth,
    onBudget: (shop, budget) => rememberBudget(getProducerClient(config), config, shop.id, budget),
  });
  // The plan of a shop (stage 7, step 4c): the Partner API, its one limiter
  // shared with web, and the direct check - for the jobs of the queue sync.
  const partner = createPartnerClient({
    config,
    limiter: createPartnerLimiter({config, redis: getProducerClient(config)}),
    moment: () => requestMoment(config),
  });
  const planCheck = createPlanCheck({config, log, client, partner, redis: getProducerClient(config)});
  const syncWorker = createSyncWorker({
    config,
    log,
    hooks,
    client,
    redis: getProducerClient(config),
    // BILLING - off in the open edition (D-129): no jobs of plans.
    planJobs: billingEnabled() ? createPlanJobs({config, log, planCheck, partner}) : null,
  });
  const syncEvents = createSyncQueueEvents({config, log});

  // Edits to Shopify (stage 3), on the same client: the throttle budget of a
  // shop is one budget, whoever spends it.
  const writeWorker = createWriteWorker({
    config,
    log,
    hooks,
    client,
    redis: getProducerClient(config),
  });

  const previewWorker = createPreviewWorker({config, log, hooks});

  // The hourly reconciliation (D-051) and the write sweep (D-066, item 3).
  // Upserts: every worker start - and every worker, when there are several -
  // lands on the same single schedule.
  await registerReconcileSchedule(config);
  await registerWriteSweepSchedule(config);
  // The daily round of plans, and the feed of the Partner API while it is
  // configured (stage 7, step 4c).
  await registerPlanSchedules(config, {configured: partner.configured, billing: billingEnabled()});
  log.info('Billing', {enabled: billingEnabled(), partnerApi: partner.configured});

  log.info('Worker started', {
    queues: [QUEUE_WEBHOOK, QUEUE_SYNC, QUEUE_WRITE, QUEUE_PREVIEW],
    concurrency: {
      [QUEUE_WEBHOOK]: WEBHOOK_CONCURRENCY,
      [QUEUE_SYNC]: config.queues.syncConcurrency,
      [QUEUE_WRITE]: config.queues.writeConcurrency,
      [QUEUE_PREVIEW]: config.queues.previewConcurrency,
    },
    dbPoolMax: config.db.pool.max,
    reconcileEveryMs: RECONCILE_EVERY_MS,
    writeSweepEveryMs: SWEEP_EVERY_MS,
    env: config.env,
    accessRights: config.access.mode,
  });
  // An emergency rollback, never a mode to run in (D-114 item 4): said loudly.
  if (config.access.mode === 'open') log.warn('ACCESS_RIGHTS=open: the authors of operations are not checked');

  registerShutdown({
    log,
    tasks: {
      // The workers close first and wait for the job in flight, so a deploy
      // does not cut a half-applied change in two.
      webhookWorker: () => webhookWorker.close(),
      syncWorker: () => syncWorker.close(),
      writeWorker: () => writeWorker.close(),
      previewWorker: () => previewWorker.close(),
      syncEvents: () => syncEvents.close(),
      queues: closeQueues,
      database: closePools,
      redis: closeRedis,
    },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    // A wrong config/business.json is the owner's to fix: its words, not a stack.
    process.stderr.write(`${error.name === 'BusinessConfigError' ? error.message : (error.stack ?? error.message)}\n`);
    process.exit(1);
  });
}
