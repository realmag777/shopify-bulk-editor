// The spending of points (stage 7, step 3; foundations §3.3, §3.4; I-155): a
// mass operation and an edit of a cell reserve their price in the transaction
// that makes them, the worker writes within it, and what was really written is
// charged - different products, applied with the moment Shopify recorded our
// write - at the price the reserve was made for; the rest comes back.
//
// Shop id 962, database sbe_t_962, dropped afterwards; for the database a
// redact erased, a second shop, 961, whose database never existed. The shops'
// rows and points are in the tests' copy of sbe_core (tests/helpers/core.js).

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createTenantContext} from '../src/core/db/tenant.js';
import {createInlineEdit, overwriteConflict, retryFailed} from '../src/core/changes/journal.js';
import {dispatch, stopOperation} from '../src/core/operations/queue.js';
import {computeRollbackPreview} from '../src/core/operations/rollback.js';
import {loadCoreFields} from '../src/core/fields/registry.js';
import {CORE_TOOLS_FILE, resetCoreToolsCache} from '../src/core/tools/registry.js';
import {cleanJournal} from '../src/core/changes/retention.js';
import {settleOverReserves} from '../src/core/points/settle.js';
import {
  readShopPoints, freeMonthAt, ensurePoints, reservePoints, accrueCycle, NotEnoughPointsError, openReservesSum, shopsWithOpenReserves,
} from '../src/core/db/points.js';
import {keys, closeRedis} from '../src/core/redis.js';
import {closeQueues} from '../src/core/queue.js';
import {productRowFromNode, variantRowFromNode, applyVariantAggregates} from '../src/connectors/shopify/mapper.js';
import {createWriteProcessor, WRITE_JOB} from '../src/workers/write.js';
import {settlePointsOfRedacted, createWebhookProcessor} from '../src/workers/webhook.js';
import {Hooks} from '../src/core/hooks.js';
import {testConfig, silentLog, caughtAsync} from './helpers/env.js';
import {shopRow} from './helpers/shop.js';
import {coreShop, clearShopPoints} from './helpers/core.js';
import {asCoreRepo, asLiveNode} from './helpers/fakes.js';
import {fakeShopifyWrites} from './helpers/fake-shopify-writes.js';
import {connectRedis} from './helpers/redis.js';

const config = testConfig();
const log = silentLog();
const SHOP_ID = 962;
const DB = buildTenantDbName(config, SHOP_ID);
const SHOP_ROW = shopRow({id: SHOP_ID, shop_domain: 'points-spend-test.myshopify.com'});
const GONE_ID = 961;
const GONE_ROW = shopRow({id: GONE_ID, shop_domain: 'points-gone-test.myshopify.com'});
const SKIP = 'MariaDB or Redis is not reachable - start them with "docker compose up -d"';

// Product 101 has one variant; 102 has two; 103 one.
const CATALOGUE = [
  [101, 'Product 101', [[1001, '10.00']]],
  [102, 'Product 102', [[2001, '20.00'], [2002, '30.00']]],
  [103, 'Product 103', [[3001, '40.00']]],
];

let reachable = false;
let redis = null;
const gid = (type, id) => `gid://shopify/${type}/${id}`;
const ctxFor = (userId = 'staff-a', row = SHOP_ROW) => createTenantContext(config, row, {userId, log});
const repo = () => ctxFor().repo;
const db = () => getPool(config, 'default');
const core = (name) => db().withSchema(config.db.coreName).table(name);

// ─── Points ───────────────────────────────────────────────────────────────────

const figures = async () => {
  const row = await readShopPoints(config, SHOP_ID);
  return {balance: row.balance, reserved: row.reserved};
};
const reserveOf = (kind, id, shopId = SHOP_ID) => core('point_reserves').where({shop_id: shopId, ref_kind: kind, ref_id: id}).first();
const ledger = () => db().withSchema(DB).table('points_ledger').orderBy('id')
  .select('kind', 'balance_delta', 'reserved_delta', 'tool_id', 'batch_id', 'change_id', 'subject_kind', 'subject_id');

// The free balance set to `points` by a movement by hand, as the owner of the
// service would make it.
async function setFree(points) {
  await ensurePoints(config, SHOP_ROW);
  const {balance} = await readShopPoints(config, SHOP_ID);
  if (balance !== points) await ctxFor().points.byHand({delta: points - balance, note: 'test', subject: {kind: 'system'}});
}

// ─── Shopify and the worker ───────────────────────────────────────────────────

const fakeShopify = () => fakeShopifyWrites({shopId: SHOP_ID, catalogue: CATALOGUE});

function fakeJob(batchId, {name = WRITE_JOB.BATCH} = {}) {
  return {
    id: `job-${batchId}`,
    name,
    data: {shopId: SHOP_ID, shopDomain: SHOP_ROW.shop_domain, batchId},
    delays: [],
    async moveToDelayed(at, token) {
      this.delays.push({at, token});
    },
  };
}

// `reserved` - the shops the sweep's points see (R-82 a): none unless a test
// gives them. `createContext` - the worker's own, or a test's.
function worker({shopify = fakeShopify(), reserved = async () => [], createContext = undefined} = {}) {
  const processor = createWriteProcessor({
    config,
    log,
    client: shopify.api,
    redis,
    repo: asCoreRepo({
      findShopByDomain: async (_config, domain) => (domain === SHOP_ROW.shop_domain ? SHOP_ROW : null),
      listActiveShops: async () => [SHOP_ROW],
      listShopsWithOpenReserves: reserved,
    }),
    enqueue: async () => {},
    enqueueRefetch: async () => {},
    ...(createContext ? {createContext} : {}),
  });
  return {
    shopify,
    run: (batchId) => processor(fakeJob(batchId), 'job-token'),
    sweep: () => processor(fakeJob(0, {name: WRITE_JOB.SWEEP}), 'job-token'),
    // An operation's portions, until the queue is empty.
    async operations() {
      for (let turn = 0; turn < 5 && (await repo().operations.active()).length > 0; turn += 1) await processor(fakeJob(0), 'job-token');
    },
  };
}

