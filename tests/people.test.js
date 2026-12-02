// The people of the shop (stage 6, step 2; D-112, D-114, D-115): registered by
// the online token exchange at most once an hour and on demand before a mass
// operation; what Shopify said saved as it may be - the address only when
// verified, the names and the locale for show only; a failed exchange fails
// nothing and leaves the person as last saved. On the real MariaDB (the
// shop's database sbe_t_971) and the real Redis, under the tests' prefix.

import test from 'node:test';
import assert from 'node:assert/strict';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createTenantContext} from '../src/core/db/tenant.js';
import {closeRedis, keys} from '../src/core/redis.js';
import {registerPerson, shopifyLevels, personLabel, exchangeTrouble, isRefused, REFUSED, SEEN_TTL_MS, FAILED_TTL_MS} from '../src/core/access/people.js';
import {sessionMiddleware} from '../src/http/middleware/session.js';
import {testConfig, silentLog} from './helpers/env.js';
import {shopRow} from './helpers/shop.js';
import {asAuth, asCoreRepo} from './helpers/fakes.js';
import {connectRedis, clearKeys} from './helpers/redis.js';

const config = testConfig();
const SHOP_ID = 971;
const DB = buildTenantDbName(config, SHOP_ID);
const SHOP_ROW = shopRow({id: SHOP_ID, shop_domain: 'people-test.myshopify.com'});
const SKIP = 'MariaDB or Redis is not reachable - start them with "docker compose up -d"';
const ADDRESS = 'ada@example.com';
const ADA = {id: 42, first_name: 'Ada', last_name: 'Lovelace', email: ADDRESS, email_verified: true, account_owner: true, locale: 'en-GB', collaborator: false};

let reachable = false;
let redis = null;
const db = () => getPool(config, 'default');
const ctxFor = (userId = '42', log = silentLog()) => createTenantContext(config, SHOP_ROW, {userId, log});

// Shopify's side of the exchange: who it says the person is, or a refusal.
// `probed` - what the probes answered (D-121), when the test gives it;
// `probes` - the probe each exchange was handed.
function exchanger({user = ADA, scope = 'write_products', fail = null, delayMs = 0, probed = undefined} = {}) {
  const calls = [];
  const probes = [];
  const auth = asAuth({
    exchangeOnline: async (shopId, shopDomain, sessionToken, options = {}) => {
      calls.push({shopId, shopDomain, sessionToken});
      probes.push(options.probe);
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (fail) throw fail;
      return {user, scope, expiresIn: 86399, ...(probed === undefined ? {} : {probed})};
    },
  });
  return {auth, calls, probes};
}

const register = (auth, {userId = '42', force = false, log = silentLog(), sessionToken = 'id-token-of-42'} = {}) =>
  registerPerson({config, ctx: ctxFor(userId, log), auth, redis, sessionToken, shopDomain: SHOP_ROW.shop_domain, log, force});

test.before(async () => {
  try {
    await db().raw('SELECT 1');
    redis = await connectRedis(config);
    reachable = Boolean(redis);
  } catch {
    reachable = false;
  }
  if (!reachable) return;
  await db().raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`);
  await provisionShopDatabase(config, SHOP_ID, {log: silentLog()});
});

test.beforeEach(async () => {
  if (!reachable) return;
  await ctxFor().repo.raw('people').del();
  await clearKeys(redis, `${config.redis.keyPrefix}person:*`);
  await clearKeys(redis, `${config.redis.keyPrefix}lock:person:*`);
});

test.after(async () => {
  if (reachable) {
    await db().raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`).catch(() => {});
    await clearKeys(redis, `${config.redis.keyPrefix}person:*`).catch(() => {});
    redis.disconnect();
  }
  await closeRedis();
  await closePools();
});

// ─── Without a database ───────────────────────────────────────────────────────

test('Shopify\'s scope as levels: write_X includes read_X, whether it comes alone or with read_X', () => {
  assert.deepEqual(shopifyLevels('write_products'), {products: 'read+write'});
  assert.deepEqual(shopifyLevels('read_products'), {products: 'read'});
  assert.deepEqual(shopifyLevels('read_products,write_products'), {products: 'read+write'});
  assert.deepEqual(shopifyLevels('write_products,read_products'), {products: 'read+write'});
  assert.deepEqual(shopifyLevels(' read_orders , write_products '), {orders: 'read', products: 'read+write'});
  assert.deepEqual(shopifyLevels(''), {});
  assert.deepEqual(shopifyLevels(null), {});
  assert.deepEqual(shopifyLevels('unauthenticated_read_product_listings,products'), {});
});

