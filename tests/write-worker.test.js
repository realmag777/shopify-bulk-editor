// The write worker (stage 3, step 3; workers/write.js) against the real
// MariaDB and Redis.
//
// Shopify is an in-memory shop that answers the writer's own documents the way
// Shopify does - the check from what it holds, the mutations by changing it and
// answering with the product, nodes held to the live answer's shape (I-071) -
// so the worker, the writer, the journal and the mirror are the real ones and
// only the network is not. What is checked (PLAN, stage 3, task 6): an edit
// applied and the mirror written from the answer; a conflict, and a change of
// another field that is not one; a second edit of the field before sending
// (D-064); a refused mutation; an answer that may or may not have run, settled
// by reading in all three ways (D-048); the deferrals; the sweep (D-066); the
// pause of the Diagnostics page, and a job it holds staying the shop's only
// job past the sweep's age, on a real queue and worker (D-069). And the turns
// of I-100 (D-086): one job per shop, oldest batches first, a quota, the end of
// the queue - two shops on a real queue and worker with one slot. And mass
// operations a portion at a time (stage 5, step 4; D-094): the light answer
// and the mirror from it, prices and titles; what Shopify holds deciding each
// row; portions and the follow-up; edits of cells during an operation; a stop;
// an unclear answer; the check of access; a shop not active; the sweep; two
// shops, one of them running an operation.
//
// Shop id 985, database sbe_t_985; for the turns, a second shop, 980, database
// sbe_t_980. Both dropped afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createTenantContext} from '../src/core/db/tenant.js';
import {createInlineEdit} from '../src/core/changes/journal.js';
import {dispatch, stopOperation} from '../src/core/operations/queue.js';
import {computeRollbackPreview} from '../src/core/operations/rollback.js';
import {loadCoreFields} from '../src/core/fields/registry.js';
import {Hooks} from '../src/core/hooks.js';
import {acquireLock, releaseLock, keys} from '../src/core/redis.js';
import {closeQueues} from '../src/core/queue.js';
import {productRowFromNode, variantRowFromNode, applyVariantAggregates} from '../src/connectors/shopify/mapper.js';
import {OutcomeUnknownError} from '../src/connectors/shopify/graphql.js';
import {TokenRefreshUnavailableError} from '../src/connectors/shopify/auth.js';
import {
  createWriteProcessor,
  enqueueWrite,
  registerWriteSweepSchedule,
  writeDeduplicationId,
  WriteOutcomeUnknownError,
  WRITE_JOB,
  LOCK_RETRY_MS,
  WAIT_RETRY_MS,
  SWEEP_EVERY_MS,
  SWEEP_SCHEDULER_ID,
  WRITES_PAUSED_KEY,
  PAUSE_RETRY_MS,
} from '../src/workers/write.js';
import {DelayedError, DEFER_MS, REFRESH_RETRY_MS} from '../src/workers/shop-guard.js';
import {readFileSync, writeFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {BUSINESS_FILE, getBusinessConfig, resetBusinessConfigCache} from '../src/core/points/business.js';
import {testConfig, silentLog, caughtAsync} from './helpers/env.js';
import {shopRow} from './helpers/shop.js';
import {coreShop, clearShopPoints} from './helpers/core.js';
import {asCoreRepo, asLiveNode} from './helpers/fakes.js';
import {fakeShopifyWrites} from './helpers/fake-shopify-writes.js';
import {connectRedis} from './helpers/redis.js';

const config = testConfig();
// The pause holds writes in development only (D-069); the same Redis prefix.
const devConfig = testConfig({NODE_ENV: 'development'});
const log = silentLog();

const SHOP_ID = 985;
const DB = buildTenantDbName(config, SHOP_ID);
const SHOP_ROW = shopRow({id: SHOP_ID, shop_domain: 'write-worker-test.myshopify.com'});
const SKIP = 'MariaDB or Redis is not reachable - start them with "docker compose up -d"';

// Product 101 has one variant; product 102 has two.
const CATALOGUE = [
  [101, 'Product 101', [[1001, '10.00']]],
  [102, 'Product 102', [[2001, '20.00'], [2002, '30.00']]],
];

let reachable = false;
let redis = null;

const ctxFor = (userId = 'staff-a') => createTenantContext(config, SHOP_ROW, {userId, log});
const repo = () => ctxFor().repo;
const gid = (type, id) => `gid://shopify/${type}/${id}`;

// ─── Shopify, in memory ───────────────────────────────────────────────────────

// The fake of tests/helpers/fake-shopify-writes.js, holding this catalogue.
const fakeShopify = (options = {}) => fakeShopifyWrites({shopId: SHOP_ID, catalogue: CATALOGUE, ...options});

// ─── The worker ───────────────────────────────────────────────────────────────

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

function worker({shopify = fakeShopify(), shop = SHOP_ROW, hooks = null, queue = null, cfg = config, jobLog = log, ...timings} = {}) {
  const refetches = [];
  const processor = createWriteProcessor({
    config: cfg,
    log: jobLog,
    hooks,
    client: shopify.api,
    redis,
    repo: asCoreRepo({
      findShopByDomain: async (_config, domain) => (domain === shop.shop_domain ? shop : null),
      listActiveShops: async () => [shop],
    }),
    queue,
    enqueueRefetch: async (_config, job) => {
      refetches.push(job);
    },
    ...timings,
  });
  return {shopify, refetches, run: (batchId) => processor(fakeJob(batchId), 'job-token'), process: processor};
}

const priceEdit = (variantId, productId, newValue, {oldValue = '10.00', userId = 'staff-a'} = {}) =>
  createInlineEdit(ctxFor(userId), {entity: 'variant', entityId: variantId, productId, field: 'price', oldValue, newValue});
const titleEdit = (productId, newValue, oldValue = `Product ${productId}`) =>
  createInlineEdit(ctxFor(), {entity: 'product', entityId: productId, productId, field: 'title', oldValue, newValue});

const statusOf = async (changeId) => (await repo().changes.byId(changeId)).status;

// A catalogue in the mirror's shape: [product id, title, [[variant id, price]]].
function groupsFor(catalogue) {
  return catalogue.map(([id, title, variants]) => {
    const product = productRowFromNode(asLiveNode({
      id: gid('Product', id),
      title,
      handle: `product-${id}`,
      status: 'ACTIVE',
      vendor: 'Vendor',
      productType: 'Gear',
      tags: [],
      variantsCount: {count: variants.length},
      featuredMedia: null,
      updatedAt: '2026-09-24T10:00:00Z',
    }, 'product'));
    const rows = variants.map(([variantId, price], index) => variantRowFromNode(asLiveNode({
      id: gid('ProductVariant', variantId),
      __parentId: gid('Product', id),
      title: `V${index + 1}`,
      sku: `SKU-${variantId}`,
      price,
      compareAtPrice: null,
      position: index + 1,
      selectedOptions: [{name: 'Title', value: `V${index + 1}`}],
      inventoryItem: {id: gid('InventoryItem', variantId)},
      updatedAt: '2026-09-24T10:00:00Z',
    }, 'variant')));
    applyVariantAggregates(product, rows);
    return {product, variants: rows};
  });
}

async function seedMirror() {
  await repo().mirror.writeProducts(groupsFor(CATALOGUE), {complete: true});
}

test.before(async () => {
  try {
    await getPool(config, 'default').raw('SELECT 1');
    redis = await connectRedis(config);
    reachable = redis !== null;
  } catch {
    reachable = false;
  }
  if (!reachable) return;
  await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`);
  await provisionShopDatabase(config, SHOP_ID, {log});
  // Its row in the tests' sbe_core: edits and operations reserve points (stage 7, step 3).
  await coreShop(config, SHOP_ROW);
});

// Every test starts from the same mirror and an empty journal, with no draft of
// a mass operation - and the 500 points of a shop's first Free month.
test.beforeEach(async () => {
  if (!reachable) return;
  await clearShopPoints(config, SHOP_ID);
  const r = repo();
  await r.raw('discrepancies').del();
  await r.raw('events').del();
  await r.changes.table().del();
  await r.batches.table().del();
  await r.raw('operation_draft_items').del();
  await r.raw('operation_drafts').del();
  await r.raw('product_tombstones').del();
  await r.raw('options').where({option_key: WRITES_PAUSED_KEY}).del();
  await r.variants.table().del();
  await r.products.table().del();
  await seedMirror();
});

test.after(async () => {
  if (reachable) {
    await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`).catch(() => {});
    await redis.del(keys.lockWrite(config, SHOP_ID)).catch(() => {});
    redis.disconnect();
  }
  await closeQueues();
  await closePools();
});

// ─── An edit goes out ─────────────────────────────────────────────────────────

test('a title edit: sending before the mutation, applied after it, the mirror from the answer, change.applied heard', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const hooks = new Hooks({log});
  const heard = [];
  hooks.addAction('change.applied', (ctx, change) => heard.push([ctx.shop.id, change.id, change.status]));
  const w = worker({hooks});
  const {batch, change} = await titleEdit(101, 'New title');

  // D-048: the row says `sending` before anything reaches Shopify.
  const seenBeforeMutation = [];
  w.shopify.before(async (label) => {
    if (label === 'productUpdate') seenBeforeMutation.push(await statusOf(change.id));
  });

  const result = await w.run(batch.id);

  assert.deepEqual(
    {outcome: result.outcome, applied: result.applied, failed: result.failed, conflicts: result.conflicts, batchStatus: result.batchStatus},
    {outcome: 'written', applied: 1, failed: 0, conflicts: 0, batchStatus: 'done'}
  );
  assert.deepEqual(seenBeforeMutation, ['sending']);
  assert.deepEqual(w.shopify.sent, [{label: 'productUpdate', productId: 101, title: 'New title'}]);

  const applied = await repo().changes.byId(change.id);
  assert.equal(applied.status, 'applied');
  assert.ok(applied.applied_at instanceof Date);
  const settled = await repo().batches.byId(batch.id);
  assert.equal(settled.status, 'done');
  assert.ok(settled.started_at instanceof Date);

  assert.equal((await repo().products.byId(101)).title, 'New title', 'the mirror took the answer');
  assert.deepEqual(heard, [[SHOP_ID, change.id, 'applied']]);
});

test('a price edit: the decimal string reaches Shopify as typed, and the variant and the product\'s range follow in the mirror', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  const {batch} = await priceEdit(2002, 102, '1234.56', {oldValue: '30.00'});

  await w.run(batch.id);

  assert.deepEqual(w.shopify.sent, [{label: 'productVariantsBulkUpdate', variantId: 2002, price: '1234.56'}]);
  const variant = (await repo().variants.byProduct(102)).find((v) => Number(v.id) === 2002);
  assert.equal(variant.price, '1234.56', 'read as handed out: the digits of the currency (D-109)');
  const product = await repo().products.byId(102);
  assert.deepEqual([product.price_min, product.price_max], ['20.00', '1234.56']);
  assert.equal(w.refetches.length, 0, 'every variant came with the answer');
});

test('every job that ran its batch leaves one line: info, warn past 3 s; ids, counts and steps, never a value (D-078, item4)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const summaries = (entries) => entries.filter((entry) => /^Write job (done|slow)$/.test(entry.m));

  const quick = silentLog();
  const {batch} = await priceEdit(2002, 102, '1234.56', {oldValue: '30.00'});
  await worker({jobLog: quick}).run(batch.id);
  const [done, ...more] = summaries(quick.entries);
  assert.equal(more.length, 0, 'one line a job');
  assert.deepEqual([done.level, done.m], ['info', 'Write job done']);
  assert.deepEqual(
    {outcome: done.d.outcome, applied: done.d.applied, failed: done.d.failed, conflicts: done.d.conflicts},
    {outcome: 'written', applied: 1, failed: 0, conflicts: 0}
  );
  assert.deepEqual(Object.keys(done.d.steps), ['prepare', 'read', 'mutation', 'journal', 'hooks', 'mirror', 'settle']);
  assert.ok(Number.isInteger(done.d.ms));
  assert.doesNotMatch(JSON.stringify(done.d), /1234\.56|30\.00/, 'no value in the line');

  // A clock that moves a second at every reading makes the same work slow.
  let now = 0;
  const slow = silentLog();
  const second = await priceEdit(1001, 101, '12.00');
  await worker({jobLog: slow, clock: () => (now += 1000)}).run(second.batch.id);
  const [slowLine] = summaries(slow.entries);
  assert.deepEqual([slowLine.level, slowLine.m], ['warn', 'Write job slow']);
  assert.ok(slowLine.d.ms > 3000, String(slowLine.d.ms));
  assert.ok(slowLine.d.steps.read >= 1000 && slowLine.d.steps.mutation >= 1000, JSON.stringify(slowLine.d.steps));
});

test('a product with more variants than the answer carries is read again in full (D-043)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker({shopify: fakeShopify({variantsHaveMore: true})});
  const {batch} = await priceEdit(2001, 102, '21.00', {oldValue: '20.00'});

  await w.run(batch.id);

  assert.deepEqual(w.refetches, [{shopId: SHOP_ID, shopDomain: SHOP_ROW.shop_domain, productId: 102, reason: 'write'}]);
  assert.equal((await repo().variants.byProduct(102)).length, 2, 'an incomplete answer deletes no variant');
});

// ─── Compare and set ──────────────────────────────────────────────────────────

