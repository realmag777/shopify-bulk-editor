// The reconciliation (D-051): count what changed since the mark, read it in
// one page if it fits, hand it to a full sync if it does not.
//
// Two halves. The first runs the processor against fakes and pins each
// decision: the fork, the page, the mark, the daily count, the two triggers.
// The second is the case the decision was written for, end to end on a real
// MariaDB with the real webhook and sync processors: the webhook for product A
// is lost, the one for B arrives, and the reconciliation still finds A -
// because its mark comes from the last authoritative read and webhooks do not
// move it.
//
// Shop id 995 is used and dropped afterwards (996 is clock-skew, 997 product
// webhooks).

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createRepositories, dbDateTime} from '../src/core/db/tenant.js';
import {
  createSyncProcessor,
  SYNC_JOB,
  RECONCILE_KEY,
  SYNC_RUNS_KEY,
  RECONCILE_MAX_CHANGES,
  RECONCILE_EVERY_MS,
  COUNT_CHECK_EVERY_MS,
  COUNT_CHECK_SLACK_MS,
  reconcileSince,
  laterMark,
  reconcileDue,
  countCheckDue,
  queueReconcileIfDue,
} from '../src/workers/sync.js';
import {createWebhookProcessor} from '../src/workers/webhook.js';
import {TOPIC} from '../src/connectors/shopify/webhooks.js';
import {
  productRowFromNode,
  variantRowFromNode,
  applyVariantAggregates,
} from '../src/connectors/shopify/mapper.js';
import {Hooks} from '../src/core/hooks.js';
import {keys, acquireLock, releaseLock} from '../src/core/redis.js';
import {testConfig, silentLog} from './helpers/env.js';
import {shopRow, ctxShop} from './helpers/shop.js';
import {connectRedis, SKIP_MESSAGE as REDIS_SKIP} from './helpers/redis.js';
import {asCoreRepo, asTenantRepo, asLiveNode} from './helpers/fakes.js';

const config = testConfig();

// The reconciliation runs under the shop lock (I-068), so every test that runs
// one needs the real Redis: a fake lock would only prove the fake works. The
// shop ids are this file's own (81, 995); nothing else takes their locks.
let redis = null;
const LOCKED_SHOP_IDS = [81, 995];

async function clearLocks() {
  for (const id of LOCKED_SHOP_IDS) await redis.del(keys.lockSync(config, id));
}

test.before(async () => {
  redis = await connectRedis(config);
  if (redis) await clearLocks();
});

test.after(async () => {
  if (redis) {
    await clearLocks();
    await redis.quit();
  }
});

function lockedTest(name, fn) {
  test(name, async (t) => {
    if (!redis) return t.skip(REDIS_SKIP);
    return fn(t);
  });
}

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const BULK_LINES = readFileSync(path.join(FIXTURES, 'products-bulk.jsonl'), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((line) => JSON.parse(line));
const UPDATE_BODY = readFileSync(path.join(FIXTURES, 'webhook-products-update.json'), 'utf8');

// Shapes from the live export (S-30), values from the test.
const PRODUCT_SHAPE = BULK_LINES.find((node) => !node.__parentId);
const {__parentId: _parent, ...VARIANT_SHAPE} = BULK_LINES.find((node) => node.__parentId);

const MARK = '2026-09-23T10:00:00Z';
// Our clock. Deliberately not Shopify's: nothing the reconciliation sends to
// Shopify may depend on it (D-050).
const NOW = Date.parse('2026-09-23T11:00:07Z');

// ─── Fakes ────────────────────────────────────────────────────────────────────

// A product as a reconciliation page returns it: the live node's shape, with
// the id, title, time and variants a test needs. `moreVariants` marks one whose
// variants do not fit in the page.
function catalogueProduct({id, title, updatedAt, variantIds = [id * 10], price = '10.00', moreVariants = false}) {
  return {
    ...PRODUCT_SHAPE,
    id: `gid://shopify/Product/${id}`,
    title,
    updatedAt,
    variantsCount: {count: variantIds.length + (moreVariants ? 250 : 0)},
    variants: variantIds.map((variantId, index) => ({
      ...VARIANT_SHAPE,
      id: `gid://shopify/ProductVariant/${variantId}`,
      position: index + 1,
      price,
      updatedAt,
    })),
    moreVariants,
  };
}

// The Admin API, as far as the reconciliation talks to it. It answers the
// search the way Shopify does - by updated_at, strictly after the mark - so a
// test that gets the mark wrong gets the wrong products back.
function fakeShopify(products, {precision = 'EXACT', total = null, currency = 'EUR'} = {}) {
  const calls = [];

  const since = (search) => {
    const match = /^updated_at:>'(.+)'$/.exec(search ?? '');
    assert.ok(match, `unexpected search: ${search}`);
    return Date.parse(match[1]);
  };
  const changedSince = (search) =>
    products
      .filter((product) => Date.parse(product.updatedAt) > since(search))
      .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));

  return {
    calls,
    async request(shop, _query, {variables = {}, label} = {}) {
      calls.push({label, variables, shop});

      // Shop.currencyCode (S-46), asked once a day with the count (D-060).
      if (label === 'shopCurrency') return {shop: {currencyCode: currency}};
      if (label === 'productsCountMatching') {
        return {productsCount: {count: changedSince(variables.query).length, precision}};
      }
      if (label === 'productsCount') {
        return {productsCount: {count: total ?? products.length, precision: 'EXACT'}};
      }
      if (label === 'productsPage') {
        const all = changedSince(variables.query);
        const page = all.slice(0, variables.first);
        return {
          products: {
            pageInfo: {hasNextPage: all.length > page.length, endCursor: null},
            // What the code is handed: held to the live fields (fakes.js).
            edges: page.map(({variants, moreVariants, ...node}) => ({
              node: asLiveNode({
                ...node,
                variants: {
                  pageInfo: {hasNextPage: moreVariants, endCursor: moreVariants ? 'v2' : null},
                  edges: variants.slice(0, variables.variantsFirst).map((variant) => ({node: variant})),
                },
              }, 'pageProduct'),
            })),
          },
        };
      }
      throw new Error(`unexpected query label ${label}`);
    },
  };
}

