// The Partner API (stage 7, step 4b; S-90, I-139): the connector, its one
// limiter shared by every process (R-110, R-117) and the direct check of a
// shop's plan. No live request: Shopify is a fake fetch here, answering in the
// shape of the 2026-07 docs (activeSubscription, SubscriptionItem,
// PendingUpdate - the journal of 17.10, «04:09»). The limiter runs on the
// Redis of docker-compose.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createPartnerClient,
  copyOfAnswer,
  partnerEndpoint,
  PartnerError,
  PARTNER_API_VERSION,
} from '../src/connectors/shopify/partner.js';
import {createPartnerLimiter, PRIORITIES, SLOTS_PER_WINDOW} from '../src/connectors/shopify/partner-limit.js';
import {createPlanCheck, checkPlanQuietly, ATTEMPT_GAP_MS, APP_HANDLE_TTL_SECONDS, APP_HANDLE_MISS_SECONDS} from '../src/core/points/plan-check.js';
import {keys} from '../src/core/redis.js';
import {getBusinessConfig, planOf} from '../src/core/points/business.js';
import {closePools} from '../src/core/db/pool.js';
import {testConfig, silentLog, caughtAsync} from './helpers/env.js';
import {connectRedis, SKIP_MESSAGE} from './helpers/redis.js';
import {shopRow, ctxShop} from './helpers/shop.js';

// The check takes the moment of its request from the database (requestMoment).
test.after(() => closePools());

const TOKEN = 'prtapi_test_token_never_logged';
const configured = testConfig({PARTNER_API_TOKEN: TOKEN, PARTNER_ORG_ID: '1234567'});
const bare = testConfig();
const APP = 'gid://shopify/App/193172482';

// A fetch that answers `respond(request)` and keeps what it was asked.
function fakeFetch(respond) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({url, init, body: JSON.parse(init.body)});
    return respond({url, init});
  };
  return {fetchImpl, calls};
}

const json = (body, status = 200) => ({ok: status >= 200 && status < 300, status, json: async () => body});

// The database's clock as the connector asks it (R-130), here a counter of
// moments, and the order things happened in.
function fakeMoment(order = []) {
  let tick = 0;
  return async () => {
    tick += 1;
    order.push('moment');
    return new Date(Date.UTC(2026, 9, 17, 3, 0, 0, tick));
  };
}
const subscription = (extra = {}) => ({
  billingPeriod: 'EVERY_30_DAYS',
  cancelAtEndOfCycle: false,
  trialEndsAt: null,
  currentBillingCycle: {startTime: '2026-10-05T00:00:00Z', endTime: '2026-11-04T00:00:00Z'},
  items: [{handle: 'paid'}],
  pendingUpdate: null,
  ...extra,
});

test('the connector: not configured - nothing goes out; both or neither in .env', async () => {
  const {fetchImpl, calls} = fakeFetch(() => json({data: {activeSubscription: null}}));
  const partner = createPartnerClient({config: bare, fetchImpl});
  assert.equal(partner.configured, false);
  assert.equal((await caughtAsync(() => partner.activeSubscription({appId: APP, shopifyShopId: '1', priority: 'high'})))?.code, 'not_configured');
  assert.equal(calls.length, 0);
  assert.throws(() => testConfig({PARTNER_API_TOKEN: TOKEN}), /PARTNER_API_TOKEN and PARTNER_ORG_ID go together/);
  assert.throws(() => testConfig({PARTNER_API_TOKEN: TOKEN, PARTNER_ORG_ID: 'my-org'}), /PARTNER_ORG_ID must be the number/);
});

