// GET /api/products and GET /api/products/:id/variants against the real
// MariaDB (stage 2, step 4; PLAN, stage 2, tasks 2 and 3).
//
// What is checked is what the database does with the list query - the LIKE
// with its escape character, the collation, ORDER BY with the tie-break,
// LIMIT and OFFSET - so a fake repository would prove nothing here. The rows
// are built by the real mapper from nodes held to the live export (I-071) and
// written by the real mirror writer, the way a sync writes them.
//
// Search is D-055: every word is a substring of the title, or the whole search
// is the start of a SKU, and % _ ! in the search mean themselves. Price sorts
// by price_min (D-054).
//
// Shop id 992, database sbe_t_992, dropped afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';

import express from 'express';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createTenantContext, likeEscape, TAG_TEXT_READ} from '../src/core/db/tenant.js';
import {createInlineEdit} from '../src/core/changes/journal.js';
import {productRowFromNode, variantRowFromNode, applyVariantAggregates} from '../src/connectors/shopify/mapper.js';
import {apiProductsRouter, PER_PAGE_MAX, SEARCH_MAX, FILTER_VALUES_MAX} from '../src/http/routes/api-products.js';
import {createApp} from '../src/server.js';
import {Hooks} from '../src/core/hooks.js';
import {testConfig, silentLog} from './helpers/env.js';
import {shopRow} from './helpers/shop.js';
import {coreShop} from './helpers/core.js';
import {asLiveNode, asAuth} from './helpers/fakes.js';

const config = testConfig();
const log = silentLog();

const TEST_SHOP_ID = 992;
const TEST_DB = buildTenantDbName(config, TEST_SHOP_ID);
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

let reachable = false;

// ─── The catalogue ────────────────────────────────────────────────────────────

// [id, title, [[sku, price], ...], updatedAt]
const CATALOGUE = [
  [101, 'Classic Snowboard', [['SNOW-001', '100.00']], '2026-09-20T10:00:00.000Z'],
  [102, 'Black Classic Jacket', [['JKT-BLK-S', '80.00'], ['JKT-BLK-M', '90.00'], ['JKT-BLK-L', '95.00']], '2026-09-21T10:00:00.000Z'],
  [103, '50% off hat', [['HAT-50', '5.00']], '2026-09-22T10:00:00.000Z'],
  [104, '500 hats bundle', [['HAT-500', '500.00']], '2026-09-19T10:00:00.000Z'],
  [105, 'Gift card', [['A_B', '10.00'], ['GIFT-2', '25.00']], '2026-09-18T10:00:00.000Z'],
  [106, 'AXB widget', [['AXB-1', '12.00']], '2026-09-17T10:00:00.000Z'],
  [107, 'Wow! Sale hat', [['WOW-1', '7.00']], '2026-09-16T10:00:00.000Z'],
  // Twelve more, older and dearer than all of the above, for the pages.
  ...Array.from({length: 12}, (_, i) => {
    const n = String(i + 1).padStart(2, '0');
    return [201 + i, `Zz filler ${n}`, [[`FILL-${n}`, `${1001 + i}.00`]], `2026-09-${n}T10:00:00.000Z`];
  }),
];
const TOTAL = CATALOGUE.length;

function group([id, title, variants, updatedAt]) {
  const product = productRowFromNode(asLiveNode({
    id: `gid://shopify/Product/${id}`,
    title,
    handle: `product-${id}`,
    status: 'ACTIVE',
    vendor: 'Vendor',
    productType: 'Gear',
    tags: [],
    variantsCount: {count: variants.length},
    featuredMedia: {preview: {image: {url: `https://cdn.shopify.com/${id}.jpg`}}},
    updatedAt,
  }, 'product'));
  const rows = variants.map(([sku, price], index) => variantRowFromNode(asLiveNode({
    id: `gid://shopify/ProductVariant/${id * 100 + index + 1}`,
    __parentId: `gid://shopify/Product/${id}`,
    title: variants.length === 1 ? 'Default Title' : sku,
    sku,
    price,
    compareAtPrice: null,
    position: index + 1,
    selectedOptions: [{name: 'Title', value: variants.length === 1 ? 'Default Title' : sku}],
    inventoryItem: {id: `gid://shopify/InventoryItem/${id * 100 + index + 1}`},
    updatedAt,
  }, 'variant')));
  applyVariantAggregates(product, rows);
  return {product, variants: rows};
}