// The message of 07.10, 11:35: two people by one name are told apart by the
// address beside it, kept only when verified, else by the id.
test('two people by one name: the address beside the name, else the id', () => {
  assert.deepEqual(personLabel({user_id: '42', first_name: 'Ada', last_name: 'Lovelace', email: ADDRESS, name_shared: true}), {kind: 'name', text: 'Ada Lovelace', also: {kind: 'email', text: ADDRESS}});
  assert.deepEqual(personLabel({user_id: '43', first_name: 'Ada', last_name: 'Lovelace', email: null, name_shared: true}), {kind: 'name', text: 'Ada Lovelace', also: {kind: 'id', text: '43'}});
  assert.deepEqual(personLabel({user_id: '42', first_name: 'Ada', last_name: 'Lovelace', email: ADDRESS, name_shared: false}), {kind: 'name', text: 'Ada Lovelace'});
});

test('the people of a shop say which names more than one goes by - any case, spaces trimmed; nobody without a name', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const repo = ctxFor().repo;
  await repo.people.saveExchange('42', {firstName: 'Ada', lastName: 'Lovelace', email: ADDRESS, scope: 'write_products'});
  await repo.people.saveExchange('43', {firstName: ' ada ', lastName: 'LOVELACE', scope: 'write_products'});
  await repo.people.saveExchange('44', {firstName: 'Grace', lastName: 'Hopper', scope: 'write_products'});
  await repo.people.saveExchange('45', {scope: 'write_products'});
  await repo.people.saveExchange('46', {scope: 'write_products'});
  const all = Object.fromEntries((await repo.people.all()).map((person) => [person.user_id, person.name_shared]));
  assert.deepEqual(all, {42: true, 43: true, 44: false, 45: false, 46: false});
  const some = await repo.people.byIds(['42', '44']);
  assert.deepEqual([some.get('42').name_shared, some.get('44').name_shared], [true, false], 'byIds looks at everyone, not only the ids asked');
  assert.deepEqual(personLabel(some.get('42')).also, {kind: 'email', text: ADDRESS});
});

test('how a person is shown: the name; else the address, kept only when verified; else the id', () => {
  assert.deepEqual(personLabel({user_id: '42', first_name: 'Ada', last_name: 'Lovelace', email: ADDRESS}), {kind: 'name', text: 'Ada Lovelace'});
  assert.deepEqual(personLabel({user_id: '42', first_name: 'Ada', last_name: null}), {kind: 'name', text: 'Ada'});
  assert.deepEqual(personLabel({user_id: '42', first_name: '  ', last_name: '', email: ADDRESS}), {kind: 'email', text: ADDRESS});
  assert.deepEqual(personLabel({user_id: '42', first_name: null, last_name: null, email: null}), {kind: 'id', text: '42'});
});

// ─── The exchange, saved ──────────────────────────────────────────────────────

test('the first request of a person exchanges and saves what Shopify said: the address verified, names and locale for show, owner, scope', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const {auth, calls} = exchanger();
  assert.deepEqual(await register(auth), {exchanged: true});
  assert.deepEqual(calls, [{shopId: SHOP_ID, shopDomain: SHOP_ROW.shop_domain, sessionToken: 'id-token-of-42'}]);

  const person = await ctxFor().repo.people.byId('42');
  assert.equal(person.email, ADDRESS);
  assert.deepEqual([person.first_name, person.last_name, person.locale], ['Ada', 'Lovelace', 'en-GB']);
  assert.equal(person.account_owner, true);
  assert.equal(person.collaborator, false);
  assert.equal(person.shopify_scope, 'write_products');
  assert.ok(person.exchanged_at instanceof Date && person.first_seen_at instanceof Date && person.last_seen_at instanceof Date);
  const ttl = await redis.pttl(keys.personSeen(config, SHOP_ID, '42'));
  assert.ok(ttl > SEEN_TTL_MS - 60_000 && ttl <= SEEN_TTL_MS, `the mark lives an hour: ${ttl}`);
});

