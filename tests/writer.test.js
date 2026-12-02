// The Shopify side of writing edits (stage 3, step 3; connectors/shopify/
// writer.js): the compare-and-set read and the mutations.
//
// The client is a stand-in that records what it was asked and answers the way
// Shopify does, with nodes held to the live answer's shape (I-071). The
// documents themselves are checked against what 2026-07 has (S-52, S-54).

import test from 'node:test';
import assert from 'node:assert/strict';

import {readCurrent, send, SEND_OUTCOME} from '../src/connectors/shopify/writer.js';
import {
  writeCheckQuery,
  productUpdateMutation,
  productVariantsBulkUpdateMutation,
} from '../src/connectors/shopify/queries/writes.js';
import {productSelection, variantSelection} from '../src/connectors/shopify/queries/selections.js';
import {GraphqlError, OutcomeUnknownError, ThrottledError} from '../src/connectors/shopify/graphql.js';
import {loadFieldMap} from '../src/connectors/shopify/mapper.js';
import {caughtAsync} from './helpers/env.js';
import {shopRow, ctxShop} from './helpers/shop.js';
import {asLiveNode} from './helpers/fakes.js';

const SHOP = ctxShop(shopRow({shop_domain: 'bulk-editor-rwtej8o7.myshopify.com'}));

const gid = (type, id) => `gid://shopify/${type}/${id}`;

// A change as the journal hands it over (tenant.js, changeRow).
const change = (overrides = {}) => ({
  id: 1,
  batch_id: 1,
  entity: 'variant',
  entity_id: 1001,
  product_id: 101,
  field: 'price',
  old_value: '10.00',
  new_value: '12.50',
  status: 'sending',
  ...overrides,
});
const titleChange = (overrides = {}) =>
  change({entity: 'product', entity_id: 101, product_id: 101, field: 'title', old_value: 'Old', new_value: 'New', ...overrides});

// The product a mutation answers with, as the single-product read sees it.
function answerProduct(id, {title = `Product ${id}`, variants = [[id * 10 + 1, '10.00']]} = {}) {
  return asLiveNode({
    id: gid('Product', id),
    title,
    handle: `product-${id}`,
    status: 'ACTIVE',
    vendor: 'Vendor',
    productType: 'Gear',
    tags: [],
    variantsCount: {count: variants.length},
    featuredMedia: null,
    updatedAt: '2026-09-24T17:00:00Z',
    variants: {
      pageInfo: {hasNextPage: false, endCursor: null},
      edges: variants.map(([variantId, price], index) => ({
        node: {
          id: gid('ProductVariant', variantId),
          title: `V${index + 1}`,
          sku: `SKU-${variantId}`,
          barcode: null,
          price,
          compareAtPrice: null,
          position: index + 1,
          selectedOptions: [{name: 'Title', value: `V${index + 1}`}],
          inventoryItem: {id: gid('InventoryItem', variantId)},
          updatedAt: '2026-09-24T17:00:00Z',
        },
      })),
    },
  }, 'pageProduct');
}

// Records every request; `answer` decides what comes back or what is thrown.
function stubApi(answer) {
  const calls = [];
  return {
    calls,
    async request(shop, query, options = {}) {
      calls.push({shop, query, ...options});
      return answer({query, ...options}, calls.length);
    },
  };
}

// ─── The documents (S-52, S-54) ───────────────────────────────────────────────

test('the documents are 2026-07\'s: productUpdate with ProductUpdateInput, the variants with their code, no partial updates', () => {
  const product = productUpdateMutation();
  assert.match(product, /productUpdate\(product: \$product\)/);
  assert.match(product, /\$product: ProductUpdateInput!/);
  assert.doesNotMatch(product, /input:/, 'the deprecated argument is not used');
  assert.match(product, /userErrors \{\s+field\s+message\s+\}/);

  const variants = productVariantsBulkUpdateMutation();
  assert.match(variants, /productVariantsBulkUpdate\(productId: \$productId, variants: \$variants\)/);
  assert.match(variants, /\$variants: \[ProductVariantsBulkInput!\]!/);
  assert.match(variants, /userErrors \{\s+field\s+message\s+code\s+\}/);
  assert.doesNotMatch(variants, /allowPartialUpdates/, 'one bad variant writes none (the default, false)');

  // Both answer with the product as the single-product read sees it.
  for (const document of [product, variants]) {
    for (const line of productSelection({indent: 0}).split('\n')) assert.ok(document.includes(line), line);
    for (const line of variantSelection({indent: 0}).split('\n')) assert.ok(document.includes(line), line);
    assert.match(document, /variants\(first: \$variantsFirst\)/);
  }
});

