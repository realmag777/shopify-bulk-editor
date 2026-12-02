// JSON columns, one way in and one way out (I-086), against the real MariaDB.
//
// Left to itself the driver hands a JSON column back already parsed - a JSON
// string as a plain string - and a second parse turned "10.00" into 10 and a
// title into null, without a word in the log (TROUBLESHOOTING item 26). Now both
// connections read JSON as text (jsonStrings) and one helper parses it once
// (src/core/db/json.js).
//
// Held here for every JSON column the project has: each awkward value goes in
// through the column's write path and must come back unchanged through its
// read path. The columns are taken from the database itself, so a JSON column
// added later without a round trip below fails the guard.
//
// Shop id 988, database sbe_t_988, dropped afterwards; the diagnostics
// extension's table is migrated into it as for a shop that has it.

import test from 'node:test';
import assert from 'node:assert/strict';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createRepositories} from '../src/core/db/tenant.js';
import {loadExtensionManifests, migrateExtension, withMigrationConnection} from '../src/core/db/migrate.js';
import {readJson, writeJson} from '../src/core/db/json.js';
import {createInlineEdit} from '../src/core/changes/journal.js';
import {productRowFromNode, variantRowFromNode, applyVariantAggregates} from '../src/connectors/shopify/mapper.js';
import {testConfig, silentLog} from './helpers/env.js';
import {asLiveNode} from './helpers/fakes.js';
import {shopRow} from './helpers/shop.js';
import {coreShop} from './helpers/core.js';

const config = testConfig();
const log = silentLog();

const TEST_SHOP_ID = 988;
const TEST_DB = buildTenantDbName(config, TEST_SHOP_ID);
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

// Strings that look like other JSON types, and every type.
const VALUES = [
  '10.00',
  'null',
  'true',
  'Fish & "Chips" — ✓',
  '',
  12.5,
  0,
  {a: 1, b: 'x', c: null, d: [true]},
  [1, '2', null, {e: false}],
];

let reachable = false;
let repo = null;

const PRODUCT = 1;
const VARIANT = 11;

function mirrorRows({raw = {}, variantRaw = {}, selectedOptions = []} = {}) {
  const product = productRowFromNode(asLiveNode({
    id: `gid://shopify/Product/${PRODUCT}`,
    title: 'Product',
    handle: 'product',
    status: 'ACTIVE',
    vendor: 'Vendor',
    productType: 'Gear',
    tags: [],
    variantsCount: {count: 1},
    featuredMedia: null,
    updatedAt: '2026-09-24T10:00:00Z',
  }, 'product'));
  const variant = variantRowFromNode(asLiveNode({
    id: `gid://shopify/ProductVariant/${VARIANT}`,
    __parentId: `gid://shopify/Product/${PRODUCT}`,
    title: 'Default Title',
    sku: 'SKU',
    price: '10.00',
    compareAtPrice: null,
    position: 1,
    selectedOptions: [{name: 'Title', value: 'Default Title'}],
    inventoryItem: {id: `gid://shopify/InventoryItem/${VARIANT}`},
    updatedAt: '2026-09-24T10:00:00Z',
  }, 'variant'));
  applyVariantAggregates(product, [variant]);
  // The values under test, in place of what the mapper put there - through
  // the same writer as any other row.
  product.raw = writeJson(raw);
  variant.raw = writeJson(variantRaw);
  variant.selected_options = writeJson(selectedOptions);
  return {product, variants: [variant]};
}

const edit = (oldValue, newValue) => createInlineEdit({repo, userId: 'staff-json'}, {
  entity: 'product', entityId: PRODUCT, productId: PRODUCT, field: 'title', oldValue, newValue,
});

// A number no earlier round trip took: the operation, change and key of a
// discrepancy or an event.
let lastKey = 900_000;
const nextKey = () => (lastKey += 1);
const afterWrite = (batchId, {ourValue = 'x', theirValue = 'y'}) => ({
  batchId,
  change: {id: batchId, product_id: PRODUCT, entity: 'product', entity_id: PRODUCT, field: 'title'},
  ourValue,
  theirValue,
  writtenAt: '2026-09-29 10:00:00.000',
  shopifyUpdatedAt: '2026-09-29 10:05:00.000',
});

