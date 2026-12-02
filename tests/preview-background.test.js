// D-128 (Q-075, option 2): a large preview of a bulk edit or of a rollback is
// built by a job of the queue `preview`, not inside the request. The routes on
// a real shop database, the queue a stand-in that records the job; the job
// run by the real processor (src/workers/preview.js).
//
// What is large is counted in rows (R-256): a field of a variant over few
// products may be many rows. The draft is the job's state: progress, "stuck"
// by the database's clock, failed - never confirmed (R-258).

import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import express from 'express';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createTenantContext, OPERATION_KIND} from '../src/core/db/tenant.js';
import {writeJson} from '../src/core/db/json.js';
import {Hooks} from '../src/core/hooks.js';
import {closeRedis} from '../src/core/redis.js';
import {productRowFromNode, variantRowFromNode, applyVariantAggregates} from '../src/connectors/shopify/mapper.js';
import {apiOperationsRouter} from '../src/http/routes/api-operations.js';
import {createPreviewProcessor} from '../src/workers/preview.js';
import {PREVIEW_JOB, PREVIEW_STUCK_SECONDS, PREVIEW_QUEUE_TIMEOUT_MS} from '../src/core/operations/build.js';
import {QUEUE_TIMEOUT_MS} from '../src/http/routes/webhooks.js';
import {CORE_TOOLS} from '../src/core/tools/registry.js';
import {testConfig, silentLog} from './helpers/env.js';
import {shopRow} from './helpers/shop.js';
import {coreShop, clearShopPoints} from './helpers/core.js';
import {asLiveNode, asCoreRepo, asTenantRepo} from './helpers/fakes.js';

// 972 and 973 are money-digits' (sbe_t_957 here).
const SHOP_ID = 957;
const base = testConfig();
const DB = buildTenantDbName(base, SHOP_ID);
const SHOP_ROW = shopRow({id: SHOP_ID, shop_domain: 'preview-background-test.myshopify.com', currency: 'USD'});
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';
const log = silentLog();
// The rows a preview builds in the request: 3. Over it - the queue.
const config = {...base, queues: Object.freeze({...base.queues, previewInlineMaxRows: 3})};

// [product id, title, [[variant id, price]]]: 501 has five variants.
const CATALOGUE = [
  [501, 'Wide Hat', [[5011, '10.00'], [5012, '11.00'], [5013, '12.00'], [5014, '13.00'], [5015, '14.00']]],
  [502, 'Thin Hat', [[5021, '20.00']]],
];
const gid = (type, id) => `gid://shopify/${type}/${id}`;
const ctxFor = (userId = 'staff-a') => createTenantContext(config, SHOP_ROW, {userId, log});
const repo = () => ctxFor().repo;
// SQL of the database's clock in a value (D-050).
const sql = (text, bindings) => getPool(config, 'default').raw(text, bindings);
let reachable = false;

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

// The queue as the route uses it: add records the job - or throws.
function fakeQueue({fail = false} = {}) {
  const jobs = [];
  return {jobs, async add(name, data, options) {
    if (fail) throw new Error('Redis went away');
    jobs.push({name, data, options});
  }};
}

async function serve({queue = fakeQueue()} = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.ctx = ctxFor();
    next();
  });
  app.use('/api/operations', apiOperationsRouter({config, hooks: new Hooks({log}), log, redis: {get: async () => null}, enqueue: async () => {}, previewQueue: queue}));
  app.use((error, req, res, _next) => res.status(500).json({error: 'internal_error', message: error.message}));
  const server = app.listen(0);
  await once(server, 'listening');
  const root = `http://127.0.0.1:${server.address().port}/api/operations`;
  const answer = async (response) => ({status: response.status, body: await response.json()});
  return {
    queue,
    close: () => new Promise((resolve) => server.close(resolve)),
    post: async (path, body = {}) => answer(await fetch(`${root}${path}`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})),
    get: async (path) => answer(await fetch(`${root}${path}`)),
  };
}

// The real processor, its shop found as sbe_core would find it.
const coreOfShop = () => asCoreRepo({findShopById: async (cfg, id) => (Number(id) === SHOP_ID ? {...SHOP_ROW, status: 'active'} : null)});
const processor = () => createPreviewProcessor({config, log, hooks: new Hooks({log}), repo: coreOfShop()});
const run = (job) => processor()({name: PREVIEW_JOB, data: job.data});