test('the connector: the request as the docs give it - the organisation\'s endpoint of 2026-07, the token in its header, the shop and the app by their gid', async () => {
  const {fetchImpl, calls} = fakeFetch(() => json({data: {activeSubscription: subscription()}}));
  const partner = createPartnerClient({config: configured, fetchImpl, moment: fakeMoment()});
  const {copy, requestedAt} = await partner.activeSubscription({appId: APP, shopifyShopId: '548380009', priority: 'high'});
  assert.ok(requestedAt instanceof Date);
  assert.equal(PARTNER_API_VERSION, '2026-07');
  assert.equal(calls[0].url, 'https://partners.shopify.com/1234567/api/2026-07/graphql.json');
  assert.equal(calls[0].url, partnerEndpoint('1234567'));
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['X-Shopify-Access-Token'], TOKEN);
  assert.deepEqual(calls[0].body.variables, {appId: APP, shopId: 'gid://shopify/Shop/548380009'});
  assert.match(calls[0].body.query, /activeSubscription\(appId: \$appId, shopId: \$shopId\)/);
  assert.deepEqual(copy, {
    status: 'active', handle: 'paid', billingPeriod: 'EVERY_30_DAYS', trialEndsAt: null,
    cycleStartAt: new Date('2026-10-05T00:00:00Z'), cycleEndAt: new Date('2026-11-04T00:00:00Z'), pendingHandle: null, cancelAtEndOfCycle: false,
  });
  assert.equal((await caughtAsync(() => partner.activeSubscription({appId: APP, shopifyShopId: null, priority: 'high'})))?.code, 'no_shop_id');
  assert.equal((await caughtAsync(() => partner.activeSubscription({appId: null, shopifyShopId: '1', priority: 'high'})))?.code, 'no_app_id');
});

