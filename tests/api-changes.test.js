// The edit API (stage 3, step 2; PLAN, stage 3, task 2) against the real
// MariaDB: POST /api/changes, GET /api/changes/status, POST
// /api/changes/:id/resolve.
//
// What is checked is the way an edit goes (ARCHITECTURE, section 8): the
// registry, the field's rules, the change.value filter - a refusal is 422 in
// the extension's own words, not 500 - the journal and one write job per
// batch; the poll; the ways out of a conflict or a failure; the limit of a
// title (S-53); and that one shop never reaches another's rows or journal. The
// write queue is a recording stand-in, except in the last test, which queues
// on a queue of its own under the tests' Redis prefix (D-064).
//
// Shops 987 and 986, databases sbe_t_987 and sbe_t_986, dropped afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFileSync, writeFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import express from 'express';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createTenantContext} from '../src/core/db/tenant.js';
import {createInlineEdit} from '../src/core/changes/journal.js';
import {settleOverReserves} from '../src/core/points/settle.js';
import {productRowFromNode, variantRowFromNode, applyVariantAggregates} from '../src/connectors/shopify/mapper.js';
import {apiChangesRouter, STATUS_IDS_MAX} from '../src/http/routes/api-changes.js';
import {enqueueWrite, writeDeduplicationId, WRITE_JOB} from '../src/workers/write.js';
import {createApp} from '../src/server.js';
import {Hooks} from '../src/core/hooks.js';
import {BUSINESS_FILE, getBusinessConfig, resetBusinessConfigCache} from '../src/core/points/business.js';
import {loadExtensions} from '../src/core/extensions/loader.js';
import {testConfig, silentLog} from './helpers/env.js';
import {shopRow} from './helpers/shop.js';
import {coreShop, clearShopPoints} from './helpers/core.js';
import {asLiveNode, asAuth} from './helpers/fakes.js';
import {connectRedis} from './helpers/redis.js';

const config = testConfig();

const SHOP_A = 987;
const SHOP_B = 986;
const DATABASES = [SHOP_A, SHOP_B].map((id) => buildTenantDbName(config, id));
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

// Shop A: a single-variant product, one with two variants, and one a test
// deletes. Shop B: one product of its own, with ids A does not have.
const SINGLE = 101;
const SINGLE_VARIANT = 1001;
const MULTI = 102;
const MULTI_VARIANTS = [2001, 2002];
const GONE = 104;
const GONE_VARIANT = 1004;
const FOREIGN = 301;
const FOREIGN_VARIANT = 3001;

let reachable = false;

const ctxFor = (shopId, {userId = 'staff-a', currency = 'USD', log = silentLog()} = {}) =>
  createTenantContext(config, shopRow({id: shopId, currency}), {userId, log});

const repoOf = (shopId) => ctxFor(shopId).repo;

function productGroup(productId, variantIds) {
  const product = productRowFromNode(asLiveNode({
    id: `gid://shopify/Product/${productId}`,
    title: `Product ${productId}`,
    handle: `product-${productId}`,
    status: 'ACTIVE',
    vendor: 'Vendor',
    productType: 'Gear',
    tags: [],
    variantsCount: {count: variantIds.length},
    featuredMedia: null,
    updatedAt: '2026-09-24T10:00:00Z',
  }, 'product'));
  const variants = variantIds.map((variantId, index) => variantRowFromNode(asLiveNode({
    id: `gid://shopify/ProductVariant/${variantId}`,
    __parentId: `gid://shopify/Product/${productId}`,
    title: variantIds.length === 1 ? 'Default Title' : `V${index + 1}`,
    sku: `SKU-${variantId}`,
    price: '10.00',
    compareAtPrice: null,
    position: index + 1,
    selectedOptions: [{name: 'Title', value: variantIds.length === 1 ? 'Default Title' : `V${index + 1}`}],
    inventoryItem: {id: `gid://shopify/InventoryItem/${variantId}`},
    updatedAt: '2026-09-24T10:00:00Z',
  }, 'variant')));
  applyVariantAggregates(product, variants);
  return {product, variants, complete: true};
}

test.before(async () => {
  try {
    await getPool(config, 'default').raw('SELECT 1');
    reachable = true;
  } catch {
    reachable = false;
    return;
  }

  for (const [shopId, groups] of [
    [SHOP_A, [productGroup(SINGLE, [SINGLE_VARIANT]), productGroup(MULTI, MULTI_VARIANTS), productGroup(GONE, [GONE_VARIANT])]],
    [SHOP_B, [productGroup(FOREIGN, [FOREIGN_VARIANT])]],
  ]) {
    await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(buildTenantDbName(config, shopId))}`);
    await provisionShopDatabase(config, shopId, {log: silentLog()});
    // Its row in the tests' sbe_core: an edit reserves its point (stage 7, step 3).
    await coreShop(config, shopRow({id: shopId}));
    for (const group of groups) await repoOf(shopId).mirror.writeProduct(group);
  }
});

test.beforeEach(async () => {
  if (!reachable) return;
  for (const shopId of [SHOP_A, SHOP_B]) {
    await repoOf(shopId).changes.table().del();
    await repoOf(shopId).batches.table().del();
    await clearShopPoints(config, shopId);
  }
});

test.after(async () => {
  if (reachable) {
    for (const name of DATABASES) {
      await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(name)}`).catch(() => {});
    }
  }
  await closePools();
});

