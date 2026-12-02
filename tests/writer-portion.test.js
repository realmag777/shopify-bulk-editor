// The mutations of a portion of a mass operation (stage 5, step 4;
// connectors/shopify/writer.js, sendPortion), the light documents they send
// (queries/writes.js, D-094 item 2) and the compare-and-set read in parts - with
// no database: Shopify is a bucket of points on a clock the test turns.
//
// What is held (plan of stage 5, step 4): a request goes only while the bucket
// after it, less what the requests in flight asked, stays at or above half its
// maximum; at most 16 in flight; the first request of a document alone, until
// its price is known; the answers heard one at a time; an answer that may or
// may not have run is `unknown` and the rest go on; a throttle that outlasted
// the client stops the portion, after the requests in flight.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  sendPortion,
  readCurrent,
  SEND_OUTCOME,
  MAX_IN_FLIGHT,
  NODES_PER_READ,
  BUDGET_FLOOR_SHARE,
} from '../src/connectors/shopify/writer.js';
import {
  productUpdateLightMutation,
  productVariantsBulkUpdateLightMutation,
  writeCheckQuery,
} from '../src/connectors/shopify/queries/writes.js';
import {ThrottleState, OutcomeUnknownError, ThrottledError} from '../src/connectors/shopify/graphql.js';
import {ctxShop, shopRow} from './helpers/shop.js';

const SHOP = ctxShop(shopRow({id: 7, shop_domain: 'portion-test.myshopify.com'}));
const gid = (type, id) => `gid://shopify/${type}/${id}`;
const idOf = (value) => Number(String(value).split('/').pop());

// Journal rows of an operation: a price of product p's variant p * 10, or the
// title of product p.
const priceRow = (p) => ({id: p, entity: 'variant', entity_id: p * 10, product_id: p, field: 'price', old_value: '10.00', new_value: `${10 + (p % 7)}.00`});
const titleRow = (p) => ({id: p, entity: 'product', entity_id: p, product_id: p, field: 'title', old_value: `T${p}`, new_value: `New ${p}`});
const range = (n, from = 1) => Array.from({length: n}, (_, i) => from + i);

// What Shopify answers a light document with: the product's id and
// updatedAt, and the fields the document selects.
function lightAnswer(label, variables, query) {
  const selects = (field) => new RegExp(`\\n\\s*${field}\\n`).test(query);
  if (label === 'productUpdateLight') {
    const product = {id: variables.product.id, updatedAt: '2026-09-29T12:00:00Z'};
    if (selects('title')) product.title = variables.product.title;
    return {productUpdate: {product, userErrors: []}};
  }
  return {
    productVariantsBulkUpdate: {
      product: {id: variables.productId, updatedAt: '2026-09-29T12:00:00Z'},
      productVariants: variables.variants.map((variant) => ({id: variant.id, ...(selects('price') ? {price: variant.price} : {})})),
      userErrors: [],
    },
  };
}

// Shopify as a bucket (S-24): `max` points, `rate` restored a second, on the
// test's clock. A request pays its price when it arrives - refused as
// THROTTLED when the bucket cannot - and answers a moment later with the
// bucket as it stands then; the client's picture of the bucket (ThrottleState,
// graphql.js) is updated from that answer, as the real client does. `primed`
// - an answer already seen, as the portion's compare-and-set read gives one.
// `fault(n)` may throw for the n-th request.
function bucketShop({max = 2000, rate = 100, price = 10, start = max, roundTripMs = 30, primed = true, fault = null} = {}) {
  let clock = 0;
  let level = start;
  let restoredAt = 0;
  const state = new ThrottleState(0);
  const status = () => ({maximumAvailable: max, currentlyAvailable: level, restoreRate: rate});
  if (primed) state.update({requestedQueryCost: 1, throttleStatus: status()}, 0);
  const seen = {requests: 0, lowest: level, inFlight: 0, peak: 0, throttled: 0, alone: []};
  const restore = () => {
    level = Math.min(max, level + ((clock - restoredAt) / 1000) * rate);
    restoredAt = clock;
  };
  return {
    seen,
    now: () => clock,
    // The sender's wait for the bucket: the clock moves on, and the answers
    // on their way land in the meantime.
    async sleep(ms) {
      clock += ms;
      await new Promise(setImmediate);
    },
    api: {
      throttleStateFor: (shopId) => (shopId === SHOP.id && state.currentlyAvailable !== null ? state : null),
      async request(shop, query, {variables, label, idempotent, onCost, estimatedCost}) {
        assert.equal(shop.id, SHOP.id);
        assert.equal(idempotent, false, 'a mutation is never repeated blindly');
        assert.ok(estimatedCost > 0, 'the client is told what the request should cost');
        restore();
        seen.requests += 1;
        const n = seen.requests;
        seen.alone.push(seen.inFlight === 0);
        seen.inFlight += 1;
        seen.peak = Math.max(seen.peak, seen.inFlight);
        try {
          if (level < price) {
            seen.throttled += 1;
            throw new ThrottledError('Admin API throttled the request');
          }
          level -= price;
          seen.lowest = Math.min(seen.lowest, level);
          await new Promise(setImmediate);
          fault?.(n);
          clock += roundTripMs;
          restore();
          state.update({requestedQueryCost: price, actualQueryCost: price, throttleStatus: status()}, clock);
          onCost?.({requested: price, actual: price, throttled: false});
          return lightAnswer(label, variables, query);
        } finally {
          seen.inFlight -= 1;
        }
      },
    },
  };
}

