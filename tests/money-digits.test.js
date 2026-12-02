// Money in the digits of the currency (D-109, I-121) against the real MariaDB
// and Redis: every path on which a value from the database goes into an edit.
//
// The mirror keeps a price as DECIMAL(18,4) - "499.3600" - and journal rows
// written before D-109 keep an operation's "was" the same way. A value in that
// form broke an edit twice: "Use" on a rollback's conflict (S-75) and a price
// put back through the edit API (01.10). Now the database layer hands every
// value out in the currency's digits (tenant.js, `out`) and the edit API takes
// zeros past them (validate.js). One test a path:
// 1. the table's value back into a cell edit - and the mirror's form typed;
// 2. "Use" on a conflict the journal kept in the mirror's form;
// 3. "Retry" of a failure kept in it, expecting what the mirror holds;
// 4. an operation: its preview reads the mirror, its rows keep the "was", the
//    writer sends the "became" and expects the "was";
// 5. the rollback of an operation kept in the mirror's form: its preview and
//    its write - over another program's value too (D-127);
// 6. the writer: an edit kept in the mirror's form reaches Shopify in the
//    currency's digits;
// 7. the report: an operation's rows and its discrepancies;
// 8. a shop in yen: no digits after the point;
// and the guard: every reader of the repositories that hands a value out, on a
// shop whose mirror and journal hold money in the mirror's form.
//
// Shops 973 (USD) and 972 (JPY), databases sbe_t_973 and sbe_t_972, dropped
// afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import express from 'express';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createTenantContext, OPERATION_KIND} from '../src/core/db/tenant.js';
import {writeJson} from '../src/core/db/json.js';
import {createInlineEdit} from '../src/core/changes/journal.js';
import {loadCoreFields} from '../src/core/fields/registry.js';
import {Hooks} from '../src/core/hooks.js';
import {closeRedis, keys} from '../src/core/redis.js';
import {closeQueues} from '../src/core/queue.js';
import {dispatch} from '../src/core/operations/queue.js';
import {CORE_TOOLS} from '../src/core/tools/registry.js';
import {productRowFromNode, variantRowFromNode, applyVariantAggregates} from '../src/connectors/shopify/mapper.js';
import {apiProductsRouter} from '../src/http/routes/api-products.js';
import {apiChangesRouter} from '../src/http/routes/api-changes.js';
import {apiOperationsRouter} from '../src/http/routes/api-operations.js';
import {createWriteProcessor, WRITE_JOB} from '../src/workers/write.js';
import {testConfig, silentLog} from './helpers/env.js';
import {shopRow} from './helpers/shop.js';
import {coreShop, clearShopPoints} from './helpers/core.js';
import {asCoreRepo, asLiveNode} from './helpers/fakes.js';
import {fakeShopifyWrites} from './helpers/fake-shopify-writes.js';
import {connectRedis} from './helpers/redis.js';

const config = testConfig();
const log = silentLog();
const SKIP = 'MariaDB or Redis is not reachable - start them with "docker compose up -d"';

const SHOP_ROW = shopRow({id: 973, shop_domain: 'money-digits-test.myshopify.com', currency: 'USD'});
const YEN_ROW = shopRow({id: 972, shop_domain: 'money-yen-test.myshopify.com', currency: 'JPY'});

// [product id, title, [[variant id, price]]] - Shopify's prices; the mirror
// keeps them as DECIMAL(18,4). Product 704 has two variants; 7011 has a
// compare-at price.
const CATALOGUE = [
  [701, 'Classic Wax', [[7011, '499.36']]],
  [702, 'Coastal Boots', [[7021, '77.54']]],
  [703, 'Glacier Beanie', [[7031, '20.00']]],
  [704, 'Trail Backpack', [[7041, '10.50'], [7042, '12.00']]],
];
const COMPARE_AT = {7011: '549.00'};
const YEN_CATALOGUE = [[801, 'Matcha Set', [[8011, '1200']]]];

let reachable = false;
let redis = null;

