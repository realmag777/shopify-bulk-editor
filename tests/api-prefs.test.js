// GET/PUT /api/prefs/table-cols/:tableKey against the real MariaDB (stage 2,
// step 4; PLAN, stage 2, task 4; D-057: positions now, widths accepted).
//
// A staff member's column layout lives in user_prefs under the staff member's
// id from the ID token. What is checked: it is kept and read back, one staff
// member never sees another's, a PUT that carries only one part keeps the
// other, and everything outside the table's real columns is refused.
//
// Shop id 991, database sbe_t_991, dropped afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';

import express from 'express';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createTenantContext} from '../src/core/db/tenant.js';
import {apiPrefsRouter, checkLayout, prefKey, WIDTH_MAX, PER_PAGE_CHOICES} from '../src/http/routes/api-prefs.js';
import {Hooks} from '../src/core/hooks.js';
import {testConfig, silentLog} from './helpers/env.js';
import {shopRow} from './helpers/shop.js';

const config = testConfig();
const log = silentLog();

const TEST_SHOP_ID = 991;
const TEST_DB = buildTenantDbName(config, TEST_SHOP_ID);
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

let reachable = false;

const ctxFor = (userId) => createTenantContext(config, shopRow({id: TEST_SHOP_ID}), {userId, log});

test.before(async () => {
  try {
    await getPool(config, 'default').raw('SELECT 1');
    reachable = true;
  } catch {
    reachable = false;
    return;
  }
  await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(TEST_DB)}`);
  await provisionShopDatabase(config, TEST_SHOP_ID, {log});
});

test.beforeEach(async () => {
  if (reachable) await ctxFor(null).repo.raw('user_prefs').del();
});

test.after(async () => {
  if (reachable) {
    await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(TEST_DB)}`).catch(() => {});
  }
  await closePools();
});

// The router behind a stand-in for the session middleware; the staff member
// is whoever the x-staff header names, the way `sub` names them in a token.
async function withServer({hooks = null} = {}, fn) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.ctx = ctxFor(req.get('x-staff') ?? null);
    next();
  });
  app.use('/api/prefs', apiPrefsRouter({hooks, log}));

  const server = app.listen(0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/prefs`;

  const call = async (method, path, {staff = 'staff-1', body} = {}) => {
    const headers = {};
    if (staff) headers['x-staff'] = staff;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${base}${path}`, {method, headers, body: body === undefined ? undefined : JSON.stringify(body)});
    return {status: response.status, body: await response.json()};
  };

  try {
    await fn(call);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const EMPTY = {positions: null, widths: {}, perPage: null, filters: {}};

test('a layout is kept for the staff member and read back', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async (call) => {
    assert.deepEqual(await call('GET', '/table-cols/products'), {status: 200, body: EMPTY});

    const saved = await call('PUT', '/table-cols/products', {body: {positions: ['vendor', 'title', 'preview']}});
    assert.deepEqual(saved, {status: 200, body: {positions: ['vendor', 'title', 'preview'], widths: {}, perPage: null, filters: {}}});
    assert.deepEqual((await call('GET', '/table-cols/products')).body, saved.body);

    // Where it is kept: user_prefs, under the staff member and the table.
    const stored = await ctxFor('staff-1').repo.prefs.get('staff-1', prefKey('products'));
    assert.deepEqual(stored, saved.body);
  });
});

// Rows per page (D-063) is kept with the rest of the table's layout: one of
// the page's four choices, or null for the table's own 50.
test('rows per page is kept with the layout: 10, 25, 50 or 100, null for the table\'s own', async (t) => {
  if (!reachable) return t.skip(SKIP);
  assert.deepEqual(PER_PAGE_CHOICES, [10, 25, 50, 100]);

  await withServer({}, async (call) => {
    await call('PUT', '/table-cols/products', {body: {positions: ['title', 'vendor']}});
    const saved = await call('PUT', '/table-cols/products', {body: {perPage: 25}});
    assert.deepEqual(saved, {status: 200, body: {positions: ['title', 'vendor'], widths: {}, perPage: 25, filters: {}}});
    assert.deepEqual((await call('GET', '/table-cols/products')).body, saved.body);

    for (const perPage of PER_PAGE_CHOICES) {
      assert.equal((await call('PUT', '/table-cols/products', {body: {perPage}})).body.perPage, perPage);
    }

    const reset = await call('PUT', '/table-cols/products', {body: {perPage: null}});
    assert.deepEqual(reset.body, {positions: ['title', 'vendor'], widths: {}, perPage: null, filters: {}}, 'the column order stays');

    // Moving a column afterwards keeps the choice.
    await call('PUT', '/table-cols/products', {body: {perPage: 10}});
    const moved = await call('PUT', '/table-cols/products', {body: {positions: ['vendor', 'title']}});
    assert.equal(moved.body.perPage, 10);
  });
});

test('one staff member does not see or change another\'s layout', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async (call) => {
    await call('PUT', '/table-cols/products', {staff: 'staff-1', body: {positions: ['sku', 'title']}});

    assert.deepEqual((await call('GET', '/table-cols/products', {staff: 'staff-2'})).body, EMPTY);
    await call('PUT', '/table-cols/products', {staff: 'staff-2', body: {positions: ['price']}});
    assert.deepEqual((await call('GET', '/table-cols/products', {staff: 'staff-1'})).body.positions, ['sku', 'title']);
  });
});

