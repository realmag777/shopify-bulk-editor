// The token lifecycle required by DECISIONS D-033, requirement 6.
//
// These run against the real Redis from docker-compose, on purpose. The whole
// property under test - "two concurrent callers produce one refresh" - lives in
// the lock, and testing it against a fake lock would only prove the fake works.
// When Redis is not up the suite skips with an explanation.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createAuth,
  NeedsReauthError,
  TokenRefreshUnavailableError,
  refreshRefused,
  REFRESH_SKEW_MS,
} from '../src/connectors/shopify/auth.js';
import {createTokenCrypto} from '../src/core/crypto.js';
import {keys} from '../src/core/redis.js';
import {testConfig, silentLog, fakeRepo, fakeShopify, refreshFailure, caughtAsync, ONLINE_TOKEN_TYPE} from './helpers/env.js';
import {connectRedis, clearKeys, SKIP_MESSAGE} from './helpers/redis.js';
import {shopRow} from './helpers/shop.js';
import {reinstalledSinceUninstall} from '../src/workers/webhook.js';

const config = testConfig();
const tokenCrypto = createTokenCrypto(config.encryptionKey);

// A full sbe_core row (tests/helpers/shop.js): id 1, example.myshopify.com, active.
const SHOP = shopRow();

// `expiresInMs` is measured from now: negative or small means "needs a refresh".
function tokenRow({expiresInMs, refreshExpiresInMs = 90 * 24 * 3600 * 1000}) {
  return {
    shop_id: SHOP.id,
    access_token_enc: tokenCrypto.encrypt('stored_access_token'),
    refresh_token_enc: tokenCrypto.encrypt('stored_refresh_token'),
    scopes: 'read_products,write_products',
    expires_at: new Date(Date.now() + expiresInMs),
    refresh_token_expires_at: new Date(Date.now() + refreshExpiresInMs),
  };
}

function buildAuth(redis, {repo, shopify}) {
  return createAuth({config, log: silentLog(), shopify, redis, repo, tokenCrypto});
}

let redis = null;

test.before(async () => {
  redis = await connectRedis(config);
  if (redis) await clearKeys(redis, `${config.redis.keyPrefix}lock:token:*`);
});

test.after(async () => {
  if (redis) {
    await clearKeys(redis, `${config.redis.keyPrefix}lock:token:*`);
    await redis.quit();
  }
});

// expires_at is written by whichever process last exchanged or refreshed the
// token and read by any other, so freshness is judged on the database's clock,
// which comes with the row (D-050). Here the database stands in 2020 with an
// hour left on the token; by this process's clock it expired years ago.
test('freshness is judged by the database clock, not by this process', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const repo = fakeRepo({shops: [SHOP]});
  repo.getShopToken = async () => ({
    ...tokenRow({expiresInMs: 0}),
    expires_at: new Date('2020-01-01T01:00:00.000Z'),
    refresh_token_expires_at: new Date('2020-03-01T00:00:00.000Z'),
    db_now: new Date('2020-01-01T00:00:00.000Z'),
  });
  const shopify = fakeShopify();

  assert.equal(await buildAuth(redis, {repo, shopify}).getAccessToken(1), 'stored_access_token');
  assert.equal(shopify.calls.refresh, 0);
});

// What is stored is the lifetime Shopify gave, counted from the database's
// clock by the repository - not an expiry time computed on this process.
test('a refresh hands the repository lifetimes, not this process\'s expiry times', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const repo = fakeRepo({shops: [SHOP], tokens: {1: tokenRow({expiresInMs: -1000})}});
  const saved = [];
  const save = repo.saveShopToken;
  repo.saveShopToken = async (config, shopId, row) => {
    saved.push(row);
    return save(config, shopId, row);
  };

  await buildAuth(redis, {repo, shopify: fakeShopify()}).getAccessToken(1);

  assert.equal(saved.length, 1);
  assert.equal(saved[0].expiresAt, undefined);
  assert.ok(saved[0].expiresInMs > 3_590_000 && saved[0].expiresInMs <= 3_600_000);
  assert.ok(saved[0].refreshTokenExpiresInMs > 89 * 24 * 3_600_000);
});

test('a token with plenty of life left is returned without refreshing', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const repo = fakeRepo({
    shops: [SHOP],
    tokens: {1: tokenRow({expiresInMs: 60 * 60 * 1000})},
  });
  const shopify = fakeShopify();

  const auth = buildAuth(redis, {repo, shopify});

  assert.equal(await auth.getAccessToken(1), 'stored_access_token');
  assert.equal(shopify.calls.refresh, 0);
});

