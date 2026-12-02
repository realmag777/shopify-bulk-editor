// The probe of each online exchange (D-121, D-122; the experiment S-88;
// src/core/access/edit-probe.js): with the person's own token, the very
// request the worker writes each kind of field with - built by the writer's
// own code - goes to a product that does not exist, and Shopify's answer
// becomes a verdict - yes, no, or Shopify not available - nothing written,
// the token kept nowhere.

import test from 'node:test';
import assert from 'node:assert/strict';

import {signOf, verdictOf, probeEditRights, PROBES, MISSING_PRODUCT, MISSING_VARIANT} from '../src/core/access/edit-probe.js';
import {editProbe, probeVerdicts} from '../src/core/access/people.js';
import {FIELD_PROBES, loadCoreFields} from '../src/core/fields/registry.js';
import {send, sendPortion} from '../src/connectors/shopify/writer.js';
import {testConfig} from './helpers/env.js';

const TOKEN = 'shpua_online_token_of_the_person';
const ok = (body) => ({status: 200, body});
const DENIED = {errors: [{message: 'Access denied for productVariantsBulkUpdate field. Also: The user must have a permission to update product variants.', extensions: {code: 'ACCESS_DENIED'}}]};
const PRICE_NOT_FOUND = {data: {productVariantsBulkUpdate: {product: null, userErrors: [{field: ['productId'], message: 'Product does not exist', code: 'PRODUCT_DOES_NOT_EXIST'}]}}};
const TITLE_NOT_FOUND = {data: {productUpdate: {product: null, userErrors: [{field: ['id'], message: 'Product does not exist'}]}}};

// What the probes send: {query, variables} of each request, in the order
// they went.
async function probeBodies() {
  const bodies = [];
  await probeEditRights({
    shopDomain: 'example.myshopify.com',
    accessToken: TOKEN,
    apiVersion: '2026-07',
    fetchImpl: async (url, options) => {
      bodies.push(JSON.parse(options.body));
      return new Response(JSON.stringify(TITLE_NOT_FOUND), {status: 200});
    },
  });
  return bodies;
}

// The writer's side: every request it makes recorded, every answer an empty
// success - enough for it to go on.
function recordingApi() {
  const sent = [];
  return {
    sent,
    request: async (shop, query, options) => {
      sent.push({query, variables: options.variables});
      return {};
    },
  };
}

