import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createGraphqlClient,
  createCostMeter,
  GraphqlError,
  ThrottledError,
  OutcomeUnknownError,
  ThrottleState,
  endpointFor,
  MAX_SINGLE_QUERY_COST,
} from '../src/connectors/shopify/graphql.js';
import {NeedsReauthError} from '../src/connectors/shopify/auth.js';
import {testConfig, silentLog, caughtAsync} from './helpers/env.js';
import {shopRow, ctxShop} from './helpers/shop.js';
import {asAuth} from './helpers/fakes.js';

// ctx.shop as production builds it, and the sbe_core row it is built from
// (tests/helpers/shop.js).
const SHOP_ROW = shopRow({shop_domain: 'bulk-editor-rwtej8o7.myshopify.com'});
const SHOP = ctxShop(SHOP_ROW);
const QUERY = '{ shop { name } }';

// A response as the Admin API actually sends it: HTTP 200, a data object and
// the cost of the query under extensions.
function ok(data, cost = null) {
  return {
    status: 200,
    headers: {get: () => 'req-1'},
    async json() {
      return cost ? {data, extensions: {cost}} : {data};
    },
  };
}

function withErrors(status, errors, extra = {}) {
  return {
    status,
    headers: {get: () => 'req-err'},
    async json() {
      return {errors, ...extra};
    },
  };
}

function costOf({requested = 10, available = 2000, maximum = 2000, restoreRate = 100} = {}) {
  return {
    requestedQueryCost: requested,
    actualQueryCost: requested,
    throttleStatus: {
      maximumAvailable: maximum,
      currentlyAvailable: available,
      restoreRate,
    },
  };
}

// Records what the client asked for, hands back scripted responses.
function scriptedFetch(responses) {
  const calls = [];
  const queue = [...responses];

  const fetchImpl = async (url, options) => {
    calls.push({url, options, headers: options.headers, body: JSON.parse(options.body)});
    const next = queue.shift();
    if (!next) throw new Error('fetch called more times than the test scripted');
    return typeof next === 'function' ? next() : next;
  };

  return {fetchImpl, calls, remaining: () => queue.length};
}

// Held to the real auth object's methods (tests/helpers/fakes.js), and every
// call records the shop it was made for: a token is per shop, and a client
// asking for the wrong one would pass a test that never looked.
function fakeAuth({token = 'shpat_live_token_value', refreshed = null} = {}) {
  const state = {getCalls: 0, forceCalls: 0, reauthReasons: [], shopIds: []};

  return asAuth({
    state,
    async getAccessToken(shopId) {
      state.getCalls += 1;
      state.shopIds.push(shopId);
      return state.forceCalls > 0 && refreshed ? refreshed : token;
    },
    async forceRefresh(shopId) {
      state.forceCalls += 1;
      state.shopIds.push(shopId);
      return refreshed ?? token;
    },
    async markNeedsReauth(shopId, reason) {
      state.reauthReasons.push(reason);
      state.shopIds.push(shopId);
      return new NeedsReauthError(shopId, reason);
    },
  });
}

function clientWith(responses, options = {}) {
  const {fetchImpl, calls, remaining} = scriptedFetch(responses);
  const auth = options.auth ?? fakeAuth();
  const log = options.log ?? silentLog();
  const sleeps = [];
  let clock = options.startAt ?? 1_000_000;

  const client = createGraphqlClient({
    config: testConfig(),
    log,
    auth,
    fetchImpl,
    // Time does not pass on its own in a test; a sleep advances the clock, so
    // the bucket restores exactly as much as the wait bought.
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    onBudget: options.onBudget ?? null,
  });

  return {client, calls, auth, log, sleeps, remaining, advance: (ms) => {
    clock += ms;
  }};
}

// ─── The request itself ───────────────────────────────────────────────────────

// The worker keeps the bucket for the preview's time estimate (stage 5, step 2;
// operations/budget.js): the client hands it over after an answer that
// reports it, and a failure to keep it fails no request.
test('the bucket after an answer goes to onBudget, and its failure fails nothing', async () => {
  const heard = [];
  const {client} = clientWith([ok({shop: {name: 'A'}}, costOf({available: 1500, restoreRate: 200, maximum: 4000})), ok({shop: {name: 'B'}})], {
    onBudget: async (shop, budget) => {
      heard.push({shopId: shop.id, ...budget});
      throw new Error('Redis is down');
    },
  });
  assert.deepEqual(await client.request(SHOP, QUERY), {shop: {name: 'A'}});
  assert.deepEqual(await client.request(SHOP, QUERY), {shop: {name: 'B'}});
  await new Promise((resolve) => setImmediate(resolve));
  // The second answer carried no cost: it says nothing about the bucket.
  assert.deepEqual(heard, [{shopId: SHOP.id, maximumAvailable: 4000, restoreRate: 200, currentlyAvailable: 1500}]);
});