// Each JSON column: write `value` the way the application writes it, read it
// back the way the application reads it.
const ROUND_TRIPS = {
  'sync_state.state_value': async (value) => {
    await repo.syncState.set('json-check', value);
    return repo.syncState.get('json-check');
  },
  'options.option_value': async (value) => {
    await repo.options.set('json-check', value);
    return repo.options.get('json-check');
  },
  'user_prefs.pref_value': async (value) => {
    await repo.prefs.set('staff-json', 'json-check', value);
    return repo.prefs.get('staff-json', 'json-check');
  },
  'changes.old_value': async (value) => {
    await repo.changes.table().del();
    const {change} = await edit(value, 'x');
    return (await repo.changes.byId(change.id)).old_value;
  },
  'changes.new_value': async (value) => {
    await repo.changes.table().del();
    const {change} = await edit('x', value);
    return (await repo.changes.byId(change.id)).new_value;
  },
  'changes.remote_value_at_conflict': async (value) => {
    await repo.changes.table().del();
    const {change} = await edit('x', 'y');
    await repo.changes.markConflict(change.id, value);
    return (await repo.changes.byId(change.id)).remote_value_at_conflict;
  },
  'products.raw': async (value) => {
    await repo.mirror.writeProduct({...mirrorRows({raw: value}), complete: true});
    return readJson((await repo.products.byId(PRODUCT)).raw);
  },
  'variants.raw': async (value) => {
    await repo.mirror.writeProduct({...mirrorRows({variantRaw: value}), complete: true});
    return readJson((await repo.variants.byProduct(PRODUCT))[0].raw);
  },
  'variants.selected_options': async (value) => {
    await repo.mirror.writeProduct({...mirrorRows({selectedOptions: value}), complete: true});
    return readJson((await repo.variants.byProduct(PRODUCT))[0].selected_options);
  },
  // The draft of a mass operation (stage 5, step 2; tenant/006).
  'operation_drafts.params': async (value) => {
    const id = await repo.drafts.start({toolId: 'catalog.bulk.edit', actor: 'staff-json', field: 'price', action: 'set', params: value, selection: {kind: 'search'}});
    return (await repo.drafts.byId(id)).params;
  },
  'operation_drafts.selection': async (value) => {
    const id = await repo.drafts.start({toolId: 'catalog.bulk.edit', actor: 'staff-json', field: 'price', action: 'set', params: {}, selection: value});
    return (await repo.drafts.byId(id)).selection;
  },
  'operation_drafts.reasons': async (value) => {
    const id = await repo.drafts.start({toolId: 'catalog.bulk.edit', actor: 'staff-json', field: 'price', action: 'set', params: {}, selection: {}});
    await repo.drafts.finish(id, {products: 0, productsChanging: 0, items: 0, change: 0, same: 0, invalid: 0, reasons: value});
    return (await repo.drafts.byId(id)).reasons;
  },
  // Stage 9, step 2b (tenant/021): what a preview noted, by kind.
  'operation_drafts.notes': async (value) => {
    const id = await repo.drafts.start({toolId: 'catalog.bulk.edit', actor: 'staff-json', field: 'compare_at_price', action: 'set', params: {}, selection: {}});
    await repo.drafts.finish(id, {products: 0, productsChanging: 0, items: 0, change: 0, same: 0, invalid: 0, reasons: {}, notes: value});
    return (await repo.drafts.byId(id)).notes;
  },
  // A draft of titles: a price's value is handed out in the digits of the
  // currency (D-109; money-digits.test.js) - the round trip here is the JSON's.
  'operation_draft_items.old_value': async (value) => {
    const id = await repo.drafts.start({toolId: 'catalog.bulk.edit', actor: 'staff-json', field: 'title', action: 'set', params: {}, selection: {}});
    await repo.drafts.addItems(id, 0, [{productId: PRODUCT, variantId: null, outcome: 'same', oldValue: value, newValue: 'x'}]);
    return (await repo.drafts.items(id)).rows[0].old_value;
  },
  'operation_draft_items.new_value': async (value) => {
    const id = await repo.drafts.start({toolId: 'catalog.bulk.edit', actor: 'staff-json', field: 'title', action: 'set', params: {}, selection: {}});
    await repo.drafts.addItems(id, 0, [{productId: PRODUCT, variantId: null, outcome: 'change', oldValue: 'x', newValue: value}]);
    return (await repo.drafts.items(id)).rows[0].new_value;
  },
  // A mass operation's batch (stage 5, step 3; tenant/007): what was started,
  // the draft's parameters among it.
  'batches.description': async (value) => {
    const id = await repo.drafts.start({toolId: 'catalog.bulk.edit', actor: 'staff-json', field: 'price', action: 'set', params: value, selection: {}});
    await repo.drafts.finish(id, {products: 0, productsChanging: 0, items: 0, change: 0, same: 0, invalid: 0, reasons: {}});
    const {batchId} = await repo.operations.enqueue({draftId: id, actor: 'staff-json', toolId: 'catalog.bulk.edit'});
    return (await repo.operations.byId(batchId)).description.params;
  },
  'ext_diagnostics_events.detail': async (value) => {
    const [id] = await repo.raw('ext_diagnostics_events').insert({kind: 'json_check', detail: writeJson(value)});
    return readJson((await repo.raw('ext_diagnostics_events').where({id}).first()).detail);
  },
  // Discrepancies and events (stage 5, step 5; tenant/008). Each value its own
  // operation, change and event, so none is a copy of another by its key.
  'discrepancies.our_value': async (value) => {
    const batchId = nextKey();
    await repo.discrepancies.recordAfterWrite(afterWrite(batchId, {ourValue: value}));
    return (await repo.discrepancies.ofOperation(batchId)).rows[0].our_value;
  },
  'discrepancies.their_value': async (value) => {
    const batchId = nextKey();
    await repo.discrepancies.recordAfterWrite(afterWrite(batchId, {theirValue: value}));
    return (await repo.discrepancies.ofOperation(batchId)).rows[0].their_value;
  },
  'events.reactions': async (value) => {
    const key = `json-check:${nextKey()}`;
    await repo.events.raise({source: 'platform', type: 'json.check', severity: 'info', key, reactions: value, data: {}});
    return (await repo.events.byKey(key)).reactions;
  },
  'events.data': async (value) => {
    const key = `json-check:${nextKey()}`;
    await repo.events.raise({source: 'platform', type: 'json.check', severity: 'info', key, reactions: [], data: value});
    return (await repo.events.byKey(key)).data;
  },
};

