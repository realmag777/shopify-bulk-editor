// Writing edits to Shopify (stage 3; ARCHITECTURE, section 8, steps 7-9).
//
// Three calls, all for the write worker (workers/write.js):
// - readCurrent - what Shopify holds now in each field an edit touches: the
//   compare-and-set read, nodes(ids:) requests of up to NODES_PER_READ;
// - send - the mutations of an edit of a cell, grouped the way
//   fields.map.json says: productUpdate per product for its own fields,
//   productVariantsBulkUpdate per product for its variants' - and what came of
//   each edit. The answer is the full product, for the mirror (I-089);
// - sendPortion - the mutations of a portion of a mass operation (stage 5,
//   step 4): the same grouping, one mutation per product and no aliases (S-70),
//   the light answer (D-094 item2), several requests in flight under the floor
//   of the shop's bucket.
// And for the probe of a person's rights (D-122): lightRequest - the request
// a portion sends for edits of one product, built by the same code.
//
// Values cross here in the journal's form both ways (I-087): a title as its
// string, a price as the decimal string Shopify's Money is, never a float.
// fields.map.json names the converters: to_journal for what is read,
// to_remote for what is sent.
//
// A mutation is never repeated blindly (D-048). The client repeats what
// Shopify did not run - a throttled answer, a 401 before the token is renewed -
// and gives up at once on what it may have run (idempotent: false): the edit
// comes back `unknown`, stays `sending`, and the worker settles it by reading.

import {setTimeout as delay} from 'node:timers/promises';

import {gidFor, loadFieldMap, toJournal, toRemote, toCore, toDbDateTime, numericIdFromGid} from './mapper.js';
import {GraphqlError, OutcomeUnknownError, ThrottledError} from './graphql.js';
import {
  writeCheckQuery,
  productUpdateMutation,
  productVariantsBulkUpdateMutation,
  productUpdateLightMutation,
  productVariantsBulkUpdateLightMutation,
  nodeTypeOf,
  answerKeyOf,
} from './queries/writes.js';
import {MAX_CONNECTION_PAGE} from './queries/products.js';

export const SEND_OUTCOME = Object.freeze({APPLIED: 'applied', FAILED: 'failed', UNKNOWN: 'unknown'});

// Nodes one compare-and-set read asks for: up to 250 cost one point (S-70).
export const NODES_PER_READ = 250;

// Requests of a mass operation in flight at once: S-70 measured up to 16, and
// the pace grew with each.
export const MAX_IN_FLIGHT = 16;

// The share of the shop's bucket a mass operation leaves to everything else
// (plan of stage 5, item4; Q-041, D-094): its request goes only while the
// bucket after it stays at or above this. Edits of cells, the sync and
// re-fetches are not held by it and take from the protected half.
export const BUDGET_FLOOR_SHARE = 0.5;

// What a light mutation is taken to ask before its first answer says (S-70:
// 10 asked, 10 taken). Only the first request of a document goes on it, and
// that one goes alone.
export const LIGHT_COST_GUESS = 10;

// The longest single wait for the bucket; the floor is looked at again after.
const FLOOR_WAIT_MAX_MS = 5_000;

function gidOf(change, map) {
  return gidFor(nodeTypeOf(change.field, map), change.entity_id);
}

// Sets `value` at a dotted path of an input object - "inventoryItem.sku".
function setPath(target, path, value) {
  const parts = path.split('.');
  let node = target;
  for (const part of parts.slice(0, -1)) {
    node[part] ??= {};
    node = node[part];
  }
  node[parts.at(-1)] = value;
}

// Map: change id -> {exists, value, updatedAt}. `exists` false for a product
// or variant Shopify no longer has; `value` in the journal's form; `updatedAt`
// the node's own, as Shopify gave it - read only to stamp an edit this read
// settles as written by us (Q-045), never to compare. Up to NODES_PER_READ
// nodes a request, one request after another.
export async function readCurrent({api, shop, changes, map = loadFieldMap()}) {
  const current = new Map();
  if (changes.length === 0) return current;

  const ids = [...new Set(changes.map((change) => gidOf(change, map)))];
  const query = writeCheckQuery(changes.map((change) => change.field), {map});
  const byId = new Map();
  for (let at = 0; at < ids.length; at += NODES_PER_READ) {
    const part = ids.slice(at, at + NODES_PER_READ);
    const data = await api.request(shop, query, {variables: {ids: part}, label: 'writeCheck'});
    const nodes = data?.nodes;
    if (!Array.isArray(nodes) || nodes.length !== part.length) {
      throw new GraphqlError('The compare-and-set read did not answer for every node', {code: 'BAD_ANSWER'});
    }
    part.forEach((id, index) => byId.set(id, nodes[index]));
  }

  for (const change of changes) {
    const gid = gidOf(change, map);
    const node = byId.get(gid);
    if (!node) {
      current.set(change.id, {exists: false, value: null, updatedAt: null});
      continue;
    }
    if (node.id !== gid) {
      throw new GraphqlError(`The compare-and-set read answered for ${node.id} in place of ${gid}`, {code: 'BAD_ANSWER'});
    }
    current.set(change.id, {
      exists: true,
      value: toJournal(change.field, node[answerKeyOf(change.field, map)] ?? null, {map}),
      updatedAt: node.updatedAt ?? null,
    });
  }
  return current;
}

