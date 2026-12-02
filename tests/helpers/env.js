// Shared test fixtures: a valid environment and the fakes that stand in for
// the database and the Shopify client.
//
// These are deliberately small and explicit rather than mock-library magic. A
// test that fails should point at the behaviour under test, not at a mock's
// configuration.

import {HttpResponseError, HttpThrottlingError, HttpInternalError} from '@shopify/shopify-api';

import {buildConfig} from '../../src/config.js';

// assert.throws and assert.rejects return undefined, so they cannot be used to
// inspect the error they caught. These return it.
export function caught(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return error;
  }
}

export async function caughtAsync(fn) {
  try {
    await fn();
    return null;
  } catch (error) {
    return error;
  }
}

// The tests' own copy of sbe_core (stage 7, step 3; R-76, R-82, R-92): made by
// tests/helpers/global-setup.js before every run, its name handed to the
// files in SBE_TEST_CORE. Never the live one: not sbe_core, not the
// DB_CORE_NAME .env gives - and the shops' own `sbe_t_<id>` say nothing, the
// live shop's database is one of them.
export const TEST_CORE_NAME = 'sbe_t_core';

export function testCoreName() {
  const name = process.env.SBE_TEST_CORE;
  if (!name) {
    throw new Error('No test copy of sbe_core: run the tests through `npm test`, or a file alone with '
      + '`node --test --test-global-setup=tests/helpers/global-setup.js <file>` (TROUBLESHOOTING, "Quick diagnostics")');
  }
  if (name === 'sbe_core' || name === process.env.DB_CORE_NAME) throw new Error('SBE_TEST_CORE names the live sbe_core');
  return name;
}

export function testEnv(overrides = {}) {
  return {
    NODE_ENV: 'test',
    PORT: '8150',
    LOG_LEVEL: 'error',
    SHOPIFY_API_KEY: 'test-client-id',
    SHOPIFY_API_SECRET: 'test-client-secret',
    APP_URL: 'https://example.test',
    SHOPIFY_API_VERSION: '2026-07',
    SHOPIFY_SCOPES: 'read_products,write_products',
    // Real connection settings, taken from the environment that config.js has
    // already loaded .env into. The tests that actually reach MariaDB and Redis
    // need the real credentials; the ones that do not simply ignore them. A
    // hardcoded placeholder here would make those tests skip for a reason that
    // has nothing to do with what they check.
    DB_HOST: process.env.DB_HOST ?? '127.0.0.1',
    DB_PORT: process.env.DB_PORT ?? '3320',
    DB_USER: process.env.DB_USER ?? 'sbe_app',
    DB_PASSWORD: process.env.DB_PASSWORD ?? '',
    DB_CORE_NAME: testCoreName(),
    DB_POOL_MIN: '1',
    DB_POOL_MAX: '4',
    REDIS_HOST: process.env.REDIS_HOST ?? '127.0.0.1',
    REDIS_PORT: process.env.REDIS_PORT ?? '6380',
    // The tests' own keys and queues: the Redis is the running app's, and a
    // job a test queues for real must never reach the live worker (D-064,
    // Q-034; one did, I-082).
    REDIS_PREFIX: 'sbe-test:',
    ENCRYPTION_KEY: Buffer.alloc(32, 5).toString('base64'),
    // Rights are not what most tests check: they run open, as the app did
    // before stage 6, and the tests of rights ask for enforce - the mode the
    // app runs in when nothing is set (tests/access-rights.test.js,
    // tests/access-routes.test.js, tests/config.test.js).
    ACCESS_RIGHTS: 'open',
    ...overrides,
  };
}

export function testConfig(overrides = {}) {
  return buildConfig(testEnv(overrides));
}

export function silentLog() {
  const entries = [];
  const log = {
    entries,
    debug: (m, d) => entries.push({level: 'debug', m, d}),
    info: (m, d) => entries.push({level: 'info', m, d}),
    warn: (m, d) => entries.push({level: 'warn', m, d}),
    error: (m, d) => entries.push({level: 'error', m, d}),
    child: () => log,
  };
  return log;
}

