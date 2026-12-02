// Product webhooks, end to end on the worker side: a real body from the dev
// shop, the real webhook processor, the real mirror in a real MariaDB.
//
// The fakes here are only the things that are not the point: the central
// shop registry (one row), and the re-fetch queue (recorded, not run - the
// re-fetch job has its own tests in sync-worker.test.js).
//
// Shop id 997 is used and dropped afterwards, next door to 998 and 999.

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createRepositories} from '../src/core/db/tenant.js';
import {writeJson} from '../src/core/db/json.js';
import {createWebhookProcessor, PRODUCT_WEBHOOKS_PAUSED_KEY} from '../src/workers/webhook.js';
import {IGNORED_WEBHOOKS_KEY} from '../src/workers/shop-guard.js';
import {TOPIC} from '../src/connectors/shopify/webhooks.js';
import {Hooks} from '../src/core/hooks.js';
import {testConfig, silentLog, caughtAsync} from './helpers/env.js';
import {shopRow as fullShopRow} from './helpers/shop.js';

const config = testConfig();
const devConfig = testConfig({NODE_ENV: 'development'});

const TEST_SHOP_ID = 997;
const TEST_DB = buildTenantDbName(config, TEST_SHOP_ID);
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const fixture = (name) => JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8'));

// The product the live delivery was about (S-32).
const PRODUCT_ID = 8297856106565;

let reachable = false;
let repo = null;

// A full sbe_core row for the test shop (tests/helpers/shop.js); the processor
// builds ctx.shop from it with the real createTenantContext.
function shopRow(overrides = {}) {
  return fullShopRow({
    id: TEST_SHOP_ID,
    shop_domain: 'product-webhooks-test.myshopify.com',
    db_name: TEST_DB,
    ...overrides,
  });
}

function coreRepoFor(shop) {
  const finished = [];
  return {
    finished,
    findShopByDomain: async () => shop,
    finishWebhook: async (_config, webhookId, status) => {
      finished.push({webhookId, status});
      return 1;
    },
  };
}

function job(topic, body) {
  return {
    name: topic,
    data: {
      topic,
      shopDomain: 'product-webhooks-test.myshopify.com',
      webhookId: `wh-${Math.random().toString(16).slice(2)}`,
      triggeredAt: '2026-09-22T20:06:00.877847750Z',
      body: typeof body === 'string' ? body : JSON.stringify(body),
    },
    moveToDelayed: async () => {},
  };
}

function processor({shop = shopRow(), cfg = config, log = silentLog()} = {}) {
  const refetches = [];
  const coreRepo = coreRepoFor(shop);

  const run = createWebhookProcessor({
    config: cfg,
    log,
    hooks: new Hooks({log: silentLog()}),
    repo: coreRepo,
    enqueueRefetch: async (_config, payload) => refetches.push(payload),
  });

  return {run, refetches, coreRepo, log};
}

// A body with a changed title and a moved updated_at, from the real one.
function variantOf(name, {title, updatedAt, variants} = {}) {
  const body = fixture(name);
  if (title) body.title = title;
  if (updatedAt) body.updated_at = updatedAt;
  if (variants) {
    body.variants = variants(body.variants);
    body.variant_gids = body.variants.map((v) => ({
      admin_graphql_api_id: v.admin_graphql_api_id,
      updated_at: body.updated_at,
    }));
  }
  return body;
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
  await provisionShopDatabase(config, TEST_SHOP_ID, {log: silentLog()});
  repo = createRepositories(config, TEST_DB);
});

test.beforeEach(async () => {
  if (!reachable) return;
  for (const table of ['discrepancies', 'events', 'changes', 'batches']) await repo.raw(table).del();
  await repo.variants.table().del();
  await repo.products.table().del();
  await repo.raw('product_tombstones').del();
  await repo.raw('sync_state').del();
  await repo.raw('options').del();
});

