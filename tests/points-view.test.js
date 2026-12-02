// What the panel shows of a shop's points and plan (stage 7, step 5; D-124
// item 5, R-138…R-141): what comes next to the points in each state of the shop
// - read by the database, on the real MariaDB: a throwaway copy of sbe_core,
// sbe_t_982, and the shop's database sbe_t_981 - whether they are low (by the
// file's key, R-109 c), whether a plan above exists, the copy as the page
// reads it ("not checked yet" for the feed's empty copy), the address of the
// page of plans, and GET /api/points and its history as the routes answer.

import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {BUSINESS_FILE, getBusinessConfig, resetBusinessConfigCache, currentPlanOf} from '../src/core/points/business.js';
import {migrateCore} from '../src/core/db/migrate.js';
import {provisionShopDatabase} from '../src/core/db/provision.js';
import {
  openShopPoints,
  readShopPoints,
  readShopPlan,
  readRenewal,
  requestMoment,
  applyAnswer,
  applyFreezeEvent,
} from '../src/core/db/points.js';
import {pointsLow, planAbove, planView, plansUrlOf} from '../src/core/points/view.js';
import {apiPointsRouter, HISTORY_PER_PAGE} from '../src/http/routes/api-points.js';
import {testConfig, silentLog} from './helpers/env.js';
import {asTenantRepo} from './helpers/fakes.js';
import {shopRow, ctxShop} from './helpers/shop.js';

const CORE_COPY = 'sbe_t_982';
const SHOP_ID = 981;
const SHOP_DB = `sbe_t_${SHOP_ID}`;
const config = testConfig({DB_CORE_NAME: CORE_COPY});
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';
const INSTALLED = new Date('2026-10-01T10:00:00.000Z');
const NOW = new Date('2026-10-17T06:00:00.000Z');
const TRIAL_END = new Date('2026-10-18T10:00:00.000Z');
const CYCLE_START = new Date('2026-10-05T00:00:00.000Z');
const CYCLE_END = new Date('2026-11-04T00:00:00.000Z');
const DAY = 86_400_000;

let reachable = false;
let shop = null;
const db = () => getPool(config, 'default');
const core = (name) => db().withSchema(CORE_COPY).table(name);

test.before(async () => {
  try {
    await db().raw('SELECT 1');
    reachable = true;
  } catch {
    return;
  }
  for (const name of [CORE_COPY, SHOP_DB]) await db().raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(name)}`);
  await db().raw(`CREATE DATABASE ${quoteIdentifier(CORE_COPY)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  const report = await migrateCore(config, {log: silentLog()});
  if (report.error) throw report.error;
  await core('shops').insert({
    id: SHOP_ID, shop_domain: `points-view-${SHOP_ID}.myshopify.com`, status: 'active', db_name: SHOP_DB,
    first_installed_at: INSTALLED, installed_at: INSTALLED,
  });
  await provisionShopDatabase(config, SHOP_ID, {log: silentLog()});
  shop = await core('shops').where({id: SHOP_ID}).first();
});

test.beforeEach(async () => {
  if (!reachable) return;
  for (const name of ['point_reserves', 'point_cycles', 'shop_points', 'shop_plans', 'shop_plan_trials']) await core(name).del();
  await db().withSchema(SHOP_DB).table('points_ledger').del();
});