// One mutation per product and kind (ARCHITECTURE, section 8, step 8).
function groupsOf(changes, map) {
  const groups = new Map();
  for (const change of changes) {
    const write = map.fields[change.field]?.write;
    if (!write) throw new Error(`Field "${change.field}" has no write block in fields.map.json`);
    if (write.group_by !== 'product') throw new Error(`Field "${change.field}" is grouped by ${write.group_by}, which is not written yet`);
    const key = `${write.mutation}:${change.product_id}`;
    const group = groups.get(key) ?? {mutation: write.mutation, productId: change.product_id, changes: []};
    group.changes.push(change);
    groups.set(key, group);
  }
  return [...groups.values()];
}

// What came of each edit of a group, from the mutation's payload. A refusal
// refuses the whole mutation - productUpdate is one write, and the variants'
// update runs without partial updates - so every edit of the group fails; each
// carries Shopify's words about itself when there are any, all of them when
// not. `extra` goes with every applied one: the mirror's part of the answer.
function outcomesOf(group, payload, isAbout, extra = {}) {
  const errors = payload?.userErrors ?? [];
  if (errors.length === 0) {
    return group.changes.map((change) => ({change, outcome: SEND_OUTCOME.APPLIED, product: payload?.product ?? null, ...extra}));
  }
  const words = (list) => list.map((error) => error?.message).filter(Boolean).join('; ');
  const all = words(errors) || 'Shopify refused the change';
  return group.changes.map((change) => {
    const own = words(errors.filter((error) => isAbout(change, error)));
    return {
      change,
      outcome: SEND_OUTCOME.FAILED,
      error: own || all,
      codes: errors.map((error) => error?.code).filter(Boolean),
    };
  });
}

const errorPath = (error) => (Array.isArray(error?.field) ? error.field.map(String) : []);

// The input of productUpdate for a group, and which of Shopify's errors is
// about which edit: by the last part of the field's input key.
function productInput(group, map) {
  const product = {id: gidFor('Product', group.productId)};
  for (const change of group.changes) {
    setPath(product, map.fields[change.field].write.input_key, toRemote(change.field, change.new_value, {map}));
  }
  const lastKey = (change) => map.fields[change.field].write.input_key.split('.').at(-1);
  return {product, isAbout: (change, error) => errorPath(error).includes(lastKey(change))};
}

// The input of productVariantsBulkUpdate for a group. A variant's error names
// it by its place in the input: ["variants", "0", "price"].
function variantsInput(group, map) {
  const variants = [];
  const indexOf = new Map();
  for (const change of group.changes) {
    const gid = gidFor('ProductVariant', change.entity_id);
    if (!indexOf.has(gid)) {
      indexOf.set(gid, variants.length);
      variants.push({id: gid});
    }
    setPath(variants[indexOf.get(gid)], map.fields[change.field].write.input_key, toRemote(change.field, change.new_value, {map}));
  }
  const isAbout = (change, error) => {
    const [head, index] = errorPath(error);
    return head === 'variants' && Number(index) === indexOf.get(gidFor('ProductVariant', change.entity_id));
  };
  return {productId: gidFor('Product', group.productId), variants, isAbout};
}

async function sendProductUpdate({api, shop, group, map}) {
  const {product, isAbout} = productInput(group, map);
  const data = await api.request(shop, productUpdateMutation({map}), {
    variables: {product, variantsFirst: MAX_CONNECTION_PAGE},
    label: 'productUpdate',
    idempotent: false,
  });
  return outcomesOf(group, data?.productUpdate, isAbout);
}

async function sendVariantsUpdate({api, shop, group, map}) {
  const {productId, variants, isAbout} = variantsInput(group, map);
  const data = await api.request(shop, productVariantsBulkUpdateMutation({map}), {
    variables: {productId, variants, variantsFirst: MAX_CONNECTION_PAGE},
    label: 'productVariantsBulkUpdate',
    idempotent: false,
  });
  return outcomesOf(group, data?.productVariantsBulkUpdate, isAbout);
}

const SENDERS = Object.freeze({
  productUpdate: sendProductUpdate,
  productVariantsBulkUpdate: sendVariantsUpdate,
});

