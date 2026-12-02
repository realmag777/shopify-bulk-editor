// Deleting the test catalogue (scripts/delete-seed-products.js, D-112 item 3),
// without Shopify: a dry run unless asked otherwise; only products whose tags
// hold sbe-seed exactly; nothing goes when the numbers read in the dry run no
// longer hold; the bulk mutation's file and Shopify's answer to it (S-84).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  argsFrom,
  isDevelopmentStore,
  splitCatalogue,
  planDeletion,
  deleteJsonl,
  readResults,
  seedRuns,
  SEED_TAG,
  CATALOGUE_QUERY,
  PRODUCT_DELETE_MUTATION,
} from '../scripts/delete-seed-products.js';

const gid = (id) => `gid://shopify/Product/${id}`;
const product = (id, tags, extra = {}) => ({id: gid(id), title: `P ${id}`, tags, updatedAt: '2026-10-02T10:00:00Z', ...extra});

test('a dry run unless --confirm is given; numbers are whole, a limit above zero', () => {
  assert.deepEqual(argsFrom([]), {limit: null, confirm: null, keep: null, dryRun: true});
  assert.deepEqual(argsFrom(['--keep', '15']), {limit: null, confirm: null, keep: 15, dryRun: true});
  assert.deepEqual(argsFrom(['--limit', '5', '--confirm', '5', '--keep', '15']), {limit: 5, confirm: 5, keep: 15, dryRun: false});
  // Only --confirm makes it delete: a limit alone is still a dry run, and no
  // limit is no reason for one.
  assert.equal(argsFrom(['--limit', '5', '--keep', '15']).dryRun, true);
  assert.equal(argsFrom(['--confirm', '9995', '--keep', '15']).dryRun, false);
  assert.throws(() => argsFrom(['--limit', '0', '--confirm', '0']), /above zero/);
  assert.throws(() => argsFrom(['--confirm', '2.5']), /whole number/);
  assert.throws(() => argsFrom(['--confirm']), /needs a number/);
  assert.throws(() => argsFrom(['--yes']), /Unknown argument/);
});

test('only a shop Shopify calls a partner development store', () => {
  assert.equal(isDevelopmentStore({shop: {plan: {partnerDevelopment: true}}}), true);
  for (const answer of [{shop: {plan: {partnerDevelopment: false}}}, {shop: {plan: {}}}, {shop: null}, null, {shop: {plan: {partnerDevelopment: 'true'}}}]) {
    assert.equal(isDevelopmentStore(answer), false, JSON.stringify(answer));
  }
});

test('the tag is matched exactly: nothing like it, and no tags at all, stays', () => {
  const {seed, other} = splitCatalogue([
    product(30, ['sbe-test', SEED_TAG, 'seed-20260925']),
    product(10, [SEED_TAG]),
    product(40, ['sbe-test']),
    product(50, ['sbe-seeds', 'SBE-SEED', 'sbe-seed-old', ' sbe-seed', 'xsbe-seed']),
    product(60, []),
    product(70, undefined),
    product(20, ['Accessory', SEED_TAG]),
  ]);
  assert.deepEqual(seed.map((p) => p.id), [gid(10), gid(20), gid(30)]);
  assert.deepEqual(other.map((p) => p.id), [gid(40), gid(50), gid(60), gid(70)]);
});

test('the products with the tag are counted by the run of the generator that made them', () => {
  const {seed} = splitCatalogue([
    product(1, ['sbe-test', SEED_TAG, 'seed-1']),
    product(2, [SEED_TAG, 'seed-20260925', 'winter']),
    product(3, [SEED_TAG, 'seed-20260925']),
    product(4, [SEED_TAG]),
    product(5, [SEED_TAG, 'seed-x', 'seed-']),
    product(6, ['seed-1']),
  ]);
  assert.deepEqual(seedRuns(seed), {'seed-1': 1, 'seed-20260925': 2, none: 2});
});