// The tenant side in memory: sync_state and a mirror that records its writes.
// `discrepancies` - what the rule of discrepancies after the write reads and
// records on a page (D-102 item 2): no operation watched unless a test says so;
// `tombstoned` - the products a page's write leaves out as deleted.
function memoryCtx(row, {mirrorProducts = 0, discrepancies = {watched: async () => []}, tombstoned = []} = {}) {
  const state = new Map();
  const writes = [];

  return {
    state,
    writes,
    shop: ctxShop(row),
    log: silentLog(),
    repo: asTenantRepo({
      // The database's clock, fixed: what the run records comes from here.
      clock: {now: async () => new Date(NOW)},
      syncState: {
        get: async (key) => state.get(key) ?? null,
        set: async (key, value) => {
          state.set(key, value);
        },
      },
      mirror: {
        writeProducts: async (groups, options) => {
          writes.push({groups, options});
          return {
            products: groups.length,
            variants: groups.reduce((sum, group) => sum + group.variants.length, 0),
            variantsRemoved: 0,
            skippedOlder: 0,
            skippedTombstoned: tombstoned.length,
            tombstoned,
          };
        },
        counts: async () => ({products: mirrorProducts, variants: 0}),
      },
      discrepancies,
    }),
  };
}

function processorFor({row, client, ctx = null, shops = [row], now = () => NOW, log = silentLog(), enqueueChecks = null}) {
  const queued = {full: [], refetch: [], reconcile: [], cleanup: [], cleaned: [], pruned: [], journal: [], currencies: [], checks: [], lab: []};

  const run = createSyncProcessor({
    config,
    log,
    client,
    redis,
    repo: asCoreRepo({
      findShopByDomain: async () => row,
      listActiveShops: async () => shops,
      setShopCurrency: async (_config, shopId, currency) => queued.currencies.push({shopId, currency}),
    }),
    now,
    ...(ctx ? {createContext: () => ctx} : {}),
    enqueueFull: async (_config, payload) => queued.full.push(payload),
    enqueueRefetch: async (_config, payload) => queued.refetch.push(payload),
    enqueueShopReconcile: async (_config, payload) => queued.reconcile.push(payload),
    // The catalogue's checks a reconciliation queues (stage 8, step 3).
    enqueueShopChecks: enqueueChecks ?? (async (_config, payload) => queued.checks.push(payload)),
    // The lab's notices the tick queues (stage 8, step 4).
    enqueueShopLabNotices: async (_config, payload) => queued.lab.push(payload),
    // The cleanup of a shop's journal (D-106 item 1): queued by the tick,
    // recorded; the job's run is recorded with the context it was given.
    enqueueShopCleanup: async (_config, payload) => queued.cleanup.push(payload),
    cleanShopJournal: async ({ctx: given}) => {
      queued.cleaned.push(given);
      return {batches: 2, purged: 1, deleted: 1, kept: 0, rows: 7, discrepancies: 0, events: 0, openEvents: 0, done: true, ms: 3};
    },
    // Recorded, never run: the real ones would clean the dev queues and the
    // dev journal in sbe_core.
    pruneFailed: async (_config, options) => {
      queued.pruned.push(options);
      return {webhook: {removed: 0, kept: 0}};
    },
    pruneJournal: async (_config, options) => {
      queued.journal.push(options);
      return 0;
    },
  });

  return {run, queued};
}

function reconcileJob(row, reason = 'hourly') {
  return {
    id: 'reconcile-job',
    name: SYNC_JOB.RECONCILE,
    data: {shopId: row.id, shopDomain: row.shop_domain, reason},
    moveToDelayed: async () => {},
  };
}

const UNIT_SHOP = shopRow({id: 81, shop_domain: 'reconcile-unit.myshopify.com'});

function withMark(ctx, extra = {}) {
  ctx.state.set(RECONCILE_KEY, {highWater: MARK, highWaterFrom: 'full_sync', ...extra});
  return ctx;
}

function changed(count, {from = 1, start = Date.parse(MARK) + 60_000} = {}) {
  return Array.from({length: count}, (_, i) =>
    catalogueProduct({
      id: from + i,
      title: `Changed ${from + i}`,
      updatedAt: new Date(start + i * 1000).toISOString().replace('.000Z', 'Z'),
    })
  );
}

// ─── The mark ─────────────────────────────────────────────────────────────────

test('the search starts 15 minutes before the mark, in the form Shopify was checked with', () => {
  assert.equal(reconcileSince('2026-09-23T10:00:00Z'), '2026-09-23T09:45:00Z');
  assert.equal(reconcileSince('2026-09-23T00:05:00Z'), '2026-09-22T23:50:00Z');
  assert.throws(() => reconcileSince('not a time'), /not a timestamp/);
});

test('the later of two marks wins, and a missing one loses', () => {
  assert.equal(laterMark('2026-09-23T10:00:00Z', '2026-09-23T10:05:00Z'), '2026-09-23T10:05:00Z');
  assert.equal(laterMark('2026-09-23T10:05:00Z', '2026-09-23T10:00:00Z'), '2026-09-23T10:05:00Z');
  assert.equal(laterMark(null, '2026-09-23T10:00:00Z'), '2026-09-23T10:00:00Z');
  assert.equal(laterMark('2026-09-23T10:00:00Z', null), '2026-09-23T10:00:00Z');
  assert.equal(laterMark(null, null), null);
});

lockedTest('without a mark the reconciliation asks for a full sync and reads nothing', async () => {
  const ctx = memoryCtx(UNIT_SHOP);
  const client = fakeShopify(changed(3));
  const {run, queued} = processorFor({row: UNIT_SHOP, client, ctx});

  const result = await run(reconcileJob(UNIT_SHOP));

  assert.equal(result.outcome, 'full_sync_queued');
  assert.equal(result.reason, 'no_mark');
  assert.deepEqual(queued.full.map((q) => q.reason), ['reconcile_no_mark']);
  assert.deepEqual(client.calls, []);
  // Queued with ctx.shop's domain - the key the API client and the queue read.
  assert.equal(queued.full[0].shopDomain, UNIT_SHOP.shop_domain);
});

