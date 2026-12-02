// Clock skew between this server and Shopify (D-050).
//
// On stage 0 the Windows host ran 13 s behind Shopify (S-19). Any comparison of
// a Shopify timestamp with one of ours would break on short races by that much.
// The rule is therefore absolute: Shopify's clock (updated_at,
// X-Shopify-Triggered-At) is compared only with Shopify's clock, ours
// (runStartedAt, a snapshot's start, a tombstone's deleted_at, synced_at) only
// with ours.
//
// Every test here stages a race with a 15 s skew in which a cross-clock
// comparison gives the WRONG answer, shows that the trap is real, and checks
// the code gives the right one. Real MariaDB, shop id 996.

import test from 'node:test';
import assert from 'node:assert/strict';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createRepositories} from '../src/core/db/tenant.js';
import {
  productRowFromNode,
  variantRowFromNode,
  applyVariantAggregates,
  toDbDateTime,
} from '../src/connectors/shopify/mapper.js';
import {eventTimeFromHeader} from '../src/connectors/shopify/webhooks.js';
import {testConfig, silentLog} from './helpers/env.js';
import {asLiveNode} from './helpers/fakes.js';

const config = testConfig();
const TEST_SHOP_ID = 996;
const TEST_DB = buildTenantDbName(config, TEST_SHOP_ID);
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

const SKEW_SECONDS = 15;

let reachable = false;
let repo = null;

// "Our" clock and "Shopify's" clock for one race. Both are expressed as the
// strings the database stores; `shopify(t)` is what Shopify's clock reads when
// ours reads `t`, given the skew.
function clocks({oursAheadBy}) {
  const base = Date.parse('2026-09-22T10:00:00.000Z');
  return {
    ours: (seconds) => toDbDateTime(new Date(base + seconds * 1000)),
    shopifyIso: (seconds) => new Date(base + (seconds - oursAheadBy) * 1000).toISOString(),
  };
}

function productAt(id, {title = `Product ${id}`, updatedAtIso}) {
  const product = productRowFromNode(asLiveNode({
    id: `gid://shopify/Product/${id}`,
    title,
    handle: `p-${id}`,
    status: 'ACTIVE',
    vendor: null,
    productType: null,
    tags: [],
    variantsCount: {count: 1},
    featuredMedia: null,
    updatedAt: updatedAtIso,
  }, 'product'));
  const variants = [
    variantRowFromNode(asLiveNode({
      id: `gid://shopify/ProductVariant/${id}1`,
      __parentId: `gid://shopify/Product/${id}`,
      title: 'Default Title',
      sku: null,
      price: '10.00',
      compareAtPrice: null,
      position: 1,
      selectedOptions: [],
      inventoryItem: null,
      updatedAt: updatedAtIso,
    }, 'variant')),
  ];
  applyVariantAggregates(product, variants);
  return {product, variants};
}

test.before(async () => {
  try {
    await getPool(config, 'default').raw('SELECT 1');
    reachable = true;
  } catch {
    return;
  }
  await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(TEST_DB)}`);
  await provisionShopDatabase(config, TEST_SHOP_ID, {log: silentLog()});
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
    await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(TEST_DB)}`).catch(() => {});
  }
  await closePools();
});

// Staleness at the end of a full sync: synced_at (ours) against runStartedAt
// (ours). Never updated_at (Shopify's) against runStartedAt (ours).
test('our clock 15 s ahead: a product updated during the run is not deleted as missing', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const {ours, shopifyIso} = clocks({oursAheadBy: SKEW_SECONDS});

  // The run starts at 10:00:10 on our clock - 09:59:55 on Shopify's.
  const runStartedAt = ours(10);
  // The merchant edits the product when our clock reads 10:00:15 - that is
  // 10:00:00 on Shopify's - AFTER the run started, and the export carries the
  // edit. The file is written at 10:00:20, ours.
  const edited = productAt(1, {updatedAtIso: shopifyIso(15)});

  // The trap: numerically the product's updated_at (10:00:00) is BEFORE
  // runStartedAt (10:00:10). A rule "updated_at_remote < runStartedAt means
  // missing" would delete a product that was edited during the run.
  assert.ok(edited.product.updated_at_remote < runStartedAt, 'the race did not reproduce');

  await repo.mirror.writeProducts([edited], {complete: true, syncedAt: ours(20), snapshotAt: runStartedAt});

  assert.deepEqual(await repo.mirror.staleProductIds(runStartedAt), []);
  assert.ok(await repo.products.byId(1));
});

