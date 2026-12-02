// Webhook verification and header parsing.
//
// Partly informed by sbe-reference/botoscope/exts/shopify_sync/app.php (REFERENCE) -
// only its HMAC check. Nothing else from that file is used: it talks to REST
// endpoints with client_credentials, and a public app needs GraphQL with token
// exchange (SOURCES, section 2.2).
//
// The rules, all from DECISIONS S-08:
//
// * HMAC-SHA256 of the RAW body, keyed with the app's client secret, compared
//   against X-Shopify-Hmac-Sha256 in constant time. Raw means raw: once
//   express.json() has parsed and re-serialised the body, byte-for-byte
//   equality is gone and the signature will not match. The route mounts
//   express.raw() for this reason.
//
// * X-Shopify-Webhook-Id is the deduplication key. It is unique per delivery
//   and identical across redeliveries of the same webhook.
//   X-Shopify-Event-Id is NOT a deduplication key: one merchant action
//   produces the same event id on several deliveries, so treating it as unique
//   would silently discard real events (D-032).
//
// * Shopify allows one second to connect and five seconds in total, and treats
//   anything outside 2xx - including 3xx - as a failure. So: verify, record,
//   enqueue, 200.

import {createHmac, timingSafeEqual} from 'node:crypto';

export const HEADER = {
  hmac: 'x-shopify-hmac-sha256',
  topic: 'x-shopify-topic',
  domain: 'x-shopify-shop-domain',
  webhookId: 'x-shopify-webhook-id',
  eventId: 'x-shopify-event-id',
  apiVersion: 'x-shopify-api-version',
  triggeredAt: 'x-shopify-triggered-at',
};

// Topics handled at stage 0. Product topics arrive at stage 1.
export const TOPIC = {
  APP_UNINSTALLED: 'app/uninstalled',
  SHOP_REDACT: 'shop/redact',
  CUSTOMERS_REDACT: 'customers/redact',
  CUSTOMERS_DATA_REQUEST: 'customers/data_request',
  BULK_OPERATIONS_FINISH: 'bulk_operations/finish',
  PRODUCTS_CREATE: 'products/create',
  PRODUCTS_UPDATE: 'products/update',
  PRODUCTS_DELETE: 'products/delete',
};

export const PRODUCT_TOPICS = Object.freeze([
  TOPIC.PRODUCTS_CREATE,
  TOPIC.PRODUCTS_UPDATE,
  TOPIC.PRODUCTS_DELETE,
]);

// The mandatory privacy webhooks. A failure here is a legal request not yet
// honoured - shop data not erased, a customer request not answered - so a
// failed job for one of these is never cleaned away with the rest (D-052).
export const COMPLIANCE_TOPICS = Object.freeze([
  TOPIC.SHOP_REDACT,
  TOPIC.CUSTOMERS_REDACT,
  TOPIC.CUSTOMERS_DATA_REQUEST,
]);

export function isComplianceTopic(topic) {
  return COMPLIANCE_TOPICS.includes(topic);
}

export function verifyHmac(rawBody, hmacHeader, apiSecret) {
  if (typeof hmacHeader !== 'string' || hmacHeader.length === 0) return false;
  if (!Buffer.isBuffer(rawBody)) return false;

  const expected = createHmac('sha256', apiSecret).update(rawBody).digest();

  let received;
  try {
    received = Buffer.from(hmacHeader, 'base64');
  } catch {
    return false;
  }

  // timingSafeEqual throws on a length mismatch, which would itself leak the
  // expected length through the error path.
  if (received.length !== expected.length) return false;

  return timingSafeEqual(received, expected);
}

export function readHeaders(headers) {
  return {
    hmac: headers[HEADER.hmac],
    topic: headers[HEADER.topic],
    shopDomain: headers[HEADER.domain],
    webhookId: headers[HEADER.webhookId],
    eventId: headers[HEADER.eventId] ?? null,
    apiVersion: headers[HEADER.apiVersion] ?? null,
    triggeredAt: headers[HEADER.triggeredAt] ?? null,
  };
}

// A delivery we cannot attribute or deduplicate is not worth processing, and
// the failure should be visible rather than turn into a confusing error later.
export function validateHeaders(parsed) {
  const missing = [];
  if (!parsed.topic) missing.push(HEADER.topic);
  if (!parsed.shopDomain) missing.push(HEADER.domain);
  if (!parsed.webhookId) missing.push(HEADER.webhookId);
  return missing;
}

const SHOP_DOMAIN_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

export function isValidShopDomain(domain) {
  return typeof domain === 'string' && SHOP_DOMAIN_RE.test(domain.toLowerCase());
}

// X-Shopify-Triggered-At -> 'YYYY-MM-DD HH:MM:SS.ffffff', the form a
// DATETIME(6) column stores and compares, or null if the header is absent or
// not in the shape Shopify sends.
//
// The header carries nanoseconds - 2026-09-22T20:06:00.877847750Z (S-32) - and
// a JavaScript Date keeps only milliseconds, so this is string work, not a Date
// round trip: two events 300 microseconds apart must stay two different
// moments. Truncated to microseconds, which is the column's precision.
//
// This is SHOPIFY's clock. It is compared only with another value of the same
// header, for the same product (D-050) - never with a time taken here.
const TRIGGERED_AT_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/;

export function eventTimeFromHeader(value) {
  if (typeof value !== 'string') return null;
  const match = TRIGGERED_AT_RE.exec(value.trim());
  if (!match) return null;
  const fraction = (match[3] ?? '').padEnd(6, '0').slice(0, 6);
  return `${match[1]} ${match[2]}.${fraction}`;
}
