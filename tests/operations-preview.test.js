// The selection and the preview of a mass operation (stage 5, step 2;
// operations/selection.js, preview.js) against the real MariaDB: which
// products a selection finds, what each item would become, the totals the
// person confirms, and the time estimate. Nothing is written.
//
// Shop id 979, database sbe_t_979, dropped afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createTenantContext} from '../src/core/db/tenant.js';
import {buildFieldRegistry} from '../src/core/fields/registry.js';
import {Hooks} from '../src/core/hooks.js';
import {productRowFromNode, variantRowFromNode, applyVariantAggregates} from '../src/connectors/shopify/mapper.js';
import {openSelection} from '../src/core/operations/selection.js';
import {computePreview, estimateTime} from '../src/core/operations/preview.js';
import {checkAction} from '../src/core/operations/bulk-ops.js';
import {testConfig, silentLog} from './helpers/env.js';
import {shopRow} from './helpers/shop.js';
import {asLiveNode, asTenantRepo} from './helpers/fakes.js';

const config = testConfig();
const log = silentLog();
const SHOP_ID = 979;
const DB = buildTenantDbName(config, SHOP_ID);
const SHOP_ROW = shopRow({id: SHOP_ID, shop_domain: 'operations-test.myshopify.com', currency: 'USD'});
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

// [product id, title, [[variant id, price, sku]]]. 303 has three variants,
// one of them free; 304's title is one character short of the limit.
const CATALOGUE = [
  [301, 'Blue Hat', [[3011, '19.99', 'HAT-BLUE']]],
  [302, 'Red Hat', [[3021, '10.00', 'HAT-RED']]],
  [303, 'Green Scarf', [[3031, '5.00', 'SCARF-G-1'], [3032, '7.50', 'SCARF-G-2'], [3033, '0.00', 'SCARF-G-3']]],
  [304, 'x'.repeat(254), [[3041, '3.00', 'LONG-1']]],
];

let reachable = false;
const ctx = (overrides = {}) => createTenantContext(config, {...SHOP_ROW, ...overrides}, {userId: 'staff-a', log});
const gid = (type, id) => `gid://shopify/${type}/${id}`;
const registry = await buildFieldRegistry();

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
      updatedAt: '2026-09-28T10:00:00Z',
    }, 'product'));
    const rows = variants.map(([variantId, price, sku], index) => variantRowFromNode(asLiveNode({
      id: gid('ProductVariant', variantId),
      __parentId: gid('Product', id),
      title: `V${index + 1}`,
      sku,
      price,
      compareAtPrice: null,
      position: index + 1,
      selectedOptions: [{name: 'Title', value: `V${index + 1}`}],
      inventoryItem: {id: gid('InventoryItem', variantId)},
      updatedAt: '2026-09-28T10:00:00Z',
    }, 'variant')));
    applyVariantAggregates(product, rows);
    return {product, variants: rows};
  });
}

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
  await ctx().repo.mirror.writeProducts(groupsFor(CATALOGUE), {complete: true});
});

