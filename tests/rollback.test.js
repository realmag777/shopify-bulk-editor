// The rollback of a mass operation (stage 5, step 6; D-101 item 5, D-102; D-127)
// through /api/operations against the real MariaDB: the preview goes through
// what the operation wrote itself and says what returns - whatever was changed
// since, in Mintwort or by another program (D-127) - what is already as it was,
// and what is gone; the confirmation by the number of products that return
// puts it in the same queue, with the same rule of overlap; its rows are made
// at its start for every value the operation wrote, by the rule of the
// journal (D-064); confirming it releases the queue the operation held, and
// says who and why; a rollback is not rolled back in turn.
// The write itself is the write worker's (write-worker.test.js), so nothing
// here reaches Shopify.
//
// Shop id 977, database sbe_t_977, dropped afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import express from 'express';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createTenantContext, OPERATION_KIND, ROLLBACK_KIND, STOPPED} from '../src/core/db/tenant.js';
import {writeJson} from '../src/core/db/json.js';
import {createInlineEdit} from '../src/core/changes/journal.js';
import {Hooks} from '../src/core/hooks.js';
import {closeRedis} from '../src/core/redis.js';
import {CORE_TOOLS} from '../src/core/tools/registry.js';
import {productRowFromNode, variantRowFromNode, applyVariantAggregates} from '../src/connectors/shopify/mapper.js';
import {apiOperationsRouter} from '../src/http/routes/api-operations.js';
import {apiChangesRouter} from '../src/http/routes/api-changes.js';
import {validateFieldValue} from '../src/core/fields/validate.js';
import {loadCoreFields} from '../src/core/fields/registry.js';
import {testConfig, silentLog} from './helpers/env.js';
import {shopRow} from './helpers/shop.js';
import {coreShop, clearShopPoints} from './helpers/core.js';
import {asLiveNode} from './helpers/fakes.js';

const config = testConfig();
const log = silentLog();
const SHOP_ID = 977;
const DB = buildTenantDbName(config, SHOP_ID);
const SHOP_ROW = shopRow({id: SHOP_ID, shop_domain: 'rollback-test.myshopify.com', currency: 'USD'});
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

// [product id, title, [[variant id, price]]] - the prices before the operation.
const CATALOGUE = [
  [501, 'Blue Cap', [[5011, '10.00']]],
  [502, 'Red Cap', [[5021, '20.00'], [5022, '30.00']]],
  [503, 'Green Cap', [[5031, '40.00']]],
  [504, 'Grey Cap', [[5041, '50.00']]],
  [505, 'Black Cap', [[5051, '60.00']]],
  [506, 'White Cap', [[5061, '70.00']]],
  [507, 'Pink Cap', [[5071, '80.00']]],
];

let reachable = false;
const ctxFor = (userId = 'staff-a') => createTenantContext(config, SHOP_ROW, {userId, log});
const repo = () => ctxFor().repo;
const gid = (type, id) => `gid://shopify/${type}/${id}`;
const db = () => getPool(config, 'default');

function groupsFor(catalogue) {
  return catalogue.map(([id, title, variants]) => {
    const product = productRowFromNode(asLiveNode({
      id: gid('Product', id), title, handle: `product-${id}`, status: 'ACTIVE', vendor: 'Vendor', productType: 'Gear',
      tags: [], variantsCount: {count: variants.length}, featuredMedia: null, updatedAt: '2026-09-30T08:00:00Z',
    }, 'product'));
    const rows = variants.map(([variantId, price], index) => variantRowFromNode(asLiveNode({
      id: gid('ProductVariant', variantId), __parentId: gid('Product', id), title: `V${index + 1}`, sku: `SKU-${variantId}`,
      price, compareAtPrice: null, position: index + 1, selectedOptions: [{name: 'Title', value: `V${index + 1}`}],
      inventoryItem: {id: gid('InventoryItem', variantId)}, updatedAt: '2026-09-30T08:00:00Z',
    }, 'variant')));
    applyVariantAggregates(product, rows);
    return {product, variants: rows};
  });
}

