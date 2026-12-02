// The mirror write path against the real MariaDB from docker-compose.
//
// What is being checked here is the behaviour of the DATABASE, not of our
// JavaScript: that an upsert really replaces a row instead of duplicating it,
// that DECIMAL(18,4) keeps a price, that a delete takes the variants with it,
// and that the rule from D-043 holds where it matters - a write that cannot
// prove it has the complete variant list removes nothing. A fake would prove
// none of that.
//
// Shop id 998 is used and dropped afterwards, next door to provision.test.js.

import test from 'node:test';
import assert from 'node:assert/strict';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createRepositories, dbDateTime} from '../src/core/db/tenant.js';
import {readJson} from '../src/core/db/json.js';
import {
  productRowFromNode,
  variantRowFromNode,
  applyVariantAggregates,
} from '../src/connectors/shopify/mapper.js';
import {testConfig, silentLog} from './helpers/env.js';
import {asLiveNode} from './helpers/fakes.js';

const config = testConfig();
const log = silentLog();

const TEST_SHOP_ID = 998;
const TEST_DB = buildTenantDbName(config, TEST_SHOP_ID);

const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

let reachable = false;
let repo = null;

// Bulk lines built by hand, held to the live export's fields
// (tests/helpers/fakes.js).
function productNode(id, overrides = {}) {
  return asLiveNode({
    id: `gid://shopify/Product/${id}`,
    title: `Product ${id}`,
    handle: `product-${id}`,
    status: 'ACTIVE',
    vendor: 'Aerobie',
    productType: 'Coffee gear',
    tags: ['travel'],
    variantsCount: {count: 1},
    featuredMedia: {preview: {image: {url: 'https://cdn.shopify.com/a.jpg'}}},
    updatedAt: '2026-09-22T10:00:00.000Z',
    ...overrides,
  }, 'product');
}

function variantNode(id, productId, overrides = {}) {
  return asLiveNode({
    id: `gid://shopify/ProductVariant/${id}`,
    __parentId: `gid://shopify/Product/${productId}`,
    title: 'Default Title',
    sku: `SKU-${id}`,
    price: '39.90',
    compareAtPrice: null,
    position: 1,
    selectedOptions: [{name: 'Title', value: 'Default Title'}],
    inventoryItem: {id: `gid://shopify/InventoryItem/${id}`},
    updatedAt: '2026-09-22T10:00:00.000Z',
    ...overrides,
  }, 'variant');
}

// A product group in the shape the bulk consumer and the webhook handler both
// produce: a mapped product row with its mapped variant rows.
function group(id, variantIds, productOverrides = {}, variantOverrides = {}) {
  const product = productRowFromNode(productNode(id, {
    variantsCount: {count: variantIds.length},
    ...productOverrides,
  }));
  const variants = variantIds.map((vid) =>
    variantRowFromNode(variantNode(vid, id, variantOverrides))
  );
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
  repo = createRepositories(config, TEST_DB);
});

test.beforeEach(async () => {
  if (!reachable) return;
  await repo.variants.table().del();
  await repo.products.table().del();
  await repo.raw('product_tombstones').del();
});