// The skew is the whole point: a token valid for another thirty seconds is not
// worth starting a bulk operation with.
test('a token inside the 5-minute skew is refreshed before it is handed out', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const repo = fakeRepo({
    shops: [SHOP],
    tokens: {1: tokenRow({expiresInMs: REFRESH_SKEW_MS - 30_000})},
  });
  const shopify = fakeShopify();

  const auth = buildAuth(redis, {repo, shopify});
  const token = await auth.getAccessToken(1);

  assert.equal(shopify.calls.refresh, 1);
  assert.notEqual(token, 'stored_access_token');
  assert.ok(token.startsWith('refreshed_access'));
});

// Requirement 6, first case. Each refresh retires the previous one, so a second
// concurrent refresh would leave one of the two callers holding a dead token.
test('two concurrent callers cause exactly one refresh', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const repo = fakeRepo({
    shops: [SHOP],
    tokens: {1: tokenRow({expiresInMs: -1000})},
  });
  const shopify = fakeShopify({refreshDelayMs: 150});

  const auth = buildAuth(redis, {repo, shopify});

  const [first, second] = await Promise.all([
    auth.getAccessToken(1),
    auth.getAccessToken(1),
  ]);

  assert.equal(shopify.calls.refresh, 1, 'refreshed more than once');
  assert.equal(repo.state.saves, 1, 'stored more than one token');
  // The waiter re-read the row rather than refreshing on top of it, so both
  // callers hold the same token.
  assert.equal(first, second);
});

test('five concurrent callers still cause exactly one refresh', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const repo = fakeRepo({
    shops: [SHOP],
    tokens: {1: tokenRow({expiresInMs: -1000})},
  });
  const shopify = fakeShopify({refreshDelayMs: 120});

  const auth = buildAuth(redis, {repo, shopify});

  const tokens = await Promise.all(
    Array.from({length: 5}, () => auth.getAccessToken(1))
  );

  assert.equal(shopify.calls.refresh, 1);
  assert.equal(new Set(tokens).size, 1);
});

// Requirement 3: the GraphQL client calls this after a 401, when the stored
// expiry still looks fine but Shopify has just said otherwise.
test('forceRefresh renews a token that still looks valid', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const repo = fakeRepo({
    shops: [SHOP],
    tokens: {1: tokenRow({expiresInMs: 60 * 60 * 1000})},
  });
  const shopify = fakeShopify();

  const auth = buildAuth(redis, {repo, shopify});
  const token = await auth.forceRefresh(1);

  assert.equal(shopify.calls.refresh, 1);
  assert.ok(token.startsWith('refreshed_access'));
});

// ─── The online exchange (stage 6, step 1; D-114) ─────────────────────────────

test('an online exchange asks for an online token, keeps the person and lets the token go: nothing stored', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const stored = tokenRow({expiresInMs: 60 * 60 * 1000});
  const repo = fakeRepo({shops: [SHOP], tokens: {1: stored}});
  const shopify = fakeShopify({onlineScope: 'read_products'});
  const auth = buildAuth(redis, {repo, shopify});

  const answer = await auth.exchangeOnline(1, SHOP.shop_domain, 'id-token-of-the-person');

  assert.deepEqual(shopify.calls.exchanges, [ONLINE_TOKEN_TYPE]);
  assert.equal(answer.user.id, 42);
  assert.equal(answer.user.account_owner, true);
  assert.equal(answer.scope, 'read_products');
  assert.equal(answer.expiresIn, 86399);
  assert.ok(!JSON.stringify(answer).includes('online_access'), 'the access token is not in the answer');
  assert.equal(repo.state.saves, 0, 'nothing is stored');
  assert.equal(repo.state.tokens.get(1).access_token_enc, stored.access_token_enc, 'the offline token is untouched');
  assert.equal(await redis.exists(keys.lockToken(config, 1)), 0, 'no token lock is left behind');
});

