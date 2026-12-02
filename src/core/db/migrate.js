// Migration runner.
//
// Three components live side by side, each with its own version counter kept in
// a schema_versions table inside the database it applies to:
//
//   core        -> migrations/core/NNN_name.sql        -> sbe_core
//   tenant      -> migrations/tenant/NNN_name.sql      -> every sbe_t_<id>
//   ext:<slug>  -> ext/<slug>/migrations/NNN_name.sql  -> shops where enabled
//
// Design notes that are not obvious from the code:
//
// * Each target database gets its own short-lived connection with `database`
//   set and multipleStatements on. The main pool has neither, by design
//   (SOURCES, section 1), and a pooled connection would make `USE` leak into
//   whatever runs next on it.
//
// * A failure on one shop does not stop the others. Shop databases are
//   independent, and stopping at the first bad one would leave every later shop
//   unmigrated for no reason. The run ends with a report and a non-zero exit.
//
// * There is no down migration and no rollback. DDL in MariaDB commits
//   implicitly, so a half-applied file cannot be undone; instead every file is
//   written to be safe to run again (IF NOT EXISTS and friends), and a repeat
//   run picks up where the failure left off (ARCHITECTURE, section 5).
//
// * Extension migrations follow enablement: a shop that has the extension
//   switched on gets them, a shop that does not, does not. Extensions with
//   core: true - and, in development, dev_only: true - count as enabled
//   everywhere (D-026, D-027).

import {readdir, readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import knex from 'knex';

import {getConfig} from '../../config.js';
import {getLogger} from '../log.js';
import {quoteIdentifier} from './pool.js';
import {readJson} from './json.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(HERE, '..', '..', '..');
export const MIGRATIONS_DIR = path.join(PROJECT_ROOT, 'migrations');
export const EXT_DIR = path.join(PROJECT_ROOT, 'ext');

const SCHEMA_VERSIONS_DDL = `
CREATE TABLE IF NOT EXISTS \`schema_versions\` (
  \`component\`  VARCHAR(64) NOT NULL,
  \`version\`    INT NOT NULL,
  \`applied_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (\`component\`, \`version\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
`;

// ─── Reading migration files ──────────────────────────────────────────────────

// Files are NNN_name.sql; NNN is the version and orders the run.
export async function loadMigrations(dir) {
  if (!existsSync(dir)) return [];

  const entries = await readdir(dir);
  const migrations = [];

  for (const entry of entries) {
    const match = /^(\d+)_(.+)\.sql$/.exec(entry);
    if (!match) continue;
    migrations.push({
      version: Number(match[1]),
      name: match[2],
      file: path.join(dir, entry),
    });
  }

  migrations.sort((a, b) => a.version - b.version);

  const seen = new Set();
  for (const m of migrations) {
    if (seen.has(m.version)) {
      throw new Error(`Duplicate migration version ${m.version} in ${dir}`);
    }
    seen.add(m.version);
  }

  return migrations;
}

// ─── Per-database connection ──────────────────────────────────────────────────

function migrationConnection(config, dbName) {
  return knex({
    client: 'mysql2',
    connection: {
      host: config.db.host,
      port: config.db.port,
      user: config.db.user,
      password: config.db.password,
      database: dbName,
      // Only here: a migration file is a script, not a single statement.
      multipleStatements: true,
      // As in the main pool: JSON as text, parsed once by core/db/json.js
      // (I-086). The runner reads options through this connection.
      jsonStrings: true,
    },
    pool: {min: 1, max: 1},
  });
}

export async function withMigrationConnection(config, dbName, fn) {
  const conn = migrationConnection(config, dbName);
  try {
    return await fn(conn);
  } finally {
    await conn.destroy();
  }
}

// ─── Applying ─────────────────────────────────────────────────────────────────

async function appliedVersions(conn, component) {
  await conn.raw(SCHEMA_VERSIONS_DDL);
  const rows = await conn('schema_versions').where({component}).select('version');
  return new Set(rows.map((r) => r.version));
}

// Applies every not-yet-applied migration of one component to one open
// connection. Returns what it did, so callers can build a report.
export async function applyComponent(conn, component, dir, {log} = {}) {
  const migrations = await loadMigrations(dir);
  const applied = await appliedVersions(conn, component);

  const result = {component, applied: [], skipped: 0, failedAt: null, error: null};

  for (const migration of migrations) {
    if (applied.has(migration.version)) {
      result.skipped += 1;
      continue;
    }

    const sql = await readFile(migration.file, 'utf8');

    try {
      await conn.raw(sql);
      await conn('schema_versions').insert({
        component,
        version: migration.version,
      });
      result.applied.push(migration.version);
      log?.info(`Applied ${component} migration ${migration.version}_${migration.name}`);
    } catch (error) {
      result.failedAt = migration.version;
      result.error = error;
      log?.error(`Migration ${component} ${migration.version}_${migration.name} failed`, {error});
      break;
    }
  }

  return result;
}

// ─── Extensions ───────────────────────────────────────────────────────────────

// Reads ext/*/manifest.json. Only the fields the runner needs; the extension
// loader does the full validation.
export async function loadExtensionManifests(extDir = EXT_DIR) {
  if (!existsSync(extDir)) return [];

  const entries = await readdir(extDir, {withFileTypes: true});
  const manifests = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const manifestPath = path.join(extDir, entry.name, 'manifest.json');
    if (!existsSync(manifestPath)) continue;

    try {
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      manifests.push({
        ...manifest,
        slug: manifest.slug ?? entry.name,
        dir: path.join(extDir, entry.name),
        migrationsDir: path.join(extDir, entry.name, 'migrations'),
      });
    } catch (error) {
      throw new Error(`Cannot read ${manifestPath}: ${error.message}`);
    }
  }

  return manifests;
}