// The results as they were heard, and whether two were ever heard at once.
function listener({hold = 0} = {}) {
  const heard = [];
  let busy = 0;
  let overlapped = false;
  return {
    heard,
    overlapped: () => overlapped,
    async onResult(results) {
      busy += 1;
      if (busy > 1) overlapped = true;
      for (let i = 0; i < hold; i += 1) await new Promise(setImmediate);
      heard.push(...results);
      busy -= 1;
    },
  };
}

// ─── The light documents ──────────────────────────────────────────────────────

test('the light documents ask for the id, updatedAt and the written fields, from the registry - not the whole product', () => {
  const title = productUpdateLightMutation(['title']);
  assert.match(title, /^mutation writeProductLight\b/);
  assert.match(title, /product \{\n\s+id\n\s+updatedAt\n\s+title\n\s+\}/);
  assert.doesNotMatch(title, /variants\(first/);
  assert.doesNotMatch(title, /handle|vendor|featuredMedia/);

  const price = productVariantsBulkUpdateLightMutation(['price']);
  assert.match(price, /^mutation writeVariantsLight\b/);
  assert.match(price, /product \{\n\s+id\n\s+updatedAt\n\s+\}/);
  assert.match(price, /productVariants \{\n\s+id\n\s+price\n\s+\}/);
  assert.doesNotMatch(price, /variants\(first|\$variantsFirst/);

  // Other fields by their read_fragment in fields.map.json.
  assert.match(productVariantsBulkUpdateLightMutation(['compare_at_price']), /productVariants \{\n\s+id\n\s+compareAtPrice\n\s+\}/);
  assert.match(productVariantsBulkUpdateLightMutation(['sku']), /productVariants \{\n\s+id\n\s+sku\n\s+\}/);
  assert.match(productUpdateLightMutation(['product_type']), /product \{\n\s+id\n\s+updatedAt\n\s+productType\n\s+\}/);
});

// ─── The floor of the bucket ──────────────────────────────────────────────────

test('150 products: every one written, the bucket never below half, at most 16 in flight, the first request alone', async () => {
  const shop = bucketShop();
  const heard = listener({hold: 2});
  const costs = new Map();

  const stats = await sendPortion({
    api: shop.api, shop: SHOP, changes: range(150).map(priceRow), onResult: heard.onResult,
    costs, now: shop.now, sleep: shop.sleep,
  });

  assert.equal(heard.heard.length, 150);
  assert.ok(heard.heard.every((result) => result.outcome === SEND_OUTCOME.APPLIED));
  assert.equal(shop.seen.throttled, 0);
  const floor = BUDGET_FLOOR_SHARE * 2000;
  assert.ok(shop.seen.lowest >= floor, `the bucket went down to ${shop.seen.lowest}, below ${floor}`);
  assert.ok(shop.seen.peak <= MAX_IN_FLIGHT, `${shop.seen.peak} in flight`);
  assert.ok(shop.seen.peak > 1, 'the requests after the first go side by side');
  assert.deepEqual(shop.seen.alone.slice(0, 2), [true, true], 'the second waited for the first: its price was not known');
  assert.equal(heard.overlapped(), false, 'one answer at a time into the journal');
  assert.equal(costs.get('productVariantsBulkUpdate:price'), 10, 'the price seen is kept for the next portion');
  assert.deepEqual({requests: stats.requests, requested: stats.requested, actual: stats.actual}, {requests: 150, requested: 1500, actual: 1500});

  // Each applied result carries what the mirror takes from the answer.
  const first = heard.heard.find((result) => result.change.id === 1);
  assert.deepEqual(first.mirror, {
    productId: 1,
    updatedAt: '2026-09-29 12:00:00.000',
    product: {},
    variants: [{id: 10, columns: {price: 11}}],
  });
});

test('a bucket already at half: the requests wait for it to fill, and it never goes below', async () => {
  const shop = bucketShop({start: 1000});
  const heard = listener();

  const stats = await sendPortion({
    api: shop.api, shop: SHOP, changes: range(40).map(priceRow), onResult: heard.onResult,
    costs: new Map([['productVariantsBulkUpdate:price', 10]]), now: shop.now, sleep: shop.sleep,
  });

  assert.equal(heard.heard.length, 40);
  assert.ok(shop.seen.lowest >= 1000, `the bucket went down to ${shop.seen.lowest}`);
  assert.ok(stats.waitedMs > 0, 'it waited for the bucket');
  // 40 × 10 points at 100 a second: about four seconds of the test's clock.
  assert.ok(shop.now() >= 3_900, `the clock moved ${shop.now()} ms`);
});

test('the floor holds at a Plus pace too: 16 in flight at most, the bucket above half', async () => {
  const shop = bucketShop({max: 20_000, rate: 1_000, start: 20_000});
  const heard = listener();
  await sendPortion({
    api: shop.api, shop: SHOP, changes: range(300).map(priceRow), onResult: heard.onResult,
    costs: new Map([['productVariantsBulkUpdate:price', 10]]), now: shop.now, sleep: shop.sleep,
  });
  assert.equal(heard.heard.length, 300);
  assert.equal(shop.seen.peak, MAX_IN_FLIGHT);
  assert.ok(shop.seen.lowest >= 10_000);
});

// ─── What an answer comes to ──────────────────────────────────────────────────

test('an answer that may or may not have run: its edits are unknown, the rest go on', async () => {
  const shop = bucketShop({
    fault: (n) => {
      if (n === 3) throw new OutcomeUnknownError('Admin API request got no response (ECONNRESET: reset); it may have run');
    },
  });
  const heard = listener();
  await sendPortion({api: shop.api, shop: SHOP, changes: range(6).map(priceRow), onResult: heard.onResult, now: shop.now, sleep: shop.sleep});
  assert.equal(heard.heard.length, 6);
  assert.deepEqual(heard.heard.filter((result) => result.outcome === SEND_OUTCOME.UNKNOWN).length, 1);
  assert.equal(heard.heard.filter((result) => result.outcome === SEND_OUTCOME.APPLIED).length, 5);
});

test('a throttle that outlasted the client stops the portion: nothing more goes out, what was in flight is heard, the error goes up', async () => {
  const shop = bucketShop({
    fault: (n) => {
      if (n === 3) throw new ThrottledError('Admin API throttled the request');
    },
  });
  const heard = listener();
  const error = await sendPortion({
    api: shop.api, shop: SHOP, changes: range(40).map(priceRow), onResult: heard.onResult,
    now: shop.now, sleep: shop.sleep,
  }).catch((caught) => caught);
  assert.ok(error instanceof ThrottledError);
  assert.ok(shop.seen.requests < 40, `${shop.seen.requests} requests went out`);
  // Every request but the throttled one was answered and heard.
  assert.equal(heard.heard.length, shop.seen.requests - 1);
});

test('a journal that failed stops the portion too, and its error goes up', async () => {
  const shop = bucketShop();
  let calls = 0;
  const error = await sendPortion({
    api: shop.api, shop: SHOP, changes: range(40).map(priceRow),
    onResult: async () => {
      calls += 1;
      if (calls === 2) throw new Error('the database went away');
    },
    now: shop.now, sleep: shop.sleep,
  }).catch((caught) => caught);
  assert.equal(error?.message, 'the database went away');
  assert.equal(calls, 2, 'nothing heard after the failure');
  assert.ok(shop.seen.requests < 40);
});

test('titles go by productUpdate with the light answer, and the mirror takes the title from it', async () => {
  const shop = bucketShop();
  const heard = listener();
  await sendPortion({api: shop.api, shop: SHOP, changes: range(3).map(titleRow), onResult: heard.onResult, now: shop.now, sleep: shop.sleep});
  assert.equal(heard.heard.length, 3);
  const two = heard.heard.find((result) => result.change.id === 2);
  assert.deepEqual(two.mirror, {productId: 2, updatedAt: '2026-09-29 12:00:00.000', product: {title: 'New 2'}, variants: []});
});

// ─── The compare-and-set read in parts ────────────────────────────────────────

test('the compare-and-set read asks for 250 nodes at a time', async () => {
  const asked = [];
  const api = {
    async request(shop, query, {variables, label}) {
      assert.equal(label, 'writeCheck');
      assert.equal(query, writeCheckQuery(['price']));
      asked.push(variables.ids.length);
      return {nodes: variables.ids.map((id) => ({id, updatedAt: '2026-09-29T12:00:00Z', price: '10.00'}))};
    },
  };
  const changes = range(600).map(priceRow);
  const current = await readCurrent({api, shop: SHOP, changes});
  assert.deepEqual(asked, [NODES_PER_READ, NODES_PER_READ, 100]);
  assert.equal(current.size, 600);
  assert.deepEqual(current.get(600), {exists: true, value: '10.00', updatedAt: '2026-09-29T12:00:00Z'});
  assert.equal(idOf(gid('ProductVariant', 6000)), 6000);
});