test('a conflict: Shopify holds another value - nothing is sent, the conflict keeps Shopify\'s value, change.failed hears it', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const hooks = new Hooks({log});
  const heard = [];
  hooks.addAction('change.failed', (ctx, change) => heard.push([change.id, change.status, change.remote_value_at_conflict]));
  const w = worker({hooks});
  const {batch, change} = await priceEdit(1001, 101, '12.50');
  // Someone changes the price in the admin before the edit goes out.
  w.shopify.setPrice(1001, '11.00');

  const result = await w.run(batch.id);

  assert.equal(result.conflicts, 1);
  assert.deepEqual(w.shopify.sent, []);
  const conflict = await repo().changes.byId(change.id);
  assert.deepEqual([conflict.status, conflict.remote_value_at_conflict], ['conflict', '11.00']);
  assert.equal((await repo().batches.byId(batch.id)).status, 'done_with_errors');
  assert.deepEqual(heard, [[change.id, 'conflict', '11.00']]);
});

test('a change of another field in Shopify is not a conflict: only the edited field is compared', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  const {batch, change} = await titleEdit(101, 'New title');
  // The price - like stock - moves in the admin; the title is untouched.
  w.shopify.setPrice(1001, '99.00');

  await w.run(batch.id);

  assert.equal(await statusOf(change.id), 'applied');
  assert.deepEqual(w.shopify.sent.map((s) => s.label), ['productUpdate']);
});

test('the mirror\'s price and Shopify\'s are compared by value: 10.0000 expected, 10.00 held - sent', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  // What the page shows is the mirror's DECIMAL(18,4).
  const {batch, change} = await priceEdit(1001, 101, '12.50', {oldValue: '10.0000'});

  await w.run(batch.id);

  assert.equal(await statusOf(change.id), 'applied');
});

test('Shopify already holds the new value: applied, nothing sent', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  const {batch, change} = await priceEdit(1001, 101, '12.50');
  w.shopify.setPrice(1001, '12.50');

  const result = await w.run(batch.id);

  assert.equal(result.applied, 1);
  assert.equal(await statusOf(change.id), 'applied');
  assert.deepEqual(w.shopify.sent, []);
});

// ─── Written by us, and the check of access (stage 5, step 1; I-106) ──────────

// Three ways an edit ends applied, and which of them the batch counts: the
// points of stage 7 are one per product written by us (D-090, item9; Q-045).
test('written by us is stamped with Shopify\'s time: by the mutation\'s answer, by the read after a lost answer; a value already there is not', async (t) => {
  if (!reachable) return t.skip(SKIP);

  // Our mutation: the answer's updatedAt.
  const sent = worker();
  const mutated = await priceEdit(1001, 101, '12.00');
  await sent.run(mutated.batch.id);
  const mutatedChange = await repo().changes.byId(mutated.change.id);
  assert.equal(mutatedChange.status, 'applied');
  assert.notEqual(mutatedChange.remote_applied_at, null, 'stamped from the answer');
  const mutatedBatch = await repo().batches.byId(mutated.batch.id);
  assert.equal(mutatedBatch.tool_id, 'catalog.edit.inline');
  assert.equal(mutatedBatch.products_applied, 1);

  // Somebody else put the value there first: applied, nothing sent, not ours.
  const there = worker();
  const already = await priceEdit(2001, 102, '25.00', {oldValue: '20.00'});
  there.shopify.setPrice(2001, '25.00');
  await there.run(already.batch.id);
  assert.deepEqual(there.shopify.sent, []);
  assert.equal((await repo().changes.byId(already.change.id)).remote_applied_at, null);
  assert.equal((await repo().batches.byId(already.batch.id)).products_applied, 0);

  // Our mutation ran, its answer was lost; the next attempt reads our value.
  const lost = worker();
  const unknown = await priceEdit(2002, 102, '33.00', {oldValue: '30.00'});
  let once = false;
  lost.shopify.before((label, variables) => {
    if (label !== 'productVariantsBulkUpdate' || once) return undefined;
    once = true;
    lost.shopify.setPrice(2002, variables.variants[0].price);
    throw new OutcomeUnknownError('Admin API returned 502; the request may have run', {status: 502});
  });
  assert.ok((await caughtAsync(() => lost.run(unknown.batch.id))) instanceof WriteOutcomeUnknownError);
  await lost.run(unknown.batch.id);
  const settledByRead = await repo().changes.byId(unknown.change.id);
  assert.equal(settledByRead.status, 'applied');
  assert.notEqual(settledByRead.remote_applied_at, null, 'stamped with the time the read saw');
  assert.equal((await repo().batches.byId(unknown.batch.id)).products_applied, 1);
});

// The one check of access runs before anything is sent. At stage 5
// it allows every tool of the registry; a batch naming a tool the registry
// does not have shows what a refusal does from stage 6 on.
test('a batch the check of access refuses: its edits fail with the reason, nothing is read or sent', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  const {batch, change} = await priceEdit(1001, 101, '12.00');
  await repo().batches.table().where({id: batch.id}).update({tool_id: 'catalog.not_there'});

  const result = await w.run(batch.id);

  assert.equal(result.outcome, 'refused');
  const failed = await repo().changes.byId(change.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'Not allowed: unknown_tool');
  assert.deepEqual(w.shopify.requests, [], 'not even the check was read');
  assert.equal((await repo().batches.byId(batch.id)).status, 'done_with_errors');
});

// A refusal sends nothing more, but an edit an earlier attempt may have
// written is settled by the read first (D-048): our value found in Shopify is
// applied and counted; the old one fails with the reason and is not sent.
test('a refused batch with an edit already sending: the read settles it, nothing more is sent', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  const mutations = () => w.shopify.requests.filter((r) => r.label === 'productVariantsBulkUpdate').length;
  // The answer of the edit's mutation is lost - `written`: the mutation ran
  // before it was - and the batch is refused on the next attempt. One batch
  // at a time: a job's turn takes every open batch of the shop (I-100).
  const lostThenRefused = async ({variantId, productId, oldValue, newValue, written}) => {
    const edit = await priceEdit(variantId, productId, newValue, {oldValue});
    w.shopify.before((label, variables) => {
      if (label !== 'productVariantsBulkUpdate') return undefined;
      if (written) w.shopify.setPrice(variantId, variables.variants[0].price);
      throw new OutcomeUnknownError('Admin API returned 502; the request may have run', {status: 502});
    });
    assert.ok((await caughtAsync(() => w.run(edit.batch.id))) instanceof WriteOutcomeUnknownError);
    await repo().batches.table().where({id: edit.batch.id}).update({tool_id: 'catalog.not_there'});
    const sent = mutations();
    assert.equal((await w.run(edit.batch.id)).outcome, 'refused');
    assert.equal(mutations(), sent, 'nothing sent after the refusal');
    return repo().changes.byId(edit.change.id);
  };

  // It ran: our value is in Shopify - applied, stamped, counted.
  const written = await lostThenRefused({variantId: 2001, productId: 102, oldValue: '20.00', newValue: '22.00', written: true});
  assert.equal(written.status, 'applied');
  assert.notEqual(written.remote_applied_at, null);
  assert.equal((await repo().batches.byId(written.batch_id)).products_applied, 1);

  // It did not: the old value is there - the edit fails with the reason.
  const notSent = await lostThenRefused({variantId: 1001, productId: 101, oldValue: '10.00', newValue: '11.00', written: false});
  assert.equal(notSent.status, 'failed');
  assert.equal(notSent.error, 'Not allowed: unknown_tool');
  assert.equal(w.shopify.priceOf(1001), '10.00');
});

// ─── A second edit of the field before sending (D-064) ────────────────────────

test('10 → 12 goes out; 15 and then 18 are typed while it does: Shopify gets 12 and 18, and nothing else', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  const first = await priceEdit(1001, 101, '12.00');
  let later = null;
  w.shopify.before(async (label) => {
    if (label !== 'productVariantsBulkUpdate' || later) return undefined;
    // While 12 is on its way.
    const c15 = await priceEdit(1001, 101, '15.00', {oldValue: '12.00'});
    const c18 = await priceEdit(1001, 101, '18.00', {oldValue: '15.00', userId: 'staff-b'});
    later = {c15, c18};
    return undefined;
  });

  // One turn of the shop's job takes them all, oldest first (I-100): 12's
  // batch and 18's - 15's was cancelled the moment 18 replaced it.
  const turn = await w.run(first.batch.id);
  assert.equal(turn.batches, 2);
  assert.equal((await repo().batches.byId(later.c15.batch.id)).status, 'cancelled');
  assert.equal(await statusOf(first.change.id), 'applied');
  assert.equal(await statusOf(later.c15.change.id), 'discarded', '15 was replaced by 18 before it went out');
  assert.equal(await statusOf(later.c18.change.id), 'applied', '18 expects the 12 that was applied, and finds it');

  // What was queued for the later edits finds nothing left to do.
  assert.equal((await w.run(later.c15.batch.id)).outcome, 'finished');
  assert.equal((await w.run(later.c18.batch.id)).outcome, 'finished');

  assert.deepEqual(w.shopify.sent.map((s) => s.price), ['12.00', '18.00']);
  assert.equal(w.shopify.products.get(101).variants[0].price, '18.00');
});

// The shop's turn goes oldest first (D-064, I-100): an edit left `sending` by an
// earlier attempt is settled by reading before the edit behind it, whichever
// batch the job was queued for.
test('an edit behind one left sending: the turn settles that one first by reading, then sends the one behind it', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  const first = await priceEdit(1001, 101, '12.00');
  assert.equal(await repo().changes.markSending(first.change.id), true);
  const second = await priceEdit(1001, 101, '15.00', {oldValue: '12.00'});

  const result = await w.run(second.batch.id);

  assert.equal(result.batches, 2);
  assert.equal(await statusOf(first.change.id), 'applied', 'Shopify still held 10: it had not gone through, and went now');
  assert.equal(await statusOf(second.change.id), 'applied');
  assert.deepEqual(w.shopify.sent.map((sent) => sent.price), ['12.00', '15.00'], 'in the order they were made');
});

// A safety net: an edit behind one whose batch is no longer open - nothing in
// the turn will settle that one - waits, and the job comes back for it.
test('an edit behind one the turn cannot reach waits: the job comes back in two seconds, the edit stays pending', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  const first = await priceEdit(1001, 101, '12.00');
  assert.equal(await repo().changes.markSending(first.change.id), true);
  await repo().batches.table().where({id: first.batch.id}).update({status: 'done'});
  const second = await priceEdit(1001, 101, '15.00', {oldValue: '12.00'});

  const job = fakeJob(second.batch.id);
  const before = Date.now();
  const error = await caughtAsync(() => w.process(job, 'job-token'));

  assert.ok(error instanceof DelayedError);
  assert.ok(WAIT_RETRY_MS <= 5_000, 'an edit waits seconds for the one ahead, not a minute (I-089)');
  assert.equal(job.delays.length, 1);
  assert.ok(job.delays[0].at >= before + WAIT_RETRY_MS && job.delays[0].at <= Date.now() + WAIT_RETRY_MS);
  assert.equal(await statusOf(second.change.id), 'pending');
  assert.deepEqual(w.shopify.sent, []);
});

test('an edit replaced before its job ran is not sent; the one that replaced it is', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  const replaced = await priceEdit(1001, 101, '12.00');
  const newer = await priceEdit(1001, 101, '13.00', {oldValue: '12.00'});

  // The job queued for the replaced edit is the shop's (I-100): its turn finds
  // the replaced batch cancelled and writes the open one, 13; the next job
  // finds nothing left.
  const turn = await w.run(replaced.batch.id);
  assert.deepEqual([turn.outcome, turn.batches, turn.applied], ['written', 1, 1]);
  assert.equal((await repo().batches.byId(replaced.batch.id)).status, 'cancelled');
  assert.equal((await w.run(newer.batch.id)).outcome, 'finished');

  assert.deepEqual(w.shopify.sent.map((s) => s.price), ['13.00']);
  assert.equal(await statusOf(newer.change.id), 'applied');
});

// ─── A refused mutation, and one with no clear answer ─────────────────────────

test('Shopify refuses: the edit fails with Shopify\'s words and change.failed hears it', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const hooks = new Hooks({log});
  const heard = [];
  hooks.addAction('change.failed', (ctx, change) => heard.push([change.id, change.status, change.error]));
  const w = worker({hooks});
  const {batch, change} = await priceEdit(1001, 101, '12.00');
  w.shopify.before((label) => (label === 'productVariantsBulkUpdate'
    ? {productVariantsBulkUpdate: {product: null, userErrors: [
      {field: ['variants', '0', 'price'], message: 'Price must be greater than or equal to 0', code: 'GREATER_THAN_OR_EQUAL_TO'},
    ]}}
    : undefined));

  const result = await w.run(batch.id);

  assert.equal(result.failed, 1);
  const failed = await repo().changes.byId(change.id);
  assert.deepEqual([failed.status, failed.error], ['failed', 'Price must be greater than or equal to 0']);
  assert.equal((await repo().batches.byId(batch.id)).status, 'done_with_errors');
  assert.deepEqual(heard, [[change.id, 'failed', 'Price must be greater than or equal to 0']]);
  assert.equal((await repo().variants.byProduct(101))[0].price, '10.00', 'the mirror is untouched');
});

