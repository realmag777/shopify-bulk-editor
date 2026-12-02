import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {
  parseGid,
  numericIdFromGid,
  gidFor,
  toCore,
  toRemote,
  toJournal,
  toDbDateTime,
  productRowFromNode,
  variantRowFromNode,
  applyVariantAggregates,
  rowsFromWebhookBody,
  looksTruncated,
  SUSPICIOUS_VARIANT_COUNT,
  CONVERTERS,
} from '../src/connectors/shopify/mapper.js';
import {caught} from './helpers/env.js';
import {lightRequest} from '../src/connectors/shopify/writer.js';
import {asLiveNode} from './helpers/fakes.js';

// Bulk lines built by hand, held to the live export's fields
// (tests/helpers/fakes.js).
function productNode(overrides = {}) {
  return asLiveNode({
    id: 'gid://shopify/Product/1234567890',
    title: 'Aeropress Go',
    handle: 'aeropress-go',
    status: 'ACTIVE',
    vendor: 'Aerobie',
    productType: 'Coffee gear',
    tags: ['travel', 'brewing'],
    variantsCount: {count: 2},
    featuredMedia: {preview: {image: {url: 'https://cdn.shopify.com/a.jpg'}}},
    updatedAt: '2026-09-22T17:56:34.600Z',
    ...overrides,
  }, 'product');
}

function variantNode(overrides = {}) {
  return asLiveNode({
    id: 'gid://shopify/ProductVariant/9001',
    __parentId: 'gid://shopify/Product/1234567890',
    title: 'Default Title',
    sku: 'AP-GO',
    barcode: '0123456789012',
    price: '39.90',
    compareAtPrice: '49.90',
    position: 1,
    selectedOptions: [{name: 'Title', value: 'Default Title'}],
    inventoryItem: {id: 'gid://shopify/InventoryItem/555'},
    updatedAt: '2026-09-22T17:56:34.600Z',
    ...overrides,
  }, 'variant');
}

function webhookBody(overrides = {}) {
  return {
    id: 1234567890,
    admin_graphql_api_id: 'gid://shopify/Product/1234567890',
    title: 'Aeropress Go',
    handle: 'aeropress-go',
    status: 'active',
    vendor: 'Aerobie',
    product_type: 'Coffee gear',
    tags: 'travel, brewing',
    updated_at: '2026-09-22T12:56:34-05:00',
    image: {src: 'https://cdn.shopify.com/a.jpg'},
    options: [{name: 'Size', position: 1, values: ['S', 'L']}],
    variants: [
      {
        id: 9001,
        admin_graphql_api_id: 'gid://shopify/ProductVariant/9001',
        product_id: 1234567890,
        title: 'S',
        sku: 'AP-GO-S',
        barcode: null,
        price: '39.90',
        compare_at_price: '49.90',
        position: 1,
        option1: 'S',
        inventory_item_id: 555,
        updated_at: '2026-09-22T12:56:34-05:00',
      },
    ],
    ...overrides,
  };
}

// ─── Identifiers ──────────────────────────────────────────────────────────────

test('a GID yields its type and numeric id', () => {
  assert.deepEqual(parseGid('gid://shopify/Product/42'), {type: 'Product', id: 42});
  // Metafield GIDs carry a query string; the id still parses.
  assert.deepEqual(parseGid('gid://shopify/Metafield/7?namespace=x'), {type: 'Metafield', id: 7});
  assert.equal(parseGid('42'), null);
  assert.equal(parseGid(null), null);
});

test('an unparseable id fails loudly instead of writing to an unknown row', () => {
  assert.equal(numericIdFromGid('gid://shopify/Product/42', 'Product'), 42);

  assert.match(caught(() => numericIdFromGid('nope')).message, /Not a Shopify GID/);
  assert.match(
    caught(() => numericIdFromGid('gid://shopify/ProductVariant/1', 'Product')).message,
    /Expected a Product GID/
  );
  // The error must not carry the value when it is not a string: no "[object
  // Object]" and nothing unexpected reaching the log.
  assert.match(caught(() => numericIdFromGid({secret: 1})).message, /object$/);
});

test('gidFor is the inverse of parsing', () => {
  assert.equal(numericIdFromGid(gidFor('Product', 99), 'Product'), 99);
});

// ─── Converters ───────────────────────────────────────────────────────────────