// The probe of the exchange (D-121): handed the online token once, right
// after the exchange, and waited for - its answer comes back as `probed`; the
// answer holds no token. A probe that throws costs the exchange nothing.
test('the edit probe (D-121): handed the online token once after the exchange, waited for; its answer comes back, the token does not', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);
  const repo = fakeRepo({shops: [SHOP], tokens: {1: tokenRow({expiresInMs: 60 * 60 * 1000})}});
  const calls = [];
  const probe = async (given) => {
    calls.push(given);
    return {products: {verdict: 'yes'}, prices: {verdict: 'no'}};
  };
  const auth = createAuth({config: testConfig({NODE_ENV: 'production'}), log: silentLog(), shopify: fakeShopify(), redis, repo, tokenCrypto});
  const answer = await auth.exchangeOnline(1, SHOP.shop_domain, 'id-token', {probe});
  assert.equal(answer.user.id, 42);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].shopDomain, SHOP.shop_domain);
  assert.match(calls[0].accessToken, /_access_/, 'the online token itself');
  assert.deepEqual(answer.probed, {products: {verdict: 'yes'}, prices: {verdict: 'no'}});
  assert.ok(!JSON.stringify(answer).includes('_access_'), 'not in the answer');

  const failing = await auth.exchangeOnline(1, SHOP.shop_domain, 'id-token', {probe: async () => { throw new Error('boom'); }});
  assert.equal(failing.user.id, 42);
  assert.equal(failing.probed, null, 'Shopify not asked: the last verdicts stay');
  assert.equal((await auth.exchangeOnline(1, SHOP.shop_domain, 'id-token')).probed, null, 'no probe given');
});

// The exchange takes no token lock: a refresh due at the same moment goes on and
// is not mistaken for one that waited behind somebody's failed refresh.
test('a refresh due while an online exchange runs still refreshes: the exchange holds no token lock', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const repo = fakeRepo({shops: [SHOP], tokens: {1: tokenRow({expiresInMs: -1000})}});
  const shopify = fakeShopify({refreshDelayMs: 40});
  const auth = buildAuth(redis, {repo, shopify});

  const [answer, token] = await Promise.all([auth.exchangeOnline(1, SHOP.shop_domain, 'id-token'), auth.getAccessToken(1)]);

  assert.equal(answer.user.id, 42);
  assert.ok(token.startsWith('refreshed_access'));
  assert.equal(shopify.calls.refresh, 1);
  assert.equal(shopify.calls.exchange, 1);
  assert.equal(repo.state.saves, 1, 'only the refreshed offline token is stored');
});

// Requirement 4, first case: Shopify refused (401, the refresh token can no
// longer be used - S-51).
test('a rejected refresh flags the shop needs_reauth', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const repo = fakeRepo({
    shops: [SHOP],
    tokens: {1: tokenRow({expiresInMs: -1000})},
  });
  const shopify = fakeShopify({refreshFails: true});

  const auth = buildAuth(redis, {repo, shopify});

  await assert.rejects(() => auth.getAccessToken(1), NeedsReauthError);
  assert.equal(repo.state.shops.get(1).auth_state, 'needs_reauth');
});

// ─── A refusal and passing trouble (Q-033, D-062) ─────────────────────────────
//
// Only Shopify's own refusal flags the shop: an answer with a 4xx status other
// than 429. Shopify's documentation calls 401 final and network errors,
// timeouts, 5xx and 429 transient, safe to retry with the same refresh token
// (S-51). A passing failure leaves auth_state alone and says so with its own
// error, and the job that asked is deferred and tried again (workers/sync.js).

test('what counts as Shopify refusing a refresh: a 4xx answer, 408 and 429 aside', () => {
  assert.equal(refreshRefused(refreshFailure('refused')), true, '401');
  assert.equal(refreshRefused(refreshFailure('bad_request')), true, '400 invalid_grant');
  assert.equal(refreshRefused(refreshFailure('timeout')), false, '408 (D-064)');
  assert.equal(refreshRefused(refreshFailure('throttled')), false, '429');
  assert.equal(refreshRefused(refreshFailure('server')), false, '503');
  assert.equal(refreshRefused(refreshFailure('network')), false, 'no answer');
  // Something shaped like an answer is not one: only the library's error counts.
  assert.equal(refreshRefused(Object.assign(new Error('x'), {response: {code: 401}})), false);
  assert.equal(refreshRefused(null), false);
});

