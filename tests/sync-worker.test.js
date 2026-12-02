// The full sync job.
//
// Three properties are checked here above all, because all three are ways for
// two runs or one crashed run to corrupt a mirror rather than merely fail:
//
//   1. the lock is renewed while the run is alive and the run stops the moment
//      it discovers it no longer holds it;
//   2. a job that finds an export already running joins it instead of paying
//      for a second one;
//   3. nothing is deleted unless the run can prove it saw the whole catalogue.
//
// Redis is real (locks are a claim about Redis, not about our code). Shopify
// and the download are fakes: what a bulk export does is already covered by
// the real export in tests/fixtures.

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {
  createSyncProcessor,
  signalBulkFinished,
  SyncIncompleteError,
  FULL_SYNC_KEY,
  DELETION_WATCH_KEY,
  deletionNotice,
  LOCK_TTL_MS,
  enqueueFullSync,
  fullSyncDeduplicationId,
  enqueueCatalogChecks,
  catalogChecksDeduplicationId,
  CATALOG_CHECKS_EVERY_MS,
  RECONCILE_EVERY_MS,
  enqueueLabNotices,
  labNoticesDeduplicationId,
  LAB_NOTICES_EVERY_MS,
  DESCRIPTION_BACKFILL_PRIORITY,
  enqueueProductRefetch,
  refetchDeduplicationId,
  registerSyncTriggers,
  refreshShopCurrency,
  RECONCILE_KEY,
  SYNC_RUNS_KEY,
} from '../src/workers/sync.js';
import {
  keys,
  acquireLock,
  releaseLock,
  startLockHeartbeat,
  LockLostError,
  closeRedis,
} from '../src/core/redis.js';
import {BULK_STATUS} from '../src/connectors/shopify/bulk.js';
import {TokenRefreshUnavailableError, NeedsReauthError} from '../src/connectors/shopify/auth.js';
import {REFRESH_RETRY_MS} from '../src/workers/shop-guard.js';
import {QUEUE_SYNC} from '../src/core/queue.js';
import {Hooks} from '../src/core/hooks.js';
import {testConfig, silentLog, caughtAsync} from './helpers/env.js';
import {shopRow, ctxShop} from './helpers/shop.js';
import {connectRedis, SKIP_MESSAGE} from './helpers/redis.js';
import {asCoreRepo, asTenantRepo, asLiveNode} from './helpers/fakes.js';

const config = testConfig();
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const REAL_EXPORT = readFileSync(path.join(FIXTURES, 'products-bulk.jsonl'), 'utf8');

// What the fixture contains, as Shopify reported it (S-30).
const FIXTURE = {products: 17, variants: 26, rootObjectCount: 17};

const SKIP = SKIP_MESSAGE;

const SHOP_ROW = shopRow({id: 77, shop_domain: 'sync-test.myshopify.com'});

let redis = null;
let reachable = false;

test.before(async () => {
  redis = await connectRedis(config);
  reachable = redis !== null;
});

test.beforeEach(async () => {
  if (!reachable) return;
  await redis.del(keys.lockSync(config, SHOP_ROW.id));
  await redis.del(keys.syncSignal(config, SHOP_ROW.id));
});

test.after(async () => {
  if (redis) await redis.quit();
  await closeRedis();
});

// ─── Fakes ────────────────────────────────────────────────────────────────────

// An in-memory stand-in for the tenant side: sync_state and the mirror.
// `discrepancies` - the rule of discrepancies reads and records there after a
// re-fetch (stage 5, step 5) and a full sync's batch (D-104 item 4);
// `tombstoned` - the re-fetched product was deleted; `tombstonedIds` - the
// products of a batch the write leaves out as deleted.
function fakeCtx({mirrorProducts = [], discrepancies = {watched: async () => []}, tombstoned = false, tombstonedIds = []} = {}) {
  const state = new Map();
  const calls = {writes: [], deletes: [], staleQueries: []};
  let stale = [...mirrorProducts];

  return {
    calls,
    // Built by createTenantContext, as in production (tests/helpers/shop.js).
    shop: ctxShop(SHOP_ROW, config),
    log: silentLog(),
    repo: asTenantRepo({
      // The database's clock, fixed: the run's recorded times come from here.
      clock: {now: async () => new Date('2026-09-23T13:00:00.000Z')},
      syncState: {
        get: async (key) => state.get(key) ?? null,
        set: async (key, value) => {
          state.set(key, value);
        },
      },
      mirror: {
        writeProduct: async (args) => {
          calls.singleWrites = calls.singleWrites ?? [];
          calls.singleWrites.push(args);
          if (tombstoned) return {skipped: 'tombstoned', variants: 0, variantsRemoved: 0};
          return {variants: args.variants.length, variantsRemoved: 0};
        },
        writeProducts: async (groups, options) => {
          calls.writes.push({count: groups.length, options});
          const gone = groups.map((group) => Number(group.product.id)).filter((id) => tombstonedIds.includes(id));
          return {products: groups.length - gone.length, variants: 0, variantsRemoved: 0, tombstoned: gone};
        },
        staleProductIds: async (before) => {
          calls.staleQueries.push(before);
          return stale;
        },
        deleteProducts: async (ids) => {
          calls.deletes.push(ids);
          stale = [];
          return {products: ids.length, variants: 0};
        },
      },
      discrepancies,
    }),
  };
}

// A Shopify client scripted per query label.
function fakeClient({
  operations = [],
  productsCount = {count: FIXTURE.products, precision: 'EXACT'},
  startId = 'gid://shopify/BulkOperation/1',
  // Shopify's clock, as the creation answer carries it.
  createdAt = '2026-09-23T13:12:46Z',
  // Shop.currencyCode (S-46); a thrown error stands for a failed request.
  currency = 'EUR',
} = {}) {
  const statuses = [...operations];
  const calls = [];
  const shops = [];

  return {
    calls,
    shops,
    async request(shop, query, options = {}) {
      const label = options.label ?? 'unlabelled';
      calls.push(label);
      shops.push(shop);

      if (label === 'shopCurrency') {
        if (currency instanceof Error) throw currency;
        return {shop: {currencyCode: currency}};
      }
      if (label === 'productsCount') return {productsCount};
      if (label === 'bulkOperationRunQuery') {
        return {
          bulkOperationRunQuery: {
            bulkOperation: {id: startId, status: 'CREATED', createdAt},
            userErrors: [],
          },
        };
      }
      if (label === 'bulkOperationStatus') {
        // Hand out the scripted statuses in order, then keep repeating the last
        // one: the resume check and the wait loop both ask, and a drained
        // script would look like an operation that vanished.
        const current = statuses[0];
        if (statuses.length > 1) statuses.shift();
        return {bulkOperation: current};
      }
      throw new Error(`unexpected query label ${label}`);
    },
  };
}

function completedOperation(overrides = {}) {
  return {
    id: 'gid://shopify/BulkOperation/1',
    status: BULK_STATUS.COMPLETED,
    errorCode: null,
    objectCount: String(FIXTURE.products + FIXTURE.variants),
    rootObjectCount: String(FIXTURE.rootObjectCount),
    fileSize: '17514',
    url: 'https://storage.shopify.test/result.jsonl',
    partialDataUrl: null,
    ...overrides,
  };
}

function fixtureFetch(text = REAL_EXPORT) {
  return async () => ({
    ok: true,
    status: 200,
    body: (async function* stream() {
      yield new TextEncoder().encode(text);
    })(),
  });
}

function fakeJob(overrides = {}) {
  return {
    id: 'job-1',
    name: 'full_sync',
    data: {shopId: SHOP_ROW.id, shopDomain: SHOP_ROW.shop_domain},
    deferred: [],
    async moveToDelayed(at) {
      this.deferred.push(at);
    },
    ...overrides,
  };
}

// The currencies written to sbe_core, as setShopCurrency receives them (D-060).
const currenciesWritten = [];