const raiseChecked = (ids) => ({field: 'price', action: 'increase_percent', params: {percent: '10'}, selection: {kind: 'ids', ids}});
const titleChecked = (ids) => ({field: 'title', action: 'append', params: {text: '!'}, selection: {kind: 'ids', ids}});
const raiseAll = {field: 'price', action: 'increase_percent', params: {percent: '10'}, selection: {kind: 'search', search: ''}};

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
  await coreShop(config, SHOP_ROW);
  await repo().mirror.writeProducts(groupsFor(CATALOGUE), {complete: true});
});

test.beforeEach(async () => {
  if (!reachable) return;
  await clearShopPoints(config, SHOP_ID);
  await repo().raw('operation_draft_items').del();
  await repo().raw('operation_drafts').del();
  await repo().raw('changes').del();
  await repo().raw('batches').del();
});

test.after(async () => {
  if (reachable) await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`).catch(() => {});
  await closePools();
  await closeRedis();
});

test('large is counted in rows (R-256): one checked product of five variants - a price goes to the queue, a title is built at once', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const served = await serve();
  try {
    const title = await served.post('/preview', titleChecked(['501']));
    assert.equal(title.status, 200, 'one product - one row of a title');
    assert.equal(title.body.draft.status, 'ready');

    // Counted no further than past the bound (S-97): 6 variants, cap 3 - 4.
    assert.equal(await repo().products.searchVariantCount('', {}), 6);
    assert.equal(await repo().products.searchVariantCount('', {}, {cap: 3}), 4);
    // ids: a chunk counted whole, the chunks after one past the cap not asked.
    assert.equal(await repo().products.idsVariantCount(['501', '502'], {}, {cap: 3}), 6);

    const price = await served.post('/preview', raiseChecked(['501']));
    assert.equal(price.status, 202, 'five rows of a price - over 3');
    assert.equal(price.body.draft.status, 'building');
    assert.deepEqual(price.body.draft.progress, {done: 0, total: null, stuck: false});
    assert.equal(price.body.estimate, undefined, 'no estimate while building (R-260)');
    // The checked ids are kept for the job, not sent back (R-256).
    assert.deepEqual(price.body.draft.selection, {kind: 'ids', count: 1, missing: 0});
    const kept = await repo().drafts.byId(price.body.draft.id);
    assert.deepEqual(kept.selection.ids, ['501']);
    assert.deepEqual(served.queue.jobs, [{name: PREVIEW_JOB, data: {shopId: SHOP_ID, draftId: Number(price.body.draft.id)}, options: {jobId: `preview-${SHOP_ID}-${price.body.draft.id}`, attempts: 1}}]);
  } finally {
    await served.close();
  }
});

test('the job builds what the request would have built: the same totals and items; the page reads it ready, with its estimate', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const served = await serve();
  try {
    const queued = await served.post('/preview', raiseAll);
    assert.equal(queued.status, 202);
    const building = await served.get(`/drafts/${queued.body.draft.id}`);
    assert.deepEqual(Object.keys(building.body), ['draft'], 'the draft alone on a poll while building');

    assert.deepEqual(await run(served.queue.jobs[0]), {outcome: 'built', items: 6});
    const ready = await served.get(`/drafts/${queued.body.draft.id}`);
    assert.equal(ready.body.draft.status, 'ready');
    assert.equal(ready.body.draft.progress, null);
    assert.deepEqual(ready.body.draft.totals, {products: 2, productsChanging: 2, productsUnchanged: 0, productsGone: 0, items: 6, change: 6, same: 0, invalid: 0, reasons: {}, notes: {}});
    assert.ok(ready.body.estimate, 'the estimate once ready');
    const items = await served.get(`/drafts/${queued.body.draft.id}/items?perPage=10`);
    assert.deepEqual(items.body.rows.map((row) => [row.seq, row.variantId, row.newValue]), [
      [0, '5011', '11.00'], [1, '5012', '12.10'], [2, '5013', '13.20'], [3, '5014', '14.30'], [4, '5015', '15.40'], [5, '5021', '22.00'],
    ]);
    const kept = await repo().drafts.byId(queued.body.draft.id);
    assert.deepEqual([kept.progress_products, kept.progress_total], [2, 2], 'N of M - products, M the job\'s own count');
  } finally {
    await served.close();
  }
});

test('a job started again after a stall clears what the first left (R-258); a job of a replaced draft ends quietly', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const served = await serve();
  try {
    const first = await served.post('/preview', raiseAll);
    // Half a build left behind: seq 0 taken.
    await repo().drafts.addItems(Number(first.body.draft.id), 0, [{productId: '501', variantId: '5011', outcome: 'same', oldValue: '1', newValue: '1'}]);
    assert.deepEqual(await run(served.queue.jobs[0]), {outcome: 'built', items: 6});
    assert.equal((await served.get(`/drafts/${first.body.draft.id}`)).body.draft.totals.items, 6);
    // The same job run again on a draft already ready: nothing touched - its
    // items stay.
    assert.deepEqual(await run(served.queue.jobs[0]), {outcome: 'ignored', reason: 'not_building'});
    assert.equal((await served.get(`/drafts/${first.body.draft.id}/items?perPage=10`)).body.total, 6);

    const older = await served.post('/preview', raiseAll);
    const newer = await served.post('/preview', raiseAll);
    assert.deepEqual(await run(served.queue.jobs[1]), {outcome: 'ignored', reason: 'not_building'}, 'the older draft is gone');
    assert.equal((await served.get(`/drafts/${older.body.draft.id}`)).status, 404);
    assert.deepEqual(await run(served.queue.jobs[2]), {outcome: 'built', items: 6});
    assert.equal((await served.get(`/drafts/${newer.body.draft.id}`)).body.draft.status, 'ready');
  } finally {
    await served.close();
  }
});

test('stuck, by the database\'s clock (R-258): a build that has not moved for a minute says so; failed - never confirmed', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const served = await serve();
  try {
    const queued = await served.post('/preview', raiseAll);
    const id = queued.body.draft.id;
    await repo().raw('operation_drafts').where({id}).update({created_at: sql('NOW(3) - INTERVAL ? SECOND', [PREVIEW_STUCK_SECONDS + 5])});
    assert.equal((await served.get(`/drafts/${id}`)).body.draft.progress.stuck, true);
    // Moved since - not stuck.
    await repo().drafts.progress(Number(id), {done: 1, total: 2});
    assert.deepEqual((await served.get(`/drafts/${id}`)).body.draft.progress, {done: 1, total: 2, stuck: false});

    // A job that fails: the draft says so and cannot be confirmed.
    await repo().raw('operation_drafts').where({id}).update({field: 'no_such_field'});
    assert.deepEqual(await run(served.queue.jobs[0]), {outcome: 'failed'});
    const failed = await served.get(`/drafts/${id}`);
    assert.deepEqual([failed.body.draft.status, failed.body.draft.failure], ['failed', 'internal']);
    const confirm = await served.post(`/drafts/${id}/confirm`, {count: 2});
    assert.deepEqual([confirm.status, confirm.body.error], [409, 'not_ready']);
  } finally {
    await served.close();
  }
});

// R-267: replaced in the middle of the build - the build stops at the next
// portion; nothing more is written for the old draft. A portion a product.
test('a draft replaced in the middle of its build: the build stops at the next portion, the old draft gets nothing more (R-267)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const served = await serve();
  try {
    const queued = await served.post('/preview', raiseAll);
    const oldId = Number(queued.body.draft.id);
    let replaced = false;
    // The context of the job, its progress the moment a newer preview of the
    // same person replaces the draft - after the first portion.
    const createContext = (cfg, shop, options) => {
      const ctx = createTenantContext(cfg, shop, options);
      const drafts = ctx.repo.drafts;
      const progress = async (id, done) => {
        if (done.done >= 1 && !replaced) {
          replaced = true;
          await served.post('/preview', raiseAll);
        }
        return drafts.progress(id, done);
      };
      return {...ctx, repo: asTenantRepo({...ctx.repo, drafts: {...drafts, progress}})};
    };
    const job = createPreviewProcessor({config, log, hooks: new Hooks({log}), repo: coreOfShop(), createContext, portionSize: 1});
    assert.deepEqual(await job({name: PREVIEW_JOB, data: served.queue.jobs[0].data}), {outcome: 'ignored', reason: 'replaced'});
    assert.equal(replaced, true);
    const [left] = await repo().raw('operation_draft_items').where({draft_id: oldId}).count({n: '*'});
    assert.equal(Number(left.n), 0, 'the second portion was never written for the replaced draft');
  } finally {
    await served.close();
  }
});

// R-267: the queue does not answer - the request stops waiting at its limit.
test('the queue does not answer: 503 within the limit, the draft failed (R-267)', {timeout: 15_000}, async (t) => {
  if (!reachable) return t.skip(SKIP);
  const served = await serve({queue: {add: () => new Promise(() => {})}});
  try {
    const started = Date.now();
    const answer = await served.post('/preview', raiseAll);
    const took = Date.now() - started;
    assert.deepEqual([answer.status, answer.body.error], [503, 'preview_not_queued']);
    assert.ok(took >= PREVIEW_QUEUE_TIMEOUT_MS - 100 && took < PREVIEW_QUEUE_TIMEOUT_MS + 2_000, `${took} ms`);
    const [draft] = await repo().raw('operation_drafts').select('status', 'failure');
    assert.deepEqual({...draft}, {status: 'failed', failure: 'not_queued'});
  } finally {
    await served.close();
  }
});

// R-267: the limits against the windows they serve - Shopify's five seconds
// for a webhook's whole request, a proxy's sixty for a preview's.
test('the limits of queueing stay inside the windows they serve: a webhook under 5 s with room, a preview well under 60 s', () => {
  assert.ok(QUEUE_TIMEOUT_MS <= 4_000, 'a webhook: room under Shopify\'s 5 s for the rest of the request');
  assert.ok(PREVIEW_QUEUE_TIMEOUT_MS <= 10_000, 'a preview: far under a proxy\'s 60 s');
});

test('the job not queued: 503, the draft failed - nobody waits for a build that is not coming', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const served = await serve({queue: fakeQueue({fail: true})});
  try {
    const answer = await served.post('/preview', raiseAll);
    assert.deepEqual([answer.status, answer.body.error], [503, 'preview_not_queued']);
    const [draft] = await repo().raw('operation_drafts').select('status', 'failure');
    assert.deepEqual({...draft}, {status: 'failed', failure: 'not_queued'});
  } finally {
    await served.close();
  }
});

test('a large rollback is built in the background too (R-257): the rows its operation wrote', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // An operation over that wrote the five prices of 501 (+1.00).
  const [batchId] = await repo().raw('batches').insert({
    kind: OPERATION_KIND, tool_id: CORE_TOOLS.BULK_EDIT, source: 'ui', actor: 'staff-a',
    description: writeJson({field: 'price', action: 'increase_fixed', params: {amount: '1'}}),
    status: 'done', total: 5, products_total: 1, products_applied: 1,
    started_at: sql('NOW(3) - INTERVAL 10 MINUTE'), finished_at: sql('NOW(3) - INTERVAL 5 MINUTE'),
  });
  for (const [variantId, was] of CATALOGUE[0][2]) {
    await repo().raw('changes').insert({
      batch_id: batchId, entity: 'variant', entity_id: variantId, product_id: 501, field: 'price',
      old_value: writeJson(Number(was).toFixed(4)), new_value: writeJson((Number(was) + 1).toFixed(2)), status: 'applied',
      applied_at: sql('NOW(3) - INTERVAL 6 MINUTE'), remote_applied_at: '2026-09-30 09:00:00.000',
    });
  }
  const served = await serve();
  try {
    const queued = await served.post(`/${batchId}/rollback`, {});
    assert.equal(queued.status, 202);
    assert.equal(queued.body.draft.status, 'building');
    assert.equal(queued.body.operation.id, String(batchId));
    const building = await served.get(`/rollback/drafts/${queued.body.draft.id}`);
    assert.deepEqual(Object.keys(building.body).sort(), ['draft', 'operation']);

    assert.deepEqual(await run(served.queue.jobs[0]), {outcome: 'built', items: 5});
    // M of a rollback - the products its operation wrote (R-267).
    const built = await repo().drafts.byId(queued.body.draft.id);
    assert.deepEqual([built.progress_products, built.progress_total], [1, 1]);
    const ready = await served.get(`/rollback/drafts/${queued.body.draft.id}`);
    assert.equal(ready.body.draft.status, 'ready');
    assert.equal(ready.body.draft.totals.items, 5);
    assert.ok(ready.body.points, 'the points once ready');
  } finally {
    await served.close();
  }
});