// D-048: an edit left `sending` is settled by reading - it went through, it did
// not, or somebody else changed the field in between.
test('no clear answer: the edit stays sending, the attempt fails, the next one settles it by reading - all three ways', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // [the way, what happened in Shopify, how the edit ends, what the second attempt sends]
  for (const [way, meanwhile, expected, sentAfter] of [
    ['it went through', 'ran', 'applied', []],
    ['it did not', 'did_not_run', 'applied', ['12.00']],
    ['somebody changed the field', 'did_not_run_and_changed', 'conflict', []],
  ]) {
    await repo().changes.table().del();
    const w = worker();
    const {batch, change} = await priceEdit(1001, 101, '12.00');
    let once = false;
    w.shopify.before((label, variables) => {
      if (label !== 'productVariantsBulkUpdate' || once) return undefined;
      once = true;
      if (meanwhile === 'ran') w.shopify.setPrice(1001, variables.variants[0].price);
      if (meanwhile === 'did_not_run_and_changed') w.shopify.setPrice(1001, '11.00');
      throw new OutcomeUnknownError('Admin API returned 502; the request may have run', {status: 502});
    });

    const error = await caughtAsync(() => w.run(batch.id));
    assert.ok(error instanceof WriteOutcomeUnknownError, way);
    assert.equal(await statusOf(change.id), 'sending', way);
    assert.equal((await repo().batches.byId(batch.id)).status, 'running', way);

    const sentBefore = w.shopify.sent.length;
    await w.run(batch.id);
    assert.equal(await statusOf(change.id), expected, way);
    assert.deepEqual(w.shopify.sent.slice(sentBefore).map((s) => s.price), sentAfter, way);
  }
});

// ─── Deferrals ────────────────────────────────────────────────────────────────

test('another batch of the shop holds the write lock: the job comes back in two seconds, nothing touched', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  const {batch, change} = await priceEdit(1001, 101, '12.00');
  const key = keys.lockWrite(config, SHOP_ID);
  const token = await acquireLock(redis, key, 30_000);
  try {
    const job = fakeJob(batch.id);
    const before = Date.now();
    assert.ok((await caughtAsync(() => w.process(job, 'job-token'))) instanceof DelayedError);
    assert.ok(LOCK_RETRY_MS <= 5_000, 'a batch holds the lock about a second: the next one waits seconds, not a minute (I-089)');
    assert.ok(job.delays[0].at >= before + LOCK_RETRY_MS && job.delays[0].at <= Date.now() + LOCK_RETRY_MS);
    assert.equal(await statusOf(change.id), 'pending');
    assert.equal((await repo().batches.byId(batch.id)).status, 'pending');
  } finally {
    await releaseLock(redis, key, token);
  }
});

test('a shop that needs re-authentication: deferred, nothing touched', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker({shop: {...SHOP_ROW, auth_state: 'needs_reauth'}});
  const {batch, change} = await priceEdit(1001, 101, '12.00');
  const job = fakeJob(batch.id);
  const before = Date.now();

  assert.ok((await caughtAsync(() => w.process(job, 'job-token'))) instanceof DelayedError);
  assert.ok(job.delays[0].at >= before + DEFER_MS);
  assert.equal(await statusOf(change.id), 'pending');
});

test('a token that cannot be renewed just now: deferred a minute, and what went to sending settles when the job comes back', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  const {batch, change} = await priceEdit(1001, 101, '12.00');
  let once = false;
  w.shopify.before(() => {
    if (once) return undefined;
    once = true;
    throw new TokenRefreshUnavailableError(SHOP_ID, 'network: ECONNRESET');
  });
  const job = fakeJob(batch.id);
  const before = Date.now();

  assert.ok((await caughtAsync(() => w.process(job, 'job-token'))) instanceof DelayedError);
  assert.ok(job.delays[0].at >= before + REFRESH_RETRY_MS);
  assert.equal(await statusOf(change.id), 'sending');

  await w.run(batch.id);
  assert.equal(await statusOf(change.id), 'applied');
  assert.deepEqual(w.shopify.sent.map((s) => s.price), ['12.00']);
});

test('a shop that is not active: its open edits fail, nothing reaches Shopify', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker({shop: {...SHOP_ROW, status: 'uninstalled'}});
  const {batch, change} = await priceEdit(1001, 101, '12.00');

  const result = await w.run(batch.id);

  assert.deepEqual([result.outcome, result.reason, result.failed], ['ignored', 'shop_not_active', 1]);
  const failed = await repo().changes.byId(change.id);
  assert.deepEqual([failed.status, failed.error], ['failed', 'The shop is not active']);
  assert.equal((await repo().batches.byId(batch.id)).status, 'done_with_errors');
  assert.deepEqual(w.shopify.sent, []);
});

test('a product Shopify no longer has: the edit fails and says so', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  const {batch, change} = await priceEdit(2001, 102, '21.00', {oldValue: '20.00'});
  w.shopify.remove(102);

  await w.run(batch.id);

  const failed = await repo().changes.byId(change.id);
  assert.deepEqual([failed.status, failed.error], ['failed', 'The variant is no longer in Shopify']);
  assert.deepEqual(w.shopify.sent, []);
});

test('an extension action that throws does not stop the write', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const hooks = new Hooks({log});
  hooks.addAction('change.applied', () => {
    throw new Error('broken extension');
  }, 10, 'custom_broken');
  const w = worker({hooks});
  const {batch, change} = await titleEdit(101, 'Still written');

  await w.run(batch.id);

  assert.equal(await statusOf(change.id), 'applied');
});

// ─── The sweep (D-066, item 3) ────────────────────────────────────────────────
//
// On a queue name of its own under the tests' prefix: no worker takes these.

// One job per shop (I-100): the sweep queues the shop's job once, however many
// of its batches are forgotten, and not at all while the shop has a job open.
test('the sweep: a shop with a batch unfinished for over a minute and no open job gets one job; with a job open, none', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const {Queue} = await import('bullmq');
  const queue = new Queue('write-sweep-test', {connection: redis, prefix: config.redis.queuePrefix});
  await queue.obliterate({force: true}).catch(() => {});
  try {
    const young = await titleEdit(101, 'Young');
    const w = worker({queue});
    const sweep = () => w.process(fakeJob(0, {name: WRITE_JOB.SWEEP}), 'job-token');

    // Only a batch under a minute old: not forgotten yet.
    // No shops with reserves from this repository (stage 7, step 3; R-82 a):
    // the sweep's points see only what it is given.
    assert.deepEqual(await sweep(), {outcome: 'swept', shops: 1, requeued: 0, pointsSettled: 0, pointsReleased: 0});

    const forgotten = await priceEdit(1001, 101, '12.00');
    const another = await priceEdit(2002, 102, '31.00', {oldValue: '30.00'});
    const done = await priceEdit(2001, 102, '21.00', {oldValue: '20.00'});
    await repo().changes.markSending(done.change.id);
    await repo().changes.markApplied(done.change.id);
    await repo().batches.settle(done.batch.id);
    const knex = getPool(config, 'default');
    await repo().batches.table()
      .whereIn('id', [forgotten.batch.id, another.batch.id, done.batch.id])
      .update({created_at: knex.raw('NOW(3) - INTERVAL 2 MINUTE')});

    assert.deepEqual(await sweep(), {outcome: 'swept', shops: 1, requeued: 1, pointsSettled: 0, pointsReleased: 0}, 'one job for two forgotten batches');
    const jobs = await queue.getJobs(['waiting']);
    assert.equal(jobs.length, 1);
    assert.equal(Number(jobs[0].data.batchId), Number(forgotten.batch.id), 'named after the oldest');
    assert.equal(await queue.getDeduplicationJobId(writeDeduplicationId(SHOP_ID)), jobs[0].id);

    // The shop has its job: the next sweep adds nothing, and neither does an
    // edit made meanwhile - the waiting job will find its batch.
    assert.equal((await sweep()).requeued, 0);
    await enqueueWrite(config, {shopId: SHOP_ID, shopDomain: SHOP_ROW.shop_domain, batchId: Number(young.batch.id)}, queue);
    assert.equal((await queue.getJobs(['waiting'])).length, 1, 'still the one job');
  } finally {
    await queue.obliterate({force: true}).catch(() => {});
    await queue.close();
  }
});

// Stage 5: the queue of mass operations moves with the sweep too - an
// operation left waiting, or a start cut off, is started (step 3) - and a
// running one with rows to send and no job open gets the shop's job, whatever
// the age of its rows (step 4). With the job open, no second one.
test('the sweep moves the queue of mass operations, and queues the shop\'s job for a running one that has none', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const {Queue} = await import('bullmq');
  const queue = new Queue('write-sweep-operations-test', {connection: redis, prefix: config.redis.queuePrefix});
  await queue.obliterate({force: true}).catch(() => {});
  try {
    const draftId = await repo().drafts.start({toolId: 'catalog.bulk.edit', actor: 'staff-ops', field: 'price', action: 'set', params: {amount: '5'}, selection: {kind: 'ids'}});
    await repo().drafts.addItems(draftId, 0, [{productId: 101, variantId: 1001, outcome: 'change', oldValue: '10.0000', newValue: '5.00'}]);
    await repo().drafts.finish(draftId, {products: 1, productsChanging: 1, items: 1, change: 1, same: 0, invalid: 0, reasons: {}});
    const {batchId} = await repo().operations.enqueue({draftId, actor: 'staff-ops', toolId: 'catalog.bulk.edit'});

    const w = worker({queue});
    const swept = await w.process(fakeJob(0, {name: WRITE_JOB.SWEEP}), 'job-token');
    assert.equal(swept.requeued, 1, 'the running operation gets its job');
    assert.equal((await repo().operations.byId(batchId)).status, 'running');
    assert.deepEqual((await repo().changes.byBatch(batchId)).map((row) => [row.entity_id, row.status]), [[1001, 'pending']]);
    const jobs = await queue.getJobs(['waiting']);
    assert.equal(jobs.length, 1);
    assert.equal(Number(jobs[0].data.batchId), batchId, 'named after the operation');
    // The job is open: the next sweep queues no second one, and starts nothing twice.
    assert.equal((await w.process(fakeJob(0, {name: WRITE_JOB.SWEEP}), 'job-token')).requeued, 0);
    assert.equal((await repo().changes.byBatch(batchId)).length, 1);
    assert.equal((await queue.getJobs(['waiting'])).length, 1);
  } finally {
    await queue.obliterate({force: true}).catch(() => {});
    await queue.close();
  }
});

// ─── Mass operations: portions (stage 5, step 4; D-094) ──────────────────────

// Products 301..306, one variant each at 10.00, for operations of several
// portions.
const MORE = Array.from({length: 6}, (_, i) => [301 + i, `Product ${301 + i}`, [[3101 + i, '10.00']]]);
const withMore = async () => {
  await repo().mirror.writeProducts(groupsFor(MORE), {complete: true});
  return fakeShopifyWrites({shopId: SHOP_ID, catalogue: [...CATALOGUE, ...MORE]});
};
const variantOf = (productId) => (productId === 101 ? 1001 : productId >= 301 ? productId + 2800 : null);

// A confirmed mass operation of `field`, queued and started as the web does it
// (api-operations.js): a draft of `items` - [product, variant or null, was,
// will be] - into the queue, then the queue moved. Its id.
async function startOperation(items, {field = 'price', actor = 'staff-ops'} = {}) {
  const r = repo();
  const draftId = await r.drafts.start({toolId: 'catalog.bulk.edit', actor, field, action: 'set', params: {amount: '1'}, selection: {kind: 'ids'}});
  await r.drafts.addItems(draftId, 0, items.map(([productId, variantId, oldValue, newValue]) => ({productId, variantId, outcome: 'change', oldValue, newValue})));
  const products = new Set(items.map(([productId]) => productId)).size;
  await r.drafts.finish(draftId, {products, productsChanging: products, items: items.length, change: items.length, same: 0, invalid: 0, reasons: {}});
  const queued = await r.operations.enqueue({draftId, actor, toolId: 'catalog.bulk.edit'});
  assert.ok(queued.batchId, `queued: ${JSON.stringify(queued)}`);
  await dispatch({ctx: ctxFor(actor), redis, config, log});
  return queued.batchId;
}

const rowsOf = async (batchId) => (await repo().changes.byBatch(batchId)).map((row) => [row.entity_id, row.status]);
const operationJob = () => fakeJob(0);

test('an operation on prices: one portion - one read, one light mutation a product - every row applied and stamped, the mirror from the answers, done', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const followUps = [];
  const w = worker({enqueue: async (_config, job) => followUps.push(job)});
  const batchId = await startOperation([[101, 1001, '10.00', '11.00'], [102, 2001, '20.00', '22.00'], [102, 2002, '30.00', '33.00']]);

  const result = await w.process(operationJob(), 'job-token');

  assert.deepEqual(w.shopify.requests.map((r) => r.label), ['writeCheck', 'productVariantsBulkUpdateLight', 'productVariantsBulkUpdateLight']);
  assert.deepEqual(w.shopify.sent, [
    {label: 'productVariantsBulkUpdateLight', variantId: 1001, price: '11.00'},
    {label: 'productVariantsBulkUpdateLight', variantId: 2001, price: '22.00'},
    {label: 'productVariantsBulkUpdateLight', variantId: 2002, price: '33.00'},
  ]);
  const rows = await repo().changes.byBatch(batchId);
  assert.deepEqual(rows.map((row) => row.status), ['applied', 'applied', 'applied']);
  assert.ok(rows.every((row) => row.remote_applied_at !== null), 'written by us, stamped with the answer\'s time');

  const variants = await repo().variants.byProduct(102);
  assert.deepEqual(variants.map((v) => [Number(v.id), v.price]), [[2001, '22.00'], [2002, '33.00']]);
  const product = await repo().products.byId(102);
  assert.deepEqual([product.price_min, product.price_max], ['22.00', '33.00'], 'the range from the new prices');
  assert.equal((await repo().variants.byProduct(101))[0].price, '11.00');

  const operation = await repo().operations.byId(batchId);
  assert.deepEqual([operation.status, Number(operation.products_applied), Number(operation.applied)], ['done', 2, 3]);
  assert.equal(result.applied, 3);
  assert.deepEqual(followUps, [], 'nothing left: no follow-up');
});

