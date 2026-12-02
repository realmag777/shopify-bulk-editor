// Creating and destroying a shop's database.
//
// The database name is built from the numeric shops.id and nothing else. It is
// never assembled from a request parameter, a shop domain, or anything a
// merchant can influence (ARCHITECTURE, section 5). tenantDbName() is the only
// place that builds one, and buildTenantDbName() re-checks the shape even
// though the input is already an integer - a name reaches raw SQL, so the check
// is cheap insurance rather than a formality.
//
// The application database user has no global privileges. In MariaDB a grant on
// `sbe\_t\_%` also permits CREATE DATABASE and DROP DATABASE for names that
// match the pattern, which is exactly enough for this file and nothing more
// (DECISIONS D-022). A name outside the pattern is refused by the server, not
// by us - verified, and covered by a test.

import {getPool, quoteIdentifier} from './pool.js';
import {migrateTenantDatabase} from './migrate.js';

export function buildTenantDbName(config, shopId) {
  const id = Number(shopId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error(`Tenant database name needs a positive integer shop id, got "${shopId}"`);
  }
  return `${config.db.tenantPrefix}${id}`;
}

// Creates the database if it is absent, then brings it up to date: tenant
// migrations plus the migrations of every extension enabled for this shop.
//
// Safe to run twice. A reopened app, a retried install and a resumed job all
// land here, and none of them must produce a second database or a second run of
// an already-applied migration.
export async function provisionShopDatabase(config, shopId, {log} = {}) {
  const dbName = buildTenantDbName(config, shopId);
  const pool = getPool(config, 'default', {log});

  await pool.raw(
    `CREATE DATABASE IF NOT EXISTS ${quoteIdentifier(dbName)} ` +
    'CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci'
  );

  const results = await migrateTenantDatabase(config, dbName, {log});
  const failed = results.find((r) => r.error);

  if (failed) {
    // Leave the database in place. It is half-built, but dropping it would
    // destroy the evidence and, on a re-run, a partially migrated database
    // recovers while a missing one loses whatever was already there.
    throw new Error(
      `Provisioning ${dbName} failed on ${failed.component} migration ${failed.failedAt}: ` +
      failed.error.message
    );
  }

  log?.info('Shop database provisioned', {shopId, dbName});
  return {dbName, results};
}

// Drops a shop database. Called on shop/redact, never on app/uninstalled:
// uninstalling keeps the data so a returning merchant finds their history
// (ARCHITECTURE, section 9).
export async function dropShopDatabase(config, shopId, {log} = {}) {
  const dbName = buildTenantDbName(config, shopId);
  const pool = getPool(config, 'default', {log});

  await pool.raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(dbName)}`);

  log?.warn('Shop database dropped', {shopId, dbName});
  return {dbName};
}

export async function shopDatabaseExists(config, shopId) {
  const dbName = buildTenantDbName(config, shopId);
  const pool = getPool(config, 'default');

  const [rows] = await pool.raw(
    'SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?',
    [dbName]
  );

  return rows.length > 0;
}
