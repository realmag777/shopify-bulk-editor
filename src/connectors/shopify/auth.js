// Shop authentication: ID token verification, token exchange, token lifecycle.
//
// This is the ONLY module that reads shop_tokens and decrypts an access token.
// Everything else asks getAccessToken(shopId) and gets a string back
// (DECISIONS D-033, requirement 1).
//
// Why the lifecycle is not trivial. We request expiring offline tokens, because
// public apps must use them for Admin API requests from 1 January 2027
// (DECISIONS S-05). An access token therefore lives about an hour and the
// refresh token about ninety days. A worker running overnight will hit 401
// unless something renews the token underneath it.
//
// Which renewal to use depends on whether a merchant is present:
//
//   merchant session available (a request from the admin) -> token exchange
//   no session (worker: sync, write, webhooks)            -> refresh grant
//
// The two must never run at the same time for one shop: each retires the
// other's result, so one of the two tokens you end up holding is already dead.
// Both therefore run under sbe:lock:token:<shop_id>. A process that does not
// get the lock does NOT queue a second refresh - it waits for the holder to
// finish and re-reads the row, which is why concurrent callers produce exactly
// one refresh (requirement 2, and the test that proves it).
//
// When renewal cannot work at all - the refresh token expired, Shopify refused
// the refresh, or a forced refresh still ended in 401 - the shop is flagged
// needs_reauth. The worker then defers that shop's jobs instead of failing
// them, and the next time a staff member opens the app a fresh token exchange
// clears the flag and the deferred work continues (requirement 4).
//
// A refresh that never got Shopify's refusal is not that. No answer at all -
// the network, DNS, a timeout - and Shopify's passing trouble, 429 and 5xx,
// are safe to retry with the same refresh token (S-51). Such a refresh leaves
// the shop alone and throws TokenRefreshUnavailableError, and the job that
// asked is deferred and tried again (D-062). Flagging it instead once kept a
// shop's sync waiting 13.5 hours for somebody to open the app (Q-033).

import {RequestedTokenType, HttpResponseError} from '@shopify/shopify-api';

import * as coreRepo from '../../core/db/core-repo.js';
import {createTokenCrypto} from '../../core/crypto.js';
import {getProducerClient, keys, withLock} from '../../core/redis.js';
import {provisionShopDatabase} from '../../core/db/provision.js';
import {ensurePoints} from '../../core/db/points.js';
import {
  REASON,
  CLOCK_REASONS,
  classifyTokenError,
  measureClockSkew,
} from './session-token.js';

// Renew this long before the stated expiry. A token that is technically valid
// for another thirty seconds is not worth starting a bulk operation with.
export const REFRESH_SKEW_MS = 5 * 60 * 1000;

// Generous: a token exchange is one HTTPS round trip, and the lock exists to
// serialise, not to time out.
const TOKEN_LOCK_TTL_MS = 30_000;
const TOKEN_LOCK_WAIT_MS = 30_000;

const INSTALL_LOCK_TTL_MS = 120_000;

export class NeedsReauthError extends Error {
  constructor(shopId, reason) {
    super(`Shop ${shopId} needs re-authentication: ${reason}`);
    this.name = 'NeedsReauthError';
    this.shopId = shopId;
    this.reason = reason;
  }
}

// A refresh that met passing trouble: the credential is fine as far as anyone
// knows, the token simply could not be renewed just now (D-062).
export class TokenRefreshUnavailableError extends Error {
  constructor(shopId, reason, options = undefined) {
    super(`Shop ${shopId} token could not be refreshed now: ${reason}`, options);
    this.name = 'TokenRefreshUnavailableError';
    this.shopId = shopId;
    this.reason = reason;
  }
}

// Whether Shopify itself refused a refresh: the library's answer error with a
// 4xx status other than 408 and 429. Shopify calls 401 final; a 400 is the
// request itself, and repeating it changes nothing. No answer at all, 408
// Request Timeout, 429 and 5xx are passing (S-51, D-064).
const PASSING_4XX = new Set([408, 429]);

export function refreshRefused(error) {
  if (!(error instanceof HttpResponseError)) return false;
  const status = error.response?.code;
  return Number.isInteger(status) && status >= 400 && status < 500 && !PASSING_4XX.has(status);
}