test.after(async () => {
  if (reachable) await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`).catch(() => {});
  await closePools();
});

// ─── The selection ────────────────────────────────────────────────────────────

// A selection as the preview walks it: every id, ascending, a portion at a time.
async function walk(selection, size = 500) {
  const opened = await openSelection(ctx(), selection);
  if (opened.error) return opened;
  const portions = [];
  for await (const part of opened.portions(size)) portions.push(part);
  return {count: opened.count, missing: opened.missing, portions};
}

test('checked rows: each once, ascending, only what the mirror holds', async (t) => {
  if (!reachable) return t.skip(SKIP);
  assert.deepEqual(await walk({kind: 'ids', ids: [303, '301', 303, '999999']}), {count: 2, missing: 1, portions: [['301', '303']]});
  assert.deepEqual(await walk({kind: 'ids', ids: ['999999']}), {error: 'empty_selection'});
  assert.deepEqual(await walk({kind: 'ids', ids: []}), {error: 'empty_selection'});
  assert.deepEqual(await walk({kind: 'ids', ids: ['1 OR 1=1']}), {error: 'invalid_selection'});
  assert.deepEqual(await walk({kind: 'rows'}), {error: 'invalid_selection'});
  assert.deepEqual(await walk(null), {error: 'invalid_selection'});
});

test('all found: the table\'s own search - words of the title, or the start of a SKU', async (t) => {
  if (!reachable) return t.skip(SKIP);
  assert.deepEqual(await walk({kind: 'search', search: 'hat'}), {count: 2, missing: 0, portions: [['301', '302']]});
  assert.deepEqual(await walk({kind: 'search', search: 'hat blue'}), {count: 1, missing: 0, portions: [['301']]});
  assert.deepEqual(await walk({kind: 'search', search: 'SCARF-G'}), {count: 1, missing: 0, portions: [['303']]});
  assert.deepEqual(await walk({kind: 'search', search: 'nothing like it'}), {error: 'empty_selection'});
  // The table and the selection find the same products.
  const page = await ctx().repo.products.list({page: 1, perPage: 50, search: 'hat', orderBy: 'id', order: 'asc'});
  assert.deepEqual(page.rows.map((row) => String(row.id)), ['301', '302']);
});

// D-095: no limit - the whole catalogue, walked a portion at a time, never
// all of it at once.
test('no limit: the whole catalogue in portions, each id once', async (t) => {
  if (!reachable) return t.skip(SKIP);
  assert.deepEqual(await walk({kind: 'search', search: '  '}, 3), {count: 4, missing: 0, portions: [['301', '302', '303'], ['304']]});
  assert.deepEqual(await walk({kind: 'search', search: ''}, 1), {count: 4, missing: 0, portions: [['301'], ['302'], ['303'], ['304']]});
  assert.deepEqual(await walk({kind: 'ids', ids: ['304', '301', '302']}, 2), {count: 3, missing: 0, portions: [['301', '302'], ['304']]});
});

// ─── The preview ──────────────────────────────────────────────────────────────

async function preview({field, action, params, ids = ['301', '302', '303', '304'], hooks = null, shop = {}}) {
  const f = registry.get(field);
  const checked = checkAction(f, action, params, {currency: shop.currency ?? 'USD'});
  assert.equal(checked.ok, true, checked.reason);
  // Portions of two products: the items of a preview go out a portion at a
  // time, and a product is never split between two of them.
  const items = [];
  const portionsOf = async function* (size) { for (let i = 0; i < ids.length; i += size) yield ids.slice(i, i + size); };
  const {totals} = await computePreview({
    ctx: ctx(shop), hooks, field: f, action, params: checked.params,
    portions: portionsOf, portionSize: 2, onItems: async (part) => { items.push(part); },
  });
  return {items: items.flat(), portions: items.length, totals};
}

test('a title: one item a product; too long is invalid, not cut', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const {items, totals} = await preview({field: 'title', action: 'append', params: {text: ' (2026)'}});
  assert.deepEqual(items.slice(0, 3).map((i) => [i.productId, i.variantId, i.oldValue, i.newValue, i.outcome]), [
    ['301', null, 'Blue Hat', 'Blue Hat (2026)', 'change'],
    ['302', null, 'Red Hat', 'Red Hat (2026)', 'change'],
    ['303', null, 'Green Scarf', 'Green Scarf (2026)', 'change'],
  ]);
  assert.equal(items[3].outcome, 'invalid');
  assert.equal(items[3].newValue, null);
  assert.deepEqual(totals, {
    products: 4, productsChanging: 3, productsUnchanged: 1, items: 4, change: 3, same: 0, invalid: 1,
    reasons: {[items[3].reason]: 1},
    notes: {},
  });

  // A replace that finds nothing leaves the title as it is: not a change.
  const same = await preview({field: 'title', action: 'replace', params: {find: 'Hat', with: 'Cap'}, ids: ['301', '303']});
  assert.deepEqual(same.items.map((i) => [i.newValue, i.outcome]), [['Blue Cap', 'change'], ['Green Scarf', 'same']]);
  // A product whose items are all the same is no row of the operation and no point.
  assert.deepEqual([same.totals.productsChanging, same.totals.productsUnchanged, same.totals.same], [1, 1, 1]);
});

test('a price: one item a variant, the product changes when any of them does', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const {items, totals} = await preview({field: 'price', action: 'increase_percent', params: {percent: '10', round: '.99'}, ids: ['301', '303']});
  assert.deepEqual(items.map((i) => [i.productId, i.variantId, i.newValue, i.outcome]), [
    ['301', '3011', '21.99', 'change'],
    ['303', '3031', '5.99', 'change'],
    ['303', '3032', '8.99', 'change'],
    ['303', '3033', '0.99', 'change'],
  ]);
  assert.equal(totals.productsChanging, 2);

  // 0.00 + 10% is 0.00: that variant is the same, and its product still changes.
  const plain = await preview({field: 'price', action: 'increase_percent', params: {percent: '10'}, ids: ['303']});
  assert.deepEqual(plain.items.map((i) => [i.newValue, i.outcome]), [['5.50', 'change'], ['8.25', 'change'], ['0.00', 'same']]);
  assert.deepEqual([plain.totals.products, plain.totals.productsChanging, plain.totals.same], [1, 1, 1]);

  // Below zero is invalid for that variant only.
  const down = await preview({field: 'price', action: 'decrease_fixed', params: {amount: '6'}, ids: ['303']});
  assert.deepEqual(down.items.map((i) => [i.newValue, i.outcome, i.reason ?? null]), [
    [null, 'invalid', 'negative'], ['1.50', 'change', null], [null, 'invalid', 'negative'],
  ]);
  assert.deepEqual(down.totals.reasons, {negative: 2});
});

test('change.value sees every new value as a typed one, and a refusal makes the item invalid', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const asked = [];
  const hooks = new Hooks({log});
  hooks.addFilter('change.value', (value, hookCtx, args) => {
    asked.push({shopId: hookCtx.shop.id, value, args});
    if (value === '5.50') throw new Error('Not this price');
    return value;
  }, 10, 'diagnostics');

  const {items, totals} = await preview({field: 'price', action: 'increase_percent', params: {percent: '10'}, ids: ['303'], hooks});
  assert.deepEqual(items.map((i) => [i.outcome, i.reason ?? null, i.extension ?? null]), [
    ['invalid', 'refused', 'diagnostics'], ['change', null, null], ['same', null, null],
  ]);
  assert.deepEqual(asked[0], {shopId: SHOP_ID, value: '5.50', args: {entity: 'variant', entityId: 3031, field: 'price', oldValue: '5.00'}});
  assert.equal(asked.length, 3);
  assert.equal(totals.productsChanging, 1);
});

test('the currency is the shop\'s: yen have no cents', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const {items} = await preview({field: 'price', action: 'set', params: {amount: '1500'}, ids: ['302'], shop: {currency: 'JPY'}});
  assert.deepEqual(items.map((i) => [i.newValue, i.outcome]), [['1500', 'change']]);
});

// ─── The time ─────────────────────────────────────────────────────────────────

test('the estimate is the plan\'s upper bound, rounded up (S-70, D-094)', () => {
  assert.deepEqual(estimateTime(10_000, {restoreRate: 100}), {minutes: 21, productsPerSecond: 8, restoreRate: 100, restoreRateKnown: true});
  assert.equal(estimateTime(10_000, {restoreRate: 200}).minutes, 11);
  assert.deepEqual(estimateTime(10_000, {restoreRate: 1000}), {minutes: 7, productsPerSecond: 26.4, restoreRate: 1000, restoreRateKnown: true});
  assert.deepEqual(estimateTime(10_000), {minutes: 21, productsPerSecond: 8, restoreRate: 100, restoreRateKnown: false});
  assert.equal(estimateTime(0, {restoreRate: 100}).minutes, 0);
  assert.equal(estimateTime(1, {restoreRate: 100}).minutes, 1);
});

// Stage 9, step 4 (R-206, R-213): one predicate for the table, its count and
// the selection; a tag as a whole word regardless of case, tags NULL are
// "without it"; a filter on variants narrows the variants an operation on a
// variant's field writes - checked rows too.
test('the filters: one predicate for the list, the count and the selection; a tag a whole word; NULL tags have none; variants narrowed', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const c = ctx();
  await c.repo.products.table().where({id: 301}).update({tags: 'Sale, new', vendor: 'Acme', product_type: null, status: 'DRAFT'});
  await c.repo.products.table().where({id: 302}).update({tags: 'wholesale'});
  await c.repo.products.table().where({id: 303}).update({tags: null});
  // R-234: a type emptied by "Clear" is '' in the mirror, not NULL.
  await c.repo.products.table().where({id: 304}).update({product_type: ''});
  // R-229: compare-at on Blue Hat's only variant and on one of the scarf's;
  // a SKU NULL on the scarf, '' on the long one - each branch has an answer.
  await c.repo.variants.table().whereIn('id', [3011, 3031]).update({compare_at_price: '25.00'});
  await c.repo.variants.table().where({id: 3033}).update({sku: null});
  await c.repo.variants.table().where({id: 3041}).update({sku: ''});
  try {
    const ids = async (filters, search = '') => (await c.repo.products.searchIdsAfter(search, null, 100, filters)).sort();
    assert.deepEqual(await ids({compare_at: 'set'}), ['301', '303']);
    assert.deepEqual(await ids({compare_at: 'empty'}), ['302', '303', '304'], 'not Blue Hat: its only variant has one');
    assert.deepEqual(await ids({sku_empty: true}), ['303', '304'], 'NULL and \'\' alike');
    assert.equal((await openSelection(c, {kind: 'search', search: '', filters: {compare_at: 'set'}})).count, 2, 'the count of a selection is filtered too');
    assert.deepEqual(await openSelection(c, {kind: 'search', search: 'Blue', filters: {price_max: '1'}}), {error: 'empty_selection'}, 'nothing found - nothing to preview');
    const narrowed = async (selectionSpec) => {
      const selection = await openSelection(c, selectionSpec);
      const items = [];
      await computePreview({ctx: c, field: registry.get('price'), action: 'increase_percent', params: {percent: '10'}, filters: selection.filters, portions: (size) => selection.portions(size), onItems: async (part) => items.push(...part)});
      return items.map((item) => item.variantId).sort();
    };
    assert.deepEqual(await narrowed({kind: 'ids', ids: ['303'], filters: {compare_at: 'empty'}}), ['3032', '3033']);
    assert.deepEqual(await narrowed({kind: 'search', search: '', filters: {sku_empty: true}}), ['3033', '3041']);
    assert.deepEqual(await ids({tag: {value: 'sale', has: true}}), ['301'], 'not "wholesale"');
    assert.deepEqual(await ids({tag: {value: 'SALE', has: false}}), ['302', '303', '304'], 'NULL tags are without it');
    assert.deepEqual(await ids({vendor: 'acme'}), ['301']);
    assert.deepEqual(await ids({product_type: ''}), ['301', '304'], 'no type - NULL and \'\' (as "Clear" leaves it) alike');
    assert.deepEqual(await ids({product_type: 'gear'}), ['302', '303'], 'a type equal, whatever its case');
    assert.deepEqual(await ids({status: ['DRAFT']}), ['301']);
    assert.deepEqual(await ids({price_max: '6'}), ['303', '304'], 'one variant of 303 is enough');
    assert.deepEqual(await ids({price_min: '10', price_max: '10'}), ['302']);
    assert.deepEqual(await ids({price_max: '6'}, 'Scarf'), ['303'], 'with the search');
    assert.equal(await c.repo.products.searchCount('', {price_max: '6'}), 2);
    const listed = await c.repo.products.list({page: 1, perPage: 50, search: '', filters: {price_max: '6'}, orderBy: 'title', order: 'asc'});
    assert.equal(listed.total, 2);

    // The price raised for "price up to 6" on checked 303: its 5.00 and 0.00, not its 7.50.
    const price = registry.get('price');
    const run = async (selectionSpec, field = price) => {
      const selection = await openSelection(c, selectionSpec);
      const items = [];
      const checked = checkAction(field, field.key === 'price' ? 'increase_percent' : 'append', field.key === 'price' ? {percent: '10'} : {text: '!'}, {currency: 'USD'});
      await computePreview({ctx: c, field, action: field.key === 'price' ? 'increase_percent' : 'append', params: checked.params, filters: selection.filters, portions: (size) => selection.portions(size), onItems: async (part) => items.push(...part)});
      return items.map((item) => item.variantId ?? item.productId).sort();
    };
    assert.deepEqual(await run({kind: 'ids', ids: ['303'], filters: {price_max: '6'}}), ['3031', '3033']);
    assert.deepEqual(await run({kind: 'search', search: '', filters: {price_max: '6'}}), ['3031', '3033', '3041']);
    // A product's own field: the product is the item, filters on variants only choose it.
    assert.deepEqual(await run({kind: 'search', search: '', filters: {price_max: '6'}}, registry.get('title')), ['303', '304']);
    assert.deepEqual(await openSelection(c, {kind: 'search', search: '', filters: {color: 'red'}}), {error: 'invalid_selection'}, 'an unknown filter is refused, not dropped');
  } finally {
    await c.repo.products.table().whereIn('id', [301, 302, 303]).update({tags: null, vendor: 'Vendor', product_type: 'Gear', status: 'ACTIVE'});
    await c.repo.products.table().where({id: 304}).update({product_type: 'Gear'});
    await c.repo.variants.table().whereIn('id', [3011, 3031]).update({compare_at_price: null});
    await c.repo.variants.table().where({id: 3033}).update({sku: 'SCARF-G-3'});
    await c.repo.variants.table().where({id: 3041}).update({sku: 'LONG-1'});
  }
});

// Stage 9, step 2b (R-212 e): the preview of a compare-at price reads the
// variants' prices with it - "Set from price" counts from them, and a value
// not above the price is written but noted, by row and in the totals.
test('a compare-at price: set from each variant\'s price; not above the price - a change, noted; empty - nothing to raise', async () => {
  const compareAt = registry.get('compare_at_price');
  const values = {compare_at_price: [{productId: 1, variantId: 11, value: null}, {productId: 1, variantId: 12, value: '20.00'}], price: [{productId: 1, variantId: 11, value: '10.00'}, {productId: 1, variantId: 12, value: '30.00'}]};
  const ctx = {shop: {currency: 'USD'}, repo: asTenantRepo({mirror: {fieldValues: async (field) => values[field.key]}, products: {variantIdsMatching: async () => null}})};
  const portions = async function* () { yield [1]; };
  const run = async (action, params) => {
    const items = [];
    const {totals} = await computePreview({ctx, field: compareAt, action, params, portions, onItems: async (part) => items.push(...part)});
    return {totals, items: items.map((item) => [item.variantId, item.outcome, item.newValue, item.reason ?? null])};
  };
  const from = await run('from_price', {percent: '20'});
  assert.deepEqual(from.items, [['11', 'change', '12.00', null], ['12', 'change', '36.00', null]]);
  assert.deepEqual(from.totals.notes, {});
  const low = await run('set', {amount: '25.00'});
  assert.deepEqual(low.items, [['11', 'change', '25.00', null], ['12', 'change', '25.00', 'at_or_below_price']]);
  assert.deepEqual(low.totals.notes, {at_or_below_price: 1});
  const equal = await run('set', {amount: '10.00'});
  assert.deepEqual(equal.totals.notes, {at_or_below_price: 2}, 'equal to the price is noted too');
  const raise = await run('increase_percent', {percent: '10'});
  assert.deepEqual(raise.items, [['11', 'invalid', null, 'empty'], ['12', 'change', '22.00', 'at_or_below_price']]);
  assert.deepEqual(raise.totals.reasons, {empty: 1});
  // R-226: a row that stays as it is is not noted, even not above the price -
  // nothing is written there.
  const same = await run('set', {amount: '20.00'});
  assert.deepEqual(same.items.map(([variantId, outcome, , reason]) => [variantId, outcome, reason]), [['11', 'change', null], ['12', 'same', null]]);
  assert.deepEqual(same.totals.notes, {});
});
