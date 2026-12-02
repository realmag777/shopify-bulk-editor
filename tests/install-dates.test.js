// The install dates of D-053 and a token's expiry, on the real repository and
// the real MariaDB - and on its clock (D-050): each of these is written by one
// process and compared by another.
//
// tests/token-lifecycle.test.js drives installation through fakeRepo, which
// copies ensureShop and markShopActive by hand - and a hand copy is exactly
// where a test drifts from production (I-051). This file runs the real
// functions instead, on a throwaway copy of the sbe_core schema: the real
// sbe_core belongs to the running app, and no test writes to it.
//
// The copy is called sbe_t_994 because the application user may create only
// databases matching sbe\_t\_% (D-022); 995-999 are taken by other suites. It
// is built by the real core migrations and dropped afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';

import {getPool, closePools, quoteIdentifier, readServerClock} from '../src/core/db/pool.js';
import {migrateCore} from '../src/core/db/migrate.js';
import {
  ensureShop,
  markShopActive,
  markShopUninstalled,
  findShopById,
  saveShopToken,
  getShopToken,
  setShopCurrency,
  setShopifyShopId,
  shopNumberOf,
  markShopRedacted,
  noteIdTokenIssued,
} from '../src/core/db/core-repo.js';
import {reinstalledSinceUninstall} from '../src/workers/webhook.js';
import {testConfig, silentLog} from './helpers/env.js';

const CORE_COPY = 'sbe_t_994';
const config = testConfig({DB_CORE_NAME: CORE_COPY});
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

let reachable = false;

test.before(async () => {
  const pool = getPool(config, 'default');
  try {
    await pool.raw('SELECT 1');
    reachable = true;
  } catch {
    return;
  }

  // Past this point a failure is a real one, not a missing container.
  await pool.raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(CORE_COPY)}`);
  await pool.raw(
    `CREATE DATABASE ${quoteIdentifier(CORE_COPY)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
  );
  const report = await migrateCore(config, {log: silentLog()});
  if (report.error) throw report.error;
});

test.after(async () => {
  if (reachable) {
    await getPool(config, 'default')
      .raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(CORE_COPY)}`)
      .catch(() => {});
  }
  await closePools();
});

// The install dates are MariaDB's clock (D-050): web and worker may run on
// different machines, and the redact rule compares a date one of them wrote
// with a date the other wrote. Shown by reading the server's clock on either
// side of the insert.
test('a new shop gets both install dates from the database clock, in one reading', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const before = await readServerClock(config);
  const shop = await ensureShop(config, 'first.myshopify.com');
  const after = await readServerClock(config);

  assert.ok(shop.first_installed_at instanceof Date);
  assert.deepEqual(shop.installed_at, shop.first_installed_at, 'one statement, one NOW(3)');
  assert.ok(shop.first_installed_at >= before && shop.first_installed_at <= after);
  assert.equal(shop.uninstalled_at, null);
});

// The stage 1 reinstall, on the code that now runs it: uninstall, come back,
// activate. The redact rule must see the reinstall.
test('uninstall and reinstall: uninstalled_at is kept, installed_at moves past it, the first date stays', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const created = await ensureShop(config, 'reinstall.myshopify.com');
  await markShopActive(config, created.id, 'sbe_t_1', {newInstallation: true});
  const firstInstalledAt = (await findShopById(config, created.id)).first_installed_at;

  await markShopUninstalled(config, created.id);
  const uninstalled = await findShopById(config, created.id);
  assert.equal(uninstalled.status, 'uninstalled');
  assert.ok(uninstalled.uninstalled_at instanceof Date);

  // A reinstall a moment later - NOW(3) counts milliseconds: the revival,
  // then activation as a new installation, as installOrRefreshShop does it.
  await new Promise((resolve) => setTimeout(resolve, 5));
  const revived = await ensureShop(config, 'reinstall.myshopify.com');
  assert.equal(revived.status, 'installing');

  const stored = await findShopById(config, created.id);
  assert.deepEqual(stored.uninstalled_at, uninstalled.uninstalled_at, 'the reinstall cleared uninstalled_at');

  await markShopActive(config, created.id, 'sbe_t_1', {newInstallation: true});
  const active = await findShopById(config, created.id);

  assert.equal(active.status, 'active');
  assert.ok(active.installed_at > uninstalled.uninstalled_at, 'the new installation does not start after the uninstall');
  assert.deepEqual(active.uninstalled_at, uninstalled.uninstalled_at);
  assert.deepEqual(active.first_installed_at, firstInstalledAt);
  assert.equal(reinstalledSinceUninstall(active), true);
});

// A token's expiry is compared by a process other than the one that stored
// it, so the repository turns Shopify's lifetime into an expiry on the
// database's clock and hands that clock back with the row (D-050).
test('a token expiry is counted from the database clock, and read back with it', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const {id} = await ensureShop(config, 'token.myshopify.com');
  await saveShopToken(config, id, {
    accessTokenEnc: Buffer.from('a'),
    refreshTokenEnc: Buffer.from('r'),
    scopes: 'read_products',
    expiresInMs: 3_600_000,
    refreshTokenExpiresInMs: 90 * 24 * 3_600_000,
  });

  const row = await getShopToken(config, id);
  const left = row.expires_at.getTime() - row.db_now.getTime();

  assert.ok(row.db_now instanceof Date);
  assert.ok(left > 3_590_000 && left <= 3_600_000, `an hour from the database's now, got ${left} ms`);
  assert.ok(row.refresh_token_expires_at.getTime() - row.db_now.getTime() > 89 * 24 * 3_600_000);
});