const ctxFor = (userId = 'staff-1', currency = null) =>
  createTenantContext(config, shopRow({id: TEST_SHOP_ID, currency}), {userId, log});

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
  // Its row in the tests' sbe_core: an edit reserves its point (stage 7, step 3).
  await coreShop(config, shopRow({id: TEST_SHOP_ID}));
  await ctxFor().repo.mirror.writeProducts(CATALOGUE.map(group));
});

test.after(async () => {
  if (reachable) {
    await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(TEST_DB)}`).catch(() => {});
  }
  await closePools();
});

// ─── Serving ──────────────────────────────────────────────────────────────────

// The router behind a stand-in for the session middleware: a verified shop,
// its real repositories. Errors answer 500 the way createApp's handler does.
async function serve({hooks = null, currency = null} = {}) {
  const app = express();
  app.use((req, res, next) => {
    req.ctx = ctxFor('staff-1', currency);
    next();
  });
  app.use('/api/products', apiProductsRouter({config, hooks, log}));
  app.use((error, req, res, _next) => res.status(500).json({error: 'internal_error'}));

  const server = app.listen(0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/products`;
  return {
    server,
    get: async (query = '') => {
      const response = await fetch(`${base}${query}`);
      return {status: response.status, body: await response.json()};
    },
  };
}

async function withServer(options, fn) {
  const served = await serve(options);
  try {
    await fn(served.get);
  } finally {
    await new Promise((resolve) => served.server.close(resolve));
  }
}

const ids = (body) => body.rows.map((row) => Number(row.id));
const search = (text) => `?search=${encodeURIComponent(text)}&perPage=${PER_PAGE_MAX}`;

// ─── Pages ────────────────────────────────────────────────────────────────────

test('the list pages through the mirror: total, page, perPage, no row twice', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async (get) => {
    const all = await get(`?perPage=${PER_PAGE_MAX}`);
    assert.equal(all.status, 200);
    assert.equal(all.body.total, TOTAL);
    assert.equal(all.body.rows.length, TOTAL);

    const seen = [];
    for (let page = 1; page <= 4; page += 1) {
      const {body} = await get(`?page=${page}&perPage=5`);
      assert.equal(body.total, TOTAL);
      assert.equal(body.page, page);
      assert.equal(body.perPage, 5);
      seen.push(...ids(body));
    }
    assert.deepEqual(seen, ids(all.body), 'four pages of five hold all nineteen rows, in order');

    const beyond = await get('?page=5&perPage=5');
    assert.equal(beyond.status, 200);
    assert.deepEqual(beyond.body.rows, []);
    assert.equal(beyond.body.total, TOTAL);
  });
});

test('the shop\'s currency comes once with the answer, null until Shopify has been asked (D-060)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async (get) => {
    const {body} = await get();
    assert.equal(body.currency, null);
    assert.equal(body.rows.some((row) => 'currency' in row), false, 'not per row');
  });
  await withServer({currency: 'PLN'}, async (get) => {
    assert.equal((await get()).body.currency, 'PLN');
  });
});

test('a single-variant row carries its SKU and price; a multi-variant row the range and the count', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async (get) => {
    const {body} = await get(`?perPage=${PER_PAGE_MAX}`);
    const row = (id) => body.rows.find((r) => Number(r.id) === id);

    assert.deepEqual(
      {sku: row(101).sku, price: row(101).price, variants: row(101).variants_count},
      {sku: 'SNOW-001', price: '100.00', variants: 1}
    );
    assert.deepEqual(
      {sku: row(102).sku, price: row(102).price, min: row(102).price_min, max: row(102).price_max, variants: row(102).variants_count},
      {sku: null, price: null, min: '80.00', max: '95.00', variants: 3}
    );
    assert.equal(row(101).image_url, 'https://cdn.shopify.com/101.jpg');
    assert.equal(new Date(row(101).updated_at).toISOString(), '2026-09-20T10:00:00.000Z');
    assert.equal(row(101).raw, undefined, 'the raw node stays in the mirror');
  });
});

// ─── Search (D-055) ───────────────────────────────────────────────────────────