lockedTest('the catalogue\'s checks follow a reconciliation that read the mirror, not one that only asked for a full sync; a queue that refuses them fails nothing (stage 8, step 3)', async () => {
  const marked = () => withMark(memoryCtx(UNIT_SHOP), {countCheckedAt: new Date(NOW).toISOString()});
  const read = processorFor({row: UNIT_SHOP, client: fakeShopify([]), ctx: marked()});
  assert.equal((await read.run(reconcileJob(UNIT_SHOP))).outcome, 'no_changes');
  assert.deepEqual(read.queued.checks, [{shopId: UNIT_SHOP.id, shopDomain: UNIT_SHOP.shop_domain, reason: 'reconcile'}]);

  const unmarked = processorFor({row: UNIT_SHOP, client: fakeShopify([]), ctx: memoryCtx(UNIT_SHOP)});
  assert.equal((await unmarked.run(reconcileJob(UNIT_SHOP))).outcome, 'full_sync_queued');
  assert.deepEqual(unmarked.queued.checks, [], 'the full sync it asked for queues them');

  const log = silentLog();
  const refused = processorFor({row: UNIT_SHOP, client: fakeShopify([]), ctx: marked(), log, enqueueChecks: async () => { throw new Error('queue down'); }});
  assert.equal((await refused.run(reconcileJob(UNIT_SHOP))).outcome, 'no_changes');
  assert.ok(log.entries.some((e) => e.level === 'warn' && e.m === 'Catalog checks not queued'));
});

// ─── The fork (D-051) ─────────────────────────────────────────────────────────

lockedTest('nothing changed: the count is the only request, and the mark stays', async () => {
  const ctx = withMark(memoryCtx(UNIT_SHOP), {countCheckedAt: new Date(NOW).toISOString()});
  const client = fakeShopify([]);
  const {run} = processorFor({row: UNIT_SHOP, client, ctx});

  const result = await run(reconcileJob(UNIT_SHOP));

  assert.equal(result.outcome, 'no_changes');
  assert.deepEqual(client.calls.map((c) => c.label), ['productsCountMatching']);
  assert.equal(client.calls[0].variables.query, "updated_at:>'2026-09-23T09:45:00Z'");
  assert.equal(ctx.state.get(RECONCILE_KEY).highWater, MARK);
  assert.equal(ctx.state.get(RECONCILE_KEY).lastRunAt, new Date(NOW).toISOString());
});

lockedTest('a few changes: one page, sized to the count, written as the truth', async () => {
  const ctx = withMark(memoryCtx(UNIT_SHOP), {countCheckedAt: new Date(NOW).toISOString()});
  const client = fakeShopify(changed(3));
  const {run, queued} = processorFor({row: UNIT_SHOP, client, ctx});

  const result = await run(reconcileJob(UNIT_SHOP));

  assert.equal(result.outcome, 'applied');
  assert.equal(result.changed, 3);
  assert.deepEqual(client.calls.map((c) => c.label), ['productsCountMatching', 'productsPage']);

  // A small change asks for a small page: requested cost shrinks with `first`.
  const page = client.calls[1].variables;
  assert.equal(page.first, 3);
  assert.equal(page.variantsFirst, 250);
  assert.equal(page.query, "updated_at:>'2026-09-23T09:45:00Z'");

  const [write] = ctx.writes;
  assert.equal(write.groups.length, 3);
  assert.equal(write.options.complete, true, 'a full read of these products may remove variants');
  assert.match(write.options.snapshotAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);
  assert.deepEqual(queued.full, []);

  // The mark moves to the newest product the page read - Shopify's time.
  assert.equal(ctx.state.get(RECONCILE_KEY).highWater, '2026-09-23T10:01:02Z');
  assert.equal(ctx.state.get(RECONCILE_KEY).highWaterFrom, 'reconcile');
});

// D-102 item 2 (I-116 item 8): another program's change inside an operation's
// window whose webhook was lost reaches the mirror by the reconciliation - and
// the rule of discrepancies after the write runs on the page as on a webhook.
// A spy of what the rule reads: the operations watched, what they wrote of the
// page's products - one question for the page - and the journal's last word on
// those values.
function watchedDiscrepancies({watched = [], wrote = new Set(), written = null, ours = '10.00'} = {}) {
  const asked = {watched: 0, writtenOf: [], lastOf: []};
  const recorded = [];
  return {
    asked,
    recorded,
    discrepancies: {
      watched: async () => {
        asked.watched += 1;
        return watched;
      },
      writtenOf: async (batchIds, productIds) => {
        asked.writtenOf.push({batchIds, productIds});
        return productIds.filter((id) => wrote.has(id)).map((productId) => (
          {id: 70 + productId, batch_id: 9, product_id: productId, entity: 'variant', entity_id: productId * 10, field: 'price', new_value: ours, remote_applied_at: written}
        ));
      },
      lastOf: async (keys) => {
        asked.lastOf.push(keys.map((key) => key.entityId));
        return new Map(keys.map((key) => [`${key.entity}:${key.entityId}:${key.field}`, {value: ours, writtenAt: written, open: false}]));
      },
      lastWrittenAt: async () => written,
      lastTheirs: async () => undefined,
      recordAfterWrite: async (args) => {
        recorded.push(args);
        return true;
      },
    },
  };
}

lockedTest('a page outside every window asks one thing of the rule of discrepancies: the operations watched', async () => {
  const spy = watchedDiscrepancies();
  const ctx = withMark(memoryCtx(UNIT_SHOP, {discrepancies: spy.discrepancies}), {countCheckedAt: new Date(NOW).toISOString()});
  const {run} = processorFor({row: UNIT_SHOP, client: fakeShopify(changed(3)), ctx});

  assert.equal((await run(reconcileJob(UNIT_SHOP))).outcome, 'applied');
  assert.deepEqual([spy.asked.watched, spy.asked.writtenOf.length, spy.asked.lastOf.length], [1, 0, 0]);
  assert.deepEqual(spy.recorded, []);
});