// D-121: the exchange is handed the probe - the person's own token on the
// requests we write with - and what it answered is saved, each probe in its
// column. A probe Shopify did not answer leaves the last verdict; an answer
// replaces it.
test('the probes of an exchange: the exchange is handed the probe; yes and no are saved, each in its column; not answered - the last verdicts stay; answered again - replaced', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const verdicts = (products, prices) => ({products: {verdict: products}, prices: {verdict: prices}});
  const bit = (value) => (value === null ? null : Number(value));
  const saved = async () => {
    const person = await ctxFor().repo.people.byId('42');
    return [bit(person.shopify_edits_products), bit(person.shopify_edits_prices), person.shopify_probed_at instanceof Date];
  };
  const first = exchanger({probed: verdicts('yes', 'no')});
  assert.deepEqual(await register(first.auth), {exchanged: true});
  assert.equal(typeof first.probes[0], 'function', 'the exchange is handed the probe');
  assert.deepEqual(await saved(), [1, 0, true]);
  // Shopify did not answer the probes, or the probe failed: the last verdicts stay.
  await register(exchanger({probed: verdicts('unavailable', 'unavailable')}).auth, {force: true});
  assert.deepEqual(await saved(), [1, 0, true]);
  await register(exchanger({probed: null}).auth, {force: true});
  assert.deepEqual(await saved(), [1, 0, true]);
  // Answered again: replaced.
  await register(exchanger({probed: verdicts('no', 'yes')}).auth, {force: true});
  assert.deepEqual(await saved(), [0, 1, true]);
});

test('within the hour a person is not exchanged for again; forced - before a mass operation - always, and the save moves on', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const {auth, calls} = exchanger();
  await register(auth);
  const first = await ctxFor().repo.people.byId('42');

  assert.deepEqual(await register(auth), {exchanged: false, reason: 'recent'});
  assert.equal(calls.length, 1);

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(await register(auth, {force: true}), {exchanged: true});
  assert.equal(calls.length, 2);
  const forced = await ctxFor().repo.people.byId('42');
  assert.ok(forced.exchanged_at > first.exchanged_at);
  assert.equal(forced.first_seen_at.getTime(), first.first_seen_at.getTime(), 'when they first came stays');

  // The hour over - the mark gone - the next request exchanges again.
  await redis.del(keys.personSeen(config, SHOP_ID, '42'));
  assert.deepEqual(await register(auth), {exchanged: true});
  assert.equal(calls.length, 3);
});

test('an address Shopify does not call verified is not kept; the rest is', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const {auth} = exchanger({user: {...ADA, email_verified: false}});
  await register(auth);
  const person = await ctxFor().repo.people.byId('42');
  assert.equal(person.email, null);
  assert.equal(person.first_name, 'Ada');
  assert.equal(person.account_owner, true);
});

// Shopify's answers that are not a token (D-117 item1).
const answered = (code) => Object.assign(new Error(`HTTP ${code}`), {name: 'HttpResponseError', response: {code}});
const noConnection = () => Object.assign(new TypeError('fetch failed'), {cause: {code: 'ECONNRESET'}});

test('what an exchange without a token is: no answer, a timeout, 5xx and 429 - Shopify not available; 400, 401, 403 and the rest of 4xx - a refusal', () => {
  for (const error of [noConnection(), new Error('The online exchange did not answer in time'), answered(500), answered(502), answered(503), answered(429)]) {
    assert.equal(exchangeTrouble(error), 'unavailable', error.message);
  }
  for (const code of [400, 401, 403, 404, 422]) assert.equal(exchangeTrouble(answered(code)), 'refused', String(code));
  assert.deepEqual([...REFUSED], ['exchange_refused', 'not_this_person', 'recent_refusal']);
});

