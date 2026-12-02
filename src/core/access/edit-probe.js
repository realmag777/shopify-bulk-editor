// What Shopify lets a person change, asked with the person's own online token
// (D-121; the experiment S-88). Shopify's scope cannot tell a "View only" role
// from an editor (S-87); a request with the person's token is checked against
// the person's permissions and answers ACCESS_DENIED when one is missing.
//
// Right after each online exchange - once an hour, and always on confirming
// an operation (people.js) - each probe of the field registry
// (core/fields/registry.js, FIELD_PROBES) sends, on a product that does not
// exist, the very request a mass operation writes its fields with - built by
// the writer's own code (connectors/shopify/writer.js, lightRequest; D-122):
// - `products` - productUpdate with a title, and since stage 9 the status,
//   the vendor, the type and the tags;
// - `prices` - productVariantsBulkUpdate with a price and a compare-at price;
// - `inventory` (stage 9) - productVariantsBulkUpdate with a SKU and a barcode.
// A probe writes every field the registry gives it, and only those.
// Shopify checks the permission before the input (S-88), so the answer is
// "may" (the product does not exist) or "may not" (ACCESS_DENIED), and
// nothing is written. Each answer becomes a verdict:
// - 'yes' - the expected "does not exist";
// - 'no' - ACCESS_DENIED, or any answer not understood;
// - 'unavailable' - no answer, a timeout, 5xx, 429 or THROTTLED: the person's
//   last verdicts stay (D-117 item 1).
// The token is not kept and not logged: it lives in this call. Only the
// verdicts and the signs of the answers leave it.
//
// The order Shopify checks in is not documented (S-88): if Shopify ever
// checked the input first, every probe would say 'yes' and stop narrowing -
// and the owner's settings would still decide (ARCHITECTURE §4).

import {lightRequest} from '../../connectors/shopify/writer.js';

// Ids no shop has: Shopify's ids are large numbers.
const MISSING_ID = 1;
export const MISSING_PRODUCT = `gid://shopify/Product/${MISSING_ID}`;
export const MISSING_VARIANT = `gid://shopify/ProductVariant/${MISSING_ID}`;
const PROBE_TIMEOUT_MS = 4_000;
const MESSAGE_CHARS = 160;

// The probes, by the names the field registry gives fields (FIELD_PROBES):
// the fields each writes and a value Shopify takes for each, in the journal's
// form - a compare-at price above the price. Exactly the registry's fields of
// that probe (tests/edit-probe.test.js).
export const PROBES = Object.freeze({
  // Stage 9: the status, the vendor, the type and the tags too - written by
  // the same productUpdate, so the probe asks for all of them (D-122 item 2).
  products: Object.freeze({title: 'Mintwort probe', status: 'DRAFT', vendor: 'Mintwort probe', product_type: 'Mintwort probe', tags: 'Mintwort probe'}),
  prices: Object.freeze({price: '1.00', compare_at_price: '2.00'}),
  // Stage 9, step 2: the SKU (inventoryItem.sku) and the barcode.
  inventory: Object.freeze({sku: 'Mintwort probe', barcode: 'Mintwort probe'}),
});

// The request of a probe: what a mass operation sends for these edits
// (writer.js, lightRequest), on the product and the variant no shop has.
export function probeRequest(name) {
  const changes = Object.entries(PROBES[name]).map(([field, value]) => ({field, entity_id: MISSING_ID, product_id: MISSING_ID, new_value: value}));
  return lightRequest(changes);
}

// One of Shopify's answers as a sign: {outcome, code, field, message}.
// outcome - 'access_denied' | 'user_error' | 'error' | 'ok' | 'http_<status>'
// | 'no_answer'.
export function signOf(answer, mutation) {
  if (answer.status === null) return {outcome: 'no_answer', code: null, field: null, message: null};
  if (answer.status !== 200) return {outcome: `http_${answer.status}`, code: null, field: null, message: null};
  const errors = Array.isArray(answer.body?.errors) ? answer.body.errors : [];
  const short = (text) => (typeof text === 'string' ? text.slice(0, MESSAGE_CHARS) : null);
  const denied = errors.find((error) => error?.extensions?.code === 'ACCESS_DENIED');
  if (denied) return {outcome: 'access_denied', code: 'ACCESS_DENIED', field: null, message: short(denied.message)};
  if (errors.length > 0) return {outcome: 'error', code: errors[0]?.extensions?.code ?? null, field: null, message: short(errors[0]?.message)};
  const userErrors = answer.body?.data?.[mutation]?.userErrors ?? [];
  if (userErrors.length > 0) {
    const first = userErrors[0];
    return {outcome: 'user_error', code: first.code ?? null, field: Array.isArray(first.field) ? first.field.join('.') : null, message: short(first.message)};
  }
  return {outcome: 'ok', code: null, field: null, message: null};
}

// A sign as a verdict: 'yes', 'no' or 'unavailable'.
export function verdictOf(sign) {
  if (sign.outcome === 'no_answer' || sign.code === 'THROTTLED') return 'unavailable';
  const http = /^http_(\d{3})$/.exec(sign.outcome);
  if (http) return Number(http[1]) >= 500 || http[1] === '429' ? 'unavailable' : 'no';
  if (sign.outcome === 'access_denied') return 'no';
  // The product does not exist: Shopify let the person's token through to it.
  if (sign.outcome === 'user_error' && (sign.code === 'PRODUCT_DOES_NOT_EXIST' || /^Product does not exist/i.test(sign.message ?? ''))) return 'yes';
  return 'no';
}

// Every probe with the person's token, at once: {products, prices} - each
// {verdict, sign}.
export async function probeEditRights({shopDomain, accessToken, apiVersion, fetchImpl = globalThis.fetch, timeoutMs = PROBE_TIMEOUT_MS}) {
  const url = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
  async function ask(name) {
    const probe = probeRequest(name);
    let answer;
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {'Content-Type': 'application/json', 'X-Shopify-Access-Token': accessToken},
        body: JSON.stringify({query: probe.query, variables: probe.variables}),
        signal: AbortSignal.timeout(timeoutMs),
      });
      let body = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      answer = {status: response.status, body};
    } catch {
      answer = {status: null, body: null};
    }
    const sign = signOf(answer, probe.mutation);
    return {verdict: verdictOf(sign), sign};
  }
  const names = Object.keys(PROBES);
  const results = await Promise.all(names.map((name) => ask(name)));
  return Object.fromEntries(names.map((name, index) => [name, results[index]]));
}