const ctxFor = (row = SHOP_ROW, userId = 'staff-a') => createTenantContext(config, row, {userId, log});
const repo = (row = SHOP_ROW) => ctxFor(row).repo;
const gid = (type, id) => `gid://shopify/${type}/${id}`;
const db = () => getPool(config, 'default');
const productOf = (variantId) => Math.floor(variantId / 10);
const priceField = loadCoreFields().find((field) => field.key === 'price');

function groupsFor(catalogue) {
  return catalogue.map(([id, title, variants]) => {
    const product = productRowFromNode(asLiveNode({
      id: gid('Product', id), title, handle: `product-${id}`, status: 'ACTIVE', vendor: 'Vendor', productType: 'Gear',
      tags: [], variantsCount: {count: variants.length}, featuredMedia: null, updatedAt: '2026-10-01T08:00:00Z',
    }, 'product'));
    const rows = variants.map(([variantId, price], index) => variantRowFromNode(asLiveNode({
      id: gid('ProductVariant', variantId), __parentId: gid('Product', id), title: `V${index + 1}`, sku: `SKU-${variantId}`,
      price, compareAtPrice: COMPARE_AT[variantId] ?? null, position: index + 1,
      selectedOptions: [{name: 'Title', value: `V${index + 1}`}],
      inventoryItem: {id: gid('InventoryItem', variantId)}, updatedAt: '2026-10-01T08:00:00Z',
    }, 'variant')));
    applyVariantAggregates(product, rows);
    return {product, variants: rows};
  });
}

// The value a column holds, as the database gives it.
const stored = async (table, id, column) => (await repo().raw(table).where({id}).first(column))[column];
const kept = async (changeId) => {
  const row = await repo().raw('changes').where({id: changeId}).first('old_value', 'new_value', 'remote_value_at_conflict');
  return [JSON.parse(row.old_value), JSON.parse(row.new_value), JSON.parse(row.remote_value_at_conflict ?? 'null')];
};

// An edit whose values the journal kept in the mirror's form, as rows written
// before D-109 keep them: made through the journal, then set to `values`.
async function keptInMirrorForm(variantId, {status, oldValue, newValue, remoteValue = null, error = null}) {
  const made = await createInlineEdit(ctxFor(), {
    entity: 'variant', entityId: variantId, productId: productOf(variantId), field: 'price', oldValue: '1.00', newValue: '2.00',
  });
  await repo().raw('changes').where({id: made.change.id}).update({
    status, error, old_value: writeJson(oldValue), new_value: writeJson(newValue),
    remote_value_at_conflict: remoteValue === null ? null : writeJson(remoteValue),
  });
  return made;
}

// An operation over prices that ran before D-109: over, its rows - [variant,
// was, became, how] - written by us and stamped, "was" in the mirror's form as
// its preview took it. `how`: 'written', or 'conflict' with another program's
// value. The mirror holds what Shopify holds after it. Its id.
async function ranOperation(rows) {
  const [batchId] = await repo().raw('batches').insert({
    kind: OPERATION_KIND,
    tool_id: CORE_TOOLS.BULK_EDIT,
    source: 'ui',
    actor: 'staff-a',
    description: writeJson({field: 'price', action: 'increase_fixed', params: {amount: '1.00'}}),
    status: 'done',
    total: rows.length,
    products_total: rows.length,
    products_applied: rows.filter(([, , , how = 'written']) => how === 'written').length,
    started_at: db().raw('NOW(3) - INTERVAL 10 MINUTE'),
    finished_at: db().raw('NOW(3) - INTERVAL 5 MINUTE'),
  });
  for (const [variantId, was, became, how = 'written', theirs = null] of rows) {
    await repo().raw('changes').insert({
      batch_id: batchId,
      entity: 'variant',
      entity_id: variantId,
      product_id: productOf(variantId),
      field: 'price',
      old_value: writeJson(was),
      new_value: writeJson(became),
      status: how === 'written' ? 'applied' : 'conflict',
      remote_value_at_conflict: theirs === null ? null : writeJson(theirs),
      applied_at: how === 'written' ? db().raw('NOW(3) - INTERVAL 6 MINUTE') : null,
      remote_applied_at: how === 'written' ? '2026-10-01 09:00:00.000' : null,
    });
    await repo().raw('variants').where({id: variantId}).update({price: theirs ?? became});
  }
  return Number(batchId);
}