// ─── Spends ───────────────────────────────────────────────────────────────────

// A confirmed draft into the queue, as the route does it: {batchId} or the
// refusal. `cost` - a product's price, the core's when not given.
async function confirmOperation(items, {actor = 'staff-ops', cost = undefined} = {}) {
  const r = repo();
  const draftId = await r.drafts.start({toolId: 'catalog.bulk.edit', actor, field: 'price', action: 'set', params: {amount: '1'}, selection: {kind: 'ids'}});
  await r.drafts.addItems(draftId, 0, items.map(([productId, variantId, oldValue, newValue]) => ({productId, variantId, outcome: 'change', oldValue, newValue})));
  const products = new Set(items.map(([productId]) => productId)).size;
  await r.drafts.finish(draftId, {products, productsChanging: products, items: items.length, change: items.length, same: 0, invalid: 0, reasons: {}});
  const queued = await r.operations.enqueue({draftId, actor, toolId: 'catalog.bulk.edit', ...(cost === undefined ? {} : {cost})});
  return {draftId, ...queued};
}

async function startOperation(items, options = {}) {
  const queued = await confirmOperation(items, options);
  assert.ok(queued.batchId, `queued: ${JSON.stringify(queued)}`);
  await dispatch({ctx: ctxFor(options.actor ?? 'staff-ops'), redis, config, log});
  return queued.batchId;
}

async function startRollback(operationId, {actor = 'staff-ops'} = {}) {
  const r = repo();
  const ctx = ctxFor(actor);
  const operation = await r.operations.byId(operationId);
  const field = loadCoreFields().find((candidate) => candidate.key === operation.description.field);
  const draftId = await r.drafts.start({
    toolId: 'catalog.bulk.rollback', actor, field: field.key, action: 'rollback',
    params: {operationId: String(operationId)}, selection: {kind: 'operation', operationId: String(operationId)},
  });
  let seq = 0;
  const {totals} = await computeRollbackPreview({ctx, operation, field, onItems: async (items) => {
    await r.drafts.addItems(draftId, seq, items);
    seq += items.length;
  }});
  await r.drafts.finish(draftId, totals);
  const queued = await r.operations.enqueue({draftId, actor, toolId: 'catalog.bulk.rollback', rollbackOf: operationId});
  assert.ok(queued.batchId, `queued: ${JSON.stringify(queued)}`);
  await dispatch({ctx, redis, config, log});
  return queued.batchId;
}

const priceEdit = (variantId, productId, newValue, {oldValue, userId = 'staff-a'} = {}) =>
  createInlineEdit(ctxFor(userId), {entity: 'variant', entityId: variantId, productId, field: 'price', oldValue, newValue});
const titleEdit = (productId, newValue) =>
  createInlineEdit(ctxFor(), {entity: 'product', entityId: productId, productId, field: 'title', oldValue: `Product ${productId}`, newValue});
const rowOf = async (batchId, variantId) => (await repo().changes.byBatch(batchId)).find((row) => row.entity_id === variantId);

// ─── The mirror ───────────────────────────────────────────────────────────────

function groupsFor(catalogue) {
  return catalogue.map(([id, title, variants]) => {
    const product = productRowFromNode(asLiveNode({
      id: gid('Product', id), title, handle: `product-${id}`, status: 'ACTIVE', vendor: 'Vendor', productType: 'Gear', tags: [],
      variantsCount: {count: variants.length}, featuredMedia: null, updatedAt: '2026-09-24T10:00:00Z',
    }, 'product'));
    const rows = variants.map(([variantId, price], index) => variantRowFromNode(asLiveNode({
      id: gid('ProductVariant', variantId), __parentId: gid('Product', id), title: `V${index + 1}`, sku: `SKU-${variantId}`, price,
      compareAtPrice: null, position: index + 1, selectedOptions: [{name: 'Title', value: `V${index + 1}`}],
      inventoryItem: {id: gid('InventoryItem', variantId)}, updatedAt: '2026-09-24T10:00:00Z',
    }, 'variant')));
    applyVariantAggregates(product, rows);
    return {product, variants: rows};
  });
}

