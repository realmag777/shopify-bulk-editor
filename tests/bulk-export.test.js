import test from 'node:test';
import assert from 'node:assert/strict';
import {createReadStream} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {
  parseJsonl,
  groupProducts,
  consumeBulkResult,
  startProductsBulkQuery,
  getBulkOperation,
  waitForBulkOperation,
  BulkOperationError,
  BULK_STATUS,
} from '../src/connectors/shopify/bulk.js';
import {productsBulkQuery} from '../src/connectors/shopify/queries/products-bulk.js';
import {
  productWithVariantsQuery,
  productsPageQuery,
  PRODUCTS_COUNT,
  PRODUCTS_COUNT_MATCHING,
} from '../src/connectors/shopify/queries/products.js';
import {loadFieldMap} from '../src/connectors/shopify/mapper.js';
import {
  productRowFromNode,
  variantRowFromNode,
  applyVariantAggregates,
} from '../src/connectors/shopify/mapper.js';
import {silentLog, caughtAsync} from './helpers/env.js';
import {shopRow, ctxShop} from './helpers/shop.js';
import {asLiveNode} from './helpers/fakes.js';

// ctx.shop as production builds it (tests/helpers/shop.js).
const SHOP = ctxShop(shopRow({shop_domain: 'bulk-editor-rwtej8o7.myshopify.com'}));

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const REAL_EXPORT = path.join(FIXTURES, 'products-bulk.jsonl');

// What the live run on the dev shop reported for this exact file, so the test
// checks our parsing against Shopify's own accounting rather than against
// itself (DECISIONS S-30).
const REAL_EXPORT_FACTS = {
  objectCount: 43,
  rootObjectCount: 17,
  productsCount: 17,
};

// Bulk lines built by hand, held to the live export's fields
// (tests/helpers/fakes.js).
function product(id, extra = {}) {
  return asLiveNode({id: `gid://shopify/Product/${id}`, title: `Product ${id}`, ...extra}, 'product');
}

function variant(id, parentId, extra = {}) {
  return asLiveNode({
    id: `gid://shopify/ProductVariant/${id}`,
    __parentId: `gid://shopify/Product/${parentId}`,
    price: '1.00',
    ...extra,
  }, 'variant');
}

function jsonl(...objects) {
  return objects.map((o) => JSON.stringify(o)).join('\n');
}

async function* fromStrings(...chunks) {
  for (const chunk of chunks) yield chunk;
}

async function* fromBytes(...chunks) {
  for (const chunk of chunks) yield chunk;
}

async function collect(asyncIterable) {
  const out = [];
  for await (const item of asyncIterable) out.push(item);
  return out;
}

// A stand-in for a fetch Response whose body is a byte stream.
function fileResponse(text, {ok = true, status = 200} = {}) {
  return {
    ok,
    status,
    body: fromBytes(new TextEncoder().encode(text)),
  };
}