// In-memory stand-in for core-repo. Only the calls the auth module makes.
export function fakeRepo({shops = [], tokens = {}} = {}) {
  const state = {
    shops: new Map(shops.map((s) => [s.id, {...s}])),
    tokens: new Map(Object.entries(tokens).map(([k, v]) => [Number(k), {...v}])),
    saves: 0,
  };

  return {
    state,

    async findShopById(_config, shopId) {
      return state.shops.get(shopId) ?? null;
    },

    async findShopByDomain(_config, domain) {
      return [...state.shops.values()].find((s) => s.shop_domain === domain) ?? null;
    },

    // Like the real one, the row comes with the database's "now" (D-050): here
    // the fake database's clock is this process's.
    async getShopToken(_config, shopId) {
      const row = state.tokens.get(shopId);
      return row ? {...row, db_now: new Date()} : null;
    },

    // The real one turns the lifetimes into expiry times on the database's
    // clock; this fake's database clock is this process's.
    async saveShopToken(_config, shopId, row) {
      state.saves += 1;
      state.tokens.set(shopId, {
        shop_id: shopId,
        access_token_enc: row.accessTokenEnc,
        refresh_token_enc: row.refreshTokenEnc,
        scopes: row.scopes,
        expires_at: new Date(Date.now() + row.expiresInMs),
        refresh_token_expires_at: new Date(Date.now() + row.refreshTokenExpiresInMs),
      });
    },

    async setAuthState(_config, shopId, authState) {
      const shop = state.shops.get(shopId);
      if (shop) shop.auth_state = authState;
    },

    async ensureShop(_config, domain) {
      const found = [...state.shops.values()].find((s) => s.shop_domain === domain);
      if (found) {
        // Same revival rule as the real repository: a dead shop comes back,
        // and keeps the time of its last uninstall (D-053).
        if (found.status === 'uninstalled' || found.status === 'redacted') {
          Object.assign(found, {status: 'installing', auth_state: 'ok'});
        }
        return found;
      }
      const id = state.shops.size + 1;
      const now = new Date();
      const shop = {
        id,
        shop_domain: domain,
        status: 'installing',
        auth_state: 'ok',
        first_installed_at: now,
        installed_at: now,
      };
      state.shops.set(id, shop);
      return shop;
    },

    async markShopActive(_config, shopId, dbName, {newInstallation = false, revived = false} = {}) {
      const shop = state.shops.get(shopId);
      if (!shop) return;
      Object.assign(shop, {status: 'active', auth_state: 'ok', db_name: dbName});
      if (newInstallation) shop.installed_at = new Date();
      if (revived) {
        shop.revived_at = new Date();
        shop.revived_count = (shop.revived_count ?? 0) + 1;
      }
    },
  };
}

// How a refresh fails, the way the real library fails (@shopify/shopify-api
// 15.0.0, lib/auth/oauth/refresh-token.mjs and lib/clients/common.mjs): an
// answer from Shopify is an HttpResponseError carrying the status - 429 and
// 5xx as its retriable subclasses - and no answer at all is fetch's own
// TypeError, passed through as it is (Q-033: "fetch failed").
//   'refused'     - 401: the refresh token can no longer be used (S-51)
//   'bad_request' - 400 invalid_grant
//   'timeout'     - 408 (D-064: passing, as 429 and 5xx)
//   'throttled'   - 429
//   'server'      - 503
//   'network'     - no answer
export function refreshFailure(kind) {
  const answer = (code, statusText, body) => ({
    message: `Received an error response (${code} ${statusText}) from Shopify`,
    code,
    statusText,
    body,
    headers: {},
  });
  switch (kind) {
    case 'refused':
      return new HttpResponseError(answer(401, 'Unauthorized', {error: 'invalid_token'}));
    case 'bad_request':
      return new HttpResponseError(answer(400, 'Bad Request', {error: 'invalid_grant'}));
    case 'timeout':
      return new HttpResponseError(answer(408, 'Request Timeout', {}));
    case 'throttled':
      return new HttpThrottlingError({...answer(429, 'Too Many Requests', {}), retryAfter: 2});
    case 'server':
      return new HttpInternalError(answer(503, 'Service Unavailable', {}));
    case 'network':
      return new TypeError('fetch failed', {cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), {code: 'ENOTFOUND'})});
    default:
      throw new Error(`unknown refresh failure ${kind}`);
  }
}