test('the endpoint carries the pinned API version', () => {
  assert.equal(
    endpointFor('shop.myshopify.com', '2026-07'),
    'https://shop.myshopify.com/admin/api/2026-07/graphql.json'
  );
});

test('a query is POSTed with the access token in the header, not the URL', async () => {
  const {client, calls} = clientWith([ok({shop: {name: 'Test'}}, costOf())]);

  const data = await client.request(SHOP, QUERY, {variables: {a: 1}});

  assert.deepEqual(data, {shop: {name: 'Test'}});
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].headers['X-Shopify-Access-Token'], 'shpat_live_token_value');
  assert.equal(calls[0].headers['Content-Type'], 'application/json');
  assert.equal(calls[0].body.query, QUERY);
  assert.deepEqual(calls[0].body.variables, {a: 1});
  // The token belongs in the header and nowhere else.
  assert.ok(!calls[0].url.includes('shpat_'));
});

test('the token is fetched for every request and never cached in the client', async () => {
  const auth = fakeAuth();
  const {client} = clientWith([ok({a: 1}, costOf()), ok({a: 2}, costOf())], {auth});

  await client.request(SHOP, QUERY);
  await client.request(SHOP, QUERY);

  assert.equal(auth.state.getCalls, 2);
});

// ─── The line a request leaves (D-080) ────────────────────────────────────────

test('every request leaves one DEBUG line: attempt, status, time, cost, request id - never the variables', async () => {
  const log = silentLog();
  const headers = new Map([['x-request-id', 'req-42'], ['server-timing', 'processing;dur=87']]);
  const answer = {
    status: 200,
    headers: {get: (name) => headers.get(name) ?? null},
    async json() {
      return {data: {a: 1}, extensions: {cost: costOf({requested: 12})}};
    },
  };
  const {client} = clientWith([answer], {log});

  await client.request(SHOP, 'query Named($title: String!) { shop { name } }', {
    variables: {title: 'Secret Snowboard'},
    label: 'write.read',
  });

  const lines = log.entries.filter((entry) => entry.m === 'Admin API answered');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].level, 'debug');
  const {attempt, status, ms, requested, actual, requestId, serverTiming} = lines[0].d;
  assert.deepEqual(
    {attempt, status, requested, actual, requestId, serverTiming},
    {attempt: 1, status: 200, requested: 12, actual: 12, requestId: 'req-42', serverTiming: 'processing;dur=87'}
  );
  assert.ok(Number.isInteger(ms) && ms >= 0);
  assert.doesNotMatch(JSON.stringify(log.entries), /Secret Snowboard/);
});

test('a request run again leaves a line for each attempt', async () => {
  const log = silentLog();
  const throttled = withErrors(200, [{message: 'Throttled', extensions: {code: 'THROTTLED'}}], {
    extensions: {cost: costOf({available: 0})},
  });
  const {client} = clientWith([throttled, ok({a: 1}, costOf())], {log});

  await client.request(SHOP, QUERY);

  assert.deepEqual(log.entries.filter((entry) => entry.m === 'Admin API answered').map((entry) => entry.d.attempt), [1, 2]);
});

// ─── The budget ───────────────────────────────────────────────────────────────

test('the bucket is read from every response', async () => {
  const {client} = clientWith([ok({a: 1}, costOf({requested: 42, available: 1800}))]);

  await client.request(SHOP, QUERY);
  const state = client.throttleStateFor(SHOP.id);

  assert.equal(state.currentlyAvailable, 1800);
  assert.equal(state.restoreRate, 100);
  assert.equal(state.lastRequestedCost, 42);
});

test('a request waits when the bucket has no room for it, instead of being refused', async () => {
  // Bucket almost empty, restoring 100/s; the next query is expected to cost
  // the same 300 the last one did, so it needs another ~250 points: 2.5s.
  const {client, sleeps} = clientWith([
    ok({a: 1}, costOf({requested: 300, available: 50, restoreRate: 100})),
    ok({a: 2}, costOf({requested: 300, available: 20, restoreRate: 100})),
  ]);

  await client.request(SHOP, QUERY);
  await client.request(SHOP, QUERY);

  assert.equal(sleeps.length, 1);
  assert.ok(sleeps[0] >= 2500 && sleeps[0] <= 2600, `waited ${sleeps[0]}ms`);
});

