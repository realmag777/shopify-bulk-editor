import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, writeFile, mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {
  loadMigrations,
  isImplicitlyEnabled,
  loadExtensionManifests,
  MIGRATIONS_DIR,
} from '../src/core/db/migrate.js';
import {buildTenantDbName} from '../src/core/db/provision.js';
import {quoteIdentifier} from '../src/core/db/pool.js';
import {testConfig} from './helpers/env.js';

const config = testConfig();

async function tempDir() {
  return mkdtemp(path.join(tmpdir(), 'sbe-migrations-'));
}

test('migrations are ordered by version, not by filename', async () => {
  const dir = await tempDir();
  // Lexicographic order would put 010 before 002.
  for (const name of ['010_third.sql', '002_second.sql', '001_first.sql']) {
    await writeFile(path.join(dir, name), '-- noop');
  }

  const migrations = await loadMigrations(dir);

  assert.deepEqual(migrations.map((m) => m.version), [1, 2, 10]);
  assert.deepEqual(migrations.map((m) => m.name), ['first', 'second', 'third']);
});

test('files that are not NNN_name.sql are ignored', async () => {
  const dir = await tempDir();
  await writeFile(path.join(dir, '001_real.sql'), '-- noop');
  await writeFile(path.join(dir, 'README.md'), 'not a migration');
  await writeFile(path.join(dir, 'schema.sql'), '-- no version prefix');
  await writeFile(path.join(dir, '002_draft.sql.bak'), '-- backup');

  const migrations = await loadMigrations(dir);
  assert.equal(migrations.length, 1);
});

// Two files claiming the same version would apply in an order nobody chose, and
// only one of them would be recorded.
test('a duplicate version is a hard error', async () => {
  const dir = await tempDir();
  await writeFile(path.join(dir, '001_a.sql'), '-- noop');
  await writeFile(path.join(dir, '001_b.sql'), '-- noop');

  await assert.rejects(() => loadMigrations(dir), /Duplicate migration version 1/);
});

test('a missing directory yields no migrations rather than throwing', async () => {
  assert.deepEqual(await loadMigrations('/definitely/not/here'), []);
});

test('the shipped core and tenant migrations load', async () => {
  const core = await loadMigrations(path.join(MIGRATIONS_DIR, 'core'));
  const tenant = await loadMigrations(path.join(MIGRATIONS_DIR, 'tenant'));

  assert.ok(core.length >= 1);
  assert.ok(tenant.length >= 1);
  assert.equal(core[0].version, 1);
  assert.equal(tenant[0].version, 1);
});

// D-026: a dev_only extension is on everywhere in development and nowhere in
// production, whatever a stale options row says.
test('implicit enablement follows core and dev_only', () => {
  const dev = testConfig({NODE_ENV: 'development'});
  const prod = testConfig({NODE_ENV: 'production'});

  assert.equal(isImplicitlyEnabled({core: true}, prod), true);
  assert.equal(isImplicitlyEnabled({core: true}, dev), true);

  assert.equal(isImplicitlyEnabled({dev_only: true}, dev), true);
  assert.equal(isImplicitlyEnabled({dev_only: true}, prod), false);

  assert.equal(isImplicitlyEnabled({core: false}, dev), false);
  assert.equal(isImplicitlyEnabled({}, dev), false);
});

test('extension manifests are read from the ext directory', async () => {
  const dir = await tempDir();
  await mkdir(path.join(dir, 'diagnostics'));
  await writeFile(
    path.join(dir, 'diagnostics', 'manifest.json'),
    JSON.stringify({slug: 'diagnostics', name: 'Diagnostics', dev_only: true})
  );
  // A directory with no manifest is not an extension.
  await mkdir(path.join(dir, 'not-an-extension'));

  const manifests = await loadExtensionManifests(dir);

  assert.equal(manifests.length, 1);
  assert.equal(manifests[0].slug, 'diagnostics');
  assert.ok(manifests[0].migrationsDir.endsWith(path.join('diagnostics', 'migrations')));
});

test('a broken manifest names the file it could not read', async () => {
  const dir = await tempDir();
  await mkdir(path.join(dir, 'broken'));
  await writeFile(path.join(dir, 'broken', 'manifest.json'), '{not json');

  await assert.rejects(() => loadExtensionManifests(dir), /manifest\.json/);
});

// Reading JSON columns - one helper, text in - is held in tests/json-columns.test.js (I-086).

// The tenant database name reaches raw SQL, so its shape is checked even though
// the input is supposed to be an integer already.
test('tenant database names are built only from a positive integer id', () => {
  assert.equal(buildTenantDbName(config, 1), 'sbe_t_1');
  assert.equal(buildTenantDbName(config, 999), 'sbe_t_999');

  for (const bad of [0, -1, 1.5, 'abc', '1; DROP DATABASE sbe_core', null, undefined]) {
    assert.throws(() => buildTenantDbName(config, bad), /positive integer/);
  }
});

test('identifier quoting refuses anything that is not a plain identifier', () => {
  assert.equal(quoteIdentifier('sbe_t_42'), '`sbe_t_42`');

  for (const bad of ['sbe_t_42`; DROP DATABASE x; --', 'name with space', 'a-b', '']) {
    assert.throws(() => quoteIdentifier(bad), /unsafe SQL identifier/);
  }
});