// The full syncs a run asks for. The tests share Redis and the queue name with
// the running app, so a real enqueue would land a test shop's job in the live
// queue - which is what the first run of the deferral test below did.
const fullSyncsQueued = [];
// And the catalogue's checks a finished run queues (stage 8, step 3) - for
// the same reason.
const checksQueued = [];

function processorWith({
  client,
  ctx,
  fetchImpl = fixtureFetch(),
  hooks = null,
  shop = SHOP_ROW,
  enqueueFull = async (_config, payload) => fullSyncsQueued.push(payload),
  enqueueShopChecks = async (_config, payload) => checksQueued.push(payload),
}) {
  // A virtual clock. Sleeping advances it, so a five-second poll gap costs
  // nothing in test time and the loop cannot spin on a real clock instead.
  let clock = 1_000_000;

  return createSyncProcessor({
    config,
    log: silentLog(),
    hooks,
    client,
    redis,
    repo: asCoreRepo({
      findShopByDomain: async () => shop,
      setShopCurrency: async (_config, shopId, currency) => currenciesWritten.push({shopId, currency}),
    }),
    fetchImpl,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    // The context is built from the shop row in production; injected here so
    // the test does not need a tenant database to say what it has to say.
    createContext: () => ctx,
    enqueueFull,
    enqueueShopChecks,
  });
}

// ─── 2. The lock and its heartbeat ────────────────────────────────────────────

test('a held lock is renewed and outlives its own TTL', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const key = keys.lockSync(config, SHOP_ROW.id);
  const token = await acquireLock(redis, key, 900);
  const heartbeat = startLockHeartbeat(redis, key, token, {ttlMs: 900, everyMs: 150});

  try {
    await new Promise((resolve) => setTimeout(resolve, 1500));

    // Without renewal the key would have expired 600 ms ago.
    assert.equal(await redis.exists(key), 1);
    assert.equal(heartbeat.lost, false);
    heartbeat.assertHeld();
  } finally {
    heartbeat.stop();
    await releaseLock(redis, key, token);
  }
});

test('a lock taken over by somebody else is noticed, and the run must stop', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const key = keys.lockSync(config, SHOP_ROW.id);
  const token = await acquireLock(redis, key, 5000);
  const heartbeat = startLockHeartbeat(redis, key, token, {ttlMs: 5000, everyMs: 100});

  try {
    // Simulate what a TTL expiry plus a second worker looks like from here.
    await redis.set(key, 'somebody-else');
    await new Promise((resolve) => setTimeout(resolve, 300));

    assert.equal(heartbeat.lost, true);
    assert.throws(() => heartbeat.assertHeld(), LockLostError);
  } finally {
    heartbeat.stop();
    await redis.del(key);
  }
});

test('the lock is released when the run finishes, not left to expire', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx();
  const client = fakeClient({operations: [completedOperation()]});

  await processorWith({client, ctx})(fakeJob());

  assert.equal(await redis.exists(keys.lockSync(config, SHOP_ROW.id)), 0);
});

test('a second run does not start on top of the first: it is deferred', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const key = keys.lockSync(config, SHOP_ROW.id);
  const held = await acquireLock(redis, key, LOCK_TTL_MS);

  try {
    const ctx = fakeCtx();
    const client = fakeClient({operations: [completedOperation()]});
    const job = fakeJob();

    const error = await caughtAsync(() => processorWith({client, ctx})(job, 'bull-token'));

    assert.equal(error.name, 'DelayedError');
    assert.equal(job.deferred.length, 1);
    // Nothing was started and nothing was written.
    assert.deepEqual(client.calls, []);
    assert.deepEqual(ctx.calls.writes, []);
  } finally {
    await releaseLock(redis, key, held);
  }
});

// ─── A token refresh that could not reach Shopify (Q-033, D-062) ─────────────
//
// The network, a 429 or a 5xx during a token refresh is passing trouble: the
// job goes back to the queue for a minute - a reschedule, not a failed attempt
// - and nothing about the shop changes. A refusal is not deferred here: the job
// fails, the shop is flagged by auth.js, and the shop guard defers what comes
// after until someone opens the app.

// Every request fails with `error`, as getAccessToken inside the real client
// would throw it before the request goes out.
function failingClient(error) {
  const calls = [];
  return {
    calls,
    async request(_shop, _query, options = {}) {
      calls.push(options.label ?? 'unlabelled');
      throw error;
    },
  };
}

test('a token refresh that met passing trouble defers the job for a minute, whatever the job', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const queuedBefore = fullSyncsQueued.length;
  for (const job of [fakeJob(), fakeJob({name: 'reconcile'}), refetchJob()]) {
    const client = failingClient(new TokenRefreshUnavailableError(SHOP_ROW.id, 'fetch failed'));
    const ctx = fakeCtx();
    // A mark to count changes from, so the reconciliation asks Shopify rather
    // than handing the work to a full sync.
    await ctx.repo.syncState.set(RECONCILE_KEY, {highWater: '2026-09-23T12:00:00Z'});
    const before = Date.now();

    const error = await caughtAsync(() => processorWith({client, ctx})(job, 'bull-token'));

    assert.equal(error?.name, 'DelayedError', job.name);
    assert.equal(job.deferred.length, 1, `${job.name}: deferred once`);
    const waited = job.deferred[0] - before;
    assert.ok(waited >= REFRESH_RETRY_MS && waited < REFRESH_RETRY_MS + 5000, `${job.name}: ${waited} ms`);
    assert.ok(client.calls.length > 0, `${job.name}: it did try`);
  }
  // The lock of the full sync and the reconciliation went with the job, and no
  // full sync was asked for in its place.
  assert.equal(await redis.exists(keys.lockSync(config, SHOP_ROW.id)), 0);
  assert.equal(fullSyncsQueued.length, queuedBefore);
});

test('a refused refresh is not deferred by the job: it fails, and the shop guard takes it from there', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const job = fakeJob();
  const client = failingClient(new NeedsReauthError(SHOP_ROW.id, 'refresh was rejected: 401'));

  const error = await caughtAsync(() => processorWith({client, ctx: fakeCtx()})(job, 'bull-token'));

  assert.ok(error instanceof NeedsReauthError);
  assert.equal(job.deferred.length, 0);
});

// ─── 3. Resuming ──────────────────────────────────────────────────────────────

test('a run that finds its own export still going joins it instead of starting another', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx();
  await ctx.repo.syncState.set(FULL_SYNC_KEY, {
    status: 'running',
    operationId: 'gid://shopify/BulkOperation/1',
    runStartedAt: '2026-09-22 10:00:00.000',
  });

  const client = fakeClient({
    operations: [
      {id: 'gid://shopify/BulkOperation/1', status: BULK_STATUS.RUNNING, objectCount: '10'},
      completedOperation(),
    ],
  });

  await processorWith({client, ctx})(fakeJob());

  assert.ok(!client.calls.includes('bulkOperationRunQuery'), 'a second export was started');

  const state = await ctx.repo.syncState.get(FULL_SYNC_KEY);
  assert.equal(state.resumed, true);
  // The boundary for "what is missing" belongs to the run, not to the attempt:
  // resuming with a fresh timestamp would make everything written before the
  // crash look stale and get it deleted.
  assert.equal(state.runStartedAt, '2026-09-22 10:00:00.000');
  assert.equal(ctx.calls.staleQueries[0], '2026-09-22 10:00:00.000');
});

test('a run whose recorded export has already finished collects it without re-exporting', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx();
  await ctx.repo.syncState.set(FULL_SYNC_KEY, {
    status: 'running',
    operationId: 'gid://shopify/BulkOperation/1',
    runStartedAt: '2026-09-22 10:00:00.000',
  });

  const client = fakeClient({operations: [completedOperation()]});

  const result = await processorWith({client, ctx})(fakeJob());

  assert.ok(!client.calls.includes('bulkOperationRunQuery'));
  assert.equal(result.parsedProducts, FIXTURE.products);
});

