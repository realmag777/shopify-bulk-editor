// Access to the central database sbe_core.
//
// Every query goes through the one pool and names the central database with
// withSchema(), the same way tenant.js names a shop database. No module outside
// src/core/db/ touches knex (CLAUDE.md).
//
// The token rows are handled as opaque encrypted buffers here: this module
// stores and returns them, and only connectors/shopify/auth.js decrypts them.

import {getPool} from './pool.js';
import {shopsWithOpenReserves} from './points.js';
import {COMPLIANCE_TOPICS} from '../../connectors/shopify/webhooks.js';

function table(config, name) {
  return getPool(config, 'default').withSchema(config.db.coreName).table(name);
}

// The database's clock, inside the statement. Every timestamp here that one
// process writes and another compares is set this way - web and workers may
// run on different machines, and the database is the one clock they share
// (D-050). Sessions run in UTC (pool.js), so NOW(3) is UTC like the columns.
function dbClock(config) {
  return getPool(config, 'default').raw('NOW(3)');
}

// ─── shops ────────────────────────────────────────────────────────────────────

export async function findShopByDomain(config, shopDomain) {
  return table(config, 'shops').where({shop_domain: shopDomain}).first();
}

export async function findShopById(config, shopId) {
  return table(config, 'shops').where({id: shopId}).first();
}

// The shop of an event of the Partner API's feed, by its number in Shopify -
// N of gid://shopify/Shop/N (stage 7, step 4c; R-119 a). Not unique by the
// schema: the newest row first.
export async function findShopByShopifyId(config, shopifyShopId) {
  return table(config, 'shops').where({shopify_shop_id: shopifyShopId}).orderBy('id', 'desc').first();
}

// Creates the shop row, or returns the existing one.
//
// Installation is idempotent and runs under a Redis lock, but the unique index
// on shop_domain is the real guarantee: two processes that get past the lock
// still cannot produce two shops, and therefore cannot produce two databases.
// A redacted shop is revived rather than duplicated, so a returning merchant
// keeps their id and their tombstone becomes a live row again (D-025).
//
// The install dates (D-053): a new row gets first_installed_at, which never
// changes again, and installed_at, which installation moves on every
// transition to active - the first activation included, seconds after the
// row was created. A returning shop keeps uninstalled_at: the time of its last
// uninstall is what shop/redact is decided by.
export async function ensureShop(config, shopDomain) {
  const existing = await findShopByDomain(config, shopDomain);

  if (existing) {
    if (existing.status === 'uninstalled' || existing.status === 'redacted') {
      await table(config, 'shops').where({id: existing.id}).update({
        status: 'installing',
        auth_state: 'ok',
      });
      return {...existing, status: 'installing', auth_state: 'ok'};
    }
    return existing;
  }

  try {
    // One statement, so both are the same NOW(3).
    const [id] = await table(config, 'shops').insert({
      shop_domain: shopDomain,
      status: 'installing',
      db_host_key: 'default',
      first_installed_at: dbClock(config),
      installed_at: dbClock(config),
    });
    return await findShopById(config, id);
  } catch (error) {
    // Lost a race against another process; its row is the right one.
    if (error.code === 'ER_DUP_ENTRY') {
      return findShopByDomain(config, shopDomain);
    }
    throw error;
  }
}

// newInstallation: the shop is becoming active from another status, so a new
// installation starts now - installed_at moves; first_installed_at never does
// (D-053).
// `revived` - the shop comes back after shop/redact erased its database (Q-016):
// the new database's generation (revived_count) moves in this same statement,
// with the move to active and after provisioning, never before or after it
// (stage 7, step 3; R-31 c, R-94) - so no one ever sees the shop active with
// its old generation, nor active with no database yet. The points of a
// generation (points.js) are told apart by it.
export async function markShopActive(config, shopId, dbName, {newInstallation = false, revived = false} = {}) {
  await table(config, 'shops').where({id: shopId}).update({
    status: 'active',
    auth_state: 'ok',
    db_name: dbName,
    ...(newInstallation ? {installed_at: dbClock(config)} : {}),
    ...(revived ? {revived_at: dbClock(config), revived_count: getPool(config, 'default').raw('`revived_count` + 1')} : {}),
  });
}

// Q-025, option 2 (D-086): the iat of the newest ID token verified for the
// shop, written when the app is opened. Shopify's clock, compared only with
// Shopify's clock - an app/uninstalled's X-Shopify-Triggered-At (D-050) - and
// never moved back: an older token arriving late changes nothing.
export async function noteIdTokenIssued(config, shopId, issuedAt) {
  if (!(issuedAt instanceof Date) || Number.isNaN(issuedAt.getTime())) {
    throw new TypeError('noteIdTokenIssued needs the token\'s iat as a valid Date');
  }
  return table(config, 'shops')
    .where({id: shopId})
    .andWhere((query) => query.whereNull('last_id_token_iat').orWhere('last_id_token_iat', '<', issuedAt))
    .update({last_id_token_iat: issuedAt});
}