// True when an extension counts as enabled for a shop without anyone having
// written it into options.extensions.enabled: core extensions always, and
// dev_only extensions while NODE_ENV is development (D-026).
export function isImplicitlyEnabled(manifest, config) {
  if (manifest.core === true) return true;
  if (manifest.dev_only === true && config.isDevelopment) return true;
  return false;
}

// Which extensions apply to one shop database.
export async function enabledExtensionsFor(conn, manifests, config) {
  const implicit = manifests.filter((m) => isImplicitlyEnabled(m, config));
  const optional = manifests.filter((m) => !isImplicitlyEnabled(m, config));

  if (optional.length === 0) return implicit;

  const row = await conn('options').where({option_key: 'extensions.enabled'}).first();
  const enabled = new Set(readJson(row?.option_value) ?? []);

  // A dev_only extension must stay out of production even if a stale row in
  // options still lists it.
  const explicit = optional.filter(
    (m) => enabled.has(m.slug) && !(m.dev_only === true && !config.isDevelopment)
  );

  return [...implicit, ...explicit];
}

// ─── Whole-run orchestration ──────────────────────────────────────────────────

// Applies tenant migrations, then the migrations of every extension enabled for
// that shop, to one already-existing shop database. Also used by provision.js
// when a database is first created, and by enableExtension().
export async function migrateTenantDatabase(config, dbName, {log, manifests} = {}) {
  const allManifests = manifests ?? await loadExtensionManifests();

  return withMigrationConnection(config, dbName, async (conn) => {
    const results = [];

    const tenant = await applyComponent(conn, 'tenant', path.join(MIGRATIONS_DIR, 'tenant'), {log});
    results.push(tenant);

    // Without the core tables there is no options table to read, so extension
    // migrations cannot be decided on. Stop and report.
    if (tenant.error) return results;

    const enabled = await enabledExtensionsFor(conn, allManifests, config);
    for (const manifest of enabled) {
      results.push(
        await applyComponent(conn, `ext:${manifest.slug}`, manifest.migrationsDir, {log})
      );
    }

    return results;
  });
}