// D-094 item2: the light answer carries every field the operation writes, the
// set from the registry of fields - not only the price.
test('an operation on titles: the light answer carries the title, asked for by the registry, and the mirror takes it', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker({enqueue: async () => {}});
  const batchId = await startOperation([[101, null, 'Product 101', 'Renamed 101'], [102, null, 'Product 102', 'Renamed 102']], {field: 'title'});

  await w.process(operationJob(), 'job-token');

  const mutations = w.shopify.requests.filter((r) => r.label === 'productUpdateLight');
  assert.equal(mutations.length, 2);
  assert.match(mutations[0].query, /product \{\n\s+id\n\s+updatedAt\n\s+title\n\s+\}/, 'the title is asked for');
  assert.deepEqual(w.shopify.sent.map((s) => [s.productId, s.title]), [[101, 'Renamed 101'], [102, 'Renamed 102']]);
  assert.deepEqual((await rowsOf(batchId)).map(([, status]) => status), ['applied', 'applied']);
  const product = await repo().products.byId(102);
  assert.equal(product.title, 'Renamed 102', 'the mirror took the title from the answer');
  assert.ok(product.updated_at_remote instanceof Date);
  assert.equal((await repo().operations.byId(batchId)).status, 'done');
});

test('what Shopify holds decides each row: another value - a conflict, nothing sent; the new one already - applied, not counted; gone - failed', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const shopify = await withMore();
  const w = worker({shopify, enqueue: async () => {}});
  const batchId = await startOperation([
    [101, 1001, '10.00', '11.00'],
    [301, 3101, '10.00', '12.00'],
    [302, 3102, '10.00', '13.00'],
    [303, 3103, '10.00', '14.00'],
  ]);
  shopify.setPrice(1001, '15.00');
  shopify.setPrice(3101, '12.00');
  shopify.remove(302);

  await w.process(operationJob(), 'job-token');

  assert.deepEqual(shopify.sent.map((s) => [s.variantId, s.price]), [[3103, '14.00']], 'only the one that holds what it expects');
  const rows = new Map((await repo().changes.byBatch(batchId)).map((row) => [row.entity_id, row]));
  assert.deepEqual([rows.get(1001).status, rows.get(1001).remote_value_at_conflict], ['conflict', '15.00']);
  assert.deepEqual([rows.get(3101).status, rows.get(3101).remote_applied_at], ['applied', null]);
  assert.deepEqual([rows.get(3102).status, rows.get(3102).error], ['failed', 'The variant is no longer in Shopify']);
  assert.equal(rows.get(3103).status, 'applied');
  const operation = await repo().operations.byId(batchId);
  assert.deepEqual([operation.status, Number(operation.products_applied)], ['done_with_errors', 1]);
});

// Stage 5, step 5 (D-071 item5): the conflict is the operation's discrepancy
// before the write, and an operation that ends with one holds the queue.
test('a row that finds another value is a discrepancy before the write; the operation ends holding the queue, and the next waits for "continue"', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const shopify = await withMore();
  const w = worker({shopify, enqueue: async () => {}});
  const first = await startOperation([[101, 1001, '10.00', '11.00'], [303, 3103, '10.00', '14.00']]);
  const second = await startOperation([[301, 3101, '10.00', '12.00']], {actor: 'staff-other'});
  assert.equal((await repo().operations.byId(second)).status, 'queued');
  shopify.setPrice(1001, '15.00');

  await w.process(operationJob(), 'job-token');

  const [found] = (await repo().discrepancies.ofOperation(first)).rows;
  assert.deepEqual([found.source, found.variant_id, found.our_value, found.their_value], ['before_write', 1001, '10.00', '15.00']);
  assert.deepEqual((await repo().events.byKey(`operation:${first}:discrepancies`)).data, {batchId: first, values: 1, before: 1, after: 0});
  assert.equal((await repo().operations.byId(first)).status, 'done_with_errors');
  assert.deepEqual((await repo().operations.held()).map((held) => held.id), [first]);
  assert.equal((await repo().operations.byId(second)).status, 'queued', 'the queue is held');

  assert.equal(await repo().operations.releaseHold(first, 'staff-other'), 1);
  await dispatch({ctx: ctxFor('staff-other'), redis, config, log});
  assert.equal((await repo().operations.byId(second)).status, 'running');
});

// Stage 5, step 6 (D-101 item5): the rollback of an operation, confirmed and
// started as the web does it (api-operations.js) - its preview frozen into a
// draft of the rollback tool, into the queue, the queue moved. Its id.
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

// ─── D-127: a rollback always puts back the operation's "before" ─────────────
//
// Rostislav's rule (17.10): for every product and field the operation wrote,
// whatever was changed since - in the admin, by another app, by another
// operation - with no check of "changed after" and no conflict. Each test runs
// the real path: the operation confirmed and written by the worker, the
// rollback's preview frozen into its draft, confirmed, started, written by the
// worker against the fake Shopify.

// Ten products, one variant each at 10.00 (D-127 item4: "A(10)").
const TEN = Array.from({length: 10}, (_, i) => [401 + i, `Product ${401 + i}`, [[4101 + i, '10.00']]]);
const TEN_VARIANTS = TEN.map(([, , [[variantId]]]) => variantId);
const withTen = async () => {
  await repo().mirror.writeProducts(groupsFor(TEN), {complete: true});
  return fakeShopifyWrites({shopId: SHOP_ID, catalogue: [...CATALOGUE, ...TEN]});
};
// An operation on `variants` of TEN: from `was` to `will`.
const tenItems = (variants, was, will) => variants.map((variantId) => [variantId - 3700, variantId, was, will]);
// The worker until the queue is empty - each operation, each portion.
async function drain(w) {
  for (let turn = 0; turn < 20; turn += 1) {
    if (!(await repo().operations.running())) return;
    await w.process(operationJob(), 'job-token');
  }
  assert.fail('the queue did not empty in 20 turns');
}
const pricesOf = (shopify, variants) => variants.map((variantId) => shopify.priceOf(variantId));

test('D-127 (a): A(10) -> B(5) -> rollback B -> rollback A: all ten at their prices before A', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const shopify = await withTen();
  const w = worker({shopify, enqueue: async () => {}});
  const a = await startOperation(tenItems(TEN_VARIANTS, '10.00', '11.00'));
  await drain(w);
  const b = await startOperation(tenItems(TEN_VARIANTS.slice(0, 5), '11.00', '12.00'));
  await drain(w);
  assert.deepEqual(pricesOf(shopify, TEN_VARIANTS), [...Array(5).fill('12.00'), ...Array(5).fill('11.00')]);

  const rollbackB = await startRollback(b);
  await drain(w);
  assert.deepEqual(pricesOf(shopify, TEN_VARIANTS), Array(10).fill('11.00'), 'B rolled back: A\'s prices');
  const rollbackA = await startRollback(a);
  await drain(w);

  assert.deepEqual(pricesOf(shopify, TEN_VARIANTS), Array(10).fill('10.00'), 'all ten as before A');
  for (const id of [rollbackB, rollbackA]) {
    const rollback = await repo().operations.byId(id);
    assert.equal(rollback.status, 'done', `rollback ${id}`);
    assert.deepEqual((await repo().discrepancies.ofOperation(id)).rows, []);
  }
  assert.deepEqual((await repo().changes.byBatch(rollbackA)).map((row) => row.status), Array(10).fill('applied'), 'nothing left alone');
  assert.equal(Number((await repo().operations.byId(rollbackA)).products_applied), 10);
});

test('D-127 (b): A(10) -> B(5) -> rollback A: all ten at A\'s "before" - B\'s values written over', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const shopify = await withTen();
  const w = worker({shopify, enqueue: async () => {}});
  const a = await startOperation(tenItems(TEN_VARIANTS, '10.00', '11.00'));
  await drain(w);
  await startOperation(tenItems(TEN_VARIANTS.slice(0, 5), '11.00', '12.00'));
  await drain(w);

  const rollbackA = await startRollback(a);
  await drain(w);

  assert.deepEqual(pricesOf(shopify, TEN_VARIANTS), Array(10).fill('10.00'));
  const rows = await repo().changes.byBatch(rollbackA);
  assert.deepEqual(rows.map((row) => [row.entity_id, row.status, row.old_value, row.new_value]),
    TEN_VARIANTS.map((variantId, i) => [variantId, 'applied', i < 5 ? '12.00' : '11.00', '10.00']), 'the history says what was written over');
  assert.equal((await repo().operations.byId(rollbackA)).status, 'done');
});

test('D-127 (c): an edit in the admin after A - heard by the mirror or not yet - is written over by rollback A; no conflict, no discrepancy before the write, the queue goes on', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const shopify = await withTen();
  const w = worker({shopify, enqueue: async () => {}});
  const [heard, unheard, ours] = TEN_VARIANTS;
  const a = await startOperation(tenItems([heard, unheard, ours], '10.00', '11.00'));
  await drain(w);
  // In the admin, after A: one whose webhook came (the mirror has it), one whose did not.
  shopify.setPrice(heard, '15.00');
  await repo().raw('variants').where({id: heard}).update({price: '15.00'});
  shopify.setPrice(unheard, '16.00');
  const sentBefore = shopify.sent.length;

  const rollbackA = await startRollback(a);
  await drain(w);

  assert.deepEqual(shopify.sent.slice(sentBefore).map((s) => [s.variantId, s.price]), [[heard, '10.00'], [unheard, '10.00'], [ours, '10.00']]);
  const rows = new Map((await repo().changes.byBatch(rollbackA)).map((row) => [row.entity_id, row]));
  // (d) the one the mirror had not heard of: its old value is what Shopify held at the write.
  assert.deepEqual([heard, unheard, ours].map((id) => [rows.get(id).status, rows.get(id).old_value, rows.get(id).remote_value_at_conflict]),
    [['applied', '15.00', null], ['applied', '16.00', null], ['applied', '11.00', null]]);
  const rollback = await repo().operations.byId(rollbackA);
  assert.deepEqual([rollback.status, rollback.queue_held_at], ['done', null]);
  assert.deepEqual((await repo().discrepancies.ofOperation(rollbackA)).rows, []);
  assert.deepEqual(await repo().operations.held(), []);
  assert.equal((await repo().variants.byProduct(unheard - 3700))[0].price, '10.00', 'the mirror from the answer');
});

test('D-127 (e): "same" gets a row too - Shopify already as before: applied, nothing sent, not counted; Shopify not (a mirror behind it): written', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const shopify = await withTen();
  const w = worker({shopify, enqueue: async () => {}});
  const [back, behind, returns] = TEN_VARIANTS;
  const a = await startOperation(tenItems([back, behind, returns], '10.00', '11.00'));
  await drain(w);
  // In the admin: `back` set to 10.00 again, heard; `behind` - the mirror says 10.00, Shopify 13.00.
  shopify.setPrice(back, '10.00');
  await repo().raw('variants').where({id: back}).update({price: '10.00'});
  shopify.setPrice(behind, '13.00');
  await repo().raw('variants').where({id: behind}).update({price: '10.00'});
  const sentBefore = shopify.sent.length;

  const rollbackA = await startRollback(a);
  const queued = await repo().operations.byId(rollbackA);
  assert.deepEqual([Number(queued.total), Number(queued.products_total)], [3, 1], 'three rows; one product returns by the mirror - the number confirmed');
  await drain(w);

  assert.deepEqual(shopify.sent.slice(sentBefore).map((s) => [s.variantId, s.price]), [[behind, '10.00'], [returns, '10.00']]);
  const rows = new Map((await repo().changes.byBatch(rollbackA)).map((row) => [row.entity_id, row]));
  assert.deepEqual([rows.get(back).status, rows.get(back).remote_applied_at], ['applied', null], 'nothing sent, not written by us');
  assert.deepEqual([rows.get(behind).status, rows.get(behind).old_value], ['applied', '13.00']);
  assert.ok(rows.get(behind).remote_applied_at);
  const rollback = await repo().operations.byId(rollbackA);
  // R-178 a: the rare "2 of 1" - a product the mirror held as before, written after all.
  assert.deepEqual([rollback.status, Number(rollback.products_applied), Number(rollback.products_total)], ['done', 2, 1]);
  assert.deepEqual(pricesOf(shopify, [back, behind, returns]), ['10.00', '10.00', '10.00']);
});

test('D-127 (f): a product gone from Shopify after the preview - its row fails, the rest are written', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const shopify = await withTen();
  const w = worker({shopify, enqueue: async () => {}});
  const [gone, stays] = TEN_VARIANTS;
  const a = await startOperation(tenItems([gone, stays], '10.00', '11.00'));
  await drain(w);
  const rollbackA = await startRollback(a);
  shopify.remove(gone - 3700);
  await drain(w);

  const rows = new Map((await repo().changes.byBatch(rollbackA)).map((row) => [row.entity_id, row]));
  assert.deepEqual([rows.get(gone).status, rows.get(gone).error], ['failed', 'The variant is no longer in Shopify']);
  assert.equal(rows.get(stays).status, 'applied');
  assert.equal((await repo().operations.byId(rollbackA)).status, 'done_with_errors');
});