test.after(async () => {
  if (reachable) {
    await getPool(config, 'default')
      .raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(TEST_DB)}`)
      .catch(() => {});
  }
  await closePools();
});

// ─── The ordinary path ────────────────────────────────────────────────────────

test('a real products/create lands in the mirror', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const {run, refetches, coreRepo} = processor();
  const outcome = await run(job(TOPIC.PRODUCTS_CREATE, fixture('webhook-products-create.json')));

  assert.equal(outcome, 'done');
  assert.deepEqual(refetches, []);
  assert.equal(coreRepo.finished[0].status, 'done');

  const row = await repo.products.byId(PRODUCT_ID);
  assert.equal(row.title, 'HELLO WORLD 2026');
  assert.equal(row.status, 'ACTIVE');
  assert.equal(Number(row.price_min), 300);
  assert.equal(await repo.variants.countForProduct(PRODUCT_ID), 1);
});

test('a newer update overwrites, an older one loses', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const {run} = processor();
  await run(job(TOPIC.PRODUCTS_CREATE, fixture('webhook-products-create.json')));

  const newer = variantOf('webhook-products-update.json', {
    title: 'Renamed later',
    updatedAt: '2026-09-22T16:10:00-04:00',
  });
  assert.equal(await run(job(TOPIC.PRODUCTS_UPDATE, newer)), 'done');
  assert.equal((await repo.products.byId(PRODUCT_ID)).title, 'Renamed later');

  // Delivered late, describing the product as it was before.
  const older = variantOf('webhook-products-update.json', {
    title: 'Renamed earlier',
    updatedAt: '2026-09-22T16:07:00-04:00',
  });
  assert.equal(await run(job(TOPIC.PRODUCTS_UPDATE, older)), 'ignored');
  assert.equal((await repo.products.byId(PRODUCT_ID)).title, 'Renamed later');
});

// ─── Stage 5, step 5: discrepancies after the write (D-071 item 5) ─────────────

test('a title an operation wrote, changed by another program after it, is the operation\'s discrepancy; the webhook of our own write is none', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const {run} = processor();
  await run(job(TOPIC.PRODUCTS_CREATE, fixture('webhook-products-create.json')));
  const now = getPool(config, 'default').raw('NOW(3)');
  const [batchId] = await repo.raw('batches').insert({kind: 'bulk_edit', tool_id: 'catalog.bulk.edit', source: 'ui', actor: 'staff-a', status: 'done', finished_at: now});
  await repo.raw('changes').insert({
    batch_id: batchId, entity: 'product', entity_id: PRODUCT_ID, product_id: PRODUCT_ID, field: 'title',
    old_value: writeJson('HELLO WORLD 2026'), new_value: writeJson('Ours'), status: 'applied', applied_at: now,
    remote_applied_at: '2026-09-22 20:08:00.000',
  });

  const ours = variantOf('webhook-products-update.json', {title: 'Ours', updatedAt: '2026-09-22T16:08:00-04:00'});
  assert.equal(await run(job(TOPIC.PRODUCTS_UPDATE, ours)), 'done');
  assert.equal((await repo.discrepancies.ofOperation(batchId)).total, 0);

  const theirs = variantOf('webhook-products-update.json', {title: 'Renamed outside', updatedAt: '2026-09-22T16:10:00-04:00'});
  assert.equal(await run(job(TOPIC.PRODUCTS_UPDATE, theirs)), 'done');
  const [found] = (await repo.discrepancies.ofOperation(batchId)).rows;
  assert.deepEqual([found.source, found.field, found.our_value, found.their_value], ['after_write', 'title', 'Ours', 'Renamed outside']);
  assert.equal(found.shopify_updated_at.toISOString(), '2026-09-22T20:10:00.000Z');
  assert.deepEqual((await repo.operations.held()).map((held) => held.id), [Number(batchId)]);
});

// ─── D-049: delete, then a late update ────────────────────────────────────────

test('delete, then a late update of the same id: the product does not come back', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const {run, refetches} = processor();

  await run(job(TOPIC.PRODUCTS_CREATE, fixture('webhook-products-create.json')));
  assert.ok(await repo.products.byId(PRODUCT_ID));

  // The real twenty-byte delete body.
  assert.equal(await run(job(TOPIC.PRODUCTS_DELETE, fixture('webhook-products-delete.json'))), 'done');
  assert.equal(await repo.products.byId(PRODUCT_ID), undefined);

  // The real update body for the same product, arriving after the delete -
  // and newer-looking than anything, so only the tombstone can stop it.
  const late = variantOf('webhook-products-update.json', {updatedAt: '2026-09-22T23:59:59-04:00'});
  assert.equal(await run(job(TOPIC.PRODUCTS_UPDATE, late)), 'ignored');

  assert.equal(await repo.products.byId(PRODUCT_ID), undefined, 'the deleted product came back');
  assert.equal(await repo.variants.countForProduct(PRODUCT_ID), 0);
  // And a deleted product does not earn a re-fetch either.
  assert.deepEqual(refetches, []);
});

test('a delete for a product the mirror never held still leaves a tombstone', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const {run} = processor();

  await run(job(TOPIC.PRODUCTS_DELETE, fixture('webhook-products-delete.json')));
  assert.equal(await repo.mirror.isTombstoned(PRODUCT_ID), true);

  // Created and deleted between two syncs; its create arrives last.
  assert.equal(await run(job(TOPIC.PRODUCTS_CREATE, fixture('webhook-products-create.json'))), 'ignored');
  assert.equal(await repo.products.count(), 0);
});

// ─── D-043: bodies that cannot be trusted to be complete ──────────────────────

test('a body cut at 100 variants is not written; a full re-fetch is queued instead', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const body = fixture('webhook-products-update-150-variants-last-price.json');
  const {run, refetches} = processor();

  assert.equal(await run(job(TOPIC.PRODUCTS_UPDATE, body)), 'done');

  // Nothing written: a row built from 100 of 150 variants would carry a wrong
  // count and a wrong price range (S-34).
  assert.equal(await repo.products.byId(body.id), undefined);
  assert.equal(await repo.variants.count(), 0);

  assert.equal(refetches.length, 1);
  assert.equal(refetches[0].productId, body.id);
  assert.equal(refetches[0].shopId, TEST_SHOP_ID);
});

test('a variant missing from the body is not deleted; a re-fetch settles it', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const {run, refetches} = processor();

  // The mirror knows a product with two variants.
  const two = variantOf('webhook-products-create.json', {
    variants: (vs) => [vs[0], {...vs[0], id: vs[0].id + 1, admin_graphql_api_id: `gid://shopify/ProductVariant/${vs[0].id + 1}`, position: 2, title: 'Second'}],
  });
  await run(job(TOPIC.PRODUCTS_CREATE, two));
  assert.equal(await repo.variants.countForProduct(PRODUCT_ID), 2);

  // A later body brings one of them.
  const one = variantOf('webhook-products-update.json', {
    updatedAt: '2026-09-22T16:10:00-04:00',
    variants: (vs) => [vs[0]],
  });
  assert.equal(await run(job(TOPIC.PRODUCTS_UPDATE, one)), 'done');

  assert.equal(await repo.variants.countForProduct(PRODUCT_ID), 2, 'a variant was deleted on the say-so of a body');
  assert.equal(refetches.length, 1);
});