async function serve(row) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.ctx = ctxFor(row);
    next();
  });
  const hooks = new Hooks({log});
  app.use('/api/products', apiProductsRouter({config, hooks, log}));
  app.use('/api/changes', apiChangesRouter({config, hooks, log, enqueue: async () => {}}));
  app.use('/api/operations', apiOperationsRouter({config, hooks, log, redis: {get: async () => null}, locks: redis, enqueue: async () => {}}));
  app.use((error, req, res, _next) => res.status(500).json({error: 'internal_error', message: error.message}));
  const server = app.listen(0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const answer = async (response) => ({status: response.status, body: await response.json()});
  return {
    server,
    get: async (path) => answer(await fetch(`${base}${path}`)),
    post: async (path, body = {}) => answer(await fetch(`${base}${path}`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})),
  };
}

async function withServer(row, fn) {
  const served = await serve(row);
  try {
    return await fn(served);
  } finally {
    await new Promise((resolve) => served.server.close(resolve));
  }
}

// The write worker over the fake Shopify of tests/helpers/fake-shopify-writes.js:
// `run(batchId)` - an edit's batch; `run()` - the shop's job of an operation.
function worker(shopify) {
  const processor = createWriteProcessor({
    config,
    log,
    hooks: null,
    client: shopify.api,
    redis,
    repo: asCoreRepo({
      findShopByDomain: async (_config, domain) => (domain === SHOP_ROW.shop_domain ? SHOP_ROW : null),
      listActiveShops: async () => [SHOP_ROW],
    }),
    queue: null,
    enqueueRefetch: async () => {},
    enqueue: async () => {},
  });
  const job = (batchId) => ({
    id: `job-${batchId}`,
    name: WRITE_JOB.BATCH,
    data: {shopId: SHOP_ROW.id, shopDomain: SHOP_ROW.shop_domain, batchId},
    delays: [],
    async moveToDelayed(at, token) {
      this.delays.push({at, token});
    },
  });
  return {run: (batchId = 0) => processor(job(batchId), 'job-token')};
}

const sentPrices = (shopify) => shopify.sent.map((sent) => [sent.variantId, sent.price]);

test.before(async () => {
  try {
    await db().raw('SELECT 1');
    redis = await connectRedis(config);
    reachable = redis !== null;
  } catch {
    reachable = false;
  }
  if (!reachable) return;
  for (const row of [SHOP_ROW, YEN_ROW]) {
    await db().raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(buildTenantDbName(config, row.id))}`);
    await provisionShopDatabase(config, row.id, {log});
    // Its row in the tests' sbe_core: edits and operations reserve points (stage 7, step 3).
    await coreShop(config, row);
  }
});

test.beforeEach(async () => {
  if (!reachable) return;
  for (const [row, catalogue] of [[SHOP_ROW, CATALOGUE], [YEN_ROW, YEN_CATALOGUE]]) {
    await clearShopPoints(config, row.id);
    const r = repo(row);
    for (const table of ['operation_draft_items', 'operation_drafts', 'discrepancies', 'events', 'changes', 'batches', 'variants', 'products']) {
      await r.raw(table).del();
    }
    await r.mirror.writeProducts(groupsFor(catalogue), {complete: true});
  }
});

test.after(async () => {
  if (reachable) {
    for (const row of [SHOP_ROW, YEN_ROW]) {
      await db().raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(buildTenantDbName(config, row.id))}`).catch(() => {});
    }
    await redis.del(keys.lockWrite(config, SHOP_ROW.id)).catch(() => {});
    redis.disconnect();
  }
  await closeQueues();
  await closeRedis();
  await closePools();
});