test('D-127 (g): an edit of a cell waiting at the rollback\'s start is replaced by its row (D-064), its batch settled; an edit after the rollback\'s row replaces it in turn - and does not trip the journal', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const shopify = await withTen();
  const w = worker({shopify, enqueue: async () => {}});
  const [cell, other] = TEN_VARIANTS;
  const a = await startOperation(tenItems([cell, other], '10.00', '11.00'));
  await drain(w);
  const waiting = await priceEdit(cell, cell - 3700, '19.00', {oldValue: '11.00'});
  assert.equal(await statusOf(waiting.change.id), 'pending');

  const rollbackA = await startRollback(a);
  const replaced = await repo().changes.byId(waiting.change.id);
  const rows = new Map((await repo().changes.byBatch(rollbackA)).map((row) => [row.entity_id, row]));
  assert.deepEqual([replaced.status, replaced.replaced_by], ['discarded', rows.get(cell).id], 'the waiting edit is replaced by the rollback\'s row');
  assert.equal((await repo().batches.byId(waiting.batch.id)).status, 'cancelled', 'its batch settled');
  assert.deepEqual([rows.get(cell).status, rows.get(cell).old_value, rows.get(cell).after_id], ['pending', '11.00', null], 'on the replaced one\'s base');

  // An edit of the cell after the rollback's row: last wins (D-064).
  const later = await priceEdit(cell, cell - 3700, '21.00', {oldValue: '11.00'});
  const rollbackRow = await repo().changes.byId(rows.get(cell).id);
  assert.deepEqual([rollbackRow.status, rollbackRow.replaced_by], ['discarded', later.change.id]);
  const another = await priceEdit(cell, cell - 3700, '22.00', {oldValue: '11.00'});
  assert.equal((await repo().changes.byId(later.change.id)).replaced_by, another.change.id, 'the journal holds: one waiting at a time');

  await drain(w);
  await w.run(another.batch.id);
  assert.deepEqual(pricesOf(shopify, [cell, other]), ['22.00', '10.00']);
  const report = await repo().operations.items(rollbackA, {status: 'replaced', page: 1, perPage: 10});
  assert.deepEqual(report.rows.map((row) => Number(row.entity_id ?? row.variant_id)), [cell], 'the details: "Replaced by a later edit"');
});

test('D-127 (h): an edit of a cell being sent at the rollback\'s start - the rollback\'s row waits behind it and writes after', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const shopify = await withTen();
  const w = worker({shopify, enqueue: async () => {}});
  const [cell] = TEN_VARIANTS;
  const a = await startOperation(tenItems([cell], '10.00', '11.00'));
  await drain(w);
  const sending = await priceEdit(cell, cell - 3700, '19.00', {oldValue: '11.00'});
  assert.equal(await repo().changes.markSending(sending.change.id), true);

  const rollbackA = await startRollback(a);
  const [row] = await repo().changes.byBatch(rollbackA);
  assert.deepEqual([row.status, row.after_id], ['pending', sending.change.id]);
  const sentBefore = shopify.sent.length;
  // The edit's own turn; the same turn writes the running rollback's portion after it.
  await w.run(sending.batch.id);
  await drain(w);
  assert.deepEqual(shopify.sent.slice(sentBefore).map((s) => [s.variantId, s.price]), [[cell, '19.00'], [cell, '10.00']], 'the edit ahead first, the rollback after it');
  assert.equal(shopify.priceOf(cell), '10.00');
  assert.deepEqual([(await repo().changes.byId(row.id)).status, (await repo().changes.byId(row.id)).old_value], ['applied', '19.00']);
});

test('D-127 (i): the right to roll back taken away - a row left sending by a lost answer is not sent over another value', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const shopify = await withTen();
  const w = worker({shopify, enqueue: async () => {}});
  const [cell] = TEN_VARIANTS;
  const a = await startOperation(tenItems([cell], '10.00', '11.00'));
  await drain(w);
  const rollbackA = await startRollback(a);
  // Its row went out and the answer was lost: left `sending`.
  const [row] = await repo().changes.byBatch(rollbackA);
  assert.equal(await repo().changes.markSending(row.id), true);
  shopify.setPrice(cell, '15.00');
  await repo().batches.table().where({id: rollbackA}).update({tool_id: 'catalog.not_there'});
  const sentBefore = shopify.sent.length;

  await w.process(operationJob(), 'job-token');

  assert.equal(shopify.sent.length, sentBefore, 'nothing sent');
  assert.equal(shopify.priceOf(cell), '15.00');
  const after = await repo().changes.byId(row.id);
  assert.equal(after.status, 'failed');
  assert.match(after.error, /^Not allowed: /);
});

// A portion is what fits into a turn at the operation's pace: at 10 products
// a second (Standard, 10 points each) a turn of 200 ms is 2 products.
test('an operation longer than a portion: the job writes a portion and goes to the end of the queue; the follow-up writes the rest', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const shopify = await withMore();
  const followUps = [];
  const w = worker({shopify, drainQuotaMs: 200, enqueue: async (_config, job) => followUps.push(job)});
  const batchId = await startOperation([301, 302, 303].map((p) => [p, variantOf(p), '10.00', '20.00']));

  await w.process(operationJob(), 'job-token');
  assert.deepEqual(await rowsOf(batchId), [[3101, 'applied'], [3102, 'applied'], [3103, 'pending']]);
  assert.deepEqual(followUps, [{shopId: SHOP_ID, shopDomain: SHOP_ROW.shop_domain}], 'the end of the queue');
  assert.equal((await repo().operations.byId(batchId)).status, 'running');

  await w.process(operationJob(), 'job-token');
  assert.deepEqual(await rowsOf(batchId), [[3101, 'applied'], [3102, 'applied'], [3103, 'applied']]);
  assert.equal(followUps.length, 1, 'nothing left: no second follow-up');
  assert.equal((await repo().operations.byId(batchId)).status, 'done');
  assert.equal(shopify.requests.filter((r) => r.label === 'writeCheck').length, 2, 'one read a portion');
});

// D-064 and the plan of step 4: an edit of a cell made while a portion is
// written waits for that portion only - the follow-up takes it before the next
// one. An edit of a row still waiting replaces it: the operation does not
// send that row.
test('edits of cells during an operation: one waits for the portion under way only; one of a row not sent yet replaces that row', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const shopify = await withMore();
  // Time stands still: each turn ends after its portion, never at the quota of
  // time - a loaded machine reached 200 ms after one batch (06.10, 16:38).
  const w = worker({shopify, drainQuotaMs: 200, clock: () => 0, enqueue: async () => {}});
  const batchId = await startOperation([301, 302, 303, 304].map((p) => [p, variantOf(p), '10.00', '20.00']));
  let made = null;
  shopify.before(async (label) => {
    if (label !== 'productVariantsBulkUpdateLight' || made) return undefined;
    made = {
      other: await titleEdit(101, 'Typed meanwhile'),
      replacing: await priceEdit(3104, 304, '44.00', {oldValue: '10.00'}),
    };
    return undefined;
  });

  await w.process(operationJob(), 'job-token');
  await w.process(operationJob(), 'job-token');

  assert.deepEqual(
    shopify.sent.map((s) => s.title ?? `${s.variantId}=${s.price}`),
    ['3101=20.00', '3102=20.00', 'Typed meanwhile', '3104=44.00', '3103=20.00'],
    'the portion under way, then the edits of cells, then the next portion'
  );
  const rows = new Map((await repo().changes.byBatch(batchId)).map((row) => [row.entity_id, row]));
  assert.deepEqual([rows.get(3104).status, rows.get(3104).replaced_by], ['discarded', made.replacing.change.id]);
  assert.equal(rows.get(3103).status, 'applied');
  assert.equal(await statusOf(made.other.change.id), 'applied');
  assert.equal((await repo().operations.byId(batchId)).status, 'done', 'a replaced row is not an error');
});

// The acceptance of stage 5, item 2, its second half (D-071 item4, D-064): an
// edit of a cell whose value the operation is sending right now goes behind
// that row - after_id - and out after it; Shopify is left with the edit's
// value, typed later.
test('acceptance 2: an edit of a value whose operation row is sending goes behind it and out after it', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const shopify = await withMore();
  const w = worker({shopify, drainQuotaMs: 200, enqueue: async () => {}});
  const batchId = await startOperation([301, 302, 303].map((p) => [p, variantOf(p), '10.00', '20.00']));
  let behind = null;
  shopify.before(async (label) => {
    if (label !== 'productVariantsBulkUpdateLight' || behind) return undefined;
    behind = await priceEdit(3101, 301, '55.00', {oldValue: '20.00'});
    return undefined;
  });

  await w.process(operationJob(), 'job-token');
  await w.process(operationJob(), 'job-token');

  const rows = new Map((await repo().changes.byBatch(batchId)).map((row) => [row.entity_id, row]));
  const edit = await repo().changes.byId(behind.change.id);
  assert.equal(edit.after_id, rows.get(3101).id, 'behind the row on its way');
  assert.deepEqual([rows.get(3101).status, edit.status], ['applied', 'applied']);
  const sent = shopify.sent.map((s) => `${s.variantId}=${s.price}`);
  assert.ok(sent.indexOf('3101=20.00') < sent.indexOf('3101=55.00'), sent.join(' '));
  assert.equal((await repo().variants.byProduct(301))[0].price, '55.00', 'the later value is the last word');
  assert.equal((await repo().operations.byId(batchId)).status, 'done');
});

// The acceptance of stage 5, item 7 (D-071 item4): an edit of another field of
// a product in the selection does not wait for the operation - it goes out
// after the portion under way, before the next one; the operation's row of
// that product is not touched.
test('acceptance 7: an edit of another field of a product in the selection does not wait for the operation', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const shopify = await withMore();
  const w = worker({shopify, drainQuotaMs: 200, enqueue: async () => {}});
  const batchId = await startOperation([301, 302, 303, 304].map((p) => [p, variantOf(p), '10.00', '20.00']));
  let title = null;
  shopify.before(async (label) => {
    if (label !== 'productVariantsBulkUpdateLight' || title) return undefined;
    title = await titleEdit(303, 'Retitled meanwhile');
    return undefined;
  });

  await w.process(operationJob(), 'job-token');
  await w.process(operationJob(), 'job-token');

  assert.deepEqual(
    shopify.sent.map((s) => s.title ?? `${s.variantId}=${s.price}`),
    ['3101=20.00', '3102=20.00', 'Retitled meanwhile', '3103=20.00', '3104=20.00'],
    'after the portion under way, before the one with its own product'
  );
  assert.equal(await statusOf(title.change.id), 'applied');
  const rows = new Map((await repo().changes.byBatch(batchId)).map((row) => [row.entity_id, row]));
  assert.deepEqual([rows.get(3103).status, rows.get(3103).replaced_by], ['applied', null], 'its price is the operation\'s to write');
  assert.equal((await repo().products.byId(303)).title, 'Retitled meanwhile');
});

// The acceptance of stage 5, item 1 (D-071 item3, D-097): the second operation,
// another person's, waits as #2 and starts when the first ends done - not only
// after a stop or "Continue the queue"; the job comes back for it.
test('acceptance 1: the operation queued second starts when the first ends done, and the job writes it', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const shopify = await withMore();
  const followUps = [];
  const w = worker({shopify, enqueue: async (_config, job) => followUps.push(job)});
  const first = await startOperation([[301, variantOf(301), '10.00', '20.00']]);
  const second = await startOperation([[302, variantOf(302), '10.00', '30.00']], {actor: 'staff-b'});
  const active = await repo().operations.active();
  assert.deepEqual(active.map((operation) => [operation.id, operation.status]), [[first, 'running'], [second, 'queued']], 'the second is #2');

  await w.process(operationJob(), 'job-token');

  assert.equal((await repo().operations.byId(first)).status, 'done');
  assert.equal((await repo().operations.byId(second)).status, 'running', 'the queue moved on at the end');
  assert.equal(followUps.length, 1, 'the job comes back for it');

  await w.process(operationJob(), 'job-token');
  assert.deepEqual(await rowsOf(second), [[3102, 'applied']]);
  assert.equal((await repo().operations.byId(second)).status, 'done');
  assert.deepEqual(shopify.sent.map((s) => `${s.variantId}=${s.price}`), ['3101=20.00', '3102=30.00']);
});

// D-097 item4: a stop asked while a portion is under way - what is sending
// finishes (D-048), the rows not sent are not sent, and the operation ends
// stopped; the next one in the queue starts, and the job comes back for it.
test('a stop during a portion: the portion finishes, the rest is not sent, the operation ends stopped; the next one starts', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const shopify = await withMore();
  const followUps = [];
  const w = worker({shopify, drainQuotaMs: 200, enqueue: async (_config, job) => followUps.push(job)});
  const first = await startOperation([301, 302, 303, 304].map((p) => [p, variantOf(p), '10.00', '20.00']));
  const second = await startOperation([[305, variantOf(305), '10.00', '50.00']], {actor: 'staff-b'});
  assert.equal((await repo().operations.byId(second)).status, 'queued');
  let stopped = null;
  shopify.before(async (label) => {
    if (label !== 'productVariantsBulkUpdateLight' || stopped) return undefined;
    stopped = await stopOperation({ctx: ctxFor('staff-b'), redis, config, log, batchId: first, actor: 'staff-b'});
    return undefined;
  });

  await w.process(operationJob(), 'job-token');

  assert.deepEqual(stopped, {stopped: 'running', started: []}, 'the web could not end it: two rows were on their way');
  assert.deepEqual(await rowsOf(first), [[3101, 'applied'], [3102, 'applied'], [3103, 'discarded'], [3104, 'discarded']]);
  const operation = await repo().operations.byId(first);
  assert.deepEqual([operation.status, operation.stopped_by, Number(operation.products_applied)], ['cancelled', 'staff-b', 2]);
  assert.equal((await repo().operations.byId(second)).status, 'running', 'the queue moved on');
  assert.equal(followUps.length, 1, 'the job comes back for the next one');

  await w.process(operationJob(), 'job-token');
  assert.deepEqual(await rowsOf(second), [[3105, 'applied']]);
  assert.deepEqual(shopify.sent.map((s) => `${s.variantId}=${s.price}`), ['3101=20.00', '3102=20.00', '3105=50.00']);
});

