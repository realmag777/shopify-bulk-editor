// Stand-ins checked against the real thing (STATUS, the task on test fakes,
// points 3 and 4; the root is I-051).
//
// A fake repository or auth may hold only what the real one has, under the
// same names: a method the real object lacks is a test passing against code
// that cannot run. A GraphQL node built by hand may hold only fields a live
// answer has, at the same depth: a field Shopify never sends is a test of a
// path production never takes.
//
// Everything else a fake carries - recorded calls, state kept for assertions -
// is the test's own and is left alone: only functions are held to the real
// object, and only keys are held to the live sample.

import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import * as coreRepo from '../../src/core/db/core-repo.js';
import {createRepositories} from '../../src/core/db/tenant.js';
import {createAuth} from '../../src/connectors/shopify/auth.js';
import {createTokenCrypto} from '../../src/core/crypto.js';
import {testConfig, silentLog} from './env.js';

// ─── Repositories and auth ────────────────────────────────────────────────────

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

// Every function in `fake`, at any depth, must be a function at the same path
// in `real`. Returns the paths that are not.
export function methodMismatches(real, fake, where) {
  const found = [];
  for (const [key, value] of Object.entries(fake)) {
    const at = `${where}.${key}`;
    if (typeof value === 'function') {
      if (typeof real?.[key] !== 'function') found.push(at);
    } else if (isPlainObject(value)) {
      found.push(...methodMismatches(real?.[key], value, at));
    }
  }
  return found;
}

function conforming(real, fake, label) {
  const found = methodMismatches(real, fake, label);
  if (found.length > 0) {
    throw new Error(`${label}: the fake has what the real one does not - ${found.join(', ')}`);
  }
  return fake;
}

// sbe_core access: the module's own exports (core/db/core-repo.js).
export function asCoreRepo(fake) {
  return conforming(coreRepo, fake, 'core-repo');
}

// A shop's repositories as createRepositories builds them. Building them
// opens nothing: every query is made when a method is called.
let tenantRepos = null;
export function asTenantRepo(fake) {
  tenantRepos ??= createRepositories(testConfig(), 'sbe_t_0');
  return conforming(tenantRepos, fake, 'ctx.repo');
}

// The auth object as createAuth builds it. Nothing it is given is touched
// while it is built.
let realAuth = null;
export function asAuth(fake) {
  realAuth ??= createAuth({
    config: testConfig(),
    log: silentLog(),
    shopify: {},
    redis: {},
    repo: {},
    tokenCrypto: createTokenCrypto(testConfig().encryptionKey),
  });
  return conforming(realAuth, fake, 'auth');
}

// ─── GraphQL nodes ────────────────────────────────────────────────────────────

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');

// The union of every live value's shape: an object's keys with their shapes,
// a list as {[LIST]: shape of its elements}, anything else as null.
const LIST = '[]';

function mergeShape(shape, value) {
  if (Array.isArray(value)) {
    const merged = shape !== null && typeof shape === 'object' && LIST in shape ? shape : {[LIST]: null};
    for (const element of value) merged[LIST] = mergeShape(merged[LIST], element);
    return merged;
  }
  if (value !== null && typeof value === 'object') {
    const merged = shape !== null && typeof shape === 'object' && !(LIST in shape) ? shape : {};
    for (const [key, inner] of Object.entries(value)) merged[key] = mergeShape(merged[key] ?? null, inner);
    return merged;
  }
  return shape ?? null;
}

// The live bulk export of the dev store (S-30): product lines and variant lines.
const LIVE_LINES = readFileSync(path.join(FIXTURES, 'products-bulk.jsonl'), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((line) => JSON.parse(line));

let liveProduct = null;
let liveVariant = null;
for (const line of LIVE_LINES) {
  if (line.__parentId) liveVariant = mergeShape(liveVariant, line);
  else liveProduct = mergeShape(liveProduct, line);
}

// Live single-product reads with what the export of 22.09 did not ask for yet:
// `description(truncateAt: 1)` (stage 8, step 3; S-92). Their products,
// without the variants connection, widen the product's shape.
const LIVE_READS = JSON.parse(readFileSync(path.join(FIXTURES, 'product-read-description.json'), 'utf8'));
for (const {product: {variants: _connection, ...product}} of LIVE_READS) liveProduct = mergeShape(liveProduct, product);

const {__parentId: _lineParent, ...variantInConnection} = liveVariant;

// The variants connection the page and single-product queries ask for
// (connectors/shopify/queries/products.js). No live page is on file, so the
// wrapper comes from the query text - tests/fakes.test.js holds the two
// together - and its nodes from the live variant lines.
const variantsConnection = {
  pageInfo: {hasNextPage: null, endCursor: null},
  edges: {[LIST]: {node: variantInConnection}},
};

export const LIVE_SHAPES = Object.freeze({
  // A line of a bulk export.
  product: liveProduct,
  variant: liveVariant,
  // A product as a page or single-product query returns it.
  pageProduct: {...liveProduct, variants: variantsConnection},
});

// Keys of `node` that the shape does not have, at any depth.
export function fieldMismatches(node, shape, where) {
  const found = [];
  for (const [key, value] of Object.entries(node)) {
    const at = `${where}.${key}`;
    if (shape === null || typeof shape !== 'object' || !(key in shape)) {
      found.push(at);
      continue;
    }
    const inner = shape[key];
    if (Array.isArray(value)) {
      if (inner === null || typeof inner !== 'object' || !(LIST in inner)) {
        found.push(`${at} (a list where the live answer has none)`);
        continue;
      }
      value.forEach((element, index) => {
        if (element !== null && typeof element === 'object') {
          found.push(...fieldMismatches(element, inner[LIST], `${at}[${index}]`));
        }
      });
    } else if (value !== null && typeof value === 'object') {
      if (inner === null || typeof inner !== 'object' || LIST in inner) {
        found.push(`${at} (an object where the live answer has none)`);
        continue;
      }
      found.push(...fieldMismatches(value, inner, at));
    }
  }
  return found;
}

// A hand-built node, held to the live sample. `kind` is a key of LIVE_SHAPES.
export function asLiveNode(node, kind) {
  const shape = LIVE_SHAPES[kind];
  if (!shape) throw new Error(`asLiveNode: no live shape called ${kind}`);
  const found = fieldMismatches(node, shape, kind);
  if (found.length > 0) {
    throw new Error(`hand-built ${kind} has what no live answer has - ${found.join(', ')}`);
  }
  return node;
}

export {LIVE_LINES, LIVE_READS};