// The JSON columns of a schema, from the database: MariaDB keeps JSON as
// LONGTEXT with a json_valid() check, and the checks name the columns.
async function jsonColumnsOf(schema) {
  const [rows] = await getPool(config, 'default').raw(
    'SELECT TABLE_NAME AS t, CHECK_CLAUSE AS c FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = ?',
    [schema]
  );
  return rows
    .map((row) => ({table: row.t, column: /json_valid\(`([^`]+)`\)/i.exec(row.c)?.[1]}))
    .filter((row) => row.column)
    .map((row) => `${row.table}.${row.column}`)
    .sort();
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
  const diagnostics = (await loadExtensionManifests()).find((manifest) => manifest.slug === 'diagnostics');
  const migrated = await migrateExtension(config, TEST_DB, diagnostics, {log});
  if (migrated.error) throw migrated.error;
  // Its row in the tests' sbe_core: an edit reserves its point (stage 7, step 3).
  const shop = shopRow({id: TEST_SHOP_ID});
  await coreShop(config, shop);
  repo = createRepositories(config, TEST_DB, {shop});
  await repo.mirror.writeProduct({...mirrorRows(), complete: true});
});

test.after(async () => {
  if (reachable) {
    await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(TEST_DB)}`).catch(() => {});
  }
  await closePools();
});

// ─── The helper ───────────────────────────────────────────────────────────────

test('readJson parses the text once, and refuses anything that is not text', () => {
  assert.equal(readJson('"10.00"'), '10.00');
  assert.equal(readJson('"null"'), 'null');
  assert.equal(readJson('10.00'), 10);
  assert.deepEqual(readJson('{"a":[1]}'), {a: [1]});
  assert.equal(readJson(null), null);
  assert.equal(readJson(undefined), null);

  // An already parsed value means the text never got here - a connection
  // without jsonStrings - and parsing on would be the old silent guess.
  for (const parsed of [10, {a: 1}, [1], true]) {
    assert.throws(() => readJson(parsed), TypeError, JSON.stringify(parsed));
  }
  // A plain string that is not JSON text is not quietly turned into null.
  assert.throws(() => readJson('New title'), SyntaxError);

  assert.equal(writeJson('10.00'), '"10.00"');
  assert.equal(writeJson(null), 'null');
  assert.throws(() => writeJson(undefined), TypeError);
});

// ─── The connections ──────────────────────────────────────────────────────────

test('both connections hand JSON back as text', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const [main] = await getPool(config, 'default').raw('SELECT JSON_OBJECT(\'a\', 1) AS j, JSON_QUOTE(\'10.00\') AS s');
  assert.equal(typeof main[0].j, 'string', 'the main pool');
  assert.equal(main[0].s, '"10.00"');

  const migration = await withMigrationConnection(config, TEST_DB, (conn) => conn.raw('SELECT JSON_OBJECT(\'a\', 1) AS j'));
  assert.equal(typeof migration[0][0].j, 'string', 'the migration connection');
});

// ─── Every column ─────────────────────────────────────────────────────────────

test('every JSON column of the shop database and of sbe_core has its round trip here', async (t) => {
  if (!reachable) return t.skip(SKIP);
  assert.deepEqual(await jsonColumnsOf(TEST_DB), Object.keys(ROUND_TRIPS).sort());
  // sbe_core belongs to the running app and no test writes to it: its one JSON
  // column has its round trip on a copy of sbe_core, in tests/points-store.test.js.
  assert.deepEqual(await jsonColumnsOf(config.db.coreName), ['partner_feed.seen_ids'], 'sbe_core: the cursor of the Partner API feed (stage 7)');
});

test('every awkward value goes in and comes back unchanged, in every JSON column', async (t) => {
  if (!reachable) return t.skip(SKIP);
  for (const [column, roundTrip] of Object.entries(ROUND_TRIPS)) {
    for (const value of VALUES) {
      assert.deepEqual(await roundTrip(value), value, `${column}: ${JSON.stringify(value)}`);
    }
  }
});

// The migration runner reads the enabled extensions through the migration
// connection: an array in options, read the one way.
test('the enabled extensions are read as the array they are', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await repo.options.set('extensions.enabled', ['diagnostics', 'x']);
  const {enabledExtensionsFor} = await import('../src/core/db/migrate.js');
  const manifests = [{slug: 'diagnostics', core: false, dev_only: false}, {slug: 'x', core: false}];
  const enabled = await withMigrationConnection(config, TEST_DB, (conn) => enabledExtensionsFor(conn, manifests, config));
  assert.deepEqual(enabled.map((m) => m.slug), ['diagnostics', 'x']);
});