test('Shopify refusing the refresh - 401 or 400 invalid_grant - flags the shop', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  for (const kind of ['refused', 'bad_request']) {
    const repo = fakeRepo({shops: [SHOP], tokens: {1: tokenRow({expiresInMs: -1000})}});
    const auth = buildAuth(redis, {repo, shopify: fakeShopify({refreshFails: kind})});

    const error = await caughtAsync(() => auth.getAccessToken(1));
    assert.ok(error instanceof NeedsReauthError, kind);
    assert.equal(repo.state.shops.get(1).auth_state, 'needs_reauth', kind);
  }
});

test('a refresh that met the network, a 408, a 429 or a 5xx leaves the shop as it was, and the next try refreshes', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  for (const kind of ['network', 'timeout', 'throttled', 'server']) {
    const repo = fakeRepo({shops: [SHOP], tokens: {1: tokenRow({expiresInMs: -1000})}});
    const shopify = fakeShopify({refreshFails: kind});
    const auth = buildAuth(redis, {repo, shopify});

    const error = await caughtAsync(() => auth.getAccessToken(1));
    assert.ok(error instanceof TokenRefreshUnavailableError, `${kind}: ${error?.name}`);
    assert.equal(error.shopId, 1);
    assert.equal(repo.state.shops.get(1).auth_state, 'ok', `${kind}: the shop is not flagged`);
    assert.equal(repo.state.saves, 0, `${kind}: nothing stored`);
    assert.equal(await redis.exists(keys.lockToken(config, 1)), 0, `${kind}: the lock is released`);

    // The network is back: the same refresh token works (S-51).
    shopify.state.refreshFails = false;
    const token = await auth.getAccessToken(1);
    assert.ok(token.startsWith('refreshed_access'), kind);
    assert.equal(shopify.calls.refresh, 2, kind);
  }
});

// A caller that waited for the lock does not refresh itself (requirement 2); it
// reads what the holder left. A holder that met passing trouble left the shop
// unflagged, and the waiter must not flag it in its stead - the path that
// would otherwise undo the whole rule.
test('a caller that waited for the lock follows the holder: passing trouble stays passing, a refusal stays a refusal', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  for (const [kind, expected, state] of [
    ['network', TokenRefreshUnavailableError, 'ok'],
    ['refused', NeedsReauthError, 'needs_reauth'],
  ]) {
    const repo = fakeRepo({shops: [SHOP], tokens: {1: tokenRow({expiresInMs: -1000})}});
    const shopify = fakeShopify({refreshFails: kind, refreshDelayMs: 150});
    const auth = buildAuth(redis, {repo, shopify});

    const errors = await Promise.all([
      caughtAsync(() => auth.getAccessToken(1)),
      caughtAsync(() => auth.getAccessToken(1)),
    ]);

    assert.equal(shopify.calls.refresh, 1, `${kind}: one refresh`);
    for (const error of errors) assert.ok(error instanceof expected, `${kind}: ${error?.name}`);
    assert.equal(repo.state.shops.get(1).auth_state, state, kind);
  }
});

// Decryption is our side: a stored refresh token we cannot read is not a
// passing failure, and retrying would only fail the same way. Opening the app
// stores a fresh token, so the shop is flagged, and Shopify is not called.
test('a stored refresh token that cannot be decrypted flags the shop without calling Shopify', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const repo = fakeRepo({
    shops: [SHOP],
    tokens: {1: {...tokenRow({expiresInMs: -1000}), refresh_token_enc: Buffer.from('not a ciphertext')}},
  });
  const shopify = fakeShopify();
  const auth = buildAuth(redis, {repo, shopify});

  await assert.rejects(() => auth.getAccessToken(1), NeedsReauthError);
  assert.equal(shopify.calls.refresh, 0);
  assert.equal(repo.state.shops.get(1).auth_state, 'needs_reauth');
});

// Requirement 4, second case. No point calling Shopify with a credential we
// already know is dead.
test('an expired refresh token flags needs_reauth without calling Shopify', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const repo = fakeRepo({
    shops: [SHOP],
    tokens: {1: tokenRow({expiresInMs: -1000, refreshExpiresInMs: -1000})},
  });
  const shopify = fakeShopify();

  const auth = buildAuth(redis, {repo, shopify});

  const error = await caughtAsync(() => auth.getAccessToken(1));
  assert.ok(error instanceof NeedsReauthError);
  assert.ok(error.reason.includes('refresh token has expired'));
  assert.equal(shopify.calls.refresh, 0);
  assert.equal(repo.state.shops.get(1).auth_state, 'needs_reauth');
});

