// Provisioning against the real MariaDB from docker-compose.
//
// The central claim of D-022 is a claim about the SERVER's behaviour: a grant
// on `sbe\_t\_%` lets the application user create and drop databases whose
// names match, and nothing else. No fake can demonstrate that, so these tests
// talk to the database. When it is not up they skip with an explanation.
//
// Shop id 999 is used throughout and dropped afterwards. It is far above
// anything a real install would produce here, and the teardown runs even when
// an assertion fails.

import test from 'node:test';
import assert from 'node:assert/strict';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {
  provisionShopDatabase,
  dropShopDatabase,
  shopDatabaseExists,
  buildTenantDbName,
} from '../src/core/db/provision.js';
import path from 'node:path';

import {withMigrationConnection, loadMigrations, MIGRATIONS_DIR} from '../src/core/db/migrate.js';
import {testConfig, silentLog, caughtAsync} from './helpers/env.js';

const config = testConfig();
const log = silentLog();

const TEST_SHOP_ID = 999;
const TEST_DB = buildTenantDbName(config, TEST_SHOP_ID);

const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

async function databaseReachable() {
  try {
    await getPool(config, 'default').raw('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

let reachable = false;

test.before(async () => {
  reachable = await databaseReachable();
  if (reachable) {
    await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(TEST_DB)}`);
  }
});

test.after(async () => {
  if (reachable) {
    await getPool(config, 'default')
      .raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(TEST_DB)}`)
      .catch(() => {});
  }
  await closePools();
});

test('the application user has no global privileges', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const [rows] = await getPool(config, 'default').raw('SHOW GRANTS FOR CURRENT_USER()');
  const grants = rows.map((r) => Object.values(r)[0]);

  // The only global grant may be USAGE, which conveys nothing.
  const global = grants.filter((g) => g.includes('ON *.*'));
  assert.equal(global.length, 1, `unexpected global grants: ${global.join(' | ')}`);
  assert.ok(global[0].startsWith('GRANT USAGE '), global[0]);

  // MariaDB echoes a database grant with the LIKE wildcards escaped, so the
  // central database reads back as `sbe\_core` and the tenant pattern as
  // `sbe\_t\_%`. Match both spellings rather than assuming either.
  assert.ok(grants.some((g) => /sbe\\?_core/.test(g)), grants.join(' | '));
  assert.ok(grants.some((g) => /sbe\\?_t\\?_%/.test(g)), grants.join(' | '));
});

test('provisioning creates the database and every tenant table', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const {dbName} = await provisionShopDatabase(config, TEST_SHOP_ID, {log});
  assert.equal(dbName, TEST_DB);
  assert.equal(await shopDatabaseExists(config, TEST_SHOP_ID), true);

  const [tables] = await getPool(config, 'default').raw(
    'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?',
    [TEST_DB]
  );
  const names = tables.map((r) => r.TABLE_NAME).sort();

  assert.deepEqual(names, [
    'access_changes',
    'access_rights',
    'access_subjects',
    'batches',
    'changes',
    'discrepancies',
    'events',
    'lab_tool_changes',
    'lab_tools',
    'operation_draft_items',
    'operation_drafts',
    'options',
    'people',
    'points_ledger',
    'product_tombstones',
    'products',
    'schema_versions',
    'sync_state',
    'user_prefs',
    'variants',
  ]);
});

test('tenant tables are InnoDB and utf8mb4', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const [rows] = await getPool(config, 'default').raw(
    'SELECT TABLE_NAME, ENGINE, TABLE_COLLATION FROM information_schema.TABLES ' +
    'WHERE TABLE_SCHEMA = ?',
    [TEST_DB]
  );

  for (const row of rows) {
    assert.equal(row.ENGINE, 'InnoDB', `${row.TABLE_NAME} is not InnoDB`);
    assert.ok(row.TABLE_COLLATION.startsWith('utf8mb4'), `${row.TABLE_NAME}: ${row.TABLE_COLLATION}`);
  }
});

test('the tenant schema version is recorded', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const rows = await withMigrationConnection(config, TEST_DB, (conn) =>
    conn('schema_versions').select('component', 'version')
  );

  assert.ok(rows.some((r) => r.component === 'tenant' && r.version === 1));
});

// Re-opening the app, a retried install and a resumed job all land in
// provisioning. None of them may produce a second database or re-run a
// migration that is already applied.
test('provisioning twice is a no-op the second time', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const {results} = await provisionShopDatabase(config, TEST_SHOP_ID, {log});
  const tenant = results.find((r) => r.component === 'tenant');

  // Every shipped tenant migration is skipped and none is applied. Counted
  // from the directory rather than written down, so adding a migration does
  // not turn this test red for a reason that has nothing to do with it.
  const shipped = await loadMigrations(path.join(MIGRATIONS_DIR, 'tenant'));

  assert.deepEqual(tenant.applied, []);
  assert.equal(tenant.skipped, shipped.length);
  assert.equal(tenant.error, null);
});

// The D-022 claim, both halves.
test('the server refuses a database name outside the sbe_t_ pattern', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const error = await caughtAsync(() =>
    getPool(config, 'default').raw('CREATE DATABASE `sbe_forbidden_name`')
  );

  assert.ok(error, 'the server allowed a database outside the grant pattern');
  // 1044 is ER_DBACCESS_DENIED_ERROR: refused by the server, not by us.
  assert.ok(
    error.errno === 1044 || /Access denied/i.test(error.message),
    `unexpected error: ${error.message}`
  );
});

test('dropping removes the database and is safe to repeat', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await dropShopDatabase(config, TEST_SHOP_ID, {log});
  assert.equal(await shopDatabaseExists(config, TEST_SHOP_ID), false);

  // shop/redact can be delivered more than once.
  await dropShopDatabase(config, TEST_SHOP_ID, {log});
  assert.equal(await shopDatabaseExists(config, TEST_SHOP_ID), false);
});

// The name reaches raw SQL, so this is the last line of defence and it is
// checked before the server ever sees the statement.
test('a shop id that is not a positive integer never reaches SQL', async (t) => {
  if (!reachable) return t.skip(SKIP);

  for (const bad of ['1; DROP DATABASE sbe_core', '../../etc', -5, 0]) {
    await assert.rejects(
      () => provisionShopDatabase(config, bad, {log}),
      /positive integer/
    );
  }
});