test('a recorded export that failed is not resumed: a new one is started', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx();
  await ctx.repo.syncState.set(FULL_SYNC_KEY, {
    status: 'running',
    operationId: 'gid://shopify/BulkOperation/0',
    runStartedAt: '2026-09-22 10:00:00.000',
  });

  const client = fakeClient({
    operations: [
      {id: 'gid://shopify/BulkOperation/0', status: BULK_STATUS.FAILED, errorCode: 'TIMEOUT'},
      completedOperation(),
    ],
  });

  await processorWith({client, ctx})(fakeJob());

  assert.ok(client.calls.includes('bulkOperationRunQuery'));
});

// ─── 1. Waiting: the signal and the poll ──────────────────────────────────────

test('the finish signal is what the webhook leaves behind, and the job consumes it', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await signalBulkFinished(config, redis, SHOP_ROW.id, {operationId: 'gid://shopify/BulkOperation/1'});
  assert.ok(await redis.get(keys.syncSignal(config, SHOP_ROW.id)));

  const ctx = fakeCtx();
  const client = fakeClient({
    operations: [
      {id: 'gid://shopify/BulkOperation/1', status: BULK_STATUS.RUNNING, objectCount: '1'},
      completedOperation(),
    ],
  });

  await processorWith({client, ctx})(fakeJob());

  // Consumed, so the next run does not act on a stale one.
  assert.equal(await redis.get(keys.syncSignal(config, SHOP_ROW.id)), null);
});

test('without a signal the poll still gets there', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx();
  const client = fakeClient({
    operations: [
      {id: 'gid://shopify/BulkOperation/1', status: BULK_STATUS.CREATED, objectCount: '0'},
      {id: 'gid://shopify/BulkOperation/1', status: BULK_STATUS.RUNNING, objectCount: '5'},
      completedOperation(),
    ],
  });

  const result = await processorWith({client, ctx})(fakeJob());

  assert.equal(result.parsedProducts, FIXTURE.products);
  assert.equal(client.calls.filter((c) => c === 'bulkOperationStatus').length, 3);
});

// ─── The run itself, and D-044 ────────────────────────────────────────────────

test('a complete run writes the catalogue and deletes what Shopify no longer has', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx({mirrorProducts: [4242]});
  const client = fakeClient({operations: [completedOperation()]});

  const checksBefore = checksQueued.length;
  const result = await processorWith({client, ctx})(fakeJob());

  // The mirror read in full: its checks follow (stage 8, step 3).
  assert.deepEqual(checksQueued.slice(checksBefore).map((q) => [q.shopId, q.reason]), [[SHOP_ROW.id, 'full_sync']]);
  assert.equal(result.parsedProducts, FIXTURE.products);
  assert.equal(result.parsedVariants, FIXTURE.variants);
  assert.deepEqual(ctx.calls.deletes, [[4242]]);

  // Everything written claims to be a complete picture of its product, which is
  // what allows variants to be removed (D-043).
  assert.ok(ctx.calls.writes.every((w) => w.options.complete === true));

  const state = await ctx.repo.syncState.get(FULL_SYNC_KEY);
  assert.equal(state.status, 'done');
  assert.equal(state.complete, true);
  assert.equal(state.deletedProducts, 1);

  // How late a timer ran while the export was parsed and written (I-030;
  // PLAN, stage 4) - in the result and in what Diagnostics reads.
  for (const figures of [result.eventLoop, state.eventLoop]) {
    assert.deepEqual(Object.keys(figures), ['maxMs', 'p99Ms', 'meanMs']);
    assert.ok(Object.values(figures).every((value) => Number.isInteger(value) && value >= 0), JSON.stringify(figures));
  }
});

test('the catalogue is written in batches, not held in memory', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx();
  const client = fakeClient({operations: [completedOperation()]});

  // Seventeen products with a batch of 100 is one flush; the point of the
  // assertion is that a batch boundary exists at all and that every product
  // reached the mirror.
  await processorWith({client, ctx})(fakeJob());

  const written = ctx.calls.writes.reduce((sum, w) => sum + w.count, 0);
  assert.equal(written, FIXTURE.products);
});

// D-104 item 4: an operation over 250 products moves the updatedAt of as many,
// and the next reconciliation hands the hour to a full sync - the rule of
// discrepancies after the write runs on its batches, as on a page of the
// reconciliation.
//
// An export of `count` products of one variant each, cut from a product of the
// fixture and its variant - the shapes Shopify sends - with ids of their own.
const MANY_PRODUCT_ID = 8_400_000_000_000;
const MANY_VARIANT_ID = 45_900_000_000_000;
function manyProductsExport(count, {updatedAt = '2026-09-22T14:18:37Z', price = '10.00'} = {}) {
  const lines = REAL_EXPORT.trim().split('\n').map((line) => JSON.parse(line));
  const product = lines.find((line) => line.id === 'gid://shopify/Product/8297716449349');
  const variant = lines.find((line) => line.__parentId === product.id);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const id = `gid://shopify/Product/${MANY_PRODUCT_ID + i}`;
    out.push(JSON.stringify({...product, id, handle: `many-${i}`, title: `Many ${i}`, updatedAt}));
    out.push(JSON.stringify({
      ...variant,
      id: `gid://shopify/ProductVariant/${MANY_VARIANT_ID + i}`,
      inventoryItem: {id: `gid://shopify/InventoryItem/${47_900_000_000_000 + i}`},
      sku: `many-${i}`,
      price,
      __parentId: id,
    }));
  }
  return `${out.join('\n')}\n`;
}

function manyProductsRun({ctx, count = 150, fetchImpl = fixtureFetch(manyProductsExport(count))}) {
  const client = fakeClient({
    operations: [completedOperation({rootObjectCount: String(count), objectCount: String(count * 2)})],
    productsCount: {count, precision: 'EXACT'},
  });
  return processorWith({client, ctx, fetchImpl})(fakeJob());
}

// A spy of what the rule reads for a full sync, operation 9 over: it wrote the
// variant price of the products `wrote` (indexes into the export) as 12.00 at
// 14:10 by Shopify's clock; the export carries 10.00, updated at 14:18:37 -
// another program's value inside the window.
function fullSyncDiscrepancies({watched = [{id: 9, running: false}], wrote = []} = {}) {
  const written = new Date('2026-09-22T14:10:00.000Z');
  const asked = {watched: 0, writtenOf: [], lastOf: [], lastWrittenAt: 0};
  const recorded = [];
  const ids = new Set(wrote.map((i) => MANY_PRODUCT_ID + i));
  return {
    asked,
    recorded,
    discrepancies: {
      watched: async () => {
        asked.watched += 1;
        return watched;
      },
      writtenOf: async (batchIds, productIds) => {
        asked.writtenOf.push({batchIds, products: productIds.length, ids: productIds.filter((id) => ids.has(id))});
        return productIds.filter((id) => ids.has(id)).map((productId) => {
          const i = productId - MANY_PRODUCT_ID;
          return {id: 500 + i, batch_id: 9, product_id: productId, entity: 'variant', entity_id: MANY_VARIANT_ID + i, field: 'price', new_value: '12.00', remote_applied_at: written};
        });
      },
      lastOf: async (keys) => {
        asked.lastOf.push(keys.map((key) => key.entityId - MANY_VARIANT_ID));
        return new Map(keys.map((key) => [`${key.entity}:${key.entityId}:${key.field}`, {value: '12.00', writtenAt: written, open: false}]));
      },
      lastWrittenAt: async () => {
        asked.lastWrittenAt += 1;
        return written;
      },
      lastTheirs: async () => undefined,
      recordAfterWrite: async (args) => {
        recorded.push(args);
        return true;
      },
    },
  };
}