// What a failed refresh says in a log or a reason: the status and Shopify's
// error word, or the network's own code - never a body in full, never a token.
function refreshFailureText(error) {
  if (error instanceof HttpResponseError) {
    const word = typeof error.response?.body?.error === 'string' ? ` ${error.response.body.error}` : '';
    return `HTTP ${error.response?.code}${word}`;
  }
  const code = error?.cause?.code ? ` (${error.cause.code})` : '';
  return `${error?.message ?? 'unknown error'}${code}`;
}

// Carries a reason WORD, never the token and never the library's message -
// which embeds the whole token (see connectors/shopify/session-token.js).
export class SessionTokenError extends Error {
  constructor(reason, skewSeconds = null) {
    super(`Session token rejected: ${reason}`);
    this.name = 'SessionTokenError';
    this.reason = reason;
    this.skewSeconds = skewSeconds;
  }
}

// The `dest` claim is a URL; the shop domain is its hostname. Taking it from
// the verified token and never from a query parameter is what keeps a request
// from pointing us at someone else's shop.
export function shopDomainFromPayload(payload) {
  const dest = payload?.dest;
  if (typeof dest !== 'string' || dest.length === 0) {
    throw new SessionTokenError(REASON.NO_DEST_CLAIM);
  }
  try {
    return new URL(dest).hostname;
  } catch {
    // The claim value is not quoted into the error: it came out of a token and
    // reason words are what this error carries.
    throw new SessionTokenError(REASON.BAD_DEST_CLAIM);
  }
}