// Applies the migrations of one extension to one shop database. This is the
// step enableExtension() runs before setting the flag: if it fails, the flag is
// not set, so an enabled extension always has its tables (D-027).
export async function migrateExtension(config, dbName, manifest, {log} = {}) {
  return withMigrationConnection(config, dbName, (conn) =>
    applyComponent(conn, `ext:${manifest.slug}`, manifest.migrationsDir, {log})
  );
}

export async function migrateCore(config, {log} = {}) {
  return withMigrationConnection(config, config.db.coreName, (conn) =>
    applyComponent(conn, 'core', path.join(MIGRATIONS_DIR, 'core'), {log})
  );
}

// The `npm run migrate` entry point: core first, then every shop database.
export async function migrateAll(config, {log} = {}) {
  const report = {core: null, shops: [], ok: true};

  report.core = await migrateCore(config, {log});
  if (report.core.error) {
    report.ok = false;
    return report;
  }

  const manifests = await loadExtensionManifests();

  const shops = await withMigrationConnection(config, config.db.coreName, (conn) =>
    conn('shops')
      .whereNotNull('db_name')
      .whereNot({status: 'redacted'})
      .select('id', 'shop_domain', 'db_name')
  );

  for (const shop of shops) {
    try {
      const results = await migrateTenantDatabase(config, shop.db_name, {log, manifests});
      const failed = results.find((r) => r.error);
      report.shops.push({
        shopId: shop.id,
        domain: shop.shop_domain,
        dbName: shop.db_name,
        ok: !failed,
        failedComponent: failed?.component ?? null,
        failedVersion: failed?.failedAt ?? null,
        error: failed?.error?.message ?? null,
        results,
      });
      if (failed) report.ok = false;
    } catch (error) {
      // One unreachable or broken shop database must not end the run.
      report.shops.push({
        shopId: shop.id,
        domain: shop.shop_domain,
        dbName: shop.db_name,
        ok: false,
        failedComponent: null,
        failedVersion: null,
        error: error.message,
        results: [],
      });
      report.ok = false;
    }
  }

  return report;
}

export function formatReport(report) {
  const lines = [];

  const coreApplied = report.core?.applied.length ?? 0;
  lines.push(
    report.core?.error
      ? `core: FAILED at migration ${report.core.failedAt} - ${report.core.error.message}`
      : `core: ${coreApplied} applied, ${report.core?.skipped ?? 0} already up to date`
  );

  const ok = report.shops.filter((s) => s.ok).length;
  lines.push(`shops: ${ok}/${report.shops.length} up to date`);

  for (const shop of report.shops.filter((s) => !s.ok)) {
    lines.push(
      `  FAILED ${shop.domain} (${shop.dbName}): ` +
      `${shop.failedComponent ?? 'connection'}` +
      `${shop.failedVersion ? ` at migration ${shop.failedVersion}` : ''} - ${shop.error}`
    );
  }

  return lines.join('\n');
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

async function main() {
  // Migrations touch MariaDB and nothing else. Requiring Shopify credentials
  // here would make `npm run migrate` impossible to run in development, where
  // they come from Shopify CLI and the CLI is not running for a migration.
  const config = getConfig(undefined, {requireShopify: false});
  const log = getLogger(config);

  const report = await migrateAll(config, {log});
  process.stdout.write(formatReport(report) + '\n');

  // Non-zero so a deploy script notices; the report above says what to fix, and
  // a repeat run continues from there.
  process.exit(report.ok ? 0 : 1);
}

// pathToFileURL, not string concatenation: on Windows import.meta.url is
// file:///D:/... with three slashes, and a hand-built file://D:/... never
// matches - the CLI would silently do nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error.stack ?? error.message}\n`);
    process.exit(1);
  });
}