test('a full sync outside every window asks the rule of discrepancies one thing a run: the operations watched', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const spy = fullSyncDiscrepancies({watched: []});
  const ctx = fakeCtx({discrepancies: spy.discrepancies});

  await manyProductsRun({ctx});

  assert.equal(ctx.calls.writes.length, 2, 'two batches');
  assert.deepEqual([spy.asked.watched, spy.asked.writtenOf, spy.recorded], [1, [], []]);
  assert.deepEqual((await ctx.repo.syncState.get(FULL_SYNC_KEY)).discrepancies, {operations: 0, found: 0, ms: 0});
});

test("a full sync inside an operation's window: another program's value of a product the operation wrote is a discrepancy, the queue held", async (t) => {
  if (!reachable) return t.skip(SKIP);
  const spy = fullSyncDiscrepancies({wrote: [10, 120]});
  const ctx = fakeCtx({discrepancies: spy.discrepancies});

  const result = await manyProductsRun({ctx});

  assert.equal(result.parsedProducts, 150);
  assert.equal(spy.asked.watched, 1, 'read once a run, not once a batch');
  assert.deepEqual(spy.asked.writtenOf, [
    {batchIds: [9], products: 100, ids: [MANY_PRODUCT_ID + 10]},
    {batchIds: [9], products: 50, ids: [MANY_PRODUCT_ID + 120]},
  ], 'one question a batch');
  assert.deepEqual(spy.asked.lastOf, [[10], [120]], 'the values the operation wrote only');
  assert.equal(spy.asked.lastWrittenAt, 1, "the window's end read once a run");
  // Theirs in the mirror's form, a number: the repository keeps it in the
  // digits of the currency (D-109).
  assert.deepEqual(
    spy.recorded.map((found) => [found.batchId, found.change.id, found.ourValue, found.theirValue, found.writtenAt, found.shopifyUpdatedAt, found.hold]),
    [
      [9, 510, '12.00', 10, '2026-09-22 14:10:00.000', '2026-09-22 14:18:37.000', true],
      [9, 620, '12.00', 10, '2026-09-22 14:10:00.000', '2026-09-22 14:18:37.000', true],
    ],
  );
  const state = await ctx.repo.syncState.get(FULL_SYNC_KEY);
  assert.equal(state.status, 'done');
  assert.deepEqual([state.discrepancies.operations, state.discrepancies.found], [1, 2]);
  assert.ok(Number.isInteger(state.discrepancies.ms) && state.discrepancies.ms >= 0, JSON.stringify(state.discrepancies));
});

test("a product a full sync's write left out as deleted is not asked about", async (t) => {
  if (!reachable) return t.skip(SKIP);
  const spy = fullSyncDiscrepancies({wrote: [10, 120]});
  const ctx = fakeCtx({discrepancies: spy.discrepancies, tombstonedIds: [MANY_PRODUCT_ID + 120]});

  await manyProductsRun({ctx});

  assert.deepEqual(spy.asked.writtenOf.map((asked) => [asked.products, asked.ids]), [[100, [MANY_PRODUCT_ID + 10]], [49, []]]);
  assert.deepEqual(spy.recorded.map((found) => found.change.id), [510]);
  assert.equal((await ctx.repo.syncState.get(FULL_SYNC_KEY)).discrepancies.found, 1);
});

test('a short file deletes nothing and fails the job', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx({mirrorProducts: [4242]});
  // Shopify says the export held 20 products; the file has 17.
  const client = fakeClient({operations: [completedOperation({rootObjectCount: '20'})]});

  const error = await caughtAsync(() => processorWith({client, ctx})(fakeJob()));

  assert.ok(error instanceof SyncIncompleteError);
  assert.match(error.message, /parsed 17 products/);
  assert.deepEqual(ctx.calls.deletes, [], 'nothing may be deleted from a short file');

  const state = await ctx.repo.syncState.get(FULL_SYNC_KEY);
  assert.equal(state.status, 'failed');
  assert.equal(state.reason, 'file_short');
  // Both numbers, so the first question has an answer without digging.
  assert.equal(state.parsedProducts, 17);
  assert.equal(state.rootObjectCount, 20);
});

// D-046: a catalogue that changed during the export is a merchant at work, not
// a defect. The mirror is correct, so the run succeeds; only the deletion
// waits for a quieter run.
test('a catalogue that changed size during the export succeeds without deleting', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx({mirrorProducts: [4242]});
  const client = fakeClient({
    operations: [completedOperation()],
    // A product was added while the export ran.
    productsCount: {count: 18, precision: 'EXACT'},
  });

  const result = await processorWith({client, ctx})(fakeJob());

  assert.equal(result.parsedProducts, FIXTURE.products);
  assert.deepEqual(ctx.calls.deletes, []);

  const state = await ctx.repo.syncState.get(FULL_SYNC_KEY);
  assert.equal(state.status, 'done_no_deletion');
  assert.equal(state.reason, 'count_drift');
  assert.equal(state.productsCount, 18);
  // The distinction the diagnostics page shows: the mirror IS current, the
  // removals are what is outstanding.
  assert.equal(state.mirrorCurrent, true);
  assert.equal(state.complete, false);
});

// a) The count is asked for the moment the export completes, not when the run
// starts: on a large catalogue the difference is minutes of drift window.
test('the product count is read after the export completes and before the file', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx();
  const client = fakeClient({operations: [completedOperation()]});

  await processorWith({client, ctx})(fakeJob());

  const countIndex = client.calls.indexOf('productsCount');
  const lastStatus = client.calls.lastIndexOf('bulkOperationStatus');

  assert.ok(countIndex > lastStatus, 'the count was read before the export finished');
  // And before the file was read, which is the other half of the window.
  assert.ok(ctx.calls.writes.length > 0);
});

// c) Deletion bookkeeping: when it last actually ran, and how many drifts in a
// row have happened since.
test('a run that deleted records when deletion last happened', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx({mirrorProducts: [4242]});
  const client = fakeClient({operations: [completedOperation()]});

  await processorWith({client, ctx})(fakeJob());

  const watch = await ctx.repo.syncState.get(DELETION_WATCH_KEY);
  assert.ok(watch.lastDeletionAt, 'the date of the last real deletion is kept');
  assert.equal(watch.lastDeletedProducts, 1);
  assert.equal(watch.consecutiveDrifts, 0);
});

test('drifts in a row are counted, and a run that deletes resets the streak', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx({mirrorProducts: [4242]});
  const drifting = () =>
    processorWith({
      client: fakeClient({
        operations: [completedOperation()],
        productsCount: {count: 18, precision: 'EXACT'},
      }),
      ctx,
    })(fakeJob());

  await drifting();
  await drifting();
  await drifting();

  let watch = await ctx.repo.syncState.get(DELETION_WATCH_KEY);
  assert.equal(watch.consecutiveDrifts, 3);
  assert.ok(watch.lastDriftAt);

  await processorWith({client: fakeClient({operations: [completedOperation()]}), ctx})(fakeJob());

  watch = await ctx.repo.syncState.get(DELETION_WATCH_KEY);
  assert.equal(watch.consecutiveDrifts, 0);
});

test('the diagnostics notice appears only when it should, and is not an alarm', () => {
  const now = Date.parse('2026-09-22T12:00:00Z');
  const day = 86_400_000;

  // Healthy: deleted recently, no drift streak.
  assert.equal(
    deletionNotice({lastDeletionAt: '2026-09-21T12:00:00Z', consecutiveDrifts: 1}, now),
    null
  );

  // Nothing recorded yet - a shop that has never synced is not overdue.
  assert.equal(deletionNotice(null, now), null);
  assert.equal(deletionNotice({}, now), null);

  const overdue = deletionNotice(
    {lastDeletionAt: new Date(now - 8 * day).toISOString(), consecutiveDrifts: 1},
    now
  );
  assert.equal(overdue.reason, 'no_deletion_recently');
  assert.equal(overdue.daysSinceDeletion, 8);

  const streak = deletionNotice(
    {lastDeletionAt: new Date(now - day).toISOString(), consecutiveDrifts: 3},
    now
  );
  assert.equal(streak.reason, 'drift_streak');
  assert.equal(streak.consecutiveDrifts, 3);
});

