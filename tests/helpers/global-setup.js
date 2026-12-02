// The tests' own copy of sbe_core (stage 7, step 3; R-76, R-82, R-92). Until
// step 3 the tests took DB_CORE_NAME as they found it - the live sbe_core -
// and only read it; the points of step 3 write there: the figures of a shop,
// its reserves, the settlement. So every run of the suite gets a fresh copy,
// made once before any file starts and dropped after:
//
//   node --test --test-global-setup=tests/helpers/global-setup.js tests/
//
// (`npm test`). The files learn its name from SBE_TEST_CORE, which this sets:
// the runner starts each file in a process of its own, with this process's
// environment. testConfig() refuses to run without it - a file run on its own,
// without this setup, never lands on the live sbe_core nor on a copy a run
// killed halfway left behind.
//
// MariaDB not reachable: nothing is made, the name is set all the same - the
// files that need the database skip, as they always have.

import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {getPool, closePools, quoteIdentifier} from '../../src/core/db/pool.js';
import {migrateCore} from '../../src/core/db/migrate.js';
import {TEST_CORE_NAME, testConfig, silentLog} from './env.js';

// The open edition ships config/business.json with billing off (D-129). The
// suite tests plans and points as built: its own copy of the file, billing on
// and everything else as the file has it, named to every test process by
// SBE_TEST_BUSINESS_FILE (src/core/points/business.js). A test of billing off
// says so with a file of its own.
function businessWithBilling() {
  const file = fileURLToPath(new URL('../../config/business.json', import.meta.url));
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  raw.billing = {...raw.billing, enabled: true};
  const copy = path.join(mkdtempSync(path.join(os.tmpdir(), 'sbe-business-')), 'business.json');
  writeFileSync(copy, `${JSON.stringify(raw, null, 2)}\n`);
  return copy;
}

async function reachable(config) {
  try {
    await getPool(config, 'default').raw('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

export async function globalSetup() {
  process.env.SBE_TEST_CORE = TEST_CORE_NAME;
  process.env.SBE_TEST_BUSINESS_FILE = businessWithBilling();
  const config = testConfig();
  try {
    if (!(await reachable(config))) return;
    const db = getPool(config, 'default');
    await db.raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(TEST_CORE_NAME)}`);
    await db.raw(`CREATE DATABASE ${quoteIdentifier(TEST_CORE_NAME)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    const report = await migrateCore(config, {log: silentLog()});
    // Loud: a run without its core copy would be a run of failures that say
    // nothing of the code (R-92).
    if (report.error) throw report.error;
  } finally {
    await closePools();
  }
}

export async function globalTeardown() {
  const config = testConfig();
  try {
    if (await reachable(config)) await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(TEST_CORE_NAME)}`);
  } finally {
    await closePools();
  }
}
