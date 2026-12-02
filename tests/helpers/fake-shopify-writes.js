// Shopify as the write path meets it (stage 3), in memory: the check read
// (nodes), the two mutations, answered from what it holds, and a mutation's
// answer with the product the way the single-product read sees it - nodes held
// to the live answer's shape (I-071). Two ways in:
// - api.request(shop, query, {variables, label}) in place of the GraphQL
//   client, for the worker's own tests (tests/write-worker.test.js);
// - fetchImpl(url, options) in place of fetch, under the real client, for the
//   end-to-end test (tests/stage3-acceptance.test.js). The operation is told by
//   the name its document gives itself, and every answer carries a cost.

import assert from 'node:assert/strict';

import {asLiveNode} from './fakes.js';

const gid = (type, id) => `gid://shopify/${type}/${id}`;
const idOf = (value) => Number(String(value).split('/').pop());

// The documents of src/connectors/shopify/queries/writes.js, by name - the
// light ones of a mass operation's portion too (stage 5, step 4).
const LABELS = [
  [/^\s*query writeCheck\b/, 'writeCheck'],
  [/^\s*mutation writeProduct\b/, 'productUpdate'],
  [/^\s*mutation writeVariants\b/, 'productVariantsBulkUpdate'],
  [/^\s*mutation writeProductLight\b/, 'productUpdateLight'],
  [/^\s*mutation writeVariantsLight\b/, 'productVariantsBulkUpdateLight'],
];

// Whether a document selects `field` - a line of its own in the selection. A
// light answer holds what its document asks for and nothing else, as
// Shopify's does.
const selects = (query, field) => new RegExp(`\\n\\s*${field}\\n`).test(query ?? '');

export function labelOf(query) {
  const found = LABELS.find(([pattern]) => pattern.test(query));
  if (!found) throw new Error('The fake Shopify was sent a document it does not know');
  return found[1];
}

// The dev store's bucket (S-24, S-30): 2000 points, 100 restored a second.
export function costOf({requested = 10, available = 2000} = {}) {
  return {
    requestedQueryCost: requested,
    actualQueryCost: requested,
    throttleStatus: {maximumAvailable: 2000, currentlyAvailable: available, restoreRate: 100},
  };
}

// An answer as fetch gives one.
export function httpAnswer(body, status = 200) {
  return {
    status,
    headers: {get: () => 'fake-request-id'},
    async json() {
      return body;
    },
  };
}

// Shopify's refusal of a request it did not run: THROTTLED, the bucket nearly
// empty, and no actual cost - nothing ran (S-24).
export function throttledAnswer({requested = 50, available = 10} = {}) {
  return httpAnswer({
    errors: [{message: 'Throttled', extensions: {code: 'THROTTLED'}}],
    extensions: {
      cost: {
        requestedQueryCost: requested,
        actualQueryCost: null,
        throttleStatus: {maximumAvailable: 2000, currentlyAvailable: available, restoreRate: 100},
      },
    },
  });
}