test('an operation whose answer may or may not have run: the row stays sending, the attempt fails, the next one reads it - written, stamped', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker({enqueue: async () => {}});
  const batchId = await startOperation([[101, 1001, '10.00', '11.00'], [102, 2001, '20.00', '22.00']]);
  let once = false;
  w.shopify.before((label, variables) => {
    if (label !== 'productVariantsBulkUpdateLight' || once) return undefined;
    once = true;
    // It went through, and the answer was lost.
    w.shopify.execute(label, variables);
    throw new OutcomeUnknownError('Admin API returned 502; the request may have run', {status: 502});
  });

  const error = await caughtAsync(() => w.process(operationJob(), 'job-token'));
  assert.ok(error instanceof WriteOutcomeUnknownError);
  assert.deepEqual(await rowsOf(batchId), [[1001, 'sending'], [2001, 'applied']]);

  const sentBefore = w.shopify.sent.length;
  await w.process(operationJob(), 'job-token');
  const row = (await repo().changes.byBatch(batchId))[0];
  assert.equal(row.status, 'applied');
  assert.notEqual(row.remote_applied_at, null, 'written by us: stamped by the read (Q-045)');
  assert.equal(w.shopify.sent.length, sentBefore, 'not sent again');
  assert.equal((await repo().operations.byId(batchId)).status, 'done');
});

// The worker's own check of the stop, before each portion: a stop marked in
// the database whose rows were not discarded yet - the web's request cut off
// between the two - sends nothing more either.
test('a stop marked but its rows not discarded yet: the next portion discards them and sends nothing', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker({enqueue: async () => {}});
  const batchId = await startOperation([[101, 1001, '10.00', '11.00'], [102, 2001, '20.00', '22.00']]);
  assert.deepEqual(await repo().operations.requestStop(batchId, 'staff-b'), {status: 'running'});

  await w.process(operationJob(), 'job-token');

  assert.deepEqual(w.shopify.requests, [], 'nothing read, nothing sent');
  assert.deepEqual(await rowsOf(batchId), [[1001, 'discarded'], [2001, 'discarded']]);
  assert.equal((await repo().operations.byId(batchId)).status, 'cancelled');
});

// A stop landing between the portion's read of its rows and their move to
// `sending`: the rows it discarded stay discarded and are not sent.
test('rows a stop discards just before the portion moves them to sending are not sent', async (t) => {
  if (!reachable) return t.skip(SKIP);
  let batchId = null;
  const w = worker({
    enqueue: async () => {},
    createContext: (cfg, shop, options) => {
      const ctx = createTenantContext(cfg, shop, options);
      const moveToSending = ctx.repo.changes.markSendingMany;
      ctx.repo.changes.markSendingMany = async (ids) => {
        await stopOperation({ctx: ctxFor('staff-b'), redis, config, log, batchId, actor: 'staff-b'});
        return moveToSending(ids);
      };
      return ctx;
    },
  });
  batchId = await startOperation([[101, 1001, '10.00', '11.00'], [102, 2001, '20.00', '22.00']]);

  await w.process(operationJob(), 'job-token');

  assert.deepEqual(w.shopify.sent, []);
  assert.deepEqual(await rowsOf(batchId), [[1001, 'discarded'], [2001, 'discarded']]);
  assert.equal((await repo().operations.byId(batchId)).status, 'cancelled');
});

// D-048 in portions: a row sent with no clear answer is the first thing the
// retry settles - the next portion starts no later than it, not after it.
test('a row with no clear answer is settled by the very next portion, before rows after it are sent', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const shopify = await withMore();
  const w = worker({shopify, drainQuotaMs: 200, enqueue: async () => {}});
  const batchId = await startOperation([301, 302, 303, 304].map((p) => [p, variantOf(p), '10.00', '20.00']));
  let once = false;
  shopify.before((label, variables) => {
    if (label !== 'productVariantsBulkUpdateLight' || once) return undefined;
    once = true;
    shopify.execute(label, variables);
    throw new OutcomeUnknownError('Admin API request got no response (ECONNRESET: reset); it may have run', {status: 0});
  });

  assert.ok((await caughtAsync(() => w.process(operationJob(), 'job-token'))) instanceof WriteOutcomeUnknownError);
  assert.deepEqual(await rowsOf(batchId), [[3101, 'sending'], [3102, 'applied'], [3103, 'pending'], [3104, 'pending']]);

  await w.process(operationJob(), 'job-token');
  assert.deepEqual(await rowsOf(batchId), [[3101, 'applied'], [3102, 'applied'], [3103, 'applied'], [3104, 'pending']],
    'the retry\'s portion is 301 - settled by reading - and 303');
});

test('an operation the check of access refuses - its tool gone: it stops as by Stop, with why; nothing is read or sent', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker({enqueue: async () => {}});
  const batchId = await startOperation([[101, 1001, '10.00', '11.00'], [102, 2001, '20.00', '22.00']]);
  await repo().batches.table().where({id: batchId}).update({tool_id: 'catalog.not_there'});

  await w.process(operationJob(), 'job-token');

  const rows = await repo().changes.byBatch(batchId);
  assert.deepEqual(rows.map((row) => [row.status, row.error]), [['discarded', 'stopped'], ['discarded', 'stopped']]);
  assert.deepEqual(w.shopify.requests, [], 'not even the check was read');
  const operation = await repo().operations.byId(batchId);
  assert.deepEqual([operation.status, operation.stop_reason, operation.stopped_by], ['cancelled', 'unknown_tool', null]);
});

// The rights of people (stage 6, step 3; D-114 item3): the worker asks the one
// check of access with the author's rights as they are now, a portion at a
// time - in the mode the app runs in.
// `probes` (D-121): what the probes with the author's own token answered - by
// default a role that edits titles and prices.
async function setAuthor(r, userId, {scope = 'write_products', configured = false, allowAll = false, probes = {products: true, prices: true}} = {}) {
  await r.people.saveExchange(userId, {scope, probes});
  if (configured) await r.options.set('access.configured', {by: 'owner'});
  if (allowAll) await r.raw('access_subjects').insert({subject_kind: 'person', subject_id: userId, allow_all: 1});
}

async function clearRights(r) {
  await r.raw('access_rights').del();
  await r.raw('access_subjects').del();
  await r.raw('people').del();
  await r.raw('options').where({option_key: 'access.configured'}).del();
}

test('the author\'s Shopify permissions cut: the operation stops as by Stop, with why; what was written stays; a row in flight Shopify did not take is not sent', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const r = repo();
  await clearRights(r);
  try {
    const w = worker({cfg: testConfig({ACCESS_RIGHTS: 'enforce'}), enqueue: async () => {}});
    await setAuthor(r, 'staff-ops');
    const batchId = await startOperation([[101, 1001, '10.00', '11.00'], [102, 2001, '20.00', '22.00'], [102, 2002, '30.00', '33.00']]);
    // An earlier portion: 1001 written; 2001 sent, its answer lost - Shopify
    // still holds 20.00.
    const [first, second] = await r.changes.byBatch(batchId);
    await r.changes.markSending(first.id);
    await r.changes.markApplied(first.id, '2026-10-02 18:00:00.000');
    await r.changes.markSending(second.id);
    // Then Shopify says the author may only read products.
    await r.people.saveExchange('staff-ops', {scope: 'read_products'});

    await w.process(operationJob(), 'job-token');

    const rows = await r.changes.byBatch(batchId);
    assert.deepEqual(rows.map((row) => [row.entity_id, row.status, row.error ?? null]), [
      [1001, 'applied', null],
      [2001, 'failed', 'Not allowed: shopify_scope'],
      [2002, 'discarded', 'stopped'],
    ]);
    assert.deepEqual(w.shopify.sent, [], 'nothing sent');
    assert.deepEqual(w.shopify.requests.map((request) => request.label), ['writeCheck'], 'the row in flight settled by reading');
    const operation = await r.operations.byId(batchId);
    assert.deepEqual([operation.status, operation.stop_reason, operation.stopped_by], ['cancelled', 'shopify_scope', null]);
  } finally {
    await clearRights(r);
  }
});

test('the test subject\'s operation in development (D-117 item2): its own rows decide - the main checkbox writes, no row stops it as "no right", never as "not registered"', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const r = repo();
  await clearRights(r);
  const devEnforce = testConfig({ACCESS_RIGHTS: 'enforce', NODE_ENV: 'development'});
  try {
    const w = worker({cfg: devEnforce, enqueue: async () => {}});
    const stopped = await startOperation([[101, 1001, '10.00', '11.00']], {actor: 'perf-script'});
    await w.process(operationJob(), 'job-token');
    const first = await r.operations.byId(stopped);
    assert.deepEqual([first.status, first.stop_reason], ['cancelled', 'no_right']);

    await r.raw('access_subjects').insert({subject_kind: 'test', subject_id: 'perf-script', allow_all: 1});
    const written = await startOperation([[102, 2001, '20.00', '22.00']], {actor: 'perf-script'});
    for (let turn = 0; turn < 3 && (await r.operations.active()).length > 0; turn += 1) await w.process(operationJob(), 'job-token');
    assert.equal((await r.operations.byId(written)).status, 'done');
    assert.deepEqual(w.shopify.sent, [{label: 'productVariantsBulkUpdateLight', variantId: 2001, price: '22.00'}]);
    assert.equal(await r.people.byId('perf-script'), null, 'no person behind it');
  } finally {
    await clearRights(r);
  }
});

test('the author\'s right taken away on Access: the running operation stops, with why, and the queue moves on to the next author\'s', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const r = repo();
  await clearRights(r);
  try {
    const w = worker({cfg: testConfig({ACCESS_RIGHTS: 'enforce'}), enqueue: async () => {}});
    // The owner's settings in force: staff-ops has no row any more, staff-b
    // the main checkbox.
    await setAuthor(r, 'staff-ops', {configured: true});
    await setAuthor(r, 'staff-b', {allowAll: true});
    const first = await startOperation([[101, 1001, '10.00', '11.00']]);
    const second = await startOperation([[102, 2001, '20.00', '22.00']], {actor: 'staff-b'});

    for (let turn = 0; turn < 3 && (await r.operations.active()).length > 0; turn += 1) await w.process(operationJob(), 'job-token');

    const stopped = await r.operations.byId(first);
    assert.deepEqual([stopped.status, stopped.stop_reason], ['cancelled', 'no_right']);
    const said = log.entries.filter((entry) => entry.level === 'warn' && entry.d?.batchId === first && entry.d?.reason === 'no_right');
    assert.deepEqual(said.map((entry) => entry.m), ['Operation stopped: its author may no longer use the tool'], 'the log names the author, not the shop (R-74)');
    assert.deepEqual((await r.changes.byBatch(first)).map((row) => row.status), ['discarded']);
    assert.equal((await r.operations.byId(second)).status, 'done');
    assert.deepEqual(w.shopify.sent, [{label: 'productVariantsBulkUpdateLight', variantId: 2001, price: '22.00'}], 'only the allowed author\'s');
  } finally {
    await clearRights(r);
  }
});

// Stage 7, step 2: the shop's plan in the one check the worker asks a portion
// at a time. config/business.json with the Free plan naming only `tools` for
// the length of `run` - the test shop has no copy of a subscription, so it is
// on Free.
async function onFreeWith(tools, run) {
  const dir = mkdtempSync(path.join(tmpdir(), 'sbe-plan-'));
  try {
    const raw = JSON.parse(readFileSync(BUSINESS_FILE, 'utf8'));
    raw.plans.handles.free.tools = tools;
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

const NO_WRITING = ['catalog.view', 'catalog.edit.inline', 'access.manage'];

test('the tool left the plan: the running operation stops at its next portion, with why, nothing sent; its rollback runs on any plan (§1.5 item6, I-154)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker({enqueue: async () => {}});
  const done = await startOperation([[101, 1001, '10.00', '11.00']]);
  await w.process(operationJob(), 'job-token');
  assert.equal((await repo().operations.byId(done)).status, 'done');
  const sentBefore = w.shopify.sent.length;

  await onFreeWith(NO_WRITING, async () => {
    const stopped = await startOperation([[102, 2001, '20.00', '22.00']]);
    await w.process(operationJob(), 'job-token');
    const row = await repo().operations.byId(stopped);
    assert.deepEqual([row.status, row.stop_reason], ['cancelled', 'not_in_plan']);
    assert.deepEqual(w.shopify.sent.slice(sentBefore), [], 'nothing sent');
    const said = log.entries.filter((entry) => entry.level === 'warn' && entry.d?.batchId === stopped && entry.d?.reason === 'not_in_plan');
    assert.deepEqual(said.map((entry) => entry.m), ['Operation stopped: the shop\'s plan or lab no longer offers the tool'], 'the log names the shop\'s plan, not the author (R-72)');

    const rollbackId = await startRollback(done);
    for (let turn = 0; turn < 3 && (await repo().operations.active()).length > 0; turn += 1) await w.process(operationJob(), 'job-token');
    assert.equal((await repo().operations.byId(rollbackId)).status, 'done', 'the rollback is not refused by the plan');
    assert.deepEqual(w.shopify.sent.slice(sentBefore).map((s) => [s.variantId, s.price]), [[1001, '10.00']]);
  });
});

test('the shop\'s plan cannot be read: the job fails and is run again - the operation is not stopped for good (R-62 c)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker({enqueue: async () => {}});
  const operation = await startOperation([[101, 1001, '10.00', '11.00']]);
  const db = getPool(config, 'default');
  await db.raw(`RENAME TABLE ${quoteIdentifier(DB)}.lab_tools TO ${quoteIdentifier(DB)}.lab_tools_off`);
  try {
    assert.ok(await caughtAsync(() => w.process(operationJob(), 'job-token')), 'the job fails');
    const row = await repo().operations.byId(operation);
    assert.notEqual(row.status, 'cancelled', 'not stopped');
    assert.equal(row.stop_reason ?? null, null);
    assert.deepEqual(w.shopify.sent, []);
  } finally {
    await db.raw(`RENAME TABLE ${quoteIdentifier(DB)}.lab_tools_off TO ${quoteIdentifier(DB)}.lab_tools`);
  }
  for (let turn = 0; turn < 3 && (await repo().operations.active()).length > 0; turn += 1) await w.process(operationJob(), 'job-token');
  assert.equal((await repo().operations.byId(operation)).status, 'done', 'run again, it writes');
});