test.before(async () => {
  try {
    await db().raw('SELECT 1');
    redis = await connectRedis(config);
    reachable = redis !== null;
  } catch {
    reachable = false;
  }
  if (!reachable) return;
  await db().raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`);
  await provisionShopDatabase(config, SHOP_ID, {log});
  await coreShop(config, SHOP_ROW);
  await coreShop(config, GONE_ROW);
});

test.beforeEach(async () => {
  if (!reachable) return;
  for (const id of [SHOP_ID, GONE_ID]) await clearShopPoints(config, id);
  await core('shops').where({id: SHOP_ID}).update({status: 'active', revived_count: 0});
  await core('shops').where({id: GONE_ID}).update({status: 'active', revived_count: 0});
  const r = repo();
  await r.changes.table().del();
  await r.batches.table().del();
  await r.raw('operation_draft_items').del();
  await r.raw('operation_drafts').del();
  await r.raw('discrepancies').del();
  await r.raw('events').del();
  await r.raw('points_ledger').del();
  await r.variants.table().del();
  await r.products.table().del();
  await r.mirror.writeProducts(groupsFor(CATALOGUE), {complete: true});
});

test.after(async () => {
  if (reachable) {
    await db().raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`).catch(() => {});
    await db().raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(buildTenantDbName(config, GONE_ID))}`).catch(() => {});
    await redis.del(keys.lockWrite(config, SHOP_ID)).catch(() => {});
    redis.disconnect();
  }
  await closeQueues();
  // The sweep's queue of writes rides the shared client.
  await closeRedis();
  await closePools();
});

// ─── A mass operation ─────────────────────────────────────────────────────────

test('an operation reserves its price with its batch and pays for the products it wrote: two products, three rows - 2 points; the history names the author, the tool, the batch (R-81)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const batchId = await startOperation([[101, 1001, '10.00', '11.00'], [102, 2001, '20.00', '22.00'], [102, 2002, '30.00', '33.00']]);
  assert.deepEqual(await figures(), {balance: 498, reserved: 2}, 'reserved with the batch');
  // Not over yet: a settlement leaves it alone.
  assert.equal(await settleOverReserves(ctxFor()), 0);
  assert.deepEqual(await figures(), {balance: 498, reserved: 2});
  await worker().operations();

  assert.equal((await repo().operations.byId(batchId)).status, 'done');
  assert.deepEqual(await figures(), {balance: 498, reserved: 0});
  const reserve = await reserveOf('operation', batchId);
  assert.deepEqual([reserve.points, reserve.spent, reserve.settled_at !== null], [2, 2, true]);
  assert.deepEqual((await ledger()).map((row) => [row.kind, row.balance_delta, row.reserved_delta, row.tool_id, row.batch_id, row.subject_kind, row.subject_id]), [
    ['accrual', 500, 0, null, null, 'system', null],
    ['reserve', -2, 2, 'catalog.bulk.edit', batchId, 'person', 'staff-ops'],
    ['spend', 0, -2, 'catalog.bulk.edit', batchId, 'person', 'staff-ops'],
  ]);
});

// R-245 (the Revizor's probe B1): an operation is paid by the products it
// wrote, not by its rows - a product of two variants written is one point.
// With a product found already in Shopify and one in conflict beside it the
// reserve's ceiling cannot hide a count of rows: 3 reserved, 1 spent, not 2.
test('a product of two variants written is one point, not two: the spend counts products, not rows (R-245)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  w.shopify.setPrice(1001, '11.00');
  w.shopify.setPrice(3001, '99.00');
  const batchId = await startOperation([[101, 1001, '10.00', '11.00'], [102, 2001, '20.00', '22.00'], [102, 2002, '30.00', '33.00'], [103, 3001, '40.00', '44.00']]);
  assert.deepEqual(await figures(), {balance: 497, reserved: 3});
  await w.operations();
  const rows = await repo().changes.byBatch(batchId);
  assert.deepEqual(rows.filter((row) => row.remote_applied_at !== null).map((row) => String(row.entity_id)).sort(), ['2001', '2002'], 'both variants of 102 written');
  assert.equal((await reserveOf('operation', batchId)).spent, 1, 'one product written - one point');
  assert.deepEqual(await figures(), {balance: 499, reserved: 0}, 'two of the three reserved come back');
});

test('a value already in Shopify costs nothing (I-106, R-77): a row that finds it there, a row in conflict - their products not paid, the rest back', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  w.shopify.setPrice(1001, '11.00');
  w.shopify.setPrice(3001, '99.00');
  const batchId = await startOperation([[101, 1001, '10.00', '11.00'], [102, 2001, '20.00', '22.00'], [103, 3001, '40.00', '44.00']]);
  assert.deepEqual(await figures(), {balance: 497, reserved: 3});
  await w.operations();

  const rows = await repo().changes.byBatch(batchId);
  assert.deepEqual(rows.map((row) => [row.entity_id, row.status, row.remote_applied_at !== null]), [[1001, 'applied', false], [2001, 'applied', true], [3001, 'conflict', false]]);
  assert.deepEqual(await figures(), {balance: 499, reserved: 0}, 'only product 102 was written');
  assert.equal((await reserveOf('operation', batchId)).spent, 1);
});

test('not enough points: no batch, no reserve, the draft not confirmed - nothing made (D-124 item 5)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await setFree(1);
  const refused = await confirmOperation([[101, 1001, '10.00', '11.00'], [102, 2001, '20.00', '22.00']]);
  assert.deepEqual([refused.refused, refused.needed, refused.available], ['not_enough_points', 2, 1]);
  assert.equal(await repo().batches.table().count({n: '*'}).first().then((row) => Number(row.n)), 0);
  assert.equal((await repo().drafts.byId(refused.draftId)).batch_id, null, 'the draft is not confirmed');
  assert.deepEqual(await figures(), {balance: 1, reserved: 0});
  assert.equal(await openReservesSum(config, SHOP_ID), 0);
});

// Stage 7, step 4a (R-88; the Revizor's answer 3, 17.10): the shop's figures
// are caught up with before the spend (ensure, a transaction of its own) - a
// refusal tells the new month's points, and the month stays turned though the
// spend's transaction went back.
test('a Free month turned since the last spend: "not enough" by the new month\'s points, and the month turned for good though nothing was made (R-88)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const installed = (await core('shops').where({id: SHOP_ID}).first('first_installed_at')).first_installed_at;
  const installedAgo = (interval) => core('shops').where({id: SHOP_ID}).update({first_installed_at: db().raw(`NOW(3) - INTERVAL ${interval}`)});
  try {
    await installedAgo('1 HOUR');
    await setFree(0);
    assert.equal((await readShopPoints(config, SHOP_ID)).free_cycle_index, 0);
    await installedAgo('1 MONTH - INTERVAL 1 HOUR');
    const refused = await confirmOperation([[101, 1001, '10.00', '11.00']], {cost: 600});
    assert.deepEqual([refused.refused, refused.needed, refused.available], ['not_enough_points', 600, 500], 'the new month\'s 500, not the old month\'s 0');
    const now = await readShopPoints(config, SHOP_ID);
    assert.deepEqual([now.free_cycle_index, now.cycle_key, now.balance, now.reserved], [1, 'free:1', 500, 0], 'the month turned, though the spend was refused');
    const queued = await confirmOperation([[101, 1001, '10.00', '11.00']]);
    assert.ok(queued.batchId);
    assert.deepEqual(await figures(), {balance: 499, reserved: 1}, 'and spent from it');
  } finally {
    await core('shops').where({id: SHOP_ID}).update({first_installed_at: installed});
  }
});

test('the price is the tool\'s, data not code (R-85): 2 a product - a reserve of 4, 2 a product written; 0 - a reserve of 0, and the worker writes (R-91)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  w.shopify.setPrice(1001, '11.00');
  const two = await startOperation([[101, 1001, '10.00', '11.00'], [102, 2001, '20.00', '22.00']], {cost: 2});
  assert.deepEqual(await figures(), {balance: 496, reserved: 4});
  await w.operations();
  assert.deepEqual(await figures(), {balance: 498, reserved: 0}, 'one product written, at 2');
  assert.equal((await reserveOf('operation', two)).spent, 2);

  const free = await startOperation([[103, 3001, '40.00', '44.00']], {cost: 0});
  assert.equal((await reserveOf('operation', free)).points, 0, 'a reserve of 0 - the worker\'s check is the same for every bulk_edit');
  await w.operations();
  const operation = await repo().operations.byId(free);
  assert.deepEqual([operation.status, operation.stop_reason ?? null], ['done', null]);
  assert.deepEqual(await figures(), {balance: 498, reserved: 0});
});

test('an operation without its reserve is a fault: stopped, no_reserve, nothing sent', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const batchId = await startOperation([[101, 1001, '10.00', '11.00']]);
  // As if its reserve were lost: let go, the figures kept whole.
  await core('point_reserves').where({shop_id: SHOP_ID, ref_kind: 'operation', ref_id: batchId}).del();
  await core('shop_points').where({shop_id: SHOP_ID}).update({balance: 500, reserved: 0});
  const w = worker();
  await w.operations();
  const operation = await repo().operations.byId(batchId);
  assert.deepEqual([operation.status, operation.stop_reason], ['cancelled', 'no_reserve']);
  assert.deepEqual(w.shopify.sent, []);
});

test('a confirmation and an edit, two edits of different products - spends the queue\'s lock does not order: on the last point exactly one passes (R-84)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await setFree(1);
  const pair = await Promise.allSettled([confirmOperation([[101, 1001, '10.00', '11.00']]), priceEdit(2001, 102, '21.00', {oldValue: '20.00'})]);
  const passed = [pair[0].status === 'fulfilled' && Boolean(pair[0].value.batchId), pair[1].status === 'fulfilled'];
  assert.equal(passed.filter(Boolean).length, 1, JSON.stringify(pair.map((one) => one.reason?.code ?? one.value?.refused ?? 'made')));
  assert.deepEqual(await figures(), {balance: 0, reserved: 1});

  await clearShopPoints(config, SHOP_ID);
  await setFree(1);
  const edits = await Promise.allSettled([priceEdit(1001, 101, '12.00', {oldValue: '10.00'}), titleEdit(103, 'New 103')]);
  assert.equal(edits.filter((one) => one.status === 'fulfilled').length, 1);
  const refused = edits.find((one) => one.status === 'rejected');
  assert.ok(refused.reason instanceof NotEnoughPointsError, String(refused.reason));
  assert.deepEqual(await figures(), {balance: 0, reserved: 1});
});

// ─── An edit of a cell ────────────────────────────────────────────────────────

test('an edit of a cell: 1 point when written; nothing when Shopify holds the value already, nothing on a conflict (R-77)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  const written = await priceEdit(1001, 101, '12.00', {oldValue: '10.00'});
  const already = await priceEdit(2001, 102, '25.00', {oldValue: '20.00'});
  const conflict = await priceEdit(2002, 102, '31.00', {oldValue: '30.00'});
  assert.deepEqual(await figures(), {balance: 497, reserved: 3});
  w.shopify.setPrice(2001, '25.00');
  w.shopify.setPrice(2002, '99.00');
  for (const edit of [written, already, conflict]) await w.run(Number(edit.batch.id));

  assert.deepEqual(await Promise.all([written, already, conflict].map(async (edit) => (await repo().changes.byId(edit.change.id)).status)), ['applied', 'applied', 'conflict']);
  assert.deepEqual(await figures(), {balance: 499, reserved: 0});
  assert.deepEqual(await Promise.all([written, already, conflict].map(async (edit) => (await reserveOf('edit', Number(edit.change.id))).spent)), [1, 0, 0]);
  const lines = (await ledger()).filter((row) => row.kind !== 'accrual');
  assert.ok(lines.every((row) => row.tool_id === 'catalog.edit.inline' && row.subject_id === 'staff-a' && row.change_id !== null), JSON.stringify(lines));
});

test('on the last point a second edit of the same cell replaces the first and passes: 1 point in all (R-79)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await setFree(1);
  const first = await priceEdit(1001, 101, '12.00', {oldValue: '10.00'});
  const second = await priceEdit(1001, 101, '13.00', {oldValue: '10.00'});
  assert.equal(Number(second.replaced), Number(first.change.id));
  assert.deepEqual(await figures(), {balance: 0, reserved: 1});
  assert.equal((await reserveOf('edit', Number(first.change.id))).spent, 0, 'the replaced one\'s back first');
  await worker().run(Number(second.batch.id));
  assert.deepEqual(await figures(), {balance: 0, reserved: 0});
  assert.equal((await reserveOf('edit', Number(second.change.id))).spent, 1);
});

test('a conflict whose reserve is still held - its settlement not come yet: the way out gives it back first, on the last point too (R-79; R-97 V3)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await setFree(1);
  const edit = await priceEdit(1001, 101, '12.00', {oldValue: '10.00'});
  // The worker marked the conflict; no settlement has run since.
  await repo().changes.markSending(edit.change.id);
  await repo().changes.markConflict(edit.change.id, '99.00');
  assert.deepEqual(await figures(), {balance: 0, reserved: 1});
  const conflict = await repo().changes.byId(edit.change.id);
  const use = await overwriteConflict(ctxFor(), conflict, '12.00');
  assert.ok(use.change.id, 'passes on the last point');
  assert.deepEqual(await figures(), {balance: 0, reserved: 1});
  assert.equal((await reserveOf('edit', Number(edit.change.id))).spent, 0, 'the conflict\'s back first');
  assert.equal((await reserveOf('edit', Number(use.change.id))).points, 1);
});

test('the release of a replaced edit is its own author\'s line; the new reserve its author\'s (§3.5, R-81; R-97 V21)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const first = await priceEdit(1001, 101, '12.00', {oldValue: '10.00', userId: 'staff-a'});
  const second = await priceEdit(1001, 101, '13.00', {oldValue: '10.00', userId: 'staff-b'});
  const lines = (await ledger()).filter((row) => row.kind !== 'accrual')
    .map((row) => [row.kind, row.change_id, row.subject_id]);
  assert.deepEqual(lines, [
    ['reserve', Number(first.change.id), 'staff-a'],
    ['release', Number(first.change.id), 'staff-a'],
    ['reserve', Number(second.change.id), 'staff-b'],
  ]);
});

test('the price of a tool is its tools.json: at 2 a product an operation reserves 2 a product and an edit 2, charged by what was written (R-85; R-97 V22)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const dir = mkdtempSync(path.join(tmpdir(), 'sbe-tools-'));
  try {
    const tools = JSON.parse(readFileSync(CORE_TOOLS_FILE, 'utf8'));
    for (const tool of tools.tools) if (['catalog.bulk.edit', 'catalog.edit.inline'].includes(tool.id)) tool.cost.points = 2;
    const file = path.join(dir, 'tools.json');
    writeFileSync(file, JSON.stringify(tools));
    resetCoreToolsCache(file);
    const w = worker();
    w.shopify.setPrice(2001, '22.00');
    // No price given: the repository asks the registry's.
    const operation = await startOperation([[101, 1001, '10.00', '11.00'], [102, 2001, '20.00', '22.00']]);
    const edit = await priceEdit(3001, 103, '41.00', {oldValue: '40.00'});
    assert.deepEqual(await figures(), {balance: 494, reserved: 6});
    await w.operations();
    await w.run(Number(edit.batch.id));
    assert.equal((await reserveOf('operation', operation)).spent, 2, 'one product written, at 2');
    assert.equal((await reserveOf('edit', Number(edit.change.id))).spent, 2);
    assert.deepEqual(await figures(), {balance: 496, reserved: 0});
  } finally {
    resetCoreToolsCache();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('an edit of a cell a row of an operation replaced: its reserve back after the portion (R-79; R-97 V23)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const edit = await priceEdit(1001, 101, '12.00', {oldValue: '10.00'});
  const operation = await startOperation([[101, 1001, '10.00', '11.00'], [102, 2001, '20.00', '22.00']]);
  const replaced = await repo().changes.byId(edit.change.id);
  assert.equal(replaced.status, 'discarded', 'the portion\'s row took its place');
  assert.deepEqual(await figures(), {balance: 497, reserved: 3});
  await worker().operations();
  assert.equal((await reserveOf('edit', Number(edit.change.id))).spent, 0);
  assert.equal((await reserveOf('operation', operation)).spent, 2);
  assert.deepEqual(await figures(), {balance: 498, reserved: 0});
});

test('an edit over a row of an operation not sent yet (R-79, R-89): free 1 - it passes and the operation does not pay for that row; free 0 - refused, nothing made', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await setFree(3);
  const operation = await startOperation([[101, 1001, '10.00', '11.00'], [102, 2001, '20.00', '22.00']]);
  assert.deepEqual(await figures(), {balance: 1, reserved: 2});
  // The row of 1001 waits: the edit replaces it, not a reserve of its own.
  const over = await priceEdit(1001, 101, '15.00', {oldValue: '10.00'});
  assert.equal(Number(over.replaced), Number((await rowOf(operation, 1001)).id));
  assert.deepEqual(await figures(), {balance: 0, reserved: 3});
  const batches = await repo().batches.table().count({n: '*'}).first().then((row) => Number(row.n));
  const refused = await caughtAsync(() => titleEdit(103, 'New 103'));
  assert.ok(refused instanceof NotEnoughPointsError);
  assert.deepEqual([refused.needed, refused.available], [1, 0]);
  assert.equal(await repo().batches.table().count({n: '*'}).first().then((row) => Number(row.n)), batches, 'nothing made');

  const w = worker();
  await w.operations();
  await w.run(Number(over.batch.id));
  // The operation wrote product 102 only: 1 of its 2; the edit, 1.
  assert.equal((await reserveOf('operation', operation)).spent, 1);
  assert.equal((await reserveOf('edit', Number(over.change.id))).spent, 1);
  assert.deepEqual(await figures(), {balance: 1, reserved: 0});
});

test('a product of two variants: the operation wrote one, a "Use" on the other\'s conflict is an edit of its own - 2 points for the product (R-89)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  w.shopify.setPrice(2002, '99.00');
  const operation = await startOperation([[102, 2001, '20.00', '22.00'], [102, 2002, '30.00', '33.00']]);
  await w.operations();
  assert.equal((await reserveOf('operation', operation)).spent, 1, 'product 102 written once');
  const conflict = await repo().changes.byId((await rowOf(operation, 2002)).id);
  assert.equal(conflict.status, 'conflict');
  const use = await overwriteConflict(ctxFor('staff-ops'), conflict, '33.00');
  await w.run(Number(use.batch.id));
  assert.equal((await reserveOf('edit', Number(use.change.id))).spent, 1);
  assert.deepEqual(await figures(), {balance: 498, reserved: 0});
});

test('the way out of an operation\'s conflict is an edit of a cell: a point, refused at zero (R-89)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  w.shopify.setPrice(1001, '99.00');
  const conflicted = await startOperation([[101, 1001, '10.00', '11.00']]);
  await w.operations();
  await setFree(0);
  const operationConflict = await repo().changes.byId((await rowOf(conflicted, 1001)).id);
  assert.equal(operationConflict.status, 'conflict');
  const refused = await caughtAsync(() => overwriteConflict(ctxFor('staff-ops'), operationConflict, '11.00'));
  assert.ok(refused instanceof NotEnoughPointsError, String(refused));
  assert.equal((await repo().changes.byId(operationConflict.id)).status, 'conflict', 'nothing made');
});

test('a paid edit of a cell in conflict: its way out is a paid edit too - refused at zero (R-89)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  const edit = await priceEdit(1001, 101, '12.00', {oldValue: '10.00'});
  w.shopify.setPrice(1001, '99.00');
  await w.run(Number(edit.batch.id));
  const conflict = await repo().changes.byId(edit.change.id);
  assert.equal(conflict.status, 'conflict');
  await setFree(0);
  const refused = await caughtAsync(() => overwriteConflict(ctxFor(), conflict, '12.00'));
  assert.ok(refused instanceof NotEnoughPointsError, String(refused));
});

// D-127: a rollback's row has no conflict any more - it writes over whatever
// Shopify holds - so its way out is the one from a failure: Retry.
test('the way out of a rollback row\'s failure is free, at zero too - and so is the way out of that one\'s own conflict (R-80, R-89)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  const done = await startOperation([[102, 2001, '20.00', '22.00']]);
  await w.operations();
  assert.equal((await repo().operations.byId(done)).status, 'done');
  // Shopify refuses the rollback's write.
  w.shopify.before((label) => (label === 'productVariantsBulkUpdateLight'
    ? {productVariantsBulkUpdate: {product: null, productVariants: [], userErrors: [{field: ['variants', '0', 'price'], message: 'Price is not allowed', code: 'INVALID'}]}}
    : undefined));
  const rollback = await startRollback(done);
  await w.operations();
  w.shopify.before(() => undefined);
  await setFree(0);

  const failed = await repo().changes.byId((await rowOf(rollback, 2001)).id);
  assert.equal(failed.status, 'failed');
  const retry = await retryFailed(ctxFor('staff-ops'), failed, {oldValue: failed.old_value, newValue: failed.new_value});
  assert.equal(await reserveOf('edit', Number(retry.change.id)), undefined, 'no reserve: free');
  assert.deepEqual(await figures(), {balance: 0, reserved: 0});

  // That free edit meets a conflict of its own: its way out is free as well.
  w.shopify.setPrice(2001, '60.00');
  await w.run(Number(retry.batch.id));
  const again = await repo().changes.byId(retry.change.id);
  assert.equal(again.status, 'conflict');
  const useAgain = await overwriteConflict(ctxFor('staff-ops'), again, again.new_value);
  await w.run(Number(useAgain.batch.id));
  assert.equal((await repo().changes.byId(useAgain.change.id)).status, 'applied');
  assert.deepEqual(await figures(), {balance: 0, reserved: 0});
});

// ─── The settlement when something broke ──────────────────────────────────────

test('a settlement a failure cut off is the sweep\'s: settled once, by the shops the sweep is given (R-78, R-82 a)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const failing = worker({createContext: (cfg, shop, options) => {
    const ctx = createTenantContext(cfg, shop, options);
    return {...ctx, points: {...ctx.points, settle: async () => {
      throw new Error('sbe_core down');
    }}};
  }});
  const batchId = await startOperation([[101, 1001, '10.00', '11.00']]);
  await failing.operations();
  assert.equal((await repo().operations.byId(batchId)).status, 'done');
  assert.deepEqual(await figures(), {balance: 499, reserved: 1}, 'written, not settled');

  // A sweep given no shops - another file's in the shared copy are not its own
  // (R-82 a) - settles none.
  assert.equal((await worker().sweep()).pointsSettled, 0);
  assert.deepEqual(await figures(), {balance: 499, reserved: 1});
  const whole = await core('shops').where({id: SHOP_ID}).first();
  const sweeper = worker({reserved: async () => [whole]});
  assert.equal((await sweeper.sweep()).pointsSettled, 1);
  assert.deepEqual(await figures(), {balance: 499, reserved: 0});
  assert.equal((await sweeper.sweep()).pointsSettled, 0, 'once');
});

test('the shops with a reserve open are the sweep\'s, whole rows; a shop with none is not (R-78)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await startOperation([[101, 1001, '10.00', '11.00']]);
  // The second shop has figures and holds nothing (made by hand: its database
  // is not there for the history).
  await core('shop_points').insert({
    shop_id: GONE_ID, balance: 500, reserved: 0, overdraft_allowed: 0, cycle_kind: 'free', cycle_key: 'free:0', cycle_handle: null,
    cycle_allotted: 500, spent_in_cycle: 0, free_cycle_index: 0, free_cycle_started_at: GONE_ROW.first_installed_at, free_cycle_spent: 0,
  });
  const ours = (await shopsWithOpenReserves(config)).filter((row) => [SHOP_ID, GONE_ID].includes(Number(row.id)));
  assert.deepEqual(ours.map((row) => [Number(row.id), row.status, row.revived_count, row.db_name]), [[SHOP_ID, 'active', 0, DB]]);
});

test('Stop of an operation still in the queue gives its reserve back at once', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const queued = await confirmOperation([[101, 1001, '10.00', '11.00'], [102, 2001, '20.00', '22.00']]);
  assert.equal((await repo().operations.byId(queued.batchId)).status, 'queued');
  assert.deepEqual(await figures(), {balance: 498, reserved: 2});
  const stopped = await stopOperation({ctx: ctxFor('staff-ops'), redis, config, log, batchId: queued.batchId, actor: 'staff-ops'});
  assert.equal(stopped.stopped, 'queued');
  assert.deepEqual(await figures(), {balance: 500, reserved: 0});
  assert.equal((await reserveOf('operation', queued.batchId)).spent, 0);
});

test('a reserve of a database redact erased - an older generation - is let go by the sweep; one of the current is not', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const old = await startOperation([[101, 1001, '10.00', '11.00']]);
  // The shop came back after a redact: its generation moved on, and the new
  // database holds a running spend of its own under the same batch id.
  await core('shops').where({id: SHOP_ID}).update({revived_count: 1});
  await core('point_reserves').insert({shop_id: SHOP_ID, db_generation: 1, ref_kind: 'operation', ref_id: old, points: 3, cycle_key: 'free:0', free_cycle_index: 0, created_at: db().raw('NOW(3)')});
  await core('shop_points').where({shop_id: SHOP_ID}).update({balance: 496, reserved: 4});
  const whole = await core('shops').where({id: SHOP_ID}).first();
  const swept = await worker({reserved: async () => [whole]}).sweep();
  assert.equal(swept.pointsReleased, 1);
  assert.deepEqual(await figures(), {balance: 497, reserved: 3});
  assert.equal((await core('point_reserves').where({shop_id: SHOP_ID, db_generation: 0}).first()).spent, 0);
  assert.equal((await core('point_reserves').where({shop_id: SHOP_ID, db_generation: 1}).first()).settled_at, null, 'the current one is not let go');
});

test('shop/redact: an operation the uninstall left running pays for what it wrote, the rest back; a redelivery after the database is gone only lets go (R-78)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const batchId = await startOperation([[101, 1001, '10.00', '11.00'], [102, 2001, '20.00', '22.00'], [103, 3001, '40.00', '44.00']]);
  // Two of its three products written, then the uninstall: it runs no more.
  for (const variantId of [1001, 2001]) {
    const row = await rowOf(batchId, variantId);
    await repo().changes.markSending(row.id);
    await repo().changes.markApplied(row.id, '2026-09-24 17:00:00.000');
  }
  await core('shops').where({id: SHOP_ID}).update({status: 'uninstalled'});
  const uninstalled = await core('shops').where({id: SHOP_ID}).first();
  await settlePointsOfRedacted(config, uninstalled, {log});
  assert.equal((await repo().operations.byId(batchId)).status, 'running', 'its rows untouched');
  assert.equal((await reserveOf('operation', batchId)).spent, 2);
  assert.deepEqual(await figures(), {balance: 498, reserved: 0});

  // A shop whose database is gone already - a redelivery after the drop: its
  // figures and an open reserve of batch 1, made by hand (the history would go
  // to a database that is not there), are let go.
  await core('shop_points').insert({
    shop_id: GONE_ID, balance: 495, reserved: 5, overdraft_allowed: 0, cycle_kind: 'free', cycle_key: 'free:0', cycle_handle: null,
    cycle_allotted: 500, spent_in_cycle: 0, free_cycle_index: 0, free_cycle_started_at: GONE_ROW.first_installed_at, free_cycle_spent: 0,
  });
  await core('point_reserves').insert({shop_id: GONE_ID, db_generation: 0, ref_kind: 'operation', ref_id: 1, points: 5, cycle_key: 'free:0', free_cycle_index: 0, created_at: db().raw('NOW(3)')});
  await core('shops').where({id: GONE_ID}).update({status: 'uninstalled'});
  await settlePointsOfRedacted(config, await core('shops').where({id: GONE_ID}).first(), {log});
  assert.deepEqual(await readShopPoints(config, GONE_ID).then((row) => [row.balance, row.reserved]), [500, 0]);

  // Back after the redact: a new database, a new generation, batch 1 again -
  // reserved, never met as the old generation's key.
  await provisionShopDatabase(config, GONE_ID, {log});
  await core('shops').where({id: GONE_ID}).update({status: 'active', revived_count: 1});
  const revived = await core('shops').where({id: GONE_ID}).first();
  const held = await reservePoints(config, revived, {ref: {kind: 'operation', id: 1}, points: 5, subject: {kind: 'person', id: 'x'}});
  assert.equal(held.reserved, true);
  assert.deepEqual(await readShopPoints(config, GONE_ID).then((row) => [row.balance, row.reserved]), [495, 5]);
});

// ─── The figures ──────────────────────────────────────────────────────────────

// The handler as the worker builds it - createWebhookProcessor({config, log,
// hooks}) in src/worker.js: its own settlement of the points, not a test's
// (R-102). The erasure itself and sbe_core's bookkeeping are faked; the points
// are real.
test('shop/redact through the job as the worker wires it: the points settled by what was written before the drop (R-78; R-102)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const batchId = await startOperation([[101, 1001, '10.00', '11.00'], [102, 2001, '20.00', '22.00'], [103, 3001, '40.00', '44.00']]);
  const row = await rowOf(batchId, 1001);
  await repo().changes.markSending(row.id);
  await repo().changes.markApplied(row.id, '2026-09-24 17:00:00.000');
  await core('shops').where({id: SHOP_ID}).update({status: 'uninstalled'});
  const uninstalled = await core('shops').where({id: SHOP_ID}).first();
  const order = [];
  const processor = createWebhookProcessor({
    config, log, hooks: new Hooks({log}),
    repo: asCoreRepo({
      findShopByDomain: async () => uninstalled,
      deleteShopToken: async () => {},
      markShopRedacted: async () => {},
      deleteWebhookLogForShop: async () => 0,
      markComplianceRecord: async () => 1,
      finishWebhook: async () => 1,
    }),
    dropDatabase: async () => {
      order.push(`drop: reserve ${(await reserveOf('operation', batchId)).settled_at === null ? 'open' : 'settled'}`);
    },
  });
  const outcome = await processor({
    name: 'shop/redact', data: {topic: 'shop/redact', shopDomain: SHOP_ROW.shop_domain, webhookId: 'wh-points', eventId: 'ev-points', body: '{}'},
    moveToDelayed: async () => {},
  }, 'tok');
  assert.equal(outcome, 'done');
  assert.deepEqual(order, ['drop: reserve settled'], 'settled before the drop');
  assert.equal((await reserveOf('operation', batchId)).spent, 1, 'one product written of three');
  assert.deepEqual(await figures(), {balance: 499, reserved: 0});
});

test('shop/redact: a settlement that fails for any other reason fails the job, the reserves held - never let go for free (R-78; R-97 V8)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const batchId = await startOperation([[101, 1001, '10.00', '11.00']]);
  await core('shops').where({id: SHOP_ID}).update({status: 'uninstalled'});
  const uninstalled = await core('shops').where({id: SHOP_ID}).first();
  // The row moved on meanwhile: the settlement refuses it (shop_mismatch) -
  // a failure, not a database gone.
  await core('shops').where({id: SHOP_ID}).update({status: 'redacted'});
  const failed = await caughtAsync(() => settlePointsOfRedacted(config, uninstalled, {log}));
  assert.equal(failed?.code, 'shop_mismatch', String(failed));
  assert.equal((await reserveOf('operation', batchId)).settled_at, null, 'held');
  assert.deepEqual(await figures(), {balance: 499, reserved: 1});
});

test('shop/redact: an error of the shop\'s database other than its absence (1054 here) fails it too, the reserves held (R-101 a)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const batchId = await startOperation([[101, 1001, '10.00', '11.00']]);
  await core('shops').where({id: SHOP_ID}).update({status: 'uninstalled'});
  const uninstalled = await core('shops').where({id: SHOP_ID}).first();
  await db().raw('ALTER TABLE ??.`changes` RENAME COLUMN `remote_applied_at` TO `remote_applied_at_off`', [DB]);
  try {
    const failed = await caughtAsync(() => settlePointsOfRedacted(config, uninstalled, {log}));
    assert.equal(failed?.errno, 1054, String(failed));
    assert.equal((await reserveOf('operation', batchId)).settled_at, null, 'held');
    assert.deepEqual(await figures(), {balance: 499, reserved: 1});
  } finally {
    await db().raw('ALTER TABLE ??.`changes` RENAME COLUMN `remote_applied_at_off` TO `remote_applied_at`', [DB]);
  }
});

test('the Free months count from the first installation, not the latest (D-090 item 6, I-141; R-97 V9)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const shops = core('shops').where({id: SHOP_ID});
  const was = await shops.clone().first('first_installed_at', 'installed_at');
  try {
    // Installed 40 days ago, installed again 5 days ago.
    await shops.clone().update({first_installed_at: db().raw('NOW(3) - INTERVAL 40 DAY'), installed_at: db().raw('NOW(3) - INTERVAL 5 DAY')});
    await priceEdit(1001, 101, '12.00', {oldValue: '10.00'});
    const row = await readShopPoints(config, SHOP_ID);
    const [[month]] = await db().raw('SELECT `first_installed_at` + INTERVAL 1 MONTH AS `started` FROM ??.`shops` WHERE `id` = ?', [config.db.coreName, SHOP_ID]);
    assert.deepEqual([row.free_cycle_index, row.cycle_key, row.free_cycle_started_at.toISOString()], [1, 'free:1', month.started.toISOString()]);
  } finally {
    await shops.clone().update(was);
  }
});

test('the Free month from the first installation, counted from the anchor: 31.01 - 28.02 - 31.03 (I-141, R-83)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const anchor = new Date('2027-01-31T10:00:00.000Z');
  const at = async (now) => {
    const month = await freeMonthAt(db(), anchor, {now: new Date(now)});
    return [month.index, month.startedAt.toISOString()];
  };
  assert.deepEqual(await at('2027-01-31T10:00:00.000Z'), [0, '2027-01-31T10:00:00.000Z']);
  assert.deepEqual(await at('2027-02-28T09:59:59.999Z'), [0, '2027-01-31T10:00:00.000Z']);
  assert.deepEqual(await at('2027-02-28T10:00:00.000Z'), [1, '2027-02-28T10:00:00.000Z']);
  assert.deepEqual(await at('2027-03-30T12:00:00.000Z'), [1, '2027-02-28T10:00:00.000Z'], 'not chained from the 28th');
  assert.deepEqual(await at('2027-03-31T10:00:00.000Z'), [2, '2027-03-31T10:00:00.000Z']);
});

test('a shop without figures gets them on its first spend - its Free month and Free\'s points; with figures, kept', async (t) => {
  if (!reachable) return t.skip(SKIP);
  assert.equal(await readShopPoints(config, SHOP_ID), null);
  await priceEdit(1001, 101, '12.00', {oldValue: '10.00'});
  const row = await readShopPoints(config, SHOP_ID);
  assert.deepEqual([row.cycle_kind, row.cycle_allotted, row.balance, row.reserved], ['free', 500, 499, 1]);
  assert.equal(row.cycle_key, `free:${row.free_cycle_index}`);
  assert.deepEqual((await ensurePoints(config, SHOP_ROW)).opened, false);
});

test('what is left of a reserve of a cycle that ended lapses as the system\'s line; its release stays its author\'s (R-90)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  const edit = await priceEdit(1001, 101, '12.00', {oldValue: '10.00'});
  // A paid cycle begins while the edit waits: the reserve is of Free's month.
  await accrueCycle(config, SHOP_ROW, {cycleKey: 'paid:2026-10-17T00:00:00Z:m0', cycleKind: 'paid', handle: 'paid', allotted: 5000, mode: 'reset'});
  await settleOverReserves(ctxFor());
  assert.equal((await reserveOf('edit', Number(edit.change.id))).settled_at, null, 'not over yet');
  // A conflict: nothing written, nothing to give back to a cycle that ended.
  w.shopify.setPrice(1001, '99.00');
  await w.run(Number(edit.batch.id));
  const lines = (await ledger()).filter((row) => row.change_id === Number(edit.change.id));
  assert.deepEqual(lines.map((row) => [row.kind, row.subject_kind, row.subject_id]), [
    ['reserve', 'person', 'staff-a'],
    ['release', 'person', 'staff-a'],
    ['lapse', 'system', null],
  ]);
  assert.deepEqual(await figures(), {balance: 5000, reserved: 0});
});

// ─── The journal's cleanup ────────────────────────────────────────────────────

test('the cleanup of the journal takes the reserves of the edits it lets go - not of one in conflict it keeps (R-96)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  const gone = await priceEdit(1001, 101, '12.00', {oldValue: '10.00'});
  const kept = await priceEdit(2001, 102, '25.00', {oldValue: '20.00'});
  w.shopify.setPrice(2001, '99.00');
  await w.run(Number(gone.batch.id));
  await w.run(Number(kept.batch.id));
  await repo().batches.table().update({created_at: db().raw('NOW(3) - INTERVAL 100 DAY'), finished_at: db().raw('NOW(3) - INTERVAL 100 DAY')});

  const tally = await cleanJournal({ctx: ctxFor(), keptDays: 90, pauseMs: 0});
  assert.equal(tally.reserves, 1);
  assert.equal(await reserveOf('edit', Number(gone.change.id)), undefined);
  assert.ok(await reserveOf('edit', Number(kept.change.id)), 'its conflict can still be resolved: whether that is free asks of its reserve');
});