// catalogue: [[productId, title, [[variantId, price, option?], ...]], ...].
// A variant's option is {name, value}; without one it is Title: V1, V2, ...
export function fakeShopifyWrites({shopId, catalogue, variantsHaveMore = false}) {
  const products = new Map(catalogue.map(([id, title, variants]) => [id, {
    title,
    variants: variants.map(([vid, price, option = null], index) => ({
      id: vid,
      price,
      option: option ?? {name: 'Title', value: `V${index + 1}`},
      stock: 0,
    })),
  }]));
  const sent = [];
  const requests = [];
  let before = null;
  let clock = Date.parse('2026-09-24T17:00:00Z');
  const stamp = () => {
    clock += 1000;
    return new Date(clock).toISOString().replace('.000Z', 'Z');
  };
  const updatedAt = new Map([...products.keys()].map((id) => [id, stamp()]));

  const variantHome = (variantId) => {
    for (const [productId, product] of products) {
      const variant = product.variants.find((v) => v.id === variantId);
      if (variant) return {productId, variant};
    }
    return null;
  };

  const productNode = (productId) => {
    const product = products.get(productId);
    return asLiveNode({
      id: gid('Product', productId),
      title: product.title,
      handle: `product-${productId}`,
      status: 'ACTIVE',
      vendor: 'Vendor',
      productType: 'Gear',
      tags: [],
      variantsCount: {count: product.variants.length},
      featuredMedia: null,
      updatedAt: updatedAt.get(productId),
      variants: {
        pageInfo: {hasNextPage: variantsHaveMore, endCursor: null},
        edges: product.variants.map((variant, index) => ({
          node: {
            id: gid('ProductVariant', variant.id),
            title: variant.option.value,
            sku: `SKU-${variant.id}`,
            barcode: null,
            price: variant.price,
            compareAtPrice: null,
            position: index + 1,
            selectedOptions: [variant.option],
            inventoryItem: {id: gid('InventoryItem', variant.id)},
            updatedAt: updatedAt.get(productId),
          },
        })),
      },
    }, 'pageProduct');
  };

  // Runs an operation the way Shopify would: the check reads, a mutation
  // changes what the shop holds and answers with the product - the whole of
  // it, or, for a light document, its id, updatedAt and what `query` asks.
  const execute = (label, variables, query = null) => {
    if (label === 'productUpdateLight') {
      const productId = idOf(variables.product.id);
      sent.push({label, productId, title: variables.product.title});
      products.get(productId).title = variables.product.title;
      updatedAt.set(productId, stamp());
      const product = {id: gid('Product', productId), updatedAt: updatedAt.get(productId)};
      if (selects(query, 'title')) product.title = products.get(productId).title;
      return {productUpdate: {product, userErrors: []}};
    }
    if (label === 'productVariantsBulkUpdateLight') {
      const productId = idOf(variables.productId);
      const productVariants = [];
      for (const {id, price} of variables.variants) {
        sent.push({label, variantId: idOf(id), price});
        variantHome(idOf(id)).variant.price = price;
        productVariants.push({id, ...(selects(query, 'price') ? {price} : {})});
      }
      updatedAt.set(productId, stamp());
      return {productVariantsBulkUpdate: {product: {id: gid('Product', productId), updatedAt: updatedAt.get(productId)}, productVariants, userErrors: []}};
    }
    if (label === 'writeCheck') {
      return {
        nodes: variables.ids.map((id) => {
          // updatedAt as the live check reads it (I-106): the node's own; a
          // variant's is its product's here, as in this fake's answers.
          if (id.includes('/Product/')) {
            const product = products.get(idOf(id));
            return product ? {id, updatedAt: updatedAt.get(idOf(id)), title: product.title} : null;
          }
          const home = variantHome(idOf(id));
          return home ? {id, updatedAt: updatedAt.get(home.productId), price: home.variant.price} : null;
        }),
      };
    }
    if (label === 'productUpdate') {
      const productId = idOf(variables.product.id);
      sent.push({label, productId, title: variables.product.title});
      products.get(productId).title = variables.product.title;
      updatedAt.set(productId, stamp());
      return {productUpdate: {product: productNode(productId), userErrors: []}};
    }
    if (label === 'productVariantsBulkUpdate') {
      const productId = idOf(variables.productId);
      for (const {id, price} of variables.variants) {
        sent.push({label, variantId: idOf(id), price});
        variantHome(idOf(id)).variant.price = price;
      }
      updatedAt.set(productId, stamp());
      return {productVariantsBulkUpdate: {product: productNode(productId), userErrors: []}};
    }
    throw new Error(`The fake Shopify was not asked for ${label}`);
  };

  return {
    products,
    sent,
    requests,
    execute,
    // Runs before an answer: may throw, may return an answer of its own (the
    // data for api.request, a whole answer for fetchImpl), may do what a person
    // does in the admin in the meantime.
    before(fn) {
      before = fn;
    },
    priceOf(variantId) {
      return variantHome(variantId)?.variant.price ?? null;
    },
    // A price changed in the admin.
    setPrice(variantId, price) {
      variantHome(variantId).variant.price = price;
    },
    // Stock changed in the admin: Shopify moves the product's updatedAt, and
    // nothing a price edit reads (PLAN, stage 3, acceptance).
    setStock(variantId, quantity) {
      const home = variantHome(variantId);
      home.variant.stock = quantity;
      updatedAt.set(home.productId, stamp());
    },
    remove(productId) {
      products.delete(productId);
    },
    api: {
      async request(shop, query, {variables, label, idempotent = true} = {}) {
        assert.equal(shop.id, shopId, 'every request is for the shop of the job');
        if (label !== 'writeCheck') assert.equal(idempotent, false, 'a mutation is never repeated blindly');
        assert.equal(labelOf(query), label, 'the label names the document sent');
        requests.push({label, variables, query});
        const own = await before?.(label, variables);
        if (own !== undefined) return own;
        return execute(label, variables, query);
      },
    },
    async fetchImpl(url, options) {
      const {query, variables} = JSON.parse(options.body);
      const label = labelOf(query);
      requests.push({label, variables, url, query});
      const own = await before?.(label, variables);
      if (own !== undefined) return own;
      return httpAnswer({data: execute(label, variables, query), extensions: {cost: costOf()}});
    },
  };
}