test('money crosses the boundary as a string and lives in the mirror as a number', () => {
  assert.equal(toCore('price', '39.90'), 39.9);
  assert.equal(toCore('price', null), null);
  assert.equal(toCore('price', ''), null);
  assert.equal(toCore('compare_at_price', 'not money'), null);
});

// I-018, revised at stage 3 (I-089): a price goes out as the decimal string
// the journal holds, exactly - never through a float and toFixed(2).
// S-95: Shopify empties a type on "" and leaves it on null; the status goes
// as it is (UNLISTED too).
test('an emptied type is sent as ""; a type and a status as they are', () => {
  assert.equal(toRemote('product_type', null), '');
  assert.equal(toRemote('product_type', 'Boots'), 'Boots');
  assert.equal(toRemote('status', 'UNLISTED'), 'UNLISTED');
  assert.equal(toRemote('vendor', 'Acme'), 'Acme');
  // Step 2 (S-95): a SKU and a barcode empty on "" too.
  assert.equal(toRemote('sku', null), '');
  assert.equal(toRemote('barcode', null), '');
  assert.equal(toRemote('barcode', '0123'), '0123');
});

// R-219 (G15): no tags is the empty list - productUpdate(tags: []) empties
// them ("Updating `tags` overwrites any existing tags", ProductUpdateInput);
// null would leave them as they are, as with the type (S-95).
test('no tags are sent as the empty list, never null; tags as a list', () => {
  assert.deepEqual(toRemote('tags', null), []);
  assert.deepEqual(toRemote('tags', ''), []);
  assert.deepEqual(toRemote('tags', 'a, b'), ['a', 'b']);
  // And so the request a mass operation sends for the last tag removed.
  const sent = lightRequest([{field: 'tags', entity_id: 1, product_id: 1, new_value: null}]);
  assert.deepEqual(sent.variables.product.tags, []);
});

test('a price is sent as the decimal string it is, and read into the journal as one', () => {
  assert.equal(toRemote('price', '39.90'), '39.90');
  assert.equal(toRemote('price', '39.9'), '39.9');
  assert.equal(toRemote('price', '1200'), '1200');
  assert.equal(toRemote('price', '99999999999999.99'), '99999999999999.99', 'past what a float holds exactly');
  assert.equal(toRemote('price', ' 12.50 '), '12.50');
  assert.equal(toRemote('price', 39.9), '39.9', 'a number, not rounded to two places');
  assert.equal(toRemote('price', null), null);
  assert.equal(toRemote('price', '1e3'), null);
  assert.equal(toRemote('price', 'not money'), null);

  assert.equal(toJournal('price', '39.90'), '39.90', 'Money read stays a string');
  assert.equal(toJournal('price', '99999999999999.99'), '99999999999999.99');
  assert.equal(toJournal('compare_at_price', null), null);
  assert.equal(toJournal('price', 'not money'), null);
  // A field without to_journal reads as to_core says.
  assert.equal(toJournal('title', 'Snowboard'), 'Snowboard');
  assert.equal(toJournal('status', 'active'), 'ACTIVE');
});

test('tags are an array in GraphQL, a string in a webhook, a string in the mirror', () => {
  assert.equal(toCore('tags', ['travel', 'brewing']), 'travel, brewing');
  assert.equal(toCore('tags', 'travel, brewing', {source: 'webhook'}), 'travel, brewing');
  assert.deepEqual(toRemote('tags', 'travel, brewing'), ['travel', 'brewing']);
  assert.deepEqual(CONVERTERS.string_to_tags(''), []);
});

// A live export returns tags: [] for an untagged product and a webhook body
// returns tags: "". Both are the same fact and must land in the column the
// same way, or every filter has to test for two spellings of "none".
test('a product with no tags is NULL, whichever source it came from', () => {
  assert.equal(toCore('tags', []), null);
  assert.equal(toCore('tags', '', {source: 'webhook'}), null);
  assert.equal(toCore('tags', '   ', {source: 'webhook'}), null);
});

test('status is uppercased whichever door it came through', () => {
  assert.equal(toCore('status', 'ACTIVE'), 'ACTIVE');
  assert.equal(toCore('status', 'active', {source: 'webhook'}), 'ACTIVE');
});

test('an unknown field name is a programming error, not a silent null', () => {
  assert.match(caught(() => toCore('colour', 'red')).message, /not in fields.map.json/);
});