test.after(async () => {
  if (reachable) {
    for (const name of [SHOP_DB, CORE_COPY]) await db().raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(name)}`).catch(() => {});
  }
  await closePools();
});

// config/business.json changed by `edit` for the length of `run` (R-109 c).
async function withBusiness(edit, run) {
  const dir = mkdtempSync(path.join(tmpdir(), 'sbe-business-'));
  try {
    const raw = JSON.parse(readFileSync(BUSINESS_FILE, 'utf8'));
    edit(raw);
    const file = path.join(dir, 'business.json');
    writeFileSync(file, JSON.stringify(raw));
    resetBusinessConfigCache();
    getBusinessConfig({file});
    return await run();
  } finally {
    resetBusinessConfigCache();
    rmSync(dir, {recursive: true, force: true});
  }
}

const open = () => openShopPoints(config, shop, {cycleKey: 'free:0', allotted: 500, free: {index: 0, startedAt: INSTALLED}});
const answer = (extra = {}) => ({
  status: 'active', handle: 'paid', billingPeriod: 'EVERY_30_DAYS', trialEndsAt: null,
  cycleStartAt: CYCLE_START, cycleEndAt: CYCLE_END, pendingHandle: null, cancelAtEndOfCycle: false, ...extra,
});
const trialAnswer = (extra = {}) => answer({status: 'trial', trialEndsAt: TRIAL_END, cycleStartAt: null, cycleEndAt: null, ...extra});
const apply = async (copy) => applyAnswer(config, shop, copy, {requestedAt: await requestMoment(config), via: 'confirm'});
const renewal = async ({now = NOW} = {}) => readRenewal(config, shop, {
  points: await readShopPoints(config, SHOP_ID), copy: await readShopPlan(config, SHOP_ID), now,
});
const anchorOf = async () => new Date((await readShopPoints(config, SHOP_ID)).paid_anchor_at);
// The months by the database, as the code counts them (I-141).
const monthsAfter = async (at, months) => (await db().raw('SELECT CAST(? AS DATETIME(3)) + INTERVAL ? MONTH AS `at`', [at, months]))[0][0].at;

// ─── renewal: what comes next, by the state of the shop (R-138) ──────────────

test('on Free: the next Free month from the first installation, with Free\'s points', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  assert.deepEqual(await renewal(), {kind: 'free_month', at: new Date('2026-11-01T10:00:00.000Z'), points: 500});
  // A month later by the clock: the month after.
  assert.deepEqual((await renewal({now: new Date('2026-11-02T00:00:00.000Z')})).at, new Date('2026-12-01T10:00:00.000Z'));
});

test('on Free with the subscription frozen: the Free month still comes - it does not ask the subscription', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await applyFreezeEvent(config, SHOP_ID, {frozen: true, occurredAt: new Date('2026-10-10T00:00:00.000Z')});
  assert.equal((await readShopPlan(config, SHOP_ID)).frozen, 1);
  assert.deepEqual(await renewal(), {kind: 'free_month', at: new Date('2026-11-01T10:00:00.000Z'), points: 500});
});

test('on a paid cycle of 30 days: its end by our clock - the anchor plus its length - never the Free month the shop also counts (M13)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  assert.equal((await apply(answer())).followed, 'reset');
  const anchor = await anchorOf();
  const got = await renewal();
  assert.deepEqual(got, {kind: 'paid_cycle', at: new Date(anchor.getTime() + 30 * DAY), points: 5000});
  assert.notDeepEqual(got.at, new Date('2026-11-01T10:00:00.000Z'), 'not the next Free month');
});

test('frozen on a paid cycle or a trial: no date - no new cycle is credited (Q-073)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await apply(answer());
  await applyFreezeEvent(config, SHOP_ID, {frozen: true, occurredAt: new Date('2026-10-10T00:00:00.000Z')});
  assert.deepEqual(await renewal(), {kind: 'frozen', at: null, points: null});

  for (const name of ['point_cycles', 'shop_points', 'shop_plans', 'shop_plan_trials']) await core(name).del();
  await open();
  assert.equal((await apply(trialAnswer())).followed, 'trial');
  await applyFreezeEvent(config, SHOP_ID, {frozen: true, occurredAt: new Date('2026-10-10T00:00:00.000Z')});
  assert.deepEqual(await renewal(), {kind: 'frozen', at: null, points: null});
});

test('a trial the first paid cycle joins (own_cycle false, the default): no date - that cycle brings nothing (Q-066)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  assert.equal(getBusinessConfig().trial.ownCycle, false);
  await open();
  await apply(trialAnswer());
  assert.deepEqual(await renewal(), {kind: 'after_first_paid_cycle', at: null, points: null});
});

test('a trial with its own paid cycle after it: Shopify\'s trialEndsAt, shown only, with the plan\'s points', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withBusiness((raw) => { raw.trial.own_cycle = true; }, async () => {
    await open();
    await apply(trialAnswer());
    assert.deepEqual(await renewal(), {kind: 'trial_end', at: TRIAL_END, points: 5000});
  });
});

test('a leaving for Free set: the plan\'s points until it, then Free\'s - first of all, whatever the cycle', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await apply(answer());
  const at = new Date('2026-11-20T00:00:00.000Z');
  await core('shop_points').where({shop_id: SHOP_ID}).update({leave_at: at, leave_rule: 'cut'});
  assert.deepEqual(await renewal(), {kind: 'ends', at, points: 500});
});

test('a subscription that ends with its cycle - cancelAtEndOfCycle, or the default plan pending: the plan\'s points until the cycle\'s end, then Free\'s', async (t) => {
  if (!reachable) return t.skip(SKIP);
  for (const extra of [{cancelAtEndOfCycle: true}, {pendingHandle: 'free'}]) {
    for (const name of ['point_cycles', 'shop_points', 'shop_plans']) await core(name).del();
    await open();
    await apply(answer(extra));
    const anchor = await anchorOf();
    assert.deepEqual(await renewal(), {kind: 'ends', at: new Date(anchor.getTime() + 30 * DAY), points: 500}, JSON.stringify(extra));
  }
});

test('another plan pending from the next cycle: the cycle\'s end, with that plan\'s points', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withBusiness((raw) => { raw.plans.handles.pro = {points: 9000, tools: '*', price_note: 'test'}; }, async () => {
    await open();
    await apply(answer({pendingHandle: 'pro'}));
    const anchor = await anchorOf();
    assert.deepEqual(await renewal(), {kind: 'paid_cycle', at: new Date(anchor.getTime() + 30 * DAY), points: 9000});
  });
});

test('a year: the next month from the anchor; its last month - the year\'s end; a year that ends keeps its months until then', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const yearEnd = new Date('2027-10-05T00:00:00.000Z');
  await open();
  await apply(answer({billingPeriod: 'ANNUAL', cycleEndAt: yearEnd}));
  const anchor = await anchorOf();
  assert.deepEqual(await renewal(), {kind: 'paid_month', at: await monthsAfter(anchor, 1), points: 5000});

  // The last month of the year: the next comes with the year's end.
  await core('shop_points').where({shop_id: SHOP_ID}).update({paid_month_index: 11});
  const end = new Date(anchor.getTime() + (yearEnd.getTime() - CYCLE_START.getTime()));
  assert.deepEqual(await renewal(), {kind: 'paid_cycle', at: end, points: 5000});

  // Cancelled at the end of the year: its months come as before, the end - Free.
  await core('shop_plans').where({shop_id: SHOP_ID}).update({cancel_at_end_of_cycle: 1});
  await core('shop_points').where({shop_id: SHOP_ID}).update({paid_month_index: 0});
  assert.deepEqual(await renewal(), {kind: 'paid_month', at: await monthsAfter(anchor, 1), points: 5000});
  await core('shop_points').where({shop_id: SHOP_ID}).update({paid_month_index: 11});
  assert.deepEqual(await renewal(), {kind: 'ends', at: end, points: 500});
});

test('a paid cycle whose copy has no dates, or a year without our anchor: no date rather than a guess - never 1970', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await apply(answer());
  await core('shop_plans').where({shop_id: SHOP_ID}).update({cycle_start_at: null, cycle_end_at: null});
  assert.deepEqual(await renewal(), {kind: 'paid_cycle', at: null, points: 5000});

  for (const name of ['point_cycles', 'shop_points', 'shop_plans']) await core(name).del();
  await open();
  await apply(answer({billingPeriod: 'ANNUAL', cycleEndAt: new Date('2027-10-05T00:00:00.000Z')}));
  // A paid cycle is credited with its anchor (bad_anchor otherwise): this row is made by hand.
  await core('shop_points').where({shop_id: SHOP_ID}).update({paid_anchor_at: null});
  assert.deepEqual(await renewal(), {kind: 'paid_month', at: null, points: 5000});
});

// ─── low, the plan above, the copy, the page of plans ─────────────────────────

const figures = (extra = {}) => ({balance: 0, reserved: 0, overdraft_allowed: 0, cycle_kind: 'free', cycle_handle: null, cycle_allotted: 500, ...extra});

test('low by the file\'s key (D-124 item 5, R-109 c): at most its percent of the cycle\'s points; a joined cycle - of its plan\'s', async () => {
  const business = getBusinessConfig();
  assert.equal(business.lowPointsWarningPercent, 10);
  assert.equal(pointsLow(figures(), 50, business), true, '50 of 500 is 10%');
  assert.equal(pointsLow(figures(), 51, business), false);
  // The paid cycle a trial joined brought 0 (Q-066): measured against the plan's 5 000.
  assert.equal(pointsLow(figures({cycle_kind: 'paid', cycle_handle: 'paid', cycle_allotted: 0}), 400, business), true);
  assert.equal(pointsLow(figures({cycle_kind: 'paid', cycle_handle: 'paid', cycle_allotted: 0}), 501, business), false);
  // R-249: a cycle that brought points other than its plan's - a top-up back,
  // a hand movement, a cycle joined part way - is measured against what it
  // brought, not the plan's: 30 of 300 is low, 31 not; against Free's 500
  // 31 would be low too.
  assert.equal(pointsLow(figures({cycle_allotted: 300}), 30, business), true, '30 of 300 is 10%');
  assert.equal(pointsLow(figures({cycle_allotted: 300}), 31, business), false, 'measured against the 300 the cycle brought');
  assert.equal(pointsLow(figures({cycle_kind: 'paid', cycle_handle: 'paid', cycle_allotted: 2000}), 250, business), false, '250 of 2 000, not of the plan\'s 5 000');
  await withBusiness((raw) => { raw.low_points_warning_percent = 70; }, async () => {
    assert.equal(pointsLow(figures(), 340, getBusinessConfig()), true, '340 of 500 is 68%');
  });
});

test('a plan above: on Free - yes, "Upgrade plan"; on the plan with the most points - no, "Change plan" (R-140)', () => {
  const business = getBusinessConfig();
  assert.equal(planAbove(business, currentPlanOf(business, null)), true);
  assert.equal(planAbove(business, currentPlanOf(business, {status: 'active', handle: 'paid'})), false);
  // Frozen: the default plan (I-154) - there is one above it.
  assert.equal(planAbove(business, currentPlanOf(business, {status: 'active', handle: 'paid', frozen: 1})), true);
});

test('the copy as the page reads it: none, or the feed\'s empty one of 1970 - not checked yet (the Revizor, 06:13)', () => {
  const business = getBusinessConfig();
  const none = planView(null, currentPlanOf(business, null));
  assert.deepEqual(none, {handle: 'free', known: true, status: 'none', frozen: false, checkedAt: null, checkedVia: null, failure: null, failedAt: null});
  const empty = {status: 'none', handle: null, frozen: 1, checked_at: new Date(0), checked_via: 'feed', failure: null, failed_at: null};
  assert.deepEqual([planView(empty, currentPlanOf(business, empty)).checkedAt, planView(empty, currentPlanOf(business, empty)).frozen], [null, true]);
  const at = new Date('2026-10-17T04:00:00.000Z');
  const checked = {status: 'active', handle: 'paid', frozen: 0, checked_at: at, checked_via: 'daily', failure: 'http_429', failed_at: at};
  assert.deepEqual(planView(checked, currentPlanOf(business, checked)), {
    handle: 'paid', known: true, status: 'active', frozen: false, checkedAt: at, checkedVia: 'daily', failure: 'http_429', failedAt: at,
  });
});

test('the page of plans: admin.shopify.com/store/<store>/charges/<app>/pricing_plans; anything not of its shape - no address (R-141)', () => {
  assert.equal(plansUrlOf('sbe-dev-store.myshopify.com', 'sbe-dev'), 'https://admin.shopify.com/store/sbe-dev-store/charges/sbe-dev/pricing_plans');
  for (const [domain, handle] of [
    ['sbe-dev-store.myshopify.com', null],
    ['sbe-dev-store.myshopify.com', 'SBE Dev'],
    ['sbe-dev-store.myshopify.com', 'x/../y'],
    ['shop.example.com', 'sbe-dev'],
    [null, 'sbe-dev'],
    ['evil.com/x.myshopify.com', 'sbe-dev'],
  ]) assert.equal(plansUrlOf(domain, handle), null, `${domain} ${handle}`);
});

// ─── the routes ───────────────────────────────────────────────────────────────

// The handler after the guard, with a request of `ctx` (the guards are
// tests/tool-routes.test.js's).
async function call(router, route, req) {
  const layer = router.stack.find((one) => one.route?.path === route && one.route.methods.get);
  let status = 200;
  let body = null;
  const res = {
    status(code) {
      status = code;
      return this;
    },
    json(value) {
      body = value;
      return this;
    },
  };
  let failure = null;
  await layer.route.stack.at(-1).handle(req, res, (error) => {
    failure = error;
  });
  if (failure) throw failure;
  return {status, body: body === null ? null : JSON.parse(JSON.stringify(body))};
}

function pointsContext({points = figures({balance: 340, cycle_allotted: 500}), copy = null, next = null, ledger = [], people = new Map()} = {}) {
  const log = silentLog();
  return {
    shop: ctxShop(shopRow({id: 7, shop_domain: 'sbe-dev-store.myshopify.com'})),
    log,
    points: {
      ensure: async () => ({opened: false, points}),
      plan: async () => copy,
      renewal: async () => next,
    },
    repo: asTenantRepo({
      ledger: {page: async ({page, perPage}) => ({total: ledger.length, rows: ledger.slice((page - 1) * perPage, page * perPage)})},
      people: {byIds: async () => people},
    }),
  };
}

test('GET /api/points: the figures, what comes next, low, the plan and the page of plans', async () => {
  const at = new Date('2026-11-01T10:00:00.000Z');
  const router = apiPointsRouter({config, log: silentLog(), planCheck: {appHandle: async () => 'sbe-dev'}});
  const {status, body} = await call(router, '/', {ctx: pointsContext({next: {kind: 'free_month', at, points: 500}})});
  assert.equal(status, 200);
  assert.deepEqual(body, {
    balance: 340, reserved: 0, available: 340,
    cycle: {kind: 'free', handle: null, allotted: 500},
    renewal: {kind: 'free_month', at: at.toISOString(), points: 500},
    low: false, lowPercent: 10, upgrade: true,
    plan: {handle: 'free', known: true, status: 'none', frozen: false, checkedAt: null, checkedVia: null, failure: null, failedAt: null},
    plansUrl: 'https://admin.shopify.com/store/sbe-dev-store/charges/sbe-dev/pricing_plans',
  });
});

test('GET /api/points with billing off (D-129): {billing: false}, the shop\'s figures not even opened', async () => {
  await withBusiness((raw) => { raw.billing.enabled = false; }, async () => {
    const ctx = pointsContext();
    ctx.points.ensure = async () => { throw new Error('opened with billing off'); };
    const {body} = await call(apiPointsRouter({config, log: silentLog()}), '/', {ctx});
    assert.deepEqual(body, {billing: false});
  });
});

test('GET /api/points: the threshold of the file decides low (R-109 c); no handle, or a handle that failed - no address, the answer still comes', async () => {
  await withBusiness((raw) => { raw.low_points_warning_percent = 70; }, async () => {
    const router = apiPointsRouter({config, log: silentLog(), planCheck: {appHandle: async () => { throw new Error('Admin API down'); }}});
    const ctx = pointsContext();
    const {body} = await call(router, '/', {ctx});
    assert.deepEqual([body.low, body.lowPercent, body.plansUrl, body.renewal], [true, 70, null, null]);
    assert.equal(ctx.log.entries.filter((entry) => entry.level === 'warn').length, 1);
  });
  const {body} = await call(apiPointsRouter({config, log: silentLog()}), '/', {ctx: pointsContext()});
  assert.equal(body.plansUrl, null, 'no plan check, no address');
});

test('GET /api/points/history: the movements newest first, a page at a time, who moved them by name; a page that is not a number - 400', async () => {
  const at = new Date('2026-10-17T04:00:00.000Z');
  const line = (id, extra = {}) => ({
    id, kind: 'spend', balance_delta: 40, reserved_delta: -50, balance_after: 340, reserved_after: 0, cycle_key: 'free:0',
    tool_id: 'catalog.bulk.edit', batch_id: 12, change_id: null, subject_kind: 'person', subject_id: '42', note: null, created_at: at, ...extra,
  });
  const ledger = [line(3), line(2, {kind: 'accrual', subject_kind: 'system', subject_id: null, tool_id: null, batch_id: null, note: 'free:1'}), line(1, {subject_kind: 'agent', subject_id: 'key-1'})];
  const people = new Map([['42', {user_id: '42', first_name: 'Ana', last_name: 'Ruiz', email: null, name_shared: false}]]);
  const router = apiPointsRouter({config, log: silentLog()});
  const {body} = await call(router, '/history', {ctx: pointsContext({ledger, people}), query: {}});
  assert.deepEqual([body.total, body.page, body.perPage], [3, 1, HISTORY_PER_PAGE]);
  assert.deepEqual(body.rows.map((row) => [row.id, row.kind, row.who]), [
    ['3', 'spend', {kind: 'name', text: 'Ana Ruiz'}],
    ['2', 'accrual', null],
    ['1', 'spend', {kind: 'agent', text: 'key-1'}],
  ]);
  assert.deepEqual(body.rows[0], {
    id: '3', at: at.toISOString(), kind: 'spend', balanceDelta: 40, reservedDelta: -50, balanceAfter: 340, reservedAfter: 0,
    cycleKey: 'free:0', toolId: 'catalog.bulk.edit', batchId: 12, changeId: null, who: {kind: 'name', text: 'Ana Ruiz'}, note: null,
  });
  assert.equal((await call(router, '/history', {ctx: pointsContext({ledger}), query: {page: '2'}})).body.rows.length, 0);
  for (const page of ['0', 'x', '-1', '1.5']) {
    assert.equal((await call(router, '/history', {ctx: pointsContext(), query: {page}})).status, 400, page);
  }
});