test('the check reads each field on its own node type, with the node\'s updatedAt, and nothing else', () => {
  const query = writeCheckQuery(['title', 'price', 'price']);
  assert.match(query, /nodes\(ids: \$ids\)/);
  assert.match(query, /\.\.\. on Product \{\s+id\s+updatedAt\s+title\s+\}/);
  assert.match(query, /\.\.\. on ProductVariant \{\s+id\s+updatedAt\s+price\s+\}/);
  // A change of stock or of another field is not a conflict: it is not even
  // read. updatedAt is read to stamp a write found by reading (Q-045, I-106),
  // never compared - the write worker's tests hold that.
  assert.doesNotMatch(query, /inventory|compareAtPrice|vendor/);
});

// ─── Reading what Shopify holds ───────────────────────────────────────────────

test('the check is one request, each node once, the values in the journal\'s form', async () => {
  const api = stubApi(({variables}) => ({
    nodes: variables.ids.map((id) => (id.includes('/Product/')
      ? {id, updatedAt: '2026-09-28T10:00:00Z', title: 'Shopify title'}
      : {id, updatedAt: '2026-09-28T10:00:01Z', price: id.endsWith('/1001') ? '10.00' : '99999999999999.99'})),
  }));
  const changes = [
    titleChange({id: 1}),
    change({id: 2, entity_id: 1001}),
    change({id: 3, entity_id: 1002}),
    change({id: 4, entity_id: 1001, field: 'price'}),
  ];

  const current = await readCurrent({api, shop: SHOP, changes});

  assert.equal(api.calls.length, 1);
  assert.equal(api.calls[0].label, 'writeCheck');
  assert.equal(api.calls[0].shop, SHOP);
  assert.deepEqual(api.calls[0].variables.ids, [gid('Product', 101), gid('ProductVariant', 1001), gid('ProductVariant', 1002)]);
  assert.deepEqual([...current], [
    [1, {exists: true, value: 'Shopify title', updatedAt: '2026-09-28T10:00:00Z'}],
    [2, {exists: true, value: '10.00', updatedAt: '2026-09-28T10:00:01Z'}],
    [3, {exists: true, value: '99999999999999.99', updatedAt: '2026-09-28T10:00:01Z'}],
    [4, {exists: true, value: '10.00', updatedAt: '2026-09-28T10:00:01Z'}],
  ]);
});

test('a node Shopify no longer has is not there; an answer for another node is refused', async () => {
  const gone = stubApi(() => ({nodes: [null]}));
  assert.deepEqual([...(await readCurrent({api: gone, shop: SHOP, changes: [change()]}))], [[1, {exists: false, value: null, updatedAt: null}]]);

  const wrong = stubApi(() => ({nodes: [{id: gid('ProductVariant', 9), price: '1.00'}]}));
  assert.equal((await caughtAsync(() => readCurrent({api: wrong, shop: SHOP, changes: [change()]}))).code, 'BAD_ANSWER');

  const short = stubApi(() => ({nodes: []}));
  assert.equal((await caughtAsync(() => readCurrent({api: short, shop: SHOP, changes: [change()]}))).code, 'BAD_ANSWER');

  const none = stubApi(() => {
    throw new Error('never asked');
  });
  assert.equal((await readCurrent({api: none, shop: SHOP, changes: []})).size, 0);
});

// ─── Sending ──────────────────────────────────────────────────────────────────

test('a product\'s fields go in one productUpdate, not repeated blindly, and the answer comes back with the edit', async () => {
  const answered = answerProduct(101, {title: 'New'});
  const api = stubApi(() => ({productUpdate: {product: answered, userErrors: []}}));

  const results = await send({api, shop: SHOP, changes: [titleChange()]});

  assert.equal(api.calls.length, 1);
  assert.deepEqual(
    {label: api.calls[0].label, idempotent: api.calls[0].idempotent, variables: api.calls[0].variables},
    {label: 'productUpdate', idempotent: false, variables: {product: {id: gid('Product', 101), title: 'New'}, variantsFirst: 250}}
  );
  assert.deepEqual(results, [{change: titleChange(), outcome: SEND_OUTCOME.APPLIED, product: answered}]);
});