// ─── 1. The table ─────────────────────────────────────────────────────────────

test('1. the table hands a price out in the digits of the currency, and a cell edit takes it back - in that form or in the mirror\'s', async (t) => {
  if (!reachable) return t.skip(SKIP);
  assert.equal(await stored('variants', 7011, 'price'), '499.3600', 'the mirror keeps DECIMAL(18,4)');

  await withServer(SHOP_ROW, async ({get, post}) => {
    const [wax] = (await get('/products?search=Classic')).body.rows;
    assert.deepEqual([wax.price, wax.price_min, wax.price_max], ['499.36', '499.36', '499.36']);
    const [pack] = (await get('/products?search=Trail')).body.rows;
    assert.deepEqual([pack.price, pack.price_min, pack.price_max], [null, '10.50', '12.00'], 'a range');
    const sidebar = (await get('/products/701/variants')).body.variants;
    assert.deepEqual(sidebar.map((variant) => [variant.price, variant.compare_at_price]), [['499.36', '549.00']]);

    // The value the table gave, as the one seen; the new one in the mirror's
    // form, as a script or a page put a price back on 01.10.
    const edit = await post('/changes', {entity: 'variant', entityId: '7011', field: 'price', oldValue: wax.price, newValue: '507.1300'});
    assert.equal(edit.status, 201, JSON.stringify(edit.body));
    assert.deepEqual([edit.body.change.oldValue, edit.body.change.newValue], ['499.36', '507.13']);
    assert.deepEqual(await kept(edit.body.change.id), ['499.36', '507.13', null], 'kept as handed out');

    // Over the mirror and in the poll, as the table draws it.
    const [drawn] = (await get('/products?search=Classic')).body.rows;
    assert.deepEqual([drawn.price, drawn.edits.price.oldValue, drawn.edits.price.newValue], ['499.36', '499.36', '507.13']);
    const [polled] = (await get(`/changes/status?ids=${edit.body.change.id}`)).body.changes;
    assert.deepEqual([polled.oldValue, polled.newValue], ['499.36', '507.13']);

    // Digits past the currency's that are not zeros: no price of this shop.
    assert.deepEqual(
      await post('/changes', {entity: 'variant', entityId: '7021', field: 'price', oldValue: '77.54', newValue: '77.5412'}),
      {status: 400, body: {error: 'invalid_value', reason: 'decimals'}}
    );
  });
});

// ─── 2, 3. The ways out of a conflict and a failure ──────────────────────────

test('2. "Use" on a conflict the journal kept in the mirror\'s form: shown and taken back in the digits of the currency (S-75)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // As a rollback before D-109 kept an operation's "was": "77.5400".
  const {change} = await keptInMirrorForm(7021, {status: 'conflict', oldValue: '78.5400', newValue: '77.5400', remoteValue: '79.5500'});

  await withServer(SHOP_ROW, async ({get, post}) => {
    const [shown] = (await get(`/changes/status?ids=${change.id}`)).body.changes;
    assert.deepEqual([shown.newValue, shown.remoteValue], ['77.54', '79.55'], '"Use $77.54", "Keep $79.55"');

    const used = await post(`/changes/${change.id}/resolve`, {action: 'overwrite'});
    assert.equal(used.status, 201, JSON.stringify(used.body));
    assert.deepEqual([used.body.change.oldValue, used.body.change.newValue], ['79.55', '77.54']);
    assert.deepEqual(await kept(used.body.change.id), ['79.55', '77.54', null]);
  });
});

test('3. "Retry" of a failure kept in the mirror\'s form expects what the mirror holds, both in the digits of the currency', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const {change} = await keptInMirrorForm(7031, {status: 'failed', error: 'network', oldValue: '20.0000', newValue: '25.5000'});

  await withServer(SHOP_ROW, async ({post}) => {
    const retried = await post(`/changes/${change.id}/resolve`, {action: 'retry'});
    assert.equal(retried.status, 201, JSON.stringify(retried.body));
    assert.deepEqual([retried.body.change.oldValue, retried.body.change.newValue], ['20.00', '25.50']);
    assert.deepEqual(await kept(retried.body.change.id), ['20.00', '25.50', null]);
  });
});