// uninstalled_at is the database's clock: the worker writes it here, the web
// writes installed_at, and shop/redact compares the two (D-053, D-050).
export async function markShopUninstalled(config, shopId) {
  await table(config, 'shops').where({id: shopId}).update({
    status: 'uninstalled',
    uninstalled_at: dbClock(config),
  });
  await deleteShopToken(config, shopId);
}

// shop/redact: the row stays as a tombstone so the 'redacted' status has
// somewhere to live and an audit trail survives, but everything identifying or
// usable is gone (D-025).
export async function markShopRedacted(config, shopId) {
  await table(config, 'shops').where({id: shopId}).update({
    status: 'redacted',
    db_name: null,
    shopify_plan: null,
    currency: null,
    // The shop's number in Shopify (stage 7, step 4b; R-119 d): a shop that
    // comes back gets it again with its currency.
    shopify_shop_id: null,
  });
}

export async function setAuthState(config, shopId, authState) {
  await table(config, 'shops').where({id: shopId}).update({auth_state: authState});
}

// The shop's currency as Shopify reports it (Shop.currencyCode, S-46): three
// capital letters, the currency of every price in the mirror. Shown with the
// prices of the product table (D-060). Anything else is refused - the column
// feeds Intl.NumberFormat on the page.
export async function setShopCurrency(config, shopId, currency) {
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
    throw new TypeError('setShopCurrency needs a three-letter currency code');
  }
  await table(config, 'shops').where({id: shopId}).update({currency});
}

// The shop's number in Shopify - N of the Admin API's shop { id },
// gid://shopify/Shop/N (stage 7, step 4b; R-106 a): the Partner API asks about
// the shop by it, and it outlives app/uninstalled, unlike the token. Written by
// the same request as the currency; shop/redact clears it.
export async function setShopifyShopId(config, shopId, shopifyShopId) {
  if (typeof shopifyShopId !== 'string' || !/^[1-9]\d{0,19}$/.test(shopifyShopId)) {
    throw new TypeError('setShopifyShopId needs the number of gid://shopify/Shop/N');
  }
  await table(config, 'shops').where({id: shopId}).update({shopify_shop_id: shopifyShopId});
}

// N of gid://shopify/Shop/N, or null for anything else.
export function shopNumberOf(gid) {
  const match = /^gid:\/\/shopify\/Shop\/([1-9]\d{0,19})$/.exec(String(gid ?? ''));
  return match ? match[1] : null;
}

// That a shop came back from `redacted` is recorded by markShopActive
// (`revived`, Q-016). Reviving is allowed - for an embedded app, opening it
// with a verified ID token is the installation, and refusing would break a
// returning merchant for no gain. What is not allowed is for it to happen
// silently: a shop whose data we erased on a legal request has data again, and
// that fact belongs somewhere durable. It lives in sbe_core, not in the shop
// database, so it outlives the next erasure.

// Whole rows (stage 7, step 3; R-31 b): a context built from one binds its
// points to the shop's generation (revived_count) and status, as the
// primitives check them - a row cut short would be another generation's.
export async function listActiveShops(config) {
  return table(config, 'shops')
    .where({status: 'active'})
    .whereNotNull('db_name')
    .select('*');
}

// The shops whose figures of points hold an open reserve - whole rows (stage
// 7, step 3; R-78): the write sweep settles them.
export async function listShopsWithOpenReserves(config) {
  return shopsWithOpenReserves(config);
}

// ─── shop_tokens ──────────────────────────────────────────────────────────────

// The row comes with db_now, the database's "now" as it was read. A token's
// expiry is judged by whichever process needs the token - not necessarily the
// one that stored it - so both sides of that comparison are the database's
// clock (D-050).
export async function getShopToken(config, shopId) {
  return table(config, 'shop_tokens')
    .where({shop_id: shopId})
    .first('*', getPool(config, 'default').raw('NOW(3) AS `db_now`'));
}

// One row per shop, replaced wholesale. Every refresh returns a new access
// token AND a new refresh token, and both have to be stored together or the
// next refresh presents a token Shopify has already retired (D-033).
//
// Takes the lifetimes Shopify gave, not expiry times: an expiry computed on
// the caller's clock and compared on another process's would mix two clocks.
// The expiry is the database's NOW(3) plus the lifetime (D-050).
export async function saveShopToken(config, shopId, {
  accessTokenEnc,
  refreshTokenEnc,
  scopes,
  expiresInMs,
  refreshTokenExpiresInMs,
}) {
  for (const [name, value] of [['expiresInMs', expiresInMs], ['refreshTokenExpiresInMs', refreshTokenExpiresInMs]]) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`saveShopToken: ${name} must be a positive number of milliseconds`);
    }
  }
  const fromNow = (ms) =>
    getPool(config, 'default').raw('NOW(3) + INTERVAL ? MICROSECOND', [Math.round(ms * 1000)]);

  await table(config, 'shop_tokens')
    .insert({
      shop_id: shopId,
      access_token_enc: accessTokenEnc,
      refresh_token_enc: refreshTokenEnc,
      scopes: scopes ?? '',
      expires_at: fromNow(expiresInMs),
      refresh_token_expires_at: fromNow(refreshTokenExpiresInMs),
    })
    .onConflict('shop_id')
    .merge([
      'access_token_enc',
      'refresh_token_enc',
      'scopes',
      'expires_at',
      'refresh_token_expires_at',
    ]);
}