test('the connector: every failure is a code, and nothing of the token goes into it - 429 and "Too many requests" are the limit, a timeout, the network, an answer not of the shape', async () => {
  const cases = [
    [() => json({errors: [{message: 'Throttled'}]}, 429), 'rate_limited'],
    [() => json({errors: [{message: 'Too many requests'}]}), 'rate_limited'],
    [() => json({errors: [{message: 'Field does not exist'}]}), 'graphql'],
    [() => json({}, 500), 'graphql'],
    [() => ({ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token'); }}), 'bad_answer'],
    [() => json({data: null}), 'bad_answer'],
    [() => json({data: {}}), 'bad_answer'],
    [() => json({data: {activeSubscription: {billingPeriod: 'ANNUAL'}}}), 'bad_answer'],
    [() => { throw Object.assign(new Error('The operation was aborted due to timeout'), {name: 'TimeoutError'}); }, 'timeout'],
    [() => { throw Object.assign(new TypeError('fetch failed'), {cause: {message: `X-Shopify-Access-Token: ${TOKEN}`}}); }, 'network'],
  ];
  for (const [respond, code] of cases) {
    const partner = createPartnerClient({config: configured, fetchImpl: fakeFetch(respond).fetchImpl, moment: fakeMoment()});
    const error = await caughtAsync(() => partner.activeSubscription({appId: APP, shopifyShopId: '1', priority: 'high'}));
    assert.ok(error instanceof PartnerError, code);
    assert.equal(error.code, code);
    assert.ok(error.requestedAt instanceof Date, `${code}: the request went out - its moment comes with the failure`);
    assert.ok(!JSON.stringify({message: error.message, cause: error.cause ?? null}).includes(TOKEN), `${code}: no token`);
  }
  await assert.rejects(createPartnerClient({config: configured, fetchImpl: fakeFetch(() => json({})).fetchImpl}).request('{x}', {}, {priority: 'high'}), TypeError,
    'no request without the database\'s clock');
});

test('the moment of a request is taken once its slot is had, just before it goes out; a request that never went out has none (R-130)', async () => {
  const order = [];
  const {fetchImpl} = fakeFetch(() => {
    order.push('fetch');
    return json({data: {activeSubscription: null}});
  });
  const limiter = {take: async () => {
    order.push('slot');
    return true;
  }};
  const partner = createPartnerClient({config: configured, fetchImpl, limiter, moment: fakeMoment(order)});
  const {copy} = await partner.activeSubscription({appId: APP, shopifyShopId: '1', priority: 'medium'});
  assert.equal(copy.status, 'none');
  assert.deepEqual(order, ['slot', 'moment', 'fetch']);
  const refused = createPartnerClient({config: configured, fetchImpl, limiter: {take: async () => false}, moment: fakeMoment()});
  const error = await caughtAsync(() => refused.activeSubscription({appId: APP, shopifyShopId: '1', priority: 'low'}));
  assert.deepEqual([error.code, error.requestedAt], ['rate_limited', null]);
});

test('the answer as the copy keeps it: none, a trial (no billing cycle in a trial), a paid cycle with a plan pending, a date that is not one', () => {
  assert.deepEqual(copyOfAnswer(null), {status: 'none', handle: null, billingPeriod: null, trialEndsAt: null, cycleStartAt: null, cycleEndAt: null, pendingHandle: null, cancelAtEndOfCycle: false});
  const trial = copyOfAnswer(subscription({trialEndsAt: '2026-10-22T10:00:00Z', currentBillingCycle: null}));
  assert.deepEqual([trial.status, trial.trialEndsAt, trial.cycleStartAt], ['trial', new Date('2026-10-22T10:00:00Z'), null]);
  const pending = copyOfAnswer(subscription({cancelAtEndOfCycle: true, pendingUpdate: {billingPeriod: 'EVERY_30_DAYS', items: [{handle: 'free'}]}, items: [{handle: null}, {handle: 'paid'}]}));
  assert.deepEqual([pending.handle, pending.pendingHandle, pending.cancelAtEndOfCycle], ['paid', 'free', true]);
  assert.equal((() => { try { copyOfAnswer(subscription({trialEndsAt: 'soon'})); } catch (error) { return error.code; } return null; })(), 'bad_answer');
});

test('the connector takes a slot of the limiter first: none in time - rate_limited, and nothing goes out', async () => {
  const {fetchImpl, calls} = fakeFetch(() => json({data: {activeSubscription: null}}));
  const asked = [];
  const partner = createPartnerClient({config: configured, fetchImpl, moment: fakeMoment(), limiter: {take: async (priority) => { asked.push(priority); return false; }}});
  assert.equal((await caughtAsync(() => partner.activeSubscription({appId: APP, shopifyShopId: '1', priority: 'low'})))?.code, 'rate_limited');
  assert.deepEqual([asked, calls.length], [['low'], 0]);
});

// ─── The limiter, on Redis ────────────────────────────────────────────────────

test('the limiter: 3 a window by Redis\'s own clock, high takes any, medium while fewer than 2, low while none - and its key never stays without an expiry (R-117)', async (t) => {
  const redis = await connectRedis(configured);
  if (!redis) return t.skip(SKIP_MESSAGE);
  try {
    const key = keys.partnerSlots(configured);
    await redis.del(key);
    assert.equal(SLOTS_PER_WINDOW, 3);
    assert.deepEqual(Object.fromEntries(Object.entries(PRIORITIES).map(([name, rule]) => [name, rule.ceiling])), {high: 3, medium: 2, low: 1});
    const slept = [];
    const limiter = createPartnerLimiter({config: configured, redis, sleep: async (ms) => { slept.push(ms); await new Promise((resolve) => setTimeout(resolve, ms)); }});
    // The start of a fresh second of Redis, so the window does not turn mid-test.
    const [, micro] = await redis.time();
    await new Promise((resolve) => setTimeout(resolve, Math.ceil((1_000_000 - Number(micro)) / 1000) + 5));

    assert.equal(await limiter.take('low'), true, 'none taken - low may');
    assert.equal(await limiter.take('low'), false, 'one taken - low is put off');
    assert.deepEqual(slept, [], 'without a wait');
    assert.equal(await limiter.take('medium'), true, 'one taken - medium may');
    assert.equal(await limiter.take('high'), true, 'two taken - high may');
    const ttl = await redis.pttl(key);
    assert.ok(ttl > 0 && ttl <= 2000, `the key has its expiry: ${ttl}`);
    assert.equal(Number(await redis.hget(key, 'n')), 3);
    // Full: high waits for the next window, within its second.
    assert.equal(await limiter.take('high'), true, 'the next window');
    assert.equal(slept.length, 1);
    assert.ok(slept[0] <= PRIORITIES.high.waitMs);
    assert.equal(Number(await redis.hget(key, 'n')), 1, 'a new window counts afresh');
    await redis.del(key);
    await assert.rejects(limiter.take('urgent'), TypeError);
  } finally {
    redis.disconnect();
  }
});

// ─── The direct check ─────────────────────────────────────────────────────────

// A context as the check sees it: the shop, its points' calls recorded.
function fakeContext({shopifyShopId = '548380009'} = {}) {
  const calls = [];
  const log = silentLog();
  return {
    calls,
    log,
    shop: ctxShop(shopRow({id: 7, shop_domain: 'plan-check.myshopify.com', shopify_shop_id: shopifyShopId})),
    points: {
      ensure: async () => { calls.push(['ensure']); return {opened: false}; },
      applyAnswer: async (copy, options) => { calls.push(['apply', copy.status, options.via, options.requestedAt instanceof Date]); return {applied: true, followed: 'reset'}; },
      noteFailure: async (code, options) => { calls.push(['failure', code, options.requestedAt instanceof Date]); return 1; },
    },
  };
}

const adminClient = (answers) => {
  const asked = [];
  return {asked, request: async (shop, query) => { asked.push(query.includes('app') ? 'app' : 'other'); return answers.shift(); }};
};

// Redis as the check uses it: the gap between a shop's attempts - SET key
// value PX ms NX - and the app's id, kept with no expiry - GET, SET key value.
function fakeRedis() {
  const held = new Map();
  const values = new Map();
  const expiries = new Map();
  return {
    held,
    values,
    expiries,
    async get(key) {
      return values.get(key) ?? null;
    },
    async set(key, value, px, ms, nx) {
      if (px === undefined) {
        values.set(key, value);
        return 'OK';
      }
      // An unknown plan handle once signalled (C-11): SET key value NX.
      if (px === 'NX') {
        if (values.has(key)) return null;
        values.set(key, value);
        return 'OK';
      }
      // The app's handle, for a day (step 5): SET key value EX seconds.
      if (px === 'EX') {
        values.set(key, value);
        expiries.set(key, ms);
        return 'OK';
      }
      assert.deepEqual([px, nx], ['PX', 'NX']);
      if (held.has(key)) return null;
      held.set(key, ms);
      return 'OK';
    },
  };
}

test('the check: the moment of the request the connector\'s, the figures opened, the answer applied; the app\'s id read once a process', async () => {
  const {fetchImpl, calls} = fakeFetch(() => json({data: {activeSubscription: subscription()}}));
  const client = adminClient([{app: {id: APP}}]);
  const redis = fakeRedis();
  const ctx = fakeContext();
  const check = createPlanCheck({config: configured, log: silentLog(), client, redis,
    partner: createPartnerClient({config: configured, fetchImpl, moment: fakeMoment()})});
  assert.deepEqual(await check.check(ctx, {via: 'confirm', priority: 'high'}), {checked: true, applied: true, followed: 'reset'});
  assert.deepEqual(ctx.calls, [['ensure'], ['apply', 'active', 'confirm', true]]);
  await check.check(fakeContext(), {via: 'open', priority: 'medium'});
  assert.deepEqual([client.asked, calls.length], [['app'], 2], 'the app\'s id once');
  // Kept in Redis with no expiry (step 4c): a fresh process asks about a
  // removed shop - no token to read it by - and needs no Admin API.
  assert.equal(redis.values.get(keys.partnerAppId(configured)), APP);
  const fresh = createPlanCheck({config: configured, log: silentLog(), redis, client: {request: async () => { throw new Error('no token'); }},
    partner: createPartnerClient({config: configured, fetchImpl, moment: fakeMoment()})});
  assert.equal(await fresh.knownAppId(), APP);
  assert.equal((await fresh.check(fakeContext({shopifyShopId: '2'}), {via: 'uninstall', priority: 'medium'})).checked, true);
});

test('a plan handle config/business.json does not name (C-11): the default plan\'s points, an error line with the handle and the shop on every answer, the owner\'s signal once a handle - not once a request, not once a process', async () => {
  const answers = [subscription({items: [{handle: 'pro-annual'}]}), subscription({items: [{handle: 'pro-annual'}]}), subscription(), subscription({pendingUpdate: {items: [{handle: 'gold'}]}})];
  const fetchImpl = fakeFetch(() => json({data: {activeSubscription: answers.shift()}})).fetchImpl;
  const redis = fakeRedis();
  const partner = createPartnerClient({config: configured, fetchImpl, moment: fakeMoment()});
  // silentLog's entries: {level, m - the message, d - the fields}.
  const errors = (ctx) => ctx.log.entries.filter((entry) => entry.level === 'error').map((entry) => [entry.m.startsWith('OWNER SIGNAL'), entry.d?.handle, entry.d?.shopId]);
  const first = fakeContext();
  await createPlanCheck({config: configured, log: silentLog(), client: adminClient([{app: {id: APP}}]), redis, partner}).check(first, {via: 'confirm', priority: 'high'});
  assert.deepEqual(errors(first), [[false, 'pro-annual', 7], [true, 'pro-annual', 7]]);
  assert.equal(first.log.entries.filter((entry) => entry.level === 'error')[1].d.signal, 'plan_handle_unknown');
  // The points are the default plan's - what planOf gives, the rule points.js
  // credits by.
  assert.deepEqual(planOf(getBusinessConfig(), 'pro-annual'), {...planOf(getBusinessConfig(), null), known: false});
  // Another process (a fresh check, the same Redis): the error line again, no
  // second signal.
  const again = fakeContext({shopifyShopId: '2'});
  await createPlanCheck({config: configured, log: silentLog(), client: adminClient([{app: {id: APP}}]), redis, partner}).check(again, {via: 'open', priority: 'medium'});
  assert.deepEqual(errors(again), [[false, 'pro-annual', 7]]);
  // A known handle - nothing; an unknown pending one - its line and its own
  // signal. (Each by another way: one attempt a shop by one way in its gap.)
  const known = fakeContext({shopifyShopId: '3'});
  const check = createPlanCheck({config: configured, log: silentLog(), client: adminClient([{app: {id: APP}}]), redis, partner});
  assert.equal((await check.check(known, {via: 'return', priority: 'medium'})).checked, true);
  assert.deepEqual(errors(known), []);
  const pending = fakeContext({shopifyShopId: '4'});
  assert.equal((await check.check(pending, {via: 'uninstall', priority: 'medium'})).checked, true);
  assert.deepEqual(errors(pending), [[false, 'gold', 7], [true, 'gold', 7]]);
});

test('the app\'s handle for the page of plans (step 5; R-141): read by the shop\'s token without the Partner API, kept a day, the id with it; one not of its shape or a failed read - null', async () => {
  const client = adminClient([{app: {id: APP, handle: 'sbe-dev'}}]);
  const redis = fakeRedis();
  const check = createPlanCheck({config: bare, log: silentLog(), client, redis, partner: createPartnerClient({config: bare})});
  assert.equal(check.configured, false);
  assert.equal(await check.appHandle(fakeContext()), 'sbe-dev');
  assert.equal(await check.appHandle(fakeContext()), 'sbe-dev');
  assert.deepEqual(client.asked, ['app'], 'kept: asked once');
  assert.deepEqual([redis.values.get(keys.appHandle(bare)), redis.expiries.get(keys.appHandle(bare)), APP_HANDLE_TTL_SECONDS], ['sbe-dev', 86_400, 86_400]);
  assert.equal(await check.knownAppId(), APP, 'the id read with it is kept too');

  for (const answer of [{app: {id: APP, handle: 'SBE Dev'}}, {app: {id: APP}}, {app: null}]) {
    const other = createPlanCheck({config: bare, log: silentLog(), client: adminClient([answer]), redis: fakeRedis(), partner: createPartnerClient({config: bare})});
    assert.equal(await other.appHandle(fakeContext()), null, JSON.stringify(answer));
  }
  // A failed read is kept five minutes (R-142): every page asks, the Admin API once.
  let reads = 0;
  const missRedis = fakeRedis();
  const failing = createPlanCheck({config: bare, log: silentLog(), client: {request: async () => { reads += 1; throw new Error('401'); }}, redis: missRedis, partner: createPartnerClient({config: bare})});
  assert.equal(await failing.appHandle(fakeContext()), null);
  assert.equal(await failing.appHandle(fakeContext()), null);
  assert.equal(reads, 1, 'asked once');
  assert.deepEqual([missRedis.expiries.get(keys.appHandle(bare)), APP_HANDLE_MISS_SECONDS], [300, 300]);
  // A handle kept that is not of its shape is read again.
  const stale = fakeRedis();
  stale.values.set(keys.appHandle(bare), '../x');
  const again = createPlanCheck({config: bare, log: silentLog(), client: adminClient([{app: {id: APP, handle: 'sbe-dev'}}]), redis: stale, partner: createPartnerClient({config: bare})});
  assert.equal(await again.appHandle(fakeContext()), 'sbe-dev');
});

test('the check: one attempt a shop by one way in its gap, a failed one too - nothing sent, nothing noted; another way or another shop goes (R-129)', async () => {
  assert.deepEqual(ATTEMPT_GAP_MS, {confirm: 10_000, edit: 10_000, open: 60_000, return: 60_000, uninstall: 60_000, feed: 60_000, daily: 3_600_000});
  const {fetchImpl, calls} = fakeFetch(() => json({errors: [{message: 'Too many requests'}]}));
  const redis = fakeRedis();
  const check = createPlanCheck({config: configured, log: silentLog(), client: adminClient([{app: {id: APP}}]), redis,
    partner: createPartnerClient({config: configured, fetchImpl, moment: fakeMoment()})});
  const ctx = fakeContext();
  assert.deepEqual(await check.check(ctx, {via: 'return', priority: 'high'}), {checked: false, failure: 'rate_limited'});
  assert.deepEqual(await check.check(ctx, {via: 'return', priority: 'high'}), {checked: false, failure: 'checked_recently'}, 'the failed attempt holds the gap');
  assert.deepEqual([calls.length, ctx.calls.length], [1, 1], 'the second never went out, nor was noted');
  assert.equal(redis.held.get(keys.partnerAsked(configured, ctx.shop.id, 'return')), 60_000);
  await check.check(ctx, {via: 'confirm', priority: 'high'});
  assert.equal(calls.length, 2, 'another way of the same shop goes');
  await check.check(fakeContext(), {via: 'return', priority: 'high'});
  assert.equal(calls.length, 2, 'the same shop (id 7) by the same way - held, whatever context asks');
  await assert.rejects(check.check(ctx, {via: 'somehow', priority: 'medium'}), TypeError, 'a way with no gap is a mistake');
});

test('the check: every failure noted as its code in the order of its request, and the last copy holds - not configured, no number, no app id (the moment of the failure), the network (the moment the request went out)', async (t) => {
  const failures = [];
  const run = async (check, ctx) => {
    try {
      failures.push(await check.check(ctx, {via: 'open', priority: 'medium'}));
    } catch (error) {
      if (/ECONNREFUSED|connect/.test(String(error?.message))) return false;
      throw error;
    }
    return true;
  };
  const notConfigured = fakeContext();
  if (!(await run(createPlanCheck({config: bare, log: silentLog(), client: adminClient([]), redis: fakeRedis(), partner: createPartnerClient({config: bare})}), notConfigured))) return t.skip('MariaDB is not reachable');
  assert.deepEqual(notConfigured.calls, [['failure', 'not_configured', true]]);
  const noNumber = fakeContext({shopifyShopId: null});
  await run(createPlanCheck({config: configured, log: silentLog(), client: adminClient([{app: {id: APP}}]), redis: fakeRedis(), partner: createPartnerClient({config: configured, fetchImpl: fakeFetch(() => json({})).fetchImpl, moment: fakeMoment()})}), noNumber);
  assert.deepEqual(noNumber.calls, [['failure', 'no_shop_id', true]]);
  const noApp = fakeContext();
  await run(createPlanCheck({config: configured, log: silentLog(), client: {request: async () => { throw new Error('401'); }}, redis: fakeRedis(), partner: createPartnerClient({config: configured, moment: fakeMoment()})}), noApp);
  assert.deepEqual(noApp.calls, [['failure', 'no_app_id', true]]);
  const network = fakeContext();
  const sentAt = [];
  const noted = [];
  network.points.noteFailure = async (code, options) => { noted.push([code, options.requestedAt]); };
  await run(createPlanCheck({config: configured, log: silentLog(), client: adminClient([{app: {id: APP}}]), redis: fakeRedis(),
    partner: createPartnerClient({config: configured, moment: async () => { const at = new Date('2026-10-17T03:00:00.123Z'); sentAt.push(at); return at; },
      fetchImpl: async () => { throw new TypeError('fetch failed'); }})}), network);
  assert.deepEqual(noted, [['network', sentAt[0]]], 'the moment the request went out');
  assert.deepEqual(failures.map((result) => result.failure), ['not_configured', 'no_shop_id', 'no_app_id', 'network']);
  // Trouble of its own - the database - is logged, never thrown at what asked.
  const broken = {check: async () => { throw new Error('the database went away'); }};
  const ctx = fakeContext();
  assert.deepEqual(await checkPlanQuietly(broken, ctx, {via: 'confirm', priority: 'high'}), {checked: false, failure: 'error'});
  assert.equal(ctx.log.entries.at(-1).level, 'warn');
  assert.deepEqual(await checkPlanQuietly(null, ctx, {via: 'confirm'}), {checked: false, failure: 'no_plan_check'});
});
