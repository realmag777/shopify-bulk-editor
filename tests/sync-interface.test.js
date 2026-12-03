// Step 9: what the interface is told about syncing, the full sync button, and
// the pause switch of D-045 - since stage 3 with its twin, the pause of
// writing to Shopify (D-069), and the Diagnostics test filter that refuses a
// price of 0 (PLAN, stage 3).
//
// The routes are driven over real HTTP on an ephemeral port, as the rest of
// the HTTP tests are; the status reader and the button run against a fake
// queue that answers the way BullMQ's deduplication does.

import test from 'node:test';
import assert from 'node:assert/strict';

import express from 'express';

import {readFileSync, writeFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {apiSystemRouter} from '../src/http/routes/api-system.js';
import {BUSINESS_FILE, getBusinessConfig, resetBusinessConfigCache} from '../src/core/points/business.js';
import {
  readSyncStatus,
  requestFullSync,
  fullSyncDeduplicationId,
  FULL_SYNC_KEY,
  RECONCILE_KEY,
  DELETION_WATCH_KEY,
  SYNC_RUNS_KEY,
  SYNC_JOB,
} from '../src/workers/sync.js';
import {IGNORED_WEBHOOKS_KEY} from '../src/workers/shop-guard.js';
import {PRODUCT_WEBHOOKS_PAUSED_KEY} from '../src/workers/webhook.js';
import {WRITES_PAUSED_KEY} from '../src/workers/write.js';
import diagnostics from '../ext/diagnostics/index.js';
import {validateTool} from '../src/core/tools/registry.js';
import {testConfig, silentLog} from './helpers/env.js';
import {shopRow, ctxShop} from './helpers/shop.js';
import {asCoreRepo, asTenantRepo, asAuth} from './helpers/fakes.js';

const config = testConfig();
const devConfig = testConfig({NODE_ENV: 'development'});
const ROW = shopRow({id: 91, shop_domain: 'sync-interface.myshopify.com'});

function memoryCtx(initial = {}, {mirror = {products: 15, variants: 20}} = {}) {
  const state = new Map(Object.entries(initial));
  const options = new Map();
  return {
    state,
    options,
    shop: ctxShop(ROW),
    userId: 'staff-7',
    repo: asTenantRepo({
      // The database's clock; notices are judged against it (D-050).
      clock: {now: async () => new Date('2026-09-23T13:00:00.000Z')},
      syncState: {
        get: async (key) => state.get(key) ?? null,
        set: async (key, value) => {
          state.set(key, value);
        },
      },
      options: {
        get: async (key, fallback = null) => (options.has(key) ? options.get(key) : fallback),
        set: async (key, value) => {
          options.set(key, value);
        },
      },
      mirror: {counts: async () => mirror},
      // The shop's lab: nothing switched on (stage 7, step 2).
      lab: {enabled: async () => new Set()},
    }),
    // No copy of a subscription: the default plan (stage 7, step 2).
    points: {plan: async () => null},
  };
}

// BullMQ, as far as these two functions use it: a deduplication key that names
// the unfinished job, the job's state, and add().
function fakeQueue({pending = null} = {}) {
  const added = [];
  return {
    added,
    async getDeduplicationJobId(id) {
      return pending && id === fullSyncDeduplicationId(ROW.id) ? pending.id : null;
    },
    async getJob(id) {
      if (!pending || id !== pending.id) return null;
      return {
        data: {reason: pending.reason},
        // As BullMQ reads it from the job's hash: a string.
        priority: pending.priority ?? '0',
        getState: async () => pending.state,
        changePriority: async ({priority}) => {
          pending.lifted = priority;
          pending.state = priority === 0 ? 'waiting' : 'prioritized';
        },
      };
    },
    async add(name, data, opts) {
      added.push({name, data, opts});
      return {id: 'job-new'};
    },
  };
}

// ─── What the status says ─────────────────────────────────────────────────────

// lastDeletionAt is written by the worker and judged here, in the web: both on
// the database's clock (D-050). This process's clock is days away from the
// fake database's, so judging by it would give another answer.
test('without an explicit time the notices are judged by the database clock', async () => {
  const ctx = memoryCtx({
    [DELETION_WATCH_KEY]: {lastDeletionAt: '2026-09-20T12:00:00.000Z', consecutiveDrifts: 0},
  });
  ctx.repo.clock.now = async () => new Date('2026-09-30T12:00:00.000Z');

  const status = await readSyncStatus(config, ctx, {queue: fakeQueue()});

  assert.equal(status.deletionNotice.daysSinceDeletion, 10);
});

test('the status brings the full sync, the reconciliation, both notices and the recent runs together', async () => {
  const now = Date.parse('2026-09-30T12:00:00Z');
  const ctx = memoryCtx({
    [FULL_SYNC_KEY]: {status: 'done', parsedProducts: 15, cost: {requested: 23, actual: 23, requests: 3, throttled: 0}},
    [RECONCILE_KEY]: {highWater: '2026-09-23T12:13:03Z', lastOutcome: 'applied'},
    [DELETION_WATCH_KEY]: {lastDeletionAt: '2026-09-20T12:00:00.000Z', consecutiveDrifts: 0},
    [IGNORED_WEBHOOKS_KEY]: {count: 3, lastAt: '2026-09-22T17:00:00.000Z', lastTopic: 'products/update', shopStatus: 'uninstalled'},
    [SYNC_RUNS_KEY]: [{kind: 'reconcile', outcome: 'applied'}],
  });

  const status = await readSyncStatus(config, ctx, {queue: fakeQueue(), now});

  assert.equal(status.fullSync.status, 'done');
  assert.deepEqual(status.fullSync.cost, {requested: 23, actual: 23, requests: 3, throttled: 0});
  assert.equal(status.fullSyncQueued, null);
  assert.equal(status.reconcile.highWater, '2026-09-23T12:13:03Z');
  // Ten days without a removal pass: the calm notice of D-046, with the date.
  assert.equal(status.deletionNotice.reason, 'no_deletion_recently');
  assert.equal(status.deletionNotice.daysSinceDeletion, 10);
  assert.equal(status.deletionNotice.lastDeletionAt, '2026-09-20T12:00:00.000Z');
  assert.equal(status.webhooksIgnored.count, 3);
  assert.deepEqual(status.runs, [{kind: 'reconcile', outcome: 'applied'}]);
  assert.deepEqual(status.mirror, {products: 15, variants: 20});
});

test('a queued or running full sync is reported; a finished one is not', async () => {
  for (const state of ['waiting', 'active', 'delayed']) {
    const status = await readSyncStatus(config, memoryCtx(), {
      queue: fakeQueue({pending: {id: 'job-5', state, reason: 'manual'}}),
    });
    assert.deepEqual(status.fullSyncQueued, {jobId: 'job-5', state, reason: 'manual'});
  }

  for (const state of ['completed', 'failed']) {
    const status = await readSyncStatus(config, memoryCtx(), {
      queue: fakeQueue({pending: {id: 'job-5', state, reason: 'manual'}}),
    });
    assert.equal(status.fullSyncQueued, null);
  }
});

test('a shop with nothing yet gets empty answers, not errors', async () => {
  const status = await readSyncStatus(config, memoryCtx(), {queue: fakeQueue()});

  assert.equal(status.fullSync, null);
  assert.equal(status.reconcile, null);
  assert.equal(status.deletionNotice, null);
  assert.equal(status.webhooksIgnored, null);
  assert.deepEqual(status.runs, []);
});

// ─── The button ───────────────────────────────────────────────────────────────

test('the button queues a full sync with ctx.shop, deduplicated per shop', async () => {
  const queue = fakeQueue();
  const result = await requestFullSync(config, memoryCtx(), {queue});

  assert.deepEqual(result, {queued: true, alreadyQueued: false, jobId: 'job-new'});
  assert.equal(queue.added.length, 1);
  assert.equal(queue.added[0].name, SYNC_JOB.FULL);
  assert.deepEqual(queue.added[0].data, {shopId: 91, shopDomain: 'sync-interface.myshopify.com', reason: 'manual'});
  assert.deepEqual(queue.added[0].opts, {deduplication: {id: 'full_sync-91'}});
});

test('pressing it while one is unfinished adds nothing and says so', async () => {
  const queue = fakeQueue({pending: {id: 'job-5', state: 'active', reason: 'hourly'}});
  const result = await requestFullSync(config, memoryCtx(), {queue});

  assert.deepEqual(result, {queued: false, alreadyQueued: true, jobId: 'job-5', state: 'active', reason: 'hourly'});
  assert.deepEqual(queue.added, []);
});

test('pressing it while the backfill of descriptions waits below the rest lifts that one to the plain list; a running one is left alone (R-157 b)', async () => {
  const waiting = {id: 'job-7', state: 'prioritized', reason: 'description_backfill', priority: '100'};
  const queue = fakeQueue({pending: waiting});
  assert.deepEqual(await requestFullSync(config, memoryCtx(), {queue}),
    {queued: false, alreadyQueued: true, jobId: 'job-7', state: 'waiting', reason: 'description_backfill'});
  assert.equal(waiting.lifted, 0);
  assert.deepEqual(queue.added, []);

  const running = {id: 'job-8', state: 'active', reason: 'description_backfill', priority: '100'};
  await requestFullSync(config, memoryCtx(), {queue: fakeQueue({pending: running})});
  assert.equal(running.lifted, undefined);
});

// ─── The routes, over HTTP ────────────────────────────────────────────────────

// The button's route is mounted in development only (Q-055), so the routes are
// served with the development config unless a test says otherwise.
async function serve(ctx, {syncStatus, startFullSync, withConfig = devConfig}) {
  const app = express();
  app.use(express.json());
  // Stands in for the session middleware: a verified shop, or none yet.
  app.use((req, res, next) => {
    req.ctx = ctx;
    req.session = {shopDomain: ROW.shop_domain, token: 'not-used'};
    next();
  });
  app.use('/api/system', apiSystemRouter({config: withConfig, auth: {}, log: silentLog(), syncStatus, startFullSync}));

  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return {server, base: `http://127.0.0.1:${server.address().port}/api/system`};
}

test('GET and POST /api/system/sync answer with the status and the button result', async () => {
  const ctx = memoryCtx();
  const seen = [];
  const {server, base} = await serve(ctx, {
    syncStatus: async (_config, requestCtx) => {
      seen.push(requestCtx);
      return {fullSync: {status: 'done'}};
    },
    startFullSync: async (_config, _ctx, {reason}) => ({queued: true, alreadyQueued: false, jobId: 'j', reason}),
  });

  try {
    const got = await fetch(`${base}/sync`);
    assert.equal(got.status, 200);
    assert.deepEqual(await got.json(), {fullSync: {status: 'done'}});
    assert.equal(seen[0], ctx, 'the status is read for the verified shop');

    const posted = await fetch(`${base}/sync`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'});
    assert.equal(posted.status, 202);
    assert.equal((await posted.json()).reason, 'manual');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('an already queued sync answers 200, not 202', async () => {
  const {server, base} = await serve(memoryCtx(), {
    syncStatus: async () => ({}),
    startFullSync: async () => ({queued: false, alreadyQueued: true, jobId: 'j5', state: 'active'}),
  });

  try {
    const posted = await fetch(`${base}/sync`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'});
    assert.equal(posted.status, 200);
    assert.equal((await posted.json()).alreadyQueued, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('outside development the owner can start a full sync too (D-131; it was development only, Q-055), and the status still answers', async () => {
  for (const env of ['production', 'test']) {
    const queued = [];
    const {server, base} = await serve(memoryCtx(), {
      syncStatus: async () => ({fullSync: {status: 'done'}}),
      startFullSync: async (config, ctx, options) => { queued.push(options.reason); return {queued: true, jobId: 'full_sync-1'}; },
      withConfig: testConfig({NODE_ENV: env}),
    });

    try {
      const posted = await fetch(`${base}/sync`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'});
      assert.equal(posted.status, 202, env);
      assert.deepEqual(queued, ['manual'], env);
      const got = await fetch(`${base}/sync`);
      assert.equal(got.status, 200, env);
      assert.deepEqual(await got.json(), {fullSync: {status: 'done'}});
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }
});

test('the sync routes need a provisioned shop', async () => {
  const {server, base} = await serve(null, {
    syncStatus: async () => assert.fail('must not be called without a shop'),
    startFullSync: async () => assert.fail('must not be called without a shop'),
  });

  try {
    for (const method of ['GET', 'POST']) {
      const response = await fetch(`${base}/sync`, {method, headers: {'Content-Type': 'application/json'}, body: method === 'POST' ? '{}' : undefined});
      assert.equal(response.status, 409);
      assert.deepEqual(await response.json(), {error: 'shop_not_ready'});
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ─── Reinstall after an uninstall (I-065) ─────────────────────────────────────
//
// The database survives an uninstall, so the session middleware still builds a
// context for the shop - and /status used to decide "installed" from the
// database alone. The shop stayed `uninstalled`, without a token, and D-047's
// full sync never ran.

async function statusWith(row, {payload = undefined, noteIdTokenIssued = undefined, log = silentLog()} = {}) {
  const installs = [];
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.ctx = memoryCtx();
    req.session = {shopDomain: row.shop_domain, token: 'fresh-id-token', ...(payload ? {payload} : {})};
    next();
  });
  app.use('/api/system', apiSystemRouter({
    config,
    auth: asAuth({
      installOrRefreshShop: async (args) => {
        installs.push(args);
        return {...row, status: 'active'};
      },
    }),
    log,
    repo: asCoreRepo({findShopById: async () => row, ...(noteIdTokenIssued ? {noteIdTokenIssued} : {})}),
    reconcileIfDue: async () => false,
  }));

  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/system/status`);
    return {status: response.status, body: await response.json(), installs};
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('opening the app for an uninstalled shop with a kept database installs it again', async () => {
  const result = await statusWith({...ROW, status: 'uninstalled'});

  assert.equal(result.status, 200);
  assert.deepEqual(result.installs, [{shopDomain: ROW.shop_domain, sessionToken: 'fresh-id-token'}]);
  assert.equal(result.body.shop.status, 'active');
});

test('an active shop is not installed again on every open', async () => {
  const result = await statusWith({...ROW, status: 'active'});

  assert.equal(result.status, 200);
  assert.deepEqual(result.installs, []);
});

// Q-025, option 2 (D-086): the open is noted by the verified token's own iat -
// Shopify's clock, the one app/uninstalled is triggered on (D-050).
test('opening the app notes when, by the verified token iat; a failure to note is logged and the page still answers', async () => {
  const noted = [];
  const iat = Date.parse('2026-09-26T10:00:05Z') / 1000;
  const result = await statusWith({...ROW, status: 'active'}, {
    payload: {iat, sub: '42'},
    noteIdTokenIssued: async (_config, shopId, issuedAt) => { noted.push([shopId, issuedAt.toISOString()]); return 1; },
  });
  assert.equal(result.status, 200);
  assert.deepEqual(noted, [[ROW.id, '2026-09-26T10:00:05.000Z']]);

  const log = silentLog();
  const failing = await statusWith({...ROW, status: 'active'}, {
    payload: {iat},
    noteIdTokenIssued: async () => { throw new Error('database away'); },
    log,
  });
  assert.equal(failing.status, 200);
  assert.deepEqual(log.entries.filter((e) => e.level === 'warn').map((e) => e.m), ['Could not note when the app was opened']);

  // A reinstall notes it too, for the shop the install returns.
  const reinstalled = [];
  await statusWith({...ROW, status: 'uninstalled'}, {payload: {iat}, noteIdTokenIssued: async (_c, id) => { reinstalled.push(id); return 1; }});
  assert.deepEqual(reinstalled, [ROW.id]);
});

// ─── The pause switches (D-045, D-069) ────────────────────────────────────────

function diagnosticsRoutes(cfg) {
  const routes = new Map();
  const filters = new Map();
  const tools = [];
  const log = silentLog();
  diagnostics.register({
    addPage() {},
    addAction() {},
    // Its tool of the lab (stage 8, step 4).
    addTool(tool) {
      tools.push(tool);
    },
    addFilter(name, fn) {
      filters.set(name, fn);
    },
    addRoute(method, path, handler) {
      routes.set(`${method} ${path}`, handler);
    },
    log,
    config: cfg,
  });
  return {routes, filters, tools, log};
}

test('Diagnostics gives the lab a sample tool on its way out - a valid description, with its day and plans (stage 8, step 4)', () => {
  const {tools} = diagnosticsRoutes(devConfig);
  assert.deepEqual(tools.map((tool) => [tool.id, tool.stage, tool.writes, validateTool(tool)]), [['diagnostics.lab.sample', 'lab', 'none', []]]);
  assert.deepEqual(tools[0].lab.toPlans, ['paid']);
});

// Both switches work alike: [route, the shop option it sets, its warn words].
const SWITCHES = [
  ['/product-webhooks-pause', PRODUCT_WEBHOOKS_PAUSED_KEY, /^Product webhook handlers PAUSED/],
  ['/write-pause', WRITES_PAUSED_KEY, /^Writing to Shopify PAUSED/],
];

async function call(handler, {ctx, body}) {
  const res = {
    statusCode: 200,
    payload: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    },
  };
  await handler({ctx, body}, res);
  return res;
}

test('in development each switch pauses and resumes its own option, and says so at warn', async () => {
  for (const [path, key, pausedWords] of SWITCHES) {
    const {routes, log} = diagnosticsRoutes(devConfig);
    const ctx = memoryCtx();

    assert.deepEqual((await call(routes.get(`get ${path}`), {ctx})).payload, {available: true, paused: false}, path);

    const on = await call(routes.get(`post ${path}`), {ctx, body: {paused: true}});
    assert.deepEqual(on.payload, {available: true, paused: true}, path);
    assert.deepEqual([...ctx.options], [[key, true]], `${path} sets its own option and no other`);

    const off = await call(routes.get(`post ${path}`), {ctx, body: {paused: false}});
    assert.deepEqual(off.payload, {available: true, paused: false}, path);
    assert.deepEqual([...ctx.options], [[key, false]], path);

    const warnings = log.entries.filter((e) => e.level === 'warn').map((e) => e.m);
    assert.equal(warnings.length, 2, path);
    assert.match(warnings[0], pausedWords);
    assert.equal(log.entries.find((e) => e.level === 'warn').d.userId, 'staff-7');
  }
});

test('only a literal true pauses', async () => {
  const {routes} = diagnosticsRoutes(devConfig);

  for (const [path, key] of SWITCHES) {
    for (const body of [{paused: 'true'}, {paused: 1}, {}, undefined]) {
      const ctx = memoryCtx();
      const answer = await call(routes.get(`post ${path}`), {ctx, body});
      assert.equal(answer.payload.paused, false, path);
      assert.equal(ctx.options.get(key), false, path);
    }
  }
});

test('outside development the switches do not exist, whatever is stored', async () => {
  for (const [path, key] of SWITCHES) {
    const {routes, log} = diagnosticsRoutes(config);
    const ctx = memoryCtx();
    ctx.options.set(key, true);

    assert.deepEqual((await call(routes.get(`get ${path}`), {ctx})).payload, {available: false, paused: false}, path);

    const refused = await call(routes.get(`post ${path}`), {ctx, body: {paused: false}});
    assert.equal(refused.statusCode, 404, path);
    assert.equal(ctx.options.get(key), true, `${path}: nothing was written`);
    assert.equal(log.entries.length, 0, path);
  }
});

// ─── The test filter (PLAN, stage 3, acceptance) ──────────────────────────────
//
// The refusal's words, as the staff member reads them through the edit API,
// are checked in tests/api-changes.test.js with the extension really loaded.

test('the Diagnostics filter refuses a price of 0 in any spelling the API lets through, and nothing else', async () => {
  const {filters} = diagnosticsRoutes(devConfig);
  const filter = filters.get('change.value');
  const ctx = memoryCtx();
  const price = {entity: 'variant', entityId: 1, field: 'price', oldValue: '10.00'};

  for (const zero of ['0', '0.00', '-0', '000.000', 0]) {
    assert.throws(() => filter(zero, ctx, price), Error, `${JSON.stringify(zero)} is a price of 0`);
  }
  for (const value of ['0.01', '10', '100.00', '10.50', '1000']) {
    assert.equal(filter(value, ctx, price), value, `${value} passes untouched`);
  }
  assert.equal(filter('0', ctx, {entity: 'product', entityId: 1, field: 'title', oldValue: 'x'}), '0', 'a title of 0 is a title');
});

// ─── The plan asked of Shopify (stage 7, step 4b) ─────────────────────────────

// A context whose copy is `stale` or not, and a check that keeps what it is
// asked. `copy` - the copy the route reads after the check.
function planContext({stale, copy = null}) {
  const ctx = memoryCtx();
  ctx.staleAsked = [];
  ctx.points = {
    plan: async () => copy,
    planStale: async (minutes) => {
      ctx.staleAsked.push(minutes);
      return stale;
    },
  };
  return ctx;
}

function recordingPlanCheck() {
  const asked = [];
  return {asked, configured: true, check: async (ctx, options) => { asked.push(options); return {checked: true, applied: true, followed: 'none'}; }};
}

async function systemCall(ctx, planCheck, {method = 'GET', path = '/status', withConfig = config} = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.ctx = ctx;
    req.session = {shopDomain: ROW.shop_domain, token: 'not-used'};
    next();
  });
  app.use('/api/system', apiSystemRouter({
    config: withConfig,
    auth: asAuth({installOrRefreshShop: async () => ({...ROW, status: 'active'})}),
    log: silentLog(),
    planCheck,
    repo: asCoreRepo({findShopById: async () => ({...ROW, status: 'active'})}),
    reconcileIfDue: async () => false,
  }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/system${path}`, {method});
    return {status: response.status, body: await response.json()};
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('opening the app asks the plan of Shopify when the copy is older than plan_check.copy_max_age_minutes - not waited for; a fresh copy asks nothing (D-124 item 3)', async () => {
  const stale = planContext({stale: true});
  const check = recordingPlanCheck();
  assert.equal((await systemCall(stale, check)).status, 200);
  assert.deepEqual([stale.staleAsked, check.asked], [[60], [{via: 'open', priority: 'medium'}]]);
  const fresh = planContext({stale: false});
  const none = recordingPlanCheck();
  assert.equal((await systemCall(fresh, none)).status, 200);
  assert.deepEqual(none.asked, []);
  // A check that never answers does not hold the page.
  const hanging = {configured: true, check: () => new Promise(() => {})};
  assert.equal((await systemCall(planContext({stale: true}), hanging)).status, 200);
});

test('plan_check.copy_max_age_minutes from the file is the age the opening judges by (R-109 c)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sbe-copy-age-'));
  try {
    const raw = JSON.parse(readFileSync(BUSINESS_FILE, 'utf8'));
    raw.plan_check.copy_max_age_minutes = 15;
    const file = path.join(dir, 'business.json');
    writeFileSync(file, JSON.stringify(raw));
    resetBusinessConfigCache();
    getBusinessConfig({file});
    const ctx = planContext({stale: false});
    await systemCall(ctx, recordingPlanCheck());
    assert.deepEqual(ctx.staleAsked, [15]);
  } finally {
    resetBusinessConfigCache();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('POST /plan/check - the return from the page of plans: asked at once, whatever the copy\'s age, at the highest priority; what the check says, and the copy after it (D-124 item 3, D-125; the gap between attempts - plan-check.js, R-129)', async () => {
  const copy = {handle: 'paid', status: 'active', checked_at: new Date()};
  const ctx = planContext({stale: false, copy});
  const check = recordingPlanCheck();
  const asked = await systemCall(ctx, check, {method: 'POST', path: '/plan/check'});
  assert.deepEqual(asked, {status: 200, body: {checked: true, plan: {handle: 'paid', status: 'active'}}});
  assert.deepEqual([ctx.staleAsked, check.asked], [[], [{via: 'return', priority: 'high'}]], 'a fresh copy asked all the same');
  const held = {configured: true, check: async () => ({checked: false, failure: 'checked_recently'})};
  assert.deepEqual(await systemCall(planContext({stale: true, copy}), held, {method: 'POST', path: '/plan/check'}),
    {status: 200, body: {checked: false, failure: 'checked_recently', plan: {handle: 'paid', status: 'active'}}});
  assert.equal((await systemCall(null, check, {method: 'POST', path: '/plan/check'})).status, 409, 'no shop yet');
});
