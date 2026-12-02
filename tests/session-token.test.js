// Session token rejection: the reason word, the clock-skew measurement, and
// the guarantee that the token never reaches a log.
//
// Written after a real failure. Every /api/* request returned 401 and reloading
// the page never helped, because the host clock was 13 seconds behind Shopify's
// and @shopify/shopify-api allows exactly 10 (JWT_PERMITTED_CLOCK_TOLERANCE,
// hardcoded). From the outside that is indistinguishable from a wrong client
// secret or a mismatched client id, and all three have different fixes - hence
// the reason word.
//
// The tokens here are minted the way Shopify mints them, so the library does
// real verification rather than a stub.

import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';

import {createShopifyApi, resetShopifyApi} from '../src/connectors/shopify/api.js';
import {createAuth, SessionTokenError} from '../src/connectors/shopify/auth.js';
import {
  REASON,
  classifyTokenError,
  measureClockSkew,
  clockHint,
  CLOCK_REASONS,
} from '../src/connectors/shopify/session-token.js';
import {createLogger} from '../src/core/log.js';
import {testConfig, silentLog, fakeRepo, caughtAsync} from './helpers/env.js';

const SHOP = 'bulk-editor-rwtej8o7.myshopify.com';

// The same values the app is configured with, so aud and the signature line up.
const config = testConfig();
const API_KEY = config.shopify.apiKey;
const API_SECRET = config.shopify.apiSecret;

const shopify = createShopifyApi(config, silentLog());

test.after(() => resetShopifyApi());

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

// Mints a session token exactly as Shopify does.
function mint(claims = {}, secret = API_SECRET) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: `https://${SHOP}/admin`,
    dest: `https://${SHOP}`,
    aud: API_KEY,
    sub: '42',
    exp: now + 60,
    nbf: now,
    iat: now,
    jti: 'f8912129-1af6-4cad-9ca3-76b0f7621087',
    sid: 'aaea182f2732d44c23057c0fea584021a4485b2bd25d3eb7fd349313ad24c685',
    ...claims,
  };

  const head = b64({alg: 'HS256', typ: 'JWT'});
  const body = b64(payload);
  const signature = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');

  return `${head}.${body}.${signature}`;
}

function buildAuth(log = silentLog()) {
  return createAuth({
    config,
    log,
    shopify,
    // No Redis: nothing in these tests touches the token lifecycle.
    redis: {},
    repo: fakeRepo(),
  });
}

const seconds = () => Math.floor(Date.now() / 1000);

// ─── The happy path, so the rest means something ──────────────────────────────

test('a correctly minted token is accepted', async () => {
  const payload = await buildAuth().verifySessionToken(mint());

  assert.equal(payload.sub, '42');
  assert.equal(payload.dest, `https://${SHOP}`);
});

// ─── The failure that actually happened ───────────────────────────────────────

// Shopify stamps nbf with its own clock. A host running behind sees that as a
// token from the future.
test('a host clock 13s behind rejects every token as not_yet_valid', async () => {
  const future = seconds() + 13;
  const token = mint({nbf: future, iat: future, exp: future + 60});

  const error = await caughtAsync(() => buildAuth().verifySessionToken(token));

  assert.ok(error instanceof SessionTokenError);
  assert.equal(error.reason, REASON.NOT_YET_VALID);
});

// The exact boundary, so a future library bump that changes it is noticed here
// rather than in production.
test('the tolerated skew is 10 seconds, and 13 is already too much', async () => {
  const auth = buildAuth();

  for (const ahead of [0, 5, 10]) {
    const at = seconds() + ahead;
    await auth.verifySessionToken(mint({nbf: at, iat: at, exp: at + 60}));
  }

  for (const ahead of [13, 30]) {
    const at = seconds() + ahead;
    const error = await caughtAsync(
      () => auth.verifySessionToken(mint({nbf: at, iat: at, exp: at + 60}))
    );
    assert.equal(error?.reason, REASON.NOT_YET_VALID, `skew of ${ahead}s was accepted`);
  }
});

test('the rejection carries the measured skew, rounded to seconds', async () => {
  const ahead = 13;
  const at = seconds() + ahead;

  const error = await caughtAsync(
    () => buildAuth().verifySessionToken(mint({nbf: at, iat: at, exp: at + 60}))
  );

  assert.ok(Math.abs(error.skewSeconds - ahead) <= 1, `got ${error.skewSeconds}`);
});

// ─── The other failure modes, told apart ──────────────────────────────────────