// S-25: above 10000 the count is not exact unless asked for it, and an
// inexact count is no basis for deleting a merchant's products.
test('an inexact product count deletes nothing', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx({mirrorProducts: [4242]});
  const client = fakeClient({
    operations: [completedOperation()],
    productsCount: {count: FIXTURE.products, precision: 'AT_LEAST'},
  });

  await caughtAsync(() => processorWith({client, ctx})(fakeJob()));

  assert.deepEqual(ctx.calls.deletes, []);
});

test('an export that failed records that a partial file existed, and applies none of it', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx({mirrorProducts: [4242]});
  const client = fakeClient({
    operations: [
      completedOperation({
        status: BULK_STATUS.FAILED,
        errorCode: 'TIMEOUT',
        url: null,
        partialDataUrl: 'https://storage.shopify.test/partial.jsonl',
        objectCount: '900',
      }),
    ],
  });

  const error = await caughtAsync(() => processorWith({client, ctx})(fakeJob()));

  assert.ok(error instanceof SyncIncompleteError);
  assert.deepEqual(ctx.calls.writes, [], 'a partial file is not applied to the mirror');
  assert.deepEqual(ctx.calls.deletes, []);

  const state = await ctx.repo.syncState.get(FULL_SYNC_KEY);
  assert.equal(state.status, 'failed');
  assert.equal(state.reason, 'bulk_operation_not_completed');
  // The fact, not the signed URL: the URL is a credential of sorts and it
  // expires in a week anyway. How much was collected is the useful part.
  assert.equal(state.partialDataAvailable, true);
  assert.equal(state.objectCount, 900);
  assert.equal(state.partialDataUrl, undefined);
});

test('orphaned lines block deletion even when the counts line up', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx({mirrorProducts: [4242]});
  // One extra variant line pointing at a product that is not in the file.
  const withOrphan = `${REAL_EXPORT.trimEnd()}\n${JSON.stringify({
    id: 'gid://shopify/ProductVariant/999999',
    __parentId: 'gid://shopify/Product/999999',
  })}\n`;

  const client = fakeClient({operations: [completedOperation()]});

  const error = await caughtAsync(() =>
    processorWith({client, ctx, fetchImpl: fixtureFetch(withOrphan)})(fakeJob())
  );

  assert.ok(error instanceof SyncIncompleteError);
  assert.deepEqual(ctx.calls.deletes, []);

  const state = await ctx.repo.syncState.get(FULL_SYNC_KEY);
  assert.equal(state.orphanLines, 1);
});

test('a finished sync tells the extensions about it', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const fired = [];
  const hooks = {
    doAction: async (name, _ctx, payload) => fired.push({name, payload}),
  };

  const ctx = fakeCtx();
  const client = fakeClient({operations: [completedOperation()]});

  await processorWith({client, ctx, hooks})(fakeJob());

  assert.equal(fired.length, 1);
  assert.equal(fired[0].name, 'sync.completed');
  assert.equal(fired[0].payload.products, FIXTURE.products);
  assert.equal(typeof fired[0].payload.durationMs, 'number');
});

// ─── Queueing ─────────────────────────────────────────────────────────────────

// ─── D-047: becoming active is the only install signal we get ─────────────────

test('a shop becoming active queues a full sync, whatever it was before', async () => {
  const queued = [];
  const hooks = new Hooks({log: silentLog()});

  registerSyncTriggers({
    config,
    hooks,
    log: silentLog(),
    enqueue: async (_config, payload) => queued.push(payload),
  });

  const shop = shopRow({id: 5, shop_domain: 'x.myshopify.com'});

  await hooks.doAction('shop.installed', {shop}, {previousStatus: 'uninstalled'});
  await hooks.doAction('shop.installed', {shop}, {previousStatus: 'redacted'});
  await hooks.doAction('shop.installed', {shop}, {previousStatus: 'installing'});

  assert.deepEqual(queued.map((q) => q.reason), [
    'became_active_from_uninstalled',
    'became_active_from_redacted',
    'became_active_from_installing',
  ]);

  // A reinstall over a kept database is the dangerous one: the mirror in it is
  // as old as the gap, and no webhook arrived during it (S-31, D-047). It must
  // not depend on sync_state being empty.
  assert.equal(queued.length, 3);
});

// ─── D-060: the shop's currency ───────────────────────────────────────────────

test('a full sync reads the shop\'s currency first and keeps it in sbe_core', async (t) => {
  if (!reachable) return t.skip(SKIP);
  currenciesWritten.length = 0;

  const client = fakeClient({operations: [completedOperation()], currency: 'PLN'});
  const result = await processorWith({client, ctx: fakeCtx()})(fakeJob());

  assert.equal(result.parsedProducts, FIXTURE.products);
  assert.equal(client.calls[0], 'shopCurrency', 'asked at the start of the run');
  assert.equal(client.shops[0].domain, SHOP_ROW.shop_domain);
  assert.deepEqual(currenciesWritten, [{shopId: SHOP_ROW.id, currency: 'PLN'}]);
});

test('a currency that cannot be read fails nothing and writes nothing', async (t) => {
  if (!reachable) return t.skip(SKIP);
  currenciesWritten.length = 0;

  for (const currency of [new Error('connection reset'), 'not a code', null]) {
    const client = fakeClient({operations: [completedOperation()], currency});
    const result = await processorWith({client, ctx: fakeCtx()})(fakeJob());
    assert.equal(result.parsedProducts, FIXTURE.products, `the sync still ran (${currency})`);
  }
  assert.deepEqual(currenciesWritten, []);
});

// Stage 7, step 4b (R-106 a): the same answer carries the shop's own id - its
// number is kept, written on its own: a failure of one does not keep the other.
test('the shop\'s number in Shopify comes with the currency: written once, not again while the same; a failure of either keeps the other', async () => {
  const written = [];
  const numbers = [];
  const answer = {shop: {id: 'gid://shopify/Shop/548380009', currencyCode: 'CZK'}};
  const api = {request: async () => answer};
  // ctx.shop, as every caller passes it (I-051).
  const shop = ctxShop(shopRow({id: 5, shop_domain: 'x.myshopify.com'}));
  const repo = asCoreRepo({
    setShopCurrency: async (_config, shopId, currency) => written.push({shopId, currency}),
    setShopifyShopId: async (_config, shopId, number) => numbers.push({shopId, number}),
  });
  assert.equal(await refreshShopCurrency({config, api, shop, repo, log: silentLog()}), 'CZK');
  assert.deepEqual([written, numbers], [[{shopId: 5, currency: 'CZK'}], [{shopId: 5, number: '548380009'}]]);
  // The number known already - not written again.
  await refreshShopCurrency({config, api, shop: ctxShop(shopRow({id: 5, shop_domain: 'x.myshopify.com', shopify_shop_id: 548380009})), repo, log: silentLog()});
  assert.equal(numbers.length, 1);
  // The number cannot be kept: the currency is all the same.
  const failing = asCoreRepo({
    setShopCurrency: async (_config, shopId, currency) => written.push({shopId, currency}),
    setShopifyShopId: async () => { throw new Error('the database went away'); },
  });
  assert.equal(await refreshShopCurrency({config, api, shop, repo: failing, log: silentLog()}), 'CZK');
  // No usable id - the currency all the same.
  assert.equal(await refreshShopCurrency({config, api: {request: async () => ({shop: {id: 'gid://partners/Shop/1', currencyCode: 'EUR'}})}, shop, repo, log: silentLog()}), 'EUR');
  assert.equal(numbers.length, 1);
});