test('a shop with no stored token at all is flagged rather than crashing', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const repo = fakeRepo({shops: [SHOP]});
  const auth = buildAuth(redis, {repo, shopify: fakeShopify()});

  await assert.rejects(() => auth.getAccessToken(1), NeedsReauthError);
  assert.equal(repo.state.shops.get(1).auth_state, 'needs_reauth');
});

// Storing a non-expiring token would put the shop on a credential that stops
// working for Admin API calls in January 2027, silently (DECISIONS S-05).
test('a non-expiring token from Shopify is refused, not stored', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const repo = fakeRepo({
    shops: [SHOP],
    tokens: {1: tokenRow({expiresInMs: -1000})},
  });
  const shopify = fakeShopify({nonExpiring: true});

  const auth = buildAuth(redis, {repo, shopify});

  await assert.rejects(() => auth.getAccessToken(1), /non-expiring/);
  assert.equal(repo.state.saves, 0);
});

test('the refreshed token is stored encrypted, never in clear text', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const repo = fakeRepo({
    shops: [SHOP],
    tokens: {1: tokenRow({expiresInMs: -1000})},
  });
  const shopify = fakeShopify();

  const auth = buildAuth(redis, {repo, shopify});
  const token = await auth.getAccessToken(1);

  const stored = repo.state.tokens.get(1);
  assert.ok(Buffer.isBuffer(stored.access_token_enc));
  assert.ok(!stored.access_token_enc.toString('latin1').includes(token));
  assert.equal(tokenCrypto.decrypt(stored.access_token_enc), token);
});

test('the lock is released after a refresh, including a failed one', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const repo = fakeRepo({
    shops: [SHOP],
    tokens: {1: tokenRow({expiresInMs: -1000})},
  });
  const auth = buildAuth(redis, {repo, shopify: fakeShopify({refreshFails: true})});

  await assert.rejects(() => auth.getAccessToken(1), NeedsReauthError);

  assert.equal(await redis.exists(keys.lockToken(config, 1)), 0);
});

// ─── Revival after redaction (Q-016) ──────────────────────────────────────────

// A redacted shop is allowed to come back: for an embedded app, opening it with
// a verified ID token IS the installation, and refusing would break a returning
// merchant. What it must not be is silent - a shop whose data we erased on a
// legal request has data again.
test('a shop revived from redacted is counted and timestamped', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const repo = fakeRepo({
    shops: [{...SHOP, status: 'redacted', db_name: null, auth_state: 'ok'}],
  });
  const log = silentLog();
  const opened = [];
  const auth = createAuth({
    config, log, shopify: fakeShopify(), redis, repo, tokenCrypto,
    // Provisioning talks to MariaDB; this test is about the bookkeeping.
    provision: async () => ({dbName: 'sbe_t_1'}),
    openPoints: async (_config, row) => { opened.push({status: row.status, db: row.db_name, generation: row.revived_count}); },
  });

  await auth.installOrRefreshShop({shopDomain: SHOP.shop_domain, sessionToken: 'good'});

  const shop = repo.state.shops.get(1);
  assert.equal(shop.revived_count, 1);
  assert.ok(shop.revived_at instanceof Date);
  assert.equal(shop.status, 'active');
  // The points of the new generation, opened from the row the move to active
  // left - active, its database, the generation moved (stage 7, step 3; R-94).
  assert.deepEqual(opened, [{status: 'active', db: 'sbe_t_1', generation: 1}]);

  assert.equal(
    log.entries.filter((e) => e.level === 'warn' && e.m.includes('revived after redaction')).length,
    1,
    'the revival was not logged as a warning'
  );
});

test('an ordinary reinstall from uninstalled is not counted as a revival', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const repo = fakeRepo({
    shops: [{...SHOP, status: 'uninstalled', auth_state: 'ok'}],
  });
  const log = silentLog();
  const auth = createAuth({
    config, log, shopify: fakeShopify(), redis, repo, tokenCrypto,
    provision: async () => ({dbName: 'sbe_t_1'}),
    openPoints: async () => {},
  });

  await auth.installOrRefreshShop({shopDomain: SHOP.shop_domain, sessionToken: 'good'});

  // As a real sbe_core row shows it: the column is there and still NULL. The
  // hand-written row this test used to start from had no such column, so it
  // asserted `undefined` - true of the stub, never of the database.
  const shop = repo.state.shops.get(1);
  assert.equal(shop.revived_count, 0);
  assert.equal(shop.revived_at, null);
});

