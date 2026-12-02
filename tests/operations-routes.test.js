// /api/operations (stage 5, steps 2 and 3; D-093, D-095, D-097, D-098) against
// the real MariaDB: the preview freezes the selection into the author's draft -
// one per author and tool - the items page, the confirmation checks the number
// and queues the operation; one runs at a time for all staff, its rows made at
// its start by the rule of D-064; a selection meeting a queued or running one
// on the same field is refused; a stop discards what is not sent; a draft past
// its hour is refused and removed. An operation that starts - confirmed with
// none running, or the next one after a stop - gets the shop's write job
// queued (step 4); the job itself is the write worker's (write-worker.test.js),
// so nothing here reaches Shopify.
//
// Shop id 978, database sbe_t_978, dropped afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFileSync, writeFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import express from 'express';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createTenantContext, OPERATION_KIND} from '../src/core/db/tenant.js';
import {Hooks} from '../src/core/hooks.js';
import {keys, closeRedis} from '../src/core/redis.js';
import {planEdit} from '../src/core/changes/journal.js';
import {dispatch, remainingSeconds} from '../src/core/operations/queue.js';
import {productRowFromNode, variantRowFromNode, applyVariantAggregates} from '../src/connectors/shopify/mapper.js';
import {apiOperationsRouter} from '../src/http/routes/api-operations.js';
import {CORE_TOOLS_FILE, resetCoreToolsCache, CORE_TOOLS} from '../src/core/tools/registry.js';
import {BUSINESS_FILE, getBusinessConfig, resetBusinessConfigCache} from '../src/core/points/business.js';
import {saveShopPlan, requestMoment} from '../src/core/db/points.js';
import {testConfig, silentLog} from './helpers/env.js';
import {shopRow} from './helpers/shop.js';
import {coreShop, clearShopPoints} from './helpers/core.js';
import {asLiveNode} from './helpers/fakes.js';

const config = testConfig();
const log = silentLog();
const SHOP_ID = 978;
const DB = buildTenantDbName(config, SHOP_ID);
const SHOP_ROW = shopRow({id: SHOP_ID, shop_domain: 'operations-routes-test.myshopify.com', currency: 'USD'});
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

// [product id, title, [[variant id, price]]].
const CATALOGUE = [
  [401, 'Blue Hat', [[4011, '10.00']]],
  [402, 'Red Hat', [[4021, '20.00'], [4022, '0.00']]],
  [403, 'Green Scarf', [[4031, '0.00']]],
];

let reachable = false;
// The write jobs the routes queued: {shopId, shopDomain, batchId}.
const enqueued = [];
const ctxFor = (userId = 'staff-a') => createTenantContext(config, SHOP_ROW, {userId, log});
const repo = () => ctxFor().repo;
const gid = (type, id) => `gid://shopify/${type}/${id}`;

function groupsFor(catalogue) {
  return catalogue.map(([id, title, variants]) => {
    const product = productRowFromNode(asLiveNode({
      id: gid('Product', id), title, handle: `product-${id}`, status: 'ACTIVE', vendor: 'Vendor', productType: 'Gear',
      tags: [], variantsCount: {count: variants.length}, featuredMedia: null, updatedAt: '2026-09-28T10:00:00Z',
    }, 'product'));
    const rows = variants.map(([variantId, price], index) => variantRowFromNode(asLiveNode({
      id: gid('ProductVariant', variantId), __parentId: gid('Product', id), title: `V${index + 1}`, sku: `SKU-${variantId}`,
      price, compareAtPrice: null, position: index + 1, selectedOptions: [{name: 'Title', value: `V${index + 1}`}],
      inventoryItem: {id: gid('InventoryItem', variantId)}, updatedAt: '2026-09-28T10:00:00Z',
    }, 'variant')));
    applyVariantAggregates(product, rows);
    return {product, variants: rows};
  });
}

// Redis as the router reads the budget: `budget` or nothing.
const budgetStore = (budget) => ({
  get: async (key) => (budget && key === keys.budget(config, SHOP_ID) ? JSON.stringify(budget) : null),
});

async function serve({userId = 'staff-a', budget = {maximumAvailable: 4000, restoreRate: 200}, registerPerson = null, cfg = config, planCheck = null} = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.ctx = ctxFor(userId);
    next();
  });
  app.use('/api/operations', apiOperationsRouter({config: cfg, hooks: new Hooks({log}), log, redis: budgetStore(budget), registerPerson, planCheck, enqueue: async (_config, job) => {
    enqueued.push(job);
  }}));
  app.use((error, req, res, _next) => res.status(500).json({error: 'internal_error', message: error.message}));
  const server = app.listen(0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/operations`;
  const answer = async (response) => ({status: response.status, body: await response.json()});
  return {
    server,
    post: async (path, body) => answer(await fetch(`${base}${path}`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})),
    get: async (path) => answer(await fetch(`${base}${path}`)),
  };
}

async function withServer(options, fn) {
  const served = await serve(options);
  try {
    return await fn(served);
  } finally {
    await new Promise((resolve) => served.server.close(resolve));
  }
}

const raisePrices = {field: 'price', action: 'increase_percent', params: {percent: '10'}, selection: {kind: 'search', search: ''}};

test.before(async () => {
  try {
    await getPool(config, 'default').raw('SELECT 1');
    reachable = true;
  } catch {
    reachable = false;
  }
  if (!reachable) return;
  await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`);
  await provisionShopDatabase(config, SHOP_ID, {log});
  // Its row in the tests' sbe_core: operations reserve points (stage 7, step 3).
  await coreShop(config, SHOP_ROW);
  await repo().mirror.writeProducts(groupsFor(CATALOGUE), {complete: true});
});

test.beforeEach(async () => {
  if (!reachable) return;
  await clearShopPoints(config, SHOP_ID);
  await repo().raw('operation_draft_items').del();
  await repo().raw('operation_drafts').del();
  await repo().raw('discrepancies').del();
  await repo().raw('events').del();
  await repo().raw('changes').del();
  await repo().raw('batches').del();
  await repo().raw('user_prefs').del();
  enqueued.length = 0;
});