// The mutation a document runs: productUpdate, productVariantsBulkUpdate.
const rootOf = (query) => /\{\s*(\w+)\(/.exec(query)?.[1] ?? null;

test('every probe the field registry names is a probe here, and the other way round; a probe writes exactly the fields that name it - compare-at price with the price (D-121, D-122)', () => {
  assert.deepEqual(Object.keys(PROBES).sort(), [...FIELD_PROBES].sort());
  for (const name of FIELD_PROBES) {
    const named = loadCoreFields().filter((field) => field.probe === name).map((field) => field.key).sort();
    assert.deepEqual(Object.keys(PROBES[name]).sort(), named, name);
  }
  assert.deepEqual(Object.keys(PROBES.prices).sort(), ['compare_at_price', 'price']);
  assert.deepEqual([MISSING_PRODUCT, MISSING_VARIANT], ['gid://shopify/Product/1', 'gid://shopify/ProductVariant/1'], 'ids no shop has: the probe never reaches a real product');
});

// D-122: the probe and the worker's write are one mutation, built by one piece
// of code (writer.js, lightRequest): a change to how we write a field changes
// the probe with it. What a portion of a mass operation sends for the probe's
// fields is what the probe sends - the document and the input; an edit of a
// cell runs the same mutation with the same input, only its answer is the
// full product.
test('each probe is the request the worker writes its fields with: a portion of a mass operation sends the same document and input; an edit of a cell, the same mutation and input', async () => {
  const probed = await probeBodies();
  assert.equal(probed.length, FIELD_PROBES.length);
  for (const [name, values] of Object.entries(PROBES)) {
    const changes = Object.entries(values).map(([field, value], index) => ({id: index + 1, field, entity_id: 1, product_id: 1, new_value: value}));
    const portion = recordingApi();
    await sendPortion({api: portion, shop: {id: 1}, changes, onResult: () => {}});
    assert.equal(portion.sent.length, 1, `${name}: one mutation`);
    // The prices and the inventory (stage 9) run the same mutation: a probe is
    // found by its whole document - the fields it answers with.
    const probe = probed.find((body) => body.query === portion.sent[0].query);
    assert.ok(probe, `${name}: a probe runs the mutation a portion runs`);
    assert.equal(probe.query, portion.sent[0].query, `${name}: the same document`);
    assert.deepEqual(probe.variables, portion.sent[0].variables, `${name}: the same input`);

    const inline = recordingApi();
    await send({api: inline, shop: {id: 1}, changes});
    assert.equal(inline.sent.length, 1, `${name}: one mutation`);
    assert.equal(rootOf(inline.sent[0].query), rootOf(probe.query), `${name}: an edit of a cell runs the same mutation`);
    const {variantsFirst, ...input} = inline.sent[0].variables;
    assert.ok(variantsFirst > 0);
    assert.deepEqual(input, probe.variables, `${name}: with the same input`);
  }
});

test('Shopify\'s answer as a sign, and the sign as a verdict: "does not exist" - yes; ACCESS_DENIED or anything not understood - no; no answer, 5xx, 429, THROTTLED - Shopify not available', () => {
  const sign = signOf(ok(DENIED), 'productVariantsBulkUpdate');
  assert.deepEqual([sign.outcome, sign.code], ['access_denied', 'ACCESS_DENIED']);
  assert.equal(verdictOf(sign), 'no');
  assert.equal(verdictOf(signOf(ok(PRICE_NOT_FOUND), 'productVariantsBulkUpdate')), 'yes');
  assert.deepEqual(signOf(ok(TITLE_NOT_FOUND), 'productUpdate'), {outcome: 'user_error', code: null, field: 'id', message: 'Product does not exist'});
  assert.equal(verdictOf(signOf(ok(TITLE_NOT_FOUND), 'productUpdate')), 'yes');
  // Not understood: another user error, an error with no code we know, a success.
  assert.equal(verdictOf(signOf(ok({data: {productUpdate: {userErrors: [{field: ['title'], message: 'Title is too long'}]}}}), 'productUpdate')), 'no');
  assert.equal(verdictOf(signOf(ok({errors: [{message: 'x', extensions: {code: 'INTERNAL_SERVER_ERROR'}}]}), 'productUpdate')), 'no');
  assert.equal(verdictOf(signOf(ok({data: {productUpdate: {product: {id: 'x'}, userErrors: []}}}), 'productUpdate')), 'no');
  assert.equal(verdictOf(signOf({status: 401, body: null}, 'productUpdate')), 'no');
  // Shopify not available: the last verdicts stay.
  for (const answer of [{status: null, body: null}, {status: 503, body: null}, {status: 429, body: null}, ok({errors: [{message: 'Throttled', extensions: {code: 'THROTTLED'}}]})]) {
    assert.equal(verdictOf(signOf(answer, 'productUpdate')), 'unavailable', JSON.stringify(answer));
  }
  assert.equal(signOf(ok({errors: [{message: 'x'.repeat(500), extensions: {code: 'ACCESS_DENIED'}}]}), 'productUpdate').message.length, 160, 'a message cut short');
});

test('the probes: on a product that does not exist, with the person\'s token, at once; prices with a compare-at price above the price; the answer has no token', async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push({url, headers: options.headers, body});
    return new Response(JSON.stringify(rootOf(body.query) === 'productVariantsBulkUpdate' ? DENIED : TITLE_NOT_FOUND), {status: 200});
  };
  const probes = await probeEditRights({shopDomain: 'example.myshopify.com', accessToken: TOKEN, apiVersion: '2026-07', fetchImpl});
  assert.deepEqual(requests.map((r) => r.url), Array(3).fill('https://example.myshopify.com/admin/api/2026-07/graphql.json'));
  assert.deepEqual(requests.map((r) => r.headers['X-Shopify-Access-Token']), [TOKEN, TOKEN, TOKEN]);
  const variants = requests.filter((r) => rootOf(r.body.query) === 'productVariantsBulkUpdate').map((r) => r.body.variables);
  const title = requests.find((r) => rootOf(r.body.query) === 'productUpdate');
  // The prices, and since stage 9 the inventory - the SKU and the barcode.
  assert.deepEqual(variants, [
    {productId: MISSING_PRODUCT, variants: [{id: MISSING_VARIANT, price: '1.00', compareAtPrice: '2.00'}]},
    {productId: MISSING_PRODUCT, variants: [{id: MISSING_VARIANT, inventoryItem: {sku: 'Mintwort probe'}, barcode: 'Mintwort probe'}]},
  ]);
  // Stage 9 (D-122 item 2): the fields productUpdate writes for a person - the
  // status, the vendor and the type too.
  assert.deepEqual(title.body.variables, {product: {id: MISSING_PRODUCT, title: 'Mintwort probe', status: 'DRAFT', vendor: 'Mintwort probe', productType: 'Mintwort probe', tags: ['Mintwort probe']}});
  assert.deepEqual([probes.products.verdict, probes.prices.verdict, probes.inventory.verdict], ['yes', 'no', 'no']);
  assert.equal(JSON.stringify(probes).includes(TOKEN), false);

  // No answer at all - Shopify not available.
  const down = await probeEditRights({shopDomain: 'example.myshopify.com', accessToken: TOKEN, apiVersion: '2026-07', fetchImpl: async () => { throw new TypeError('fetch failed'); }});
  assert.deepEqual([down.products.verdict, down.prices.verdict, down.inventory.verdict], ['unavailable', 'unavailable', 'unavailable']);
});