// ─── 4, 5. An operation and its rollback ─────────────────────────────────────

test('4. an operation: the preview reads the mirror in the digits of the currency, the rows keep them, the writer sends the new price and expects the old', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const shopify = fakeShopifyWrites({shopId: SHOP_ROW.id, catalogue: CATALOGUE});
  const w = worker(shopify);

  await withServer(SHOP_ROW, async ({get, post}) => {
    const preview = await post('/operations/preview', {field: 'price', action: 'increase_fixed', params: {amount: '0.01'}, selection: {kind: 'ids', ids: ['701', '704']}});
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const {draft} = preview.body;
    const items = (await get(`/operations/drafts/${draft.id}/items`)).body.rows;
    assert.deepEqual(items.map((item) => [item.variantId, item.oldValue, item.newValue, item.outcome]), [
      ['7011', '499.36', '499.37', 'change'],
      ['7041', '10.50', '10.51', 'change'],
      ['7042', '12.00', '12.01', 'change'],
    ]);

    const confirmed = await post(`/operations/drafts/${draft.id}/confirm`, {count: draft.totals.productsChanging});
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const batchId = Number(confirmed.body.operation.id);
    const rows = await repo().raw('changes').where({batch_id: batchId}).orderBy('id').select('entity_id', 'old_value', 'new_value');
    assert.deepEqual(rows.map((row) => [Number(row.entity_id), JSON.parse(row.old_value), JSON.parse(row.new_value)]), [
      [7011, '499.36', '499.37'],
      [7041, '10.50', '10.51'],
      [7042, '12.00', '12.01'],
    ], 'the "was" kept in the digits of the currency, not "499.3600"');

    await w.run();
    assert.deepEqual(sentPrices(shopify), [[7011, '499.37'], [7041, '10.51'], [7042, '12.01']]);
    assert.deepEqual((await repo().changes.byBatch(batchId)).map((row) => row.status), ['applied', 'applied', 'applied'], 'Shopify held the "was"');
  });
});

test('5. the rollback of an operation kept in the mirror\'s form: its preview and its write over another program\'s value (D-127) - all in the digits of the currency', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // 7021 - ours stands; 7031 - another program put 25.00 after us, and the
  // mirror heard of it: the rollback writes over it.
  const operationId = await ranOperation([[7021, '77.5400', '78.54'], [7031, '20.0000', '21.00', 'written']]);
  await repo().raw('variants').where({id: 7031}).update({price: '25.00'});
  const shopify = fakeShopifyWrites({shopId: SHOP_ROW.id, catalogue: CATALOGUE});
  shopify.setPrice(7021, '78.54');
  shopify.setPrice(7031, '25.00');
  const w = worker(shopify);

  await withServer(SHOP_ROW, async ({get, post}) => {
    const preview = await post(`/operations/${operationId}/rollback`, {});
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const {draft} = preview.body;
    const items = (await get(`/operations/rollback/drafts/${draft.id}/items`)).body.rows;
    assert.deepEqual(items.map((item) => [item.variantId, item.oldValue, item.newValue, item.outcome]), [
      ['7021', '78.54', '77.54', 'change'],
      ['7031', '25.00', '20.00', 'change'],
    ]);

    const confirmed = await post(`/operations/rollback/drafts/${draft.id}/confirm`, {count: draft.totals.productsChanging});
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const rollbackId = Number(confirmed.body.operation.id);
    await w.run();
    assert.deepEqual(sentPrices(shopify), [[7021, '77.54'], [7031, '20.00']], 'the "was" goes back in the digits of the currency, over another program\'s value too');

    const rows = new Map((await repo().changes.byBatch(rollbackId)).map((row) => [row.entity_id, row]));
    assert.deepEqual([rows.get(7021).status, rows.get(7021).old_value, rows.get(7021).new_value], ['applied', '78.54', '77.54']);
    assert.deepEqual([rows.get(7031).status, rows.get(7031).old_value, rows.get(7031).new_value, rows.get(7031).remote_value_at_conflict], ['applied', '25.00', '20.00', null]);
  });
});