test('lists go in the order of the ids, compared as numbers, not as text', () => {
  const {seed} = splitCatalogue([product('8304339157061', [SEED_TAG]), product('999', [SEED_TAG]), product('8297716416581', [SEED_TAG])]);
  assert.deepEqual(seed.map((p) => p.id), [gid('999'), gid('8297716416581'), gid('8304339157061')]);
});

test('nothing goes when --confirm or --keep is not what Shopify says now', () => {
  const catalogue = splitCatalogue([product(1, [SEED_TAG]), product(2, [SEED_TAG]), product(3, [SEED_TAG]), product(9, ['real'])]);
  assert.deepEqual(planDeletion(catalogue, {confirm: 3, keep: 1}), {ids: [gid(1), gid(2), gid(3)], refusal: null});
  assert.match(planDeletion(catalogue, {confirm: 2, keep: 1}).refusal, /--confirm 2, but 3 products/);
  assert.match(planDeletion(catalogue, {confirm: 3, keep: 0}).refusal, /--keep 0, but the shop has 1 products without the tag/);
  assert.match(planDeletion(catalogue, {confirm: 3, keep: null}).refusal, /--keep null/);
  assert.equal(planDeletion(catalogue, {confirm: 2, keep: 0}).ids.length, 0);
  assert.match(planDeletion(splitCatalogue([product(9, ['real'])]), {confirm: 0, keep: 1}).refusal, /nothing to delete/);
});

test('a probe takes the first products by id, and a product without the tag is never among them', () => {
  const catalogue = splitCatalogue([product(7, [SEED_TAG]), product(5, ['real']), product(3, [SEED_TAG]), product(4, [SEED_TAG])]);
  const probe = planDeletion(catalogue, {limit: 2, confirm: 2, keep: 1});
  assert.deepEqual(probe, {ids: [gid(3), gid(4)], refusal: null});
  assert.match(planDeletion(catalogue, {limit: 2, confirm: 3, keep: 1}).refusal, /--confirm 3, but 2 products/);
  const all = planDeletion(catalogue, {limit: 10, confirm: 3, keep: 1});
  assert.deepEqual(all.ids, [gid(3), gid(4), gid(7)]);
  assert.ok(!all.ids.includes(gid(5)));
});

test('the file of the bulk mutation: one line per product, ProductDeleteInput as 2026-07 takes it', () => {
  const jsonl = deleteJsonl([gid(1), gid(2)]);
  assert.equal(jsonl, `{"input":{"id":"${gid(1)}"}}\n{"input":{"id":"${gid(2)}"}}\n`);
  assert.match(PRODUCT_DELETE_MUTATION, /productDelete\(input: \$input, synchronous: true\)/);
  assert.match(PRODUCT_DELETE_MUTATION, /\$input: ProductDeleteInput!/);
  assert.match(PRODUCT_DELETE_MUTATION, /deletedProductId/);
  assert.match(PRODUCT_DELETE_MUTATION, /userErrors \{ field message \}/);
  // Every line of the export is a product: no nested connection in the query.
  assert.equal((CATALOGUE_QUERY.match(/edges/g) ?? []).length, 1);
  assert.match(CATALOGUE_QUERY, /node \{ id title tags updatedAt \}/);
});

test('the answer: products deleted, and Shopify\'s own words for every line that was not', () => {
  const text = [
    JSON.stringify({data: {productDelete: {deletedProductId: gid(1), userErrors: []}}, __lineNumber: 0}),
    '',
    JSON.stringify({data: {productDelete: {deletedProductId: null, userErrors: [{field: ['id'], message: 'Product does not exist'}]}}, __lineNumber: 2}),
    JSON.stringify({data: {productDelete: {deletedProductId: gid(2), userErrors: []}}, __lineNumber: 1}),
    JSON.stringify({errors: [{message: 'Internal error'}], __lineNumber: 3}),
  ].join('\n');
  assert.deepEqual(readResults(text), {
    deleted: 2,
    errors: [
      {line: 2, field: ['id'], message: 'Product does not exist'},
      {line: 3, field: null, message: '[{"message":"Internal error"}]'},
    ],
  });
  assert.deepEqual(readResults(''), {deleted: 0, errors: []});
});