test('search: every word somewhere in the title, any order, any case, parts of words', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async (get) => {
    assert.deepEqual(ids((await get(search('classic'))).body).sort(), [101, 102]);
    assert.deepEqual(ids((await get(search('snowboard CLASSIC'))).body), [101]);
    assert.deepEqual(ids((await get(search('board'))).body), [101]);
    assert.deepEqual(ids((await get(search('  classic   jacket  '))).body), [102]);
  });
});

test('search: the whole search as the start of any variant SKU, the second variant too', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async (get) => {
    assert.deepEqual(ids((await get(search('JKT-BLK-M'))).body), [102]);
    assert.deepEqual(ids((await get(search('jkt-blk'))).body), [102]);
    assert.deepEqual(ids((await get(search('HAT-5'))).body).sort(), [103, 104]);
    // The middle of a SKU is not searched (D-055, S-44: C4, not C3).
    assert.deepEqual(ids((await get(search('BLK-M'))).body), []);
  });
});

test('search: % _ and the escape character mean themselves', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async (get) => {
    // Unescaped, "50%" would be a pattern and find "500 hats bundle" too.
    assert.deepEqual(ids((await get(search('50%'))).body), [103]);
    // Unescaped, "A_B" would find "AXB widget" and the SKU "AXB-1".
    assert.deepEqual(ids((await get(search('A_B'))).body), [105]);
    // "!" is the escape character: it has to be escaped itself.
    assert.deepEqual(ids((await get(search('Wow!'))).body), [107]);
  });

  assert.equal(likeEscape('50%_!x'), '50!%!_!!x');
});

// ─── Sorting (D-054) ──────────────────────────────────────────────────────────

test('sorting by title, by date changed and by price, both ways; price is price_min', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async (get) => {
    const list = async (orderBy, order) => ids((await get(`?perPage=${PER_PAGE_MAX}&orderBy=${orderBy}&order=${order}`)).body);

    const byTitle = await list('title', 'asc');
    const letters = byTitle.filter((id) => [101, 102, 105, 106, 107, 201].includes(id));
    assert.deepEqual(letters, [106, 102, 101, 105, 107, 201], 'AXB, Black, Classic, Gift, Wow!, Zz');
    assert.deepEqual(await list('title', 'desc'), [...byTitle].reverse());

    const byUpdated = await list('updated_at', 'desc');
    assert.deepEqual(byUpdated.slice(0, 7), [103, 102, 101, 104, 105, 106, 107]);
    assert.deepEqual(await list('updated_at', 'asc'), [...byUpdated].reverse());

    // The jacket (80, 90, 95) sorts at 80 and the gift card (10, 25) at 10.
    const byPrice = await list('price', 'asc');
    assert.deepEqual(byPrice.slice(0, 7), [103, 107, 105, 106, 102, 101, 104]);
    assert.deepEqual(await list('price', 'desc'), [...byPrice].reverse());
  });
});

// ─── Filters (stage 9, step 4) ───────────────────────────────────────────────

