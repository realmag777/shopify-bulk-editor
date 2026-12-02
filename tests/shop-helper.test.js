// Guards for the test fixtures themselves.
//
// Two ways a test can drift from production again: a shop row that lacks or
// invents a column, and a ctx.shop written by hand instead of built by
// createTenantContext. I-051 was the second kind - green tests, a live run that
// sent every request to https://undefined/. Both are caught here, not on the
// next live run.

import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {getPool, closePools} from '../src/core/db/pool.js';
import {createTenantContext} from '../src/core/db/tenant.js';
import {testConfig, silentLog, caught} from './helpers/env.js';
import {SHOP_COLUMNS, shopRow, ctxShop} from './helpers/shop.js';

const config = testConfig();
const TESTS = path.dirname(fileURLToPath(import.meta.url));
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

test.after(async () => {
  await closePools();
});

test('shopRow() has exactly the columns of sbe_core.shops, in table order', async (t) => {
  let columns;
  try {
    const rows = await getPool(config, 'default')
      .select('COLUMN_NAME as name')
      .from('information_schema.COLUMNS')
      .where({TABLE_SCHEMA: config.db.coreName, TABLE_NAME: 'shops'})
      .orderBy('ORDINAL_POSITION');
    columns = rows.map((row) => row.name);
  } catch {
    return t.skip(SKIP);
  }

  // A migration that adds a column to shops fails this test until the helper
  // knows about it - which is the point.
  assert.deepEqual(columns, [...SHOP_COLUMNS]);
  assert.deepEqual(Object.keys(shopRow()), [...SHOP_COLUMNS]);
});

test('shopRow() refuses a key that is not a column - {domain} above all', () => {
  const error = caught(() => shopRow({domain: 'example.myshopify.com'}));
  assert.match(error.message, /not a column of sbe_core\.shops: domain/);
});

test('ctxShop() is what createTenantContext builds from the same row', () => {
  const row = shopRow({id: 5, shop_domain: 'five.myshopify.com'});
  const shop = ctxShop(row, config);

  assert.deepEqual(shop, createTenantContext(config, row, {log: silentLog()}).shop);
  assert.equal(shop.domain, 'five.myshopify.com');
  assert.ok(Object.isFrozen(shop));
});

// A ctx.shop written by hand looks like {id: ..., domain: ...}. Tests take it
// from tests/helpers/shop.js instead, and this keeps it that way - including
// for the tests of code not written yet.
test('no test builds a shop identity by hand', () => {
  const handBuilt = /\{[^{}]*\bid:[^{}]*\bdomain:[^{}]*\}|\{[^{}]*\bdomain:[^{}]*\bid:[^{}]*\}/g;
  const offenders = [];

  const files = readdirSync(TESTS).filter(
    (name) => name.endsWith('.test.js') && name !== path.basename(fileURLToPath(import.meta.url))
  );
  for (const name of files) {
    const source = readFileSync(path.join(TESTS, name), 'utf8');
    for (const match of source.matchAll(handBuilt)) {
      const line = source.slice(0, match.index).split('\n').length;
      offenders.push(`${name}:${line}`);
    }
  }

  assert.deepEqual(offenders, [], 'build ctx.shop with ctxShop() from tests/helpers/shop.js');
});