function fakeClient(responses) {
  const calls = [];
  const queue = [...responses];
  return {
    calls,
    async request(shop, query, options = {}) {
      calls.push({shop, query, options});
      const next = queue.shift();
      if (!next) throw new Error('client.request called more times than scripted');
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

// ─── The query is assembled from the map, not written twice ───────────────────

test('the bulk query asks for every field described in fields.map.json', () => {
  const map = loadFieldMap();
  const query = productsBulkQuery();

  for (const [key, entry] of Object.entries(map.fields)) {
    assert.ok(
      query.includes(entry.read_fragment),
      `bulk query is missing the fragment for ${key}`
    );
  }

  for (const entity of ['product', 'variant']) {
    for (const [key, fragment] of Object.entries(map.mirror_extras[entity])) {
      if (key === '_comment') continue;
      assert.ok(query.includes(fragment), `bulk query is missing ${entity}.${key}`);
    }
  }
});

test('the bulk query does not paginate: the argument is ignored and saying it would mislead', () => {
  assert.ok(!productsBulkQuery().includes('first:'));
});

test('a field appears once even though it is both a column and a registry field', () => {
  const query = productsBulkQuery();
  // `title` is a registry field on Product and a structural extra on
  // ProductVariant; neither selection may repeat it.
  const productBlock = query.slice(query.indexOf('node {'), query.indexOf('variants {'));
  const titleCount = productBlock.split(/\btitle\b/).length - 1;
  assert.equal(titleCount, 1);
});

test('the count query carries limit: null', () => {
  // Without it a catalogue over 10000 reports exactly 10000 and every full sync
  // above that size looks like a count mismatch (S-25).
  assert.ok(PRODUCTS_COUNT.includes('limit: null'));
  assert.ok(PRODUCTS_COUNT.includes('precision'));
});

// With their variants since D-051: a full page of 250 x 250 asks for 442
// points on 2026-07, under the 1000-point ceiling (S-37).
test('the reconciliation page asks for products with their variants, oldest change first', () => {
  const page = productsPageQuery();

  assert.ok(page.includes('variantsCount { count }'));
  assert.ok(page.includes('variants(first: $variantsFirst)'));
  assert.ok(page.includes('sortKey: UPDATED_AT'));
  assert.ok(page.includes('compareAtPrice'), 'variant fields come from fields.map.json');
  // The variants connection says whether it was cut, so a product with more
  // than a page of them can be re-fetched instead of written short.
  assert.equal(page.match(/hasNextPage/g).length, 2);
});

test('the reconciliation count takes the search and has no ceiling', () => {
  assert.ok(PRODUCTS_COUNT_MATCHING.includes('productsCount(query: $query, limit: null)'));
  assert.ok(PRODUCTS_COUNT_MATCHING.includes('precision'));
});

test('the single-product query pages its variants', () => {
  const single = productWithVariantsQuery();

  assert.ok(single.includes('variants(first: $variantsFirst, after: $after)'));
  assert.ok(single.includes('hasNextPage'));
  assert.ok(single.includes('compareAtPrice'));
});

// ─── JSONL ────────────────────────────────────────────────────────────────────

test('lines are parsed one at a time, whatever the chunk boundaries are', async () => {
  const text = jsonl(product(1), variant(11, 1), product(2));
  const half = Math.floor(text.length / 2);

  const nodes = await collect(parseJsonl(fromStrings(text.slice(0, half), text.slice(half))));

  assert.equal(nodes.length, 3);
  assert.equal(nodes[0].id, 'gid://shopify/Product/1');
  assert.equal(nodes[1].id, 'gid://shopify/ProductVariant/11');
});

test('a multi-byte character split across two chunks survives', async () => {
  // Greek for "coffee": two bytes a letter in UTF-8.
  const bytes = new TextEncoder().encode(jsonl({id: 'gid://shopify/Product/1', title: 'Καφέ ☕'}));
  // Cut in the middle of the encoded title, between the bytes of one character.
  const cut = 30;

  const nodes = await collect(parseJsonl(fromBytes(bytes.slice(0, cut), bytes.slice(cut))));

  assert.equal(nodes[0].title, 'Καφέ ☕');
});

test('blank lines and a missing trailing newline are handled', async () => {
  const nodes = await collect(parseJsonl(fromStrings(`${JSON.stringify(product(1))}\n\n${JSON.stringify(product(2))}`)));
  assert.equal(nodes.length, 2);
});

test('a broken line names its number and does not quote the catalogue data', async () => {
  const text = `${JSON.stringify(product(1))}\n{"title": "secret product", oops\n`;

  const error = await caughtAsync(() => collect(parseJsonl(fromStrings(text))));

  assert.ok(error instanceof BulkOperationError);
  assert.equal(error.code, 'BAD_JSONL');
  assert.match(error.message, /line 2/);
  assert.ok(!error.message.includes('secret product'));
});

// ─── Grouping ─────────────────────────────────────────────────────────────────

test('variants are attached to the product that precedes them', async () => {
  const nodes = fromStrings(jsonl(
    product(1),
    variant(11, 1),
    variant(12, 1),
    product(2),
    variant(21, 2)
  ));

  const groups = await collect(groupProducts(parseJsonl(nodes)));

  assert.equal(groups.length, 2);
  assert.equal(groups[0].product.id, 'gid://shopify/Product/1');
  assert.deepEqual(groups[0].variants.map((v) => v.id), [
    'gid://shopify/ProductVariant/11',
    'gid://shopify/ProductVariant/12',
  ]);
  assert.equal(groups[1].variants.length, 1);
});

test('a product with no variants still arrives', async () => {
  const groups = await collect(groupProducts(parseJsonl(fromStrings(jsonl(product(1), product(2))))));

  assert.equal(groups.length, 2);
  assert.deepEqual(groups[0].variants, []);
});

// If the ordering guarantee ever fails, attaching a variant to the wrong
// product is worse than dropping it: the mirror would show someone else's price.
test('a variant whose parent is not open is dropped and counted, not guessed at', async () => {
  const groups = await collect(groupProducts(parseJsonl(fromStrings(jsonl(
    product(1),
    variant(99, 7),
    variant(11, 1)
  )))));

  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].variants.map((v) => v.id), ['gid://shopify/ProductVariant/11']);
  assert.equal(groups[0].orphans, 1);
});

test('node types the query may grow later are ignored, not treated as products', async () => {
  const groups = await collect(groupProducts(parseJsonl(fromStrings(jsonl(
    product(1),
    {id: 'gid://shopify/MediaImage/5', __parentId: 'gid://shopify/Product/1'},
    variant(11, 1)
  )))));

  assert.equal(groups.length, 1);
  assert.equal(groups[0].variants.length, 1);
  assert.equal(groups[0].orphans, 0);
});

// ─── The real thing ───────────────────────────────────────────────────────────
//
// tests/fixtures/products-bulk.jsonl is an actual bulk export of the dev shop,
// not a hand-written sample: 17 products and 26 variants of the standard
// Shopify demo catalogue. Everything below would still pass against a
// synthetic file - which is exactly why it is worth running against this one.

test('a real export parses into the counts Shopify itself reported', async () => {
  let products = 0;
  let variants = 0;
  let orphans = 0;

  for await (const group of groupProducts(parseJsonl(createReadStream(REAL_EXPORT)))) {
    orphans += group.orphans;
    if (!group.product) continue;
    products += 1;
    variants += group.variants.length;
  }

  assert.equal(products, REAL_EXPORT_FACTS.rootObjectCount);
  assert.equal(products + variants, REAL_EXPORT_FACTS.objectCount);
  assert.equal(orphans, 0);
});

test('every product in a real export maps to a row the mirror will accept', async () => {
  const rows = [];

  for await (const group of groupProducts(parseJsonl(createReadStream(REAL_EXPORT)))) {
    if (!group.product) continue;

    const product = productRowFromNode(group.product);
    const variants = group.variants.map((node) => variantRowFromNode(node, product.id));
    applyVariantAggregates(product, variants);
    rows.push({product, variants});
  }

  assert.equal(rows.length, REAL_EXPORT_FACTS.productsCount);

  for (const {product, variants} of rows) {
    assert.ok(Number.isSafeInteger(product.id));
    assert.ok(product.updated_at_remote, `${product.title} has no updated_at_remote`);
    assert.ok(typeof product.title === 'string' && product.title.length > 0);
    assert.ok(['ACTIVE', 'DRAFT', 'ARCHIVED'].includes(product.status), product.status);

    // The node's own count is the truth about the product's size, and the demo
    // catalogue has products from 1 to 5 variants.
    assert.equal(product.variants_count, variants.length, product.title);

    for (const variant of variants) {
      assert.equal(variant.product_id, product.id);
      assert.ok(typeof variant.price === 'number');
    }
  }
});

// The demo catalogue happens to carry every awkward case: a gift card with
// several denominations, an archived product, a draft, an untagged product and
// variants with no SKU. All of them have to survive mapping.
test('the awkward corners of a real catalogue survive mapping', async () => {
  const byTitle = new Map();

  for await (const group of groupProducts(parseJsonl(createReadStream(REAL_EXPORT)))) {
    if (!group.product) continue;
    const product = productRowFromNode(group.product);
    const variants = group.variants.map((node) => variantRowFromNode(node, product.id));
    applyVariantAggregates(product, variants);
    byTitle.set(product.title, {product, variants});
  }

  const giftCard = byTitle.get('Gift Card');
  assert.ok(giftCard, 'the fixture should contain the gift card');
  assert.equal(giftCard.variants.length, 4);
  assert.equal(giftCard.product.price_min, 10);
  assert.ok(giftCard.product.price_max > giftCard.product.price_min);
  // Gift card variants have no SKU at all, and null is not an error.
  assert.equal(giftCard.variants[0].sku, null);

  const archived = byTitle.get('The Archived Snowboard');
  assert.equal(archived.product.status, 'ARCHIVED');

  const draft = byTitle.get('The Draft Snowboard');
  assert.equal(draft.product.status, 'DRAFT');

  // Untagged products come back as tags: [], and that is NULL in the mirror,
  // the same value a webhook body's tags: "" produces.
  const untagged = [...byTitle.values()].filter((row) => row.product.tags === null);
  assert.ok(untagged.length > 0, 'the demo catalogue has untagged products');
});

// ─── Downloading ──────────────────────────────────────────────────────────────

test('the file is consumed product by product and tallied', async () => {
  const text = jsonl(product(1), variant(11, 1), variant(12, 1), product(2), variant(21, 2));
  const seen = [];

  const tally = await consumeBulkResult({
    url: 'https://storage.shopify.test/result.jsonl',
    fetchImpl: async () => fileResponse(text),
    onProduct: async (group) => seen.push(group.product.id),
  });

  assert.deepEqual(tally, {products: 2, variants: 3, orphans: 0});
  assert.deepEqual(seen, ['gid://shopify/Product/1', 'gid://shopify/Product/2']);
});

test('orphaned lines are reported in the tally and in the log', async () => {
  const log = silentLog();
  const text = jsonl(product(1), variant(99, 7));

  const tally = await consumeBulkResult({
    url: 'https://storage.shopify.test/result.jsonl',
    fetchImpl: async () => fileResponse(text),
    onProduct: async () => {},
    log,
  });

  assert.equal(tally.orphans, 1);
  assert.ok(log.entries.some((e) => e.level === 'warn'));
});

test('a failed download is an error, not an empty catalogue', async () => {
  const error = await caughtAsync(() =>
    consumeBulkResult({
      url: 'https://storage.shopify.test/result.jsonl',
      fetchImpl: async () => ({ok: false, status: 403}),
      onProduct: async () => {},
    })
  );

  assert.equal(error.code, 'DOWNLOAD_FAILED');
  assert.match(error.message, /403/);
});

// ─── Starting and waiting ─────────────────────────────────────────────────────

test('starting the export returns the operation Shopify created', async () => {
  const client = fakeClient([
    {bulkOperationRunQuery: {bulkOperation: {id: 'gid://shopify/BulkOperation/1', status: 'CREATED'}, userErrors: []}},
  ]);

  const operation = await startProductsBulkQuery({client, shop: SHOP});

  assert.equal(operation.id, 'gid://shopify/BulkOperation/1');
  assert.ok(client.calls[0].options.variables.query.includes('products'));
});

test('a refusal from Shopify is reported as such', async () => {
  const client = fakeClient([
    {bulkOperationRunQuery: {bulkOperation: null, userErrors: [{field: ['query'], message: 'A bulk query operation for this app and shop is already in progress'}]}},
  ]);

  const error = await caughtAsync(() => startProductsBulkQuery({client, shop: SHOP}));

  assert.ok(error instanceof BulkOperationError);
  assert.equal(error.code, 'USER_ERROR');
  assert.match(error.message, /already in progress/);
});

test('waiting polls until the operation reaches a terminal status', async () => {
  const client = fakeClient([
    {bulkOperation: {id: 'op', status: BULK_STATUS.CREATED, objectCount: '0'}},
    {bulkOperation: {id: 'op', status: BULK_STATUS.RUNNING, objectCount: '120'}},
    {bulkOperation: {id: 'op', status: BULK_STATUS.COMPLETED, objectCount: '300', rootObjectCount: '100', url: 'https://x'}},
  ]);

  const sleeps = [];
  const operation = await waitForBulkOperation({
    client,
    shop: SHOP,
    id: 'op',
    log: silentLog(),
    sleep: async (ms) => sleeps.push(ms),
  });

  assert.equal(operation.status, BULK_STATUS.COMPLETED);
  assert.equal(operation.rootObjectCount, '100');
  assert.equal(sleeps.length, 2);
});

test('FAILED is an answer, not an exception: the caller decides', async () => {
  const client = fakeClient([
    {bulkOperation: {id: 'op', status: BULK_STATUS.FAILED, errorCode: 'TIMEOUT', partialDataUrl: 'https://partial'}},
  ]);

  const operation = await waitForBulkOperation({client, shop: SHOP, id: 'op', sleep: async () => {}});

  assert.equal(operation.status, BULK_STATUS.FAILED);
  assert.equal(operation.errorCode, 'TIMEOUT');
  assert.equal(operation.partialDataUrl, 'https://partial');
});

test('an operation that never finishes times out instead of polling forever', async () => {
  let clock = 0;
  const client = {
    async request() {
      return {bulkOperation: {id: 'op', status: BULK_STATUS.RUNNING, objectCount: '1'}};
    },
  };

  const error = await caughtAsync(() =>
    waitForBulkOperation({
      client,
      shop: SHOP,
      id: 'op',
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
      pollMs: 1000,
      timeoutMs: 5000,
    })
  );

  assert.equal(error.code, 'POLL_TIMEOUT');
});

test('an operation id that no longer exists is reported clearly', async () => {
  const client = fakeClient([{bulkOperation: null}]);

  const error = await caughtAsync(() => getBulkOperation({client, shop: SHOP, id: 'op'}));

  assert.equal(error.code, 'NOT_FOUND');
});