// With a filter on variants a row says how many of its variants pass (R-206);
// without one the row has no such key. The filter bar's suggestions: the
// shop's vendors, types and tags, the tags split out of "a, b" and counted
// once whatever their case (R-213 d), at most FILTER_VALUES_MAX of each.
test('a filter on variants: a row says how many of its variants pass; the bar\'s suggestions come from the mirror', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const table = () => ctxFor().repo.products.table();
  const before = await table().whereIn('id', [101, 102, 103, 104]).select('id', 'vendor', 'product_type', 'tags');
  await table().where({id: 101}).update({vendor: 'Acme', product_type: 'Boards', tags: 'Sale, winter, apple'});
  await table().where({id: 102}).update({vendor: 'acme', product_type: '', tags: 'sale, Clearance'});
  await table().where({id: 103}).update({tags: ''});
  // A list longer than what is read of it (R-231): the tag the cut splits is
  // not suggested in pieces.
  const long = Array.from({length: 300}, (_, i) => `zz-long-tag-${String(i).padStart(3, '0')}`);
  await table().where({id: 104}).update({tags: long.join(', ')});
  try {
    await withServer({}, async (get) => {
      const filters = (value) => `&filters=${encodeURIComponent(JSON.stringify(value))}`;
      const cheap = await get(`?perPage=${PER_PAGE_MAX}${filters({price_max: '90'})}`);
      assert.equal(cheap.status, 200);
      const jacket = cheap.body.rows.find((row) => Number(row.id) === 102);
      assert.equal(jacket.variants_count, 3);
      assert.equal(jacket.variants_matching, 2, '80 and 90 of 80, 90, 95');
      assert.equal(cheap.body.rows.find((row) => Number(row.id) === 103).variants_matching, 1);
      assert.equal(cheap.body.rows.some((row) => Number(row.id) === 104), false, '500.00 is not up to 90');

      const plain = await get(`?perPage=${PER_PAGE_MAX}${filters({status: ['ACTIVE']})}`);
      assert.equal(plain.body.total, TOTAL);
      assert.equal(plain.body.rows.some((row) => Object.hasOwn(row, 'variants_matching')), false, 'a filter on the product: no count');

      const values = await get('/filter-values');
      assert.equal(values.status, 200);
      assert.equal(values.body.vendors.length, 2, 'Acme once with Vendor, whatever the case');
      assert.ok(values.body.vendors.some((vendor) => vendor.toLowerCase() === 'acme'));
      assert.ok(values.body.vendors.includes('Vendor'));
      assert.deepEqual(values.body.product_types, ['Boards', 'Gear'], 'an empty type is not one');
      // In order regardless of case (R-234): "apple" before "Clearance", not after "winter".
      assert.deepEqual(values.body.tags.slice(0, 4), ['apple', 'Clearance', 'Sale', 'winter'], 'split, once each, in order');
      const longOnes = values.body.tags.slice(4);
      const read = Math.floor(TAG_TEXT_READ / 'zz-long-tag-000, '.length);
      assert.ok(longOnes.length >= read - 1 && longOnes.length <= read, `about ${read} of the 300: ${longOnes.length}`);
      assert.deepEqual(longOnes, long.slice(0, longOnes.length), 'whole tags only, in order');
    });
    assert.equal(FILTER_VALUES_MAX, 200);
    const few = await ctxFor().repo.products.filterValues({limit: 1});
    assert.deepEqual(few.product_types, ['Boards']);
    assert.deepEqual(few.tags, ['apple']);
    // Only `scan` products are read: with one, only the first by id - 101.
    assert.deepEqual((await ctxFor().repo.products.filterValues({scan: 1})).tags, ['apple', 'Sale', 'winter']);
  } finally {
    for (const {id, ...row} of before) await table().where({id}).update(row);
  }
});

// ─── What is refused ──────────────────────────────────────────────────────────

test('a sort key, order, page, perPage or search outside the rules is refused with 400', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async (get) => {
    const cases = [
      ['?orderBy=vendor', 'invalid_sort'],
      ['?orderBy=price_min', 'invalid_sort'],
      ['?orderBy=title%3B%20DROP%20TABLE%20products', 'invalid_sort'],
      ['?order=up', 'invalid_order'],
      [`?perPage=${PER_PAGE_MAX + 1}`, 'invalid_per_page'],
      ['?perPage=0', 'invalid_per_page'],
      ['?page=0', 'invalid_page'],
      ['?page=abc', 'invalid_page'],
      ['?page=1&page=2', 'invalid_page'],
      [`?search=${'x'.repeat(SEARCH_MAX + 1)}`, 'invalid_search'],
      // Stage 9, step 4: the table's filters - JSON, the selection's rules.
      ['?filters=not-json', 'invalid_filters'],
      [`?filters=${encodeURIComponent(JSON.stringify({color: 'red'}))}`, 'invalid_filters'],
      [`?filters=${encodeURIComponent(JSON.stringify({status: ['HIDDEN']}))}`, 'invalid_filters'],
      [`?filters=${encodeURIComponent(JSON.stringify({tag: {value: 'a, b', has: true}}))}`, 'invalid_filters'],
      [`?filters=${encodeURIComponent(JSON.stringify({price_min: '-1'}))}`, 'invalid_filters'],
    ];
    for (const [query, error] of cases) {
      const {status, body} = await get(query);
      assert.deepEqual({query, status, body}, {query, status: 400, body: {error}});
    }
  });
});

// ─── The filters (HOOKS_AND_EXTENSIONS, section 2) ────────────────────────────