const productOf = (variantId) => Math.floor(variantId / 10);
const setMirrorPrice = (variantId, price) => repo().raw('variants').where({id: variantId}).update({price});

// A price operation that ran as the write worker leaves one (write-worker.test.js
// runs the real one): the batch over, and a row a variant - [variant, was,
// became, how]. "Was" in the mirror's text, as a real operation's preview took
// it ("10.0000"); "became" with the currency's digits, as its arithmetic gave. `how`: 'written' - applied, stamped with Shopify's moment of
// our write, the mirror holding the new price; 'already' - applied with
// nothing sent (I-106); 'stopped' - discarded by the stop. Its id.
async function ranOperation(rows, {status = 'done', actor = 'staff-a'} = {}) {
  const written = new Set(rows.filter(([, , , how = 'written']) => how === 'written').map(([variantId]) => productOf(variantId)));
  const [batchId] = await repo().raw('batches').insert({
    kind: OPERATION_KIND,
    tool_id: CORE_TOOLS.BULK_EDIT,
    source: 'ui',
    actor,
    description: writeJson({field: 'price', action: 'increase_percent', params: {percent: '10'}}),
    status,
    total: rows.length,
    products_total: new Set(rows.map(([variantId]) => productOf(variantId))).size,
    products_applied: written.size,
    started_at: db().raw('NOW(3) - INTERVAL 10 MINUTE'),
    finished_at: ['done', 'done_with_errors', 'cancelled'].includes(status) ? db().raw('NOW(3) - INTERVAL 5 MINUTE') : null,
  });
  for (const [variantId, was, became, how = 'written'] of rows) {
    await repo().raw('changes').insert({
      batch_id: batchId,
      entity: 'variant',
      entity_id: variantId,
      product_id: productOf(variantId),
      field: 'price',
      old_value: writeJson(Number(was).toFixed(4)),
      new_value: writeJson(became),
      status: how === 'stopped' ? 'discarded' : 'applied',
      error: how === 'stopped' ? STOPPED : null,
      applied_at: how === 'stopped' ? null : db().raw('NOW(3) - INTERVAL 6 MINUTE'),
      remote_applied_at: how === 'written' ? '2026-09-30 09:00:00.000' : null,
    });
    if (how !== 'stopped') await setMirrorPrice(variantId, became);
  }
  return Number(batchId);
}

async function serve({userId = 'staff-a', planCheck = null} = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.ctx = ctxFor(userId);
    next();
  });
  app.use('/api/operations', apiOperationsRouter({config, hooks: new Hooks({log}), log, redis: {get: async () => null}, enqueue: async () => {}, planCheck}));
  app.use('/api/changes', apiChangesRouter({config, hooks: new Hooks({log}), log, enqueue: async () => {}}));
  app.use((error, req, res, _next) => res.status(500).json({error: 'internal_error', message: error.message}));
  const server = app.listen(0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/operations`;
  const answer = async (response) => ({status: response.status, body: await response.json()});
  return {
    server,
    post: async (path, body = {}) => answer(await fetch(`${base}${path}`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})),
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

const rowsOf = async (batchId) => (await repo().changes.byBatch(batchId))
  .map((row) => [row.entity_id, row.status, row.old_value, row.new_value, row.error]);

test.before(async () => {
  try {
    await db().raw('SELECT 1');
    reachable = true;
  } catch {
    reachable = false;
  }
  if (!reachable) return;
  await db().raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`);
  await provisionShopDatabase(config, SHOP_ID, {log});
  // Its row in the tests' sbe_core: operations and edits reserve points (stage 7, step 3).
  await coreShop(config, SHOP_ROW);
});

test.beforeEach(async () => {
  if (!reachable) return;
  await clearShopPoints(config, SHOP_ID);
  const r = repo();
  for (const table of ['operation_draft_items', 'operation_drafts', 'discrepancies', 'events', 'changes', 'batches', 'variants', 'products']) {
    await r.raw(table).del();
  }
  await r.mirror.writeProducts(groupsFor(CATALOGUE), {complete: true});
});