// ─── Time ─────────────────────────────────────────────────────────────────────

test('timestamps become UTC strings the driver cannot reinterpret', () => {
  assert.equal(toDbDateTime('2026-09-22T17:56:34.600Z'), '2026-09-22 17:56:34.600');
  // A webhook body carries the shop's offset. Five hours behind UTC.
  assert.equal(toDbDateTime('2026-09-22T12:56:34-05:00'), '2026-09-22 17:56:34.000');
  assert.equal(toDbDateTime('not a date'), null);
  assert.equal(toDbDateTime(null), null);
});

// ─── GraphQL nodes ────────────────────────────────────────────────────────────

test('a product node becomes a mirror row', () => {
  const row = productRowFromNode(productNode());

  assert.equal(row.id, 1234567890);
  assert.equal(row.gid, 'gid://shopify/Product/1234567890');
  assert.equal(row.title, 'Aeropress Go');
  assert.equal(row.status, 'ACTIVE');
  assert.equal(row.product_type, 'Coffee gear');
  assert.equal(row.tags, 'travel, brewing');
  assert.equal(row.variants_count, 2);
  assert.equal(row.image_url, 'https://cdn.shopify.com/a.jpg');
  assert.equal(row.updated_at_remote, '2026-09-22 17:56:34.600');
});

// A product as a page or single-product query returns it, carrying its
// variants connection - the only shape in which a product node has variants
// at all. (This used to pass a bare list, which Shopify never sends.)
test('the raw column keeps the node but not its variants', () => {
  const node = asLiveNode({
    ...productNode(),
    variants: {
      pageInfo: {hasNextPage: false, endCursor: null},
      edges: [{node: {id: 'gid://shopify/ProductVariant/1'}}],
    },
  }, 'pageProduct');
  const row = productRowFromNode(node);
  const raw = JSON.parse(row.raw);

  assert.equal(raw.title, 'Aeropress Go');
  assert.equal(raw.variants, undefined);
});

test('a product without a featured image or a type maps to nulls, not to undefined', () => {
  const row = productRowFromNode(productNode({featuredMedia: null, productType: null, vendor: null}));

  assert.equal(row.image_url, null);
  assert.equal(row.product_type, null);
  assert.equal(row.vendor, null);
});

test('a node without updatedAt is refused: the mirror column is NOT NULL', () => {
  assert.match(
    caught(() => productRowFromNode(productNode({updatedAt: null}))).message,
    /updatedAt is missing/
  );
});

test('a variant node finds its parent through __parentId', () => {
  const row = variantRowFromNode(variantNode());

  assert.equal(row.id, 9001);
  assert.equal(row.product_id, 1234567890);
  assert.equal(row.price, 39.9);
  assert.equal(row.compare_at_price, 49.9);
  assert.equal(row.inventory_item_id, 555);
  assert.deepEqual(JSON.parse(row.selected_options), [{name: 'Title', value: 'Default Title'}]);
});

test('a variant read under its product finds its parent too', () => {
  const node = variantNode();
  delete node.__parentId;
  node.product = {id: 'gid://shopify/Product/777'};

  assert.equal(variantRowFromNode(node).product_id, 777);
  // An explicit parent wins over both.
  assert.equal(variantRowFromNode(node, 888).product_id, 888);
});

test('a parentless variant is refused rather than attached to nothing', () => {
  const node = variantNode();
  delete node.__parentId;

  assert.match(caught(() => variantRowFromNode(node)).message, /no parent product/);
});

test('the price range comes from the variants, the count from the node', () => {
  const product = productRowFromNode(productNode({variantsCount: {count: 3}}));
  const variants = [
    variantRowFromNode(variantNode({id: 'gid://shopify/ProductVariant/1', price: '10.00'})),
    variantRowFromNode(variantNode({id: 'gid://shopify/ProductVariant/2', price: '30.50'})),
  ];

  applyVariantAggregates(product, variants);

  assert.equal(product.price_min, 10);
  assert.equal(product.price_max, 30.5);
  // Three exist in Shopify even though two rows are in hand: the node's own
  // count is the truth, and this is what keeps a cut-short body from making a
  // product look smaller than it is.
  assert.equal(product.variants_count, 3);
});

test('a product with no variants has no price range', () => {
  const product = applyVariantAggregates(productRowFromNode(productNode({variantsCount: {count: 0}})), []);

  assert.equal(product.price_min, null);
  assert.equal(product.price_max, null);
  assert.equal(product.variants_count, 0);
});