test('no wait when the bucket has room', async () => {
  const {client, sleeps} = clientWith([
    ok({a: 1}, costOf({requested: 10, available: 2000})),
    ok({a: 2}, costOf({requested: 10, available: 1990})),
  ]);

  await client.request(SHOP, QUERY);
  await client.request(SHOP, QUERY);

  assert.deepEqual(sleeps, []);
});

test('points restored while we were away are counted', () => {
  const state = new ThrottleState(0);
  state.update(costOf({available: 100, maximum: 2000, restoreRate: 100}), 0);

  assert.equal(state.availableAt(0), 100);
  assert.equal(state.availableAt(1000), 200);
  // Never more than the bucket holds.
  assert.equal(state.availableAt(60_000), 2000);
});

test('waiting is not attempted for a query bigger than the whole bucket', () => {
  const state = new ThrottleState(0);
  state.update(costOf({available: 10, maximum: 1000, restoreRate: 100}), 0);

  assert.equal(state.waitForCost(5000, 0), null);
  assert.equal(state.waitForCost(1000, 0), 9950);
  assert.equal(state.waitForCost(5, 0), 0);
});

// ─── Throttling ───────────────────────────────────────────────────────────────

test('a throttled request is retried and succeeds', async () => {
  const {client, calls, sleeps} = clientWith([
    withErrors(200, [{message: 'Throttled', extensions: {code: 'THROTTLED'}}], {
      extensions: {cost: costOf({requested: 200, available: 0, restoreRate: 100})},
    }),
    ok({a: 1}, costOf()),
  ]);

  const data = await client.request(SHOP, QUERY);

  assert.deepEqual(data, {a: 1});
  assert.equal(calls.length, 2);
  assert.equal(sleeps.length, 1);
  // Two seconds of restoring at 100/s buys the 200 points the query needs.
  assert.ok(sleeps[0] >= 2000, `waited ${sleeps[0]}ms`);
});

test('HTTP 429 is treated as throttling too', async () => {
  const {client, calls} = clientWith([withErrors(429, []), ok({a: 1}, costOf())]);

  assert.deepEqual(await client.request(SHOP, QUERY), {a: 1});
  assert.equal(calls.length, 2);
});

test('a request that is throttled every time gives up as ThrottledError', async () => {
  const throttled = () =>
    withErrors(200, [{message: 'Throttled', extensions: {code: 'THROTTLED'}}]);

  const {client, calls} = clientWith([throttled(), throttled(), throttled(), throttled(), throttled()]);

  const error = await caughtAsync(() => client.request(SHOP, QUERY));

  assert.ok(error instanceof ThrottledError);
  assert.equal(error.code, 'THROTTLED');
  assert.equal(calls.length, 5);
});

// ─── Renewal after a 401 (D-033, requirement 3) ───────────────────────────────

test('a 401 forces one refresh and one retry', async () => {
  const auth = fakeAuth({token: 'old-token', refreshed: 'new-token'});
  const {client, calls} = clientWith([withErrors(401, 'Invalid API key or access token'), ok({a: 1}, costOf())], {auth});

  assert.deepEqual(await client.request(SHOP, QUERY), {a: 1});

  assert.equal(auth.state.forceCalls, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].headers['X-Shopify-Access-Token'], 'new-token');
  assert.equal(auth.state.reauthReasons.length, 0);
});

test('a second 401 flags the shop and stops', async () => {
  const auth = fakeAuth({token: 'old-token', refreshed: 'new-token'});
  const {client, calls} = clientWith(
    [withErrors(401, 'Invalid API key or access token'), withErrors(401, 'Invalid API key or access token')],
    {auth}
  );

  const error = await caughtAsync(() => client.request(SHOP, QUERY));

  assert.ok(error instanceof NeedsReauthError);
  assert.equal(auth.state.forceCalls, 1, 'exactly one forced refresh, not a loop');
  assert.equal(auth.state.reauthReasons.length, 1);
  assert.equal(calls.length, 2);
});

// The token, the forced refresh and the flag all belong to the shop the call
// is for - ctx.shop's id, as production hands it over.
test('every auth call is made for the shop the request is for', async () => {
  const auth = fakeAuth({token: 'old-token', refreshed: 'new-token'});
  const {client} = clientWith(
    [withErrors(401, 'Invalid API key or access token'), withErrors(401, 'Invalid API key or access token')],
    {auth}
  );

  await caughtAsync(() => client.request(SHOP, QUERY));

  // getAccessToken, forceRefresh, getAccessToken again, markNeedsReauth.
  assert.ok(auth.state.shopIds.length >= 3);
  assert.deepEqual(new Set(auth.state.shopIds), new Set([SHOP.id]));
});