test('installation reads the currency too, when the web gives the trigger a client', async () => {
  const hooks = new Hooks({log: silentLog()});
  const asked = [];
  const written = [];

  registerSyncTriggers({
    config,
    hooks,
    log: silentLog(),
    enqueue: async () => {},
    client: {
      async request(shop, _query, {label}) {
        asked.push({label, domain: shop.domain});
        return {shop: {currencyCode: 'CZK'}};
      },
    },
    repo: asCoreRepo({setShopCurrency: async (_config, shopId, currency) => written.push({shopId, currency})}),
  });

  const shop = shopRow({id: 5, shop_domain: 'x.myshopify.com'});
  await hooks.doAction('shop.installed', {shop}, {previousStatus: 'uninstalled'});

  // Addressed by ctx.shop.domain, built from the row by createTenantContext (I-051).
  assert.deepEqual(asked, [{label: 'shopCurrency', domain: 'x.myshopify.com'}]);
  assert.deepEqual(written, [{shopId: 5, currency: 'CZK'}]);
});

// ─── Queueing: one run per shop, and the next one after it ────────────────────
//
// Against a real queue, on a name of its own so a dev worker running next door
// cannot pick these jobs up and make the assertions depend on timing.

const DEDUP_QUEUE = 'sync-dedup-test';

async function withTestQueue(fn) {
  const {Queue} = await import('bullmq');
  const queue = new Queue(DEDUP_QUEUE, {connection: redis, prefix: config.redis.queuePrefix});
  await queue.obliterate({force: true}).catch(() => {});

  try {
    return await fn(queue);
  } finally {
    await queue.obliterate({force: true}).catch(() => {});
    await queue.close();
  }
}

test('a second sync request is ignored while the first is still unfinished', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await withTestQueue(async (queue) => {
    const first = await enqueueFullSync(
      config,
      {shopId: SHOP_ROW.id, shopDomain: SHOP_ROW.shop_domain, reason: 'first'},
      queue
    );

    const second = await enqueueFullSync(
      config,
      {shopId: SHOP_ROW.id, shopDomain: SHOP_ROW.shop_domain, reason: 'second'},
      queue
    );

    // The second add returns the job holding the deduplication key - the first
    // one - and no new job exists.
    assert.equal(second.id, first.id);
    assert.equal(await queue.getWaitingCount(), 1);

    const stored = await queue.getJob(first.id);
    assert.equal(stored.data.reason, 'first', 'the queued run was replaced');

    assert.equal(
      await queue.getDeduplicationJobId(fullSyncDeduplicationId(SHOP_ROW.id)),
      first.id
    );
  });
});

test('once the run finishes, the next request queues normally', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const {Worker} = await import('bullmq');

  await withTestQueue(async (queue) => {
    const first = await enqueueFullSync(
      config,
      {shopId: SHOP_ROW.id, shopDomain: SHOP_ROW.shop_domain, reason: 'first'},
      queue
    );

    // Let a worker take it to completion: the deduplication key is released on
    // completion or failure, and nothing else releases it.
    //
    // The connection is duplicated (a Worker needs maxRetriesPerRequest null)
    // and closed here by hand: BullMQ does not close a connection it was
    // handed, and one left open keeps the test process alive for good.
    const workerConnection = redis.duplicate({maxRetriesPerRequest: null});
    const worker = new Worker(DEDUP_QUEUE, async () => 'ok', {
      connection: workerConnection,
      prefix: config.redis.queuePrefix,
    });

    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('the job never completed')), 10_000);
        worker.once('completed', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    } finally {
      await worker.close();
      await workerConnection.quit();
    }

    const second = await enqueueFullSync(
      config,
      {shopId: SHOP_ROW.id, shopDomain: SHOP_ROW.shop_domain, reason: 'second'},
      queue
    );

    // A different job, carrying the new request - not the old one returned
    // again, and not silence.
    assert.notEqual(second.id, first.id);
    const stored = await queue.getJob(second.id);
    assert.equal(stored.data.reason, 'second');
  });
});

test('the deduplication id is per shop, so two shops do not block each other', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await withTestQueue(async (queue) => {
    await enqueueFullSync(config, {shopId: 1, shopDomain: 'a.myshopify.com'}, queue);
    await enqueueFullSync(config, {shopId: 2, shopDomain: 'b.myshopify.com'}, queue);

    assert.equal(await queue.getWaitingCount(), 2);
    assert.notEqual(fullSyncDeduplicationId(1), fullSyncDeduplicationId(2));
  });
});

// Runs every job waiting in the queue with `handler`, then stops. The same
// care as above: a connection of its own, closed by hand.
async function drain(queue, handler) {
  const {Worker} = await import('bullmq');
  const expected = await queue.count();
  const workerConnection = redis.duplicate({maxRetriesPerRequest: null});
  let done = 0;
  const worker = new Worker(DEDUP_QUEUE, handler, {connection: workerConnection, prefix: config.redis.queuePrefix});
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${done} of ${expected} jobs completed`)), 10_000);
      worker.on('completed', () => {
        done += 1;
        if (done === expected) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
  } finally {
    await worker.close();
    await workerConnection.quit();
  }
}

test('the catalogue\'s checks are held for less than the reconciliation\'s hour: its own request next hour always passes', () => {
  // The key lives from the last add; the reconciliation's run ends seconds
  // after the tick. An hour's term would drop every other hour's checks.
  assert.ok(CATALOG_CHECKS_EVERY_MS <= RECONCILE_EVERY_MS - 5 * 60_000, `${CATALOG_CHECKS_EVERY_MS} of ${RECONCILE_EVERY_MS}`);
  assert.ok(CATALOG_CHECKS_EVERY_MS >= 30 * 60_000, 'and still a throttle');
});

test('the catalogue\'s checks: a request in the term after a finished run is still dropped - the throttle, not the simple mode (R-151)', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await withTestQueue(async (queue) => {
    const job = {shopId: SHOP_ROW.id, shopDomain: SHOP_ROW.shop_domain, reason: 'full_sync'};
    const first = await enqueueCatalogChecks(config, job, queue);
    assert.equal((await enqueueCatalogChecks(config, {...job, reason: 'reconcile'}, queue)).id, first.id, 'while it waits');

    await drain(queue, async () => 'checked');
    assert.equal(await queue.getCompletedCount(), 1);

    // Finished, and still the id holds - a full sync's would be free by now
    // (the test above): no second run within the term.
    const again = await enqueueCatalogChecks(config, {...job, reason: 'reconcile'}, queue);
    assert.equal(again.id, first.id);
    assert.equal(await queue.getWaitingCount(), 0);
    assert.equal(await queue.getDeduplicationJobId(catalogChecksDeduplicationId(SHOP_ROW.id)), first.id);
    const left = await redis.pttl(`${config.redis.queuePrefix}:${DEDUP_QUEUE}:de:${catalogChecksDeduplicationId(SHOP_ROW.id)}`);
    assert.ok(left > CATALOG_CHECKS_EVERY_MS - 60_000 && left <= CATALOG_CHECKS_EVERY_MS, `the term holds: ${left} ms left`);

    // Another shop is not held by it.
    const other = await enqueueCatalogChecks(config, {...job, shopId: SHOP_ROW.id + 1}, queue);
    assert.notEqual(other.id, first.id);
  });
});

test('the lab\'s notices of a shop: held for their term after a finished run, as the checks (stage 8, step 4)', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await withTestQueue(async (queue) => {
    const first = await enqueueLabNotices(config, {shopId: SHOP_ROW.id, shopDomain: SHOP_ROW.shop_domain}, queue);
    await drain(queue, async () => 'looked');
    const again = await enqueueLabNotices(config, {shopId: SHOP_ROW.id, shopDomain: SHOP_ROW.shop_domain}, queue);
    assert.equal(again.id, first.id);
    assert.equal(await queue.getWaitingCount(), 0);
    const left = await redis.pttl(`${config.redis.queuePrefix}:${DEDUP_QUEUE}:de:${labNoticesDeduplicationId(SHOP_ROW.id)}`);
    assert.ok(left > LAB_NOTICES_EVERY_MS - 60_000 && left <= LAB_NOTICES_EVERY_MS, `${left} ms left`);
  });
});

test('the backfill of descriptions goes below the queue\'s own work: a plain job queued after it still runs first (stage 8, step 3)', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await withTestQueue(async (queue) => {
    const backfill = await enqueueFullSync(config, {shopId: 1, shopDomain: 'a.myshopify.com', reason: 'description_backfill'}, queue,
      {priority: DESCRIPTION_BACKFILL_PRIORITY});
    await enqueueFullSync(config, {shopId: 2, shopDomain: 'b.myshopify.com', reason: 'install'}, queue);
    assert.equal(backfill.opts.priority, DESCRIPTION_BACKFILL_PRIORITY);
    assert.equal(await queue.getPrioritizedCount(), 1);

    const order = [];
    await drain(queue, async (job) => order.push(job.data.reason));
    assert.deepEqual(order, ['install', 'description_backfill']);
  });
});

test('an urgent full sync that meets the backfill of its shop waiting below the rest lifts it to the plain list - not last in the queue (R-157 b)', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await withTestQueue(async (queue) => {
    const backfill = await enqueueFullSync(config, {shopId: 1, shopDomain: 'a.myshopify.com', reason: 'description_backfill'}, queue,
      {priority: DESCRIPTION_BACKFILL_PRIORITY});
    // Another shop's prioritized job, above the backfill.
    await enqueueFullSync(config, {shopId: 3, shopDomain: 'c.myshopify.com', reason: 'other_backfill'}, queue, {priority: 1});
    await enqueueFullSync(config, {shopId: 2, shopDomain: 'b.myshopify.com', reason: 'install'}, queue);
    const urgent = await enqueueFullSync(config, {shopId: 1, shopDomain: 'a.myshopify.com', reason: 'manual'}, queue);
    assert.equal(urgent.id, backfill.id, 'deduplicated into it');
    assert.equal(await queue.getPrioritizedCount(), 1);
    assert.equal(await queue.getWaitingCount(), 2);

    const order = [];
    await drain(queue, async (job) => order.push(job.data.reason));
    assert.deepEqual(order, ['install', 'description_backfill', 'other_backfill']);
  });
});

// ─── The re-fetch job (D-043) ─────────────────────────────────────────────────

const REFETCH_PRODUCT_ID = 8297863741509;

function refetchJob(overrides = {}) {
  return fakeJob({
    name: 'product_refetch',
    data: {
      shopId: SHOP_ROW.id,
      shopDomain: SHOP_ROW.shop_domain,
      productId: REFETCH_PRODUCT_ID,
      reason: 'products/update:incomplete_body',
    },
    ...overrides,
  });
}

function refetchVariant(n) {
  return {
    node: {
      id: `gid://shopify/ProductVariant/${9000 + n}`,
      title: `V${n}`,
      sku: `SKU-${n}`,
      barcode: null,
      price: `${10 + n}.00`,
      compareAtPrice: null,
      position: n,
      selectedOptions: [{name: 'Size', value: `S${n}`}],
      inventoryItem: {id: `gid://shopify/InventoryItem/${7000 + n}`},
      updatedAt: '2026-09-22T20:32:16Z',
    },
  };
}