// Stand-in for the Shopify client. `refreshCalls` is what the concurrency test
// actually asserts on. `refreshFails` is a kind for refreshFailure(), or true
// for Shopify's refusal; `state.refreshFails` can be changed between calls, as
// a network that comes back.
// An online exchange (stage 6) answers as Shopify's does through the library:
// the token, and onlineAccessInfo - the answer's other fields - with
// associated_user. `calls.exchanges` keeps the type each exchange asked for.
export const ONLINE_TOKEN_TYPE = 'urn:shopify:params:oauth:token-type:online-access-token';

export function fakeShopify({
  refreshDelayMs = 20,
  refreshFails = false,
  exchangeFails = false,
  expiresInSec = 3600,
  refreshExpiresInSec = 90 * 24 * 3600,
  nonExpiring = false,
  onlineUser = {id: 42, first_name: 'Ada', last_name: 'Lovelace', email: 'ada@example.com', email_verified: true, account_owner: true, locale: 'en', collaborator: false},
  onlineScope = 'read_products,write_products',
} = {}) {
  const calls = {refresh: 0, exchange: 0, decode: 0, exchanges: []};
  const state = {refreshFails};

  function session(prefix) {
    const base = {
      accessToken: `${prefix}_access_${calls.refresh + calls.exchange}`,
      scope: 'read_products,write_products',
    };
    if (nonExpiring) return base;
    return {
      ...base,
      refreshToken: `${prefix}_refresh_${calls.refresh + calls.exchange}`,
      expires: new Date(Date.now() + expiresInSec * 1000),
      refreshTokenExpires: new Date(Date.now() + refreshExpiresInSec * 1000),
    };
  }

  return {
    calls,
    state,
    session: {
      async decodeSessionToken(token) {
        calls.decode += 1;
        // The real library's message, token and all - so the classifier and the
        // token-stripping are exercised rather than a tidier invention.
        if (token === 'bad') {
          throw new Error(`Failed to parse session token '${token}': Invalid Compact JWS`);
        }
        return {
          dest: 'https://example.myshopify.com',
          iss: 'https://example.myshopify.com/admin',
          aud: 'test-client-id',
          sub: '42',
        };
      },
    },
    auth: {
      async refreshToken() {
        calls.refresh += 1;
        // A real refresh is an HTTPS round trip; the delay is what gives a
        // second concurrent caller time to arrive while the first holds the lock.
        await new Promise((r) => setTimeout(r, refreshDelayMs));
        if (state.refreshFails) throw refreshFailure(state.refreshFails === true ? 'refused' : state.refreshFails);
        return {session: session('refreshed')};
      },
      async tokenExchange({requestedTokenType = null} = {}) {
        calls.exchange += 1;
        calls.exchanges.push(requestedTokenType);
        await new Promise((r) => setTimeout(r, refreshDelayMs));
        if (exchangeFails) throw new Error('invalid_subject_token');
        if (requestedTokenType === ONLINE_TOKEN_TYPE) {
          return {
            session: {
              accessToken: `online_access_${calls.exchange}`,
              scope: 'read_products,write_products',
              isOnline: true,
              expires: new Date(Date.now() + 86399 * 1000),
              onlineAccessInfo: {expires_in: 86399, associated_user_scope: onlineScope, associated_user: onlineUser},
            },
          };
        }
        return {session: session('exchanged')};
      },
    },
  };
}