test('an auth failure dressed as HTTP 200 is recognised', async () => {
  const auth = fakeAuth();
  const {client} = clientWith(
    [withErrors(200, '[API] Invalid API key or access token'), ok({a: 1}, costOf())],
    {auth}
  );

  assert.deepEqual(await client.request(SHOP, QUERY), {a: 1});
  assert.equal(auth.state.forceCalls, 1);
});

// ─── Errors that must not be retried ──────────────────────────────────────────

test('a query over the per-query ceiling fails immediately', async () => {
  const {client, calls} = clientWith([
    withErrors(200, [
      {message: 'Query cost is 2003, which exceeds the single query max cost limit (1000).',
        extensions: {code: 'MAX_COST_EXCEEDED', cost: 2003, maxCost: MAX_SINGLE_QUERY_COST}},
    ]),
  ]);

  const error = await caughtAsync(() => client.request(SHOP, QUERY));

  assert.ok(error instanceof GraphqlError);
  assert.equal(error.code, 'MAX_COST_EXCEEDED');
  assert.equal(calls.length, 1, 'retrying a too-large query sends the same too-large query');
});

test('a missing scope fails immediately', async () => {
  const {client, calls} = clientWith([
    withErrors(200, [{message: 'Access denied for products field', extensions: {code: 'ACCESS_DENIED'}}]),
  ]);

  const error = await caughtAsync(() => client.request(SHOP, QUERY));

  assert.equal(error.code, 'ACCESS_DENIED');
  assert.equal(calls.length, 1);
});

test('a 500 is retried, then succeeds', async () => {
  const {client, calls, sleeps} = clientWith([
    {status: 500, headers: {get: () => null}, async json() { throw new Error('not json'); }},
    ok({a: 1}, costOf()),
  ]);

  assert.deepEqual(await client.request(SHOP, QUERY), {a: 1});
  assert.equal(calls.length, 2);
  assert.equal(sleeps.length, 1);
});

test('a 200 with neither data nor errors is an error, not an empty result', async () => {
  const {client} = clientWith([ok(null)]);

  const error = await caughtAsync(() => client.request(SHOP, QUERY));
  assert.match(error.message, /returned no data/);
});

// ─── Security ─────────────────────────────────────────────────────────────────

test('nothing the client logs contains the access token', async () => {
  const log = silentLog();
  const auth = fakeAuth({token: 'shpat_super_secret', refreshed: 'shpat_super_secret_2'});
  const {client} = clientWith(
    [
      withErrors(401, 'Invalid API key or access token'),
      withErrors(200, [{message: 'Throttled', extensions: {code: 'THROTTLED'}}]),
      ok({a: 1}, costOf({requested: 10, available: 5, restoreRate: 100})),
    ],
    {auth, log}
  );

  await client.request(SHOP, QUERY);

  const dump = JSON.stringify(log.entries);
  assert.ok(!dump.includes('shpat_'), 'a token reached the log');
});

// ─── Failures before any response ─────────────────────────────────────────────

test('a shop without a domain is refused before anything is sent', async () => {
  const {client, calls} = clientWith([]);

  // The sbe_core row calls it shop_domain; the client reads domain. Passing the
  // row by mistake is what this guards against - the whole row, as it comes out
  // of the database.
  const error = await caughtAsync(() => client.request(SHOP_ROW, QUERY));

  assert.equal(error.code, 'NO_SHOP_DOMAIN');
  assert.equal(calls.length, 0, 'a request went out to https://undefined/...');
});

function unreachable(code) {
  return () => {
    throw new TypeError('fetch failed', {
      cause: Object.assign(new Error(`getaddrinfo ${code} example`), {code}),
    });
  };
}

test('no response at all is retried, and the real reason ends up in the error', async () => {
  const {client, calls} = clientWith([
    unreachable('ENOTFOUND'),
    unreachable('ENOTFOUND'),
    unreachable('ENOTFOUND'),
    unreachable('ENOTFOUND'),
    unreachable('ENOTFOUND'),
  ]);

  const error = await caughtAsync(() => client.request(SHOP, QUERY));

  assert.equal(error.code, 'NETWORK');
  assert.match(error.message, /ENOTFOUND/);
  assert.equal(calls.length, 5);
});

