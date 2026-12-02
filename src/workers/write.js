// The write queue (stage 3; PLAN, stage 3, task 3; ARCHITECTURE, section 8).
//
// Two kinds of job. `write_batch` - one per SHOP (I-100, D-086): queued by the
// edit API (api-changes.js) with the batch it was made for, and deduplicated
// per shop - while the shop's job waits, a new edit adds nothing, the waiting
// job will find its batch; while the job runs, a new edit leaves exactly one
// follow-up. `write_sweep` - once a minute, queues the job of a shop that has
// batches waiting longer than that and no job (D-066, item 3).
//
// A shop's job writes its batches in turns (I-100, D-086): the shop's open
// batches oldest first - the order the edits were made in (D-064), whichever
// batch the job was queued for - under one lock, until a quota of
// DRAIN_QUOTA_MS or DRAIN_QUOTA_BATCHES. Then it lets the lock go and, if
// batches are left, puts itself at the end of the queue: other shops' edits
// wait for one quota, not for a busy shop's whole stream. Before I-100 there
// was one job per batch, and the next job met the busy lock and came back two
// seconds later - 100 edits in a row went out at 0.58 a second while a batch
// takes 0.74 s (S-63).
//
// For each batch, in order:
//   1. The shop guard, as for a sync: needs_reauth defers the job (D-033). A
//      shop that is not active has its open edits failed - a reinstall must
//      not send edits made before the uninstall - and the job ends `ignored`
//      (ARCHITECTURE, section 9). In development the Diagnostics page's pause
//      holds the job in the queue until it is turned off (D-069).
//   2. The shop's write lock, lock:write:<shop_id>, with a heartbeat: one
//      writer per shop (section 8, step 6). Taken - only a follow-up of a
//      running job meets it - the job comes back in two seconds (I-089).
//   3. The batch starts (running, started_at), and each open edit is settled
//      against the edit ahead of it (D-064): one behind an edit still under
//      way waits, and the job comes back for it.
//   4. D-048, in this order: the edit goes to `sending`; what Shopify holds is
//      read (compare-and-set, section 8, step 7); then -
//      - Shopify already holds the new value: applied, nothing sent. That is
//        also how an edit left `sending` by a crash is settled when its
//        mutation did go through;
//      - Shopify holds what the edit expects: it is sent;
//      - anything else: a conflict, with what Shopify holds.
//   5. The mutations. Each edit's status is written as its answer comes. An
//      answer that may or may not have run leaves the edit `sending`, and the
//      job fails the attempt: the next one reads again (step 4).
//   6. The mirror is written from each answer - the product as the mutation
//      returned it, by the path every authoritative read takes (I-089).
//   7. change.applied or change.failed for each edit - failed for a conflict
//      too (HOOKS, section 2) - and the batch settles.
//
// Mass operations (stage 5, step 4; D-094). When no edit of a cell is left,
// the turn writes one portion of the shop's running operation (runPortion):
// the next products with rows to send, as many as fit into a turn at the
// operation's pace (core/operations/portion.js). Before each portion, the stop
// and the check of access; then the compare and set of steps 3-4, the same
// as an edit's (D-048), and the mutations - one per product, the light answer,
// up to 16 in flight above the floor of the shop's bucket
// (connectors/shopify/writer.js, sendPortion) - their answers into the journal
// and the mirror one at a time, on one connection (I-105). With rows left the
// job goes to the end of the queue, as at the quota: an edit of a cell waits
// for one portion at most, and so does another shop's. The operation over,
// its queue moves on (core/operations/queue.js, dispatch).

import {getQueue, QUEUE_WRITE} from '../core/queue.js';
import {withLock, startLockHeartbeat, LockBusyError, LockLostError, keys} from '../core/redis.js';
import {createTenantContext, dbDateTime, OPERATION_KIND, ROLLBACK_KIND} from '../core/db/tenant.js';
import {releaseStaleReserves} from '../core/db/points.js';
import {settleOverReserves} from '../core/points/settle.js';
import {readJson} from '../core/db/json.js';
import {loadCoreFields} from '../core/fields/registry.js';
import {sameFieldValue} from '../core/fields/validate.js';
import {expectedValue} from '../core/changes/journal.js';
import * as coreRepo from '../core/db/core-repo.js';
import * as shopifyWriter from '../connectors/shopify/writer.js';
import {SEND_OUTCOME, MAX_IN_FLIGHT} from '../connectors/shopify/writer.js';
import {portionSize, smoothed} from '../core/operations/portion.js';
import {TokenRefreshUnavailableError} from '../connectors/shopify/auth.js';
import {productRowFromNode, variantRowFromNode, applyVariantAggregates, toDbDateTime} from '../connectors/shopify/mapper.js';
import {buildToolRegistry, CORE_TOOLS} from '../core/tools/registry.js';
import {checkAccess, actorSubject, AccessDeniedError, SHOP_REFUSALS} from '../core/access/check.js';
import {rightsOf} from '../core/access/rights.js';
import {requireUsableShop, shopAcceptsCatalogueEvents, DelayedError, REFRESH_RETRY_MS} from './shop-guard.js';
import {dispatch as dispatchOperations} from '../core/operations/queue.js';
import {enqueueProductRefetch} from './sync.js';

export const WRITE_JOB = Object.freeze({BATCH: 'write_batch', SWEEP: 'write_sweep'});

export const LOCK_TTL_MS = 30_000;
export const LOCK_HEARTBEAT_MS = 10_000;

// How soon a job comes back when another batch of the shop holds the lock, or
// when its edit waits behind one still under way (I-089).
export const LOCK_RETRY_MS = 2_000;
export const WAIT_RETRY_MS = 2_000;

// A shop with a batch unfinished this long and no job gets its job queued
// again (D-066, item 3); the sweep runs as often.
export const SWEEP_AFTER_MS = 60_000;
export const SWEEP_EVERY_MS = 60_000;
export const SWEEP_SCHEDULER_ID = 'write-sweep';
// Batches one sweep takes from one shop; the rest wait for the next minute.
export const SWEEP_LIMIT = 500;