// A tombstone (ours) against the start of a re-fetch (ours). Never against the
// product's updated_at (Shopify's).
test('our clock 15 s behind: a re-fetch that began before the delete does not bring the product back', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const {ours, shopifyIso} = clocks({oursAheadBy: -SKEW_SECONDS});

  // The re-fetch starts reading at 10:00:00 ours.
  const snapshotAt = ours(0);
  // The delete is processed at 10:00:05 ours - after the read began.
  await repo.mirror.deleteProducts([2], {deletedAt: ours(5), now: Date.parse('2026-09-22T10:00:05Z')});
  // The read returns the product as it was, last changed at 10:00:18 on
  // Shopify's clock - which is 10:00:03 on ours, before the deletion.
  const fetched = productAt(2, {updatedAtIso: shopifyIso(3)});

  // The trap: numerically the product changed AFTER the tombstone. A rule
  // "updated after it was deleted, so it is alive again" would resurrect it.
  assert.ok(fetched.product.updated_at_remote > ours(5), 'the race did not reproduce');

  const result = await repo.mirror.writeProduct({...fetched, complete: true, snapshotAt});

  assert.equal(result.skipped, 'tombstoned');
  assert.equal(await repo.products.byId(2), undefined);
  assert.equal(await repo.mirror.isTombstoned(2), true);
});

// X-Shopify-Triggered-At (Shopify's) against X-Shopify-Triggered-At
// (Shopify's). Never against when the delivery reached us.
test('whatever our clock says, two same-second webhooks are ordered by Shopify\'s event time', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const {ours, shopifyIso} = clocks({oursAheadBy: -SKEW_SECONDS});
  const sameSecond = shopifyIso(1).replace(/\.\d{3}Z$/, '.000Z');

  // The later event reaches us first, the earlier one second.
  await repo.mirror.writeProduct({
    ...productAt(3, {title: 'Later event', updatedAtIso: sameSecond}),
    syncedAt: ours(0),
    eventAt: eventTimeFromHeader('2026-09-22T10:00:16.784692588Z'),
  });
  const second = await repo.mirror.writeProduct({
    ...productAt(3, {title: 'Earlier event', updatedAtIso: sameSecond}),
    syncedAt: ours(1),
    eventAt: eventTimeFromHeader('2026-09-22T10:00:15.877847750Z'),
  });

  // Arrival order - or synced_at, our clock - would have picked the second.
  assert.equal(second.skipped, 'older');
  assert.equal((await repo.products.byId(3)).title, 'Later event');
});

// An event time is not compared with synced_at either: after a re-fetch there
// is no webhook to order against, and a same-second webhook falls back to the
// plain rule.
test('our clock 15 s ahead: a same-second webhook after a re-fetch is not judged against synced_at', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const {ours, shopifyIso} = clocks({oursAheadBy: SKEW_SECONDS});
  const second = shopifyIso(20).replace(/\.\d{3}Z$/, '.000Z');

  // The re-fetch writes at 10:00:20 on our clock.
  await repo.mirror.writeProduct({
    ...productAt(4, {title: 'Re-fetched', updatedAtIso: second}),
    complete: true,
    snapshotAt: ours(19),
    syncedAt: ours(20),
  });

  // A webhook of the same second, triggered on Shopify at what reads as
  // 10:00:05.600 - numerically 20.000 - 5.600 = 14.4 s before synced_at.
  const eventAt = eventTimeFromHeader(shopifyIso(20).replace(/\.\d{3}Z$/, '.600000000Z'));
  assert.ok(eventAt < ours(20), 'the race did not reproduce');

  const result = await repo.mirror.writeProduct({
    ...productAt(4, {title: 'From the webhook', updatedAtIso: second}),
    eventAt,
  });

  assert.equal(result.skipped, undefined);
  assert.equal((await repo.products.byId(4)).title, 'From the webhook');
});