// A client that serves one product across several pages of variants, the way
// the Admin API does for a product with more than 250 of them.
function pagedProductClient(pages) {
  const calls = [];
  return {
    calls,
    async request(shop, _query, {variables, label}) {
      calls.push({label, after: variables.after, shop});
      if (pages === null) return {product: null};

      const index = variables.after === null ? 0 : Number(variables.after.replace('c', ''));
      const variants = pages[index];
      return {
        product: asLiveNode({
          id: `gid://shopify/Product/${REFETCH_PRODUCT_ID}`,
          title: 'SBE test - 150 variants (renamed)',
          handle: 'sbe-test',
          status: 'DRAFT',
          vendor: 'SBE',
          productType: '',
          tags: ['sbe-test'],
          variantsCount: {count: pages.flat().length},
          featuredMedia: null,
          updatedAt: '2026-09-22T20:32:15Z',
          variants: {
            pageInfo: {hasNextPage: index < pages.length - 1, endCursor: `c${index + 1}`},
            edges: variants,
          },
        }, 'pageProduct'),
      };
    },
  };
}

test('a re-fetch reads every page of variants and writes the product as complete', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx();
  const client = pagedProductClient([
    [refetchVariant(1), refetchVariant(2)],
    [refetchVariant(3)],
  ]);

  const result = await processorWith({client, ctx})(refetchJob());

  assert.equal(result.outcome, 'written');
  assert.deepEqual(client.calls.map((c) => c.after), [null, 'c1']);

  const [write] = ctx.calls.singleWrites;
  assert.equal(write.complete, true, 'a full read must be allowed to remove variants');
  assert.equal(write.variants.length, 3);
  assert.equal(write.product.variants_count, 3);
  assert.equal(write.product.price_max, 13);
  // The moment the read began, so a deletion recorded after it still wins.
  assert.match(write.snapshotAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);
});

// Stage 5, step 5 (D-071 item 5): a product whose webhook body was cut short is
// re-fetched, and the rule of discrepancies after the write runs on what the
// re-fetch read - its values now and Shopify's updatedAt.
test('a re-fetch runs the rule of discrepancies on the values it read; not for a deleted product', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const written = new Date('2026-09-22T20:30:00.000Z');
  const recorded = [];
  const asked = [];
  const discrepancies = {
    watched: async () => {
      asked.push('watched');
      return [{id: 9, running: false}];
    },
    writtenOf: async (ids, productIds) => (ids.includes(9) && productIds.includes(REFETCH_PRODUCT_ID)
      ? [{id: 77, batch_id: 9, product_id: REFETCH_PRODUCT_ID, entity: 'variant', entity_id: 9001, field: 'price', new_value: '12.00', remote_applied_at: written}]
      : []),
    lastOf: async () => new Map([['variant:9001:price', {value: '12.00', writtenAt: written, open: false}]]),
    lastWrittenAt: async () => written,
    lastTheirs: async () => undefined,
    recordAfterWrite: async (args) => {
      recorded.push(args);
      return true;
    },
  };
  const read = () => pagedProductClient([[refetchVariant(1), refetchVariant(2)]]);

  assert.equal((await processorWith({client: read(), ctx: fakeCtx({discrepancies})})(refetchJob())).outcome, 'written');
  assert.equal(recorded.length, 1);
  const [found] = recorded;
  // Theirs in the mirror's form; the repository keeps it in the digits of the currency (D-109).
  assert.deepEqual(
    [found.batchId, found.change.id, found.ourValue, found.theirValue, found.writtenAt, found.shopifyUpdatedAt, found.hold],
    [9, 77, '12.00', 11, '2026-09-22 20:30:00.000', '2026-09-22 20:32:15.000', true],
  );

  asked.length = 0;
  assert.equal((await processorWith({client: read(), ctx: fakeCtx({discrepancies, tombstoned: true})})(refetchJob())).outcome, 'skipped_tombstoned');
  assert.deepEqual(asked, [], 'a deleted product is not looked at');
});

test('a product that no longer exists in Shopify is removed, with a tombstone', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx();
  const result = await processorWith({client: pagedProductClient(null), ctx})(refetchJob());

  assert.equal(result.outcome, 'deleted');
  assert.deepEqual(ctx.calls.deletes, [[REFETCH_PRODUCT_ID]]);
});