// The switch on the Diagnostics page that holds every write of the shop, so
// that a conflict can be staged by hand: an edit in the table, the same field
// changed in the admin, the switch off (D-064, item 3.4; D-069). Development
// only, as the pause of the product webhooks is (D-045).
export const WRITES_PAUSED_KEY = 'write.paused';

// How soon a held job looks again.
export const PAUSE_RETRY_MS = 2_000;

// Checked here, where it acts, and only in development: a value that somehow
// reached a production database must hold nothing (D-045). The bar asks the
// same (api-operations.js): an operation held by it says so (07.10, 12:57).
export async function writesPaused(config, ctx) {
  if (!config.isDevelopment) return false;
  return (await ctx.repo.options.get(WRITES_PAUSED_KEY, false)) === true;
}

// An edit Shopify may or may not have taken: it stays `sending`, and the job
// fails this attempt so that the next one settles it by reading (D-048).
export class WriteOutcomeUnknownError extends Error {
  constructor(batchId, count) {
    super(`Batch ${batchId}: ${count} edit(s) sent without a clear answer; settled by reading on the next attempt`);
    this.name = 'WriteOutcomeUnknownError';
    this.batchId = batchId;
  }
}

// No ':' in it: BullMQ refuses one in a custom id (TROUBLESHOOTING item18).
export function writeDeduplicationId(shopId) {
  return `write-${shopId}`;
}

// Queues the shop's write job (I-100). keepLastIfActive, as for the product
// re-fetch (workers/sync.js): queued while the shop's job RUNS, it becomes
// exactly one follow-up - the running job may have looked at the open batches
// a moment before this one was made; queued while a job merely waits or is
// put off, it is dropped - that job will find the batch. `batchId` is the
// batch the job was queued for: named in its lines and its answer.
export async function enqueueWrite(config, {shopId, shopDomain, batchId = null}, queue = null) {
  const target = queue ?? getQueue(config, QUEUE_WRITE);
  return target.add(
    WRITE_JOB.BATCH,
    {shopId, shopDomain, batchId},
    {deduplication: {id: writeDeduplicationId(shopId), keepLastIfActive: true}}
  );
}

// The once-a-minute sweep. A job scheduler keeps exactly one delayed tick in
// the queue and is an upsert, so every worker start may call it.
export async function registerWriteSweepSchedule(config, queue = null) {
  const target = queue ?? getQueue(config, QUEUE_WRITE);
  return target.upsertJobScheduler(
    SWEEP_SCHEDULER_ID,
    {every: SWEEP_EVERY_MS},
    {name: WRITE_JOB.SWEEP, data: {}}
  );
}

// Whether the shop has a write job that has not finished - waiting, active, or
// put off. Deduplication keeps the key only while the job is unfinished
// (I-036).
async function hasOpenJob(queue, shopId) {
  const jobId = await queue.getDeduplicationJobId(writeDeduplicationId(shopId));
  if (!jobId) return false;
  const job = await queue.getJob(jobId);
  const state = job ? await job.getState() : null;
  return Boolean(state) && state !== 'completed' && state !== 'failed' && state !== 'unknown';
}

const OPEN = new Set(['pending', 'sending']);

// A write job longer than this says so at warn, not info (D-078, item4). The
// usual write takes 1.1-1.3 s (S-55, S-59); edits 133 and 15 took 8.3 and
// 7.9 s, and nobody saw it until the journal was read by hand.
export const SLOW_WRITE_MS = 3_000;

// The steps of a run the summary line times, in the order they happen.
const WRITE_STEPS = Object.freeze(['prepare', 'read', 'mutation', 'journal', 'hooks', 'mirror', 'settle']);
const emptyTiming = () => Object.fromEntries(WRITE_STEPS.map((step) => [step, 0]));

// A shop's turn (I-100, D-086): the job writes the shop's open batches until
// one of the two is reached, then lets the lock go and, with batches left,
// goes to the end of the queue. A batch takes ~0.74 s (S-63), so 5 s is six or
// seven of them; ten caps a turn of batches that settle without a mutation.
// Another shop's edit waits at most one turn per shop ahead of it for a free
// writer - not a busy shop's whole stream.
export const DRAIN_QUOTA_MS = 5_000;
export const DRAIN_QUOTA_BATCHES = 10;

// A portion of a mass operation is sized to take a turn, DRAIN_QUOTA_MS; one
// that took twice that says so at warn.
export const SLOW_PORTION_MS = 2 * DRAIN_QUOTA_MS;