lockedTest("a page inside an operation's window: the rule for the products it wrote only - another program's value there is a discrepancy, the queue held", async () => {
  // The operation wrote product 2 at 10:00:30 (Shopify's clock) and is over;
  // another program changed its price at 10:01:01 and the webhook was lost.
  const written = new Date('2026-09-23T10:00:30.000Z');
  const spy = watchedDiscrepancies({watched: [{id: 9, running: false}], wrote: new Set([2]), written, ours: '12.00'});
  const ctx = withMark(memoryCtx(UNIT_SHOP, {discrepancies: spy.discrepancies}), {countCheckedAt: new Date(NOW).toISOString()});
  const {run} = processorFor({row: UNIT_SHOP, client: fakeShopify(changed(3)), ctx});

  assert.equal((await run(reconcileJob(UNIT_SHOP))).outcome, 'applied');
  assert.equal(spy.asked.watched, 1, 'read once for the page, not once a product');
  assert.deepEqual(spy.asked.writtenOf, [{batchIds: [9], productIds: [1, 2, 3]}], 'one question for the page');
  assert.deepEqual(spy.asked.lastOf, [[20]], 'the values of the product the operation wrote only');
  assert.equal(spy.recorded.length, 1);
  const [found] = spy.recorded;
  // Theirs in the mirror's form, a number: the repository keeps it in the
  // digits of the currency (D-109).
  assert.deepEqual(
    [found.batchId, found.change.id, found.ourValue, found.theirValue, found.writtenAt, found.shopifyUpdatedAt, found.hold],
    [9, 72, '12.00', 10, '2026-09-23 10:00:30.000', '2026-09-23 10:01:01.000', true],
  );
});

lockedTest("a page's product the write left out as deleted is not looked at", async () => {
  const written = new Date('2026-09-23T10:00:30.000Z');
  const spy = watchedDiscrepancies({watched: [{id: 9, running: false}], wrote: new Set([2]), written, ours: '12.00'});
  const ctx = withMark(memoryCtx(UNIT_SHOP, {discrepancies: spy.discrepancies, tombstoned: [2]}), {countCheckedAt: new Date(NOW).toISOString()});
  const {run} = processorFor({row: UNIT_SHOP, client: fakeShopify(changed(3)), ctx});

  assert.equal((await run(reconcileJob(UNIT_SHOP))).outcome, 'applied');
  assert.deepEqual(spy.asked.writtenOf, [{batchIds: [9], productIds: [1, 3]}]);
  assert.deepEqual([spy.asked.lastOf, spy.recorded], [[], []]);
});

lockedTest('250 changes is still one page; 251 goes to a full sync and reads no page', async () => {
  assert.equal(RECONCILE_MAX_CHANGES, 250);

  const atLimit = withMark(memoryCtx(UNIT_SHOP), {countCheckedAt: new Date(NOW).toISOString()});
  const limitClient = fakeShopify(changed(250));
  const limit = processorFor({row: UNIT_SHOP, client: limitClient, ctx: atLimit});
  assert.equal((await limit.run(reconcileJob(UNIT_SHOP))).outcome, 'applied');
  assert.equal(limitClient.calls[1].variables.first, 250);
  assert.deepEqual(limit.queued.full, []);

  const over = withMark(memoryCtx(UNIT_SHOP), {countCheckedAt: new Date(NOW).toISOString()});
  const overClient = fakeShopify(changed(251));
  const beyond = processorFor({row: UNIT_SHOP, client: overClient, ctx: over});
  const result = await beyond.run(reconcileJob(UNIT_SHOP));

  assert.equal(result.outcome, 'full_sync_queued');
  assert.equal(result.reason, 'many_changes');
  assert.deepEqual(beyond.queued.full.map((q) => q.reason), ['reconcile_many_changes']);
  assert.deepEqual(overClient.calls.map((c) => c.label), ['productsCountMatching']);
  // The full sync sets the mark itself; this run leaves it where it was.
  assert.equal(over.state.get(RECONCILE_KEY).highWater, MARK);
});

lockedTest('a count that is not EXACT is read as "many"', async () => {
  const ctx = withMark(memoryCtx(UNIT_SHOP));
  const client = fakeShopify(changed(2), {precision: 'AT_LEAST'});
  const {run, queued} = processorFor({row: UNIT_SHOP, client, ctx});

  const result = await run(reconcileJob(UNIT_SHOP));

  assert.equal(result.outcome, 'full_sync_queued');
  assert.equal(result.reason, 'count_not_exact');
  assert.deepEqual(queued.full.map((q) => q.reason), ['reconcile_count_not_exact']);
});

lockedTest('a product with more variants than the page holds is re-fetched, not written', async () => {
  const ctx = withMark(memoryCtx(UNIT_SHOP), {countCheckedAt: new Date(NOW).toISOString()});
  const big = catalogueProduct({
    id: 500,
    title: 'Many variants',
    updatedAt: '2026-09-23T10:02:00Z',
    moreVariants: true,
  });
  const client = fakeShopify([...changed(1), big]);
  const {run, queued} = processorFor({row: UNIT_SHOP, client, ctx});

  const result = await run(reconcileJob(UNIT_SHOP));

  assert.equal(result.refetched, 1);
  assert.equal(ctx.writes[0].groups.length, 1, 'only the product whose variants all fit');
  assert.deepEqual(queued.refetch, [{
    shopId: UNIT_SHOP.id,
    shopDomain: UNIT_SHOP.shop_domain,
    productId: 500,
    reason: 'reconcile_variants_overflow',
  }]);
});

lockedTest('the mark never moves back', async () => {
  // The page is inside the margin: every product on it is older than the mark.
  const ctx = withMark(memoryCtx(UNIT_SHOP), {countCheckedAt: new Date(NOW).toISOString()});
  const client = fakeShopify(changed(2, {start: Date.parse(MARK) - 5 * 60_000}));
  const {run} = processorFor({row: UNIT_SHOP, client, ctx});

  assert.equal((await run(reconcileJob(UNIT_SHOP))).outcome, 'applied');
  assert.equal(ctx.state.get(RECONCILE_KEY).highWater, MARK);
});

