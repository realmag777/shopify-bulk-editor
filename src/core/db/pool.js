// Origin: sbe-reference/botoscope-engine/app.js -> createDatabaseConnection() (ADAPT)
//
// What is kept: the knex/mysql2 setup, the pool sizing options, and the
// once-a-minute pool monitor that only speaks up when there is activity.
//
// What changed, and why:
//   - No `database` in the connection config. One pool serves every database;
//     a tenant is addressed with withSchema(ctx.dbName), and only
//     core/db/tenant.js is allowed to do that (ARCHITECTURE, section 5).
//   - multipleStatements is OFF here. The migration runner needs it and opens
//     its own short-lived connection for that; leaving it on for the main pool
//     would turn any future interpolation mistake into a second statement.
//   - Settings come from config, not from process.env read at the point of use.
//   - getPool(dbHostKey) exists from the start. Only 'default' resolves today,
//     and it resolves from the environment rather than from the db_hosts table,
//     because reading that table already needs a pool (DECISIONS D-023).

import knex from 'knex';

const pools = new Map();
let monitorTimer = null;

function baseConfig(config, {host, port, user, password, multipleStatements = false}) {
  return {
    client: 'mysql2',
    connection: {
      host,
      port,
      user,
      password,
      // No `database` on purpose - see the header.
      multipleStatements,
      dateStrings: false,
      timezone: 'Z',
      supportBigNumbers: true,
      bigNumberStrings: false,
      // JSON columns come back as the text they hold, and core/db/json.js
      // parses it once. Parsed by the driver, a JSON string arrived as a plain
      // string, and a second parse turned "10.00" into 10 (I-086).
      jsonStrings: true,
    },
    pool: {
      min: config.db.pool.min,
      max: config.db.pool.max,
      acquireTimeoutMillis: 10_000,
      createTimeoutMillis: 10_000,
      destroyTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
      reapIntervalMillis: 1_000,
      createRetryIntervalMillis: 200,
      // Every session in UTC. Timestamps that one process writes and another
      // compares come from the database's NOW(3) (D-050), and every DATETIME
      // is UTC (DATA_MODEL) - on a server whose system zone is not UTC, NOW(3)
      // would otherwise be local time and disagree with the columns.
      afterCreate(connection, done) {
        connection.query("SET time_zone = '+00:00'", (error) => done(error, connection));
      },
    },
  };
}

// The database server's clock, as a Date. This is "our clock" for anything one
// process writes and another compares (D-050): web and workers may run on
// different machines, and the database is the one clock they all share.
export async function readServerClock(config, dbHostKey = 'default') {
  const [rows] = await getPool(config, dbHostKey).raw('SELECT NOW(3) AS now');
  return rows[0].now;
}

// Reports pool pressure once a minute, and stays quiet when there is none.
// A pool that is permanently saturated shows up here long before it shows up
// as a user-visible timeout.
function startMonitor(log) {
  if (monitorTimer !== null) return;

  monitorTimer = setInterval(() => {
    for (const [key, instance] of pools) {
      const pool = instance.client.pool;
      const used = pool.numUsed();
      const pending = pool.numPendingAcquires();
      if (used > 0 || pending > 0) {
        log.debug('Database pool activity', {
          host: key,
          used,
          free: pool.numFree(),
          pending,
        });
      }
    }
  }, 60_000);

  // Do not hold the process open just to print statistics.
  monitorTimer.unref?.();
}

export function getPool(config, dbHostKey = 'default', {log, multipleStatements = false} = {}) {
  const cacheKey = multipleStatements ? `${dbHostKey}#multi` : dbHostKey;

  const existing = pools.get(cacheKey);
  if (existing) return existing;

  if (dbHostKey !== 'default') {
    // Reserved shape for later: read host, port and the NAMES of the
    // credential environment variables from sbe_core.db_hosts.
    throw new Error(
      `Unknown database host "${dbHostKey}". Only "default" is implemented; ` +
      'additional hosts are read from sbe_core.db_hosts and are not wired up yet.'
    );
  }

  const instance = knex(baseConfig(config, {
    host: config.db.host,
    port: config.db.port,
    user: config.db.user,
    password: config.db.password,
    multipleStatements,
  }));

  pools.set(cacheKey, instance);
  if (log) startMonitor(log);

  return instance;
}

export async function closePools() {
  if (monitorTimer !== null) {
    clearInterval(monitorTimer);
    monitorTimer = null;
  }
  const instances = [...pools.values()];
  pools.clear();
  await Promise.all(instances.map((i) => i.destroy()));
}

// Quotes a database or table identifier for interpolation into raw SQL.
//
// Needed because a database name cannot be a bound parameter: CREATE DATABASE ?
// is not valid SQL. Callers must still never pass user input here - tenant
// database names are built from the numeric shops.id and nothing else
// (ARCHITECTURE, section 5).
export function quoteIdentifier(name) {
  if (!/^[A-Za-z0-9_$]+$/.test(name)) {
    throw new Error(`Refusing to quote unsafe SQL identifier: "${name}"`);
  }
  return `\`${name}\``;
}