test('the verdicts as people keeps them: yes - true, no - false, not available or not asked - kept as it was', () => {
  assert.deepEqual(probeVerdicts({products: {verdict: 'yes'}, prices: {verdict: 'no'}, inventory: {verdict: 'yes'}}), {products: true, prices: false, inventory: true});
  assert.deepEqual(probeVerdicts({products: {verdict: 'unavailable'}, prices: {verdict: 'yes'}}), {products: undefined, prices: true, inventory: undefined});
  assert.deepEqual(probeVerdicts(null), {products: undefined, prices: undefined, inventory: undefined});
});

test('editProbe: in production too; the verdicts and signs to the log at debug, never the token', async (t) => {
  const logged = [];
  const log = {debug: (message, fields) => logged.push({message, fields})};
  const probe = editProbe(testConfig({NODE_ENV: 'production'}), log, 1, '42');
  assert.equal(typeof probe, 'function');
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options) => new Response(JSON.stringify(rootOf(JSON.parse(options.body).query) === 'productUpdate' ? TITLE_NOT_FOUND : DENIED), {status: 200});
  t.after(() => { globalThis.fetch = real; });
  const probes = await probe({shopDomain: 'example.myshopify.com', accessToken: TOKEN});
  assert.deepEqual([probes.products.verdict, probes.prices.verdict], ['yes', 'no']);
  assert.equal(logged.length, 1);
  assert.equal(logged[0].message, 'Edit probe');
  assert.deepEqual([logged[0].fields.shopId, logged[0].fields.userId, logged[0].fields.products.verdict, logged[0].fields.prices.verdict], [1, '42', 'yes', 'no']);
  assert.equal(JSON.stringify(logged).includes(TOKEN), false);
});
