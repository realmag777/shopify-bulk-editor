// Shopify <-> core model.
//
// Everything that knows how a Shopify node is shaped lives here. The mirror
// tables, the field registry and the rest of the core see plain rows with our
// own column names and our own types (ARCHITECTURE, section 1: the core does
// not know about Shopify).
//
// Two shapes arrive, and they are NOT the same shape:
//
//   1. GraphQL nodes, from the bulk export and from a single-product read.
//      Ids are GIDs, status is ACTIVE, tags are an array, money is a decimal
//      string, timestamps are ISO 8601 in UTC.
//   2. The REST-shaped body of a products/* webhook. Ids are numbers, status is
//      "active", tags are one comma-separated string, variant options arrive as
//      option1/option2/option3 against the product's own option names, and
//      timestamps carry the shop's UTC offset rather than Z.
//
// Both land in the same row, which is why the conversion lives in one file
// instead of being written twice, slightly differently.

import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const FIELD_MAP_FILE = path.join(HERE, 'fields.map.json');

let fieldMapCache = null;

export function loadFieldMap(file = FIELD_MAP_FILE) {
  if (file === FIELD_MAP_FILE && fieldMapCache) return fieldMapCache;
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  if (file === FIELD_MAP_FILE) fieldMapCache = parsed;
  return parsed;
}

// How many variants a products/* webhook body holds at most.
//
// OBSERVED, NOT DOCUMENTED. shopify.dev says nothing about a limit on the
// number of variants in a webhook payload (S-27). The figure first came from
// the community forum, which is not a source we build behaviour on (D-019);
// it was then confirmed by experiment on API version 2026-07 (S-34): a product
// with 150 variants arrived with exactly 100 of them in `variants`, in
// products/create and products/update alike. Shopify may change it without
// notice, and nothing in the documentation would tell us.
//
// It is only ever a REASON TO RE-FETCH, never a reason to delete: by D-043 a
// variant missing from a body is never deleted on that basis. So being wrong
// here costs one extra GraphQL query, not data.
export const SUSPICIOUS_VARIANT_COUNT = 100;

// ─── Identifiers ──────────────────────────────────────────────────────────────

// A GID may carry a query string (gid://shopify/Metafield/1?namespace=x), so
// the pattern stops at the id and ignores whatever follows.
const GID_PATTERN = /^gid:\/\/shopify\/([A-Za-z]+)\/(\d+)(?:\?.*)?$/;

export function parseGid(gid) {
  if (typeof gid !== 'string') return null;
  const match = GID_PATTERN.exec(gid);
  if (!match) return null;
  return {type: match[1], id: Number(match[2])};
}

// Throws rather than returning null: an unparseable id means we do not know
// which row we are about to write, and guessing is worse than failing the job.
export function numericIdFromGid(gid, expectedType = null) {
  const parsed = parseGid(gid);
  if (!parsed) throw new TypeError(`Not a Shopify GID: ${typeof gid === 'string' ? gid : typeof gid}`);
  if (expectedType && parsed.type !== expectedType) {
    throw new TypeError(`Expected a ${expectedType} GID, got ${parsed.type}`);
  }
  if (!Number.isSafeInteger(parsed.id)) {
    throw new TypeError(`Shopify id is out of safe integer range: ${parsed.id}`);
  }
  return parsed.id;
}

export function gidFor(type, id) {
  return `gid://shopify/${type}/${id}`;
}

// ─── Value converters ─────────────────────────────────────────────────────────
//
// Named in fields.map.json by string, implemented here. The indirection is what
// lets the map stay data: a new field is a JSON entry, not a code change.

// Money as Shopify writes it: a plain decimal, no exponent, no sign but minus.
const DECIMAL_TEXT = /^-?\d+(\.\d+)?$/;