test.after(async () => {
  if (reachable) await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`).catch(() => {});
  await closePools();
  await closeRedis();
});

// ─── The preview ──────────────────────────────────────────────────────────────

test('a preview freezes the selection into a ready draft: its totals, the items page by page, the estimate', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async ({post, get}) => {
    const {status, body} = await post('/preview', raisePrices);
    assert.equal(status, 200);
    assert.equal(body.draft.status, 'ready');
    assert.deepEqual(body.draft.selection, {kind: 'search', search: '', count: 3, missing: 0});
    assert.deepEqual(body.draft.params, {percent: '10'});
    // 10.00 -> 11.00 and 20.00 -> 22.00 change; the two 0.00 stay: 403 is the same throughout.
    assert.deepEqual(body.draft.totals, {
      products: 3, productsChanging: 2, productsUnchanged: 1, productsGone: 0, items: 4, change: 2, same: 2, invalid: 0, reasons: {}, notes: {},
    });
    assert.equal(body.draft.expired, false);
    assert.deepEqual(body.estimate, {minutes: 1, productsPerSecond: 16, restoreRate: 200, restoreRateKnown: true});

    const id = body.draft.id;
    const first = await get(`/drafts/${id}/items?perPage=3`);
    assert.equal(first.status, 200);
    assert.equal(first.body.total, 4);
    assert.deepEqual(first.body.rows.map((r) => [r.seq, r.productId, r.variantId, r.productTitle, r.variantTitle, r.oldValue, r.newValue, r.outcome]), [
      [0, '401', '4011', 'Blue Hat', 'V1', '10.00', '11.00', 'change'],
      [1, '402', '4021', 'Red Hat', 'V1', '20.00', '22.00', 'change'],
      [2, '402', '4022', 'Red Hat', 'V2', '0.00', '0.00', 'same'],
    ]);
    const second = await get(`/drafts/${id}/items?perPage=3&page=2`);
    assert.deepEqual(second.body.rows.map((r) => r.seq), [3]);
    const same = await get(`/drafts/${id}/items?outcome=same`);
    assert.deepEqual([same.body.total, same.body.rows.map((r) => r.productId)], [2, ['402', '403']]);
    assert.equal((await get(`/drafts/${id}/items?outcome=maybe`)).status, 400);
    assert.equal((await get(`/drafts/${id}/items?perPage=101`)).status, 400);

    const read = await get(`/drafts/${id}`);
    assert.deepEqual(read.body.draft.totals, body.draft.totals);

    // Its points (stage 7, step 3): the tool's price a product times the
    // products that change, against the shop's - Free's 500, opened by the
    // preview. Reading is free.
    assert.deepEqual(body.points, {needed: 2, available: 500, enough: true});
    assert.deepEqual(read.body.points, {needed: 2, available: 500, enough: true});
  });
});

// The price is data (R-85; R-100 b): the route takes it from the registry,
// which reads tools.json - here a copy with 2 a product.
test('the price of tools.json on the route: at 2 a product the preview needs 2 a product and the confirmation reserves them', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const dir = mkdtempSync(path.join(tmpdir(), 'sbe-tools-'));
  try {
    const tools = JSON.parse(readFileSync(CORE_TOOLS_FILE, 'utf8'));
    for (const tool of tools.tools) if (tool.id === 'catalog.bulk.edit') tool.cost.points = 2;
    const file = path.join(dir, 'tools.json');
    writeFileSync(file, JSON.stringify(tools));
    resetCoreToolsCache(file);
    await withServer({}, async ({post}) => {
      const {body} = await post('/preview', raisePrices);
      assert.deepEqual(body.points, {needed: 4, available: 500, enough: true}, '2 products at 2');
      assert.equal((await post(`/drafts/${body.draft.id}/confirm`, {count: 2})).status, 200);
      const row = await ctxFor().points.read();
      assert.deepEqual([row.balance, row.reserved], [496, 4]);
    });
  } finally {
    resetCoreToolsCache();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('not enough points: the preview says so, the confirmation is 409 with what is needed and what there is - nothing queued, nothing reserved (stage 7, step 3)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const ctx = createTenantContext(config, SHOP_ROW, {userId: 'staff-a', log});
  await ctx.points.ensure();
  await ctx.points.byHand({delta: -498, note: 'test', subject: {kind: 'system'}});
  await withServer({}, async ({post}) => {
    // Exactly enough is enough (R-97 V11): the reserve takes it too.
    assert.deepEqual((await post('/preview', raisePrices)).body.points, {needed: 2, available: 2, enough: true});
    await ctx.points.byHand({delta: -1, note: 'test', subject: {kind: 'system'}});
    const {body} = await post('/preview', raisePrices);
    assert.deepEqual(body.points, {needed: 2, available: 1, enough: false});
    assert.deepEqual(await post(`/drafts/${body.draft.id}/confirm`, {count: 2}), {status: 409, body: {error: 'not_enough_points', needed: 2, available: 1}});
    assert.equal(Number((await repo().raw('batches').count({n: '*'}).first()).n), 0);
    assert.deepEqual(await ctx.points.read().then((row) => [row.balance, row.reserved]), [1, 0]);
  });
});

// The open edition (D-129): config/business.json with billing off, for `run`.
async function billingOff(run) {
  const dir = mkdtempSync(path.join(tmpdir(), 'sbe-billing-off-'));
  try {
    const raw = JSON.parse(readFileSync(BUSINESS_FILE, 'utf8'));
    raw.billing.enabled = false;
    const file = path.join(dir, 'business.json');
    writeFileSync(file, JSON.stringify(raw));
    resetBusinessConfigCache();
    getBusinessConfig({file});
    return await run();
  } finally {
    resetBusinessConfigCache();
    rmSync(dir, {recursive: true, force: true});
  }
}

test('billing off (D-129): a shop with no points left previews with nothing said of points, confirms, and nothing is reserved', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const ctx = createTenantContext(config, SHOP_ROW, {userId: 'staff-a', log});
  await ctx.points.ensure();
  await ctx.points.byHand({delta: -500, note: 'test', subject: {kind: 'system'}});
  await billingOff(async () => {
    await withServer({}, async ({post, get}) => {
      const {body} = await post('/preview', raisePrices);
      assert.equal(body.points, null);
      assert.equal((await get(`/drafts/${body.draft.id}`)).body.points, null);
      assert.equal((await post(`/drafts/${body.draft.id}/confirm`, {count: 2})).status, 200);
      assert.equal(Number((await repo().raw('batches').count({n: '*'}).first()).n), 1);
      assert.deepEqual(await ctx.points.read().then((row) => [row.balance, row.reserved]), [0, 0]);
    });
  });
});

test('a new preview replaces the author\'s draft: one draft per author and tool', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async ({post, get}) => {
    const first = (await post('/preview', raisePrices)).body.draft.id;
    const second = (await post('/preview', {...raisePrices, params: {percent: '20'}})).body.draft.id;
    assert.notEqual(first, second);
    assert.equal((await get(`/drafts/${first}`)).status, 404);
    assert.equal((await get(`/drafts/${second}`)).status, 200);
    const drafts = await repo().raw('operation_drafts').select('id', 'actor');
    assert.deepEqual(drafts.map((d) => [String(d.id), d.actor]), [[second, 'staff-a']]);
    const orphanItems = await repo().raw('operation_draft_items').whereNot('draft_id', Number(second)).count({n: '*'}).first();
    assert.equal(Number(orphanItems.n), 0, 'the replaced draft\'s items went with it');
  });
  // Another person's preview is theirs: the first author's stays.
  await withServer({}, async ({post}) => post('/preview', raisePrices));
  await withServer({userId: 'staff-b'}, async ({post}) => post('/preview', raisePrices));
  assert.equal(Number((await repo().raw('operation_drafts').count({n: '*'}).first()).n), 2);
});

test('the preview refuses what it cannot freeze, in words', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async ({post}) => {
    assert.deepEqual(await post('/preview', {...raisePrices, field: 'nothing'}), {status: 400, body: {error: 'invalid_field'}});
    // The SKU is editable since stage 9, step 2: an action it does not offer.
    assert.deepEqual(await post('/preview', {...raisePrices, field: 'sku', action: 'increase_percent', params: {percent: '5'}}), {status: 400, body: {error: 'invalid_action', reason: 'action_not_offered'}});
    assert.deepEqual(await post('/preview', {...raisePrices, params: {percent: '-5'}}), {status: 400, body: {error: 'invalid_action', reason: 'invalid_percent'}});
    assert.deepEqual(await post('/preview', {...raisePrices, selection: {kind: 'search', search: 'no such thing'}}), {status: 400, body: {error: 'empty_selection'}});
    assert.deepEqual(await post('/preview', {...raisePrices, selection: {kind: 'ids', ids: ['x']}}), {status: 400, body: {error: 'invalid_selection'}});
  });
  assert.equal(Number((await repo().raw('operation_drafts').count({n: '*'}).first()).n), 0, 'no draft for a refused preview');
});

test('the estimate without a budget counts Standard and says so', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({budget: null}, async ({post}) => {
    const {body} = await post('/preview', raisePrices);
    assert.deepEqual(body.estimate, {minutes: 1, productsPerSecond: 8, restoreRate: 100, restoreRateKnown: false});
  });
});

// ─── The confirmation ─────────────────────────────────────────────────────────

test('the confirmation: the author, the number of products that change, before the hour is out; then the operation runs', async (t) => {
  if (!reachable) return t.skip(SKIP);
  let id;
  await withServer({}, async ({post, get}) => {
    id = (await post('/preview', raisePrices)).body.draft.id;
    assert.deepEqual(await post(`/drafts/${id}/confirm`, {count: 3}), {status: 422, body: {error: 'count_mismatch', products: 2}});
    assert.deepEqual(await post(`/drafts/${id}/confirm`, {count: '2'}), {status: 422, body: {error: 'count_mismatch', products: 2}});

    // Not the author: not found, whatever the route.
    await withServer({userId: 'staff-b'}, async (other) => {
      assert.equal((await other.get(`/drafts/${id}`)).status, 404);
      assert.equal((await other.get(`/drafts/${id}/items`)).status, 404);
      assert.equal((await other.post(`/drafts/${id}/confirm`, {count: 2})).status, 404);
    });

    const ok = await post(`/drafts/${id}/confirm`, {count: 2});
    assert.equal(ok.status, 200);
    assert.equal(ok.body.confirmed, true);
    // Nothing else runs: it starts at once, its rows made from the selection.
    const {operation} = ok.body;
    assert.equal(operation.status, 'running');
    assert.equal(operation.position, 1);
    assert.equal(operation.mine, true);
    assert.equal(operation.toolTitle, 'Bulk edit');
    // The acceptance of stage 5, item 12: the batch names its tool.
    assert.equal((await repo().operations.byId(Number(operation.id))).tool_id, 'catalog.bulk.edit');
    assert.deepEqual(operation.description, {field: 'price', action: 'increase_percent', params: {percent: '10'}});
    assert.deepEqual(operation.products, {total: 2, written: 0, settled: 0});
    assert.equal(operation.values.waiting, 2);

    // Kept as the preview read the mirror: in the digits of the currency, not
    // the mirror's "10.0000" (D-109).
    const rows = await repo().raw('changes').where({batch_id: Number(operation.id)}).orderBy('id');
    assert.deepEqual(rows.map((row) => [row.entity, String(row.entity_id), String(row.product_id), row.field, JSON.parse(row.old_value), JSON.parse(row.new_value), row.status]), [
      ['variant', '4011', '401', 'price', '10.00', '11.00', 'pending'],
      ['variant', '4021', '402', 'price', '20.00', '22.00', 'pending'],
    ]);
    // Its selection is rows now: the draft is gone, and it is not confirmed twice.
    assert.equal((await get(`/drafts/${id}`)).status, 404);
    assert.equal((await post(`/drafts/${id}/confirm`, {count: 2})).status, 404);
    // Written a portion at a time by the shop's write job, queued for it
    // (step 4) - never as a batch of edits.
    assert.deepEqual(enqueued, [{shopId: SHOP_ID, shopDomain: SHOP_ROW.shop_domain, batchId: Number(operation.id)}]);
    assert.deepEqual(await repo().batches.open({limit: 10}), []);
    assert.deepEqual(await repo().batches.forgotten({olderThanMs: 0, limit: 10}), []);
  });

  // Past its hour, by the database's clock: refused.
  await withServer({}, async ({post, get}) => {
    const late = (await post('/preview', {...raisePrices, field: 'title', action: 'append', params: {text: ' 2026'}})).body.draft.id;
    await repo().raw('operation_drafts').where({id: Number(late)}).update({expires_at: repo().raw('operation_drafts').client.raw('NOW(3) - INTERVAL 1 SECOND')});
    assert.deepEqual(await post(`/drafts/${late}/confirm`, {count: 3}), {status: 410, body: {error: 'expired'}});
    assert.equal((await get(`/drafts/${late}`)).body.draft.expired, true);
  });
});

// Stage 6, step 2 (D-115 item3): before every start of a mass operation the
// person is exchanged for anew - forced, past the hourly mark - and only once
// the confirmation holds; a failed exchange fails nothing at this step.
test('a confirmation exchanges for its person anew before the operation starts; a refused number does not, a failed exchange stops nothing', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const asked = [];
  const registerPerson = async (req, options) => {
    asked.push({userId: req.ctx.userId, options, enqueuedBefore: enqueued.length});
    if (asked.length > 1) throw new Error('Shopify did not answer');
  };
  await withServer({registerPerson}, async ({post}) => {
    const id = (await post('/preview', raisePrices)).body.draft.id;
    assert.equal((await post(`/drafts/${id}/confirm`, {count: 3})).status, 422);
    assert.deepEqual(asked, [], 'a refused number exchanges for nobody');

    const ok = await post(`/drafts/${id}/confirm`, {count: 2});
    assert.equal(ok.status, 200);
    assert.deepEqual(asked, [{userId: 'staff-a', options: {force: true}, enqueuedBefore: 0}], 'once, forced, before the operation was queued');
  });

  const operationId = (await repo().raw('batches').max({id: 'id'}))[0].id;
  await repo().raw('batches').where({id: operationId}).update({status: 'done', finished_at: repo().raw('batches').client.raw('NOW(3)')});
  await withServer({registerPerson}, async ({post}) => {
    const id = (await post('/preview', raisePrices)).body.draft.id;
    const ok = await post(`/drafts/${id}/confirm`, {count: 2});
    assert.equal(ok.status, 200, 'the exchange threw, the confirmation stands');
    assert.equal(asked.length, 2);
  });
});

// The acceptance of stage 5, item 14 (D-093): the selection is frozen at the
// preview. A product the search finds only after it - added to the mirror, a
// title changed - is not in the operation; the confirmation is by the number of
// the frozen selection, and another number creates nothing.
test('acceptance 14: a product the search finds after the preview is not written; the number confirmed is the frozen one', async (t) => {
  if (!reachable) return t.skip(SKIP);
  try {
    await withServer({}, async ({post}) => {
      const {draft} = (await post('/preview', {...raisePrices, selection: {kind: 'search', search: 'Hat'}})).body;
      assert.deepEqual([draft.selection.count, draft.totals.productsChanging], [2, 2], 'Blue Hat and Red Hat');

      await repo().mirror.writeProducts(groupsFor([[404, 'Purple Hat', [[4041, '30.00']]]]), {complete: true});

      assert.deepEqual(await post(`/drafts/${draft.id}/confirm`, {count: 3}), {status: 422, body: {error: 'count_mismatch', products: 2}});
      assert.equal((await repo().raw('batches').count({n: '*'}).first()).n, 0, 'nothing is created on another number');
      const ok = await post(`/drafts/${draft.id}/confirm`, {count: 2});
      assert.equal(ok.status, 200);
      const rows = await repo().raw('changes').where({batch_id: Number(ok.body.operation.id)}).orderBy('id');
      assert.deepEqual(rows.map((row) => String(row.entity_id)), ['4011', '4021'], 'the frozen selection only - not 4041');
    });
  } finally {
    await repo().mirror.deleteProducts([404]);
  }
});

// ─── The table's filters through the route (stage 9, step 4; R-228) ──────────

// A filter on variants reaches the draft from the route, for either kind of
// selection: the draft keeps it, its rows are the variants it lets through,
// and so are the rows of the operation once confirmed - "price up to 15"
// writes 10.00 and the two 0.00, never Red Hat's 20.00.
const setPriceUpTo15 = (selection) => ({field: 'price', action: 'set', params: {amount: '5'}, selection: {...selection, filters: {price_max: '15'}}});
const rowsOf = async (batchId) => (await repo().raw('changes').where({batch_id: Number(batchId)}).orderBy('id')).map((row) => String(row.entity_id));

test('a filter on variants from the route to the operation - a search: the draft keeps it, its rows and the written rows are the variants it lets through', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async ({post, get}) => {
    const {status, body} = await post('/preview', setPriceUpTo15({kind: 'search', search: ''}));
    assert.equal(status, 200);
    assert.deepEqual(body.draft.selection, {kind: 'search', search: '', filters: {price_max: '15'}, count: 3, missing: 0});
    const items = await get(`/drafts/${body.draft.id}/items`);
    assert.deepEqual(items.body.rows.map((row) => row.variantId), ['4011', '4022', '4031'], 'not 4021 at 20.00');
    const ok = await post(`/drafts/${body.draft.id}/confirm`, {count: body.draft.totals.productsChanging});
    assert.equal(ok.status, 200);
    assert.deepEqual(await rowsOf(ok.body.operation.id), ['4011', '4022', '4031']);
  });
});

test('a filter on variants from the route to the operation - checked rows: Red Hat checked, only its 0.00 variant is written', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async ({post, get}) => {
    const {body} = await post('/preview', setPriceUpTo15({kind: 'ids', ids: ['402']}));
    assert.deepEqual(body.draft.selection, {kind: 'ids', filters: {price_max: '15'}, count: 1, missing: 0});
    assert.deepEqual((await get(`/drafts/${body.draft.id}/items`)).body.rows.map((row) => row.variantId), ['4022']);
    const ok = await post(`/drafts/${body.draft.id}/confirm`, {count: 1});
    assert.equal(ok.status, 200);
    assert.deepEqual(await rowsOf(ok.body.operation.id), ['4022'], 'one variant written, not 4021');
  });
});

// R-213 c, D-093: the draft is frozen - a variant that leaves the filter
// after the preview keeps its row; the comparison before the write decides.
test('a variant that leaves the filter after the preview keeps its row: the frozen draft is what is confirmed', async (t) => {
  if (!reachable) return t.skip(SKIP);
  try {
    await withServer({}, async ({post}) => {
      const {draft} = (await post('/preview', setPriceUpTo15({kind: 'search', search: 'Blue'}))).body;
      assert.equal(draft.totals.items, 1);
      await repo().mirror.writeProducts(groupsFor([[401, 'Blue Hat', [[4011, '30.00']]]]), {complete: true});
      const ok = await post(`/drafts/${draft.id}/confirm`, {count: 1});
      assert.equal(ok.status, 200);
      assert.deepEqual(await rowsOf(ok.body.operation.id), ['4011'], 'its row stays, not dropped by the filter now');
    });
  } finally {
    await repo().mirror.writeProducts(groupsFor([CATALOGUE[0]]), {complete: true});
  }
});

// ─── The queue (step 3) ───────────────────────────────────────────────────────

const priceOf = (ids, percent = '10') => ({field: 'price', action: 'increase_percent', params: {percent}, selection: {kind: 'ids', ids}});
const titleOf = (ids) => ({field: 'title', action: 'append', params: {text: ' (new)'}, selection: {kind: 'ids', ids}});
// 403's price is 0.00, which a percent leaves as it is: a price set changes it.
const setPriceOf = (ids) => ({field: 'price', action: 'set', params: {amount: '5'}, selection: {kind: 'ids', ids}});

async function confirmAs(userId, request) {
  return withServer({userId}, async ({post}) => {
    const {draft} = (await post('/preview', request)).body;
    return post(`/drafts/${draft.id}/confirm`, {count: draft.totals.productsChanging});
  });
}

// D-071, scenario 1; D-098 item2-3: one runs at a time, for all the staff.
test('one operation at a time for all staff: the second waits as #2 with no rows; every staff member sees both; a stop moves the queue', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const first = (await confirmAs('staff-a', priceOf(['401']))).body.operation;
  const second = (await confirmAs('staff-b', priceOf(['402']))).body.operation;
  assert.equal(first.status, 'running');
  assert.equal(second.status, 'queued');
  assert.equal(second.position, 2);
  assert.deepEqual(enqueued.map((job) => job.batchId), [Number(first.id)], 'a job for the one that started, none for the one waiting');
  // Nothing of it is settled before its rows are made (not "1 of 1 (100%)").
  assert.deepEqual(second.products, {total: 1, written: 0, settled: 0});
  assert.equal(await repo().raw('changes').where({batch_id: Number(second.id)}).count({n: '*'}).first().then((r) => Number(r.n)), 0, 'no rows while it waits');

  // staff-b's new preview is theirs: the queued operation keeps its selection.
  await withServer({userId: 'staff-b'}, async ({post}) => post('/preview', priceOf(['403'])));
  assert.equal(Number((await repo().raw('operation_drafts').where({actor: 'staff-b'}).count({n: '*'}).first()).n), 2);

  // Anyone sees the queue, and who started what.
  await withServer({userId: 'staff-c'}, async ({get}) => {
    const {body} = await get('/active');
    assert.equal(body.currency, 'USD');
    assert.deepEqual(body.operations.map((o) => [o.id, o.status, o.position, o.actor, o.mine]), [
      [first.id, 'running', 1, 'staff-a', false],
      [second.id, 'queued', 2, 'staff-b', false],
    ]);
    assert.equal(body.finished, null);
  });

  // A stop of the running one, by anyone: its rows not sent are discarded, it
  // ends stopped, and the next one starts - with its rows.
  await withServer({userId: 'staff-c'}, async ({post}) => {
    const stopped = await post(`/${first.id}/stop`, {});
    assert.equal(stopped.status, 200);
    assert.equal(stopped.body.stopped, 'running');
    assert.equal(stopped.body.operation.status, 'cancelled');
    assert.equal(stopped.body.operation.stoppedBy, 'staff-c');
    assert.equal(stopped.body.operation.values.cancelled, 1);
    assert.equal((await post(`/${first.id}/stop`, {})).status, 409, 'over already');
  });
  const firstRows = await repo().raw('changes').where({batch_id: Number(first.id)});
  assert.deepEqual(firstRows.map((row) => [row.status, row.error]), [['discarded', 'stopped']]);
  const next = await repo().operations.byId(Number(second.id));
  assert.equal(next.status, 'running');
  assert.deepEqual(enqueued.map((job) => job.batchId), [Number(first.id), Number(second.id)], 'the stop started the next one: its job is queued');
  assert.equal(Number((await repo().raw('changes').where({batch_id: Number(second.id)}).count({n: '*'}).first()).n), 1);

  // The stopped one stays on the bar of each person until they close it.
  await withServer({userId: 'staff-a'}, async ({get, post}) => {
    assert.equal((await get('/active')).body.finished.id, first.id);
    assert.deepEqual(await post(`/${second.id}/close`, {}), {status: 409, body: {error: 'not_over'}});
    assert.deepEqual(await post(`/${first.id}/close`, {}), {status: 200, body: {closed: true}});
    assert.equal((await get('/active')).body.finished, null);
  });
  await withServer({userId: 'staff-b'}, async ({get}) => {
    assert.equal((await get('/active')).body.finished.id, first.id, 'closed for staff-a only');
  });
});

test('a queued operation stopped leaves the queue at once: cancelled, its selection gone, nothing else moves', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const first = (await confirmAs('staff-a', priceOf(['401']))).body.operation;
  const second = (await confirmAs('staff-b', titleOf(['401']))).body.operation;
  assert.equal(second.status, 'queued', 'another field of the same product: into the queue');
  await withServer({userId: 'staff-b'}, async ({post}) => {
    const {body} = await post(`/${second.id}/stop`, {});
    assert.equal(body.stopped, 'queued');
    assert.equal(body.operation.status, 'cancelled');
  });
  assert.equal(Number((await repo().raw('operation_drafts').whereNotNull('batch_id').count({n: '*'}).first()).n), 0);
  assert.equal((await repo().operations.byId(Number(first.id))).status, 'running');
});

// Found in the admin on 29.09 (N3): the one taken out of the queue ended
// first, the running one ahead of it - the lower number - after it. The bar
// showed the queued one's "written 0 of 1" and never the other's result; and
// closing by the number would have closed the later one too. By when they ended.
test('the bar shows the operation that ended last, not the highest number; closing it closes every one that ended before', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const knex = getPool(config, 'default');
  const running = (await confirmAs('staff-a', priceOf(['401']))).body.operation;
  const queued = (await confirmAs('staff-b', priceOf(['402']))).body.operation;
  assert.equal(queued.status, 'queued');
  assert.ok(Number(queued.id) > Number(running.id));

  await withServer({userId: 'staff-c'}, async ({post, get}) => {
    assert.equal((await post(`/${queued.id}/stop`, {})).status, 200);
    // Ended a moment before the running one: a clock of milliseconds could
    // put the two in the same one.
    await repo().raw('batches').where({id: Number(queued.id)}).update({finished_at: knex.raw('NOW(3) - INTERVAL 2 SECOND')});
    assert.equal((await post(`/${running.id}/stop`, {})).status, 200);

    const shown = (await get('/active')).body.finished;
    assert.equal(shown.id, running.id, 'the one that ended last, with its result');
    assert.equal(shown.status, 'cancelled');

    assert.deepEqual(await post(`/${running.id}/close`, {}), {status: 200, body: {closed: true}});
    assert.equal((await get('/active')).body.finished, null, 'the queued one ended before it: closed too');
  });

  // Another person still sees it; one that ends later shows again.
  await withServer({userId: 'staff-a'}, async ({get}) => {
    assert.equal((await get('/active')).body.finished.id, running.id);
  });
  const later = (await confirmAs('staff-a', setPriceOf(['403']))).body.operation;
  await withServer({userId: 'staff-c'}, async ({post, get}) => {
    assert.equal((await post(`/${later.id}/stop`, {})).status, 200);
    assert.equal((await get('/active')).body.finished.id, later.id);
  });
});

// D-097 item7: an operation over stays on the bar a day after its end - unless
// closed before - and in the history for the journal's term (D-107). 06.10:
// operation 468 was asked about four days after its end; it was at the top of
// the history, not on the bar.
test('a finished operation leaves the bar a day after its end, closed or not; the history keeps it', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const knex = getPool(config, 'default');
  const operation = (await confirmAs('staff-a', priceOf(['401']))).body.operation;
  await withServer({userId: 'staff-c'}, async ({post, get}) => {
    assert.equal((await post(`/${operation.id}/stop`, {})).status, 200);
    const endedAgo = (hours) => repo().raw('batches').where({id: Number(operation.id)}).update({finished_at: knex.raw('NOW(3) - INTERVAL ? HOUR', [hours])});

    await endedAgo(23);
    assert.equal((await get('/active')).body.finished?.id, operation.id, 'ended 23 hours ago: on the bar');

    await endedAgo(25);
    const bar = (await get('/active')).body;
    assert.equal(bar.finished, null, 'ended 25 hours ago: off the bar, nobody closed it');
    assert.deepEqual([bar.operations, bar.held], [[], []]);
    assert.equal((await get('/')).body.rows[0].id, operation.id, 'the history keeps it, newest first');
  });
});

// Found in the admin on 29.09 (N1): at 26 s old an operation had written 260
// products; over a whole minute that is 4.3 a second and "~22 min left" for
// ~10 min. Over its own seconds alone the pace leaps at the start: 32 products
// at 6 s is 5.3 a second, ~31 min; 147 at 12 s is 12.3, ~13 min - for ~17
// (29.09, a wide frame). The seconds of the minute before the start are
// counted at the preview's 8 a second.
// 07.10, 12:57: an operation the pause of writing holds (development) says it
// waits - on the bar, in its details - with no time to the end. Outside
// development the pause holds nothing, and nothing is said.
test('the pause of writing in development: a running operation says it waits, with no time left; outside development nothing is said', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const running = (await confirmAs('staff-a', priceOf(['401']))).body.operation;
  await repo().options.set('write.paused', true);
  try {
    await withServer({cfg: testConfig({NODE_ENV: 'development'})}, async ({get}) => {
      const active = (await get('/active')).body.operations.find((operation) => operation.id === running.id);
      assert.deepEqual([active.status, active.writesPaused, active.remainingSeconds], ['running', true, null]);
      assert.equal((await get(`/${running.id}`)).body.operation.writesPaused, true, 'the details say it too');
    });
    await withServer({}, async ({get}) => {
      const active = (await get('/active')).body.operations.find((operation) => operation.id === running.id);
      assert.equal(active.writesPaused, false);
      assert.notEqual(active.remainingSeconds, null);
    });
  } finally {
    await repo().options.set('write.paused', false);
  }
});

test('the time left counts the pace of the last minute, its part before the start at the preview pace', async (t) => {
  assert.equal(remainingSeconds({productsLeft: 5723, productsLastMinute: 260, paceSeconds: 26}), 646);
  assert.equal(remainingSeconds({productsLeft: 9968, productsLastMinute: 32, paceSeconds: 6}), 1289);
  assert.equal(remainingSeconds({productsLeft: 9853, productsLastMinute: 147, paceSeconds: 12}), 1114);
  assert.equal(remainingSeconds({productsLeft: 5723, productsLastMinute: 260}), 1321, 'a minute when not said');
  assert.equal(remainingSeconds({productsLeft: 600, productsLastMinute: 600, paceSeconds: 600}), 60, 'never more than a minute');
  assert.equal(remainingSeconds({productsLeft: 800, productsLastMinute: 0, paceSeconds: 5}), 100, 'nothing written yet: the preview pace');
  if (!reachable) return t.skip(SKIP);
  const running = (await confirmAs('staff-a', priceOf(['401']))).body.operation;
  const counts = await repo().operations.counts(Number(running.id));
  assert.ok(counts.paceSeconds >= 1 && counts.paceSeconds < 60, `a few seconds old: ${counts.paceSeconds}`);
  await repo().raw('batches').where({id: Number(running.id)}).update({started_at: getPool(config, 'default').raw('NOW(3) - INTERVAL 5 MINUTE')});
  assert.equal((await repo().operations.counts(Number(running.id))).paceSeconds, 60);
});

// D-098 item4.
test('a selection meeting a queued or running operation on the same field is refused at Confirm; another field or other products are queued', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const running = (await confirmAs('staff-a', priceOf(['401', '402']))).body.operation;
  const queued = (await confirmAs('staff-a', titleOf(['403']))).body.operation;
  assert.equal(queued.status, 'queued');

  // The same field, one product in common with the running one.
  const refused = await confirmAs('staff-b', priceOf(['402', '403'], '5'));
  assert.deepEqual(refused, {status: 409, body: {error: 'overlap', products: 1, position: 1, field: 'price'}});
  // The same field as the queued one.
  assert.deepEqual(await confirmAs('staff-b', titleOf(['403'])), {status: 409, body: {error: 'overlap', products: 1, position: 2, field: 'title'}});
  // Nothing was queued for the refused ones; their drafts stay theirs.
  assert.equal((await repo().operations.active()).length, 2);
  // Another field of the running one's products, other products of the same field: queued.
  assert.equal((await confirmAs('staff-b', titleOf(['401']))).body.operation.status, 'queued');
  assert.equal((await confirmAs('staff-c', setPriceOf(['403']))).body.operation.status, 'queued');
  assert.deepEqual((await repo().operations.active()).map((o) => o.id), [Number(running.id), Number(queued.id), Number(queued.id) + 1, Number(queued.id) + 2]);
});

// D-071 item4 and 7: the rows of an operation and the edits of cells follow one rule.
test('the rows of an operation follow D-064: a later cell edit replaces a waiting row, and a row made later replaces a waiting cell edit', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // A cell edit of 402's first variant waits: it is the only one, and nothing sends it here.
  const ctx = ctxFor('staff-b');
  const manual = await ctx.repo.changes.createEdit({
    entity: 'variant', entityId: 4021, productId: 402, field: 'price', oldValue: '20.0000', newValue: '25.00', actor: 'staff-b', toolId: 'catalog.edit.inline',
  }, planEdit);
  const operation = (await confirmAs('staff-a', priceOf(['401', '402']))).body.operation;
  // The operation's row, made later, replaced the waiting edit and took its base.
  const replacedManual = await repo().changes.byId(manual.change.id);
  assert.equal(replacedManual.status, 'discarded');
  const rows = await repo().raw('changes').where({batch_id: Number(operation.id)}).orderBy('id');
  assert.equal(Number(replacedManual.replaced_by), Number(rows[1].id));

  // A cell edit made now replaces the operation's waiting row for 401.
  const later = await ctx.repo.changes.createEdit({
    entity: 'variant', entityId: 4011, productId: 401, field: 'price', oldValue: '10.0000', newValue: '12.00', actor: 'staff-b', toolId: 'catalog.edit.inline',
  }, planEdit);
  assert.equal(later.replaced, Number(rows[0].id));
  await withServer({}, async ({get}) => {
    const items = (await get(`/${operation.id}/items`)).body;
    assert.deepEqual(items.rows.map((row) => [row.productTitle, row.variantTitle, row.oldValue, row.newValue, row.status]), [
      ['Blue Hat', 'V1', '10.00', '11.00', 'replaced'],
      ['Red Hat', 'V1', '20.00', '22.00', 'waiting'],
    ]);
    assert.deepEqual((await get(`/${operation.id}/items?status=replaced`)).body.rows.map((row) => row.productId), ['401']);
    assert.equal((await get(`/${operation.id}/items?status=maybe`)).status, 400);
    const {body} = await get(`/${operation.id}`);
    assert.equal(body.operation.values.replaced, 1);
    assert.equal(body.operation.products.settled, 1, '401 is done with: its row was replaced');
  });
});

test('a start cut off goes on after its last product and makes no row twice', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // The operation into the queue by hand, its start cut off after the rows of
  // its one portion and before the draft went.
  const draft = await withServer({}, async ({post}) => (await post('/preview', priceOf(['401', '402']))).body.draft);
  const queued = await repo().operations.enqueue({draftId: Number(draft.id), actor: 'staff-a', toolId: 'catalog.bulk.edit'});
  const claim = await repo().operations.claimNext();
  assert.deepEqual(claim, {batchId: queued.batchId, draftId: Number(draft.id)});
  await repo().operations.startPortion({batchId: claim.batchId, draftId: claim.draftId, afterProductId: 0, plan: planEdit});
  assert.equal(Number((await repo().raw('changes').where({batch_id: claim.batchId}).count({n: '*'}).first()).n), 2);
  // The same portion once more - two makers of rows, or a cursor gone wrong:
  // nothing is made twice.
  assert.deepEqual(await repo().operations.startPortion({batchId: claim.batchId, draftId: claim.draftId, afterProductId: 0, plan: planEdit}), {rows: 0, lastProductId: 402});
  assert.equal(Number((await repo().raw('changes').where({batch_id: claim.batchId}).count({n: '*'}).first()).n), 2);

  // The next dispatch takes it up: the same operation, no new rows, the draft gone.
  const {getProducerClient} = await import('../src/core/redis.js');
  const result = await dispatch({ctx: ctxFor(), redis: getProducerClient(config), config, log});
  assert.deepEqual(result, {started: [claim.batchId]});
  assert.equal(Number((await repo().raw('changes').where({batch_id: claim.batchId}).count({n: '*'}).first()).n), 2);
  assert.equal(Number((await repo().raw('operation_drafts').count({n: '*'}).first()).n), 0);
  assert.equal((await repo().operations.byId(claim.batchId)).kind, OPERATION_KIND);
});

test('the history: every operation newest first, for anyone, with who and what; one opens with its rows', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const first = (await confirmAs('staff-a', priceOf(['401']))).body.operation;
  const second = (await confirmAs('staff-b', titleOf(['402']))).body.operation;
  await withServer({userId: 'staff-c'}, async ({get}) => {
    const {body} = await get('/?perPage=1');
    assert.deepEqual([body.total, body.page, body.perPage, body.currency], [2, 1, 1, 'USD']);
    assert.deepEqual(body.rows.map((o) => [o.id, o.actor, o.toolTitle, o.status]), [[second.id, 'staff-b', 'Bulk edit', 'queued']]);
    assert.deepEqual((await get('/?page=2&perPage=1')).body.rows.map((o) => o.id), [first.id]);
    assert.equal((await get('/?perPage=101')).status, 400);
    assert.equal((await get('/999999')).status, 404);
    assert.equal((await get('/abc')).status, 404);
    const one = (await get(`/${first.id}`)).body.operation;
    assert.deepEqual([one.id, one.status, one.products.total], [first.id, 'running', 1]);
  });
});

test('a draft still building, or one that changes nothing, is not confirmed', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async ({post}) => {
    const nothing = (await post('/preview', {...raisePrices, selection: {kind: 'ids', ids: ['403']}})).body.draft;
    assert.equal(nothing.totals.productsChanging, 0);
    assert.deepEqual(await post(`/drafts/${nothing.id}/confirm`, {count: 0}), {status: 409, body: {error: 'nothing_to_change'}});

    const id = (await post('/preview', raisePrices)).body.draft.id;
    await repo().raw('operation_drafts').where({id: Number(id)}).update({status: 'building'});
    assert.deepEqual(await post(`/drafts/${id}/confirm`, {count: 2}), {status: 409, body: {error: 'not_ready'}});
  });
});

// ─── The draft itself ─────────────────────────────────────────────────────────

// D-095: a draft is written a portion at a time, and its items are numbered on
// across the portions - the order of the preview, and the page of the items.
test('a draft is written a portion at a time, its items numbered on across portions', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const item = (productId) => ({productId, variantId: null, outcome: 'same', oldValue: 'x', newValue: 'x'});
  const id = await repo().drafts.start({toolId: 'catalog.bulk.edit', actor: 'staff-a', field: 'title', action: 'set', params: {value: 'x'}, selection: {kind: 'ids'}});
  await repo().drafts.addItems(id, 0, [item(401), item(402)]);
  await repo().drafts.addItems(id, 2, [item(403)]);
  const page = await repo().drafts.items(id);
  assert.deepEqual(page.rows.map((row) => [Number(row.seq), String(row.product_id)]), [[0, '401'], [1, '402'], [2, '403']]);
  assert.equal(page.total, 3);
});

// ─── The hourly removal ───────────────────────────────────────────────────────

test('drafts past their hour and the items of a replaced draft are removed', async (t) => {
  if (!reachable) return t.skip(SKIP);
  let kept;
  await withServer({}, async ({post}) => post('/preview', raisePrices));
  await withServer({userId: 'staff-b'}, async ({post}) => {
    kept = (await post('/preview', raisePrices)).body.draft.id;
  });
  const knex = repo().raw('operation_drafts').client;
  await repo().raw('operation_drafts').where({actor: 'staff-a'}).update({expires_at: knex.raw('NOW(3) - INTERVAL 1 SECOND')});
  // Items left behind by a draft a newer preview replaced mid-way.
  await repo().raw('operation_draft_items').insert({draft_id: 999999, seq: 0, product_id: 401, variant_id: null, outcome: 'same'});

  assert.deepEqual(await repo().drafts.removeExpired(), {drafts: 1, items: 5});
  const left = await repo().raw('operation_drafts').pluck('id');
  assert.deepEqual(left.map(String), [kept]);
  assert.equal(Number((await repo().raw('operation_draft_items').whereNot('draft_id', Number(kept)).count({n: '*'}).first()).n), 0);
  assert.deepEqual(await repo().drafts.removeExpired(), {drafts: 0, items: 0});
});

test('a confirmed draft has no hour: the hourly removal leaves the selection of an operation in the queue', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await confirmAs('staff-a', priceOf(['401']));
  const queued = (await confirmAs('staff-b', priceOf(['402']))).body.operation;
  const draft = await repo().raw('operation_drafts').where({batch_id: Number(queued.id)}).first('id', 'expires_at');
  assert.equal(draft.expires_at, null);
  assert.deepEqual(await repo().drafts.removeExpired(), {drafts: 0, items: 0});
  assert.ok(await repo().raw('operation_drafts').where({id: draft.id}).first('id'));
});

// D-097 item4: "Stopped: written 37 of 100" - a stopped operation ends stopped,
// whatever it wrote before the stop.
test('a stop after some rows were written: the rest discarded, the operation stopped with what it wrote', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const operation = (await confirmAs('staff-a', priceOf(['401', '402']))).body.operation;
  const [written] = await repo().raw('changes').where({batch_id: Number(operation.id)}).orderBy('id');
  // As the writer of step 4 would leave it: sent, applied, with Shopify's moment.
  await repo().raw('changes').where({id: written.id}).update({status: 'applied', applied_at: repo().raw('changes').client.raw('NOW(3)'), remote_applied_at: '2026-09-28 21:00:00.000'});
  await withServer({userId: 'staff-b'}, async ({post}) => {
    const {body} = await post(`/${operation.id}/stop`, {});
    assert.equal(body.operation.status, 'cancelled');
    assert.deepEqual(body.operation.products, {total: 2, written: 1, settled: 2});
    assert.deepEqual([body.operation.values.applied, body.operation.values.cancelled], [1, 1]);
  });
});

// ─── Discrepancies (stage 5, step 5; D-071 item5-6) ───────────────────────────

// D-071 item6: the page always advises; the numbers come from what other
// programs did after our operations.
test('the preview warns before an operation: the days it looks back, and what other programs did after our writes', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async ({post}) => {
    assert.deepEqual((await post('/preview', priceOf(['401']))).body.warning, {days: 30, afterWrite: null});
  });
  const [batchId] = await repo().raw('batches').insert({kind: OPERATION_KIND, tool_id: 'catalog.bulk.edit', source: 'ui', actor: 'staff-a', status: 'done'});
  await repo().discrepancies.recordAfterWrite({
    batchId: Number(batchId),
    change: {id: 1, product_id: 401, entity: 'variant', entity_id: 4011, field: 'price'},
    ourValue: '11.00',
    theirValue: '12',
    writtenAt: '2026-09-29 10:00:00.000',
    shopifyUpdatedAt: '2026-09-29 10:07:00.000',
  });
  await withServer({}, async ({post, get}) => {
    const {body} = await post('/preview', priceOf(['401']));
    assert.deepEqual(body.warning, {days: 30, afterWrite: {values: 1, operations: 1, minutes: {median: 7, longest: 7}}});
    assert.deepEqual((await get(`/drafts/${body.draft.id}`)).body.warning, body.warning);
  });
});

test('an operation that ends with discrepancies holds the queue for everyone: /active has it, its report lists them, "continue" starts the next', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const first = (await confirmAs('staff-a', priceOf(['401']))).body.operation;
  const second = (await confirmAs('staff-b', priceOf(['402']))).body.operation;
  assert.equal(second.status, 'queued');

  // The one row of the first finds another value in Shopify before the write.
  const [row] = await repo().changes.byBatch(Number(first.id));
  assert.equal(await repo().operations.conflict(row, '99.00'), true);
  assert.equal((await repo().operations.settle(Number(first.id))).status, 'done_with_errors');

  await withServer({userId: 'staff-c'}, async ({get, post}) => {
    let {body} = await get('/active');
    assert.deepEqual(body.held.map((held) => [held.id, held.holdsQueue, held.discrepancies]), [[first.id, true, {values: 1, before: 1, after: 0}]]);
    // The one waiting says which operation holds the queue (D-110).
    assert.deepEqual(body.operations.map((operation) => [operation.id, operation.status, operation.heldBy]), [[second.id, 'queued', [first.id]]]);

    const report = (await get(`/${first.id}/discrepancies`)).body;
    assert.equal(report.total, 1);
    const [line] = report.rows;
    assert.deepEqual(
      [line.productTitle, line.variantTitle, line.sku, line.field, line.ours, line.theirs, line.source, line.minutesAfter],
      // Ours is the row's "was", in the digits of the currency (D-109); the page formats money.
      ['Blue Hat', 'V1', 'SKU-4011', 'price', '10.00', '99.00', 'before', null]
    );
    assert.ok(Date.parse(line.changedAt) > 0);

    enqueued.length = 0;
    assert.deepEqual((await post('/queue/continue', {operationId: first.id})).body, {released: 1, held: [], started: [second.id]});
    assert.deepEqual(enqueued.map((job) => job.batchId), [Number(second.id)], 'the write job of the one that started');
    ({body} = await get('/active'));
    assert.deepEqual(body.held, []);
    assert.deepEqual(body.operations.map((operation) => [operation.id, operation.status]), [[second.id, 'running']]);
    assert.deepEqual(await post('/queue/continue', {operationId: first.id}), {status: 409, body: {error: 'not_held'}});
  });
  assert.equal((await repo().operations.byId(Number(first.id))).queue_released_by, 'staff-c');
});

// D-110: a hold is an operation's own. Its row's "Continue the queue" releases it
// and no other - the queue goes on once none is left - and each records who
// accepted its discrepancies.
test('two operations hold the queue: continuing one releases its hold only and the queue stays; continuing the other - it goes on (D-110)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // Two operations over, each with a discrepancy after its write: both hold.
  const holding = [];
  for (const [index, variant] of [[1, 4011], [2, 4021]]) {
    const [batchId] = await repo().raw('batches').insert({kind: OPERATION_KIND, tool_id: 'catalog.bulk.edit', source: 'ui', actor: 'staff-a', status: 'done'});
    await repo().discrepancies.recordAfterWrite({
      batchId: Number(batchId),
      change: {id: index, product_id: Math.floor(variant / 10), entity: 'variant', entity_id: variant, field: 'price'},
      ourValue: '11.00',
      theirValue: '12.00',
      writtenAt: '2026-10-01 10:00:00.000',
      shopifyUpdatedAt: '2026-10-01 10:05:00.000',
      hold: true,
    });
    holding.push(String(batchId));
  }
  const [first, second] = holding;
  const third = (await confirmAs('staff-b', priceOf(['401']))).body.operation;
  assert.equal(third.status, 'queued');

  await withServer({userId: 'staff-c'}, async ({get, post}) => {
    let {body} = await get('/active');
    assert.deepEqual(body.held.map((held) => held.id), [first, second]);
    assert.deepEqual(body.operations.map((operation) => [operation.id, operation.status, operation.heldBy]), [[third.id, 'queued', [first, second]]]);

    // The first row's button: its hold, and no other; the queue stays.
    enqueued.length = 0;
    assert.deepEqual((await post('/queue/continue', {operationId: first})).body, {released: 1, held: [second], started: []});
    assert.deepEqual(enqueued, [], 'nothing started');
    ({body} = await get('/active'));
    assert.deepEqual(body.held.map((held) => held.id), [second]);
    assert.deepEqual(body.operations.map((operation) => [operation.id, operation.status, operation.heldBy]), [[third.id, 'queued', [second]]]);
    assert.deepEqual(await post('/queue/continue', {operationId: first}), {status: 409, body: {error: 'not_held'}}, 'released already');
  });

  // The second, by another staff member: no hold left - the queue goes on.
  await withServer({userId: 'staff-d'}, async ({get, post}) => {
    assert.deepEqual((await post('/queue/continue', {operationId: second})).body, {released: 1, held: [], started: [third.id]});
    const {body} = await get('/active');
    assert.deepEqual(body.held, []);
    assert.deepEqual(body.operations.map((operation) => [operation.id, operation.status, operation.heldBy]), [[third.id, 'running', []]]);
  });
  // Each records who accepted its discrepancies, by this button.
  for (const [id, who] of [[first, 'staff-c'], [second, 'staff-d']]) {
    const row = await repo().operations.byId(Number(id));
    assert.deepEqual([row.queue_released_by, row.queue_released_for], [who, null]);
  }
});

test('"Continue the queue" names the operation: none is a bad request, an unknown one not found, one not holding the queue a conflict', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const running = (await confirmAs('staff-a', priceOf(['401']))).body.operation;
  await withServer({userId: 'staff-c'}, async ({post}) => {
    assert.deepEqual(await post('/queue/continue', {}), {status: 400, body: {error: 'invalid_request'}});
    assert.deepEqual(await post('/queue/continue', {operationId: 'x'}), {status: 400, body: {error: 'invalid_request'}});
    assert.deepEqual(await post('/queue/continue', {operationId: '999999'}), {status: 404, body: {error: 'not_found'}});
    assert.deepEqual(await post('/queue/continue', {operationId: running.id}), {status: 409, body: {error: 'not_held'}});
  });
});

// ─── The plan asked of Shopify before an operation (stage 7, step 4b) ─────────

// config/business.json with the Free plan without the bulk tool, for `run`.
async function freeWithoutBulk(run) {
  const dir = mkdtempSync(path.join(tmpdir(), 'sbe-plan-check-'));
  try {
    const raw = JSON.parse(readFileSync(BUSINESS_FILE, 'utf8'));
    raw.plans.handles.free.tools = [CORE_TOOLS.VIEW, CORE_TOOLS.INLINE_EDIT, CORE_TOOLS.ACCESS];
    const file = path.join(dir, 'business.json');
    writeFileSync(file, JSON.stringify(raw));
    resetBusinessConfigCache();
    getBusinessConfig({file});
    return await run();
  } finally {
    resetBusinessConfigCache();
    rmSync(dir, {recursive: true, force: true});
  }
}

// A check of the plan that writes `copy` as Shopify's answer would, and keeps
// what it was asked.
function planCheckWriting(copy) {
  const asked = [];
  return {
    asked,
    configured: true,
    async check(ctx, options) {
      asked.push({...options, enqueuedBefore: enqueued.length});
      if (copy) await saveShopPlan(config, SHOP_ID, copy, {via: options.via, requestedAt: await requestMoment(config)});
      return {checked: true, applied: true, followed: 'none'};
    },
  };
}

const PAID_COPY = {status: 'active', handle: 'paid', billingPeriod: 'EVERY_30_DAYS'};
const NO_COPY = {status: 'none', handle: null};

test('the confirmation asks the plan of Shopify before the operation is queued, at the highest priority, once; a check that fails stops nothing (D-124 item3; R-110; a rollback - rollback.test.js)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const planCheck = planCheckWriting(null);
  await withServer({planCheck}, async ({post}) => {
    const id = (await post('/preview', raisePrices)).body.draft.id;
    const ok = await post(`/drafts/${id}/confirm`, {count: 2});
    assert.equal(ok.status, 200);
    assert.deepEqual(planCheck.asked, [{via: 'confirm', priority: 'high', enqueuedBefore: 0}]);
  });
  await repo().raw('batches').update({status: 'done', finished_at: repo().raw('batches').client.raw('NOW(3)')});
  const broken = {configured: true, check: async () => { throw new Error('the database went away'); }};
  await withServer({planCheck: broken}, async ({post}) => {
    const id = (await post('/preview', raisePrices)).body.draft.id;
    assert.equal((await post(`/drafts/${id}/confirm`, {count: 2})).status, 200, 'the last copy holds');
  });
});

// R-129 c: the guard asks Shopify only when the plan refuses - a person whose
// rights refuse costs the Partner API nothing.
test('a confirmation refused by the person\'s rights asks Shopify nothing (R-129 c)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  let draftId;
  await withServer({}, async ({post}) => {
    draftId = (await post('/preview', raisePrices)).body.draft.id;
  });
  const planCheck = planCheckWriting(PAID_COPY);
  await withServer({cfg: testConfig({ACCESS_RIGHTS: 'enforce'}), planCheck, userId: 'staff-without-rights'}, async ({post}) => {
    const refused = await post(`/drafts/${draftId}/confirm`, {count: 2});
    assert.equal(refused.status, 403);
    assert.notEqual(refused.body.reason, 'not_in_plan');
  });
  assert.deepEqual([planCheck.asked, enqueued.length], [[], 0]);
});

test('the plan the direct check writes is the one the confirmation is checked by: moved up - the old copy does not refuse; moved down - refused, nothing queued (R-62 d, R-88)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await freeWithoutBulk(async () => {
    // Up: the draft made on Paid; then a copy says Free, which has no bulk
    // edit - Shopify, asked at the confirmation, says Paid.
    await saveShopPlan(config, SHOP_ID, PAID_COPY, {via: 'open', requestedAt: await requestMoment(config)});
    let draftId;
    await withServer({}, async ({post}) => {
      draftId = (await post('/preview', raisePrices)).body.draft.id;
    });
    await saveShopPlan(config, SHOP_ID, NO_COPY, {via: 'open', requestedAt: await requestMoment(config)});
    const up = planCheckWriting(PAID_COPY);
    await withServer({planCheck: up}, async ({post}) => {
      const ok = await post(`/drafts/${draftId}/confirm`, {count: 2});
      assert.equal(ok.status, 200, 'the guard asked Shopify and checked again');
      assert.equal(up.asked.length, 1, 'once: the guard asked, the confirmation does not ask again');
      assert.equal(enqueued.length, 1);
    });
    await repo().raw('batches').update({status: 'done', finished_at: repo().raw('batches').client.raw('NOW(3)')});
    // Down: the copy says Paid; Shopify says none - Free, without bulk edit.
    await saveShopPlan(config, SHOP_ID, PAID_COPY, {via: 'open', requestedAt: await requestMoment(config)});
    const down = planCheckWriting(NO_COPY);
    await withServer({planCheck: down}, async ({post}) => {
      const id = (await post('/preview', raisePrices)).body.draft.id;
      const refused = await post(`/drafts/${id}/confirm`, {count: 2});
      assert.deepEqual([refused.status, refused.body.reason], [403, 'not_in_plan'], 'the second check sees the new plan');
      assert.equal(enqueued.length, 1, 'nothing more queued');
    });
  });
});
