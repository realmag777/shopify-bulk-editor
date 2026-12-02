// A transaction never takes a second connection from the pool (D-088, item 3).
//
// With a pool of exactly one connection every transactional path of a shop's
// repositories must still finish. A statement run past `trx` inside a
// transaction would wait for the only connection - the one the transaction
// holds - until the pool's acquire timeout. That is the circle which would
// close the worker's pool of 20 under ten jobs holding two connections each;
// here one path is enough to show it.
//
// Every transaction of src/ is one of these: mirrorTransaction (writeProduct,
// writeProducts, deleteProducts, writeFields), changes.createEdit and
// changes.discard; the decisions of the queue of mass operations under its
// lock (operations.enqueue, claimNext, requestStop) and the start of an
// operation (operations.startPortion) (tenant.js). A new one belongs in this
// test. The second test runs a mass operation the way the worker does - its
// portions write the journal and the mirror one answer at a time, on one
// connection (stage 5, step 4; I-105).
//
// Shop id 975, database sbe_t_975, dropped afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';

import {getPool, closePools, quoteIdentifier, readServerClock} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createRepositories, createTenantContext, dbDateTime} from '../src/core/db/tenant.js';
import {planEdit} from '../src/core/changes/journal.js';
import {dispatch} from '../src/core/operations/queue.js';
import {keys} from '../src/core/redis.js';
import {closeQueues} from '../src/core/queue.js';
import {createWriteProcessor, WRITE_JOB} from '../src/workers/write.js';
import {productRowFromNode, variantRowFromNode, applyVariantAggregates} from '../src/connectors/shopify/mapper.js';
import {testConfig, silentLog} from './helpers/env.js';
import {asLiveNode, asCoreRepo} from './helpers/fakes.js';
import {shopRow} from './helpers/shop.js';
import {coreShop} from './helpers/core.js';
import {fakeShopifyWrites} from './helpers/fake-shopify-writes.js';
import {connectRedis} from './helpers/redis.js';

const config = testConfig({DB_POOL_MIN: '1', DB_POOL_MAX: '1'});
const log = silentLog();

const TEST_SHOP_ID = 975;
const TEST_DB = buildTenantDbName(config, TEST_SHOP_ID);
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

let reachable = false;
let repo = null;
let redis = null;

function group(id, {title = `Product ${id}`, updatedAt = '2026-09-28T10:00:00Z'} = {}) {
  const variantId = id * 10;
  const product = productRowFromNode(asLiveNode({
    id: `gid://shopify/Product/${id}`, title, handle: `product-${id}`, status: 'ACTIVE',
    vendor: 'Vendor', productType: 'Gear', tags: [], variantsCount: {count: 1},
    featuredMedia: null, updatedAt,
  }, 'product'));
  const variants = [variantRowFromNode(asLiveNode({
    id: `gid://shopify/ProductVariant/${variantId}`, __parentId: `gid://shopify/Product/${id}`,
    title: 'Default Title', sku: `SKU-${variantId}`, price: '10.00', compareAtPrice: null, position: 1,
    selectedOptions: [{name: 'Title', value: 'Default Title'}],
    inventoryItem: {id: `gid://shopify/InventoryItem/${variantId}`}, updatedAt,
  }, 'variant'))];
  applyVariantAggregates(product, variants);
  return {product, variants};
}

test.before(async () => {
  try {
    await getPool(config, 'default').raw('SELECT 1');
    reachable = true;
  } catch {
    reachable = false;
    return;
  }
  await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(TEST_DB)}`);
  await provisionShopDatabase(config, TEST_SHOP_ID, {log});
  // Its row in the tests' sbe_core: an edit reserves its point (stage 7, step
  // 3) - in the edit's transaction, on its one connection.
  const shop = shopRow({id: TEST_SHOP_ID}, config);
  await coreShop(config, shop);
  repo = createRepositories(config, TEST_DB, {log, shop});
  redis = await connectRedis(config);
});

test.after(async () => {
  if (reachable) {
    await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(TEST_DB)}`).catch(() => {});
  }
  if (redis) {
    await redis.del(keys.lockWrite(config, TEST_SHOP_ID)).catch(() => {});
    redis.disconnect();
  }
  await closeQueues();
  await closePools();
});

