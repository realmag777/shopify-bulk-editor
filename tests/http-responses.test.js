// What the app is allowed to say back.
//
// The rule these tests enforce: no response ever reflects the request. Not the
// path, not the query string, not a header, not a body. An embedded app is
// opened with a live ID token in its URL, so an error page that echoed the URL
// would print a credential on screen and into whatever captures that page -
// a screenshot, a support ticket, a browser history entry.
//
// The app is started on an ephemeral port and driven over real HTTP, because
// the thing under test is the response as the browser receives it, including
// the bodies Express writes on its own.

import test from 'node:test';
import assert from 'node:assert/strict';

import {createApp} from '../src/server.js';
import {Hooks} from '../src/core/hooks.js';
import {looksLikeEmbeddedLoad, forwardedQuery} from '../src/http/routes/root.js';
import {SHOPIFY_ONLY, shopFromHostParam} from '../src/http/middleware/csp.js';
import {testConfig, silentLog} from './helpers/env.js';

const config = testConfig();

// A token-shaped string that is easy to search for in a response.
const FAKE_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.SECRETTOKENVALUE.sigsigsig';
const SHOP = 'bulk-editor-rwtej8o7.myshopify.com';

// The session middleware only needs these two from auth.
const fakeAuth = {
  async verifySessionToken() { throw new Error('rejected'); },
  shopDomainFromPayload() { return SHOP; },
};

let server;
let base;