// The return of a shop whose database a shop/redact erased (stage 7, step 3;
// R-94): the new database's generation moves in the very statement that makes
// it active - its points are told apart by it.
test('a return after redact: active, its database and the next generation in one statement', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const created = await ensureShop(config, 'revived.myshopify.com');
  await markShopActive(config, created.id, 'sbe_t_1', {newInstallation: true});
  assert.equal((await findShopById(config, created.id)).revived_count, 0);
  await markShopActive(config, created.id, 'sbe_t_1', {newInstallation: true, revived: true});
  const back = await findShopById(config, created.id);
  assert.deepEqual([back.status, back.db_name, back.revived_count], ['active', 'sbe_t_1', 1]);
  assert.ok(back.revived_at instanceof Date);
  await markShopActive(config, created.id, 'sbe_t_1');
  assert.equal((await findShopById(config, created.id)).revived_count, 1, 'only a return moves it');
});

test('activation without new dates leaves installed_at alone', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const created = await ensureShop(config, 'refresh.myshopify.com');
  const installedAt = (await findShopById(config, created.id)).installed_at;

  await markShopActive(config, created.id, 'sbe_t_1');

  assert.deepEqual((await findShopById(config, created.id)).installed_at, installedAt);
});

// ─── The shop's currency (D-060) ──────────────────────────────────────────────
//
// Here rather than in a file of its own: the row it lives in is the one this
// file already builds on the copy of sbe_core, and the real column is what is
// checked - VARCHAR(8), filled from Shopify's three-letter code.

test('the shop\'s currency is kept as Shopify gives it; anything else is refused', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const shop = await ensureShop(config, 'currency.myshopify.com');
  assert.equal(shop.currency, null, 'nobody has asked Shopify yet');

  await setShopCurrency(config, shop.id, 'PLN');
  assert.equal((await findShopById(config, shop.id)).currency, 'PLN');

  for (const bad of ['pln', 'EURO', '', null, 'E1R']) {
    await assert.rejects(setShopCurrency(config, shop.id, bad), TypeError, String(bad));
  }
  assert.equal((await findShopById(config, shop.id)).currency, 'PLN', 'a refused code changes nothing');
});

// Stage 7, step 4b (core/008; R-106 a, R-119 d): the shop's number in Shopify -
// N of gid://shopify/Shop/N - kept after app/uninstalled, cleared by
// shop/redact with the rest that identifies the shop (D-025).
test('the shop\'s number in Shopify: only N of gid://shopify/Shop/N; kept when the app is removed, gone with shop/redact', async (t) => {
  if (!reachable) return t.skip(SKIP);
  assert.deepEqual(['gid://shopify/Shop/548380009', 'gid://shopify/Shop/0', 'gid://partners/Shop/1234', 'gid://shopify/App/1', '548380009', null].map(shopNumberOf),
    ['548380009', null, null, null, null, null], 'a Partner API gid is not the Admin API\'s');
  const shop = await ensureShop(config, 'shop-number.myshopify.com');
  assert.equal(shop.shopify_shop_id, null, 'nobody has asked Shopify yet');
  await setShopifyShopId(config, shop.id, '548380009');
  for (const bad of ['gid://shopify/Shop/1', '0', '-5', '', null, 548380009]) {
    await assert.rejects(setShopifyShopId(config, shop.id, bad), TypeError, String(bad));
  }
  await markShopUninstalled(config, shop.id);
  assert.equal(String((await findShopById(config, shop.id)).shopify_shop_id), '548380009', 'removed - the number stays: the token is gone, the Partner API is still asked');
  await markShopRedacted(config, shop.id);
  const gone = await findShopById(config, shop.id);
  assert.deepEqual([gone.status, gone.shopify_shop_id, gone.currency], ['redacted', null, null]);
});

// ─── When the app was last opened (Q-025, option 2; D-086) ────────────────────
//
// The iat of the newest verified ID token: Shopify's clock, stored as given
// and never moved back - a token that reaches us late changes nothing.

test('the last open is kept as the token\'s iat and only moves forward', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const shop = await ensureShop(config, 'opened.myshopify.com');
  assert.equal(shop.last_id_token_iat, null, 'not opened yet');

  const first = new Date('2026-09-26T10:00:05.000Z');
  const later = new Date('2026-09-26T10:01:00.000Z');
  assert.equal(await noteIdTokenIssued(config, shop.id, first), 1);
  assert.equal((await findShopById(config, shop.id)).last_id_token_iat.toISOString(), first.toISOString());

  assert.equal(await noteIdTokenIssued(config, shop.id, later), 1);
  assert.equal(await noteIdTokenIssued(config, shop.id, first), 0, 'an older token changes nothing');
  assert.equal(await noteIdTokenIssued(config, shop.id, later), 0, 'nor does the same one again');
  assert.equal((await findShopById(config, shop.id)).last_id_token_iat.toISOString(), later.toISOString());

  for (const bad of [null, 'yesterday', new Date('x'), 1790000000]) {
    await assert.rejects(noteIdTokenIssued(config, shop.id, bad), TypeError, String(bad));
  }
});