export const CONVERTERS = Object.freeze({
  identity: (value) => value ?? null,

  upper: (value) => (typeof value === 'string' ? value.toUpperCase() : null),

  // A text Shopify empties with "" and leaves as it was on null - the
  // product's type (S-95): no value is sent as "".
  empty_for_null: (value) => value ?? '',

  // Shopify exchanges money as a decimal string. The mirror stores a number,
  // because a price is compared, ranged and arithmetically edited far more
  // often than it is printed (DATA_MODEL: DECIMAL(18,4)).
  money_to_number: (value) => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  },

  // What is sent as Money. A decimal string - the journal's form of a price
  // (I-087) - goes as it is: rounding it through a float and toFixed(2) would
  // send something other than what the staff member typed, and 99999999999999.99
  // is past what a float holds exactly (I-018, revised at stage 3, I-089). A
  // number is written without rounding.
  number_to_money: (value) => {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'string') {
      const text = value.trim();
      return DECIMAL_TEXT.test(text) ? text : null;
    }
    return Number.isFinite(value) ? String(value) : null;
  },

  // Money as the journal keeps it (I-087): the decimal string Shopify sends,
  // kept a string - what compare-and-set holds a price to, and what a conflict
  // shows the staff member. Never a float on the way.
  money_to_decimal: (value) => {
    if (value === null || value === undefined || value === '') return null;
    const text = typeof value === 'number' ? String(value) : String(value).trim();
    return DECIMAL_TEXT.test(text) ? text : null;
  },

  // GraphQL returns an array, the webhook body a comma-separated string, and
  // the mirror stores the string form Shopify itself uses.
  //
  // "No tags" is NULL from both directions. A live export returns `tags: []`
  // and a webhook body returns `tags: ""`, and letting those become an empty
  // string and a NULL in the same column would mean every future filter had to
  // test for both.
  tags_to_string: (value) => {
    if (Array.isArray(value)) return value.length > 0 ? value.join(', ') : null;
    if (typeof value === 'string') return value.trim() === '' ? null : value;
    return null;
  },

  string_to_tags: (value) => {
    if (Array.isArray(value)) return value;
    if (typeof value !== 'string' || value.trim() === '') return [];
    return value.split(',').map((tag) => tag.trim()).filter(Boolean);
  },
});

function convert(name, value) {
  const fn = CONVERTERS[name];
  if (!fn) throw new Error(`Unknown converter "${name}" in fields.map.json`);
  return fn(value);
}

// Converts one field value into its core form. `source` picks the converter,
// because the same field arrives differently shaped from the two sources.
export function toCore(fieldKey, value, {source = 'graphql', map = loadFieldMap()} = {}) {
  const entry = map.fields[fieldKey];
  if (!entry) throw new Error(`Field "${fieldKey}" is not in fields.map.json`);

  const converter = source === 'webhook'
    ? (entry.webhook?.to_core ?? entry.to_core)
    : entry.to_core;

  return convert(converter, value);
}

// Core value -> the shape a mutation input expects. Stage 3 uses it; it lives
// here so the pair stays visible side by side.
export function toRemote(fieldKey, value, {map = loadFieldMap()} = {}) {
  const entry = map.fields[fieldKey];
  if (!entry) throw new Error(`Field "${fieldKey}" is not in fields.map.json`);
  return convert(entry.to_remote, value);
}

// A value read from Shopify -> the form the change journal keeps (I-087),
// which is what compare-and-set compares and a conflict records. Where it
// differs from the mirror's - money, a decimal string there and a number in
// the mirror (I-018) - the map names it as to_journal; otherwise it is to_core.
export function toJournal(fieldKey, value, {map = loadFieldMap()} = {}) {
  const entry = map.fields[fieldKey];
  if (!entry) throw new Error(`Field "${fieldKey}" is not in fields.map.json`);
  return convert(entry.to_journal ?? entry.to_core, value);
}

// ─── Time ─────────────────────────────────────────────────────────────────────

// MariaDB DATETIME(3), UTC, as a string. A Date object would work too, but the
// driver would then convert it using the process timezone, which is one more
// thing to be wrong on a developer's laptop.
//
// Webhook bodies carry a shop-local offset ("2026-09-22T14:30:00-05:00"), so
// the conversion to UTC is not optional.
export function toDbDateTime(value) {
  if (value === null || value === undefined || value === '') return null;

  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;

  return date.toISOString().replace('T', ' ').replace('Z', '');
}

function requireDateTime(value, what) {
  const formatted = toDbDateTime(value);
  if (formatted === null) {
    throw new TypeError(`${what} is missing or not a timestamp`);
  }
  return formatted;
}

// ─── Whether a description says anything ──────────────────────────────────────

// For the check of empty descriptions (stage 8, step 3; S-91, S-92): 1, 0, or
// null - the source did not say. A read asks for description(truncateAt: 1),
// Shopify's text with the markup gone: "" for an empty one, "..." for one
// with words (live, 17.10). A webhook brings body_html: tags and comments
// go, entities are decoded - &nbsp; is a space - and then the trim (R-154).
// Zero-width characters say nothing either.
const ZERO_WIDTH = /[​-‍⁠﻿]/g;
const BLANK_ENTITIES = new Map([['nbsp', ' '], ['ensp', ' '], ['emsp', ' '], ['thinsp', ' '], ['zwsp', ''], ['zwj', ''], ['zwnj', '']]);

const saysSomething = (text) => text.replace(ZERO_WIDTH, '').trim() !== '';