test.before(async () => {
  const app = createApp({
    config,
    log: silentLog(),
    hooks: new Hooks({log: silentLog()}),
    auth: fakeAuth,
  });

  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

// Asserts the response body gives nothing about the request away.
async function assertNoEcho(response, {path, token = FAKE_TOKEN}) {
  const body = await response.text();

  assert.ok(!body.includes(token), `response leaked the token: ${body.slice(0, 200)}`);
  assert.ok(!body.includes('id_token'), `response mentioned id_token: ${body.slice(0, 200)}`);
  if (path) {
    assert.ok(!body.includes(path), `response echoed the path: ${body.slice(0, 200)}`);
  }
  return body;
}

// The case that started this: an unknown path, opened with an ID token in the
// query, must not print either back.
test('404 on an unknown path shows neither the path nor the token', async () => {
  const path = '/definitely-not-a-route';
  const response = await fetch(`${base}${path}?id_token=${FAKE_TOKEN}&shop=${SHOP}&embedded=1`);

  assert.equal(response.status, 404);
  const body = await assertNoEcho(response, {path});
  assert.equal(body, 'Page not found');
});

test('404 under /api is a bare code with no request detail', async () => {
  const response = await fetch(
    `${base}/api/nope?id_token=${FAKE_TOKEN}`,
    {headers: {Authorization: `Bearer ${FAKE_TOKEN}`}}
  );

  // The session check runs first, so an unauthenticated probe cannot even map
  // which routes exist.
  assert.equal(response.status, 401);
  const body = await assertNoEcho(response, {path: 'nope'});
  assert.deepEqual(JSON.parse(body), {error: 'invalid_session_token'});
});

test('a rejected bearer token is not quoted back', async () => {
  const response = await fetch(`${base}/api/system/status`, {
    headers: {Authorization: `Bearer ${FAKE_TOKEN}`},
  });

  assert.equal(response.status, 401);
  await assertNoEcho(response, {});
});

// express.json attaches the offending body to the error it throws. The handler
// must answer without it.
test('a malformed JSON body is answered without quoting the body', async () => {
  const response = await fetch(`${base}/api/system/status`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: `{"broken": "${FAKE_TOKEN}"`,
  });

  const body = await assertNoEcho(response, {});
  const parsed = JSON.parse(body);
  assert.ok(parsed.error === 'invalid_json' || parsed.error === 'invalid_session_token');
  assert.ok(!('body' in parsed));
});

// ─── Root ─────────────────────────────────────────────────────────────────────

test('an embedded load at / redirects to /app', async () => {
  const response = await fetch(
    `${base}/?shop=${SHOP}&host=aG9zdA&embedded=1&id_token=${FAKE_TOKEN}&hmac=abc123`,
    {redirect: 'manual'}
  );

  assert.equal(response.status, 302);

  const location = response.headers.get('location');
  assert.ok(location.startsWith('/app?'), location);
  assert.ok(location.includes(`shop=${encodeURIComponent(SHOP)}`), location);
  assert.ok(location.includes('host=aG9zdA'), location);
  assert.ok(location.includes('embedded=1'), location);
});

// The credential is dropped rather than carried along: nothing reads it from
// the URL, and forwarding it would put it in the history and in every log on
// the way.
test('the redirect carries no id_token, hmac or signature', async () => {
  const response = await fetch(
    `${base}/?shop=${SHOP}&host=aG9zdA&embedded=1&id_token=${FAKE_TOKEN}&hmac=abc123&signature=xyz`,
    {redirect: 'manual'}
  );

  const location = response.headers.get('location');
  assert.ok(!location.includes('id_token'), location);
  assert.ok(!location.includes(FAKE_TOKEN), location);
  assert.ok(!location.includes('hmac'), location);
  assert.ok(!location.includes('signature'), location);
});

// res.redirect() would write "Found. Redirecting to <url>", printing the
// forwarded query into the body.
test('the redirect has an empty body', async () => {
  const response = await fetch(
    `${base}/?shop=${SHOP}&host=aG9zdA&embedded=1&id_token=${FAKE_TOKEN}`,
    {redirect: 'manual'}
  );

  const body = await response.text();
  assert.equal(body, '');
});

test('unknown query parameters are forwarded, so a new Shopify one keeps working', async () => {
  const response = await fetch(
    `${base}/?shop=${SHOP}&host=aG9zdA&embedded=1&admin_theme=admin&locale=en`,
    {redirect: 'manual'}
  );

  const location = response.headers.get('location');
  assert.ok(location.includes('admin_theme=admin'), location);
  assert.ok(location.includes('locale=en'), location);
});

test('a bare root request gets a short fixed response', async () => {
  const response = await fetch(`${base}/`, {redirect: 'manual'});

  assert.equal(response.status, 404);
  assert.equal(await response.text(), 'Not found');
});

// A crafted shop parameter must not turn the root into an open redirect or a
// way to probe the app.
test('a root request with a bogus shop is not redirected', async () => {
  for (const shop of ['evil.test', 'x.myshopify.com.evil.test', '']) {
    const response = await fetch(
      `${base}/?shop=${encodeURIComponent(shop)}&host=aG9zdA&embedded=1`,
      {redirect: 'manual'}
    );

    assert.equal(response.status, 404, `redirected for shop=${shop}`);
  }
});

// public/ contains an `app` directory and the page router is mounted at /app.
// With serve-static's directory redirect left on, every app load cost a 301
// answered outside the CSP middleware, and an index.html dropped into
// public/app/ would have shadowed the real page.
test('/app is rendered by the page router, not redirected by serve-static', async () => {
  const response = await fetch(
    `${base}/app?shop=${SHOP}&host=aG9zdA&embedded=1`,
    {redirect: 'manual'}
  );

  assert.equal(response.status, 200, 'a 301 here means serve-static took the request');

  const csp = response.headers.get('content-security-policy');
  assert.ok(csp.includes(`frame-ancestors https://${SHOP}`), csp);
  assert.ok(!csp.includes("default-src 'none'"), csp);

  const body = await response.text();
  assert.ok(body.includes('shopify-api-key'));
});

// Stage 9, step 6 (R-211): the app as it is put together - every /api answer,
// a refusal too, carries the client's version, and the page's window.SBE has
// the same one.
test('the client\'s version: in an /api answer, a 401 too, and the same in the page', async () => {
  const api = await fetch(`${base}/api/products`);
  assert.equal(api.status, 401);
  const served = api.headers.get('x-sbe-client-version');
  assert.match(served ?? '', /^[0-9a-f]{16}$/);
  const page = await (await fetch(`${base}/app?shop=${SHOP}&host=aG9zdA&embedded=1`, {redirect: 'manual'})).text();
  const state = JSON.parse(/window\.SBE = (\{.*?\});\s*<\/script>/s.exec(page)?.[1] ?? 'null');
  assert.equal(state?.clientVersion, served);
});

// Stage 9, step 5: the first acquaintance on Home - what Mintwort does, three
// first steps with the way to Products and Operations, the note on points -
// above the installation's facts.
test('Home: what Mintwort does and the first three steps, before the installation\'s facts', async () => {
  const page = await (await fetch(`${base}/app?shop=${SHOP}&host=aG9zdA&embedded=1`, {redirect: 'manual'})).text();
  assert.match(page, /<h1 class="sbe-title">Welcome to Mintwort<\/h1>/);
  // The tab says the menu's word, not "Installation status" (R-235 d).
  assert.match(page, /<title>Home — Mintwort<\/title>/);
  assert.ok(page.includes('Mintwort edits your Shopify catalogue in bulk:'));
  const steps = /<ol class="sbe-first-steps">([\s\S]*?)<\/ol>/.exec(page)?.[1] ?? '';
  assert.equal((steps.match(/<li>/g) ?? []).length, 3);
  assert.deepEqual([...steps.matchAll(/<strong>(.*?)<\/strong>/g)].map((match) => match[1]), ['Find the products', 'Change them', 'Follow and undo']);
  assert.deepEqual([...steps.matchAll(/<a href="([^"]+)">(.*?)<\/a>/g)].map((match) => [match[1], match[2]]), [['/app/products', 'Open Products'], ['/app/operations', 'Open Operations']]);
  // Quotes in the words are the words' own, not markup.
  assert.ok(steps.includes('“Bulk edit all found”'));
  assert.ok(page.indexOf('sbe-first-steps') < page.indexOf('id="sbe-status"'), 'the steps first, the facts after');
  assert.ok(page.includes('<h2 class="sbe-intro-title">Installation status</h2>'));
});

test('/app/ with a trailing slash renders the same page', async () => {
  const response = await fetch(`${base}/app/?shop=${SHOP}&embedded=1`, {redirect: 'manual'});

  assert.equal(response.status, 200);
  assert.ok((await response.text()).includes('shopify-api-key'));
});

// The modules under public/app/ must still be served; the fix must not have
// taken the static files with it.
test('browser modules under /app/ are still served as files', async () => {
  const response = await fetch(`${base}/app/api.js`);

  assert.equal(response.status, 200);
  assert.ok((await response.text()).includes('export'));
});

// ─── Framing ──────────────────────────────────────────────────────────────────

// The regression this exists for: /app without a ?shop parameter answered with
// frame-ancestors 'none', so the Shopify admin refused to frame the app's own
// page and the merchant saw an empty iframe. The parameter is present on the
// load Shopify initiates and absent on plenty of navigations inside the frame,
// so nothing on these paths may ever answer 'none'.
test("no response on / or /app* carries frame-ancestors 'none'", async () => {
  const paths = [
    '/',
    `/?shop=${SHOP}&host=aG9zdA&embedded=1`,
    '/?shop=evil.test',
    '/app',
    '/app/',
    `/app?shop=${SHOP}`,
    '/app?host=YWRtaW4uc2hvcGlmeS5jb20vc3RvcmUvYnVsay1lZGl0b3Itcnd0ZWo4bzc',
    '/app?shop=evil.test',
    '/app/nothing-here',
    '/app/ext/nothing',
  ];

  for (const path of paths) {
    const response = await fetch(`${base}${path}`, {redirect: 'manual'});
    const csp = response.headers.get('content-security-policy');

    assert.ok(csp, `no CSP header at all on ${path}`);
    assert.ok(!csp.includes("'none'"), `${path} answered with ${csp}`);
    assert.ok(csp.includes('https://admin.shopify.com'), `${path} answered with ${csp}`);
    // No wildcard anywhere: the fallback names the admin only (Q-015).
    assert.ok(!csp.includes('*'), `${path} answered with a wildcard: ${csp}`);
  }
});

// Including the redirect itself, which used to carry no policy at all.
test('the root redirect carries a framing policy', async () => {
  const response = await fetch(
    `${base}/?shop=${SHOP}&host=aG9zdA&embedded=1`,
    {redirect: 'manual'}
  );

  assert.equal(response.status, 302);
  assert.equal(
    response.headers.get('content-security-policy'),
    `frame-ancestors https://${SHOP} https://admin.shopify.com;`
  );
});

test('the shop is recovered from host when shop is absent', async () => {
  // base64 of admin.shopify.com/store/bulk-editor-rwtej8o7
  const host = 'YWRtaW4uc2hvcGlmeS5jb20vc3RvcmUvYnVsay1lZGl0b3Itcnd0ZWo4bzc';
  const response = await fetch(`${base}/app?host=${host}`, {redirect: 'manual'});

  assert.equal(
    response.headers.get('content-security-policy'),
    `frame-ancestors https://${SHOP} https://admin.shopify.com;`
  );
});

test('a crafted shop never reaches the header', async () => {
  for (const shop of ['evil.test', `${SHOP}%20evil.test`, 'x.myshopify.com.evil.test']) {
    const response = await fetch(`${base}/app?shop=${shop}`, {redirect: 'manual'});
    const csp = response.headers.get('content-security-policy');

    assert.ok(!csp.includes('evil.test'), csp);
    assert.equal(csp, SHOPIFY_ONLY);
  }
});

test('shopFromHostParam understands both admin URL shapes', () => {
  const adminShape = Buffer.from(`admin.shopify.com/store/bulk-editor-rwtej8o7`).toString('base64');
  const shopShape = Buffer.from(`${SHOP}/admin`).toString('base64');

  assert.equal(shopFromHostParam(adminShape), SHOP);
  assert.equal(shopFromHostParam(shopShape), SHOP);

  for (const bad of ['', null, undefined, Buffer.from('evil.test/admin').toString('base64')]) {
    assert.equal(shopFromHostParam(bad), null);
  }
});

test('static files are served with a framing policy too', async () => {
  const response = await fetch(`${base}/app/api.js`);

  assert.equal(response.status, 200);
  assert.ok(response.headers.get('content-security-policy'));
  assert.ok(!response.headers.get('content-security-policy').includes("'none'"));
});

test('/health stays a plain readiness answer', async () => {
  const response = await fetch(`${base}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {ok: true, env: config.env});
});

// ─── The helpers on their own ─────────────────────────────────────────────────

test('looksLikeEmbeddedLoad needs a real shop and an embedded marker', () => {
  assert.equal(looksLikeEmbeddedLoad({shop: SHOP, embedded: '1'}), true);
  assert.equal(looksLikeEmbeddedLoad({shop: SHOP, host: 'aG9zdA'}), true);

  assert.equal(looksLikeEmbeddedLoad({shop: SHOP}), false, 'shop alone is not enough');
  assert.equal(looksLikeEmbeddedLoad({embedded: '1'}), false);
  assert.equal(looksLikeEmbeddedLoad({shop: 'evil.test', embedded: '1'}), false);
  assert.equal(looksLikeEmbeddedLoad({}), false);
  assert.equal(looksLikeEmbeddedLoad(undefined), false);
});

test('forwardedQuery keeps repeated parameters and drops credentials', () => {
  const query = forwardedQuery({
    shop: SHOP,
    tag: ['a', 'b'],
    id_token: FAKE_TOKEN,
    hmac: 'abc',
  });

  assert.ok(query.includes('tag=a'));
  assert.ok(query.includes('tag=b'));
  assert.ok(!query.includes('id_token'));
  assert.ok(!query.includes('hmac'));
});