// ─── Webhook bodies ───────────────────────────────────────────────────────────

test('a webhook body produces the same row shape as a GraphQL node', () => {
  const fromNode = productRowFromNode(productNode());
  const {product} = rowsFromWebhookBody(webhookBody());

  assert.deepEqual(Object.keys(product).sort(), Object.keys(fromNode).sort());

  assert.equal(product.id, 1234567890);
  assert.equal(product.status, 'ACTIVE');
  assert.equal(product.tags, 'travel, brewing');
  assert.equal(product.image_url, 'https://cdn.shopify.com/a.jpg');
  // The shop's offset resolved to the same instant the GraphQL node reported.
  assert.equal(product.updated_at_remote, '2026-09-22 17:56:34.000');
});

test('REST option1/2/3 are rebuilt into the shape the mirror already stores', () => {
  const {variants} = rowsFromWebhookBody(webhookBody());

  assert.deepEqual(JSON.parse(variants[0].selected_options), [{name: 'Size', value: 'S'}]);
  assert.equal(variants[0].price, 39.9);
  assert.equal(variants[0].inventory_item_id, 555);
});

test('a body without an admin_graphql_api_id still yields a GID', () => {
  const body = webhookBody();
  delete body.admin_graphql_api_id;

  assert.equal(rowsFromWebhookBody(body).product.gid, 'gid://shopify/Product/1234567890');
});

test('a body without a product id is refused', () => {
  assert.match(caught(() => rowsFromWebhookBody({})).message, /no product id/);
  assert.match(caught(() => rowsFromWebhookBody(null)).message, /no product id/);
});

// ─── Truncation (D-043, S-27) ─────────────────────────────────────────────────

test('a body is suspected of truncation when the mirror knows of more variants', () => {
  assert.equal(looksTruncated({variantsInBody: 3, mirrorVariantCount: 7}), true);
  assert.equal(looksTruncated({variantsInBody: 7, mirrorVariantCount: 7}), false);
  assert.equal(looksTruncated({variantsInBody: 9, mirrorVariantCount: 7}), false);
});

test('a body is suspected of truncation at the suspicious round number', () => {
  assert.equal(looksTruncated({variantsInBody: SUSPICIOUS_VARIANT_COUNT}), true);
  assert.equal(looksTruncated({variantsInBody: SUSPICIOUS_VARIANT_COUNT - 1}), false);
  // Unknown mirror count must not make an ordinary body look truncated.
  assert.equal(looksTruncated({variantsInBody: 2, mirrorVariantCount: null}), false);
});

test('a product with no variants in the body is not treated as truncated by itself', () => {
  const {product, variants, variantsInBody} = rowsFromWebhookBody(webhookBody({variants: []}));

  assert.equal(variants.length, 0);
  assert.equal(variantsInBody, 0);
  assert.equal(product.variants_count, 0);
  assert.equal(looksTruncated({variantsInBody, mirrorVariantCount: 0}), false);
});

// ─── Against the real deliveries ──────────────────────────────────────────────
//
// tests/fixtures/webhook-products-*.json are actual bodies from the dev shop
// (DECISIONS S-32), not written by hand. Everything below would pass against an
// invented body too - which is the reason to run it against these.

function fixture(name) {
  return JSON.parse(
    readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', name),
      'utf8'
    )
  );
}

test('a real products/create body maps to a mirror row', () => {
  const {product, variants, variantsInBody} = rowsFromWebhookBody(fixture('webhook-products-create.json'));

  assert.equal(product.id, 8297856106565);
  assert.equal(product.gid, 'gid://shopify/Product/8297856106565');
  assert.equal(product.title, 'HELLO WORLD 2026');
  assert.equal(product.status, 'ACTIVE');
  // The body carries the shop's offset; the mirror stores the UTC instant.
  assert.equal(product.updated_at_remote, '2026-09-22 20:06:01.000');
  // An untagged product arrives as tags: "" and is NULL in the mirror - the
  // same value the GraphQL side's tags: [] produces.
  assert.equal(product.tags, null);
  assert.equal(product.image_url, 'https://cdn.shopify.com/s/files/1/0763/5497/7861/files/1.png?v=1790107534');

  assert.equal(variantsInBody, 1);
  assert.equal(variants[0].id, 45823825936453);
  assert.equal(variants[0].price, 300);
  assert.equal(variants[0].sku, null);
  assert.equal(variants[0].inventory_item_id, 47874013036613);
  assert.deepEqual(JSON.parse(variants[0].selected_options), [
    {name: 'Title', value: 'Default Title'},
  ]);
});

