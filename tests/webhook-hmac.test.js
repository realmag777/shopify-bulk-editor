import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';

import {
  verifyHmac,
  readHeaders,
  validateHeaders,
  isValidShopDomain,
  eventTimeFromHeader,
  HEADER,
} from '../src/connectors/shopify/webhooks.js';
import {frameAncestorsFor, SHOPIFY_ONLY} from '../src/http/middleware/csp.js';

const SECRET = 'test-client-secret';
const BODY = Buffer.from(JSON.stringify({id: 123, title: 'A product'}), 'utf8');

function sign(body, secret = SECRET) {
  return createHmac('sha256', secret).update(body).digest('base64');
}

test('accepts a correctly signed body', () => {
  assert.equal(verifyHmac(BODY, sign(BODY), SECRET), true);
});

test('rejects a body signed with a different secret', () => {
  assert.equal(verifyHmac(BODY, sign(BODY, 'wrong-secret'), SECRET), false);
});

test('rejects a body modified after signing', () => {
  const hmac = sign(BODY);
  const tampered = Buffer.from(JSON.stringify({id: 123, title: 'Changed'}), 'utf8');

  assert.equal(verifyHmac(tampered, hmac, SECRET), false);
});

// The reason the route mounts express.raw: a parsed-then-reserialised body is
// not byte-identical, and the signature covers bytes.
test('re-serialised JSON no longer matches the signature', () => {
  const hmac = sign(BODY);
  const reserialised = Buffer.from(JSON.stringify(JSON.parse(BODY.toString())), 'utf8');
  reserialised.write(' ', 0);

  assert.equal(verifyHmac(reserialised, hmac, SECRET), false);
});

test('rejects a missing, empty or malformed signature', () => {
  assert.equal(verifyHmac(BODY, undefined, SECRET), false);
  assert.equal(verifyHmac(BODY, '', SECRET), false);
  assert.equal(verifyHmac(BODY, 'not-base64!!', SECRET), false);
});

// A length mismatch must not reach timingSafeEqual, which throws on it - and
// the throw would itself reveal the expected length.
test('a signature of the wrong length is rejected without throwing', () => {
  assert.equal(verifyHmac(BODY, Buffer.alloc(10).toString('base64'), SECRET), false);
});

test('rejects a non-buffer body', () => {
  assert.equal(verifyHmac(BODY.toString(), sign(BODY), SECRET), false);
});

test('accepts an empty body when it is signed', () => {
  const empty = Buffer.alloc(0);
  assert.equal(verifyHmac(empty, sign(empty), SECRET), true);
});

// The distinction that D-032 turns on: webhook id deduplicates, event id does
// not. Reading them from the right headers is where that starts.
test('reads the deduplication key from X-Shopify-Webhook-Id', () => {
  const parsed = readHeaders({
    [HEADER.hmac]: 'sig',
    [HEADER.topic]: 'app/uninstalled',
    [HEADER.domain]: 'example.myshopify.com',
    [HEADER.webhookId]: 'b54557e4-webhook',
    [HEADER.eventId]: 'aa11-event',
  });

  assert.equal(parsed.webhookId, 'b54557e4-webhook');
  assert.equal(parsed.eventId, 'aa11-event');
  assert.equal(parsed.topic, 'app/uninstalled');
  assert.equal(parsed.shopDomain, 'example.myshopify.com');
});

test('a missing event id is null, not an error', () => {
  const parsed = readHeaders({
    [HEADER.topic]: 't',
    [HEADER.domain]: 'd',
    [HEADER.webhookId]: 'w',
  });

  assert.equal(parsed.eventId, null);
  assert.deepEqual(validateHeaders(parsed), []);
});

test('reports which required headers are missing', () => {
  const missing = validateHeaders(readHeaders({}));

  assert.ok(missing.includes(HEADER.topic));
  assert.ok(missing.includes(HEADER.domain));
  assert.ok(missing.includes(HEADER.webhookId));
});

test('accepts real myshopify hosts and rejects lookalikes', () => {
  assert.equal(isValidShopDomain('bulk-editor-rwtej8o7.myshopify.com'), true);
  assert.equal(isValidShopDomain('EXAMPLE.myshopify.com'), true);

  for (const bad of [
    'example.myshopify.com.evil.test',
    'evil.test/example.myshopify.com',
    'example.myshopify.co',
    '.myshopify.com',
    '-bad.myshopify.com',
    'example.myshopify.com ',
    '',
    null,
  ]) {
    assert.equal(isValidShopDomain(bad), false, `accepted: ${bad}`);
  }
});

// The same validation guards the CSP header: an unchecked `shop` parameter
// would otherwise let a crafted URL name an attacker's origin as allowed to
// frame us.
//
// The fallback is Shopify-only rather than 'none'. 'none' does not protect any
// data - everything is behind an ID token check - it only makes the app
// impossible to load, which is exactly what happened.
test('frame-ancestors names the shop and the admin, and falls back to Shopify only', () => {
  assert.equal(
    frameAncestorsFor('example.myshopify.com'),
    'frame-ancestors https://example.myshopify.com https://admin.shopify.com;'
  );

  for (const bad of ['evil.test', undefined, 'example.myshopify.com evil.test']) {
    assert.equal(frameAncestorsFor(bad), SHOPIFY_ONLY);
  }

  // The fallback names the admin and nothing else: no myshopify wildcard, so a
  // stranger's store cannot frame the page either (Q-015).
  assert.equal(SHOPIFY_ONLY, 'frame-ancestors https://admin.shopify.com;');
  assert.ok(!SHOPIFY_ONLY.includes('*'));
  assert.ok(!SHOPIFY_ONLY.includes('evil.test'));
});

// ─── X-Shopify-Triggered-At (S-32, Q-021) ─────────────────────────────────────

test('the event time keeps microseconds, which a JavaScript Date would drop', () => {
  // The value of a real delivery (S-32).
  assert.equal(
    eventTimeFromHeader('2026-09-22T20:06:00.877847750Z'),
    '2026-09-22 20:06:00.877847'
  );

  // Two events 300 microseconds apart stay two different, correctly ordered
  // moments - a Date round trip would make them equal.
  const a = eventTimeFromHeader('2026-09-22T20:06:00.877100000Z');
  const b = eventTimeFromHeader('2026-09-22T20:06:00.877400000Z');
  assert.ok(a < b);
  assert.equal(new Date('2026-09-22T20:06:00.877100000Z').getTime(), new Date('2026-09-22T20:06:00.877400000Z').getTime());
});

test('a short or missing fraction is padded, anything else is refused', () => {
  assert.equal(eventTimeFromHeader('2026-09-22T20:06:00Z'), '2026-09-22 20:06:00.000000');
  assert.equal(eventTimeFromHeader('2026-09-22T20:06:00.5Z'), '2026-09-22 20:06:00.500000');

  // Not the shape Shopify sends: better no event time than a wrong one.
  assert.equal(eventTimeFromHeader('2026-09-22T16:06:00-04:00'), null);
  assert.equal(eventTimeFromHeader('yesterday'), null);
  assert.equal(eventTimeFromHeader(null), null);
});