// ─── Serving ──────────────────────────────────────────────────────────────────

// The write queue as the route sees it: every call recorded; `fail` makes it
// throw the way a queue that is down does.
function recordingQueue({fail = false} = {}) {
  const calls = [];
  const enqueue = async (givenConfig, job) => {
    calls.push({config: givenConfig, job});
    if (fail) throw new Error('Connection is closed.');
    return {id: String(calls.length)};
  };
  return {calls, enqueue};
}

// The router behind a stand-in for the session middleware: a verified shop,
// its real repositories. Errors answer 500 the way createApp's handler does.
async function serve({shopId = SHOP_A, userId = 'staff-a', currency = 'USD', hooks = null, queue = recordingQueue(), log = silentLog(), planCheck = null} = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.ctx = ctxFor(shopId, {userId, currency, log});
    next();
  });
  app.use('/api/changes', apiChangesRouter({config, hooks, log, enqueue: queue.enqueue, planCheck}));
  app.use((error, req, res, _next) => res.status(500).json({error: 'internal_error', message: error.message}));

  const server = app.listen(0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/changes`;
  const answer = async (response) => ({status: response.status, body: await response.json()});
  return {
    server,
    queue,
    log,
    post: async (path, body) => answer(await fetch(`${base}${path}`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body),
    })),
    get: async (path) => answer(await fetch(`${base}${path}`)),
  };
}

// Serves, runs `fn`, closes; what `fn` returns is returned.
async function withServer(options, fn) {
  const served = await serve(options);
  try {
    return await fn(served);
  } finally {
    await new Promise((resolve) => served.server.close(resolve));
  }
}

const titleEdit = (newValue, oldValue = `Product ${SINGLE}`) =>
  ({entity: 'product', entityId: SINGLE, field: 'title', oldValue, newValue});
const priceEdit = (newValue, oldValue = '10.00', entityId = SINGLE_VARIANT) =>
  ({entity: 'variant', entityId, field: 'price', oldValue, newValue});

async function journalSize(shopId = SHOP_A) {
  const repo = repoOf(shopId);
  const [changes, batches] = await Promise.all([
    repo.changes.table().count({n: '*'}).first(),
    repo.batches.table().count({n: '*'}).first(),
  ]);
  return {changes: Number(changes.n), batches: Number(batches.n)};
}

// A price edit the worker has sent and found in conflict: Shopify held `remote`.
async function conflicted(post, value = '12.00', remote = '11.00') {
  const {body} = await post('', priceEdit(value));
  const repo = repoOf(SHOP_A);
  assert.equal(await repo.changes.markSending(body.change.id), true);
  assert.equal(await repo.changes.markConflict(body.change.id, remote), true);
  await repo.batches.settle((await repo.changes.byId(body.change.id)).batch_id);
  return body.change.id;
}

// An edit the worker has sent and Shopify refused.
async function failedEdit(post, edit, error = 'Title is too long') {
  const {body} = await post('', edit);
  const repo = repoOf(SHOP_A);
  assert.equal(await repo.changes.markSending(body.change.id), true);
  assert.equal(await repo.changes.markFailed(body.change.id, error), true);
  await repo.batches.settle((await repo.changes.byId(body.change.id)).batch_id);
  return body.change.id;
}

// ─── An edit ──────────────────────────────────────────────────────────────────

test('no point left: an edit is 409 with what is needed and what there is - nothing written, nothing queued (stage 7, step 3)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const ctx = ctxFor(SHOP_A);
  await ctx.points.ensure();
  await ctx.points.byHand({delta: -500, note: 'test', subject: {kind: 'system'}});
  await withServer({}, async ({post, queue}) => {
    assert.deepEqual(await post('', titleEdit('New title')), {status: 409, body: {error: 'not_enough_points', needed: 1, available: 0}});
    assert.equal(Number((await repoOf(SHOP_A).changes.table().count({n: '*'}).first()).n), 0);
    assert.deepEqual(queue.calls, []);
  });
});

test('no point left: the way out of a paid edit\'s conflict is 409 too - nothing made (stage 7, step 3; R-97 V10)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const ctx = ctxFor(SHOP_A);
  const edit = await createInlineEdit(ctx, {entity: 'variant', entityId: SINGLE_VARIANT, productId: SINGLE, field: 'price', oldValue: '10.00', newValue: '12.00'});
  await ctx.repo.changes.markSending(edit.change.id);
  await ctx.repo.changes.markConflict(edit.change.id, '99.00');
  // Settled as the worker settles it: the conflict's point back.
  await settleOverReserves(ctx);
  await ctx.points.byHand({delta: -500, note: 'test', subject: {kind: 'system'}});
  await withServer({}, async ({post}) => {
    assert.deepEqual(await post(`/${edit.change.id}/resolve`, {action: 'overwrite'}), {status: 409, body: {error: 'not_enough_points', needed: 1, available: 0}});
    assert.equal((await ctx.repo.changes.byId(edit.change.id)).status, 'conflict', 'nothing made');
  });
});

// Stage 7, step 4b (Q-065; R-109 c): an edit of a cell asks the plan of
// Shopify only while plan_check.direct_on_cell_edit says so - and then at the
// lowest priority, before the check of access by field.
test('plan_check.direct_on_cell_edit: false - an edit asks Shopify nothing; true - it asks, at the lowest priority, before the edit (Q-065)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const asked = [];
  const planCheck = {configured: true, check: async (ctx, options) => { asked.push({...options, changes: (await journalSize()).changes}); return {checked: true}; }};
  await withServer({planCheck}, async ({post}) => {
    assert.equal((await post('', titleEdit('Asked nothing'))).status, 201);
  });
  assert.deepEqual(asked, [], 'false in the file - nothing asked');
  const dir = mkdtempSync(path.join(tmpdir(), 'sbe-cell-check-'));
  try {
    const raw = JSON.parse(readFileSync(BUSINESS_FILE, 'utf8'));
    raw.plan_check.direct_on_cell_edit = true;
    const file = path.join(dir, 'business.json');
    writeFileSync(file, JSON.stringify(raw));
    resetBusinessConfigCache();
    getBusinessConfig({file});
    const before = (await journalSize()).changes;
    await withServer({planCheck}, async ({post}) => {
      assert.equal((await post('', titleEdit('Asked first', 'Asked nothing'))).status, 201);
    });
    assert.deepEqual(asked, [{via: 'edit', priority: 'low', changes: before}], 'true - asked once, before the edit was made');
  } finally {
    resetBusinessConfigCache();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('an edit of a title: 201, a pending change of a batch of one, its author, one write job for the batch', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async ({post, queue}) => {
    const {status, body} = await post('', titleEdit('  New title '));
    assert.equal(status, 201);
    assert.deepEqual(body, {
      change: {
        id: body.change.id,
        status: 'pending',
        entity: 'product',
        entityId: SINGLE,
        productId: SINGLE,
        field: 'title',
        oldValue: `Product ${SINGLE}`,
        newValue: 'New title',
        afterId: null,
        replacedBy: null,
        error: null,
        remoteValue: null,
      },
      replaced: null,
      queued: true,
    });

    const change = await repoOf(SHOP_A).changes.byId(body.change.id);
    const batch = await repoOf(SHOP_A).batches.byId(change.batch_id);
    assert.deepEqual(
      {kind: batch.kind, source: batch.source, actor: batch.actor, total: batch.total, status: batch.status},
      {kind: 'inline_edit', source: 'ui', actor: 'staff-a', total: 1, status: 'pending'}
    );
    assert.equal(change.new_value, 'New title', 'the journal keeps what the answer shows');

    assert.equal(queue.calls.length, 1);
    assert.equal(queue.calls[0].config, config);
    assert.deepEqual(queue.calls[0].job, {shopId: SHOP_A, shopDomain: 'example.myshopify.com', batchId: Number(batch.id)});
  });
});

test('an edit of a price: the product comes from the mirror, not the page; the value stays a decimal string', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async ({post}) => {
    // The seen value in the mirror's form, as a page before D-109 sent it,
    // comes back in the currency's digits.
    const {status, body} = await post('', {...priceEdit(' 012.50', '10.0000'), productId: MULTI});
    assert.equal(status, 201);
    assert.deepEqual(
      {entityId: body.change.entityId, productId: body.change.productId, oldValue: body.change.oldValue, newValue: body.change.newValue},
      {entityId: SINGLE_VARIANT, productId: SINGLE, oldValue: '10.00', newValue: '12.50'}
    );

    const second = await post('', priceEdit('7', '10.00', MULTI_VARIANTS[1]));
    assert.equal(second.status, 201);
    assert.equal(second.body.change.productId, MULTI);
  });
});

// ─── Outside the rules ────────────────────────────────────────────────────────

test('a request outside the rules is 400 with a code, and nothing is written or queued', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const registryHooks = new Hooks({log: silentLog()});
  // An extension's field that says it is editable: stage 3 has no way to
  // write it to Shopify, so the edit API does not take it.
  registryHooks.addFilter('fields.registry', (fields) => [...fields, {
    key: 'ext_note', entity: 'product', type: 'string', label: 'Note', description: 'A note.', editable: true, ext: 'custom_x',
  }], 10, 'custom_x');

  await withServer({hooks: registryHooks}, async ({post, queue}) => {
    const cases = [
      // The shape of the request.
      [[], 'invalid_request'],
      [{}, 'invalid_request'],
      [{...titleEdit('x'), entity: 'order'}, 'invalid_request'],
      [{...titleEdit('x'), entity: undefined}, 'invalid_request'],
      ...[0, -1, 1.5, 'abc', '', null, '12345678901234567', 2 ** 53].map((entityId) => [{...titleEdit('x'), entityId}, 'invalid_request']),
      [{...titleEdit('x'), field: 12}, 'invalid_request'],
      [{...titleEdit('x'), field: undefined}, 'invalid_request'],
      [{...titleEdit('x'), oldValue: undefined}, 'invalid_request'],
      [{...titleEdit('x'), newValue: undefined}, 'invalid_request'],
      // The value the staff member saw, in a shape our own answers never have.
      [titleEdit('x', 12), 'invalid_request'],
      [priceEdit('12.00', 10), 'invalid_request'],
      [priceEdit('12.00', '10.12345'), 'invalid_request'],
      // The field.
      [{...titleEdit('x'), field: 'nope'}, 'invalid_field'],
      [{...priceEdit('12.00'), field: 'title'}, 'invalid_field'],
      [{...titleEdit('12.00'), field: 'price'}, 'invalid_field'],
      // A field not edited yet - the SKU (stage 9, step 2); the vendor and
      // the tags are edited since steps 1 and 3 (I-169).
      [{...titleEdit('x'), field: 'sku'}, 'invalid_field'],
      [{...titleEdit('x'), field: 'ext_note'}, 'invalid_field'],
    ];
    for (const [body, error] of cases) {
      const answer = await post('', body);
      assert.deepEqual(answer, {status: 400, body: {error}}, JSON.stringify(body));
    }

    const values = [
      [titleEdit(''), 'required'],
      [titleEdit('x'.repeat(256)), 'max_length'],
      [titleEdit('two\nlines'), 'control_characters'],
      [titleEdit(12), 'type'],
      [priceEdit('12.345'), 'decimals'],
      [priceEdit('-1'), 'min'],
      [priceEdit(12.5), 'type'],
      [priceEdit(null), 'required'],
    ];
    for (const [body, reason] of values) {
      const answer = await post('', body);
      assert.deepEqual(answer, {status: 400, body: {error: 'invalid_value', reason}}, JSON.stringify(body));
    }

    assert.deepEqual(await journalSize(), {changes: 0, batches: 0});
    assert.equal(queue.calls.length, 0);
  });

  // Digits after the point are the shop's currency's: none for yen.
  await withServer({currency: 'JPY'}, async ({post}) => {
    assert.deepEqual(await post('', priceEdit('1200.5')), {status: 400, body: {error: 'invalid_value', reason: 'decimals'}});
    assert.equal((await post('', priceEdit('1200'))).status, 201);
  });
});

test('an edit of what this shop\'s mirror does not hold is 404, and no extension is asked about it', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const asked = [];
  const hooks = new Hooks({log: silentLog()});
  hooks.addFilter('change.value', (value, ctx, args) => {
    asked.push(args);
    return value;
  }, 10, 'diagnostics');

  await withServer({hooks}, async ({post, queue}) => {
    for (const body of [
      {...titleEdit('x'), entityId: 999},
      priceEdit('12.00', '10.00', 9999),
      // Shop B's product and variant, asked for through shop A.
      {...titleEdit('x'), entityId: FOREIGN},
      priceEdit('12.00', '10.00', FOREIGN_VARIANT),
      // A product's id as a variant's, and the other way round.
      priceEdit('12.00', '10.00', SINGLE),
      {...titleEdit('x'), entityId: SINGLE_VARIANT},
    ]) {
      assert.deepEqual(await post('', body), {status: 404, body: {error: 'not_found'}}, JSON.stringify(body));
    }

    assert.deepEqual(asked, []);
    assert.equal(queue.calls.length, 0);
  });
  assert.deepEqual(await journalSize(SHOP_A), {changes: 0, batches: 0});
  assert.deepEqual(await journalSize(SHOP_B), {changes: 0, batches: 0});
});

// ─── The change.value filter ──────────────────────────────────────────────────

test('change.value: an extension that refuses the value is 422 in its own words, and nothing is written', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const asked = [];
  const hooks = new Hooks({log: silentLog()});
  hooks.addFilter('change.value', (value, ctx, args) => {
    asked.push({shopId: ctx.shop.id, userId: ctx.userId, value, args});
    // The value as checked: money in the currency's digits, "0" is "0.00" (D-109).
    if (value === '0.00') throw new Error('A price of 0 is not allowed');
    if (value === '1.00') throw 'Not with a string either';
    return value;
  }, 10, 'diagnostics');

  await withServer({hooks}, async ({post, queue}) => {
    assert.deepEqual(await post('', priceEdit('0')), {
      status: 422,
      body: {error: 'refused', extension: 'diagnostics', message: 'A price of 0 is not allowed'},
    });
    assert.deepEqual(asked, [{
      shopId: SHOP_A,
      userId: 'staff-a',
      value: '0.00',
      args: {entity: 'variant', entityId: SINGLE_VARIANT, field: 'price', oldValue: '10.00'},
    }]);

    assert.deepEqual(await post('', priceEdit('1')), {
      status: 422,
      body: {error: 'refused', extension: 'diagnostics', message: 'Not with a string either'},
    });

    assert.deepEqual(await journalSize(), {changes: 0, batches: 0});
    assert.equal(queue.calls.length, 0);

    // A value it lets through is an edit like any other.
    assert.equal((await post('', priceEdit('5'))).status, 201);
  });
});

// PLAN, stage 3, acceptance: the test filter of the Diagnostics extension
// refuses a price of 0 with a clear message. The extension as it ships, loaded
// the way the app loads it - in development; in production it is not there.
test('the Diagnostics extension refuses a price of 0 through the edit API in its own words; in production there is no such rule', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const words = JSON.parse(readFileSync(new URL('../ext/diagnostics/languages/en.json', import.meta.url), 'utf8')).price_zero_refused;
  assert.match(words, /price of 0/);

  const devHooks = new Hooks({log: silentLog()});
  await loadExtensions({config: testConfig({NODE_ENV: 'development'}), log: silentLog(), hooks: devHooks});
  await withServer({hooks: devHooks}, async ({post, queue}) => {
    for (const zero of ['0', '0.00']) {
      assert.deepEqual(await post('', priceEdit(zero)), {
        status: 422,
        body: {error: 'refused', extension: 'diagnostics', message: words},
      }, zero);
    }
    assert.deepEqual(await journalSize(), {changes: 0, batches: 0});
    assert.equal(queue.calls.length, 0);

    assert.equal((await post('', priceEdit('0.01'))).status, 201);
    assert.equal((await post('', titleEdit('0'))).status, 201, 'a title of 0 is a title');
  });

  const prodHooks = new Hooks({log: silentLog()});
  const registry = await loadExtensions({config: testConfig({NODE_ENV: 'production'}), log: silentLog(), hooks: prodHooks});
  assert.equal(registry.loaded.some((extension) => extension.slug === 'diagnostics'), false);
  await withServer({hooks: prodHooks}, async ({post}) => {
    assert.equal((await post('', priceEdit('0', '0.01'))).status, 201, 'no test rule in production: 0 is a price');
  });
});

test('change.value may change the value: the journal keeps and the answer shows what it returned; a value outside the rules is refused', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const hooks = new Hooks({log: silentLog()});
  hooks.addFilter('change.value', (value, ctx, {field}) => {
    if (field === 'price' && value === '12.49') return '12.00';
    if (field === 'price' && value === '99.00') return 99;
    return undefined; // no change
  }, 10, 'custom_round');

  const log = silentLog();
  await withServer({hooks, log}, async ({post, queue}) => {
    const rounded = await post('', priceEdit('12.49'));
    assert.equal(rounded.status, 201);
    assert.equal(rounded.body.change.newValue, '12.00');
    assert.equal((await repoOf(SHOP_A).changes.byId(rounded.body.change.id)).new_value, '12.00');

    const untouched = await post('', titleEdit('Kept as typed'));
    assert.equal(untouched.body.change.newValue, 'Kept as typed');

    assert.deepEqual(await post('', priceEdit('99')), {status: 422, body: {error: 'refused', extension: null, reason: 'type'}});
    assert.deepEqual(await journalSize(), {changes: 2, batches: 2});
    assert.equal(queue.calls.length, 2);
    assert.ok(log.entries.some((entry) => entry.level === 'warn' && entry.d?.reason === 'type'));
  });
});

// ─── The queue ────────────────────────────────────────────────────────────────

test('a write queue that is down: the edit is kept, logged, and the answer says it was not queued', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const log = silentLog();
  await withServer({queue: recordingQueue({fail: true}), log}, async ({post}) => {
    const {status, body} = await post('', titleEdit('Still kept'));
    assert.equal(status, 201);
    assert.equal(body.queued, false);
    const change = await repoOf(SHOP_A).changes.byId(body.change.id);
    assert.equal(change.status, 'pending');

    const logged = log.entries.find((entry) => entry.m === 'Write job not queued');
    assert.equal(logged.level, 'error');
    assert.deepEqual([logged.d.shopId, logged.d.batchId], [SHOP_A, Number(change.batch_id)]);
  });
});

// ─── A second edit and the poll ───────────────────────────────────────────────

test('a second edit, by another staff member, replaces the waiting first; the poll shows the first replaced by it', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const queue = recordingQueue();
  const first = await withServer({queue, userId: 'staff-a'}, ({post}) => post('', priceEdit('12.00')));
  const second = await withServer({queue, userId: 'staff-b'}, ({post}) => post('', priceEdit('15.00', '12.00')));

  assert.equal(second.status, 201);
  assert.equal(second.body.replaced, first.body.change.id);
  // The base stays what Shopify is expected to hold: the 12 never went out.
  assert.equal(second.body.change.oldValue, '10.00');

  const polled = await withServer({userId: 'staff-a'}, ({get}) => get(`/status?ids=${first.body.change.id},${second.body.change.id}`));
  assert.equal(polled.status, 200);
  assert.deepEqual(
    polled.body.changes.map((change) => [change.id, change.status, change.replacedBy]),
    [[first.body.change.id, 'discarded', second.body.change.id], [second.body.change.id, 'pending', null]]
  );

  const repo = repoOf(SHOP_A);
  const firstBatch = await repo.batches.byId((await repo.changes.byId(first.body.change.id)).batch_id);
  const secondBatch = await repo.batches.byId((await repo.changes.byId(second.body.change.id)).batch_id);
  assert.deepEqual([firstBatch.status, firstBatch.actor], ['cancelled', 'staff-a']);
  assert.deepEqual([secondBatch.status, secondBatch.actor], ['pending', 'staff-b']);
  assert.deepEqual(queue.calls.map((call) => call.job.batchId), [Number(firstBatch.id), Number(secondBatch.id)]);
});

test('the poll: up to 100 ids, each once; ids the journal does not hold are left out; a malformed list is 400', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async ({post, get}) => {
    const {body: {change}} = await post('', titleEdit('Polled'));

    assert.deepEqual((await get(`/status?ids=${change.id}`)).body.changes.map((c) => c.id), [change.id]);
    assert.deepEqual((await get(`/status?ids=${change.id},${change.id}`)).body.changes.map((c) => c.id), [change.id]);
    assert.deepEqual((await get(`/status?ids=${change.id},987654321`)).body.changes.map((c) => c.id), [change.id]);

    const hundred = Array.from({length: STATUS_IDS_MAX}, (_, i) => change.id + i);
    assert.equal((await get(`/status?ids=${hundred.join(',')}`)).status, 200);

    for (const query of [
      '', '?ids=', '?ids=abc', '?ids=0', '?ids=-1', '?ids=1.5', '?ids=1,,2', '?ids=1,', '?ids=%201',
      '?ids=1&ids=2', `?ids=${[...hundred, change.id + STATUS_IDS_MAX].join(',')}`,
    ]) {
      assert.deepEqual(await get(`/status${query}`), {status: 400, body: {error: 'invalid_ids'}}, query);
    }
  });
});

test('another shop\'s change is out of reach: its journal is its own', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const foreign = await withServer({shopId: SHOP_B}, ({post}) =>
    post('', {entity: 'product', entityId: FOREIGN, field: 'title', oldValue: `Product ${FOREIGN}`, newValue: 'B only'}));
  assert.equal(foreign.status, 201);
  const id = foreign.body.change.id;
  assert.equal(await repoOf(SHOP_A).changes.byId(id), null, 'shop A has no change with that id');

  await withServer({shopId: SHOP_A}, async ({get, post}) => {
    assert.deepEqual(await get(`/status?ids=${id}`), {status: 200, body: {changes: []}});
    for (const action of ['take_shopify', 'overwrite']) {
      assert.deepEqual(await post(`/${id}/resolve`, {action}), {status: 404, body: {error: 'not_found'}}, action);
    }
  });
  assert.equal((await repoOf(SHOP_B).changes.byId(id)).status, 'pending', 'and shop B\'s change is untouched');
});

// ─── Out of a conflict or a failure ───────────────────────────────────────────

test('take Shopify\'s value: a conflict closes as discarded and its batch is settled; nothing else can be', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const repo = repoOf(SHOP_A);
  await withServer({}, async ({post}) => {
    const conflict = await conflicted(post);
    const taken = await post(`/${conflict}/resolve`, {action: 'take_shopify'});
    assert.equal(taken.status, 200);
    assert.deepEqual(
      {status: taken.body.change.status, remoteValue: taken.body.change.remoteValue, replacedBy: taken.body.change.replacedBy},
      {status: 'discarded', remoteValue: '11.00', replacedBy: null}
    );
    assert.equal((await repo.batches.byId((await repo.changes.byId(conflict)).batch_id)).status, 'cancelled');

    // A failure has its own two ways out (I-088): dismiss and retry.
    const failed = await failedEdit(post, titleEdit('Fails'));
    const pending = (await post('', titleEdit('Waiting'))).body.change.id;
    const applied = (await post('', priceEdit('20.00'))).body.change.id;
    await repo.changes.markSending(applied);
    await repo.changes.markApplied(applied);
    for (const id of [failed, pending, applied, conflict]) {
      assert.deepEqual(await post(`/${id}/resolve`, {action: 'take_shopify'}), {status: 409, body: {error: 'not_resolvable'}}, String(id));
    }
    assert.equal((await repo.changes.byId(pending)).status, 'pending');
    assert.equal((await repo.changes.byId(failed)).status, 'failed');

    assert.deepEqual(await post('/987654321/resolve', {action: 'take_shopify'}), {status: 404, body: {error: 'not_found'}});
    for (const [path, body] of [
      ['/abc/resolve', {action: 'take_shopify'}],
      ['/0/resolve', {action: 'take_shopify'}],
      [`/${pending}/resolve`, {action: 'keep'}],
      [`/${pending}/resolve`, {}],
      [`/${pending}/resolve`, []],
    ]) {
      assert.deepEqual(await post(path, body), {status: 400, body: {error: 'invalid_request'}}, `${path} ${JSON.stringify(body)}`);
    }
  });
});

test('overwrite: a new edit with the wanted value, expecting what Shopify held at the conflict; the conflict closes, replaced by it', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const repo = repoOf(SHOP_A);
  const queue = recordingQueue();
  await withServer({queue, userId: 'staff-b'}, async ({post}) => {
    const conflict = await conflicted(post, '12.00', '11.00');
    const calls = queue.calls.length;

    const {status, body} = await post(`/${conflict}/resolve`, {action: 'overwrite'});
    assert.equal(status, 201);
    assert.deepEqual(
      {status: body.change.status, oldValue: body.change.oldValue, newValue: body.change.newValue, afterId: body.change.afterId, replaced: body.replaced, queued: body.queued},
      {status: 'pending', oldValue: '11.00', newValue: '12.00', afterId: null, replaced: null, queued: true}
    );

    const closed = await repo.changes.byId(conflict);
    assert.deepEqual([closed.status, closed.replaced_by, closed.remote_value_at_conflict], ['discarded', body.change.id, '11.00']);
    assert.equal((await repo.batches.byId(closed.batch_id)).status, 'cancelled');

    const batch = await repo.batches.byId((await repo.changes.byId(body.change.id)).batch_id);
    assert.deepEqual([batch.status, batch.actor], ['pending', 'staff-b']);
    assert.deepEqual(queue.calls.slice(calls).map((call) => call.job.batchId), [Number(batch.id)]);

    // Resolved once: the second click finds it closed.
    assert.deepEqual(await post(`/${conflict}/resolve`, {action: 'overwrite'}), {status: 409, body: {error: 'not_resolvable'}});
  });
});

test('overwrite refuses a conflict behind a newer edit of its field, a failure, and a value an extension now refuses', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const repo = repoOf(SHOP_A);
  const hooks = new Hooks({log: silentLog()});
  let refusing = false;
  let asked = 0;
  hooks.addFilter('change.value', (value) => {
    asked += 1;
    if (refusing) throw new Error('Prices are frozen');
    return value;
  }, 10, 'diagnostics');

  await withServer({hooks}, async ({post}) => {
    // A newer edit of the field, waiting and then applied: overwriting the
    // older conflict would undo it.
    const older = await conflicted(post, '12.00', '11.00');
    const newer = (await post('', priceEdit('13.00', '11.00'))).body.change.id;
    assert.deepEqual(await post(`/${older}/resolve`, {action: 'overwrite'}), {status: 409, body: {error: 'superseded'}});
    await repo.changes.markSending(newer);
    await repo.changes.markApplied(newer);
    assert.deepEqual(await post(`/${older}/resolve`, {action: 'overwrite'}), {status: 409, body: {error: 'superseded'}});
    assert.equal((await repo.changes.byId(older)).status, 'conflict', 'left as it was');

    // A failure is let go with take_shopify, or edited again - not overwritten,
    // and no extension is asked about it.
    const failed = (await post('', titleEdit('Fails'))).body.change.id;
    await repo.changes.markSending(failed);
    await repo.changes.markFailed(failed, 'Title is too long');
    const askedBefore = asked;
    assert.deepEqual(await post(`/${failed}/resolve`, {action: 'overwrite'}), {status: 409, body: {error: 'not_resolvable'}});
    assert.equal(asked, askedBefore);

    // The overwrite goes through change.value like any edit.
    await repo.changes.table().del();
    const conflict = await conflicted(post, '14.00', '11.00');
    const before = await journalSize();
    refusing = true;
    assert.deepEqual(await post(`/${conflict}/resolve`, {action: 'overwrite'}), {
      status: 422,
      body: {error: 'refused', extension: 'diagnostics', message: 'Prices are frozen'},
    });
    assert.deepEqual(await journalSize(), before, 'nothing new in the journal');
    assert.equal((await repo.changes.byId(conflict)).status, 'conflict');
  });
});

test('dismiss: a failure closes as discarded, its error kept, its batch settled; only a failure can be dismissed', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const repo = repoOf(SHOP_A);
  await withServer({}, async ({post}) => {
    const failed = await failedEdit(post, priceEdit('12.00'), 'Price is invalid');
    const dismissed = await post(`/${failed}/resolve`, {action: 'dismiss'});
    assert.equal(dismissed.status, 200);
    assert.deepEqual(
      {status: dismissed.body.change.status, error: dismissed.body.change.error, replacedBy: dismissed.body.change.replacedBy},
      {status: 'discarded', error: 'Price is invalid', replacedBy: null}
    );
    assert.equal((await repo.batches.byId((await repo.changes.byId(failed)).batch_id)).status, 'cancelled');

    const conflict = await conflicted(post, '13.00');
    const pending = (await post('', titleEdit('Waiting'))).body.change.id;
    for (const id of [failed, conflict, pending]) {
      assert.deepEqual(await post(`/${id}/resolve`, {action: 'dismiss'}), {status: 409, body: {error: 'not_resolvable'}}, String(id));
    }
    assert.equal((await repo.changes.byId(conflict)).status, 'conflict');
  });
});

test('retry: a new edit with the same value, expecting what the mirror holds now; the failure closes, replaced by it', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const repo = repoOf(SHOP_A);
  const queue = recordingQueue();
  try {
    await withServer({queue, userId: 'staff-b'}, async ({post}) => {
      const failed = await failedEdit(post, priceEdit('12.00'), 'network');
      // Since the edit was made, a webhook brought another price into the mirror.
      await repo.variants.table().where({id: SINGLE_VARIANT}).update({price: '10.5'});
      const calls = queue.calls.length;

      const {status, body} = await post(`/${failed}/resolve`, {action: 'retry'});
      assert.equal(status, 201);
      assert.deepEqual(
        {status: body.change.status, oldValue: body.change.oldValue, newValue: body.change.newValue, afterId: body.change.afterId, replaced: body.replaced, queued: body.queued},
        {status: 'pending', oldValue: '10.50', newValue: '12.00', afterId: null, replaced: null, queued: true}
      );

      const closed = await repo.changes.byId(failed);
      assert.deepEqual([closed.status, closed.replaced_by, closed.error], ['discarded', body.change.id, 'network']);
      assert.equal((await repo.batches.byId(closed.batch_id)).status, 'cancelled');
      const batch = await repo.batches.byId((await repo.changes.byId(body.change.id)).batch_id);
      assert.deepEqual([batch.status, batch.actor], ['pending', 'staff-b']);
      assert.deepEqual(queue.calls.slice(calls).map((call) => call.job.batchId), [Number(batch.id)]);

      // Retried once: the second click finds it closed. A conflict is not retried.
      assert.deepEqual(await post(`/${failed}/resolve`, {action: 'retry'}), {status: 409, body: {error: 'not_resolvable'}});
      const conflict = await conflicted(post, '14.00');
      assert.deepEqual(await post(`/${conflict}/resolve`, {action: 'retry'}), {status: 409, body: {error: 'not_resolvable'}});
    });
  } finally {
    await repo.variants.table().where({id: SINGLE_VARIANT}).update({price: '10.00'});
  }
});

test('retry refuses a failure behind a newer edit, a value an extension now refuses, and a row the mirror no longer holds', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const repo = repoOf(SHOP_A);
  const hooks = new Hooks({log: silentLog()});
  let refusing = false;
  hooks.addFilter('change.value', (value) => {
    if (refusing) throw new Error('Titles are frozen');
    return value;
  }, 10, 'diagnostics');

  await withServer({hooks}, async ({post}) => {
    const older = await failedEdit(post, titleEdit('Older'));
    await post('', titleEdit('Newer'));
    assert.deepEqual(await post(`/${older}/resolve`, {action: 'retry'}), {status: 409, body: {error: 'superseded'}});
    assert.equal((await repo.changes.byId(older)).status, 'failed', 'left as it was');

    await repo.changes.table().del();
    const failed = await failedEdit(post, titleEdit('Frozen'));
    const before = await journalSize();
    refusing = true;
    assert.deepEqual(await post(`/${failed}/resolve`, {action: 'retry'}), {
      status: 422,
      body: {error: 'refused', extension: 'diagnostics', message: 'Titles are frozen'},
    });
    assert.deepEqual(await journalSize(), before, 'nothing new in the journal');
    assert.equal((await repo.changes.byId(failed)).status, 'failed');
    refusing = false;

    // Deleted in Shopify since: nothing to expect a value from.
    const gone = await failedEdit(post, priceEdit('12.00', '10.00', GONE_VARIANT));
    await repo.mirror.deleteProducts([GONE]);
    assert.deepEqual(await post(`/${gone}/resolve`, {action: 'retry'}), {status: 404, body: {error: 'not_found'}});
    assert.equal((await repo.changes.byId(gone)).status, 'failed');
  });
});

// ─── The limit of a title (S-53) ──────────────────────────────────────────────

test('a title of up to 255 characters is taken, a longer one refused with 400 - characters, not bytes (S-53)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async ({post}) => {
    for (const title of ['a'.repeat(255), 'é'.repeat(255), '🏂'.repeat(255)]) {
      const {status, body} = await post('', titleEdit(title));
      assert.equal(status, 201, `${[...title].length} characters, ${Buffer.byteLength(title)} bytes`);
      assert.equal(body.change.newValue, title);
      assert.equal((await repoOf(SHOP_A).changes.byId(body.change.id)).new_value, title, 'kept whole in the journal');
    }
    for (const title of ['a'.repeat(256), 'é'.repeat(256), '🏂'.repeat(256)]) {
      assert.deepEqual(await post('', titleEdit(title)), {status: 400, body: {error: 'invalid_value', reason: 'max_length'}});
    }
  });
});

// ─── In the app ───────────────────────────────────────────────────────────────

test('in the app the edit API is behind the session middleware: no token is 401', async () => {
  const auth = asAuth({
    async verifySessionToken() {
      throw new Error('never reached without a token');
    },
    shopDomainFromPayload() {
      return 'no-such-shop-sbe-test.myshopify.com';
    },
  });
  const app = createApp({config, log: silentLog(), hooks: new Hooks({log: silentLog()}), auth});
  const server = app.listen(0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    for (const [method, path] of [['POST', '/api/changes'], ['GET', '/api/changes/status?ids=1'], ['POST', '/api/changes/1/resolve']]) {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: method === 'POST' ? {'Content-Type': 'application/json'} : {},
        body: method === 'POST' ? JSON.stringify(titleEdit('x')) : undefined,
      });
      assert.deepEqual({path, status: response.status, body: await response.json()}, {path, status: 401, body: {error: 'missing_session_token'}});
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ─── The write queue ──────────────────────────────────────────────────────────
//
// On a queue name of its own under the tests' prefix, so no worker - the dev
// one included - takes these jobs.

test('the write queue: one job per shop (I-100), named and carrying the shop and the batch it was queued for; another edit of the shop adds nothing while it waits', async (t) => {
  const redis = await connectRedis(config);
  if (!redis) return t.skip('Redis is not reachable - start it with "docker compose up -d"');

  const {Queue} = await import('bullmq');
  const queue = new Queue('write-dedup-test', {connection: redis, prefix: config.redis.queuePrefix});
  await queue.obliterate({force: true}).catch(() => {});

  try {
    assert.match(config.redis.queuePrefix, /^sbe-test:/, 'never the live prefix');
    const job = {shopId: SHOP_A, shopDomain: 'example.myshopify.com', batchId: 42};
    const first = await enqueueWrite(config, job, queue);
    const again = await enqueueWrite(config, job, queue);
    const sameShop = await enqueueWrite(config, {...job, batchId: 43}, queue);
    const otherShop = await enqueueWrite(config, {shopId: SHOP_A + 1, shopDomain: 'other.myshopify.com', batchId: 44}, queue);

    // While the shop's job waits, its next edit is the same job: the job takes
    // the shop's open batches when it runs.
    assert.equal(again.id, first.id);
    assert.equal(sameShop.id, first.id);
    assert.notEqual(otherShop.id, first.id, 'another shop has a job of its own');
    assert.equal(await queue.getWaitingCount(), 2);

    const stored = await queue.getJob(first.id);
    assert.equal(stored.name, WRITE_JOB.BATCH);
    assert.deepEqual(stored.data, job, 'named after the batch it was first queued for');
    assert.equal(await queue.getDeduplicationJobId(writeDeduplicationId(SHOP_A)), first.id);
    assert.equal(writeDeduplicationId(SHOP_A), `write-${SHOP_A}`);
    assert.doesNotMatch(writeDeduplicationId(SHOP_A), /:/, 'BullMQ refuses a colon in a custom id');
  } finally {
    await queue.obliterate({force: true}).catch(() => {});
    await queue.close();
    redis.disconnect();
  }
});