test('a real products/update body maps the same way', () => {
  const {product, variants} = rowsFromWebhookBody(fixture('webhook-products-update.json'));

  assert.equal(product.id, 8297856106565);
  assert.equal(product.variants_count, variants.length);
  assert.equal(product.price_min, 300);
  assert.equal(product.price_max, 300);
});

// The delete body is twenty bytes: {"id": 8297856106565}. No GID, no title, no
// updated_at - so a delete handler has the numeric id and nothing else, which
// happens to be exactly the mirror's primary key.
test('a real products/delete body carries the id and nothing else', () => {
  const body = fixture('webhook-products-delete.json');

  assert.deepEqual(Object.keys(body), ['id']);
  assert.equal(body.id, 8297856106565);

  // It cannot go through the product mapper at all: there is no updated_at to
  // put in a NOT NULL column. A delete is a lookup by id, not a row.
  assert.match(caught(() => rowsFromWebhookBody(body)).message, /updated_at is missing/);
});

// ─── A product with 150 variants, delivered for real (S-34) ───────────────────

const LAST_VARIANT_ID = 45823871483973;

test('a real body of a 150-variant product carries 100 variants and lists all 150', () => {
  const {variants, variantsInBody, variantGidsInBody} = rowsFromWebhookBody(
    fixture('webhook-products-create-150-variants.json')
  );

  assert.equal(variantsInBody, SUSPICIOUS_VARIANT_COUNT);
  assert.equal(variants.length, 100);
  assert.equal(variantGidsInBody, 150);

  // The most direct of the three signals, on its own: no mirror count needed.
  assert.equal(looksTruncated({variantsInBody, variantGidsInBody}), true);
});

test('options are rebuilt correctly on a product with several of them', () => {
  const {variants} = rowsFromWebhookBody(fixture('webhook-products-create-150-variants.json'));

  assert.deepEqual(JSON.parse(variants[0].selected_options), [
    {name: 'Size', value: 'XS'},
    {name: 'Color', value: 'Red'},
  ]);
  assert.deepEqual(JSON.parse(variants[99].selected_options), [
    {name: 'Size', value: '3XL'},
    {name: 'Color', value: 'Indigo'},
  ]);
});

// Why a truncated body must never be written as it stands: the product row's
// aggregates are computed from the variants in hand, and a third of them are
// missing. Real range 10..159, real count 150.
test('aggregates computed from a truncated body are wrong, which is why it is re-fetched', () => {
  const {product} = rowsFromWebhookBody(fixture('webhook-products-create-150-variants.json'));

  assert.equal(product.variants_count, 100);
  assert.equal(product.price_min, 10);
  assert.equal(product.price_max, 109);
});

// The case that makes truncation matter at all: the price of variant 150 is
// changed, a products/update arrives - and the changed variant is not in it.
test('an update to a variant past the cap arrives without that variant in the body', () => {
  const body = fixture('webhook-products-update-150-variants-last-price.json');
  const {variants, variantGidsInBody} = rowsFromWebhookBody(body);

  assert.equal(variants.some((v) => v.id === LAST_VARIANT_ID), false);

  // Only variant_gids knows it changed: its updated_at moved, and on exactly
  // one entry.
  const entry = body.variant_gids.find(
    (g) => g.admin_graphql_api_id === `gid://shopify/ProductVariant/${LAST_VARIANT_ID}`
  );
  assert.equal(entry.updated_at, '2026-09-22T20:32:16.000Z');

  const newest = body.variant_gids.filter((g) => g.updated_at === entry.updated_at);
  assert.equal(newest.length, 1);

  assert.equal(looksTruncated({variantsInBody: variants.length, variantGidsInBody}), true);
});

test('variant_gids alone does not flag a body that is not truncated', () => {
  const {variantsInBody, variantGidsInBody} = rowsFromWebhookBody(fixture('webhook-products-create.json'));

  assert.equal(variantsInBody, 1);
  assert.equal(variantGidsInBody, 1);
  assert.equal(looksTruncated({variantsInBody, variantGidsInBody}), false);
});