test('a PUT that carries one part keeps the other; null positions go back to the table\'s order', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async (call) => {
    await call('PUT', '/table-cols/products', {body: {positions: ['title', 'vendor']}});
    const widths = await call('PUT', '/table-cols/products', {body: {widths: {title: 40, sku: 12.5}}});
    assert.deepEqual(widths.body, {positions: ['title', 'vendor'], widths: {title: 40, sku: 12.5}, perPage: null, filters: {}});

    const reset = await call('PUT', '/table-cols/products', {body: {positions: null}});
    assert.deepEqual(reset.body, {positions: null, widths: {title: 40, sku: 12.5}, perPage: null, filters: {}});
  });
});

// The table's filters (stage 9, step 4) are kept with the layout, in the one
// form the list reads (selection.js, parseFilters): what is kept is what the
// list would take, and a filter the list refuses is not kept.
test('the filters are kept with the layout, in the list\'s own form; {} clears them; a wrong one is refused', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async (call) => {
    await call('PUT', '/table-cols/products', {body: {perPage: 25}});
    const filters = {status: ['ACTIVE'], vendor: ' Acme ', tag: {value: 'sale', has: false}, price_min: '5.50', compare_at: 'empty', sku_empty: true};
    const saved = await call('PUT', '/table-cols/products', {body: {filters}});
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.filters, {status: ['ACTIVE'], vendor: 'Acme', tag: {value: 'sale', has: false}, price_min: '5.50', compare_at: 'empty', sku_empty: true}, 'trimmed as the list trims');
    assert.equal(saved.body.perPage, 25, 'the rest of the layout stays');
    assert.deepEqual((await call('GET', '/table-cols/products')).body.filters, saved.body.filters);

    // Moving a column keeps them.
    const moved = await call('PUT', '/table-cols/products', {body: {positions: ['vendor', 'title']}});
    assert.deepEqual(moved.body.filters, saved.body.filters);

    for (const wrong of [{status: ['LIVE']}, {nope: 1}, {tag: {value: 'a, b', has: true}}, {price_max: '-1'}, {sku_empty: false}, ['ACTIVE'], 'ACTIVE']) {
      const answer = await call('PUT', '/table-cols/products', {body: {filters: wrong}});
      assert.deepEqual({wrong, ...answer}, {wrong, status: 400, body: {error: 'invalid_prefs'}});
    }
    assert.deepEqual((await call('GET', '/table-cols/products')).body.filters, saved.body.filters, 'nothing stored by a refusal');

    const cleared = await call('PUT', '/table-cols/products', {body: {filters: {}}});
    assert.deepEqual(cleared.body.filters, {});
    assert.deepEqual(cleared.body.positions, ['vendor', 'title']);

    // A kept value that no longer reads is no filters, not an error.
    await ctxFor('staff-1').repo.prefs.set('staff-1', prefKey('products'), {positions: null, widths: {}, perPage: null, filters: {gone: true}});
    assert.deepEqual((await call('GET', '/table-cols/products')).body, EMPTY);
  });
});

test('anything outside the table\'s columns and the limits is refused; nothing is stored', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async (call) => {
    // A bare string or number never gets here: express.json refuses it first.
    assert.deepEqual(checkLayout('not an object', new Set(['title'])), {error: 'invalid_prefs'});

    const refused = [
      ['title'],
      {positions: 'title,vendor'},
      {positions: ['title', 'nope']},
      {positions: ['title', 'title']},
      {positions: [1, 2]},
      {positions: ['title'], extra: true},
      {widths: {title: WIDTH_MAX + 1}},
      {widths: {title: 0}},
      {widths: {title: '40'}},
      {widths: {nope: 10}},
      {widths: ['title']},
      {perPage: 0},
      {perPage: 7},
      {perPage: 101},
      {perPage: '25'},
      {perPage: 25.5},
      {perPage: true},
    ];
    for (const body of refused) {
      const answer = await call('PUT', '/table-cols/products', {body});
      assert.deepEqual({body, ...answer}, {body, status: 400, body: {error: 'invalid_prefs'}});
    }
    assert.deepEqual((await call('GET', '/table-cols/products')).body, EMPTY);

    assert.deepEqual(await call('GET', '/table-cols/orders'), {status: 404, body: {error: 'not_found'}});
    assert.deepEqual(await call('PUT', '/table-cols/orders', {body: {positions: []}}), {status: 404, body: {error: 'not_found'}});
    assert.deepEqual(await call('GET', '/table-cols/products', {staff: null}), {status: 400, body: {error: 'no_user'}});
  });
});

test('a column an extension adds through products.table.columns can be placed', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const hooks = new Hooks({log});
  hooks.addFilter('products.table.columns', (columns) => [...columns, {key: 'ext_rating', label: 'Rating'}]);

  await withServer({hooks}, async (call) => {
    const saved = await call('PUT', '/table-cols/products', {body: {positions: ['ext_rating', 'title']}});
    assert.deepEqual(saved, {status: 200, body: {positions: ['ext_rating', 'title'], widths: {}, perPage: null, filters: {}}});
  });
  await withServer({}, async (call) => {
    const refused = await call('PUT', '/table-cols/products', {body: {positions: ['ext_rating']}});
    assert.equal(refused.status, 400, 'without the extension it is not a column');
  });
});