// ─── D-047: a shop that is not active ─────────────────────────────────────────

test('an uninstalled shop ignores product webhooks and counts them', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const {run} = processor({shop: shopRow({status: 'uninstalled'})});

  assert.equal(await run(job(TOPIC.PRODUCTS_CREATE, fixture('webhook-products-create.json'))), 'ignored');
  assert.equal(await run(job(TOPIC.PRODUCTS_DELETE, fixture('webhook-products-delete.json'))), 'ignored');

  assert.equal(await repo.products.count(), 0);
  assert.equal(await repo.mirror.isTombstoned(PRODUCT_ID), false);

  const counter = await repo.syncState.get(IGNORED_WEBHOOKS_KEY);
  assert.equal(counter.count, 2);
  assert.equal(counter.lastTopic, 'products/delete');
  assert.equal(counter.shopStatus, 'uninstalled');
});

test('a redacted shop, which has no database, ignores them without failing', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const {run} = processor({shop: shopRow({status: 'redacted', db_name: null})});
  assert.equal(await run(job(TOPIC.PRODUCTS_UPDATE, fixture('webhook-products-update.json'))), 'ignored');
});

// ─── D-045: the switch on the Diagnostics page ───────────────────────────────

test('paused product handlers skip every delivery, at warn, in development', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await repo.options.set(PRODUCT_WEBHOOKS_PAUSED_KEY, true);

  const log = silentLog();
  const {run} = processor({cfg: devConfig, log});

  assert.equal(await run(job(TOPIC.PRODUCTS_CREATE, fixture('webhook-products-create.json'))), 'ignored');
  assert.equal(await run(job(TOPIC.PRODUCTS_DELETE, fixture('webhook-products-delete.json'))), 'ignored');

  assert.equal(await repo.products.count(), 0);
  const warnings = log.entries.filter((e) => e.level === 'warn' && /paused/.test(e.m));
  assert.equal(warnings.length, 2, 'every skipped delivery must be visible');
});

test('the same switch does nothing outside development', async (t) => {
  if (!reachable) return t.skip(SKIP);

  // A value that reached a production database by accident must not switch
  // the product handlers off. The check is in the code, not only in the UI.
  await repo.options.set(PRODUCT_WEBHOOKS_PAUSED_KEY, true);

  const {run} = processor({cfg: config});
  assert.equal(await run(job(TOPIC.PRODUCTS_CREATE, fixture('webhook-products-create.json'))), 'done');
  assert.ok(await repo.products.byId(PRODUCT_ID));
});

// ─── Bodies that will never work ─────────────────────────────────────────────

test('a body that is not JSON fails once, not five times', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const {run, coreRepo} = processor();
  const error = await caughtAsync(() => run(job(TOPIC.PRODUCTS_UPDATE, '{"id": 1, broken')));

  assert.equal(error.name, 'UnrecoverableError');
  assert.equal(coreRepo.finished[0].status, 'failed');
});

test('a delete body without an id fails once, not five times', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const {run} = processor();
  const error = await caughtAsync(() => run(job(TOPIC.PRODUCTS_DELETE, {})));

  assert.equal(error.name, 'UnrecoverableError');
});