// A draft is an hour's: one kept before D-109 and confirmed after holds the
// mirror's form, and the rows made from it at the start are what the writer
// sends and compares.
test('4, 5. a draft kept in the mirror\'s form and confirmed after D-109: the operation\'s rows keep the digits of the currency', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const r = repo();
  const draftId = await r.drafts.start({toolId: CORE_TOOLS.BULK_EDIT, actor: 'staff-a', field: 'price', action: 'set', params: {amount: '5.00'}, selection: {kind: 'ids'}});
  await r.drafts.addItems(draftId, 0, [{productId: 704, variantId: 7041, outcome: 'change', oldValue: '10.5000', newValue: '5.0000'}]);
  await r.drafts.finish(draftId, {products: 1, productsChanging: 1, items: 1, change: 1, same: 0, invalid: 0, reasons: {}});
  const {batchId} = await r.operations.enqueue({draftId, actor: 'staff-a', toolId: CORE_TOOLS.BULK_EDIT});
  await dispatch({ctx: ctxFor(), redis, config, log});

  const rows = await r.raw('changes').where({batch_id: batchId}).select('old_value', 'new_value');
  assert.deepEqual(rows.map((row) => [JSON.parse(row.old_value), JSON.parse(row.new_value)]), [['10.50', '5.00']]);
});

test('4, 5. a rollback\'s draft kept in the mirror\'s form and confirmed after D-109: its rows keep the digits of the currency', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const r = repo();
  const operationId = await ranOperation([[7021, '77.5400', '78.54'], [7031, '20.0000', '21.00']]);
  await r.raw('variants').where({id: 7031}).update({price: '25.00'});
  const [first, second] = await r.changes.byBatch(operationId);
  const draftId = await r.drafts.start({
    toolId: CORE_TOOLS.BULK_ROLLBACK, actor: 'staff-a', field: 'price', action: 'rollback',
    params: {operationId: String(operationId)}, selection: {kind: 'operation', operationId: String(operationId)},
  });
  await r.drafts.addItems(draftId, 0, [
    {productId: 702, variantId: 7021, outcome: 'change', oldValue: '78.5400', newValue: '77.5400', sourceChangeId: first.id},
    {productId: 703, variantId: 7031, outcome: 'change', oldValue: '25.0000', newValue: '20.0000', sourceChangeId: second.id},
  ]);
  await r.drafts.finish(draftId, {products: 2, productsChanging: 2, items: 2, change: 2, same: 0, invalid: 0, reasons: {}});
  const queued = await r.operations.enqueue({draftId, actor: 'staff-a', toolId: CORE_TOOLS.BULK_ROLLBACK, rollbackOf: operationId});
  await dispatch({ctx: ctxFor(), redis, config, log});

  // The old value - what the preview showed (D-127): "Now", not the operation's.
  const rows = await r.raw('changes').where({batch_id: queued.batchId}).orderBy('id').select('entity_id', 'status', 'old_value', 'new_value', 'remote_value_at_conflict');
  assert.deepEqual(rows.map((row) => [Number(row.entity_id), row.status, JSON.parse(row.old_value), JSON.parse(row.new_value), JSON.parse(row.remote_value_at_conflict ?? 'null')]), [
    [7021, 'pending', '78.54', '77.54', null],
    [7031, 'pending', '25.00', '20.00', null],
  ]);
});

// ─── 6. The writer ────────────────────────────────────────────────────────────