// With a limit of its own: an exchange left without its timeout would hang it.
test('Shopify not available: nothing fails - the person stays as last saved, the next waits a minute, a warning without the token', {timeout: 30_000}, async (t) => {
  if (!reachable) return t.skip(SKIP);
  await register(exchanger({scope: 'write_products'}).auth);
  const saved = await ctxFor().repo.people.byId('42');

  for (const trouble of [answered(503), answered(429), noConnection()]) {
    await clearKeys(redis, `${config.redis.keyPrefix}person:*`);
    const log = silentLog();
    const {auth, calls} = exchanger({fail: trouble, scope: 'read_products'});
    const result = await register(auth, {log});
    assert.equal(result.reason, 'exchange_failed', trouble.message);
    assert.equal(isRefused(result), false);
    assert.equal(calls.length, 1);
    assert.deepEqual(await ctxFor().repo.people.byId('42'), saved, 'the last save stands');
    assert.equal(await redis.exists(keys.personSeen(config, SHOP_ID, '42')), 0);
    const left = await redis.pttl(keys.personFailed(config, SHOP_ID, '42'));
    assert.ok(left > 0 && left <= FAILED_TTL_MS, `the wait: ${left} ms`);
    assert.deepEqual(await register(auth), {exchanged: false, reason: 'recent_failure'});
    assert.equal(calls.length, 1, 'Shopify was not asked again within the minute');
    assert.equal((await register(auth, {force: true})).reason, 'exchange_failed', 'forced, it was');
    assert.equal(calls.length, 2);
    assert.ok(!JSON.stringify(log.entries).includes('id-token-of-42'));
  }

  // A Shopify that does not answer at all: the timeout, the same.
  await clearKeys(redis, `${config.redis.keyPrefix}person:*`);
  const hanging = asAuth({exchangeOnline: () => new Promise(() => {})});
  assert.equal((await registerPerson({config, ctx: ctxFor(), auth: hanging, redis, sessionToken: 't', shopDomain: SHOP_ROW.shop_domain, timeoutMs: 50})).reason, 'exchange_failed');
  assert.deepEqual(await ctxFor().repo.people.byId('42'), saved);

  // Shopify answers again: once the minute is over, the person is saved.
  await clearKeys(redis, `${config.redis.keyPrefix}person:*`);
  assert.deepEqual(await register(exchanger().auth), {exchanged: true});
});

test('Shopify refused - 400, 401, 403: a refusal, not a failure; refused for a minute, forced it asks again; a token given clears it', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await register(exchanger({scope: 'write_products'}).auth);
  const saved = await ctxFor().repo.people.byId('42');

  for (const code of [400, 401, 403]) {
    await clearKeys(redis, `${config.redis.keyPrefix}person:*`);
    const log = silentLog();
    const {auth, calls} = exchanger({fail: answered(code)});
    const result = await register(auth, {log});
    assert.deepEqual(result, {exchanged: false, reason: 'exchange_refused', status: code});
    assert.equal(isRefused(result), true);
    assert.deepEqual(await ctxFor().repo.people.byId('42'), saved, 'nothing saved over it');
    assert.equal(await redis.exists(keys.personFailed(config, SHOP_ID, '42')), 0, 'not a failure');
    assert.ok((await redis.pttl(keys.personRefused(config, SHOP_ID, '42'))) > 0);
    const again = await register(auth);
    assert.deepEqual(again, {exchanged: false, reason: 'recent_refusal'});
    assert.equal(isRefused(again), true, 'refused within the minute, without asking Shopify');
    assert.equal(calls.length, 1);
    assert.equal((await register(auth, {force: true})).reason, 'exchange_refused', 'forced, Shopify is asked again');
    assert.equal(calls.length, 2);
    assert.equal(log.entries.find((entry) => entry.level === 'warn').d.status, code);
  }

  // Shopify gives the token: the refusal of a minute ago is over.
  assert.deepEqual(await register(exchanger().auth, {force: true}), {exchanged: true});
  assert.equal(await redis.exists(keys.personRefused(config, SHOP_ID, '42')), 0);
  assert.equal((await register(exchanger({fail: answered(400)}).auth)).reason, 'recent', 'the hour of the exchange that worked');
});

test('an answer about another person saves nothing and is a refusal', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const {auth} = exchanger({user: {...ADA, id: 77}});
  const result = await register(auth);
  assert.deepEqual(result, {exchanged: false, reason: 'not_this_person'});
  assert.equal(isRefused(result), true);
  assert.equal(await ctxFor().repo.people.byId('42'), null);
  assert.equal(await ctxFor().repo.people.byId('77'), null);
  assert.equal(await redis.exists(keys.personRefused(config, SHOP_ID, '42')), 1);
});

test('the test subject of development is never exchanged for (D-117 item2)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const {auth, calls} = exchanger();
  const ctx = createTenantContext(config, SHOP_ROW, {userId: 'perf-script', testSubject: true, log: silentLog()});
  for (const force of [false, true]) {
    assert.deepEqual(await registerPerson({config, ctx, auth, redis, sessionToken: 't', shopDomain: SHOP_ROW.shop_domain, force}), {exchanged: false, reason: 'test_subject'});
  }
  assert.equal(calls.length, 0);
  assert.equal(await ctxFor().repo.people.byId('perf-script'), null);
});

