// Failed jobs: kept a week, except the mandatory privacy webhooks, which are
// kept until a person deals with them (D-052).
//
// The BullMQ part runs against the real Redis on a queue of its own, because
// the property under test - "a failed shop/redact is still there after other
// jobs fail and after the cleanup" - is a claim about BullMQ's own behaviour,
// and a fake queue would only prove the fake.

import test from 'node:test';
import assert from 'node:assert/strict';

import {Queue, Worker} from 'bullmq';

import {DEFAULT_JOB_OPTIONS, cleanFailedJobs} from '../src/core/queue.js';
import {
  FAILED_JOBS_KEPT_MS,
  isProtectedFailure,
  pruneFailedJobs,
  complianceFailures,
} from '../src/workers/maintenance.js';
import {webhookLogPruneQuery} from '../src/core/db/core-repo.js';
import {createWebhookProcessor} from '../src/workers/webhook.js';
import {TOPIC, COMPLIANCE_TOPICS} from '../src/connectors/shopify/webhooks.js';
import {Hooks} from '../src/core/hooks.js';
import {testConfig, silentLog} from './helpers/env.js';
import {connectRedis, SKIP_MESSAGE} from './helpers/redis.js';
import {shopRow} from './helpers/shop.js';
import {asCoreRepo} from './helpers/fakes.js';

const config = testConfig();
const DAY = 24 * 60 * 60 * 1000;

// ─── The rule ─────────────────────────────────────────────────────────────────

test('the three mandatory privacy topics are protected, and nothing else', () => {
  assert.deepEqual([...COMPLIANCE_TOPICS].sort(), ['customers/data_request', 'customers/redact', 'shop/redact']);

  for (const topic of COMPLIANCE_TOPICS) {
    assert.equal(isProtectedFailure({name: topic}), true, topic);
    assert.equal(isProtectedFailure({name: 'x', data: {topic}}), true, `${topic} in data`);
  }
  for (const name of ['app/uninstalled', 'products/update', 'full_sync', 'reconcile']) {
    assert.equal(isProtectedFailure({name, data: {}}), false, name);
  }
});

// BullMQ's age trimming cannot spare anything (see the characterisation test
// below), so the queue must not use it at all; the cleanup is ours.
test('queues keep failed jobs; BullMQ does not trim them on its own', () => {
  assert.equal(DEFAULT_JOB_OPTIONS.removeOnFail, false);
  assert.equal(FAILED_JOBS_KEPT_MS, 7 * DAY);
});

// ─── The cleanup, against a stand-in of the failed set ────────────────────────

// Jobs in failed order, oldest first, as BullMQ's getJobs(['failed'], ..., true)
// returns them; remove() takes a job out of the set.
function failedSet(jobs) {
  const set = jobs.map((job) => ({
    ...job,
    removed: false,
    async remove() {
      this.removed = true;
      set.splice(set.indexOf(this), 1);
    },
  }));
  const all = [...set];
  return {
    all,
    async getJobs(_types, start, end) {
      return set.slice(start, end + 1);
    },
  };
}

test('the cleanup removes week-old failures, keeps younger ones and every protected one', async () => {
  const now = Date.parse('2026-10-10T12:00:00Z');
  const queue = failedSet([
    {id: 'redact-old', name: TOPIC.SHOP_REDACT, finishedOn: now - 30 * DAY},
    {id: 'sync-old', name: 'full_sync', finishedOn: now - 20 * DAY},
    {id: 'data-request-old', name: TOPIC.CUSTOMERS_DATA_REQUEST, finishedOn: now - 10 * DAY},
    {id: 'product-old', name: TOPIC.PRODUCTS_UPDATE, finishedOn: now - 8 * DAY},
    {id: 'product-young', name: TOPIC.PRODUCTS_UPDATE, finishedOn: now - 6 * DAY},
    {id: 'redact-young', name: TOPIC.SHOP_REDACT, finishedOn: now - 1 * DAY},
  ]);

  // A page of two: the protected jobs at the front of the set must not stall
  // the walk - the next page starts after them.
  const result = await cleanFailedJobs(queue, {
    olderThanMs: FAILED_JOBS_KEPT_MS,
    now,
    keep: isProtectedFailure,
    batch: 2,
  });

  assert.deepEqual(result, {removed: 2, kept: 2});
  const removed = queue.all.filter((job) => job.removed).map((job) => job.id);
  assert.deepEqual(removed, ['sync-old', 'product-old']);
});

// ─── Real BullMQ ──────────────────────────────────────────────────────────────

const QUEUE = 'maintenance-test';
let redis = null;

test.before(async () => {
  redis = await connectRedis(config);
});

test.after(async () => {
  if (redis) await redis.quit();
});

async function withQueue(fn) {
  const queue = new Queue(QUEUE, {connection: redis, prefix: config.redis.queuePrefix});
  await queue.obliterate({force: true}).catch(() => {});
  try {
    return await fn(queue);
  } finally {
    await queue.obliterate({force: true}).catch(() => {});
    await queue.close();
  }
}