test.after(async () => {
  if (reachable) {
    await getPool(config, 'default')
      .raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(TEST_DB)}`)
      .catch(() => {});
  }
  await closePools();
});

test('a product and its variants land in the mirror', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const {product, variants} = group(1, [11, 12]);
  const result = await repo.mirror.writeProduct({product, variants, complete: true});

  assert.equal(result.variants, 2);

  const row = await repo.products.byId(1);
  assert.equal(row.title, 'Product 1');
  assert.equal(row.status, 'ACTIVE');
  assert.equal(row.tags, 'travel');
  assert.equal(row.variants_count, 2);
  // DECIMAL(18,4) comes back as a string from the driver; the value is what
  // matters, not the type it is carried in.
  assert.equal(Number(row.price_min), 39.9);
  assert.equal(Number(row.price_max), 39.9);
  assert.equal(row.image_url, 'https://cdn.shopify.com/a.jpg');
  // The timestamp survived the round trip as the UTC instant it was.
  assert.equal(new Date(row.updated_at_remote).toISOString(), '2026-09-22T10:00:00.000Z');

  const variantRows = await repo.variants.byProduct(1);
  assert.equal(variantRows.length, 2);
  assert.equal(Number(variantRows[0].price), 39.9);
  // JSON columns come back as text and are parsed once (I-086).
  assert.deepEqual(readJson(variantRows[0].selected_options), [
    {name: 'Title', value: 'Default Title'},
  ]);
  assert.equal(readJson(row.raw).handle, 'product-1');
});

// The acceptance item "a second full sync creates no duplicates".
test('writing the same product twice updates it instead of duplicating it', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const first = group(1, [11]);
  await repo.mirror.writeProduct({...first, complete: true});

  const second = group(1, [11], {title: 'Renamed'}, {price: '49.90'});
  await repo.mirror.writeProduct({...second, complete: true});

  assert.equal(await repo.products.count(), 1);
  assert.equal(await repo.variants.count(), 1);

  const row = await repo.products.byId(1);
  assert.equal(row.title, 'Renamed');
  assert.equal(Number(row.price_max), 49.9);
});

test('a value cleared in Shopify is cleared in the mirror, not left stale', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await repo.mirror.writeProduct({...group(1, [11]), complete: true});
  await repo.mirror.writeProduct({
    ...group(1, [11], {vendor: null, productType: null}),
    complete: true,
  });

  const row = await repo.products.byId(1);
  assert.equal(row.vendor, null);
  assert.equal(row.product_type, null);
});

// D-043: this is the rule that keeps a cut-short webhook body from deleting
// variants that are alive in Shopify.
test('an incomplete write never removes variants', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await repo.mirror.writeProduct({...group(1, [11, 12, 13]), complete: true});

  // A webhook body that brought only one of the three.
  const partial = group(1, [11]);
  const result = await repo.mirror.writeProduct({...partial, complete: false});

  assert.equal(result.variantsRemoved, 0);
  assert.equal(await repo.variants.countForProduct(1), 3);
});

test('a complete write removes the variants that are gone', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await repo.mirror.writeProduct({...group(1, [11, 12, 13]), complete: true});
  const result = await repo.mirror.writeProduct({...group(1, [11]), complete: true});

  assert.equal(result.variantsRemoved, 2);
  assert.equal(await repo.variants.countForProduct(1), 1);
});

test('a product that lost all its variants keeps none of them', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await repo.mirror.writeProduct({...group(1, [11, 12]), complete: true});

  const empty = group(1, []);
  const result = await repo.mirror.writeProduct({...empty, complete: true});

  assert.equal(result.variantsRemoved, 2);
  assert.equal(await repo.variants.countForProduct(1), 0);
});

test('a batch of products is written in one go', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const groups = [group(1, [11]), group(2, [21, 22]), group(3, [])];
  const result = await repo.mirror.writeProducts(groups, {complete: true});

  assert.deepEqual(
    {products: result.products, variants: result.variants},
    {products: 3, variants: 3}
  );
  assert.deepEqual(await repo.mirror.counts(), {products: 3, variants: 3});
});

test('deleting a product takes its variants with it and leaves the others alone', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await repo.mirror.writeProducts([group(1, [11, 12]), group(2, [21])], {complete: true});

  const removed = await repo.mirror.deleteProducts([1]);

  assert.deepEqual(removed, {products: 1, variants: 2, tombstones: 1});
  assert.deepEqual(await repo.mirror.counts(), {products: 1, variants: 1});
  assert.equal(await repo.products.byId(1), undefined);
  assert.ok(await repo.products.byId(2));
});

test('deleting nothing is not an error and touches nothing', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await repo.mirror.writeProducts([group(1, [11])], {complete: true});

  assert.deepEqual(await repo.mirror.deleteProducts([]), {products: 0, variants: 0, tombstones: 0});
  // An id the mirror never held still gets its tombstone: a product created
  // and deleted between two syncs has a late update coming, too.
  assert.deepEqual(await repo.mirror.deleteProducts([404]), {products: 0, variants: 0, tombstones: 1});
  assert.equal(await repo.products.count(), 1);
});

// How a full sync finds what Shopify no longer has: rows its own run did not
// touch. Whether they may then be deleted is D-044, and it is decided by the
// worker, not here.
test('products the run did not touch are found by their synced_at', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const old = dbDateTime(new Date('2026-09-20T10:00:00.000Z'));
  await repo.mirror.writeProducts([group(1, [11]), group(2, [21])], {
    complete: true,
    syncedAt: old,
  });

  const runStartedAt = dbDateTime(new Date('2026-09-22T10:00:00.000Z'));
  await repo.mirror.writeProducts([group(1, [11])], {
    complete: true,
    syncedAt: dbDateTime(new Date('2026-09-22T10:00:01.000Z')),
  });

  const stale = await repo.mirror.staleProductIds(runStartedAt);

  assert.deepEqual(stale, [2]);
});

// synced_at and a tombstone's deleted_at are compared with a run's start and a
// read's snapshot, which another worker process may take - so, given no times,
// the mirror stamps them from the database's clock (D-050).
test('a write and a delete given no times are stamped by the database clock', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const before = dbDateTime(await repo.clock.now());
  await repo.mirror.writeProducts([group(1, [11])], {complete: true});
  await repo.mirror.deleteProducts([2]);
  const after = dbDateTime(await repo.clock.now());

  const syncedAt = dbDateTime(new Date((await repo.products.byId(1)).synced_at));
  const tombstone = await repo.raw('product_tombstones').where({product_id: 2}).first();
  const deletedAt = dbDateTime(new Date(tombstone.deleted_at));

  assert.ok(syncedAt >= before && syncedAt <= after, `synced_at ${syncedAt} outside ${before} .. ${after}`);
  assert.ok(deletedAt >= before && deletedAt <= after, `deleted_at ${deletedAt} outside ${before} .. ${after}`);
});

test('the mirror knows how many variants it holds for a product', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await repo.mirror.writeProduct({...group(1, [11, 12, 13]), complete: true});

  // The column, as recorded from Shopify's own count.
  assert.equal(await repo.products.variantsCount(1), 3);
  // And the rows actually present.
  assert.equal(await repo.variants.countForProduct(1), 3);
  // A product we have never seen is not suspicious, it is unknown.
  assert.equal(await repo.products.variantsCount(404), null);
});

test('a product with thousands of variants is written in chunks without complaint', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const variantIds = Array.from({length: 600}, (_, i) => 1000 + i);
  const big = group(1, variantIds);

  const result = await repo.mirror.writeProduct({...big, complete: true});

  assert.equal(result.variants, 600);
  assert.equal(await repo.variants.countForProduct(1), 600);
});

// ─── Tombstones (D-049) ───────────────────────────────────────────────────────
//
// Shopify does not deliver webhooks in order and redelivers for up to four
// hours (S-33), so a products/update can arrive after the products/delete of
// the same product. Deletion in Shopify is irreversible, so that update must
// not bring the product back.

test('delete, then a late update of the same id: the product does not come back', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await repo.mirror.writeProduct({...group(1, [11, 12]), complete: true});
  const removed = await repo.mirror.deleteProducts([1]);

  assert.deepEqual(removed, {products: 1, variants: 2, tombstones: 1});
  assert.equal(await repo.mirror.isTombstoned(1), true);

  // The late update, exactly as a webhook would write it.
  const result = await repo.mirror.writeProduct({...group(1, [11, 12]), complete: false});

  assert.equal(result.skipped, 'tombstoned');
  assert.equal(await repo.products.byId(1), undefined, 'the product came back');
  assert.equal(await repo.variants.countForProduct(1), 0);
});

test('a create for a tombstoned id is refused the same way', async (t) => {
  if (!reachable) return t.skip(SKIP);

  // Created and deleted between two syncs: the mirror never held it, and the
  // delete still leaves a tombstone, because the late create must not make it.
  await repo.mirror.deleteProducts([7]);
  const result = await repo.mirror.writeProduct({...group(7, [71]), complete: false});

  assert.equal(result.skipped, 'tombstoned');
  assert.equal(await repo.products.count(), 0);
});

test('a bulk export snapshotted before a delete does not resurrect the product', async (t) => {
  if (!reachable) return t.skip(SKIP);

  // The export began at 10:00; the product was deleted at 10:05, while the
  // export was still running; the file, processed at 10:10, still contains it.
  await repo.mirror.deleteProducts([1], {deletedAt: '2026-09-22 10:05:00.000', now: Date.parse('2026-09-22T10:05:00Z')});

  const result = await repo.mirror.writeProducts([group(1, [11]), group(2, [21])], {
    complete: true,
    syncedAt: '2026-09-22 10:10:00.000',
    snapshotAt: '2026-09-22 10:00:00.000',
  });

  assert.equal(result.products, 1);
  assert.equal(result.skippedTombstoned, 1);
  // Which one: a reconciliation's page leaves it out of the rule of
  // discrepancies (D-102 item 2).
  assert.deepEqual(result.tombstoned, [1]);
  assert.equal(await repo.products.byId(1), undefined);
  assert.ok(await repo.products.byId(2));
  assert.equal(await repo.mirror.isTombstoned(1), true, 'the tombstone must survive');
});

// Deletion is irreversible, so a product seen in a read that BEGAN after its
// tombstone means the tombstone was wrong - most plausibly a full sync that
// removed a product it should not have. The authoritative read wins.
test('an authoritative read that began after the tombstone restores the product', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await repo.mirror.deleteProducts([1], {deletedAt: '2026-09-22 10:00:00.000', now: Date.parse('2026-09-22T10:00:00Z')});

  const result = await repo.mirror.writeProduct({
    ...group(1, [11]),
    complete: true,
    snapshotAt: '2026-09-22 11:00:00.000',
  });

  assert.equal(result.skipped, undefined);
  assert.equal(result.tombstoneCleared, true);
  assert.ok(await repo.products.byId(1));
  assert.equal(await repo.mirror.isTombstoned(1), false);
});

test('a webhook never outranks a tombstone, however late it is', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await repo.mirror.deleteProducts([1], {deletedAt: '2026-09-22 10:00:00.000', now: Date.parse('2026-09-22T10:00:00Z')});

  // No snapshotAt: a webhook body is not an authoritative read.
  const result = await repo.mirror.writeProducts([group(1, [11])], {complete: false});

  assert.equal(result.skippedTombstoned, 1);
  assert.equal(await repo.products.count(), 0);
});

test('tombstones older than seven days are pruned on the way past', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const now = Date.parse('2026-09-22T12:00:00.000Z');

  await repo.mirror.deleteProducts([1], {deletedAt: '2026-09-14 12:00:00.000', now});
  await repo.mirror.deleteProducts([2], {deletedAt: '2026-09-20 12:00:00.000', now});

  // Eight days old: gone. Two days old: kept. Pruned by the second delete,
  // with no scheduler involved.
  assert.equal(await repo.mirror.isTombstoned(1), false);
  assert.equal(await repo.mirror.isTombstoned(2), true);
});

test('a repeated delete delivery refreshes the tombstone rather than failing', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await repo.mirror.deleteProducts([1], {deletedAt: '2026-09-22 10:00:00.000', now: Date.parse('2026-09-22T10:00:00Z')});
  await repo.mirror.deleteProducts([1], {deletedAt: '2026-09-22 10:30:00.000', now: Date.parse('2026-09-22T10:30:00Z')});

  const row = await repo.raw('product_tombstones').where({product_id: 1}).first();
  assert.equal(new Date(row.deleted_at).toISOString(), '2026-09-22T10:30:00.000Z');
});

// ─── An older version never overwrites a newer one (ARCHITECTURE §7) ─────────

test('an older version of a product does not overwrite a newer one', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await repo.mirror.writeProduct({
    ...group(1, [11], {title: 'New', updatedAt: '2026-09-22T12:00:00.000Z'}),
    complete: false,
  });

  const result = await repo.mirror.writeProduct({
    ...group(1, [11], {title: 'Old', updatedAt: '2026-09-22T11:00:00.000Z'}),
    complete: false,
  });

  assert.equal(result.skipped, 'older');
  assert.equal((await repo.products.byId(1)).title, 'New');
});

// updated_at has one-second precision (S-32). Two versions of the same second
// cannot be told apart by it, and ARCHITECTURE applies the second one. That is
// the exact case Q-021 asks about; until it is answered, this is the rule.
test('a version of the same second is applied, as the rule stands today', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await repo.mirror.writeProduct({
    ...group(1, [11], {title: 'First', updatedAt: '2026-09-22T12:00:00.000Z'}),
    complete: false,
  });
  await repo.mirror.writeProduct({
    ...group(1, [11], {title: 'Second', updatedAt: '2026-09-22T12:00:00.000Z'}),
    complete: false,
  });

  assert.equal((await repo.products.byId(1)).title, 'Second');
});

// The case a webhook-only rule would miss: an export snapshotted before a
// change, written after that change's webhook.
test('a bulk export older than a webhook does not roll the product back', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await repo.mirror.writeProduct({
    ...group(1, [11], {title: 'From the webhook', updatedAt: '2026-09-22T10:05:00.000Z'}),
    complete: false,
  });

  const result = await repo.mirror.writeProducts(
    [group(1, [11], {title: 'From the export', updatedAt: '2026-09-22T10:00:00.000Z'})],
    {complete: true, syncedAt: '2026-09-22 10:10:00.000', snapshotAt: '2026-09-22 10:00:00.000'}
  );

  assert.equal(result.skippedOlder, 1);
  assert.equal((await repo.products.byId(1)).title, 'From the webhook');
});

// And the reason the bulk path touches rows it skips: without it, the end of
// the run would find the product untouched and delete it as missing - a live
// product, present in the very export being processed.
test('a product skipped as older by an export is not then deleted as missing', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await repo.mirror.writeProduct({
    ...group(1, [11], {updatedAt: '2026-09-22T10:05:00.000Z'}),
    complete: false,
    syncedAt: '2026-09-22 10:05:01.000',
  });

  const runStartedAt = '2026-09-22 10:06:00.000';

  await repo.mirror.writeProducts(
    [group(1, [11], {updatedAt: '2026-09-22T10:00:00.000Z'})],
    {complete: true, syncedAt: '2026-09-22 10:10:00.000', snapshotAt: runStartedAt}
  );

  assert.deepEqual(await repo.mirror.staleProductIds(runStartedAt), []);
});

// ─── Q-021: two webhooks of the same product in the same second ──────────────
//
// updated_at has one-second precision; X-Shopify-Triggered-At has more. The
// event time orders two WEBHOOKS of one product with equal updated_at - and
// nothing else (D-050).

const SAME_SECOND = '2026-09-22T20:06:01.000Z';
const EARLIER_EVENT = '2026-09-22 20:06:00.877847';
const LATER_EVENT = '2026-09-22 20:06:01.784692';

async function remoteEventAt(id) {
  const row = await repo.products
    .table()
    .where({id})
    .first(repo.raw('products').client.raw('CAST(`remote_event_at` AS CHAR) AS e'));
  return row?.e ?? null;
}

test('the later-triggered of two same-second webhooks wins, whatever order they arrive in', async (t) => {
  if (!reachable) return t.skip(SKIP);

  // The update (triggered later) arrives first...
  await repo.mirror.writeProduct({
    ...group(1, [11], {title: 'After the update', updatedAt: SAME_SECOND}),
    eventAt: LATER_EVENT,
  });

  // ...and the create (triggered earlier, same updated_at) arrives second.
  const result = await repo.mirror.writeProduct({
    ...group(1, [11], {title: 'As created', updatedAt: SAME_SECOND}),
    eventAt: EARLIER_EVENT,
  });

  assert.equal(result.skipped, 'older');
  assert.equal((await repo.products.byId(1)).title, 'After the update');
  assert.equal(await remoteEventAt(1), LATER_EVENT);
});

test('in the right order, the later webhook of the same second is applied', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await repo.mirror.writeProduct({...group(1, [11], {title: 'As created', updatedAt: SAME_SECOND}), eventAt: EARLIER_EVENT});
  await repo.mirror.writeProduct({...group(1, [11], {title: 'After the update', updatedAt: SAME_SECOND}), eventAt: LATER_EVENT});

  assert.equal((await repo.products.byId(1)).title, 'After the update');
});

test('a same-second webhook without an event time falls back to the plain rule', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await repo.mirror.writeProduct({...group(1, [11], {title: 'First', updatedAt: SAME_SECOND}), eventAt: LATER_EVENT});
  await repo.mirror.writeProduct({...group(1, [11], {title: 'No header', updatedAt: SAME_SECOND}), eventAt: null});

  assert.equal((await repo.products.byId(1)).title, 'No header');
});

// An export or a re-fetch carries no event time. It keeps the stored one while
// updated_at stays in the same second - so a late webhook of that second is
// still recognised as older - and clears it once updated_at moves on.
test('an authoritative write keeps the event time within the same second and drops it after', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await repo.mirror.writeProduct({...group(1, [11], {title: 'Webhook', updatedAt: SAME_SECOND}), eventAt: LATER_EVENT});

  // A re-fetch of the same second.
  await repo.mirror.writeProduct({
    ...group(1, [11], {title: 'Re-fetched', updatedAt: SAME_SECOND}),
    complete: true,
    snapshotAt: '2026-09-22 20:06:05.000',
  });
  assert.equal(await remoteEventAt(1), LATER_EVENT);

  // A late webhook of that second, triggered before the one already applied.
  const late = await repo.mirror.writeProduct({
    ...group(1, [11], {title: 'Late and older', updatedAt: SAME_SECOND}),
    eventAt: EARLIER_EVENT,
  });
  assert.equal(late.skipped, 'older');
  assert.equal((await repo.products.byId(1)).title, 'Re-fetched');

  // A re-fetch of a later second: the old event time no longer belongs to
  // this row's updated_at, and goes.
  await repo.mirror.writeProduct({
    ...group(1, [11], {title: 'Re-fetched later', updatedAt: '2026-09-22T20:07:00.000Z'}),
    complete: true,
    snapshotAt: '2026-09-22 20:07:05.000',
  });
  assert.equal(await remoteEventAt(1), null);
});

// ─── Midnight and noon (S-49) ─────────────────────────────────────────────────
//
// Shopify moves a product's updatedAt about 12 hours after each change (S-49),
// and a jump of that size looks like an AM/PM mix-up on our side. This pins the
// reconcile's write path and the list's sorting at both ends of the day, with
// the very values of S-49: Shopify's string goes in, the same instant comes
// out, and the order is the order of the instants.
test('updatedAt around midnight and noon is kept as the instant Shopify gave, and sorts by it', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const given = {
    1: '2026-09-24T00:13:08Z', // after midnight: an AM/PM slip would make it noon
    2: '2026-09-23T12:13:03Z', // just after noon: a slip would make it midnight
    3: '2026-09-23T23:05:50Z',
  };
  await repo.mirror.writeProducts(
    Object.entries(given).map(([id, updatedAt]) => group(Number(id), [Number(id) * 10], {updatedAt})),
    {complete: true, snapshotAt: '2026-09-24 12:28:50.000'}
  );

  for (const [id, updatedAt] of Object.entries(given)) {
    const row = await repo.products.byId(Number(id));
    assert.equal(new Date(row.updated_at_remote).toISOString(), new Date(updatedAt).toISOString(), `product ${id}`);
  }

  const {rows} = await repo.products.list({page: 1, perPage: 50, search: '', orderBy: 'updated_at_remote', order: 'asc'});
  assert.deepEqual(rows.map((row) => Number(row.id)), [2, 3, 1], 'noon, then late evening, then after midnight');
});

// ─── A mass operation's write from a light answer (stage 5, step 4) ──────────

test('a light answer writes the fields it carries, the product\'s updatedAt and the price range; the rest of the row stays', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await repo.mirror.writeProduct({...group(1, [11, 12]), complete: true});

  const variantsWritten = await repo.mirror.writeFields({
    productId: 1,
    updatedAt: '2026-09-22 10:05:00.000',
    variants: [{id: 11, columns: {price: 12.5}}],
  });
  assert.deepEqual(variantsWritten, {variants: 1});
  // Read back as the repositories hand money out: in the digits of the currency (D-109).
  assert.deepEqual((await repo.variants.byProduct(1)).map((v) => [Number(v.id), v.price, v.sku]), [[11, '12.50', 'SKU-11'], [12, '39.90', 'SKU-12']]);
  let product = await repo.products.byId(1);
  assert.deepEqual([product.price_min, product.price_max], ['12.50', '39.90'], 'the range from the prices held now');
  assert.equal(new Date(product.updated_at_remote).toISOString(), '2026-09-22T10:05:00.000Z');

  await repo.mirror.writeFields({productId: 1, updatedAt: '2026-09-22 10:06:00.000', product: {title: 'Renamed'}});
  product = await repo.products.byId(1);
  assert.deepEqual([product.title, product.vendor, product.price_min], ['Renamed', 'Aerobie', '12.50'], 'only the field written');
});

test('a light answer older than the mirror, or for a product the mirror does not hold, is left alone', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await repo.mirror.writeProduct({...group(1, [11]), complete: true});

  assert.deepEqual(
    await repo.mirror.writeFields({productId: 1, updatedAt: '2026-09-22 09:59:59.000', product: {title: 'Stale'}}),
    {skipped: 'older', variants: 0}
  );
  assert.equal((await repo.products.byId(1)).title, 'Product 1');

  // Not created from a light answer: its webhook and re-fetch bring the whole
  // product - and a deleted one is not brought back.
  assert.deepEqual(
    await repo.mirror.writeFields({productId: 2, updatedAt: '2026-09-22 10:05:00.000', product: {title: 'Nobody'}}),
    {skipped: 'absent', variants: 0}
  );
  await repo.mirror.deleteProducts([1], {deletedAt: '2026-09-22 10:07:00.000', now: Date.parse('2026-09-22T10:07:00Z')});
  assert.deepEqual(
    await repo.mirror.writeFields({productId: 1, updatedAt: '2026-09-22 10:08:00.000', product: {title: 'Back?'}}),
    {skipped: 'absent', variants: 0}
  );
  assert.equal(await repo.products.byId(1), undefined);
});

test('a light answer names only columns a field writes: anything else is refused before a statement', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const refused = (input) => assert.rejects(() => repo.mirror.writeFields({productId: 1, updatedAt: '2026-09-22 10:05:00.000', ...input}), TypeError);
  await refused({product: {updated_at_remote: '2026-09-22 11:00:00.000'}});
  await refused({product: {no_such_column: 1}});
  await refused({variants: [{id: 11, columns: {product_id: 2}}]});
  await refused({variants: [{id: 11, columns: {'price`': 1}}]});
});
