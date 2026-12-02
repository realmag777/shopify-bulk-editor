// Guards for the fakes themselves (STATUS, the task on test fakes, points 3
// and 4; I-071).
//
// tests/helpers/fakes.js holds every fake repository, fake auth and hand-built
// GraphQL node to the real thing. These tests make sure the holding works, that
// the one fake it cannot wrap (fakeRepo in helpers/env.js) conforms too, and
// that no new fake slips past it as a bare object literal.

import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import * as coreRepo from '../src/core/db/core-repo.js';
import {productWithVariantsQuery, productsPageQuery} from '../src/connectors/shopify/queries/products.js';
import {fakeRepo, caught} from './helpers/env.js';
import {
  methodMismatches,
  asCoreRepo,
  asTenantRepo,
  asAuth,
  fieldMismatches,
  asLiveNode,
  LIVE_SHAPES,
  LIVE_LINES,
  LIVE_READS,
} from './helpers/fakes.js';

const TESTS = path.dirname(fileURLToPath(import.meta.url));

// ─── Repositories and auth (point 3) ──────────────────────────────────────────

test('a fake with a method the real repository or auth lacks is refused', () => {
  assert.match(caught(() => asCoreRepo({findShopByDomian: async () => null})).message, /core-repo\.findShopByDomian/);
  assert.match(
    caught(() => asTenantRepo({mirror: {writeProdcts: async () => ({})}})).message,
    /ctx\.repo\.mirror\.writeProdcts/
  );
  assert.match(caught(() => asTenantRepo({prices: {get: async () => null}})).message, /ctx\.repo\.prices\.get/);
  assert.match(caught(() => asAuth({getToken: async () => 't'})).message, /auth\.getToken/);
});

test('real names pass, and what a test keeps for itself is left alone', () => {
  const calls = {finished: []};
  assert.doesNotThrow(() => asCoreRepo({calls, rows: new Map(), findShopByDomain: async () => null}));
  assert.doesNotThrow(() =>
    asTenantRepo({
      clock: {now: async () => new Date()},
      syncState: {get: async () => null, set: async () => {}},
      mirror: {writeProducts: async () => ({}), counts: async () => ({})},
      options: {get: async () => null},
    })
  );
  assert.doesNotThrow(() => asAuth({getAccessToken: async () => 't', forceRefresh: async () => 't'}));
});

// The one fake the helper cannot wrap: helpers/env.js is imported by the
// helper itself. Checked here instead, with every method it has.
test('fakeRepo in helpers/env.js has only what core-repo has', () => {
  assert.deepEqual(methodMismatches(coreRepo, fakeRepo(), 'fakeRepo'), []);
});

// A fake repository or auth written as a bare object literal bypasses the
// check. Empty ones hold nothing to check and are allowed.
test('no test hands over a repository or auth as a bare object literal', () => {
  const bare = /\b(repo|auth)\s*[:=]\s*\{(?!\s*\})/g;
  const offenders = [];

  for (const name of readdirSync(TESTS).filter((file) => file.endsWith('.test.js'))) {
    const source = readFileSync(path.join(TESTS, name), 'utf8');
    for (const match of source.matchAll(bare)) {
      offenders.push(`${name}:${source.slice(0, match.index).split('\n').length}`);
    }
  }

  assert.deepEqual(offenders, [], 'wrap it: asCoreRepo, asTenantRepo or asAuth from tests/helpers/fakes.js');
});

// ─── GraphQL nodes (point 4) ──────────────────────────────────────────────────

test('every line of the live export passes its own check', () => {
  for (const line of LIVE_LINES) {
    assert.deepEqual(fieldMismatches(line, LIVE_SHAPES[line.__parentId ? 'variant' : 'product'], 'line'), []);
  }
});

test('every live single-product read passes as a page product; one has a description, one has none (S-92)', () => {
  for (const {product} of LIVE_READS) assert.deepEqual(fieldMismatches(product, LIVE_SHAPES.pageProduct, 'read'), []);
  assert.deepEqual(LIVE_READS.map(({product}) => product.description), ['...', '']);
});

test('a field no live answer has is refused, at any depth and inside lists', () => {
  const product = LIVE_LINES.find((line) => !line.__parentId);
  const variant = LIVE_LINES.find((line) => line.__parentId);

  assert.match(caught(() => asLiveNode({...product, images: []}, 'product')).message, /product\.images/);
  assert.match(
    caught(() => asLiveNode({...product, featuredMedia: {preview: {image: {src: 'x'}}}}, 'product')).message,
    /product\.featuredMedia\.preview\.image\.src/
  );
  assert.match(
    caught(() => asLiveNode({...variant, selectedOptions: [{name: 'Size', label: 'M'}]}, 'variant')).message,
    /variant\.selectedOptions\[0\]\.label/
  );
  // A bulk line is not a page node: its variants arrive as lines of their own.
  assert.match(caught(() => asLiveNode({...product, variants: {edges: []}}, 'product')).message, /product\.variants/);
});

// No live page answer is on file, so the variants connection of LIVE_SHAPES is
// written from the queries. Held to them here: if a query changes shape, this
// fails before a fake built on the old shape can pass.
test('the variants connection is the one the page and single-product queries ask for', () => {
  const connection = /variants\([^)]*\)\s*\{\s*pageInfo\s*\{\s*hasNextPage\s+endCursor\s*\}\s*edges\s*\{\s*node\s*\{/;

  for (const [name, query] of [['productsPage', productsPageQuery()], ['productWithVariants', productWithVariantsQuery()]]) {
    assert.match(query, connection, name);
    for (const field of Object.keys(LIVE_SHAPES.product)) {
      assert.match(query, new RegExp(`\\b${field}\\b`), `${name} does not ask for ${field}`);
    }
  }

  assert.deepEqual(Object.keys(LIVE_SHAPES.pageProduct.variants), ['pageInfo', 'edges']);
  assert.deepEqual(Object.keys(LIVE_SHAPES.pageProduct.variants.pageInfo), ['hasNextPage', 'endCursor']);
});