test('a re-fetch does not wait for the shop lock a full sync holds', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const key = keys.lockSync(config, SHOP_ROW.id);
  const held = await acquireLock(redis, key, LOCK_TTL_MS);

  try {
    const ctx = fakeCtx();
    const job = refetchJob();
    const result = await processorWith({client: pagedProductClient([[refetchVariant(1)]]), ctx})(job);

    assert.equal(result.outcome, 'written');
    assert.deepEqual(job.deferred, []);
  } finally {
    await releaseLock(redis, key, held);
  }
});

// A job queued while the shop was active can run after it was uninstalled.
// Asking for a token then would flag an uninstalled shop needs_reauth.
test('a sync job for a shop that is no longer active ends without touching Shopify', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const client = pagedProductClient([[refetchVariant(1)]]);

  for (const status of ['uninstalled', 'redacted']) {
    const shop = {...SHOP_ROW, status, db_name: status === 'redacted' ? null : SHOP_ROW.db_name};
    assert.equal(await processorWith({client, ctx: fakeCtx(), shop})(refetchJob()), 'ignored');
    assert.equal(await processorWith({client, ctx: fakeCtx(), shop})(fakeJob()), 'ignored');
  }

  assert.deepEqual(client.calls, []);
});

test('a second re-fetch for the same product is dropped while the first waits', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await withTestQueue(async (queue) => {
    const args = {shopId: SHOP_ROW.id, shopDomain: SHOP_ROW.shop_domain, productId: 1, reason: 'a'};

    const first = await enqueueProductRefetch(config, args, queue);
    const second = await enqueueProductRefetch(config, {...args, reason: 'b'}, queue);
    // A different product is its own request.
    await enqueueProductRefetch(config, {...args, productId: 2}, queue);

    assert.equal(second.id, first.id);
    assert.equal(await queue.getWaitingCount(), 2);
    assert.equal(
      await queue.getDeduplicationJobId(refetchDeduplicationId(SHOP_ROW.id, 1)),
      first.id
    );
  });
});

// ─── The shop the Admin API is called with ────────────────────────────────────
//
// The first live full sync failed five times with a bare "fetch failed": the
// processor handed the API client the sbe_core row, whose domain is called
// shop_domain, and the client built https://undefined/admin/... Every fake in
// this file ignored the shop argument, so nothing here noticed. These two do not
// ignore it. The context's shop identity comes from the real createTenantContext
// and a full sbe_core row - in every fakeCtx now, not only here.

test('a full sync calls the Admin API with the shop domain, not with the sbe_core row', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const client = fakeClient({operations: [completedOperation()]});
  await processorWith({client, ctx: fakeCtx()})(fakeJob());

  assert.ok(client.shops.length > 0);
  for (const shop of client.shops) {
    assert.equal(shop.domain, SHOP_ROW.shop_domain);
    assert.equal(shop.id, SHOP_ROW.id);
  }
});

test('a re-fetch calls the Admin API with the shop domain too', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const client = pagedProductClient([[refetchVariant(1)]]);
  await processorWith({client, ctx: fakeCtx()})(refetchJob());

  assert.equal(client.calls[0].shop.domain, SHOP_ROW.shop_domain);
});

// ─── The reconciliation mark a full sync leaves (D-051, I-059) ─────────────────
//
// Whenever the file agreed with itself, the mirror holds everything Shopify had
// when the export was created - so that moment, Shopify's own timestamp, is the
// mark the next reconciliation counts from.

test('a full sync sets the reconciliation mark to the moment its export was created', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx();
  const client = fakeClient({operations: [completedOperation({createdAt: '2026-09-23T11:55:38Z'})]});
  await processorWith({client, ctx})(fakeJob());

  const record = await ctx.repo.syncState.get(RECONCILE_KEY);
  assert.equal(record.highWater, '2026-09-23T11:55:38Z');
  assert.equal(record.highWaterFrom, 'full_sync');
});

test('a full sync keeps a later mark that a reconciliation already set', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx();
  await ctx.repo.syncState.set(RECONCILE_KEY, {
    highWater: '2026-09-23T12:10:00Z',
    highWaterFrom: 'reconcile',
    lastRunAt: '2026-09-23T12:11:00.000Z',
  });
  const client = fakeClient({operations: [completedOperation({createdAt: '2026-09-23T11:55:38Z'})]});
  await processorWith({client, ctx})(fakeJob());

  const record = await ctx.repo.syncState.get(RECONCILE_KEY);
  assert.equal(record.highWater, '2026-09-23T12:10:00Z');
  assert.equal(record.highWaterFrom, 'reconcile');
  assert.equal(record.lastRunAt, '2026-09-23T12:11:00.000Z', 'the rest of the record is left alone');
});

// ─── What a run cost ──────────────────────────────────────────────────────────
//
// The real client reports each answer's extensions.cost through `onCost`; this
// stand-in does the same with a fixed figure, so the sums can be checked
// against the number of requests the run made.

function costingClient(inner, cost = {requested: 10, actual: 7, throttled: false}) {
  return {
    ...inner,
    async request(shop, query, options = {}) {
      const data = await inner.request(shop, query, options);
      options.onCost?.(cost);
      return data;
    },
  };
}

test('a full sync records what it cost, in its own record and in the run history', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx();
  const inner = fakeClient({operations: [completedOperation()]});
  await processorWith({client: costingClient(inner), ctx})(fakeJob({data: {...fakeJob().data, reason: 'manual'}}));

  const requests = inner.calls.length;
  const expected = {requested: 10 * requests, actual: 7 * requests, requests, throttled: 0};
  assert.ok(requests >= 3, 'start, status, count at least');
  assert.deepEqual((await ctx.repo.syncState.get(FULL_SYNC_KEY)).cost, expected);

  const [run] = await ctx.repo.syncState.get(SYNC_RUNS_KEY);
  assert.equal(run.kind, 'full_sync');
  assert.equal(run.outcome, 'done');
  assert.equal(run.jobReason, 'manual');
  assert.deepEqual(run.cost, expected);
});

// The diagnostics page showed Started 46, Finished 51 and Duration 4.2 s:
// whole seconds of 46.937 and 51.077. The record keeps the three on one clock
// and from one reading, and the export's createdAt - Shopify's clock - apart.
test('Started, Finished and Duration are one clock and add up; the export time is kept apart', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx();
  // RUNNING first, so the run waits a poll interval on the virtual clock and
  // the duration is not trivially zero.
  const client = fakeClient({
    operations: [completedOperation({status: BULK_STATUS.RUNNING}), completedOperation()],
  });
  await processorWith({client, ctx})(fakeJob());

  const record = await ctx.repo.syncState.get(FULL_SYNC_KEY);
  assert.ok(record.durationMs > 0, 'the run waited on the virtual clock');
  assert.equal(Date.parse(record.finishedAt) - Date.parse(record.startedAt), record.durationMs);
  assert.equal(record.operationCreatedAt, '2026-09-23T13:12:46Z');
});

test('the run history keeps the newest runs first and no more than twenty', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx();
  const old = Array.from({length: 20}, (_, i) => ({kind: 'reconcile', startedAt: `old-${i}`}));
  await ctx.repo.syncState.set(SYNC_RUNS_KEY, old);

  await processorWith({client: fakeClient({operations: [completedOperation()]}), ctx})(fakeJob());

  const runs = await ctx.repo.syncState.get(SYNC_RUNS_KEY);
  assert.equal(runs.length, 20);
  assert.equal(runs[0].kind, 'full_sync');
  assert.equal(runs[19].startedAt, 'old-18', 'the oldest entry fell off');
});

test('a full sync whose file does not add up leaves the mark alone', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const ctx = fakeCtx();
  const client = fakeClient({
    operations: [completedOperation({createdAt: '2026-09-23T11:55:38Z', rootObjectCount: '99'})],
  });
  const error = await caughtAsync(() => processorWith({client, ctx})(fakeJob()));

  assert.ok(error instanceof SyncIncompleteError);
  assert.equal(await ctx.repo.syncState.get(RECONCILE_KEY), null);
});