test('the variants of one product go in one update, prices exactly as typed; another product has its own', async () => {
  const api = stubApi(({variables}) => ({
    productVariantsBulkUpdate: {product: answerProduct(Number(variables.productId.split('/').pop())), userErrors: []},
  }));
  const changes = [
    change({id: 1, entity_id: 1001, new_value: '99999999999999.99'}),
    change({id: 2, entity_id: 1002, new_value: '12.50'}),
    change({id: 3, entity_id: 2001, product_id: 102, new_value: '1200'}),
  ];

  const results = await send({api, shop: SHOP, changes});

  assert.deepEqual(api.calls.map((call) => [call.label, call.idempotent, call.variables]), [
    ['productVariantsBulkUpdate', false, {
      productId: gid('Product', 101),
      variants: [{id: gid('ProductVariant', 1001), price: '99999999999999.99'}, {id: gid('ProductVariant', 1002), price: '12.50'}],
      variantsFirst: 250,
    }],
    ['productVariantsBulkUpdate', false, {productId: gid('Product', 102), variants: [{id: gid('ProductVariant', 2001), price: '1200'}], variantsFirst: 250}],
  ]);
  assert.deepEqual(results.map((result) => [result.change.id, result.outcome, result.product.id]), [
    [1, 'applied', gid('Product', 101)],
    [2, 'applied', gid('Product', 101)],
    [3, 'applied', gid('Product', 102)],
  ]);
});

test('a refusal fails every edit of its mutation, each with Shopify\'s words about itself', async () => {
  const variantErrors = [
    {field: ['variants', '1', 'price'], message: 'Price must be greater than or equal to 0', code: 'GREATER_THAN_OR_EQUAL_TO'},
    {field: null, message: 'Nothing was saved', code: 'INVALID_INPUT'},
  ];
  const api = stubApi(({label}) => (label === 'productUpdate'
    ? {productUpdate: {product: null, userErrors: [{field: ['title'], message: 'Title is too long (maximum is 255 characters)'}]}}
    : {productVariantsBulkUpdate: {product: null, userErrors: variantErrors}}));

  const results = await send({api, shop: SHOP, changes: [
    titleChange({id: 1}),
    change({id: 2, entity_id: 1001}),
    change({id: 3, entity_id: 1002}),
  ]});

  assert.deepEqual(results.map((result) => [result.change.id, result.outcome, result.error]), [
    [1, 'failed', 'Title is too long (maximum is 255 characters)'],
    [2, 'failed', 'Price must be greater than or equal to 0; Nothing was saved'],
    [3, 'failed', 'Price must be greater than or equal to 0'],
  ]);
  assert.deepEqual(results[2].codes, ['GREATER_THAN_OR_EQUAL_TO', 'INVALID_INPUT']);
});

test('an answer that may or may not have run leaves its edits unknown, and the other mutations still go', async () => {
  const api = stubApi(({variables}) => {
    if (variables.productId === gid('Product', 101)) throw new OutcomeUnknownError('Admin API returned 502; the request may have run', {status: 502});
    return {productVariantsBulkUpdate: {product: answerProduct(102), userErrors: []}};
  });

  const results = await send({api, shop: SHOP, changes: [change({id: 1}), change({id: 2, entity_id: 2001, product_id: 102})]});

  assert.equal(api.calls.length, 2);
  assert.deepEqual(results.map((result) => [result.change.id, result.outcome]), [[1, 'unknown'], [2, 'applied']]);
});

test('a fault in what was sent fails its edits; a throttle that outlasted the client goes to the job', async () => {
  const denied = stubApi(() => {
    throw new GraphqlError('Access denied for productVariantsBulkUpdate field', {code: 'ACCESS_DENIED'});
  });
  assert.deepEqual(
    (await send({api: denied, shop: SHOP, changes: [change()]})).map((result) => [result.outcome, result.error]),
    [['failed', 'Access denied for productVariantsBulkUpdate field']]
  );

  const throttled = stubApi(() => {
    throw new ThrottledError('Admin API throttled the request');
  });
  assert.ok((await caughtAsync(() => send({api: throttled, shop: SHOP, changes: [change()]}))) instanceof ThrottledError);

  const broken = stubApi(() => {
    throw new TypeError('not a GraphQL error');
  });
  assert.ok((await caughtAsync(() => send({api: broken, shop: SHOP, changes: [change()]}))) instanceof TypeError);
});

test('a field the map gives no way to write is refused before anything is sent', async () => {
  const map = structuredClone(loadFieldMap());
  delete map.fields.price.write;
  const api = stubApi(() => {
    throw new Error('never asked');
  });
  assert.match((await caughtAsync(() => send({api, shop: SHOP, changes: [change()], map}))).message, /no write block/);
  assert.equal(api.calls.length, 0);
});