test('6. an edit the journal kept in the mirror\'s form reaches Shopify in the digits of the currency, compared by value', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const {batch, change} = await keptInMirrorForm(7031, {status: 'pending', oldValue: '20.0000', newValue: '22.5000'});
  const shopify = fakeShopifyWrites({shopId: SHOP_ROW.id, catalogue: CATALOGUE});

  await worker(shopify).run(Number(batch.id));

  assert.deepEqual(sentPrices(shopify), [[7031, '22.50']]);
  assert.equal((await repo().changes.byId(change.id)).status, 'applied', 'Shopify\'s 20.00 is the 20.0000 expected');
});

// ─── 7. The report ────────────────────────────────────────────────────────────

test('7. the report of an operation kept in the mirror\'s form: its rows and its discrepancies in the digits of the currency', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const operationId = await ranOperation([[7011, '499.3600', '500.36'], [7021, '77.5400', '78.54', 'conflict', '79.5500']]);
  const conflict = (await repo().raw('changes').where({batch_id: operationId, entity_id: 7021}).first('id')).id;
  // Theirs as the rule kept it before D-109: the mirror's number.
  await repo().raw('discrepancies').insert({
    batch_id: operationId, change_id: conflict, product_id: 702, variant_id: 7021, field: 'price',
    our_value: writeJson('77.5400'), their_value: writeJson(79.5), source: 'before_write', dedupe_key: `before:${conflict}`,
  });
  // What the rule hands over now - theirs in the mirror's form, a number - is
  // kept in the digits of the currency, as it is handed out.
  await repo().discrepancies.recordAfterWrite({
    batchId: operationId, change: await repo().changes.byId(conflict), ourValue: '78.54', theirValue: 80.5,
    writtenAt: '2026-10-01 09:00:00.000', shopifyUpdatedAt: '2026-10-01 09:01:00.000',
  });
  const recorded = await repo().raw('discrepancies').where({batch_id: operationId, source: 'after_write'}).first('our_value', 'their_value');
  assert.deepEqual([JSON.parse(recorded.our_value), JSON.parse(recorded.their_value)], ['78.54', '80.50']);

  await withServer(SHOP_ROW, async ({get}) => {
    const items = (await get(`/operations/${operationId}/items`)).body.rows;
    assert.deepEqual(items.map((item) => [item.variantId, item.oldValue, item.newValue, item.remoteValue]), [
      ['7011', '499.36', '500.36', null],
      ['7021', '77.54', '78.54', '79.55'],
    ]);
    const found = (await get(`/operations/${operationId}/discrepancies`)).body.rows;
    assert.deepEqual(found.map((row) => [row.ours, row.theirs]), [['77.54', '79.50'], ['78.54', '80.50']]);
  });
});

// ─── 8. A shop in yen ─────────────────────────────────────────────────────────

test('8. a shop in yen: prices without digits after the point, out and back in', async (t) => {
  if (!reachable) return t.skip(SKIP);
  assert.equal((await repo(YEN_ROW).raw('variants').where({id: 8011}).first('price')).price, '1200.0000');

  await withServer(YEN_ROW, async ({get, post}) => {
    const [set] = (await get('/products')).body.rows;
    assert.deepEqual([set.price, set.price_min, set.price_max], ['1200', '1200', '1200']);
    const edit = await post('/changes', {entity: 'variant', entityId: '8011', field: 'price', oldValue: set.price, newValue: '1250.0000'});
    assert.equal(edit.status, 201, JSON.stringify(edit.body));
    assert.deepEqual([edit.body.change.oldValue, edit.body.change.newValue], ['1200', '1250']);
    assert.deepEqual(
      await post('/changes', {entity: 'variant', entityId: '8011', field: 'price', oldValue: '1200', newValue: '1250.5'}),
      {status: 400, body: {error: 'invalid_value', reason: 'decimals'}}
    );
  });
});

// ─── The guard ────────────────────────────────────────────────────────────────