test.after(async () => {
  if (reachable) await db().raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`).catch(() => {});
  await closePools();
  await closeRedis();
});

// ─── The preview ──────────────────────────────────────────────────────────────

test('the preview of a rollback goes through what the operation wrote itself: what returns - changed after it in Mintwort or by another program too (D-127) - what is already as it was, and what is gone', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const operationId = await ranOperation([
    [5011, '10.00', '11.00'],
    [5021, '20.00', '22.00'],
    [5022, '30.00', '33.00'],
    [5031, '40.00', '44.00'],
    [5041, '50.00', '55.00'],
    [5051, '60.00', '66.00', 'already'],
    [5061, '70.00', '77.00', 'stopped'],
    [5071, '80.00', '88.00'],
  ]);
  await setMirrorPrice(5022, '30.00');
  await setMirrorPrice(5031, '45.00');
  // A staff member's edit of the price after the operation, through Mintwort.
  const edit = await createInlineEdit(ctxFor('staff-b'), {entity: 'variant', entityId: 5041, productId: 504, field: 'price', oldValue: '55.00', newValue: '56.00'});
  await repo().raw('changes').where({id: edit.change.id}).update({status: 'applied', applied_at: db().raw('NOW(3)')});
  await setMirrorPrice(5041, '56.00');
  await repo().raw('variants').where({id: 5071}).del();

  await withServer({}, async ({post, get}) => {
    const {status, body} = await post(`/${operationId}/rollback`);
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.draft.tool, CORE_TOOLS.BULK_ROLLBACK);
    assert.deepEqual([body.draft.field, body.draft.action, body.draft.params], ['price', 'rollback', {operationId: String(operationId)}]);
    // 5011 and 5021 return; 5031 too, over another program's 45.00, and 5041,
    // over a later edit's 56.00 (D-127): products 501-504. 5022 holds 30.00
    // already; 5071 is gone. 5051 was not written by us, 5061 never written:
    // not items at all. 5071 is gone and its product 507 is still in the
    // mirror: a value gone, no product gone from the shop (D-114).
    assert.deepEqual(body.draft.totals, {
      products: 5, productsChanging: 4, productsUnchanged: 1, productsGone: 0, items: 6,
      change: 4, same: 1, invalid: 1, reasons: {gone: 1}, notes: {},
    });
    assert.equal(body.operation.id, String(operationId));
    assert.ok(body.estimate.minutes >= 1);
    assert.ok(body.warning);

    // Now and before the operation, as the journal keeps a price: the
    // currency's digits, not the mirror's "10.0000" (30.09, the live check).
    const items = await get(`/rollback/drafts/${body.draft.id}/items`);
    assert.equal(items.status, 200);
    assert.deepEqual(items.body.rows.map((r) => [r.variantId, r.oldValue, r.newValue, r.outcome, r.reason]), [
      ['5011', '11.00', '10.00', 'change', null],
      ['5021', '22.00', '20.00', 'change', null],
      ['5022', '30.00', '30.00', 'same', null],
      ['5031', '45.00', '40.00', 'change', null],
      ['5041', '56.00', '50.00', 'change', null],
      ['5071', null, '80.00', 'invalid', 'gone'],
    ]);
    const same = await get(`/rollback/drafts/${body.draft.id}/items?outcome=same`);
    assert.deepEqual(same.body.rows.map((r) => r.variantId), ['5022']);
    assert.equal((await get(`/rollback/drafts/${body.draft.id}/items?outcome=later`)).status, 400, 'no such outcome any more');
    const heading = await get(`/rollback/drafts/${body.draft.id}`);
    assert.deepEqual([heading.status, heading.body.draft.totals.change, heading.body.operation.id], [200, 4, String(operationId)]);
    // A rollback costs nothing (§3.3; stage 7, step 3): its price is the
    // rollback tool's, 0, whatever it changes.
    assert.equal(body.points.needed, 0);
    assert.equal(heading.body.points.needed, 0);
    assert.equal(heading.body.points.enough, true);

    // The draft is the rollback tool's: the bulk edit's routes do not know it.
    assert.equal((await get(`/drafts/${body.draft.id}`)).status, 404);
  });
});

// "Gone from the shop: 10,000 products (24,831 values)" (D-114): a product is
// gone when the mirror holds nothing of it. A deleted variant takes its value
// away and leaves its product counted as there.
test('a product is gone from the shop only when the mirror holds nothing of it; a deleted variant leaves it there', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const operationId = await ranOperation([
    [5011, '10.00', '11.00'],
    [5021, '20.00', '22.00'],
    [5022, '30.00', '33.00'],
  ]);
  await repo().raw('variants').where({id: 5022}).del();
  await repo().raw('variants').where({id: 5011}).del();
  await repo().raw('products').where({id: 501}).del();

  await withServer({}, async ({post}) => {
    const {status, body} = await post(`/${operationId}/rollback`);
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.draft.totals.invalid, 2, 'two values gone: 5011 with its product, 5022 alone');
    assert.equal(body.draft.totals.productsGone, 1, '501 is gone; 502 still has 5021');
    assert.equal(body.draft.totals.productsChanging, 1);
  });
});

test('a stopped operation is rolled back by the rows it wrote before the stop, nothing else', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const operationId = await ranOperation([
    [5011, '10.00', '11.00'],
    [5021, '20.00', '22.00', 'stopped'],
    [5022, '30.00', '33.00', 'stopped'],
    [5031, '40.00', '44.00'],
  ], {status: 'cancelled'});
  await withServer({}, async ({post}) => {
    const {status, body} = await post(`/${operationId}/rollback`);
    assert.equal(status, 200);
    assert.deepEqual([body.draft.totals.items, body.draft.totals.change, body.draft.totals.productsChanging], [2, 2, 2]);
  });
});

// ─── The confirmation and the start ──────────────────────────────────────────

test('confirmed by the number of products that return, the rollback joins the queue and starts: a row for every value the operation wrote - "same" too - on the value the preview showed, none closed, no conflict, no discrepancy (D-127)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const operationId = await ranOperation([
    [5011, '10.00', '11.00'],
    [5021, '20.00', '22.00'],
    [5022, '30.00', '33.00'],
    [5031, '40.00', '44.00'],
    [5041, '50.00', '55.00'],
  ]);
  await setMirrorPrice(5022, '30.00');
  await setMirrorPrice(5031, '45.00');
  const edit = await createInlineEdit(ctxFor('staff-b'), {entity: 'variant', entityId: 5041, productId: 504, field: 'price', oldValue: '55.00', newValue: '56.00'});
  await repo().raw('changes').where({batch_id: edit.change.batch_id}).update({status: 'applied', applied_at: db().raw('NOW(3)')});

  // A rollback is never asked about of Shopify (stage 7, step 4b; R-110): it
  // costs nothing and a plan never refuses it (I-154).
  const asked = [];
  const planCheck = {configured: true, check: async (ctx, options) => { asked.push(options); return {checked: true}; }};
  await withServer({planCheck}, async ({post, get}) => {
    const preview = await post(`/${operationId}/rollback`);
    const draftId = preview.body.draft.id;
    const wrong = await post(`/rollback/drafts/${draftId}/confirm`, {count: 5});
    assert.deepEqual([wrong.status, wrong.body.error, wrong.body.products], [422, 'count_mismatch', 4]);

    const {status, body} = await post(`/rollback/drafts/${draftId}/confirm`, {count: 4});
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(asked, [], 'the plan not asked for a rollback');
    const rollback = body.operation;
    assert.deepEqual([rollback.kind, rollback.toolId, rollback.rollbackOf, rollback.status], [ROLLBACK_KIND, CORE_TOOLS.BULK_ROLLBACK, String(operationId), 'running']);
    assert.deepEqual(rollback.description, {field: 'price', action: 'rollback', params: {operationId: String(operationId)}});
    assert.deepEqual([rollback.products.total, rollback.reversible], [4, false], 'the products confirmed (R-178 a)');
    assert.equal(body.released, false, 'the operation held nothing');

    // Each row writes the value before the operation over what the preview
    // showed - another program's 45.00, the later edit's mirror value too.
    const rollbackId = Number(rollback.id);
    assert.deepEqual(await rowsOf(rollbackId), [
      [5011, 'pending', '11.00', '10.00', null],
      [5021, 'pending', '22.00', '20.00', null],
      [5022, 'pending', '30.00', '30.00', null],
      [5031, 'pending', '45.00', '40.00', null],
      [5041, 'pending', '55.00', '50.00', null],
    ]);
    // Every value a rollback writes is one the edit API takes as typed.
    const price = loadCoreFields().find((field) => field.key === 'price');
    for (const row of await repo().changes.byBatch(rollbackId)) assert.ok(validateFieldValue(price, row.new_value, {currency: 'USD'}).ok, row.new_value);
    assert.deepEqual((await repo().discrepancies.ofOperation(rollbackId)).rows, [], 'no discrepancy of its own');
    assert.equal(await repo().events.byKey(`operation:${rollbackId}:discrepancies`), null);

    const details = await get(`/${rollbackId}`);
    assert.deepEqual(details.body.operation.values, {total: 5, waiting: 5, applied: 0, conflict: 0, failed: 0, cancelled: 0, replaced: 0});
    assert.equal((await get(`/${rollbackId}/items?status=later`)).status, 400, 'no such status any more');

    // The history: the operation says it was rolled back; the rollback is not rolled back in turn.
    const history = await get('/');
    const [newest, older] = history.body.rows;
    assert.deepEqual([newest.id, newest.reversible, newest.rollbackOf], [String(rollbackId), false, String(operationId)]);
    assert.deepEqual([older.id, older.reversible, older.rolledBack], [String(operationId), true, {id: String(rollbackId), status: 'running'}]);
  });
});

// R-187: the rollback tool's description - what GET /api/tools hands out and
// an agent reads - says D-127, not the old rule.
test('the rollback tool\'s description says it writes over what changed since, and nothing is left alone', () => {
  const tools = JSON.parse(readFileSync(new URL('../src/core/tools/tools.json', import.meta.url), 'utf8'));
  const list = Array.isArray(tools) ? tools : tools.tools;
  const {description} = list.find((tool) => tool.id === CORE_TOOLS.BULK_ROLLBACK);
  assert.match(description, /whatever was changed since/);
  assert.match(description, /written over whatever Shopify holds/);
  for (const old of [/left alone/, /not overwritten/, /a discrepancy, not/]) assert.doesNotMatch(description, old);
});

// R-178 c: a rollback made before D-127 left rows alone, discarded with the
// reason 'later' - an edit through Mintwort came after the row. The details
// show them as replaced by a later edit, which they were - not as cancelled by
// a stop, which they were not.
test('a rollback\'s row left alone before D-127 (error "later") is shown as replaced by a later edit', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const operationId = await ranOperation([[5011, '10.00', '11.00'], [5021, '20.00', '22.00']]);
  const [rollbackId] = await repo().raw('batches').insert({
    kind: ROLLBACK_KIND, tool_id: CORE_TOOLS.BULK_ROLLBACK, rollback_of: operationId, source: 'ui', actor: 'staff-a',
    description: writeJson({field: 'price', action: 'rollback', params: {operationId: String(operationId)}}),
    status: 'done', total: 2, products_total: 1, started_at: db().raw('NOW(3)'), finished_at: db().raw('NOW(3)'),
  });
  await repo().raw('changes').insert([
    {batch_id: rollbackId, entity: 'variant', entity_id: 5011, product_id: 501, field: 'price', old_value: writeJson('11.00'), new_value: writeJson('10.00'), status: 'applied'},
    {batch_id: rollbackId, entity: 'variant', entity_id: 5021, product_id: 502, field: 'price', old_value: writeJson('22.00'), new_value: writeJson('20.00'), status: 'discarded', error: 'later'},
  ]);
  await withServer({}, async ({get}) => {
    const details = await get(`/${rollbackId}`);
    assert.deepEqual(details.body.operation.values, {total: 2, waiting: 0, applied: 1, conflict: 0, failed: 0, cancelled: 0, replaced: 1});
    const replaced = await get(`/${rollbackId}/items?status=replaced`);
    assert.deepEqual(replaced.body.rows.map((r) => [r.variantId, r.status]), [['5021', 'replaced']]);
    assert.equal((await get(`/${rollbackId}/items?status=cancelled`)).body.total, 0);
    assert.equal((await get(`/${rollbackId}/items?status=failed`)).body.total, 0, 'nor a failure (R-186 b)');
  });
});

// D-127, R-164: the rollback's rows go by the rule of the journal. An edit of
// a cell waiting at its start is replaced by the rollback's row, as a newer
// edit would replace it (D-064): the rollback puts back the value before.
test('an edit of a cell waiting when the rollback starts is replaced by its row (D-064, D-127): its batch settled, the row on its base', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const operationId = await ranOperation([[5011, '10.00', '11.00'], [5021, '20.00', '22.00']]);
  await withServer({}, async ({post}) => {
    const preview = await post(`/${operationId}/rollback`);
    assert.equal(preview.body.draft.totals.change, 2);
    const edit = await createInlineEdit(ctxFor('staff-b'), {entity: 'variant', entityId: 5011, productId: 501, field: 'price', oldValue: '11.00', newValue: '12.00'});

    const {status, body} = await post(`/rollback/drafts/${preview.body.draft.id}/confirm`, {count: 2});
    assert.equal(status, 200);
    const rows = await repo().changes.byBatch(Number(body.operation.id));
    assert.deepEqual(rows.map((row) => [row.entity_id, row.status, row.old_value, row.new_value]), [
      [5011, 'pending', '11.00', '10.00'],
      [5021, 'pending', '22.00', '20.00'],
    ]);
    const [replaced] = await repo().changes.byBatch(edit.change.batch_id);
    assert.deepEqual([replaced.status, replaced.replaced_by], ['discarded', rows[0].id]);
    assert.equal((await repo().batches.byId(edit.change.batch_id)).status, 'cancelled', 'its batch settled');
  });
});

test('the rollback of an operation that holds the queue releases it: who, and for which rollback; "Continue the queue" leaves the reason empty', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const operationId = await ranOperation([[5011, '10.00', '11.00']]);
  const otherId = await ranOperation([[5031, '40.00', '44.00']], {actor: 'staff-c'});
  await repo().raw('batches').whereIn('id', [operationId, otherId]).update({queue_held_at: db().raw('NOW(3)')});

  await withServer({}, async ({post, get}) => {
    const preview = await post(`/${operationId}/rollback`);
    const {status, body} = await post(`/rollback/drafts/${preview.body.draft.id}/confirm`, {count: 1});
    assert.equal(status, 200);
    assert.equal(body.released, true);
    const held = await repo().operations.byId(operationId);
    assert.ok(held.queue_released_at);
    assert.deepEqual([held.queue_released_by, held.queue_released_for], ['staff-a', Number(body.operation.id)]);
    // The other operation still holds the queue: the rollback waits for it.
    assert.equal(body.operation.status, 'queued');
    assert.deepEqual((await get('/active')).body.held.map((operation) => operation.id), [String(otherId)]);

    const continued = await post('/queue/continue', {operationId: String(otherId)});
    assert.equal(continued.status, 200);
    const other = await repo().operations.byId(otherId);
    assert.deepEqual([other.queue_released_by, other.queue_released_for], ['staff-a', null]);
    assert.equal((await repo().operations.byId(Number(body.operation.id))).status, 'running', 'the queue moved on to the rollback');
  });
});

// ─── Refused ─────────────────────────────────────────────────────────────────

// D-107: an operation older than the journal's term, its rows gone, is
// refused in the preview and in a confirmation of a preview made before; the
// history and its details go on showing it, with when.
test('refused: an operation the cleanup of the journal purged - the term in the answer; the history and the details still show it', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const operationId = await ranOperation([[5041, '10.00', '11.00']]);
  const other = await ranOperation([[5051, '20.00', '21.00']]);
  const purge = async (id) => {
    await repo().raw('batches').where({id}).update({purged_at: db().raw('NOW(3)')});
    await repo().raw('changes').where({batch_id: id}).del();
  };

  await withServer({}, async ({post, get}) => {
    // A preview made before the cleanup reached it, confirmed after.
    const preview = await post(`/${other}/rollback`);
    assert.equal(preview.status, 200);
    await purge(operationId);
    await purge(other);

    assert.deepEqual(await post(`/${operationId}/rollback`), {status: 409, body: {error: 'purged', keptDays: 90}});
    const confirmed = await post(`/rollback/drafts/${preview.body.draft.id}/confirm`, {count: 1});
    assert.deepEqual([confirmed.status, confirmed.body.error], [409, 'purged']);

    const history = (await get('/?page=1')).body;
    assert.equal(history.keptDays, 90);
    const shown = history.rows.find((row) => row.id === String(operationId));
    assert.ok(shown, 'still in the history');
    assert.deepEqual([typeof shown.purgedAt, shown.reversible], ['string', false]);
    const details = (await get(`/${operationId}`)).body;
    assert.deepEqual([details.keptDays, typeof details.operation.purgedAt], [90, 'string']);
  });
});

test('refused: a rollback of a rollback, an operation not over, one that wrote nothing - in the preview and in the confirmation', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const operationId = await ranOperation([[5011, '10.00', '11.00']]);
  const runningId = await ranOperation([[5021, '20.00', '22.00']], {status: 'running'});
  const nothingId = await ranOperation([[5031, '40.00', '44.00', 'already']]);

  await withServer({}, async ({post}) => {
    assert.deepEqual([(await post(`/${runningId}/rollback`)).body.error], ['not_over']);
    assert.deepEqual([(await post(`/${nothingId}/rollback`)).body.error], ['nothing_written']);
    assert.equal((await post('/999999/rollback')).status, 404);

    const preview = await post(`/${operationId}/rollback`);
    const confirmed = await post(`/rollback/drafts/${preview.body.draft.id}/confirm`, {count: 1});
    const rollbackId = confirmed.body.operation.id;
    // The acceptance of stage 5, item 12: the rollback's batch names its tool.
    assert.equal((await repo().operations.byId(Number(rollbackId))).tool_id, 'catalog.bulk.rollback');
    const again = await post(`/${rollbackId}/rollback`);
    assert.deepEqual([again.status, again.body.error], [409, 'not_reversible']);
  });

  // The database refuses it too, whatever calls it.
  const [draftId] = await repo().raw('operation_drafts').insert({
    tool_id: CORE_TOOLS.BULK_ROLLBACK, actor: 'staff-a', field: 'price', action: 'rollback', params: writeJson({operationId: String(runningId)}),
    selection: writeJson({kind: 'operation'}), status: 'ready', products: 1, products_changing: 1, items: 1, items_change: 1, expires_at: db().raw('NOW(3) + INTERVAL 1 HOUR'),
  });
  assert.deepEqual(await repo().operations.enqueue({draftId: Number(draftId), actor: 'staff-a', toolId: CORE_TOOLS.BULK_ROLLBACK, rollbackOf: runningId}), {refused: 'not_over'});
});

test('the rule of overlap holds for a rollback: its products meet an operation queued or running on the same field - refused', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const operationId = await ranOperation([[5011, '10.00', '11.00'], [5021, '20.00', '22.00']]);
  await withServer({}, async ({post}) => {
    const preview = await post(`/${operationId}/rollback`);
    // Another operation on the prices of 501 is running meanwhile.
    const runningId = await ranOperation([[5011, '11.00', '12.00']], {status: 'running'});
    const {status, body} = await post(`/rollback/drafts/${preview.body.draft.id}/confirm`, {count: 2});
    assert.deepEqual([status, body.error, body.products, body.position], [409, 'overlap', 1, 1]);
    assert.equal((await repo().operations.byId(runningId)).status, 'running');
  });
});

// D-127: a rollback writes its "same" values too - so they meet another
// operation's products as its "change" ones do.
test('the rule of overlap counts a rollback\'s "same" values: a product already as before still meets a running operation', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const operationId = await ranOperation([[5011, '10.00', '11.00'], [5021, '20.00', '22.00']]);
  await setMirrorPrice(5021, '20.00');
  await withServer({}, async ({post}) => {
    const preview = await post(`/${operationId}/rollback`);
    assert.deepEqual([preview.body.draft.totals.change, preview.body.draft.totals.same], [1, 1]);
    const runningId = await ranOperation([[5021, '20.00', '21.00']], {status: 'running'});
    const {status, body} = await post(`/rollback/drafts/${preview.body.draft.id}/confirm`, {count: 1});
    assert.deepEqual([status, body.error, body.products], [409, 'overlap', 1]);
    assert.equal((await repo().operations.byId(runningId)).status, 'running');
  });
});

// R-186 a: the other side - a rollback waiting in the queue, a product of its
// selection "same"; a new operation on that product meets it.
test('a new operation meets a queued rollback on its "same" products too', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const operationId = await ranOperation([[5011, '10.00', '11.00'], [5021, '20.00', '22.00']]);
  await setMirrorPrice(5021, '20.00');
  // Another operation runs on 503: the rollback waits behind it, its rows not made yet.
  const runningId = await ranOperation([[5031, '40.00', '41.00']], {status: 'running'});
  await withServer({}, async ({post}) => {
    const preview = await post(`/${operationId}/rollback`);
    const queued = await post(`/rollback/drafts/${preview.body.draft.id}/confirm`, {count: 1});
    assert.equal(queued.status, 200, JSON.stringify(queued.body));
    assert.equal(queued.body.operation.status, 'queued');
    assert.equal((await repo().changes.byBatch(Number(queued.body.operation.id))).length, 0, 'no rows yet: its draft holds the selection');

    const edit = await post('/preview', {field: 'price', action: 'increase_fixed', params: {amount: '1.00'}, selection: {kind: 'ids', ids: ['502']}});
    assert.equal(edit.status, 200, JSON.stringify(edit.body));
    const confirmed = await post(`/drafts/${edit.body.draft.id}/confirm`, {count: 1});
    assert.deepEqual([confirmed.status, confirmed.body.error, confirmed.body.products], [409, 'overlap', 1]);
  });
  assert.equal((await repo().operations.byId(runningId)).status, 'running');
});

// ─── A rollback is an operation ──────────────────────────────────────────────

test('a rollback is an operation to the queue, the window of discrepancies and the stop; the path of cell edits leaves it alone', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const operationId = await ranOperation([[5011, '10.00', '11.00']]);
  await withServer({}, async ({post, get}) => {
    const preview = await post(`/${operationId}/rollback`);
    const confirmed = await post(`/rollback/drafts/${preview.body.draft.id}/confirm`, {count: 1});
    const rollbackId = Number(confirmed.body.operation.id);
    const r = repo();
    assert.equal((await r.operations.running())?.id, rollbackId);
    assert.equal(await r.operations.runningWithRows(), rollbackId);
    assert.ok((await r.discrepancies.watched()).some((watched) => watched.id === rollbackId && watched.running));
    assert.deepEqual(await r.batches.open({limit: 10}), [], 'not a batch of cell edits');
    assert.deepEqual((await get('/active')).body.operations.map((operation) => operation.id), [String(rollbackId)]);

    const stopped = await post(`/${rollbackId}/stop`);
    assert.equal(stopped.status, 200);
    assert.deepEqual((await rowsOf(rollbackId)).map(([, rowStatus, , , error]) => [rowStatus, error]), [['discarded', STOPPED]]);
    assert.equal((await r.operations.byId(rollbackId)).status, 'cancelled');
  });
});