export function createAuth({
  config,
  log,
  shopify,
  redis = getProducerClient(config),
  repo = coreRepo,
  tokenCrypto = createTokenCrypto(config.encryptionKey),
  hooks = null,
  // Injected for the same reason the worker injects dropDatabase: this creates
  // a database and runs migrations, and a test about installation bookkeeping
  // should not need MariaDB to say what it has to say.
  provision = provisionShopDatabase,
  // Opens a shop's figures of points (stage 7, step 3) - injected as
  // provision is: it needs MariaDB.
  openPoints = ensurePoints,
  now = () => Date.now(),
}) {

  // ─── ID token ───────────────────────────────────────────────────────────────

  // Verifies signature and claims: exp in the future, nbf in the past, aud
  // equal to our client id, and iss/dest on the same host. The library does all
  // of it; we only translate a failure into one error type so the middleware
  // can answer 401 without inspecting library internals (DECISIONS S-03).
  async function verifySessionToken(token) {
    if (typeof token !== 'string' || token.length === 0) {
      throw new SessionTokenError(REASON.MISSING);
    }

    try {
      return await shopify.session.decodeSessionToken(token);
    } catch (error) {
      // The library's message contains the entire token. It is classified here
      // and then dropped; it never reaches a log or a response.
      const reason = classifyTokenError(error.message);
      const skewSeconds = CLOCK_REASONS.has(reason) ? measureClockSkew(token, now()) : null;

      throw new SessionTokenError(reason, skewSeconds);
    }
  }

  // ─── Storing what Shopify handed back ──────────────────────────────────────

  // A session without an expiry or a refresh token means we asked for, or were
  // given, a non-expiring token. Storing it would put the shop on a credential
  // that stops working for Admin API calls in January 2027, silently, so it is
  // refused here rather than discovered then.
  async function persistSession(shopId, session) {
    if (!session.expires || !session.refreshToken || !session.refreshTokenExpires) {
      throw new Error(
        `Shopify returned a non-expiring token for shop ${shopId}; ` +
        'expiring offline tokens are required (DECISIONS S-05)'
      );
    }

    // The library turned Shopify's lifetimes into dates with this process's
    // Date.now() a moment ago, so subtracting Date.now() gives back durations
    // on that one clock. The repository adds them to the database's clock,
    // which is what every later freshness check compares with (D-050).
    const nowMs = Date.now();
    await repo.saveShopToken(config, shopId, {
      accessTokenEnc: tokenCrypto.encrypt(session.accessToken),
      refreshTokenEnc: tokenCrypto.encrypt(session.refreshToken),
      scopes: session.scope ?? '',
      expiresInMs: new Date(session.expires).getTime() - nowMs,
      refreshTokenExpiresInMs: new Date(session.refreshTokenExpires).getTime() - nowMs,
    });

    return session.accessToken;
  }

  // Freshness on the database's clock: expires_at was stored as its NOW(3)
  // plus the lifetime, and the row carries its "now" as db_now. Another
  // process's clock never enters (D-050). A row without db_now did not come
  // from the repository, and deciding on it would be a guess.
  function dbNowOf(row) {
    const at = new Date(row.db_now).getTime();
    if (!Number.isFinite(at)) throw new Error('Token row without db_now: read it through getShopToken');
    return at;
  }

  function isFresh(row) {
    if (!row) return false;
    return new Date(row.expires_at).getTime() - dbNowOf(row) > REFRESH_SKEW_MS;
  }

  function refreshTokenUsable(row) {
    if (!row) return false;
    return new Date(row.refresh_token_expires_at).getTime() > dbNowOf(row);
  }

  async function markNeedsReauth(shopId, reason) {
    await repo.setAuthState(config, shopId, 'needs_reauth');
    log.warn('Shop flagged needs_reauth', {shopId, reason});
    return new NeedsReauthError(shopId, reason);
  }

  // ─── Refresh ────────────────────────────────────────────────────────────────

  // Renews the token under the shop's token lock.
  //
  // The re-read after acquiring the lock is not redundant. Between deciding the
  // token was stale and getting the lock, another process may have refreshed it
  // and released; without the re-read, every waiting caller would then refresh
  // again in turn, and each refresh retires the previous one.
  async function refreshUnderLock(shopId, {force = false} = {}) {
    const lockKey = keys.lockToken(config, shopId);

    const {result} = await withLock(
      redis,
      lockKey,
      TOKEN_LOCK_TTL_MS,
      async ({acquired}) => {
        const row = await repo.getShopToken(config, shopId);

        if (!acquired) {
          // Somebody else held the lock and has now released it. Whatever they
          // wrote is the current truth; we do not refresh on top of it.
          if (isFresh(row)) return tokenCrypto.decrypt(row.access_token_enc);

          // They left no usable token. If Shopify refused them, the shop is
          // flagged already; if they met passing trouble, it is not, and
          // flagging it here would undo exactly that rule (D-062).
          const current = await repo.findShopById(config, shopId);
          if (current?.auth_state === 'needs_reauth') {
            throw new NeedsReauthError(shopId, 'another process found the refresh refused');
          }
          throw new TokenRefreshUnavailableError(shopId, 'another process could not refresh the token');
        }

        if (!row) {
          throw await markNeedsReauth(shopId, 'no stored token');
        }
        if (!force && isFresh(row)) {
          // Refreshed while we waited to acquire. Nothing to do.
          return tokenCrypto.decrypt(row.access_token_enc);
        }
        if (!refreshTokenUsable(row)) {
          throw await markNeedsReauth(shopId, 'refresh token has expired');
        }

        const shop = await repo.findShopById(config, shopId);
        if (!shop) throw new Error(`Shop ${shopId} is not in sbe_core`);

        // Our side first, apart from Shopify's answer: a stored token we cannot
        // read fails the same way every time, and opening the app stores a
        // fresh one.
        let refreshToken;
        try {
          refreshToken = tokenCrypto.decrypt(row.refresh_token_enc);
        } catch {
          throw await markNeedsReauth(shopId, 'the stored refresh token cannot be decrypted');
        }

        let session;
        try {
          ({session} = await shopify.auth.refreshToken({shop: shop.shop_domain, refreshToken}));
        } catch (error) {
          const text = refreshFailureText(error);
          if (refreshRefused(error)) {
            throw await markNeedsReauth(shopId, `refresh was rejected: ${text}`);
          }
          log.warn('Token refresh failed and will be tried again', {shopId, reason: text});
          throw new TokenRefreshUnavailableError(shopId, text, {cause: error});
        }

        const accessToken = await persistSession(shopId, session);
        log.info('Access token refreshed', {shopId});
        return accessToken;
      },
      {onBusy: 'waitForRelease', waitMs: TOKEN_LOCK_WAIT_MS}
    );

    return result;
  }

  // ─── The one way to get a token ─────────────────────────────────────────────

  async function getAccessToken(shopId) {
    const row = await repo.getShopToken(config, shopId);

    if (!row) {
      throw await markNeedsReauth(shopId, 'no stored token');
    }
    if (isFresh(row)) {
      return tokenCrypto.decrypt(row.access_token_enc);
    }
    if (!refreshTokenUsable(row)) {
      throw await markNeedsReauth(shopId, 'refresh token has expired');
    }

    return refreshUnderLock(shopId);
  }

  // Used by the GraphQL client after a 401: renew even though the stored expiry
  // still looks fine, because Shopify has just told us it is not
  // (requirement 3). A second 401 after this is the client's cue to flag the
  // shop; that call is markNeedsReauth below.
  async function forceRefresh(shopId) {
    return refreshUnderLock(shopId, {force: true});
  }

  // ─── Token exchange ─────────────────────────────────────────────────────────

  // Exchanges an ID token for an access token, under the same lock as refresh.
  async function exchangeToken(shopId, shopDomain, sessionToken) {
    const {result} = await withLock(
      redis,
      keys.lockToken(config, shopId),
      TOKEN_LOCK_TTL_MS,
      async ({acquired}) => {
        if (!acquired) {
          const row = await repo.getShopToken(config, shopId);
          if (isFresh(row)) return tokenCrypto.decrypt(row.access_token_enc);
        }

        const {session} = await shopify.auth.tokenExchange({
          shop: shopDomain,
          sessionToken,
          requestedTokenType: RequestedTokenType.OfflineAccessToken,
          // Not optional for us: see the module header.
          expiring: true,
        });

        return persistSession(shopId, session);
      },
      {onBusy: 'waitForRelease', waitMs: TOKEN_LOCK_WAIT_MS}
    );

    return result;
  }

  // ─── Online token exchange (stage 6) ────────────────────────────────────────

  // Exchanges the ID token of the staff member making the request for an
  // online access token, and keeps nothing of the answer but what Shopify says
  // about the person: associated_user, associated_user_scope - the app's scopes
  // this person's permissions allow - and expires_in. The access token is
  // dropped here: not stored, not returned, not logged. Writes go through the
  // shop's offline token; the person is all that is wanted (D-114).
  //
  // Not under the shop's token lock. The online token is dropped, so no race
  // can leave us holding a dead one; and if the exchange retires the offline
  // refresh token, it does so whenever it runs, not only at the same moment as
  // a refresh - that is what stage 6, step 1 checks live. The lock would buy
  // nothing and cost a refresh: one that waited behind an exchange reads the
  // released lock with a stale token as somebody's failed refresh and gives up
  // (refreshUnderLock), as the test of this caught.
  //
  // `probe` (D-121; core/access/edit-probe.js): called with the online token
  // right after the exchange and waited for - the rights of the request that
  // asked, a confirmation say, stand on its answer. The token goes to that
  // call and nowhere else. Its answer comes back as `probed`; a probe that
  // threw is null - Shopify not asked, the person's last verdicts stay.
  async function exchangeOnline(shopId, shopDomain, sessionToken, {probe = null} = {}) {
    const {session} = await shopify.auth.tokenExchange({
      shop: shopDomain,
      sessionToken,
      requestedTokenType: RequestedTokenType.OnlineAccessToken,
    });
    const info = session?.onlineAccessInfo ?? {};
    let probed = null;
    if (typeof probe === 'function' && session?.accessToken) {
      try {
        probed = await probe({shopDomain, accessToken: session.accessToken});
      } catch (error) {
        log.warn('The edit probe failed', {shopId, kind: error?.name ?? null});
      }
    }
    return {
      user: info.associated_user ?? null,
      scope: info.associated_user_scope ?? null,
      expiresIn: info.expires_in ?? null,
      probed,
    };
  }

  // ─── Installation ───────────────────────────────────────────────────────────

  // Brings a shop into the system, or confirms it is already here.
  //
  // Runs on every app open, not only the first one, and must therefore be
  // idempotent: reopening the app must not create a second database or perform
  // a second token exchange. Three things enforce that - the install lock, the
  // unique index on shop_domain, and CREATE DATABASE IF NOT EXISTS - so the
  // guarantee does not rest on the lock alone.
  //
  // This is also the path that repairs a needs_reauth shop: a staff member
  // opening the app supplies a fresh ID token, which is exactly what exchange
  // needs, so access is restored without asking them to do anything.
  async function installOrRefreshShop({shopDomain, sessionToken}) {
    const {result} = await withLock(
      redis,
      keys.lockInstall(config, shopDomain),
      INSTALL_LOCK_TTL_MS,
      async () => {
        // Read before ensureShop, which is what changes the status: this is the
        // only chance to see what the shop was. A shop coming back from
        // `redacted` is the case Q-016 is about.
        const before = await repo.findShopByDomain(config, shopDomain);
        const wasRedacted = before?.status === 'redacted';

        const shop = await repo.ensureShop(config, shopDomain);

        const existing = await repo.getShopToken(config, shop.id);
        const needsToken = !isFresh(existing) || shop.auth_state === 'needs_reauth';

        if (needsToken) {
          await exchangeToken(shop.id, shopDomain, sessionToken);
        }

        // Provisioning is safe to repeat and also applies any migrations added
        // since the database was created.
        const {dbName} = await provision(config, shop.id, {log});

        const wasNotActive = shop.status !== 'active';
        // The start of the current installation moves on every return to
        // active; first_installed_at never moves. The repository stamps it with
        // the database's clock, as it does uninstalled_at: shop/redact compares
        // the two, and web and worker may be different machines (D-053, D-050).
        //
        // A shop whose data we erased on a legal request now has data again.
        // That is permitted - for an embedded app, opening it with a verified
        // ID token IS the installation, and refusing would break a returning
        // merchant - but it must not be silent (Q-016). The new database's
        // generation moves in the same statement as the move to active, after
        // provisioning (stage 7, step 3; R-94): never a shop active with the
        // old generation, nor active with no database.
        await repo.markShopActive(config, shop.id, dbName, {newInstallation: wasNotActive, revived: wasRedacted});
        if (wasRedacted) {
          log.warn('Shop revived after redaction: a new database was provisioned', {
            shopId: shop.id,
            shop: shopDomain,
          });
        }

        const fresh = await repo.findShopById(config, shop.id);

        // Its figures of points, opened if it has none (stage 7, step 3): a
        // return keeps them (D-090 item 6). Not a reason to refuse the opening of
        // the app: the first preview or spend opens them too.
        if (wasNotActive) {
          await openPoints(config, fresh).catch((error) => {
            log.warn('Points of the shop not opened on its installation: the first spend opens them', {shopId: shop.id, code: error?.code ?? null});
          });
        }

        if (wasNotActive) {
          // The previous status travels with the event. A shop coming back
          // from `uninstalled` kept its database, and the mirror in it is as
          // old as the gap - nobody sent us the product events that happened
          // while the app was gone, and nobody will (D-047, S-31). The core
          // listener in workers/sync.js is what turns that into a full sync.
          await hooks?.doAction(
            'shop.installed',
            {shop: fresh},
            {previousStatus: before?.status ?? null, revived: wasRedacted}
          );
        }

        return fresh;
      },
      {onBusy: 'waitForRelease', waitMs: INSTALL_LOCK_TTL_MS}
    );

    // A waiter reaches here after the installer finished; re-read so it sees
    // the finished row rather than its own stale copy.
    return result ?? repo.findShopByDomain(config, shopDomain);
  }

  return {
    verifySessionToken,
    shopDomainFromPayload,
    getAccessToken,
    forceRefresh,
    exchangeToken,
    exchangeOnline,
    installOrRefreshShop,
    markNeedsReauth: (shopId, reason) => markNeedsReauth(shopId, reason),
    clearNeedsReauth: (shopId) => repo.setAuthState(config, shopId, 'ok'),
    // Exposed for tests and diagnostics; not a way around getAccessToken.
    _internals: {isFresh, refreshTokenUsable, persistSession},
  };
}

let instance = null;

export function getAuth(config, log, shopify, extra = {}) {
  if (instance === null) {
    instance = createAuth({config, log, shopify, ...extra});
  }
  return instance;
}

export function resetAuth() {
  instance = null;
}