// R-71: the copy of the subscription in sbe_core cannot be read - on a Free
// plan without the tool, as a paid shop would be taken for one on Free if the
// failure were read as "no copy".
test('the copy of the subscription cannot be read: the job fails and is run again - the operation is not stopped as off the plan (R-62 c, R-71)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  let fail = true;
  const w = worker({
    enqueue: async () => {},
    createContext: (cfg, shop, options) => {
      const ctx = createTenantContext(cfg, shop, options);
      if (!fail) return ctx;
      return {...ctx, points: {...ctx.points, plan: async () => {
        throw new Error('sbe_core down');
      }}};
    },
  });
  const operation = await startOperation([[101, 1001, '10.00', '11.00']]);
  await onFreeWith(NO_WRITING, async () => {
    const error = await caughtAsync(() => w.process(operationJob(), 'job-token'));
    assert.equal(error?.message, 'sbe_core down', 'the job fails with the read');
  });
  const row = await repo().operations.byId(operation);
  assert.notEqual(row.status, 'cancelled', 'not stopped');
  assert.equal(row.stop_reason ?? null, null);
  assert.equal(row.stop_requested_at ?? null, null, 'no stop asked');
  assert.deepEqual(w.shopify.sent, []);
  fail = false;
  for (let turn = 0; turn < 3 && (await repo().operations.active()).length > 0; turn += 1) await w.process(operationJob(), 'job-token');
  assert.equal((await repo().operations.byId(operation)).status, 'done', 'run again, it writes');
});

// D-121: the cap by field - an operation on prices whose author's role in
// Shopify no longer lets them change prices stops, with that reason; nothing
// is sent.
test('the author\'s Shopify role no longer lets them change prices: the operation on prices stops, with why, nothing sent', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const r = repo();
  await clearRights(r);
  try {
    const w = worker({cfg: testConfig({ACCESS_RIGHTS: 'enforce'}), enqueue: async () => {}});
    await setAuthor(r, 'staff-ops', {allowAll: true, configured: true, probes: {products: true, prices: false}});
    const operation = await startOperation([[101, 1001, '10.00', '11.00']]);

    for (let turn = 0; turn < 3 && (await r.operations.active()).length > 0; turn += 1) await w.process(operationJob(), 'job-token');

    const stopped = await r.operations.byId(operation);
    assert.deepEqual([stopped.status, stopped.stop_reason], ['cancelled', 'shopify_prices']);
    assert.deepEqual((await r.changes.byBatch(operation)).map((row) => row.status), ['discarded']);
    assert.deepEqual(w.shopify.sent, []);
  } finally {
    await clearRights(r);
  }
});

// D-121: an edit of a cell names its field in its changes, not in its batch's
// description - the worker reads it there.
test('the author\'s Shopify role no longer lets them change prices: their edit of a price in a cell fails with why, nothing sent; their edit of a title goes out', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const r = repo();
  await clearRights(r);
  try {
    const w = worker({cfg: testConfig({ACCESS_RIGHTS: 'enforce'})});
    await setAuthor(r, 'staff-a', {probes: {products: true, prices: false}});
    const price = await priceEdit(1001, 101, '12.00');
    assert.equal((await w.run(price.batch.id)).outcome, 'refused');
    const failed = await r.changes.byId(price.change.id);
    assert.deepEqual([failed.status, failed.error], ['failed', 'Not allowed: shopify_prices']);
    assert.deepEqual(w.shopify.sent, [], 'nothing sent');

    const title = await titleEdit(101, 'New title');
    assert.equal((await w.run(title.batch.id)).outcome, 'written');
    assert.deepEqual(w.shopify.sent, [{label: 'productUpdate', productId: 101, title: 'New title'}]);
  } finally {
    await clearRights(r);
  }
});

test('a shop that is not active: the running operation\'s rows fail, the queued one is taken out, nothing reaches Shopify', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker({shop: {...SHOP_ROW, status: 'uninstalled'}, enqueue: async () => {}});
  const running = await startOperation([[101, 1001, '10.00', '11.00']]);
  const queued = await startOperation([[102, 2001, '20.00', '22.00']], {actor: 'staff-b'});

  const result = await w.process(operationJob(), 'job-token');

  assert.deepEqual([result.outcome, result.reason, result.failed], ['ignored', 'shop_not_active', 1]);
  const [row] = await repo().changes.byBatch(running);
  assert.deepEqual([row.status, row.error], ['failed', 'The shop is not active']);
  assert.equal((await repo().operations.byId(running)).status, 'cancelled');
  assert.equal((await repo().operations.byId(queued)).status, 'cancelled');
  assert.deepEqual(await repo().operations.active(), [], 'a reinstall starts neither');
  assert.deepEqual(w.shopify.sent, []);
});

test('the sweep is one scheduler, every minute, however often the worker starts', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const {Queue} = await import('bullmq');
  const queue = new Queue('write-schedule-test', {connection: redis, prefix: config.redis.queuePrefix});
  await queue.obliterate({force: true}).catch(() => {});
  try {
    await registerWriteSweepSchedule(config, queue);
    await registerWriteSweepSchedule(config, queue);
    const schedulers = await queue.getJobSchedulers();
    assert.equal(schedulers.length, 1);
    assert.equal(schedulers[0].key ?? schedulers[0].id, SWEEP_SCHEDULER_ID);
    assert.equal(Number(schedulers[0].every), SWEEP_EVERY_MS);
    assert.equal(schedulers[0].name, WRITE_JOB.SWEEP);
  } finally {
    await queue.obliterate({force: true}).catch(() => {});
    await queue.close();
  }
});

// ─── The pause (D-064, item 3.4; D-069) ───────────────────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, what, {timeoutMs = 10_000, everyMs = 25} = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(everyMs);
  }
  throw new Error(`timed out waiting for ${what}`);
}

test('the pause holds a batch in development: put off for two seconds, nothing read, locked or sent, said once', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const jobLog = silentLog();
  const w = worker({cfg: devConfig, jobLog});
  await repo().options.set(WRITES_PAUSED_KEY, true);
  const {batch, change} = await priceEdit(1001, 101, '12.50');
  const asked = [];
  w.shopify.before((label) => {
    asked.push(label);
    return undefined;
  });

  const job = fakeJob(batch.id);
  const before = Date.now();
  for (let turn = 0; turn < 2; turn += 1) {
    assert.ok((await caughtAsync(() => w.process(job, 'job-token'))) instanceof DelayedError);
  }

  assert.ok(PAUSE_RETRY_MS <= 5_000, 'the switch turned off is felt in seconds');
  assert.equal(job.delays.length, 2);
  assert.ok(job.delays[0].at >= before + PAUSE_RETRY_MS && job.delays[1].at <= Date.now() + PAUSE_RETRY_MS);
  assert.deepEqual(asked, [], 'Shopify is not even read');
  assert.equal(await redis.exists(keys.lockWrite(devConfig, SHOP_ID)), 0, 'the write lock is not taken');
  assert.equal(await statusOf(change.id), 'pending');
  assert.equal((await repo().batches.byId(batch.id)).status, 'pending');
  assert.deepEqual(
    jobLog.entries.filter((entry) => entry.level === 'warn').map((entry) => entry.m),
    ['Write held: writing to Shopify is paused on the Diagnostics page'],
    'once for the job, not every two seconds'
  );

  // Off: the same job goes out.
  await repo().options.set(WRITES_PAUSED_KEY, false);
  await w.process(job, 'job-token');
  assert.equal(await statusOf(change.id), 'applied');
  assert.deepEqual(w.shopify.sent.map((s) => s.price), ['12.50']);
});

test('outside development the pause holds nothing, whatever the shop\'s options say', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const w = worker();
  await repo().options.set(WRITES_PAUSED_KEY, true);
  const {batch, change} = await priceEdit(1001, 101, '12.50');

  await w.run(batch.id);

  assert.equal(await statusOf(change.id), 'applied');
  assert.deepEqual(w.shopify.sent.map((s) => s.price), ['12.50']);
});

// Rostislav's test (D-069, item 1), for one job per shop (I-100): the pause
// on, edits held for longer than the sweep's age, the pause off - each edit
// applied exactly once, one write each to Shopify. On a real queue and a real
// BullMQ worker under the tests' prefix, so the job is put off, taken again and
// deduplicated the way the live worker does it; the sweep comes through the
// same queue as the scheduler's tick. Only the two waits are short: the sweep's
// age 500 ms instead of a minute, the pause's retry 50 ms instead of two
// seconds.
//
// Neither edit's job was queued (`queued: false`): the first sweep must queue
// the shop's job - which shows it looks at batches of that age - and the
// second must leave that job, held, alone.
test('a shop\'s job held by the pause past the sweep\'s age stays its only job; with the pause off each edit goes out once (D-069)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const {Queue, Worker} = await import('bullmq');
  const QUEUE = 'write-pause-test';
  const SWEEP_AGE_MS = 500;
  const queue = new Queue(QUEUE, {connection: redis, prefix: config.redis.queuePrefix});
  await queue.obliterate({force: true}).catch(() => {});

  const hooks = new Hooks({log});
  const heard = [];
  hooks.addAction('change.applied', (ctx, change) => heard.push(change.id));
  const w = worker({cfg: devConfig, hooks, queue, sweepAfterMs: SWEEP_AGE_MS, pauseRetryMs: 50});
  // A Worker needs maxRetriesPerRequest null, and BullMQ does not close a
  // connection it was handed: closed below by hand.
  const connection = redis.duplicate({maxRetriesPerRequest: null});
  const runner = new Worker(QUEUE, w.process, {connection, prefix: config.redis.queuePrefix});
  const outcome = async (id) => {
    const job = await queue.getJob(id);
    return (await job.getState()) === 'completed' ? job.returnvalue : undefined;
  };

  try {
    await repo().options.set(WRITES_PAUSED_KEY, true);
    const first = await priceEdit(1001, 101, '12.50');
    const second = await priceEdit(2001, 102, '21.00', {oldValue: '20.00'});
    await sleep(SWEEP_AGE_MS * 1.5);

    // The sweep, the way the scheduler's tick brings it: both batches are past
    // its age and the shop has no job - one job for the shop.
    const tick = await queue.add(WRITE_JOB.SWEEP, {});
    await until(async () => (await outcome(tick.id)) !== undefined, 'the sweep');
    assert.deepEqual(await outcome(tick.id), {outcome: 'swept', shops: 1, requeued: 1, pointsSettled: 0, pointsReleased: 0});
    const jobId = await queue.getDeduplicationJobId(writeDeduplicationId(SHOP_ID));
    assert.ok(jobId, 'the shop has its job');

    // Held for three times the sweep's age: taken, put off, taken again.
    await sleep(SWEEP_AGE_MS * 3);
    assert.equal(await statusOf(first.change.id), 'pending');
    assert.equal(await statusOf(second.change.id), 'pending');
    assert.deepEqual(w.shopify.sent, []);
    assert.ok(['delayed', 'waiting', 'active'].includes(await queue.getJobState(jobId)), 'the held job is in the queue');

    // A second sweep: the batches are still forgotten, the held job is open.
    const again = await queue.add(WRITE_JOB.SWEEP, {});
    await until(async () => (await outcome(again.id)) !== undefined, 'the second sweep');
    assert.deepEqual(await outcome(again.id), {outcome: 'swept', shops: 1, requeued: 0, pointsSettled: 0, pointsReleased: 0});
    assert.equal(await queue.getDeduplicationJobId(writeDeduplicationId(SHOP_ID)), jobId, 'the held job is still the shop\'s job');

    // The pause off: the same job writes both, oldest first, in one turn.
    await repo().options.set(WRITES_PAUSED_KEY, false);
    await until(async () => (await queue.getJobState(jobId)) === 'completed', 'the held job to finish');
    // Room for a second write, were there one to come.
    await sleep(SWEEP_AGE_MS);

    assert.equal(await statusOf(first.change.id), 'applied');
    assert.equal(await statusOf(second.change.id), 'applied');
    assert.deepEqual(
      w.shopify.sent.map((sent) => [sent.variantId, sent.price]),
      [[1001, '12.50'], [2001, '21.00']],
      'one write each to Shopify, in the order the edits were made'
    );
    assert.equal(heard.filter((id) => id === first.change.id).length, 1, 'applied exactly once');
    assert.equal(heard.filter((id) => id === second.change.id).length, 1, 'applied exactly once');

    const writeJobs = (await queue.getJobs(['completed', 'failed', 'waiting', 'delayed', 'active', 'prioritized']))
      .filter((candidate) => candidate.name === WRITE_JOB.BATCH);
    assert.deepEqual(writeJobs.map((candidate) => candidate.id), [jobId], 'one job for the shop from first to last');
    assert.equal((await repo().batches.byId(first.batch.id)).status, 'done');
  } finally {
    await repo().options.set(WRITES_PAUSED_KEY, false);
    await runner.close();
    await connection.quit();
    await queue.obliterate({force: true}).catch(() => {});
    await queue.close();
  }
});