// ─── Install dates (D-053) ────────────────────────────────────────────────────

// What the shop/redact rule reads is what this path leaves behind: a reinstall
// starts a new installation after the uninstall, and the uninstall is kept.
test('a reinstall from uninstalled starts a new installation and keeps the uninstall', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const uninstalledAt = new Date('2026-09-23T13:45:36.823Z');
  const repo = fakeRepo({
    shops: [{...SHOP, status: 'uninstalled', uninstalled_at: uninstalledAt}],
  });
  const auth = createAuth({
    config, log: silentLog(), shopify: fakeShopify(), redis, repo, tokenCrypto,
    provision: async () => ({dbName: 'sbe_t_1'}),
    openPoints: async () => {},
  });

  const before = Date.now();
  await auth.installOrRefreshShop({shopDomain: SHOP.shop_domain, sessionToken: 'good'});

  const shop = repo.state.shops.get(1);
  assert.equal(shop.status, 'active');
  assert.ok(shop.installed_at instanceof Date);
  assert.ok(shop.installed_at.getTime() >= before, 'installed_at did not move to the reinstall');
  assert.deepEqual(shop.uninstalled_at, uninstalledAt);
  assert.deepEqual(shop.first_installed_at, SHOP.first_installed_at);
  assert.equal(reinstalledSinceUninstall(shop), true);
});

// Reopening an active shop - here the needs_reauth repair - is not a new
// installation, so the redact rule's reference point stays where it was.
test('refreshing an active shop does not move installed_at', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const repo = fakeRepo({shops: [{...SHOP, auth_state: 'needs_reauth'}]});
  const shopify = fakeShopify();
  const opened = [];
  const auth = createAuth({
    config, log: silentLog(), shopify, redis, repo, tokenCrypto,
    provision: async () => ({dbName: 'sbe_t_1'}),
    openPoints: async (_config, row) => { opened.push(row.id); },
  });

  await auth.installOrRefreshShop({shopDomain: SHOP.shop_domain, sessionToken: 'good'});

  const shop = repo.state.shops.get(1);
  assert.deepEqual(opened, [], 'an active shop\'s points are opened by its first spend, not on every open');
  assert.equal(shopify.calls.exchange, 1, 'the repair path was not taken');
  assert.equal(shop.auth_state, 'ok');
  assert.deepEqual(shop.installed_at, SHOP.installed_at);
  assert.deepEqual(shop.first_installed_at, SHOP.first_installed_at);
});

// The row is created when installation starts; it becomes active after the
// token exchange and provisioning. first_installed_at keeps the first moment,
// installed_at the second - seconds apart on a real install.
test('a first install sets first_installed_at at the start and installed_at on activation', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const repo = fakeRepo();
  const opened = [];
  const auth = createAuth({
    config, log: silentLog(), shopify: fakeShopify(), redis, repo, tokenCrypto,
    provision: async () => ({dbName: 'sbe_t_1'}),
    openPoints: async (_config, row) => { opened.push(row.id); },
  });

  await auth.installOrRefreshShop({shopDomain: 'new-shop.myshopify.com', sessionToken: 'good'});

  const shop = repo.state.shops.get(1);
  assert.deepEqual(opened, [1], 'a first installation opens the shop\'s points (stage 7, step 3)');
  assert.equal(shop.status, 'active');
  assert.ok(shop.first_installed_at instanceof Date);
  assert.ok(shop.installed_at instanceof Date);
  assert.ok(shop.installed_at.getTime() >= shop.first_installed_at.getTime());
});

// The ID token path, verified by the same module (DECISIONS S-03).
test('a rejected ID token raises SessionTokenError', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const auth = buildAuth(redis, {repo: fakeRepo(), shopify: fakeShopify()});

  await assert.rejects(() => auth.verifySessionToken('bad'), /rejected: malformed/);
  await assert.rejects(() => auth.verifySessionToken(''), /rejected: missing/);
});

test('the shop domain comes from the dest claim', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const auth = buildAuth(redis, {repo: fakeRepo(), shopify: fakeShopify()});
  const payload = await auth.verifySessionToken('good');

  assert.equal(auth.shopDomainFromPayload(payload), 'example.myshopify.com');
  assert.throws(() => auth.shopDomainFromPayload({}), /no_dest_claim/);
  assert.throws(() => auth.shopDomainFromPayload({dest: 'not-a-url'}), /bad_dest_claim/);
});