lockedTest('a mark set by a full sync while the run was out is kept', async () => {
  const ctx = withMark(memoryCtx(UNIT_SHOP), {countCheckedAt: new Date(NOW).toISOString()});
  const client = fakeShopify(changed(1));
  const later = '2026-09-23T10:30:00Z';

  // Stands in for a full sync finishing on another worker mid-run.
  const read = client.request.bind(client);
  client.request = async (...args) => {
    const answer = await read(...args);
    if (args[2]?.label === 'productsPage') {
      ctx.state.set(RECONCILE_KEY, {...ctx.state.get(RECONCILE_KEY), highWater: later, highWaterFrom: 'full_sync'});
    }
    return answer;
  };

  await processorFor({row: UNIT_SHOP, client, ctx}).run(reconcileJob(UNIT_SHOP));

  assert.equal(ctx.state.get(RECONCILE_KEY).highWater, later);
  assert.equal(ctx.state.get(RECONCILE_KEY).highWaterFrom, 'full_sync');
});

lockedTest('a reconciliation records what it cost - measured from the answers, not estimated', async () => {
  const ctx = withMark(memoryCtx(UNIT_SHOP), {countCheckedAt: new Date(NOW).toISOString()});
  const shopify = fakeShopify(changed(2));
  // As the real client does it: each answer's cost goes to the run's meter.
  const priced = {
    ...shopify,
    async request(shop, query, options = {}) {
      const data = await shopify.request(shop, query, options);
      const requested = options.label === 'productsPage' ? 202 : 10;
      options.onCost?.({requested, actual: requested === 10 ? 10 : 12, throttled: false});
      return data;
    },
  };
  const {run} = processorFor({row: UNIT_SHOP, client: priced, ctx});

  const result = await run(reconcileJob(UNIT_SHOP, 'hourly'));

  // The count and one page: 10 + 202 requested, 10 + 12 actual.
  const expected = {requested: 212, actual: 22, requests: 2, throttled: 0};
  assert.deepEqual(result.cost, expected);
  assert.deepEqual(ctx.state.get(RECONCILE_KEY).lastCost, expected);

  const [entry] = ctx.state.get(SYNC_RUNS_KEY);
  assert.equal(entry.kind, 'reconcile');
  assert.equal(entry.outcome, 'applied');
  assert.equal(entry.changed, 2);
  assert.equal(entry.jobReason, 'hourly');
  assert.deepEqual(entry.cost, expected);
});

// ─── The daily count ──────────────────────────────────────────────────────────

lockedTest('the daily count: a mismatch asks for a full sync, a match only records it', async () => {
  const mismatch = withMark(memoryCtx(UNIT_SHOP, {mirrorProducts: 16}));
  const a = processorFor({row: UNIT_SHOP, client: fakeShopify([], {total: 15}), ctx: mismatch});
  const result = await a.run(reconcileJob(UNIT_SHOP));

  assert.equal(result.countMismatch, true);
  assert.deepEqual(a.queued.full.map((q) => q.reason), ['daily_count_mismatch']);
  assert.deepEqual(mismatch.state.get(RECONCILE_KEY).lastCount, {shopify: 15, mirror: 16, precision: 'EXACT'});
  assert.equal(mismatch.state.get(RECONCILE_KEY).countCheckedAt, new Date(NOW).toISOString());

  const match = withMark(memoryCtx(UNIT_SHOP, {mirrorProducts: 15}));
  const b = processorFor({row: UNIT_SHOP, client: fakeShopify([], {total: 15}), ctx: match});
  await b.run(reconcileJob(UNIT_SHOP));

  assert.deepEqual(b.queued.full, []);
  assert.equal(match.state.get(RECONCILE_KEY).countCheckedAt, new Date(NOW).toISOString());
});

lockedTest('the daily count runs once a day, by our clock', async () => {
  // Ten minutes short of a day: not yet, whatever the slack.
  const recent = new Date(NOW - COUNT_CHECK_EVERY_MS + 10 * 60_000).toISOString();
  const ctx = withMark(memoryCtx(UNIT_SHOP, {mirrorProducts: 99}), {countCheckedAt: recent});
  const client = fakeShopify([], {total: 15});
  const {run, queued} = processorFor({row: UNIT_SHOP, client, ctx});

  await run(reconcileJob(UNIT_SHOP));

  assert.ok(!client.calls.some((c) => c.label === 'productsCount'), 'not due yet');
  assert.deepEqual(queued.full, []);

  assert.equal(countCheckDue({countCheckedAt: recent}, NOW), false);
  assert.equal(countCheckDue({countCheckedAt: new Date(NOW - COUNT_CHECK_EVERY_MS - 1).toISOString()}, NOW), true);
  assert.equal(countCheckDue(null, NOW), true);
});

// 2026-09-25: the 12:55 tick started 19 ms earlier in the second than the day
// before, and "strictly more than 24 hours" put the count off to 13:55 (STATUS).
// The slack takes a tick's jitter; it cannot make the count run twice a day,
// the next tick being an hour away.
test('the daily count is due on the same tick a day later, a few milliseconds early or late (COUNT_CHECK_SLACK_MS)', () => {
  const day = COUNT_CHECK_EVERY_MS;
  const at = (msAgo) => ({countCheckedAt: new Date(NOW - msAgo).toISOString()});
  assert.equal(countCheckDue(at(day - 19), NOW), true, 'the 19 ms of 2026-09-25');
  assert.equal(countCheckDue(at(day - 2_000), NOW), true);
  assert.equal(countCheckDue(at(day - COUNT_CHECK_SLACK_MS + 1_000), NOW), true);
  assert.equal(countCheckDue(at(day - COUNT_CHECK_SLACK_MS - 1_000), NOW), false);
  assert.equal(countCheckDue(at(60 * 60_000), NOW), false, 'the next tick, an hour on, does not count again');
  assert.ok(COUNT_CHECK_SLACK_MS < 60 * 60_000, 'under an hour: never a second count the same day');
});