// What a request that threw comes to for its edits: no answer or a 5xx - it
// may have run, `unknown`; a fault in what was sent - access denied, a
// document Shopify does not take - would fail the same way again, `failed`.
// Anything else, a throttle that outlasted the client's patience included -
// that one did not run - goes up: the job's own retry takes it. Null then.
function outcomesOfError(group, error) {
  if (error instanceof OutcomeUnknownError) {
    return group.changes.map((change) => ({change, outcome: SEND_OUTCOME.UNKNOWN, error: error.message}));
  }
  if (error instanceof GraphqlError && !(error instanceof ThrottledError)) {
    return group.changes.map((change) => ({change, outcome: SEND_OUTCOME.FAILED, error: error.message}));
  }
  return null;
}

// [{change, outcome, error?, codes?, product?}] - `product` the node the
// mutation answered with, for the mirror.
export async function send({api, shop, changes, map = loadFieldMap()}) {
  const results = [];
  for (const group of groupsOf(changes, map)) {
    const sender = SENDERS[group.mutation];
    if (!sender) throw new Error(`Mutation ${group.mutation} is not written yet`);
    try {
      results.push(...(await sender({api, shop, group, map})));
    } catch (error) {
      const outcomes = outcomesOfError(group, error);
      if (!outcomes) throw error;
      results.push(...outcomes);
    }
  }
  return results;
}

// ─── A portion of a mass operation (stage 5, step 4) ─────────────────────────

// What the mirror takes from a light answer (mirror.writeFields): the product's
// updatedAt - the version the write is judged by - and the written fields in
// the core's form, under the mirror's column, which is the field's key. Null
// when the answer has no product to judge by.
function lightMirror(fieldKeys, payload, map) {
  const product = payload?.product;
  const updatedAt = toDbDateTime(product?.updatedAt);
  if (!product?.id || updatedAt === null) return null;
  const columnsOf = (node, type) => {
    const columns = {};
    for (const key of fieldKeys) {
      if (nodeTypeOf(key, map) !== type) continue;
      const answerKey = answerKeyOf(key, map);
      if (Object.hasOwn(node, answerKey)) columns[key] = toCore(key, node[answerKey], {map});
    }
    return columns;
  };
  return {
    productId: numericIdFromGid(product.id, 'Product'),
    updatedAt,
    product: columnsOf(product, 'Product'),
    variants: (payload?.productVariants ?? [])
      .filter((node) => node?.id)
      .map((node) => ({id: numericIdFromGid(node.id, 'ProductVariant'), columns: columnsOf(node, 'ProductVariant')})),
  };
}

// The request of a light mutation for a group: the document - its answer
// carries `fieldKeys` back - its variables, its label, and which of Shopify's
// errors is about which edit. One place builds it: a portion sends it, and
// the probe of a person's rights sends what lightRequest makes of it (D-122).
const LIGHT_REQUESTS = Object.freeze({
  productUpdate: (group, fieldKeys, map) => {
    const {product, isAbout} = productInput(group, map);
    return {query: productUpdateLightMutation(fieldKeys, {map}), variables: {product}, label: 'productUpdateLight', isAbout};
  },
  productVariantsBulkUpdate: (group, fieldKeys, map) => {
    const {productId, variants, isAbout} = variantsInput(group, map);
    return {query: productVariantsBulkUpdateLightMutation(fieldKeys, {map}), variables: {productId, variants}, label: 'productVariantsBulkUpdateLight', isAbout};
  },
});

async function sendLight({api, shop, group, fieldKeys, map, options}) {
  const {query, variables, label, isAbout} = LIGHT_REQUESTS[group.mutation](group, fieldKeys, map);
  const data = await api.request(shop, query, {...options, variables, label, idempotent: false});
  const payload = data?.[group.mutation];
  return outcomesOf(group, payload, isAbout, {mirror: lightMirror(fieldKeys, payload, map)});
}

// What a portion of a mass operation sends for `changes` - edits of one
// product, written by one mutation - as {mutation, query, variables}: the
// document and the input sendPortion builds for them, by the same code. The
// probe of a person's rights (core/access/edit-probe.js) is this request on a
// product that does not exist, so what it asks Shopify is what a mass
// operation writes (D-122). A change needs field, entity_id, product_id and
// new_value, in the journal's form.
export function lightRequest(changes, {map = loadFieldMap()} = {}) {
  const groups = groupsOf(changes, map);
  if (groups.length !== 1) throw new Error('A light request is for edits of one product written by one mutation');
  const [group] = groups;
  if (!LIGHT_REQUESTS[group.mutation]) throw new Error(`Mutation ${group.mutation} is not written yet`);
  const fieldKeys = [...new Set(changes.map((change) => change.field))];
  const {query, variables} = LIGHT_REQUESTS[group.mutation](group, fieldKeys, map);
  return {mutation: group.mutation, query, variables};
}

const median = (values) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
};