// ─── Turns: one job per shop, a quota, the end of the queue (I-100, D-086) ────

// The shop's open batches, oldest first, until the quota; with batches left the
// job queues its follow-up - at the end of the queue - and ends.
test('a turn ends at the quota of batches: the oldest go out, the rest wait for the follow-up the job queues', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const followUps = [];
  const w = worker({drainQuotaBatches: 2, enqueue: async (_config, job) => followUps.push(job)});
  const a = await priceEdit(1001, 101, '12.00');
  const b = await titleEdit(101, 'B');
  const c = await priceEdit(2001, 102, '21.00', {oldValue: '20.00'});
  const d = await titleEdit(102, 'D');

  // Queued for c, the newest but one: the turn still goes oldest first.
  const turn = await w.run(c.batch.id);

  assert.equal(turn.batches, 2);
  assert.deepEqual(
    [await statusOf(a.change.id), await statusOf(b.change.id), await statusOf(c.change.id), await statusOf(d.change.id)],
    ['applied', 'applied', 'pending', 'pending']
  );
  assert.deepEqual(followUps, [{shopId: SHOP_ID, shopDomain: SHOP_ROW.shop_domain}], 'one follow-up, for the shop');

  // The follow-up - no batch of its own - takes the rest, and queues nothing more.
  const rest = await w.process(fakeJob(0), 'job-token');
  assert.equal(rest.batches, 2);
  assert.deepEqual([await statusOf(c.change.id), await statusOf(d.change.id)], ['applied', 'applied']);
  assert.equal(followUps.length, 1);
  assert.deepEqual(
    w.shopify.sent.map((sent) => sent.price ?? sent.title),
    ['12.00', 'B', '21.00', 'D'],
    'in the order the edits were made'
  );
});

test('a turn ends at the quota of time, after the batch under way', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const followUps = [];
  // A clock that moves a second at every reading: the first batch alone
  // outlasts a two-second turn.
  let now = 0;
  const w = worker({drainQuotaMs: 2_000, clock: () => (now += 1_000), enqueue: async (_config, job) => followUps.push(job)});
  const a = await priceEdit(1001, 101, '12.00');
  const b = await priceEdit(2001, 102, '21.00', {oldValue: '20.00'});

  const turn = await w.run(a.batch.id);

  assert.equal(turn.batches, 1);
  assert.deepEqual([await statusOf(a.change.id), await statusOf(b.change.id)], ['applied', 'pending']);
  assert.equal(followUps.length, 1);
});

test('the pause coming on during a turn holds the job with what is left; off, the same job goes on', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const followUps = [];
  const w = worker({cfg: devConfig, enqueue: async (_config, job) => followUps.push(job)});
  const a = await priceEdit(1001, 101, '12.00');
  const b = await priceEdit(2001, 102, '21.00', {oldValue: '20.00'});
  // Turned on while the first edit is on its way.
  w.shopify.before(async (label) => {
    if (label === 'productVariantsBulkUpdate' && w.shopify.sent.length === 0) await repo().options.set(WRITES_PAUSED_KEY, true);
    return undefined;
  });

  const job = fakeJob(a.batch.id);
  assert.ok((await caughtAsync(() => w.process(job, 'job-token'))) instanceof DelayedError);
  assert.deepEqual([await statusOf(a.change.id), await statusOf(b.change.id)], ['applied', 'pending']);
  assert.equal(job.delays.length, 1, 'held, keeping its place');
  assert.deepEqual(followUps, [], 'no follow-up: the job itself comes back');

  await repo().options.set(WRITES_PAUSED_KEY, false);
  await w.process(job, 'job-token');
  assert.equal(await statusOf(b.change.id), 'applied');
});

// Rostislav's test (D-086): two shops, a stream of edits in one, one edit in
// the other - the one edit does not wait for the whole stream. A real queue
// and a real BullMQ worker with ONE slot, so the order is the queue's alone:
// shop A's job takes a turn of two batches and goes to the end of the queue,
// behind shop B's job. Shop B is 980, database sbe_t_980, dropped afterwards.
test('two shops take turns: one edit in shop B goes out after one turn of shop A\'s stream, not after all of it', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const {Queue, Worker} = await import('bullmq');
  const QUEUE = 'write-turns-test';
  const SHOP_B = shopRow({id: 980, shop_domain: 'write-turns-b.myshopify.com'});
  const DB_B = buildTenantDbName(config, SHOP_B.id);
  const knex = getPool(config, 'default');
  await knex.raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB_B)}`);
  await provisionShopDatabase(config, SHOP_B.id, {log});
  await coreShop(config, SHOP_B, {replace: true});
  const ctxB = createTenantContext(config, SHOP_B, {userId: 'staff-b', log});

  // Shop A: eight more products, one variant each, for a stream of eight
  // edits of eight different fields - no edit waits behind another.
  const STREAM = Array.from({length: 8}, (_, i) => [201 + i, `Stream ${201 + i}`, [[3001 + i, '10.00']]]);
  await repo().mirror.writeProducts(groupsFor(STREAM), {complete: true});
  const shopifyA = fakeShopifyWrites({shopId: SHOP_ID, catalogue: [...CATALOGUE, ...STREAM]});
  const B_CATALOGUE = [[901, 'Shop B product', [[9001, '5.00']]]];
  await ctxB.repo.mirror.writeProducts(groupsFor(B_CATALOGUE), {complete: true});
  const shopifyB = fakeShopifyWrites({shopId: SHOP_B.id, catalogue: B_CATALOGUE});

  const queue = new Queue(QUEUE, {connection: redis, prefix: config.redis.queuePrefix});
  await queue.obliterate({force: true}).catch(() => {});
  const processor = createWriteProcessor({
    config,
    log,
    client: {request: (shop, query, options) => (shop.id === SHOP_B.id ? shopifyB : shopifyA).api.request(shop, query, options)},
    redis,
    repo: asCoreRepo({
      findShopByDomain: async (_config, domain) => [SHOP_ROW, SHOP_B].find((row) => row.shop_domain === domain) ?? null,
      listActiveShops: async () => [SHOP_ROW, SHOP_B],
    }),
    queue,
    enqueueRefetch: async () => {},
    drainQuotaBatches: 2,
  });
  const connection = redis.duplicate({maxRetriesPerRequest: null});
  let runner = null;

  try {
    const streamEdits = [];
    for (const [productId, , [[variantId]]] of STREAM) {
      const edit = await priceEdit(variantId, productId, '11.00');
      streamEdits.push(edit);
      await enqueueWrite(config, {shopId: SHOP_ID, shopDomain: SHOP_ROW.shop_domain, batchId: Number(edit.batch.id)}, queue);
    }
    const one = await createInlineEdit(ctxB, {entity: 'variant', entityId: 9001, productId: 901, field: 'price', oldValue: '5.00', newValue: '6.00'});
    await enqueueWrite(config, {shopId: SHOP_B.id, shopDomain: SHOP_B.shop_domain, batchId: Number(one.batch.id)}, queue);
    assert.equal((await queue.getJobs(['waiting'])).length, 2, 'one job per shop, whatever the number of edits');

    // One slot: the queue alone decides who goes next.
    runner = new Worker(QUEUE, processor, {connection, prefix: config.redis.queuePrefix, concurrency: 1});
    const appliedAt = async (ctx, id) => (await ctx.repo.changes.byId(id)).applied_at;
    await until(async () => (await appliedAt(ctxB, one.change.id)) !== null, 'shop B\'s edit', {timeoutMs: 20_000});
    await until(async () => {
      for (const edit of streamEdits) if ((await appliedAt(ctxFor(), edit.change.id)) === null) return false;
      return true;
    }, 'shop A\'s stream', {timeoutMs: 30_000});

    // Both databases are on the one server: its NOW(3) is one clock (D-050).
    const bAt = (await appliedAt(ctxB, one.change.id)).getTime();
    const aTimes = [];
    for (const edit of streamEdits) aTimes.push((await appliedAt(ctxFor(), edit.change.id)).getTime());
    const aBeforeB = aTimes.filter((at) => at < bAt).length;
    assert.equal(aBeforeB, 2, `shop B waited for one turn of shop A, not the stream: ${aBeforeB} of 8 went first`);
    assert.deepEqual([...aTimes].sort((x, y) => x - y), aTimes, 'shop A\'s edits in the order they were made');
    assert.deepEqual(shopifyB.sent, [{label: 'productVariantsBulkUpdate', variantId: 9001, price: '6.00'}]);
    assert.equal(shopifyA.sent.length, 8, 'each of the stream once');
  } finally {
    await runner?.close();
    await connection.quit();
    await queue.obliterate({force: true}).catch(() => {});
    await queue.close();
    await redis.del(keys.lockWrite(config, SHOP_B.id)).catch(() => {});
    await knex.raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB_B)}`).catch(() => {});
  }
});

// The test of D-086 with an operation (stage 5, step 4): shop A runs a mass
// operation, shop B has one edit - the edit does not wait for the operation,
// only for one portion of it. A real queue and a real BullMQ worker with ONE
// slot. Shop B is 980, database sbe_t_980, dropped afterwards.
test('two shops take turns with an operation: shop B\'s edit goes out after one portion of shop A\'s operation, not after all of it', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const {Queue, Worker} = await import('bullmq');
  const QUEUE = 'write-turns-operation-test';
  const SHOP_B = shopRow({id: 980, shop_domain: 'write-turns-b.myshopify.com'});
  const DB_B = buildTenantDbName(config, SHOP_B.id);
  const knex = getPool(config, 'default');
  await knex.raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB_B)}`);
  await provisionShopDatabase(config, SHOP_B.id, {log});
  await coreShop(config, SHOP_B, {replace: true});
  const ctxB = createTenantContext(config, SHOP_B, {userId: 'staff-b', log});

  const shopifyA = await withMore();
  const B_CATALOGUE = [[901, 'Shop B product', [[9001, '5.00']]]];
  await ctxB.repo.mirror.writeProducts(groupsFor(B_CATALOGUE), {complete: true});
  const shopifyB = fakeShopifyWrites({shopId: SHOP_B.id, catalogue: B_CATALOGUE});

  const queue = new Queue(QUEUE, {connection: redis, prefix: config.redis.queuePrefix});
  await queue.obliterate({force: true}).catch(() => {});
  const processor = createWriteProcessor({
    config,
    log,
    client: {request: (shop, query, options) => (shop.id === SHOP_B.id ? shopifyB : shopifyA).api.request(shop, query, options)},
    redis,
    repo: asCoreRepo({
      findShopByDomain: async (_config, domain) => [SHOP_ROW, SHOP_B].find((row) => row.shop_domain === domain) ?? null,
      listActiveShops: async () => [SHOP_ROW, SHOP_B],
    }),
    queue,
    enqueueRefetch: async () => {},
    // Two products a portion (10 a second, a turn of 200 ms).
    drainQuotaMs: 200,
  });
  const connection = redis.duplicate({maxRetriesPerRequest: null});
  let runner = null;

  try {
    const operationId = await startOperation(MORE.map(([productId, , [[variantId]]]) => [productId, variantId, '10.00', '11.00']));
    await enqueueWrite(config, {shopId: SHOP_ID, shopDomain: SHOP_ROW.shop_domain, batchId: operationId}, queue);
    const one = await createInlineEdit(ctxB, {entity: 'variant', entityId: 9001, productId: 901, field: 'price', oldValue: '5.00', newValue: '6.00'});
    await enqueueWrite(config, {shopId: SHOP_B.id, shopDomain: SHOP_B.shop_domain, batchId: Number(one.batch.id)}, queue);

    runner = new Worker(QUEUE, processor, {connection, prefix: config.redis.queuePrefix, concurrency: 1});
    const appliedAt = async (ctx, id) => (await ctx.repo.changes.byId(id))?.applied_at ?? null;
    await until(async () => (await appliedAt(ctxB, one.change.id)) !== null, 'shop B\'s edit', {timeoutMs: 20_000});
    await until(async () => (await repo().operations.byId(operationId)).status === 'done', 'shop A\'s operation', {timeoutMs: 30_000});

    // Both databases are on the one server: its NOW(3) is one clock (D-050).
    const bAt = (await appliedAt(ctxB, one.change.id)).getTime();
    const aTimes = (await repo().changes.byBatch(operationId)).map((row) => row.applied_at.getTime());
    const aBeforeB = aTimes.filter((at) => at < bAt).length;
    assert.equal(aBeforeB, 2, `shop B waited for one portion of shop A, not the operation: ${aBeforeB} of 6 went first`);
    assert.deepEqual(shopifyB.sent, [{label: 'productVariantsBulkUpdate', variantId: 9001, price: '6.00'}]);
    assert.equal(shopifyA.sent.length, 6, 'each row of the operation once');
  } finally {
    await runner?.close();
    await connection.quit();
    await queue.obliterate({force: true}).catch(() => {});
    await queue.close();
    await redis.del(keys.lockWrite(config, SHOP_B.id)).catch(() => {});
    await knex.raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB_B)}`).catch(() => {});
  }
});
