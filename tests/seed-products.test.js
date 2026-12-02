// The test catalogue of stage 4 (scripts/seed-products.js), without Shopify:
// the same seed makes the same catalogue, and what goes into the bulk
// mutation's file is ProductSetInput as 2026-07 takes it (S-60) - drafts with
// the seed tags, options and variants that agree, prices as decimal strings.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  generateCatalogue,
  toJsonl,
  catalogueStats,
  mulberry32,
  SEED_TAGS,
  MAX_COUNT,
  PRODUCT_SET_MUTATION,
} from '../scripts/seed-products.js';

test('the same seed makes the same catalogue; another seed another one', () => {
  assert.deepEqual(generateCatalogue({count: 50, seed: 7}), generateCatalogue({count: 50, seed: 7}));
  assert.notDeepEqual(generateCatalogue({count: 50, seed: 7}), generateCatalogue({count: 50, seed: 8}));
  const random = mulberry32(1);
  assert.ok([random(), random(), random()].every((value) => value >= 0 && value < 1));
});

test('every product is a draft with the seed tags; about 30% have 2-10 variants, never more than three options', () => {
  const products = generateCatalogue({count: 2000, seed: 20260925});
  const multi = products.filter((p) => p.variants.length > 1);
  assert.ok(multi.length > 2000 * 0.25 && multi.length < 2000 * 0.35, `${multi.length} of 2000 with variants`);
  for (const product of products) {
    assert.equal(product.status, 'DRAFT');
    for (const tag of SEED_TAGS) assert.ok(product.tags.includes(tag), product.title);
    assert.ok(product.variants.length >= 1 && product.variants.length <= 10, product.title);
    assert.ok(product.productOptions.length >= 1 && product.productOptions.length <= 3, product.title);
    assert.ok(product.title && product.vendor && product.productType, product.title);
  }
});

test('options and variants agree: every value a variant uses is its option\'s, every combination once', () => {
  for (const product of generateCatalogue({count: 500, seed: 3})) {
    const offered = new Map(product.productOptions.map((option) => [option.name, new Set(option.values.map((v) => v.name))]));
    const combinations = new Set();
    for (const variant of product.variants) {
      assert.equal(variant.optionValues.length, product.productOptions.length, product.title);
      for (const {optionName, name} of variant.optionValues) {
        assert.ok(offered.get(optionName)?.has(name), `${product.title}: ${optionName} ${name}`);
      }
      combinations.add(variant.optionValues.map((v) => v.name).join('/'));
    }
    assert.equal(combinations.size, product.variants.length, product.title);
  }
});

test('prices are decimal strings with two places and above zero; SKUs are unique', () => {
  const skus = new Set();
  let variants = 0;
  for (const product of generateCatalogue({count: 1000, seed: 11})) {
    for (const variant of product.variants) {
      variants += 1;
      assert.match(variant.price, /^\d+\.\d{2}$/);
      assert.ok(Number(variant.price) >= 5 && Number(variant.price) <= 500, variant.price);
      if (variant.compareAtPrice !== undefined) assert.match(variant.compareAtPrice, /^\d+\.\d{2}$/);
      skus.add(variant.sku);
    }
  }
  assert.equal(skus.size, variants);
});

test('the file is one {input} a line, and 10 000 products fit well inside the 100 MB a bulk mutation takes', () => {
  const products = generateCatalogue({count: MAX_COUNT, seed: 20260925});
  const jsonl = toJsonl(products);
  const lines = jsonl.trimEnd().split('\n');
  assert.equal(lines.length, MAX_COUNT);
  assert.deepEqual(Object.keys(JSON.parse(lines[0])), ['input']);
  const stats = catalogueStats(products, jsonl);
  assert.ok(stats.bytes < 100 * 1024 * 1024 * 0.2, `${stats.bytes} bytes`);
  assert.ok(stats.variants < 50_000, 'below the lower variant threshold of the docs (S-60)');
  assert.match(PRODUCT_SET_MUTATION, /productSet\(input: \$input\)/);
  assert.match(PRODUCT_SET_MUTATION, /userErrors \{ field message code \}/);
});

test('a count outside 1..10 000 is refused', () => {
  for (const count of [0, -1, 10_001, 1.5]) assert.throws(() => generateCatalogue({count}), RangeError, String(count));
});