lockedTest('the daily count also reads the shop\'s currency; an hourly run without it does not (D-060)', async () => {
  const due = withMark(memoryCtx(UNIT_SHOP, {mirrorProducts: 15}));
  const daily = fakeShopify([], {total: 15, currency: 'HUF'});
  const a = processorFor({row: UNIT_SHOP, client: daily, ctx: due});
  await a.run(reconcileJob(UNIT_SHOP));

  assert.deepEqual(daily.calls.map((c) => c.label), ['productsCountMatching', 'productsCount', 'shopCurrency']);
  assert.deepEqual(a.queued.currencies, [{shopId: UNIT_SHOP.id, currency: 'HUF'}]);

  const notDue = withMark(memoryCtx(UNIT_SHOP, {mirrorProducts: 15}), {countCheckedAt: new Date(NOW).toISOString()});
  const hourly = fakeShopify([], {total: 15, currency: 'HUF'});
  const b = processorFor({row: UNIT_SHOP, client: hourly, ctx: notDue});
  await b.run(reconcileJob(UNIT_SHOP));

  assert.ok(!hourly.calls.some((c) => c.label === 'shopCurrency'));
  assert.deepEqual(b.queued.currencies, []);
});

// ─── The shop lock (I-068) ────────────────────────────────────────────────────

// Only a full sync holds this lock when a reconciliation arrives, and a full
// sync reads the whole catalogue: the reconciliation has nothing to add. It is
// skipped, not deferred, and touches nothing - no request, no write, no record.
lockedTest('a reconciliation is skipped while a full sync holds the shop lock', async () => {
  const key = keys.lockSync(config, UNIT_SHOP.id);
  const held = await acquireLock(redis, key, 30_000);

  try {
    const ctx = withMark(memoryCtx(UNIT_SHOP));
    const client = fakeShopify(changed(3));
    const log = silentLog();
    const {run, queued} = processorFor({row: UNIT_SHOP, client, ctx, log});

    const result = await run(reconcileJob(UNIT_SHOP));

    assert.deepEqual(result, {outcome: 'skipped', reason: 'full_sync_running'});
    assert.deepEqual(client.calls, [], 'nothing was asked of Shopify');
    assert.deepEqual(ctx.writes, []);
    assert.deepEqual(queued.full, []);
    assert.equal(ctx.state.get(RECONCILE_KEY).lastRunAt, undefined, 'a skipped run is not recorded as a run');
    assert.ok(log.entries.some((e) => e.level === 'info' && e.d?.reason === 'full_sync_running'));
    assert.equal(await redis.get(key), held, "the full sync's lock was touched");
  } finally {
    await releaseLock(redis, key, held);
  }
});

lockedTest('a reconciliation holds the shop lock while it runs, and gives it back', async () => {
  const key = keys.lockSync(config, UNIT_SHOP.id);
  const ctx = withMark(memoryCtx(UNIT_SHOP), {countCheckedAt: new Date(NOW).toISOString()});
  const client = fakeShopify(changed(2));
  const heldDuring = [];
  const answer = client.request;
  client.request = async (...args) => {
    heldDuring.push(await redis.exists(key));
    return answer(...args);
  };
  const {run} = processorFor({row: UNIT_SHOP, client, ctx});

  const result = await run(reconcileJob(UNIT_SHOP));

  assert.equal(result.outcome, 'applied');
  assert.deepEqual(heldDuring, [1, 1], 'the count and the page ran without the lock');
  assert.equal(await redis.exists(key), 0);
});

// ─── The triggers ─────────────────────────────────────────────────────────────

test('the hourly tick queues a reconciliation for every active shop', async () => {
  const second = shopRow({id: 82, shop_domain: 'second.myshopify.com'});
  const {run, queued} = processorFor({row: UNIT_SHOP, client: fakeShopify([]), shops: [UNIT_SHOP, second]});

  const result = await run({id: 'tick', name: SYNC_JOB.RECONCILE_TICK, data: {}});

  assert.equal(result.outcome, 'ticked');
  assert.equal(result.shops, 2);
  assert.deepEqual(queued.reconcile, [
    {shopId: 81, shopDomain: 'reconcile-unit.myshopify.com', reason: 'hourly'},
    {shopId: 82, shopDomain: 'second.myshopify.com', reason: 'hourly'},
  ]);
  // And the cleanup of each shop's journal, a job of its own (D-106 item 1).
  assert.deepEqual(queued.cleanup, [
    {shopId: 81, shopDomain: 'reconcile-unit.myshopify.com'},
    {shopId: 82, shopDomain: 'second.myshopify.com'},
  ]);
  // And a look at each shop's lab notices (stage 8, step 4).
  assert.deepEqual(queued.lab, queued.cleanup);

  // The housekeeping rides on the same tick (D-052). Failed jobs by this
  // process's clock - BullMQ stamps them with it (D-050, the exception) - and
  // the journal by the database's, so no clock is handed to it.
  assert.deepEqual(queued.pruned, [{now: NOW}]);
  assert.deepEqual(queued.journal, [undefined]);
});

// Until this, pruneWebhookLog existed and nothing called it: the journal grew
// without limit.
test('the hourly tick prunes the webhook journal, on the database clock', async () => {
  const log = silentLog();
  const journal = [];
  const run = createSyncProcessor({
    config,
    log,
    client: fakeShopify([]),
    redis: null,
    repo: asCoreRepo({listActiveShops: async () => [UNIT_SHOP]}),
    now: () => NOW,
    enqueueShopReconcile: async () => {},
    enqueueShopCleanup: async () => {},
    enqueueShopLabNotices: async () => {},
    pruneFailed: async () => ({webhook: {removed: 0, kept: 0}}),
    pruneJournal: async (_config, options) => {
      journal.push(options);
      return 3;
    },
  });

  const result = await run({id: 'tick', name: SYNC_JOB.RECONCILE_TICK, data: {}});

  // Called once, and without a time of this process's: the cutoff is NOW(3)
  // on the server that holds received_at (D-050).
  assert.deepEqual(journal, [undefined]);
  assert.deepEqual(result.webhookLog, {removed: 3});
  assert.ok(log.entries.some((e) => e.level === 'info' && e.m.includes('journal') && e.d?.removed === 3));
});