// Runs a worker until `count` jobs have failed, then closes it and its
// connection (BullMQ does not close a connection it was handed).
async function failJobs(processor, count) {
  const connection = redis.duplicate({maxRetriesPerRequest: null});
  const worker = new Worker(QUEUE, processor, {connection, prefix: config.redis.queuePrefix});
  try {
    await new Promise((resolve, reject) => {
      let failed = 0;
      const timer = setTimeout(() => reject(new Error(`only ${failed} of ${count} jobs failed`)), 15_000);
      worker.on('failed', () => {
        failed += 1;
        if (failed === count) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
  } finally {
    await worker.close();
    await connection.quit();
  }
}

// Why removeOnFail must be false: BullMQ's age trimming, triggered by ANY job
// failing, deletes every failed job older than the age - including one that
// asked to be kept (includes/removeJobsByMaxAge.lua). This is the silent loss
// D-052 closes; the test pins the library behaviour that makes it necessary.
test('BullMQ age trimming deletes an old failed shop/redact, whatever its own options', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  await withQueue(async (queue) => {
    const boom = async () => {
      throw new Error('boom');
    };

    const redact = await queue.add(TOPIC.SHOP_REDACT, {}, {attempts: 1, removeOnFail: false});
    await failJobs(boom, 1);
    assert.equal(await redact.getState(), 'failed');

    // Older than one second by the time the next job fails with a one-second
    // age trim.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await queue.add(TOPIC.PRODUCTS_UPDATE, {}, {attempts: 1, removeOnFail: {age: 1}});
    await failJobs(boom, 1);

    assert.equal(await queue.getJob(redact.id), undefined, 'the trim took the protected job too');
  });
});

// The real path: a shop/redact that cannot erase the shop's data fails through
// the real webhook processor, lands in the failed set, survives another job's
// failure, and survives the cleanup that removes the ordinary failure.
test('a failed shop/redact lands in failed, stays through other failures and the cleanup', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const shop = shopRow({id: 93, shop_domain: 'redact-fails.myshopify.com'});
  const journal = [];
  const processor = createWebhookProcessor({
    config,
    log: silentLog(),
    hooks: new Hooks({log: silentLog()}),
    repo: asCoreRepo({
      findShopByDomain: async () => shop,
      finishWebhook: async (_config, webhookId, status, error) => {
        journal.push({webhookId, status, error});
        return 1;
      },
    }),
    // The erasure itself fails: the shop's data is still there.
    dropDatabase: async () => {
      throw new Error('could not drop sbe_t_93');
    },
    // The points before it (stage 7, step 3) are not what this is about.
    settleRedacted: async () => {},
  });

  await withQueue(async (queue) => {
    // The production options, except for the retries, which would take half a
    // minute of backoff; the failed set does not care how many attempts led
    // there.
    const options = {...DEFAULT_JOB_OPTIONS, attempts: 1};
    const redact = await queue.add(
      TOPIC.SHOP_REDACT,
      {topic: TOPIC.SHOP_REDACT, shopDomain: shop.shop_domain, webhookId: 'wh-redact', body: '{}'},
      options
    );
    const product = await queue.add(
      TOPIC.PRODUCTS_UPDATE,
      {topic: TOPIC.PRODUCTS_UPDATE, shopDomain: shop.shop_domain, webhookId: 'wh-product', body: 'not json'},
      options
    );

    await failJobs(processor, 2);

    assert.equal(await redact.getState(), 'failed');
    assert.equal(await product.getState(), 'failed');
    assert.deepEqual(
      journal.find((row) => row.webhookId === 'wh-redact'),
      {webhookId: 'wh-redact', status: 'failed', error: 'could not drop sbe_t_93'}
    );

    // A week and a day later, as far as the cleanup is concerned.
    const later = Date.now() + 8 * DAY;
    const result = await pruneFailedJobs(config, {now: later, queueFor: () => queue});
    assert.ok(Object.values(result).every((r) => r.removed <= 1));
    assert.equal(await queue.getJob(product.id), undefined, 'the ordinary failure was cleaned');
    assert.equal(await redact.getState(), 'failed', 'the shop/redact is still there');

    const listed = await complianceFailures(config, {queue});
    assert.equal(listed.length, 1);
    assert.equal(listed[0].topic, TOPIC.SHOP_REDACT);
    assert.equal(listed[0].shopDomain, 'redact-fails.myshopify.com');
    assert.equal(listed[0].reason, 'could not drop sbe_t_93');
    assert.equal(listed[0].attempts, 1);
  });
});

// ─── The webhook journal ──────────────────────────────────────────────────────

// Checked on the generated SQL, not by running it: the journal is the real
// sbe_core, and a DELETE older-than-a-cutoff there would take real rows. The
// real DELETE runs on a throwaway copy in tests/webhook-log-prune.test.js.
test('the journal cleanup spares failed deliveries of the privacy topics', () => {
  const {sql, bindings} = webhookLogPruneQuery(config, 30).del().toSQL();

  // The cutoff is the database's clock, as received_at is (D-050).
  assert.match(sql, /`received_at` < NOW\(3\) - INTERVAL \? DAY/);
  assert.match(sql, /`compliance_action` is null/);
  assert.match(sql, /not \(`topic` in \(\?, \?, \?\) and `status` = \?\)/);
  assert.deepEqual(bindings, [30, ...COMPLIANCE_TOPICS, 'failed']);
});