export function createWriteProcessor({
  config,
  log,
  hooks = null,
  client,
  redis,
  repo = coreRepo,
  // Injected, as in the sync worker, so what the worker decides can be
  // tested against a real journal with the Shopify side stood in for.
  createContext = createTenantContext,
  writer = shopifyWriter,
  queue = null,
  enqueue = enqueueWrite,
  enqueueRefetch = enqueueProductRefetch,
  // Shorter in tests, which cannot wait a minute.
  sweepAfterMs = SWEEP_AFTER_MS,
  pauseRetryMs = PAUSE_RETRY_MS,
  // Milliseconds, for the durations in the summary line; tests make a run slow.
  clock = () => performance.now(),
  // A turn, shorter in the tests of turns between shops.
  drainQuotaMs = DRAIN_QUOTA_MS,
  drainQuotaBatches = DRAIN_QUOTA_BATCHES,
  // A mass operation's requests (stage 5, step 4): how many in flight, and the
  // clock and the sleep of the wait for the bucket - stood in for by the
  // tests of the floor.
  maxInFlight = MAX_IN_FLIGHT,
  senderNow = () => Date.now(),
  senderSleep = undefined,
}) {
  const fields = new Map(loadCoreFields().map((field) => [field.key, field]));
  const writeQueue = () => queue ?? getQueue(config, QUEUE_WRITE);
  // Jobs held by the pause that have said so in the log: once each, not every
  // two seconds.
  const held = new Set();

  // Mass operations, kept by this process from portion to portion (stage 5,
  // step 4): what each light document was seen to ask (writer.sendPortion);
  // each shop's pace - points a product and the round trip - that sizes the
  // next portion; and where each operation's next portion starts. A restart
  // loses them: the defaults of portion.js, and the start of the operation,
  // which rows already written have left.
  const documentCosts = new Map();
  const paceOf = new Map();
  const cursors = new Map();

  function sameValue(change, a, b) {
    const field = fields.get(change.field);
    if (!field) throw new Error(`Change ${change.id} is of "${change.field}", which is not a core field`);
    return sameFieldValue(field, a, b);
  }

  async function notify(ctx, name, id) {
    if (!hooks) return;
    await hooks.doAction(name, ctx, await ctx.repo.changes.byId(id));
  }

  // The mirror from a mutation's answer: the product with its first page of
  // variants, written as an authoritative read - `snapshotAt` taken before the
  // mutation went out, so a deletion recorded after it still wins (D-049). A
  // product with more variants than the page is read again in full (D-043).
  // A mirror that could not be written is logged, not thrown: Shopify has the
  // value, the journal says so, and the product's own webhook follows.
  async function mirrorFromAnswer(ctx, node, snapshotAt) {
    const {variants: connection, ...productNode} = node;
    try {
      const product = productRowFromNode(productNode);
      const variants = (connection?.edges ?? []).map(({node: variant}) => variantRowFromNode(variant, product.id));
      applyVariantAggregates(product, variants);
      const complete = !connection?.pageInfo?.hasNextPage;
      const written = await ctx.repo.mirror.writeProduct({product, variants, complete, snapshotAt});
      if (!complete) {
        await enqueueRefetch(config, {shopId: ctx.shop.id, shopDomain: ctx.shop.domain, productId: product.id, reason: 'write'});
      }
      return written;
    } catch (error) {
      ctx.log.error('Mirror not written from a mutation answer', {productId: productNode?.id ?? null, error});
      return null;
    }
  }

  // A run's stopwatch: `timing` gathers the milliseconds of each step
  // (WRITE_STEPS) for the summary line.
  const stopwatch = (timing) => async (step, work) => {
    const started = clock();
    try {
      return await work();
    } finally {
      timing[step] += clock() - started;
    }
  };

  // The journal of a run - a batch or a portion: each move of an edit, and its
  // hook when it moved (HOOKS, section 2), counted in `counts`.
  // `operation` - the rows are a mass operation's: a conflict is a discrepancy
  // found before the write as well (D-071 item5), recorded with it.
  function journalOf(ctx, counts, time, {operation = false} = {}) {
    return {
      // `writtenAt` - when Shopify recorded our write, DATETIME text on its
      // clock; null for a value Shopify already held with nothing sent (I-106).
      async apply(change, writtenAt = null) {
        if (await time('journal', () => ctx.repo.changes.markApplied(change.id, writtenAt))) {
          counts.applied += 1;
          await time('hooks', () => notify(ctx, 'change.applied', change.id));
        }
      },
      async fail(change, error) {
        if (await time('journal', () => ctx.repo.changes.markFailed(change.id, error))) {
          counts.failed += 1;
          await time('hooks', () => notify(ctx, 'change.failed', change.id));
        }
      },
      async conflict(change, remoteValue) {
        const marked = operation
          ? () => ctx.repo.operations.conflict(change, remoteValue)
          : () => ctx.repo.changes.markConflict(change.id, remoteValue);
        if (await time('journal', marked)) {
          counts.conflicts += 1;
          await time('hooks', () => notify(ctx, 'change.failed', change.id));
        }
      },
    };
  }

  // The one check of access (D-089 §2.5, D-090 item9) - the batch's tool and
  // its author, with the author's rights as they are now (stage 6, step 3) -
  // before anything is sent. A refusal sends nothing: an edit not sent yet
  // fails with the reason; one already `sending` may have been written by an
  // earlier attempt, so the read settles it like any other (D-048), and it
  // fails only if it is still to be sent (I-106). A mass operation refused
  // stops as by Stop (runPortion). The refusal, or null.
  async function refusalOf(ctx, batch) {
    const toolId = batch.tool_id ?? (batch.kind === 'inline_edit' ? CORE_TOOLS.INLINE_EDIT : null);
    try {
      const registry = await buildToolRegistry({hooks, ctx, log: ctx.log});
      // The test subject of development, a person, or the system (D-117 item2).
      const subject = actorSubject(batch.actor, config);
      const rights = await rightsOf(ctx, subject, config);
      await checkAccess({registry, toolId, level: 'read+write', subject, rights});
      // The cap by field (D-121): each field the batch writes, by what Shopify
      // lets its author change - as the author's last exchange left it.
      for (const field of await fieldsOf(ctx, batch)) {
        await checkAccess({registry, toolId, level: 'read+write', subject, rights, field});
      }
      return null;
    } catch (error) {
      if (!(error instanceof AccessDeniedError)) throw error;
      return error;
    }
  }

  // The points of a mass operation (stage 7, step 3; I-155): a bulk_edit is
  // made with its reserve, in one transaction (tenant.js, enqueue) - one
  // without is a fault, and nothing more of it is written: {code: 'no_reserve'}.
  // A rollback costs nothing and holds none; an edit of a cell is not asked -
  // a paid one is never made without its reserve, a free one has none (R-80).
  async function reserveRefusalOf(ctx, operation) {
    if (operation.kind !== OPERATION_KIND) return null;
    const open = await ctx.points.openReserve({kind: 'operation', id: Number(operation.id)});
    return open ? null : {code: 'no_reserve', toolId: operation.tool_id ?? null};
  }

  // What a turn ended - an operation over, edits answered, edits of cells a
  // portion's rows replaced - settled in points now (settle.js). A settlement
  // that fails is the sweep's in a minute; what was written stays written.
  async function settlePoints(ctx, jobLog) {
    try {
      await settleOverReserves(ctx);
    } catch (error) {
      jobLog.warn('Points not settled now: the sweep settles them', {kind: error?.name ?? null, code: error?.code ?? null});
    }
  }

  // The fields a batch writes: an operation's one, from its description; an
  // edit's, from its open changes.
  async function fieldsOf(ctx, batch) {
    const description = typeof batch.description === 'string' ? readJson(batch.description) : batch.description;
    if (description?.field) return [description.field];
    const changes = await ctx.repo.changes.byBatch(batch.id);
    return [...new Set(changes.filter((change) => OPEN.has(change.status)).map((change) => change.field))];
  }
  const notAllowedOf = (refusal) => (refusal ? `Not allowed: ${refusal.code}` : null);

  // Step 4 of a batch and of a portion - compare and set (D-048): what Shopify
  // holds is read for the edits `ready` to go, and each is settled by it. The
  // edits to send.
  //
  // `overwrite` - a rollback's portion (D-127): no conflict. Gone - failed;
  // Shopify holds the value before already - applied, nothing sent; the check
  // of access refuses - failed (R-167: a row left `sending` by a lost answer
  // does not go out once the right is taken away); otherwise it is sent over
  // whatever Shopify holds, its old value first made what Shopify held when
  // that differs from it (R-178 b).
  async function compareAndSet({ctx, ready, refusal, journal, time, heartbeat, overwrite = false}) {
    const toSend = [];
    if (ready.length === 0) return toSend;
    heartbeat.assertHeld();
    const current = await time('read', () =>
      writer.readCurrent({api: client, shop: ctx.shop, changes: ready.map((item) => item.change)})
    );
    for (const {change, expected, attempted} of ready) {
      const now = current.get(change.id);
      if (!now?.exists) {
        await journal.fail(change, `The ${change.entity} is no longer in Shopify`);
      } else if (sameValue(change, now.value, change.new_value)) {
        // Shopify holds the new value. After an earlier attempt that is our
        // write whose answer was lost - written by us, stamped with the time
        // this read saw (Q-045). A fresh edit found a value someone else put
        // there: applied, nothing sent, nothing counted (I-106).
        await journal.apply(change, attempted ? toDbDateTime(now.updatedAt) : null);
      } else if (overwrite) {
        if (refusal) {
          await journal.fail(change, notAllowedOf(refusal));
        } else {
          if (!sameValue(change, now.value, change.old_value)) {
            await time('journal', () => ctx.repo.changes.overwriting(change.id, change.field, now.value));
          }
          toSend.push(change);
        }
      } else if (sameValue(change, now.value, expected)) {
        if (refusal) await journal.fail(change, notAllowedOf(refusal));
        else toSend.push(change);
      } else {
        await journal.conflict(change, now.value);
      }
    }
    return toSend;
  }

  async function runBatch({ctx, batchId, heartbeat, timing}) {
    const counts = {applied: 0, failed: 0, conflicts: 0, waiting: 0, unknown: 0};
    const time = stopwatch(timing);

    const batch = await time('prepare', () => ctx.repo.batches.start(batchId));
    if (!batch) return {outcome: 'finished', ...counts};
    const journal = journalOf(ctx, counts, time);

    const refusal = await time('prepare', () => refusalOf(ctx, batch));
    if (refusal) ctx.log.warn('Write refused by the check of access', {batchId, tool: refusal.toolId, reason: refusal.code});

    // Step 3: what each open edit expects Shopify to hold, settled now.
    const ready = [];
    const refused = [];
    await time('prepare', async () => {
      for (const change of (await ctx.repo.changes.byBatch(batchId)).filter((c) => OPEN.has(c.status))) {
        if (refusal && change.status === 'pending') {
          refused.push(change);
          continue;
        }
        const expected = await expectedValue(ctx.repo, change);
        if (!expected.ready) {
          counts.waiting += 1;
          continue;
        }
        // Replaced by a newer edit a moment ago: it does not go out.
        if (change.status === 'pending' && !(await ctx.repo.changes.markSending(change.id))) continue;
        // Already `sending`: an earlier attempt of this edit went out and its
        // answer was lost, or the attempt stopped on its way (D-048).
        ready.push({change, expected: expected.value, attempted: change.status === 'sending'});
      }
    });
    for (const change of refused) await journal.fail(change, notAllowedOf(refusal));

    // Step 4: compare and set.
    const toSend = await compareAndSet({ctx, ready, refusal, journal, time, heartbeat});

    // Steps 5 and 6: the mutations, and the mirror from their answers.
    if (toSend.length > 0) {
      heartbeat.assertHeld();
      const snapshotAt = dbDateTime(await time('prepare', () => ctx.repo.clock.now()));
      const answers = new Map();
      const results = await time('mutation', () => writer.send({api: client, shop: ctx.shop, changes: toSend}));
      for (const result of results) {
        if (result.outcome === SEND_OUTCOME.APPLIED) {
          // Written by us: stamped with the product's updatedAt as the mutation
          // answered - Shopify's clock (D-050).
          const writtenAt = toDbDateTime(result.product?.updatedAt);
          if (writtenAt === null) {
            ctx.log.warn('Mutation answered without the product time; the write is not stamped', {changeId: result.change.id});
          }
          await journal.apply(result.change, writtenAt);
          if (result.product) answers.set(result.change.product_id, result.product);
        } else if (result.outcome === SEND_OUTCOME.FAILED) {
          ctx.log.info('Shopify refused an edit', {changeId: result.change.id, codes: result.codes ?? []});
          await journal.fail(result.change, result.error);
        } else {
          counts.unknown += 1;
        }
      }
      for (const node of answers.values()) await time('mirror', () => mirrorFromAnswer(ctx, node, snapshotAt));
    }

    const settled = await time('settle', () => ctx.repo.batches.settle(batchId));
    return {outcome: refusal ? 'refused' : 'written', ...counts, batchStatus: settled.status ?? 'running'};
  }

  // The mirror from a light answer (stage 5, step 4): the written fields and
  // the product's updatedAt (tenant.js, mirror.writeFields). Logged, not
  // thrown, as for a full answer: Shopify has the value, the journal says so,
  // and the product's webhook follows.
  async function mirrorFromLight(ctx, mirror) {
    try {
      return await ctx.repo.mirror.writeFields(mirror);
    } catch (error) {
      ctx.log.error('Mirror not written from a light answer', {productId: mirror.productId, error});
      return null;
    }
  }

  // One portion of the shop's running operation (stage 5, step 4); null when
  // no operation runs. `timing` as a batch's; the portion's `mutation` is the
  // wall time of its requests, and the journal and the mirror, written while
  // they are in flight, are counted inside it as well as in their own steps.
  //
  // `left` - whether the job should come back for the operation: rows remain,
  // or it ended and the next one started. A portion whose every row waits
  // behind an edit still under way has none: the job comes back in
  // WAIT_RETRY_MS, as for a waiting edit.
  async function runPortion({ctx, heartbeat, timing}) {
    const time = stopwatch(timing);
    const operation = await time('prepare', () => ctx.repo.operations.running());
    if (!operation) return null;
    const batchId = operation.id;
    const counts = {applied: 0, failed: 0, conflicts: 0, waiting: 0, unknown: 0};
    const journal = journalOf(ctx, counts, time, {operation: true});

    // The stop (D-097 item4): the rows not sent are discarded - the web did it
    // when the stop was asked; this takes the ones made after - and only rows
    // an earlier attempt left `sending` are read and settled.
    //
    // The tool no longer allowed - to its author: the right taken away on
    // Access, the Shopify permissions cut, the tool gone (stage 6, step 3;
    // D-114 item3); or to the shop: the tool left its plan, the lab's tool
    // switched off (stage 7, step 2). The operation stops as by Stop, with the
    // check's code for why. What was written stays; a row in flight that
    // Shopify did not take is not sent again, as the refusal is still in force.
    // A bulk_edit without its reserve of points (stage 7, step 3) stops the
    // same way - no_reserve.
    const refusal = await time('prepare', async () => (await refusalOf(ctx, operation)) ?? (await reserveRefusalOf(ctx, operation)));
    const stopped = Boolean(operation.stop_requested_at) || refusal !== null;
    if (refusal && !operation.stop_requested_at) {
      const whose = refusal.code === 'no_reserve'
        ? 'it holds no reserve of points'
        : (SHOP_REFUSALS.includes(refusal.code) ? 'the shop\'s plan or lab no longer offers the tool' : 'its author may no longer use the tool');
      ctx.log.warn(`Operation stopped: ${whose}`, {batchId, tool: refusal.toolId, reason: refusal.code});
      await time('prepare', () => ctx.repo.operations.requestStop(batchId, null, {reason: refusal.code}));
    }
    if (stopped) await time('prepare', () => ctx.repo.operations.discardPending(batchId));

    // The next products: as many as fit into a turn at the operation's pace.
    const pace = paceOf.get(ctx.shop.id) ?? {};
    const products = portionSize({
      quotaMs: drainQuotaMs,
      restoreRate: client.throttleStateFor?.(ctx.shop.id)?.restoreRate ?? null,
      pointsPerProduct: pace.pointsPerProduct,
      roundTripMs: pace.roundTripMs,
      maxInFlight,
    });
    const after = cursors.get(batchId) ?? 0;
    let found = await time('prepare', () => ctx.repo.operations.portion(batchId, {afterProductId: after, products}));
    if (found.productIds.length === 0 && after > 0) {
      found = await time('prepare', () => ctx.repo.operations.portion(batchId, {afterProductId: 0, products}));
    }

    // Step 3, as a batch's: what each row expects Shopify to hold. The pending
    // rows go to `sending` in one statement; one closed meanwhile - replaced by
    // an edit of the cell, discarded by a stop - does not go out.
    const ready = [];
    const refused = [];
    const waitingProducts = [];
    await time('prepare', async () => {
      const fresh = [];
      for (const change of found.rows) {
        if (refusal && change.status === 'pending') {
          refused.push(change);
          continue;
        }
        const expected = await expectedValue(ctx.repo, change);
        if (!expected.ready) {
          counts.waiting += 1;
          waitingProducts.push(change.product_id);
          continue;
        }
        const item = {change, expected: expected.value, attempted: change.status === 'sending'};
        if (item.attempted) ready.push(item);
        else fresh.push(item);
      }
      const moved = await ctx.repo.changes.markSendingMany(fresh.map((item) => item.change.id));
      for (const item of fresh) if (moved.has(item.change.id)) ready.push(item);
    });
    for (const change of refused) await journal.fail(change, notAllowedOf(refusal));

    // Step 4: compare and set, one read for the portion; a rollback's writes
    // over whatever Shopify holds (D-127).
    const toSend = await compareAndSet({ctx, ready, refusal, journal, time, heartbeat, overwrite: operation.kind === ROLLBACK_KIND});

    // Steps 5 and 6: the mutations, their answers into the journal and the
    // mirror one at a time.
    const unknownProducts = [];
    let sent = {requests: 0, requested: 0, actual: 0, peakInFlight: 0, waitedMs: 0, roundTripMs: null};
    if (toSend.length > 0) {
      heartbeat.assertHeld();
      const onResult = async (results) => {
        for (const result of results) {
          if (result.outcome === SEND_OUTCOME.APPLIED) {
            // Written by us: the product's updatedAt as the answer gave it -
            // Shopify's clock (D-050).
            const writtenAt = result.mirror?.updatedAt ?? null;
            if (writtenAt === null) {
              ctx.log.warn('Mutation answered without the product time; the write is not stamped', {changeId: result.change.id});
            }
            await journal.apply(result.change, writtenAt);
          } else if (result.outcome === SEND_OUTCOME.FAILED) {
            ctx.log.info('Shopify refused an edit', {changeId: result.change.id, codes: result.codes ?? []});
            await journal.fail(result.change, result.error);
          } else {
            counts.unknown += 1;
            unknownProducts.push(result.change.product_id);
          }
        }
        const answered = results.find((result) => result.outcome === SEND_OUTCOME.APPLIED && result.mirror);
        if (answered) await time('mirror', () => mirrorFromLight(ctx, answered.mirror));
      };
      sent = await time('mutation', () => writer.sendPortion({
        api: client,
        shop: ctx.shop,
        changes: toSend,
        onResult,
        costs: documentCosts,
        maxInFlight,
        now: senderNow,
        ...(senderSleep ? {sleep: senderSleep} : {}),
      }));
      paceOf.set(ctx.shop.id, {
        pointsPerProduct: smoothed(pace.pointsPerProduct, sent.requests > 0 ? sent.actual / sent.requests : NaN),
        roundTripMs: smoothed(pace.roundTripMs, sent.roundTripMs),
      });
    }

    // Where the next portion starts: never past a row still open - one waiting
    // behind an edit, one sent with no clear answer - so it is in the next
    // portion again.
    const open = [...waitingProducts, ...unknownProducts];
    if (open.length > 0) cursors.set(batchId, Math.min(...open) - 1);
    else if (found.productIds.length > 0) cursors.set(batchId, found.productIds.at(-1));

    const settled = await time('settle', () => ctx.repo.operations.settle(batchId));
    let left;
    let next = [];
    if (settled.finished) {
      cursors.delete(batchId);
      ctx.log.info('Operation finished', {
        batchId,
        status: settled.status,
        applied: settled.applied,
        failed: settled.failed,
        conflicts: settled.conflicts,
        productsWritten: settled.products_applied,
      });
      // The queue moves on; the next operation's rows are this job's to write.
      next = (await dispatchOperations({ctx, redis, config, log: ctx.log})).started;
      left = (await ctx.repo.operations.runningWithRows()) !== null;
    } else {
      // Every row of the portion behind an edit still under way: nothing to do
      // but wait for it, which the job does in WAIT_RETRY_MS.
      left = !(found.rows.length > 0 && counts.waiting === found.rows.length);
    }
    return {
      batchId,
      kind: 'portion',
      outcome: refusal ? 'refused' : (stopped ? 'stopped' : 'written'),
      ...counts,
      products: found.productIds.length,
      requests: sent.requests,
      requested: sent.requested,
      actual: sent.actual,
      peakInFlight: sent.peakInFlight,
      waitedMs: sent.waitedMs,
      batchStatus: settled.status ?? 'running',
      next,
      left,
    };
  }

  // One line a job that ran its batch (D-078, item4): what came of it and where
  // the time went - ids, counts and milliseconds, never a value. At warn when
  // the job took longer than SLOW_WRITE_MS.
  function logSummary(jobLog, result, startedAt, timing) {
    const ms = Math.round(clock() - startedAt);
    const steps = Object.fromEntries(WRITE_STEPS.map((step) => [step, Math.round(timing[step])]));
    const line = {
      outcome: result.outcome,
      applied: result.applied,
      failed: result.failed,
      conflicts: result.conflicts,
      waiting: result.waiting,
      unknown: result.unknown,
      ms,
      steps,
    };
    if (ms > SLOW_WRITE_MS) jobLog.warn('Write job slow', line);
    else jobLog.info('Write job done', line);
  }

  // One line a portion of a mass operation (D-078, item4): what came of it,
  // what it asked of Shopify and where the time went - ids, counts, points
  // and milliseconds, never a value. At warn past SLOW_PORTION_MS.
  function logPortion(jobLog, result, startedAt, timing) {
    const ms = Math.round(clock() - startedAt);
    const line = {
      batchId: result.batchId,
      outcome: result.outcome,
      products: result.products,
      applied: result.applied,
      failed: result.failed,
      conflicts: result.conflicts,
      waiting: result.waiting,
      unknown: result.unknown,
      requests: result.requests,
      peakInFlight: result.peakInFlight,
      requested: result.requested,
      actual: result.actual,
      waitedMs: result.waitedMs,
      batchStatus: result.batchStatus,
      ms,
      steps: Object.fromEntries(WRITE_STEPS.map((step) => [step, Math.round(timing[step])])),
    };
    if (ms > SLOW_PORTION_MS) jobLog.warn('Operation portion slow', line);
    else jobLog.info('Operation portion done', line);
  }

  // Step 1 for a shop that is not active: its open edits fail, so that a
  // reinstall does not send them - all of them, as the job is the shop's.
  // Nothing reaches Shopify. Its mass operations too (stage 5, step 4): the
  // running one's rows not answered fail - in bulk, without a hook each, as
  // the edits here - and it ends stopped; one waiting in the queue is taken
  // out. A reinstall starts neither.
  async function failForInactiveShop(shop, jobLog) {
    if (!shop.db_name) return 0;
    const ctx = createContext(config, shop, {log: jobLog});
    let failed = 0;
    for (const batch of await ctx.repo.batches.open({limit: SWEEP_LIMIT})) {
      const batchId = Number(batch.id);
      let here = 0;
      for (const change of await ctx.repo.changes.byBatch(batchId)) {
        if (OPEN.has(change.status) && (await ctx.repo.changes.markFailed(change.id, 'The shop is not active'))) here += 1;
      }
      if (here > 0) await ctx.repo.batches.settle(batchId);
      failed += here;
    }
    for (const operation of await ctx.repo.operations.active()) {
      await ctx.repo.operations.requestStop(operation.id, null);
      if (operation.status === 'running') failed += await ctx.repo.operations.failOpen(operation.id, 'The shop is not active');
      await ctx.repo.operations.removeDraftOf(operation.id);
      await ctx.repo.operations.settle(operation.id);
      cursors.delete(operation.id);
    }
    // Their points: what they wrote is paid, the rest comes back.
    await settlePoints(ctx, jobLog);
    return failed;
  }

  // The oldest open batch of the shop not yet tried in this turn - the order
  // the edits were made in (D-064), whichever batch the job was queued for:
  // a newer edit never goes out ahead of an older one of the same shop, and
  // the edit behind one left `sending` finds it settled first.
  async function nextBatch(ctx, tried) {
    const open = await ctx.repo.batches.open({limit: tried.size + 20});
    return open.map((batch) => Number(batch.id)).find((id) => !tried.has(id)) ?? null;
  }

  // A shop's turn under the lock the job holds (I-100, D-086): its open
  // batches oldest first, then - with none left - one portion of its running
  // mass operation (stage 5, step 4). Each gets its own summary line. The turn
  // ends:
  //   - at the quota - `left` says whether batches or rows of the operation
  //     remain, and the job then goes to the end of the queue;
  //   - after the portion, the same way;
  //   - when nothing is left to try;
  //   - when the pause comes on (D-069) - with batches left the job is held,
  //     as it would have been had the pause come on before it started;
  //   - after a batch or a portion that left an answer unclear: nothing more
  //     should go out before it is settled by reading, which the retry does.
  // A batch whose edit waits behind one still under way is not tried again in
  // the same turn; the job comes back for it (WAIT_RETRY_MS).
  async function takeTurn({ctx, heartbeat, startedAt, logFor}) {
    const tried = new Set();
    const runs = [];
    const anyLeft = async () =>
      (await nextBatch(ctx, tried)) !== null || (await ctx.repo.operations.runningWithRows()) !== null;
    const stop = async (stoppedBy) => ({runs, stoppedBy, left: await anyLeft()});
    for (;;) {
      if (runs.length >= drainQuotaBatches || clock() - startedAt >= drainQuotaMs) return stop('quota');
      if (runs.length > 0 && (await writesPaused(config, ctx))) return stop('pause');
      const batchId = await nextBatch(ctx, tried);
      if (batchId === null) break;
      tried.add(batchId);
      heartbeat.assertHeld();
      const batchStartedAt = runs.length === 0 ? startedAt : clock();
      const timing = emptyTiming();
      const result = await runBatch({ctx, batchId, heartbeat, timing});
      logSummary(logFor(batchId), result, batchStartedAt, timing);
      runs.push({batchId, ...result});
      if (result.unknown > 0) return {runs, stoppedBy: 'unknown', left: true};
    }

    // No edit of a cell left to try: one portion of the running operation.
    if (runs.length > 0 && (await writesPaused(config, ctx))) return stop('pause');
    heartbeat.assertHeld();
    const portionStartedAt = runs.length === 0 ? startedAt : clock();
    const timing = emptyTiming();
    const portion = await runPortion({ctx, heartbeat, timing});
    if (!portion) return {runs, stoppedBy: 'empty', left: false};
    logPortion(logFor(portion.batchId), portion, portionStartedAt, timing);
    runs.push(portion);
    if (portion.unknown > 0) return {runs, stoppedBy: 'unknown', left: true};
    // An edit of a cell made while the portion was written goes first in the
    // follow-up: it waited for one portion at most. One tried in this turn and
    // still waiting is not a reason to come back at once.
    return {runs, stoppedBy: 'portion', left: portion.left || (await nextBatch(ctx, tried)) !== null};
  }

  async function processBatchJob(job, token) {
    const startedAt = clock();
    const {shopDomain} = job.data;
    // The batch the job was queued for - its line and its answer; the turn
    // itself takes the shop's open batches oldest first (D-064).
    const named = Number(job.data.batchId);
    const firstBatchId = Number.isSafeInteger(named) && named > 0 ? named : null;
    const jobLog = log.child({shop: shopDomain, job: job.name, batchId: firstBatchId});

    const shop = await requireUsableShop(config, {shopDomain, job, token, log: jobLog, repo});
    if (!shop) {
      jobLog.warn('Write job for a shop that is not in sbe_core, skipping');
      return {outcome: 'ignored', reason: 'no_shop'};
    }
    if (!shopAcceptsCatalogueEvents(shop)) {
      const failed = await failForInactiveShop(shop, jobLog);
      jobLog.info('Write job for a shop that is not active: its edits failed, nothing sent', {status: shop.status, failed});
      return {outcome: 'ignored', reason: 'shop_not_active', failed};
    }

    const ctx = createContext(config, shop, {log: jobLog});

    // Held by the pause (D-069): put off the way a busy lock puts it off. The
    // job keeps its place and its deduplication key, so the sweep finds it
    // open and queues no second one. Nothing is read, locked or sent.
    if (await writesPaused(config, ctx)) {
      if (!held.has(job.id)) {
        held.add(job.id);
        jobLog.warn('Write held: writing to Shopify is paused on the Diagnostics page', {retryInMs: pauseRetryMs});
      }
      await job.moveToDelayed(Date.now() + pauseRetryMs, token);
      throw new DelayedError();
    }
    held.delete(job.id);

    const lockKey = keys.lockWrite(config, shop.id);

    let turn;
    try {
      ({result: turn} = await withLock(
        redis,
        lockKey,
        LOCK_TTL_MS,
        async ({token: lockToken}) => {
          const heartbeat = startLockHeartbeat(redis, lockKey, lockToken, {
            ttlMs: LOCK_TTL_MS,
            everyMs: LOCK_HEARTBEAT_MS,
            log: jobLog,
          });
          try {
            return await takeTurn({
              ctx,
              heartbeat,
              startedAt,
              logFor: (batchId) => (batchId === firstBatchId ? jobLog : log.child({shop: shopDomain, job: job.name, batchId})),
            });
          } finally {
            heartbeat.stop();
          }
        },
        {onBusy: 'throw'}
      ));
    } catch (error) {
      if (error instanceof LockBusyError) {
        jobLog.debug('Write deferred: another batch of the shop is being written', {retryInMs: LOCK_RETRY_MS});
        await job.moveToDelayed(Date.now() + LOCK_RETRY_MS, token);
        throw new DelayedError();
      }
      if (error instanceof LockLostError) {
        jobLog.error('Write abandoned: the shop lock was taken by another run', {key: error.key});
      }
      throw error;
    }

    const {runs, left, stoppedBy} = turn;
    // Outside the lock: the points of what the turn ended (stage 7, step 3).
    if (runs.length > 0) await settlePoints(ctx, jobLog);
    const own = runs.find((run) => run.batchId === firstBatchId) ?? null;
    const total = (key) => runs.reduce((sum, run) => sum + (run[key] ?? 0), 0);
    const result = {
      ...(own ?? {outcome: runs.length > 0 ? 'written' : 'finished', applied: total('applied'), failed: total('failed'),
        conflicts: total('conflicts'), waiting: total('waiting'), unknown: total('unknown')}),
      batches: runs.length,
    };

    // Outside the lock. An answer left unclear: the attempt fails, and the
    // retry settles it by reading (D-048).
    const unclear = runs.find((run) => run.unknown > 0);
    if (unclear) throw new WriteOutcomeUnknownError(unclear.batchId, unclear.unknown);
    // The pause came on during the turn with batches left: the job is held,
    // keeps its place and its key, as if the pause had come before it (D-069).
    if (stoppedBy === 'pause' && left) {
      jobLog.warn('Write held: writing to Shopify is paused on the Diagnostics page', {retryInMs: pauseRetryMs});
      held.add(job.id);
      await job.moveToDelayed(Date.now() + pauseRetryMs, token);
      throw new DelayedError();
    }
    // The quota reached, or a portion of an operation written, with batches or
    // rows left: the end of the queue, and other shops' jobs before the next
    // turn (D-086; stage 5, step 4). The job is still active, so this is its
    // one follow-up (keepLastIfActive).
    if ((stoppedBy === 'quota' || stoppedBy === 'portion') && left) {
      jobLog.debug('Write turn used: the shop goes to the end of the queue', {batches: runs.length, stoppedBy});
      // The injected queue as it is - enqueueWrite takes the default itself,
      // and a queue made here for nothing would hold a Redis connection open.
      await enqueue(config, {shopId: shop.id, shopDomain}, queue);
      return result;
    }
    // Only edits waiting behind one still under way are left: the job comes
    // back for them.
    if (runs.some((run) => run.waiting > 0)) {
      jobLog.debug('Write deferred: an edit waits behind one still under way', {waiting: total('waiting'), retryInMs: WAIT_RETRY_MS});
      await job.moveToDelayed(Date.now() + WAIT_RETRY_MS, token);
      throw new DelayedError();
    }
    return result;
  }

  // D-066, item 3: a shop with a batch unfinished for longer than
  // SWEEP_AFTER_MS and no open job - the edit answered `queued: false`, or the
  // job gave up - gets its job queued again, one for the shop (I-100). A job
  // put off - by a busy lock, an edit ahead, the pause - is open, and stays the
  // shop's only job (D-069). The age is on the database's clock, the one
  // created_at was written with (D-050).
  //
  // A running mass operation with rows to send is always a job's (stage 5,
  // step 4): the web queues one when it starts it, the writer comes back for
  // it portion after portion. With no job open - one not queued, one that
  // gave up - the sweep queues it, whatever the age of the rows.
  async function sweep() {
    const shops = await repo.listActiveShops(config);
    const target = writeQueue();
    let requeued = 0;
    for (const row of shops) {
      try {
        const ctx = createContext(config, row, {log});
        // The queue of mass operations moves here too, once a minute (stage 5,
        // step 3): a start cut off is taken up, and a queue left standing - its
        // running operation ended by edits of the cells that replaced its rows -
        // goes on.
        if ((await ctx.repo.operations.active()).length > 0) await dispatchOperations({ctx, redis, config, log});
        const forgotten = await ctx.repo.batches.forgotten({olderThanMs: sweepAfterMs, limit: SWEEP_LIMIT});
        const operationId = await ctx.repo.operations.runningWithRows();
        if ((forgotten.length === 0 && operationId === null) || (await hasOpenJob(target, row.id))) continue;
        const batchId = forgotten.length > 0 ? Number(forgotten[0].id) : operationId;
        await enqueue(config, {shopId: row.id, shopDomain: row.shop_domain, batchId}, target);
        requeued += 1;
        if (forgotten.length > 0) log.info('Forgotten write batches: the shop job queued again', {shopId: row.id, batches: forgotten.length});
        else log.info('A running operation had no write job: the shop job queued', {shopId: row.id, batchId});
      } catch (error) {
        log.warn('Write sweep skipped a shop', {shopId: row.id, error});
      }
    }
    const points = await sweepPoints();
    return {outcome: 'swept', shops: shops.length, requeued, ...points};
  }

  // The points the writes left unsettled (stage 7, step 3; R-78): a
  // settlement a crash cut off between a spend's end and its settlement,
  // edits of cells a portion's rows replaced while no turn followed. The
  // shops whose figures hold a reserve - their whole rows, by the injected
  // repository (R-82 a): an active or uninstalled one is settled by its
  // spends; reserves of a database a shop/redact erased, or of a shop with
  // none, let go - nothing is left to read what they wrote.
  async function sweepPoints() {
    let settled = 0;
    let released = 0;
    // A failure here is the points' own: logged, never the sweep of writes
    // above failed with it (17.10: a bad query failed the whole sweep for four
    // minutes, journal 01:18).
    let shops = [];
    try {
      shops = (await repo.listShopsWithOpenReserves?.(config)) ?? [];
    } catch (error) {
      log.warn('Points sweep could not list the shops with reserves', {kind: error?.name ?? null, code: error?.code ?? null});
    }
    for (const row of shops) {
      try {
        if ((row.status === 'active' || row.status === 'uninstalled') && row.db_name) {
          settled += await settleOverReserves(createContext(config, row, {log}));
        }
        released += await releaseStaleReserves(config, row.id);
      } catch (error) {
        log.warn('Points sweep skipped a shop', {shopId: row.id, kind: error?.name ?? null, code: error?.code ?? null});
      }
    }
    if (released > 0) log.warn('Reserves of points let go: their database is gone', {released});
    return {pointsSettled: settled, pointsReleased: released};
  }

  return async function processWrite(job, token) {
    // The sweep belongs to no shop.
    if (job.name === WRITE_JOB.SWEEP) return sweep();

    try {
      return await processBatchJob(job, token);
    } catch (error) {
      // The token could not be renewed just now and the shop is not flagged
      // (D-062): back to the queue for a minute, a reschedule rather than a
      // failed attempt, as for a sync. Whatever went out before it settles by
      // reading when the job comes back.
      if (error instanceof TokenRefreshUnavailableError) {
        log.warn('Write deferred: the token could not be refreshed now', {
          shop: job.data?.shopDomain,
          reason: error.reason,
          retryInMs: REFRESH_RETRY_MS,
        });
        await job.moveToDelayed(Date.now() + REFRESH_RETRY_MS, token);
        throw new DelayedError();
      }
      throw error;
    }
  };
}