test('each failure mode gets its own word', async () => {
  const auth = buildAuth();
  const now = seconds();

  const cases = [
    [REASON.EXPIRED, mint({exp: now - 30, nbf: now - 120, iat: now - 120})],
    [REASON.WRONG_API_KEY, mint({aud: 'a-different-client-id'})],
    [REASON.BAD_SIGNATURE, mint({}, 'a-different-client-secret')],
    [REASON.MALFORMED, 'not-a-jwt-at-all'],
  ];

  for (const [expected, token] of cases) {
    const error = await caughtAsync(() => auth.verifySessionToken(token));
    assert.equal(error?.reason, expected);
  }
});

test('a missing token is its own reason, not a malformed one', async () => {
  const auth = buildAuth();

  for (const empty of ['', null, undefined]) {
    const error = await caughtAsync(() => auth.verifySessionToken(empty));
    assert.equal(error?.reason, REASON.MISSING);
  }
});

// ─── The token must never reach a log or an error message ─────────────────────

// The library reports a rejection as
// `Failed to parse session token '<the whole token>': ...`, so anything that
// logs that message logs a live credential.
test('the rejection error does not contain the token', async () => {
  const token = mint({}, 'a-different-client-secret');

  const error = await caughtAsync(() => buildAuth().verifySessionToken(token));

  assert.ok(!error.message.includes(token));
  assert.ok(!error.message.includes(token.split('.')[1]));
  assert.equal(error.message, 'Session token rejected: bad_signature');
});

test('a logged library message has the token stripped out', () => {
  const token = mint();
  const lines = [];
  const log = createLogger({level: 'debug', pretty: false, write: (l) => lines.push(l)});

  // Exactly the shape the library produces.
  log.error(`Failed to parse session token '${token}': signature verification failed`, {
    raw: `Failed to parse session token '${token}'`,
  });

  const line = lines[0];
  assert.ok(!line.includes(token), 'the token survived into the log');
  assert.ok(!line.includes(token.split('.')[1]), 'the payload segment survived');
  assert.ok(line.includes('[jwt redacted]'));
  // The useful part is kept.
  assert.ok(line.includes('signature verification failed'));
});

// ─── The helpers on their own ─────────────────────────────────────────────────

test('classifyTokenError maps the library messages', () => {
  assert.equal(classifyTokenError('"exp" claim timestamp check failed'), REASON.EXPIRED);
  assert.equal(classifyTokenError('"nbf" claim timestamp check failed'), REASON.NOT_YET_VALID);
  assert.equal(classifyTokenError('Session token had invalid API key'), REASON.WRONG_API_KEY);
  assert.equal(classifyTokenError('signature verification failed'), REASON.BAD_SIGNATURE);
  assert.equal(classifyTokenError('Invalid Compact JWS'), REASON.MALFORMED);
  assert.equal(classifyTokenError('something nobody anticipated'), REASON.UNKNOWN);
});

test('only timestamp failures count as clock failures', () => {
  assert.ok(CLOCK_REASONS.has(REASON.EXPIRED));
  assert.ok(CLOCK_REASONS.has(REASON.NOT_YET_VALID));
  assert.ok(!CLOCK_REASONS.has(REASON.BAD_SIGNATURE));
  assert.ok(!CLOCK_REASONS.has(REASON.WRONG_API_KEY));
});

test('measureClockSkew reports how far behind this host is', () => {
  const now = Date.now();
  const at = Math.floor(now / 1000) + 13;

  assert.equal(measureClockSkew(mint({nbf: at, iat: at}), now), 13);
  // Negative when our clock runs ahead of the issuer.
  assert.equal(measureClockSkew(mint({nbf: Math.floor(now / 1000) - 7, iat: 0}), now), -7);
});

test('measureClockSkew gives up quietly on anything it cannot read', () => {
  assert.equal(measureClockSkew('not-a-jwt'), null);
  assert.equal(measureClockSkew('a.b.c'), null);
  assert.equal(measureClockSkew(null), null);
  assert.equal(measureClockSkew(undefined), null);
});

// The hint is what turns "401 forever" into a one-line diagnosis.
test('clockHint fires only for a real skew on a clock failure', () => {
  assert.ok(clockHint(REASON.NOT_YET_VALID, 13).includes('13s behind'));
  assert.ok(clockHint(REASON.EXPIRED, -40).includes('40s ahead of'));

  // Inside the tolerated window there is nothing to say.
  assert.equal(clockHint(REASON.NOT_YET_VALID, 3), null);
  // And a bad signature is not a clock problem, whatever the numbers say.
  assert.equal(clockHint(REASON.BAD_SIGNATURE, 300), null);
  assert.equal(clockHint(REASON.NOT_YET_VALID, null), null);
});