// Money values in a reader's answer, by path: strings that are decimals, and
// numbers with a fraction - a price is never one on the way out.
function moneyIn(value, path = '', found = []) {
  if (value instanceof Map) {
    for (const [key, item] of value) moneyIn(item, `${path}.${key}`, found);
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => moneyIn(item, `${path}[${index}]`, found));
  } else if (value && typeof value === 'object' && !(value instanceof Date)) {
    for (const [key, item] of Object.entries(value)) moneyIn(item, `${path}.${key}`, found);
  } else if ((typeof value === 'string' && /^-?\d+\.\d+$/.test(value)) || (typeof value === 'number' && !Number.isInteger(value))) {
    found.push([path, value]);
  }
  return found;
}

test('the guard: every reader of the repositories that hands a value out hands money out in the digits of the currency', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // A shop whose mirror and journal hold money in the mirror's form: an
  // operation kept that way - its "became" too, as a rollback wrote an
  // operation's "was" before S-75 - its conflict and discrepancy, a draft, an
  // edit.
  const operationId = await ranOperation([[7011, '499.3600', '500.3600'], [7021, '77.5400', '78.54', 'conflict', '79.5500']]);
  const conflict = Number((await repo().raw('changes').where({batch_id: operationId, entity_id: 7021}).first('id')).id);
  await repo().raw('discrepancies').insert({
    batch_id: operationId, change_id: conflict, product_id: 702, variant_id: 7021, field: 'price',
    our_value: writeJson('77.5400'), their_value: writeJson(79.5), source: 'after_write', dedupe_key: `after:${conflict}`,
  });
  const {change: edit} = await keptInMirrorForm(7031, {status: 'pending', oldValue: '20.0000', newValue: '22.5000'});
  const r = repo();
  const draftId = await r.drafts.start({toolId: CORE_TOOLS.BULK_EDIT, actor: 'staff-a', field: 'price', action: 'set', params: {amount: '5.00'}, selection: {kind: 'ids'}});
  await r.drafts.addItems(draftId, 0, [{productId: 704, variantId: 7041, outcome: 'change', oldValue: '10.5000', newValue: '5.0000'}]);

  const readers = {
    'products.list': () => r.products.list({page: 1, perPage: 50, search: '', orderBy: 'title', order: 'asc'}),
    'products.byId': () => r.products.byId(704),
    'variants.byProduct': () => r.variants.byProduct(701),
    'mirror.fieldValue': () => r.mirror.fieldValue('variant', 7011, 'price'),
    'mirror.fieldValue, a range': () => r.mirror.fieldValue('product', 704, 'price_max'),
    'mirror.fieldValues': () => r.mirror.fieldValues(priceField, [701, 704]),
    'changes.byId': () => r.changes.byId(edit.id),
    'changes.byIds': () => r.changes.byIds([edit.id, conflict]),
    'changes.byBatch': () => r.changes.byBatch(operationId),
    'changes.activeForField': () => r.changes.activeForField('variant', 7031, 'price'),
    'changes.latestForEntities': () => r.changes.latestForEntities('variant', [7011, 7021, 7031]),
    'operations.items': () => r.operations.items(operationId),
    'operations.writtenRows': () => r.operations.writtenRows(operationId, {products: 10}),
    'drafts.items': () => r.drafts.items(draftId),
    'discrepancies.ofOperation': () => r.discrepancies.ofOperation(operationId),
    'discrepancies.writtenOf': () => r.discrepancies.writtenOf([operationId], [701, 702]),
    'discrepancies.lastOf': () => r.discrepancies.lastOf([{entity: 'variant', entityId: 7011, field: 'price'}]),
    'discrepancies.lastTheirs': () => r.discrepancies.lastTheirs(operationId, conflict),
  };
  for (const [name, read] of Object.entries(readers)) {
    const found = moneyIn(await read());
    assert.ok(found.length > 0, `${name}: hands no money out - the guard would see nothing`);
    const astray = found.filter(([, value]) => typeof value !== 'string' || !/^-?\d+\.\d{2}$/.test(value));
    assert.deepEqual(astray, [], `${name}: money outside the digits of the currency`);
  }
});