test('columns come from the registry through products.table.columns; sortable is the whitelist', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const plain = await serve();
  try {
    const {body} = await plain.get();
    assert.deepEqual(body.columns.map((c) => c.key), ['preview', 'title', 'status', 'vendor', 'product_type', 'price', 'sku', 'updated_at']);
    assert.deepEqual(body.columns.filter((c) => c.sortable).map((c) => c.key), ['title', 'price', 'updated_at']);
    assert.equal(body.columns.find((c) => c.key === 'product_type').label, 'Type', 'the label is the registry\'s');
    // D-059: last, sortable, a date; its key is the sort key and the row key.
    assert.deepEqual(body.columns.at(-1), {key: 'updated_at', label: 'Updated', type: 'datetime', sortable: true});
  } finally {
    await new Promise((resolve) => plain.server.close(resolve));
  }

  const hooks = new Hooks({log});
  const seen = [];
  hooks.addFilter('products.table.columns', (columns, ctx) => {
    seen.push(ctx.shop.id);
    return [
      ...columns,
      {key: 'ext_rating', label: 'Rating', sortable: true},
      {key: 'Not A Key', label: 'Broken'},
      {key: 'title', label: 'Twice'},
    ];
  });
  await withServer({hooks}, async (get) => {
    const {body} = await get();
    assert.deepEqual(seen, [TEST_SHOP_ID], 'called once, with the shop context');
    const rating = body.columns.find((c) => c.key === 'ext_rating');
    assert.deepEqual(rating, {key: 'ext_rating', label: 'Rating', type: 'string', sortable: false});
    assert.equal(body.columns.filter((c) => c.key === 'title').length, 1);
    assert.equal(body.columns.some((c) => c.key === 'Not A Key'), false);
  });
});

test('products.list.query can change the spec; a spec outside the rules is an error, not SQL', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const hooks = new Hooks({log});
  hooks.addFilter('products.list.query', (spec) => ({...spec, perPage: 2, orderBy: 'price'}));
  await withServer({hooks}, async (get) => {
    const {status, body} = await get('?perPage=50');
    assert.equal(status, 200);
    assert.equal(body.perPage, 2);
    assert.deepEqual(ids(body), [103, 107], 'the two cheapest');
    assert.equal(body.total, TOTAL);
  });

  const broken = new Hooks({log});
  broken.addFilter('products.list.query', (spec) => ({...spec, orderBy: 'title; DROP TABLE products'}));
  await withServer({hooks: broken}, async (get) => {
    const {status, body} = await get();
    assert.deepEqual({status, body}, {status: 500, body: {error: 'internal_error'}});
  });
});

// ─── Variants ─────────────────────────────────────────────────────────────────

test('the variants of one product, in their order; an unknown id is 404, a malformed one 400', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async (get) => {
    const {status, body} = await get('/102/variants');
    assert.equal(status, 200);
    assert.deepEqual(body.product, {id: 102, title: 'Black Classic Jacket', variants_count: 3});
    assert.deepEqual(body.variants.map((v) => [v.sku, v.price, v.position]), [
      ['JKT-BLK-S', '80.00', 1],
      ['JKT-BLK-M', '90.00', 2],
      ['JKT-BLK-L', '95.00', 3],
    ]);
    assert.deepEqual(body.variants[1].selected_options, [{name: 'Title', value: 'JKT-BLK-M'}]);

    assert.deepEqual(await get('/999999/variants'), {status: 404, body: {error: 'not_found'}});
    assert.deepEqual(await get('/abc/variants'), {status: 400, body: {error: 'invalid_id'}});
  });
});

// ─── The journal over the mirror (stage 3) ────────────────────────────────────

test('a single-variant row carries its variant\'s id, to edit its price by; a multi-variant row none', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async (get) => {
    const {body} = await get(`?perPage=${PER_PAGE_MAX}`);
    const row = (id) => body.rows.find((r) => Number(r.id) === id);
    assert.equal(row(101).variant_id, 10101);
    assert.equal(row(102).variant_id, null);
    assert.equal(row(105).variant_id, null);
    assert.ok(body.rows.every((r) => Number(r.variants_count) !== 1 || r.variant_id === Number(r.id) * 100 + 1));
  });
});