export async function deleteShopToken(config, shopId) {
  await table(config, 'shop_tokens').where({shop_id: shopId}).del();
}

// ─── webhook_log ──────────────────────────────────────────────────────────────

// Records a delivery, or reports that it is a duplicate.
//
// webhook_id is X-Shopify-Webhook-Id: unique per delivery, identical on a
// redelivery of the same webhook, which is what makes it the deduplication key.
// event_id is X-Shopify-Event-Id, stored without a unique index because one
// merchant action produces the same event id across several deliveries (D-032).
//
// The unique index does the deduplicating, not a preceding SELECT: two workers
// handling the same redelivery at once would both pass a check-then-insert.
export async function recordWebhook(config, {webhookId, eventId, shopDomain, topic}) {
  try {
    const [id] = await table(config, 'webhook_log').insert({
      webhook_id: webhookId,
      event_id: eventId ?? null,
      shop_domain: shopDomain,
      topic,
      status: 'queued',
      // The web writes received_at, a worker writes processed_at and prunes by
      // received_at: different processes, so all three are the database's
      // clock (D-050). Explicit rather than left to the column default, so
      // the rule is visible where it is followed.
      received_at: dbClock(config),
    });
    return {id, duplicate: false};
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return {id: null, duplicate: true};
    }
    throw error;
  }
}

// Takes back a delivery recorded by recordWebhook whose job could not be
// queued (App Store check 28.10): kept, it would make Shopify's redelivery a
// "duplicate", and the event - shop/redact too - would be lost. By the row's
// own id, so a redelivery recorded meanwhile is never the one removed.
export async function forgetWebhook(config, id) {
  return table(config, 'webhook_log').where({id, status: 'queued'}).delete();
}

// Returns the number of rows updated. Callers that care - the redact handler
// does - can assert the journal entry was actually there to complete, rather
// than discovering later that it had been deleted underneath them (Q-017).
export async function finishWebhook(config, webhookId, status, error = null) {
  return table(config, 'webhook_log').where({webhook_id: webhookId}).update({
    status,
    error,
    processed_at: dbClock(config),
  });
}

// Tags a delivery as the fulfilment of a legal request. The tag is what keeps
// the row out of routine pruning and marks it as evidence rather than traffic.
export async function markComplianceRecord(config, webhookId, action) {
  return table(config, 'webhook_log')
    .where({webhook_id: webhookId})
    .update({compliance_action: action});
}

// `exceptWebhookId` is how the redact delivery survives the erasure it performs
// (Q-017). Without it the handler deleted its own journal row, leaving no
// record that the request had been honoured and losing deduplication for that
// delivery - a redelivery would have run the whole thing again.
export async function deleteWebhookLogForShop(config, shopDomain, {exceptWebhookId = null} = {}) {
  const query = table(config, 'webhook_log').where({shop_domain: shopDomain});
  if (exceptWebhookId !== null) query.whereNot({webhook_id: exceptWebhookId});
  return query.del();
}

// Two kinds of rows are exempt. Compliance records: evidence that a legal
// request was carried out, and evidence that expires on a timer is not
// evidence. And FAILED deliveries of the mandatory privacy topics: a legal
// request NOT yet carried out, which is the last thing to let expire (D-052).
//
// The query is built separately so it can be checked without running a
// DELETE against a real journal.
export function webhookLogPruneQuery(config, olderThanDays) {
  return table(config, 'webhook_log')
    // The cutoff on the database's clock, the one received_at is on (D-050).
    .whereRaw('`received_at` < NOW(3) - INTERVAL ? DAY', [olderThanDays])
    .whereNull('compliance_action')
    .whereNot((unresolved) => {
      unresolved.whereIn('topic', COMPLIANCE_TOPICS).andWhere('status', 'failed');
    });
}

// How long a delivery stays in the journal (DATA_MODEL; D-041).
export const WEBHOOK_LOG_KEPT_DAYS = 30;

// Runs on the hourly tick (workers/sync.js). The cutoff is computed by the
// database, not by the caller: received_at is the database's clock (D-050).
// Returns the number of rows removed.
export async function pruneWebhookLog(config, {olderThanDays = WEBHOOK_LOG_KEPT_DAYS} = {}) {
  return webhookLogPruneQuery(config, olderThanDays).del();
}