test('with a pool of one connection every transaction of the repositories finishes', async (t) => {
  if (!reachable) return t.skip(SKIP);
  assert.equal(config.db.pool.max, 1);

  const snapshotAt = dbDateTime(await readServerClock(config, 'default'));
  const page = await repo.mirror.writeProducts([group(201), group(202)], {complete: true, snapshotAt});
  assert.equal(page.products, 2);

  const one = await repo.mirror.writeProduct({
    ...group(201, {title: 'from a webhook', updatedAt: '2026-09-28T10:00:05Z'}),
    eventAt: '2026-09-28 10:00:05.000000',
  });
  assert.equal(one.skipped, undefined);

  assert.deepEqual(await repo.mirror.deleteProducts([202]), {products: 1, variants: 1, tombstones: 1});

  const {change} = await repo.changes.createEdit({
    entity: 'product', entityId: 201, productId: 201, field: 'title',
    oldValue: 'from a webhook', newValue: 'edited', actor: 'staff-a', toolId: 'catalog.edit.inline',
  }, planEdit);
  assert.equal(change.status, 'pending');
  assert.equal(await repo.changes.markConflict(change.id, 'changed in Shopify'), true);
  assert.equal(await repo.changes.discard(change.id, 'conflict'), true);

  // A mass operation's write from a light answer (stage 5, step 4).
  const fields = await repo.mirror.writeFields({
    productId: 201,
    updatedAt: '2026-09-28 10:00:09.000',
    product: {title: 'from a light answer'},
    variants: [{id: 2010, columns: {price: 12}}],
  });
  assert.deepEqual(fields, {variants: 1});

  // The queue of mass operations (stage 5, step 3): a draft into the queue,
  // the start, and a stop of one waiting behind it.
  const queued = [];
  for (const actor of ['staff-a', 'staff-b']) {
    const draftId = await repo.drafts.start({toolId: 'catalog.bulk.edit', actor, field: 'title', action: 'set', params: {value: 'x'}, selection: {kind: 'ids'}});
    await repo.drafts.addItems(draftId, 0, [{productId: 201, variantId: null, outcome: 'change', oldValue: 'from a light answer', newValue: `by ${actor}`}]);
    await repo.drafts.finish(draftId, {products: 1, productsChanging: 1, items: 1, change: 1, same: 0, invalid: 0, reasons: {}});
    queued.push(await repo.operations.enqueue({draftId, actor, toolId: 'catalog.bulk.edit'}));
  }
  assert.ok(queued[0].batchId);
  assert.equal(queued[1].overlap?.batchId, queued[0].batchId, 'the same product and field: the second is refused');
  const claim = await repo.operations.claimNext();
  assert.equal(claim.batchId, queued[0].batchId);
  assert.deepEqual(await repo.operations.startPortion({batchId: claim.batchId, draftId: claim.draftId, afterProductId: 0, plan: planEdit}), {rows: 1, lastProductId: 201});
  assert.deepEqual(await repo.operations.requestStop(claim.batchId, 'staff-a'), {status: 'running'});
  // The stop carried through, as the web does it: the queue is empty after.
  await repo.operations.discardPending(claim.batchId);
  await repo.operations.removeDraftOf(claim.batchId);
  assert.equal((await repo.operations.settle(claim.batchId)).status, 'cancelled');
});

// Stage 5, step 4, through the write worker: the start (the queue's lock, the
// rows of the selection), then a portion - the rows to sending in one
// statement, the read, the light mutations, each answer's journal and mirror
// written in turn - and the settle, on a pool of ONE connection.
test('with a pool of one connection a mass operation is started and written through the worker', async (t) => {
  if (!reachable || !redis) return t.skip('MariaDB or Redis is not reachable - start them with "docker compose up -d"');
  const shop = shopRow({id: TEST_SHOP_ID, shop_domain: 'pool-one-connection.myshopify.com'}, config);
  const ctx = createTenantContext(config, shop, {userId: 'staff-ops', log});
  // Older than the fake's clock (fake-shopify-writes.js): its answers are newer
  // versions, as a live answer to our write is.
  await ctx.repo.mirror.writeProducts([group(301, {updatedAt: '2026-09-24T10:00:00Z'}), group(302, {updatedAt: '2026-09-24T10:00:00Z'})], {complete: true});
  const shopify = fakeShopifyWrites({shopId: TEST_SHOP_ID, catalogue: [[301, 'Product 301', [[3010, '10.00']]], [302, 'Product 302', [[3020, '10.00']]]]});

  const draftId = await ctx.repo.drafts.start({toolId: 'catalog.bulk.edit', actor: 'staff-ops', field: 'price', action: 'set', params: {amount: '12'}, selection: {kind: 'ids'}});
  await ctx.repo.drafts.addItems(draftId, 0, [
    {productId: 301, variantId: 3010, outcome: 'change', oldValue: '10.00', newValue: '12.00'},
    {productId: 302, variantId: 3020, outcome: 'change', oldValue: '10.00', newValue: '12.00'},
  ]);
  await ctx.repo.drafts.finish(draftId, {products: 2, productsChanging: 2, items: 2, change: 2, same: 0, invalid: 0, reasons: {}});
  const {batchId} = await ctx.repo.operations.enqueue({draftId, actor: 'staff-ops', toolId: 'catalog.bulk.edit'});
  assert.deepEqual((await dispatch({ctx, redis, config, log})).started, [batchId]);

  const processor = createWriteProcessor({
    config,
    log,
    client: shopify.api,
    redis,
    repo: asCoreRepo({
      findShopByDomain: async (_config, domain) => (domain === shop.shop_domain ? shop : null),
      listActiveShops: async () => [shop],
    }),
    enqueue: async () => {},
    enqueueRefetch: async () => {},
  });
  await processor({id: 'pool-one', name: WRITE_JOB.BATCH, data: {shopId: TEST_SHOP_ID, shopDomain: shop.shop_domain, batchId}}, 'job-token');

  assert.deepEqual((await ctx.repo.changes.byBatch(batchId)).map((row) => row.status), ['applied', 'applied']);
  assert.equal((await ctx.repo.operations.byId(batchId)).status, 'done');
  assert.deepEqual((await ctx.repo.variants.byProduct(302)).map((v) => v.price), ['12.00']);
  assert.equal(shopify.sent.length, 2);
});