// Each field shows its latest change while that one is open: pending or
// sending - the value to show over the mirror's - or a conflict or failure
// nobody resolved. Applied, discarded, or left behind by a newer edit - the
// mirror alone.
test('a row\'s edits: each field\'s latest open change, the product\'s own and a single variant\'s price; the sidebar\'s variants theirs', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const ctx = ctxFor('staff-1');
  const {repo} = ctx;
  const edit = async (entity, entityId, productId, field, newValue, oldValue = 'seen') =>
    (await createInlineEdit(ctx, {entity, entityId, productId, field, oldValue, newValue})).change.id;
  const title = (productId, value) => edit('product', productId, productId, 'title', value);
  const price = (variantId, productId, value) => edit('variant', variantId, productId, 'price', value, '1.00');

  try {
    await title(101, 'New 101');
    const sending = await price(10101, 101, '111.00');
    await repo.changes.markSending(sending);

    const conflict = await title(103, 'Mine');
    await repo.changes.markSending(conflict);
    await repo.changes.markConflict(conflict, 'Theirs');

    const applied = await title(104, 'Applied');
    await repo.changes.markSending(applied);
    await repo.changes.markApplied(applied);

    const older = await title(106, 'Older');
    await repo.changes.markSending(older);
    await repo.changes.markConflict(older, 'Theirs');
    await title(106, 'Newer');

    const letGo = await title(107, 'Let go');
    await repo.changes.markSending(letGo);
    await repo.changes.markFailed(letGo, 'Title is invalid');
    await repo.changes.discard(letGo, 'failed');

    const failed = await title(201, 'Failed');
    await repo.changes.markSending(failed);
    await repo.changes.markFailed(failed, 'Title is invalid');

    await price(10501, 105, '11.00');

    await withServer({}, async (get) => {
      const {body} = await get(`?perPage=${PER_PAGE_MAX}`);
      const row = (id) => body.rows.find((r) => Number(r.id) === id);
      const brief = (id) => Object.fromEntries(Object.entries(row(id).edits).map(([field, change]) =>
        [field, [change.status, change.entity, change.entityId, change.newValue, change.remoteValue, change.error]]));

      assert.deepEqual(brief(101), {
        title: ['pending', 'product', 101, 'New 101', null, null],
        price: ['sending', 'variant', 10101, '111.00', null, null],
      });
      assert.deepEqual(brief(103), {title: ['conflict', 'product', 103, 'Mine', 'Theirs', null]});
      assert.deepEqual(brief(106), {title: ['pending', 'product', 106, 'Newer', null, null]}, 'the newer edit, not the older conflict');
      assert.deepEqual(brief(201), {title: ['failed', 'product', 201, 'Failed', null, 'Title is invalid']});
      for (const id of [104, 107, 102, 105]) assert.deepEqual(row(id).edits, {}, `row ${id}`);

      // The view is the edit API's own, and the mirror's values are untouched.
      assert.deepEqual(Object.keys(row(101).edits.title).sort(), [
        'afterId', 'entity', 'entityId', 'error', 'field', 'id', 'newValue', 'oldValue', 'productId', 'remoteValue', 'replacedBy', 'status',
      ]);
      assert.equal(row(101).title, 'Classic Snowboard');
      assert.equal(row(101).price, '100.00');

      const sidebar = await get('/105/variants');
      assert.deepEqual(
        sidebar.body.variants.map((v) => [v.id, Object.values(v.edits).map((c) => [c.field, c.status, c.newValue])]),
        [[10501, [['price', 'pending', '11.00']]], [10502, []]]
      );
    });
  } finally {
    await repo.changes.table().del();
    await repo.batches.table().del();
  }
});

// ─── Behind the session middleware ────────────────────────────────────────────

test('in the app: no token is 401, a verified token for a shop without a database is 409', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const auth = asAuth({
    async verifySessionToken() {
      return {dest: 'https://no-such-shop-sbe-test.myshopify.com', sub: '5'};
    },
    shopDomainFromPayload() {
      return 'no-such-shop-sbe-test.myshopify.com';
    },
  });
  const app = createApp({config, log, hooks: new Hooks({log}), auth});
  const server = app.listen(0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    for (const path of ['/api/products', '/api/products/102/variants', '/api/prefs/table-cols/products']) {
      const bare = await fetch(`${base}${path}`);
      assert.deepEqual({path, status: bare.status, body: await bare.json()}, {path, status: 401, body: {error: 'missing_session_token'}});

      const unknown = await fetch(`${base}${path}`, {headers: {Authorization: 'Bearer any'}});
      assert.deepEqual({path, status: unknown.status, body: await unknown.json()}, {path, status: 409, body: {error: 'shop_not_ready'}});
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