// The two cleanups are independent: each has its own try, so either one
// failing leaves the other running and the tick finishing.
function tickWith({pruneFailed, pruneJournal}) {
  const log = silentLog();
  const calls = {reconcile: [], failed: 0, journal: 0};
  const run = createSyncProcessor({
    config,
    log,
    client: fakeShopify([]),
    redis: null,
    repo: asCoreRepo({listActiveShops: async () => [UNIT_SHOP]}),
    now: () => NOW,
    enqueueShopReconcile: async (_config, payload) => calls.reconcile.push(payload),
    enqueueShopCleanup: async () => {},
    enqueueShopLabNotices: async () => {},
    pruneFailed: async (...args) => {
      calls.failed += 1;
      return pruneFailed(...args);
    },
    pruneJournal: async (...args) => {
      calls.journal += 1;
      return pruneJournal(...args);
    },
  });
  return {run, log, calls};
}

test('a failing job cleanup does not fail the tick, nor stop the journal cleanup', async () => {
  const {run, log, calls} = tickWith({
    pruneFailed: async () => {
      throw new Error('redis went away');
    },
    pruneJournal: async () => 0,
  });

  const result = await run({id: 'tick', name: SYNC_JOB.RECONCILE_TICK, data: {}});

  assert.equal(result.outcome, 'ticked');
  assert.equal(calls.reconcile.length, 1, 'the reconciliations are queued first');
  assert.equal(calls.journal, 1);
  assert.deepEqual(result.webhookLog, {removed: 0});
  assert.ok(log.entries.some((e) => e.level === 'warn' && e.m.includes('Failed-job cleanup')));
});

test('a failing journal cleanup does not fail the tick, nor stop the job cleanup', async () => {
  const {run, log, calls} = tickWith({
    pruneFailed: async () => ({webhook: {removed: 0, kept: 0}}),
    pruneJournal: async () => {
      throw new Error('MariaDB went away');
    },
  });

  const result = await run({id: 'tick', name: SYNC_JOB.RECONCILE_TICK, data: {}});

  assert.equal(result.outcome, 'ticked');
  assert.equal(calls.reconcile.length, 1);
  assert.equal(calls.failed, 1);
  assert.equal(result.webhookLog, null);
  assert.ok(log.entries.some((e) => e.level === 'warn' && e.m.includes('journal cleanup did not run')));
});

// D-106 item 1: the cleanup of a shop's journal is a job of the sync queue; it
// runs on the shop's own context and takes no shop lock - it asks Shopify
// nothing and touches only batches over long ago.
lockedTest("a journal_cleanup job runs the cleanup on the shop's context, without the shop lock", async () => {
  const ctx = memoryCtx(UNIT_SHOP);
  const {run, queued} = processorFor({row: UNIT_SHOP, client: fakeShopify([]), ctx});
  const key = keys.lockSync(config, UNIT_SHOP.id);
  await redis.set(key, 'held-by-a-full-sync', 'PX', 5_000);
  try {
    const result = await run({id: 'clean-1', name: SYNC_JOB.JOURNAL_CLEANUP, data: {shopId: UNIT_SHOP.id, shopDomain: UNIT_SHOP.shop_domain}});
    assert.deepEqual([result.outcome, result.batches, result.purged, result.done], ['cleaned', 2, 1, true]);
    assert.deepEqual(queued.cleaned, [ctx], "the shop's own context");
  } finally {
    await redis.del(key);
  }
});

test('opening the app queues a reconciliation only when the last one is over an hour old', async () => {
  const queued = [];
  const enqueue = async (_config, payload) => queued.push(payload);
  const ctxWith = (lastRunAt) => {
    const ctx = memoryCtx(UNIT_SHOP);
    if (lastRunAt) ctx.state.set(RECONCILE_KEY, {highWater: MARK, lastRunAt});
    return ctx;
  };

  assert.equal(await queueReconcileIfDue(config, ctxWith(null), {now: NOW, enqueue}), true);
  assert.equal(
    await queueReconcileIfDue(config, ctxWith(new Date(NOW - 30 * 60_000).toISOString()), {now: NOW, enqueue}),
    false
  );
  assert.equal(
    await queueReconcileIfDue(config, ctxWith(new Date(NOW - RECONCILE_EVERY_MS - 60_000).toISOString()), {now: NOW, enqueue}),
    true
  );

  assert.equal(queued.length, 2);
  assert.deepEqual(queued[0], {shopId: 81, shopDomain: 'reconcile-unit.myshopify.com', reason: 'app_open'});
  assert.equal(reconcileDue(undefined, NOW), true);
});

// lastRunAt is written by the worker and judged by the web on app open - two
// processes, possibly two machines - so both sides are the database's clock
// (D-050). The fake database stands at NOW; this process's clock is hours
// past it, and judging by it would call a 30-minute-old run overdue.
test('on app open, "over an hour" is measured on the database clock', async () => {
  const queued = [];
  const ctx = memoryCtx(UNIT_SHOP);
  ctx.state.set(RECONCILE_KEY, {highWater: MARK, lastRunAt: new Date(NOW - 30 * 60_000).toISOString()});

  const due = await queueReconcileIfDue(config, ctx, {enqueue: async (_c, payload) => queued.push(payload)});

  assert.ok(Date.now() - NOW > RECONCILE_EVERY_MS, 'the test needs this process to be over an hour past NOW');
  assert.equal(due, false);
  assert.deepEqual(queued, []);
});

// ─── End to end: the missed webhook (D-051, the decision's own example) ───────

const E2E_ID = 995;
const E2E_DB = buildTenantDbName(config, E2E_ID);
const E2E_SHOP = shopRow({id: E2E_ID, shop_domain: 'reconcile-test.myshopify.com', db_name: E2E_DB});
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

// B is the product of the live webhook fixture, so its delivery can be the
// real body with a new title and time; A is a second product.
const B_ID = JSON.parse(UPDATE_BODY).id;
const B_VARIANT = JSON.parse(UPDATE_BODY).variants[0].id;
const A_ID = 8297856100001;

let reachable = false;
let repo = null;

test.before(async () => {
  try {
    await getPool(config, 'default').raw('SELECT 1');
    reachable = true;
  } catch {
    return;
  }
  await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(E2E_DB)}`);
  await provisionShopDatabase(config, E2E_ID, {log: silentLog()});
  repo = createRepositories(config, E2E_DB);
});

test.after(async () => {
  if (reachable) {
    await getPool(config, 'default')
      .raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(E2E_DB)}`)
      .catch(() => {});
  }
  await closePools();
});