// The mutations of a portion: one per product and kind, with the light answer,
// up to `maxInFlight` at once. A request goes only while the bucket after it -
// less what the requests in flight asked - stays at or above `floorShare` of
// its maximum; the bucket is the client's picture of the shop's, from the last
// answer (graphql.js). Until an answer has told the price of a document, its
// first request goes alone. `costs` - document -> the most it was seen to ask -
// is the caller's to keep between portions.
//
// `onResult(results)` hears the outcomes of each mutation as its answer comes:
// one call at a time, in the order the answers came - the caller writes the
// journal and the mirror from them, one statement after another, on one
// connection (I-105). Results as `send` gives them, an applied one with
// `mirror` in place of the full product.
//
// A request that threw beyond what outcomesOfError settles stops the portion:
// nothing more goes out, the requests in flight are waited for and heard, and
// the error goes up. An onResult that threw stops the hearing too. Edits not
// heard stay `sending`, and the next attempt settles them by reading (D-048).
//
// Returns what the portion took: {requests, requested, actual, peakInFlight,
// waitedMs, roundTripMs} - points asked and taken, the most requests in flight
// at once, the time spent waiting for the bucket, the median round trip.
export async function sendPortion({
  api,
  shop,
  changes,
  onResult,
  map = loadFieldMap(),
  maxInFlight = MAX_IN_FLIGHT,
  floorShare = BUDGET_FLOOR_SHARE,
  costs = new Map(),
  now = () => Date.now(),
  sleep = (ms) => delay(ms),
}) {
  const fieldKeys = [...new Set(changes.map((change) => change.field))];
  const groups = groupsOf(changes, map);
  for (const group of groups) {
    if (!LIGHT_REQUESTS[group.mutation]) throw new Error(`Mutation ${group.mutation} is not written yet`);
  }
  const stats = {requests: 0, requested: 0, actual: 0, peakInFlight: 0, waitedMs: 0};
  const roundTrips = [];
  const inFlight = new Set();
  let reserved = 0;
  // `failure` stops the sending; `unwritten` - an onResult that threw - the
  // hearing as well.
  let failure = null;
  let unwritten = null;
  let written = Promise.resolve();

  const deliver = (results) => {
    written = written
      .then(() => (unwritten ? undefined : onResult(results)))
      .catch((error) => {
        unwritten ??= error;
        failure ??= error;
      });
  };

  // Called only while something is in flight: a race of none never settles.
  const oneLands = () => Promise.race(inFlight);

  async function roomFor(cost) {
    for (;;) {
      if (failure) return;
      const state = api.throttleStateFor?.(shop.id) ?? null;
      const available = state?.availableAt(now()) ?? null;
      // Not known yet - no answer of this shop in this process: the first
      // request goes, and its answer tells.
      if (available === null || !(state.maximumAvailable > 0) || !(state.restoreRate > 0)) return;
      // A request dearer than the room above the floor waits for a full bucket.
      const floor = Math.min(floorShare * state.maximumAvailable, state.maximumAvailable - cost);
      const short = floor + reserved + cost - available;
      if (short <= 0) return;
      if (inFlight.size > 0) {
        await oneLands();
        continue;
      }
      const waitMs = Math.min(Math.ceil((short / state.restoreRate) * 1000) + 50, FLOOR_WAIT_MAX_MS);
      stats.waitedMs += waitMs;
      await sleep(waitMs);
    }
  }

  for (const group of groups) {
    const document = `${group.mutation}:${fieldKeys.join(',')}`;
    while (!failure && (inFlight.size >= maxInFlight || (!costs.has(document) && inFlight.size > 0))) await oneLands();
    if (failure) break;
    const cost = costs.get(document) ?? LIGHT_COST_GUESS;
    await roomFor(cost);
    if (failure) break;

    const onCost = ({requested, actual, throttled}) => {
      if (requested > 0) costs.set(document, Math.max(costs.get(document) ?? 0, requested));
      if (throttled) return;
      stats.requested += requested;
      stats.actual += actual;
    };
    reserved += cost;
    const sentAt = now();
    const task = sendLight({api, shop, group, fieldKeys, map, options: {estimatedCost: cost, onCost}})
      .then(
        (results) => deliver(results),
        (error) => {
          const outcomes = outcomesOfError(group, error);
          if (outcomes) deliver(outcomes);
          else failure ??= error;
        }
      )
      .finally(() => {
        reserved -= cost;
        roundTrips.push(now() - sentAt);
        inFlight.delete(task);
      });
    inFlight.add(task);
    stats.requests += 1;
    stats.peakInFlight = Math.max(stats.peakInFlight, inFlight.size);
  }

  await Promise.all([...inFlight]);
  await written;
  if (unwritten ?? failure) throw unwritten ?? failure;
  return {...stats, roundTripMs: median(roundTrips)};
}