test('a network blip is retried and the request succeeds', async () => {
  const {client} = clientWith([unreachable('ECONNRESET'), ok({a: 1}, costOf())]);

  assert.deepEqual(await client.request(SHOP, QUERY), {a: 1});
});

// ─── What a request cost (sync_state, stage 4) ────────────────────────────────

const throttledWithCost = (requested) =>
  withErrors(200, [{message: 'Throttled', extensions: {code: 'THROTTLED'}}], {
    extensions: {cost: {...costOf({requested, available: 0}), actualQueryCost: null}},
  });

test('every answer that carries a cost is reported, a throttled one as throttled', async () => {
  const reports = [];
  const {client} = clientWith([
    throttledWithCost(200),
    ok({a: 1}, {...costOf({requested: 442}), actualQueryCost: 9}),
  ]);

  await client.request(SHOP, QUERY, {onCost: (cost) => reports.push(cost)});

  assert.deepEqual(reports, [
    {requested: 200, actual: 0, throttled: true},
    {requested: 442, actual: 9, throttled: false},
  ]);
});

test('a cost callback that throws does not break the request it watches', async () => {
  const log = silentLog();
  const {client} = clientWith([ok({a: 1}, costOf())], {log});

  const data = await client.request(SHOP, QUERY, {
    onCost: () => {
      throw new Error('bookkeeping failed');
    },
  });

  assert.deepEqual(data, {a: 1});
  assert.ok(log.entries.some((e) => e.level === 'warn' && e.m.includes('cost callback')));
});

test('the cost meter adds up a run and keeps throttled answers apart', async () => {
  const meter = createCostMeter();
  const {client} = clientWith([
    ok({a: 1}, {...costOf({requested: 10}), actualQueryCost: 10}),
    throttledWithCost(442),
    ok({b: 2}, {...costOf({requested: 442}), actualQueryCost: 9}),
  ]);
  const api = meter.wrap(client);
  const heardByCaller = [];

  await api.request(SHOP, QUERY);
  await api.request(SHOP, QUERY, {onCost: (cost) => heardByCaller.push(cost)});

  // 10 + 442 requested, 10 + 9 actual; the throttled answer ran nothing.
  assert.deepEqual(meter.totals(), {requested: 452, actual: 19, requests: 2, throttled: 1});
  assert.equal(heardByCaller.length, 2, "the caller's own callback still hears every answer");
});

// ─── A request that must not run twice (stage 3, D-048) ───────────────────────
//
// A mutation is sent with idempotent: false. What Shopify did not run is still
// repeated; what it may have run is not - the caller settles it by reading.

test('a mutation that got no answer is not repeated: it may have run', async () => {
  const {client, calls} = clientWith([unreachable('ECONNRESET'), ok({a: 1}, costOf())]);

  const error = await caughtAsync(() => client.request(SHOP, QUERY, {idempotent: false}));

  assert.ok(error instanceof OutcomeUnknownError);
  assert.ok(error instanceof GraphqlError);
  assert.equal(error.code, 'NETWORK');
  assert.match(error.message, /ECONNRESET.*may have run/);
  assert.equal(calls.length, 1);
});

test('a mutation answered with a 5xx or with no data is not repeated either', async () => {
  for (const answer of [
    {status: 503, headers: {get: () => null}, async json() { throw new Error('not json'); }},
    ok(null),
  ]) {
    const {client, calls} = clientWith([answer, ok({a: 1}, costOf())]);
    const error = await caughtAsync(() => client.request(SHOP, QUERY, {idempotent: false}));
    assert.ok(error instanceof OutcomeUnknownError, error?.message);
    assert.equal(calls.length, 1);
  }
});

test('a mutation Shopify did not run is repeated: throttled, 429, a 401 before the renewal', async () => {
  const throttled = withErrors(200, [{message: 'Throttled', extensions: {code: 'THROTTLED'}}], {
    extensions: {cost: costOf({requested: 200, available: 0, restoreRate: 100})},
  });
  for (const first of [throttled, withErrors(429, []), withErrors(401, '[API] Invalid API key or access token')]) {
    const {client, calls} = clientWith([first, ok({a: 1}, costOf())]);
    assert.deepEqual(await client.request(SHOP, QUERY, {idempotent: false}), {a: 1});
    assert.equal(calls.length, 2);
  }
});

test('a query is still repeated after no answer: idempotent is the default', async () => {
  const {client, calls} = clientWith([unreachable('ECONNRESET'), ok({a: 1}, costOf())]);
  assert.deepEqual(await client.request(SHOP, QUERY), {a: 1});
  assert.equal(calls.length, 2);
});