async function resetMirror() {
  await repo.variants.table().del();
  await repo.products.table().del();
  await repo.raw('product_tombstones').del();
  await repo.raw('sync_state').del();
}

function mirrorGroup(product) {
  const {variants, moreVariants: _more, ...node} = product;
  const row = productRowFromNode(node);
  const variantRows = variants.map((variant) => variantRowFromNode(variant, row.id));
  applyVariantAggregates(row, variantRows);
  return {product: row, variants: variantRows};
}

// A products/update delivery for B, from the real body (S-32).
function bDelivery(title, updatedAtIso) {
  const body = JSON.parse(UPDATE_BODY);
  body.title = title;
  body.updated_at = updatedAtIso;
  body.variants[0].updated_at = updatedAtIso;
  body.variant_gids = [{admin_graphql_api_id: body.variants[0].admin_graphql_api_id, updated_at: updatedAtIso}];

  return {
    name: TOPIC.PRODUCTS_UPDATE,
    data: {
      topic: TOPIC.PRODUCTS_UPDATE,
      shopDomain: E2E_SHOP.shop_domain,
      webhookId: `wh-${Math.random().toString(16).slice(2)}`,
      // The header as Shopify sends it, nanoseconds and all (S-32).
      triggeredAt: updatedAtIso.replace(/Z$/, '.123456789Z'),
      body: JSON.stringify(body),
    },
    moveToDelayed: async () => {},
  };
}

async function missedWebhookScenario(bTime) {
  await resetMirror();

  // Where things stood after the last authoritative read at 09:00: both
  // products in the mirror, the mark at the moment that read began.
  const a = catalogueProduct({id: A_ID, title: 'A v1', updatedAt: '2026-09-23T08:30:00Z', variantIds: [A_ID + 1]});
  const b = catalogueProduct({id: B_ID, title: 'B v1', updatedAt: '2026-09-23T08:30:00Z', variantIds: [B_VARIANT]});
  const readAt = dbDateTime(await repo.clock.now());
  await repo.mirror.writeProducts([mirrorGroup(a), mirrorGroup(b)], {
    complete: true,
    syncedAt: readAt,
    snapshotAt: readAt,
  });
  await repo.syncState.set(RECONCILE_KEY, {highWater: '2026-09-23T09:00:00Z', highWaterFrom: 'full_sync'});

  // Both are edited in Shopify. A's webhook is lost; B's arrives.
  Object.assign(a, {title: 'A v2', updatedAt: '2026-09-23T10:00:00Z'});
  Object.assign(b, {title: 'B v2', updatedAt: bTime});

  const webhooks = createWebhookProcessor({
    config,
    log: silentLog(),
    hooks: new Hooks({log: silentLog()}),
    repo: asCoreRepo({findShopByDomain: async () => E2E_SHOP, finishWebhook: async () => 1}),
    enqueueRefetch: async () => {},
  });
  assert.equal(await webhooks(bDelivery('B v2', bTime)), 'done');
  assert.equal((await repo.products.byId(B_ID)).title, 'B v2');
  assert.equal(
    (await repo.syncState.get(RECONCILE_KEY)).highWater,
    '2026-09-23T09:00:00Z',
    'a webhook must not move the mark'
  );

  // The reconciliation, on a server clock 15 seconds behind Shopify's: nothing
  // it asks Shopify may depend on that (D-050).
  const client = fakeShopify([a, b]);
  const skewedNow = () => Date.parse('2026-09-23T11:00:00Z') - 15_000;
  const {run} = processorFor({row: E2E_SHOP, client, now: skewedNow});
  const result = await run(reconcileJob(E2E_SHOP));

  return {result, client};
}

test('A missed at 10:00, B delivered at 10:05: the reconciliation finds A', async (t) => {
  if (!reachable) return t.skip(SKIP);
  if (!redis) return t.skip(REDIS_SKIP);

  const {result, client} = await missedWebhookScenario('2026-09-23T10:05:00Z');

  assert.equal(result.outcome, 'applied');
  assert.equal(client.calls[0].variables.query, "updated_at:>'2026-09-23T08:45:00Z'", 'mark 09:00 minus 15 minutes');
  assert.equal((await repo.products.byId(A_ID)).title, 'A v2', 'the missed change reached the mirror');
  assert.equal((await repo.products.byId(B_ID)).title, 'B v2');

  const record = await repo.syncState.get(RECONCILE_KEY);
  assert.equal(record.highWater, '2026-09-23T10:05:00Z');

  // lastRunAt is compared by another process - the web, on app open - so it
  // is the database's clock, not this worker's skewed one (D-050).
  const serverNow = (await repo.clock.now()).getTime();
  const lastRunAt = Date.parse(record.lastRunAt);
  assert.ok(serverNow - lastRunAt >= 0 && serverNow - lastRunAt < 60_000, 'lastRunAt is not the database clock');
  assert.notEqual(record.lastRunAt, new Date(Date.parse('2026-09-23T11:00:00Z') - 15_000).toISOString());
});

// The example above does not tell the two rules apart: with a 15-minute margin
// even "the newest updated_at in the mirror, minus 15 minutes" = 09:50 lets A at
// 10:00 through. B arriving half an hour after A does tell them apart.
test('B delivered at 10:30, past the margin: the reconciliation still finds A', async (t) => {
  if (!reachable) return t.skip(SKIP);
  if (!redis) return t.skip(REDIS_SKIP);

  const newestInMirror = '2026-09-23T10:30:00Z';
  assert.ok(
    Date.parse(reconcileSince(newestInMirror)) > Date.parse('2026-09-23T10:00:00Z'),
    'a mark taken from the mirror would start after A and miss it'
  );

  const {result, client} = await missedWebhookScenario(newestInMirror);

  assert.equal(result.outcome, 'applied');
  assert.equal(client.calls[0].variables.query, "updated_at:>'2026-09-23T08:45:00Z'");
  assert.equal((await repo.products.byId(A_ID)).title, 'A v2');
  assert.equal((await repo.syncState.get(RECONCILE_KEY)).highWater, newestInMirror);
});