test('the requests of a page at once make one exchange; nobody without a person or a token is exchanged for', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const {auth, calls} = exchanger({delayMs: 80});
  const answers = await Promise.all(Array.from({length: 4}, () => register(auth)));
  assert.equal(calls.length, 1);
  assert.equal(answers.filter((answer) => answer.exchanged).length, 1);
  assert.ok(answers.every((answer) => answer.exchanged || ['recent', 'concurrent'].includes(answer.reason)));

  assert.deepEqual(await registerPerson({config, ctx: ctxFor(null), auth, redis, sessionToken: 't', shopDomain: SHOP_ROW.shop_domain}), {exchanged: false, reason: 'no_person'});
  assert.deepEqual(await registerPerson({config, ctx: ctxFor('42'), auth, redis, sessionToken: null, shopDomain: SHOP_ROW.shop_domain, force: true}), {exchanged: false, reason: 'no_person'});
  assert.equal(calls.length, 1);
});

// ─── The middleware ───────────────────────────────────────────────────────────

function sessionFor(register, log = silentLog(), {sub = '42', cfg = config} = {}) {
  const auth = asAuth({
    verifySessionToken: async () => ({dest: `https://${SHOP_ROW.shop_domain}`, sub}),
    shopDomainFromPayload: () => SHOP_ROW.shop_domain,
  });
  const repo = asCoreRepo({findShopByDomain: async () => SHOP_ROW});
  return sessionMiddleware({config: cfg, auth, log, repo, register});
}

async function pass(middleware) {
  const req = {headers: {authorization: 'Bearer the-id-token'}, get: (name) => (name.toLowerCase() === 'authorization' ? 'Bearer the-id-token' : undefined)};
  const res = {statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; }};
  let nextCalled = false;
  await middleware(req, res, (error) => {
    if (error) throw error;
    nextCalled = true;
  });
  return {req, res, nextCalled};
}

test('the session middleware registers the person of every request, and a failing registration fails no request', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const seen = [];
  const {req, nextCalled} = await pass(sessionFor(async (request) => seen.push(request.ctx.userId)));
  assert.ok(nextCalled);
  assert.equal(req.ctx.userId, '42');
  assert.deepEqual(seen, ['42']);

  const log = silentLog();
  const failing = await pass(sessionFor(async () => { throw new Error('Redis is down'); }, log));
  assert.ok(failing.nextCalled, 'the request goes on');
  assert.equal(failing.res.statusCode, 200);
  assert.ok(log.entries.some((entry) => entry.level === 'warn'));

  const none = await pass(sessionFor(null));
  assert.ok(none.nextCalled, 'without a registrar nobody is registered and nothing breaks');
});

test('the session middleware: a person Shopify refused is marked refused, one it did not answer is not; the request goes on either way', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const refused = await pass(sessionFor(async () => ({exchanged: false, reason: 'exchange_refused', status: 403})));
  assert.ok(refused.nextCalled);
  assert.equal(refused.req.personRefused, true, 'the check of access refuses it');
  const within = await pass(sessionFor(async () => ({exchanged: false, reason: 'recent_refusal'})));
  assert.equal(within.req.personRefused, true);
  const unavailable = await pass(sessionFor(async () => ({exchanged: false, reason: 'exchange_failed', status: 503})));
  assert.equal(unavailable.req.personRefused, undefined, 'the rights last saved');
});

test('the session middleware: the scripts\' sub is the test subject in development only', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const dev = testConfig({NODE_ENV: 'development'});
  const inDev = await pass(sessionFor(null, silentLog(), {sub: 'perf-script', cfg: dev}));
  assert.equal(inDev.req.ctx.testSubject, true);
  assert.equal(inDev.req.ctx.userId, 'perf-script');
  for (const cfg of [config, testConfig({NODE_ENV: 'production'})]) {
    const elsewhere = await pass(sessionFor(null, silentLog(), {sub: 'perf-script', cfg}));
    assert.equal(elsewhere.req.ctx.testSubject, false, `${cfg.env}: a person, whom Shopify never registered`);
  }
  assert.equal((await pass(sessionFor(null, silentLog(), {sub: '42', cfg: dev}))).req.ctx.testSubject, false);
});