// An entity as the character it stands for; a named one that is not blank is
// some visible character - which one does not matter here.
function entityText(name) {
  const code = /^#x([0-9a-f]+)$/i.exec(name)?.[1];
  const number = code !== undefined ? parseInt(code, 16) : (/^#(\d+)$/.exec(name) ? Number(name.slice(1)) : null);
  if (number !== null) return number <= 0x10FFFF ? String.fromCodePoint(number) : 'x';
  return BLANK_ENTITIES.get(name.toLowerCase()) ?? 'x';
}

export function descriptionTextHasWords(text) {
  if (text === undefined) return null;
  return saysSomething(String(text ?? '')) ? 1 : 0;
}

export function descriptionHtmlHasWords(html) {
  if (html === undefined) return null;
  const text = String(html ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (_, name) => entityText(name));
  return saysSomething(text) ? 1 : 0;
}

// ─── GraphQL nodes -> mirror rows ─────────────────────────────────────────────

// The product node, minus its variants: those become their own rows, and
// keeping them here too would double the size of every `raw` column.
function rawWithoutVariants(node) {
  const {variants, ...rest} = node;
  return JSON.stringify(rest);
}

export function productRowFromNode(node, {map = loadFieldMap()} = {}) {
  const id = numericIdFromGid(node.id, 'Product');

  return {
    id,
    gid: node.id,
    title: toCore('title', node.title, {map}) ?? '',
    handle: node.handle ?? '',
    status: toCore('status', node.status, {map}) ?? '',
    vendor: toCore('vendor', node.vendor, {map}),
    product_type: toCore('product_type', node.productType, {map}),
    tags: toCore('tags', node.tags, {map}),
    // From the node when it asked for it; otherwise filled in from the variant
    // rows by applyVariantAggregates.
    variants_count: Number(node.variantsCount?.count ?? 0),
    price_min: null,
    price_max: null,
    image_url: node.featuredMedia?.preview?.image?.url ?? null,
    has_description: descriptionTextHasWords(node.description),
    raw: rawWithoutVariants(node),
    updated_at_remote: requireDateTime(node.updatedAt, `Product ${id} updatedAt`),
  };
}

export function variantRowFromNode(node, productId = null, {map = loadFieldMap()} = {}) {
  const id = numericIdFromGid(node.id, 'ProductVariant');

  // In a bulk export the parent is __parentId; in a single-product read the
  // variant sits under the product and the caller passes the id in.
  const parent = productId
    ?? (node.__parentId ? numericIdFromGid(node.__parentId, 'Product') : null)
    ?? (node.product?.id ? numericIdFromGid(node.product.id, 'Product') : null);

  if (parent === null) {
    throw new TypeError(`Variant ${id} has no parent product`);
  }

  const inventoryItemGid = node.inventoryItem?.id ?? null;

  return {
    id,
    gid: node.id,
    product_id: parent,
    title: node.title ?? '',
    sku: toCore('sku', node.sku, {map}),
    barcode: node.barcode ?? null,
    price: toCore('price', node.price, {map}) ?? 0,
    compare_at_price: toCore('compare_at_price', node.compareAtPrice, {map}),
    position: Number(node.position ?? 1),
    selected_options: node.selectedOptions ? JSON.stringify(node.selectedOptions) : null,
    inventory_item_id: inventoryItemGid
      ? numericIdFromGid(inventoryItemGid, 'InventoryItem')
      : null,
    raw: JSON.stringify(node),
    updated_at_remote: requireDateTime(node.updatedAt, `ProductVariant ${id} updatedAt`),
  };
}

// The price range and the variant count a multi-variant product shows in the
// table without joining variants on every list request (DATA_MODEL).
//
// Returns the product row, mutated in place and also returned, because every
// caller is building a row it owns.
export function applyVariantAggregates(productRow, variantRows, {trustNodeCount = true} = {}) {
  const prices = variantRows
    .map((v) => v.price)
    .filter((p) => typeof p === 'number' && Number.isFinite(p));

  productRow.price_min = prices.length > 0 ? Math.min(...prices) : null;
  productRow.price_max = prices.length > 0 ? Math.max(...prices) : null;

  // The node's own variantsCount is the truth about how many variants exist in
  // Shopify; the rows in hand may be fewer if a body was cut short. Only fall
  // back to counting when the node did not say.
  if (!trustNodeCount || !productRow.variants_count) {
    productRow.variants_count = variantRows.length;
  }

  return productRow;
}

// ─── Webhook bodies -> mirror rows ────────────────────────────────────────────

// REST-shaped variants carry option VALUES as option1/option2/option3, while
// the names live on the product. Rebuilt here into the same [{name, value}]
// shape the GraphQL side produces, so the mirror column holds one format.
function selectedOptionsFromWebhook(productBody, variantBody) {
  const names = Array.isArray(productBody.options)
    ? productBody.options.map((option) => option?.name).filter(Boolean)
    : [];

  const values = [variantBody.option1, variantBody.option2, variantBody.option3];

  const pairs = values
    .map((value, index) => ({name: names[index] ?? `Option ${index + 1}`, value}))
    .filter((pair) => pair.value !== null && pair.value !== undefined);

  return pairs.length > 0 ? pairs : null;
}

function imageUrlFromWebhook(body) {
  return body.image?.src
    ?? (Array.isArray(body.images) && body.images.length > 0 ? body.images[0]?.src : null)
    ?? null;
}

// Returns the product row, its variant rows, and how many variants the body
// actually carried - the last of which is what truncation detection needs
// (D-043).
export function rowsFromWebhookBody(body, {map = loadFieldMap()} = {}) {
  if (!body || (body.id === undefined || body.id === null)) {
    throw new TypeError('Webhook body has no product id');
  }

  const id = Number(body.id);
  if (!Number.isSafeInteger(id)) {
    throw new TypeError(`Webhook product id is not a usable integer: ${body.id}`);
  }

  const variantBodies = Array.isArray(body.variants) ? body.variants : [];

  const {variants: _variants, ...rawRest} = body;

  const product = {
    id,
    gid: body.admin_graphql_api_id ?? gidFor('Product', id),
    title: toCore('title', body.title, {source: 'webhook', map}) ?? '',
    handle: body.handle ?? '',
    status: toCore('status', body.status, {source: 'webhook', map}) ?? '',
    vendor: toCore('vendor', body.vendor, {source: 'webhook', map}),
    product_type: toCore('product_type', body.product_type, {source: 'webhook', map}),
    tags: toCore('tags', body.tags, {source: 'webhook', map}),
    // The body does not say how many variants the product has in total, only
    // how many it brought. Filled from the rows below, and corrected by a
    // re-fetch when the body looks cut short.
    variants_count: variantBodies.length,
    price_min: null,
    price_max: null,
    image_url: imageUrlFromWebhook(body),
    has_description: descriptionHtmlHasWords(body.body_html),
    raw: JSON.stringify(rawRest),
    updated_at_remote: requireDateTime(body.updated_at, `Product ${id} updated_at`),
  };

  const variants = variantBodies.map((variantBody) => {
    const variantId = Number(variantBody.id);
    if (!Number.isSafeInteger(variantId)) {
      throw new TypeError(`Webhook variant id is not a usable integer: ${variantBody.id}`);
    }

    const options = selectedOptionsFromWebhook(body, variantBody);

    return {
      id: variantId,
      gid: variantBody.admin_graphql_api_id ?? gidFor('ProductVariant', variantId),
      product_id: id,
      title: variantBody.title ?? '',
      sku: toCore('sku', variantBody.sku, {source: 'webhook', map}),
      barcode: variantBody.barcode ?? null,
      price: toCore('price', variantBody.price, {source: 'webhook', map}) ?? 0,
      compare_at_price: toCore('compare_at_price', variantBody.compare_at_price, {
        source: 'webhook',
        map,
      }),
      position: Number(variantBody.position ?? 1),
      selected_options: options ? JSON.stringify(options) : null,
      inventory_item_id: variantBody.inventory_item_id
        ? Number(variantBody.inventory_item_id)
        : null,
      raw: JSON.stringify(variantBody),
      updated_at_remote:
        toDbDateTime(variantBody.updated_at) ?? product.updated_at_remote,
    };
  });

  applyVariantAggregates(product, variants, {trustNodeCount: false});

  // `variant_gids` lists every variant of the product, not just the ones the
  // body carries: 150 of 150 where `variants` stopped at 100 (S-34). It is not
  // documented either, so it is one signal among three rather than the rule.
  const variantGidsInBody = Array.isArray(body.variant_gids) ? body.variant_gids.length : null;

  return {product, variants, variantsInBody: variantBodies.length, variantGidsInBody};
}

// Does this body look like it was cut short?
//
// Three independent signals, and any one of them buys a re-fetch - which is
// the only consequence (D-043):
//
//   - the body's own `variant_gids` lists more variants than `variants`
//     carries. The most direct of the three, and the one that caught every
//     truncated body in the experiment (S-34);
//   - the mirror already holds more variants for this product than the body
//     brought;
//   - the body brought the observed cap, SUSPICIOUS_VARIANT_COUNT.
//
// None of the three is documented behaviour, which is why there are three.
export function looksTruncated({variantsInBody, mirrorVariantCount = null, variantGidsInBody = null}) {
  if (typeof variantGidsInBody === 'number' && variantGidsInBody > variantsInBody) {
    return true;
  }
  if (typeof mirrorVariantCount === 'number' && mirrorVariantCount > variantsInBody) {
    return true;
  }
  return variantsInBody >= SUSPICIOUS_VARIANT_COUNT;
}

// Tests only.
export function resetFieldMapCache() {
  fieldMapCache = null;
}
