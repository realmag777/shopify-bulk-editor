// Plans and points in the database (stage 7, step 1; D-090 item 8, D-124,
// I-141…I-145): the figures in sbe_core, the history in the shop's database,
// one transaction. On the real MariaDB: a throwaway copy of sbe_core -
// sbe_t_968, built by the core migrations - and the shop's database sbe_t_967
// built by the tenant ones (the application user may create only sbe\_t\_%
// databases, D-022).
//
// What matters here is money: two spends at once do not go below zero, nor
// does a cut or a new cycle while an operation holds its reserve; the outcome
// of a change of cycle does not depend on whether a running operation settles
// before it or after it (R-38) - each such case is run in both orders; a
// reserve, a settlement, a cycle's credit and a plan's trial each happen once
// however often they are asked; the figures and their line of history change
// together, for the same shop and the same generation of its database, or not
// at all; two shops never wait for each other (R-39) - the second shop is
// sbe_t_965.

import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {BUSINESS_FILE, getBusinessConfig, resetBusinessConfigCache} from '../src/core/points/business.js';
import {migrateCore} from '../src/core/db/migrate.js';
import {provisionShopDatabase} from '../src/core/db/provision.js';
import {createTenantContext} from '../src/core/db/tenant.js';
import {
  PointsError,
  openShopPoints,
  readShopPoints,
  reservePoints,
  settleReserve,
  accrueCycle,
  rollFreeMonth,
  catchUp,
  catchUpWithin,
  enterFreeWithin,
  enterFree,
  startTrial,
  movePointsByHand,
  releaseReservesOfShop,
  openReservesSum,
  freePieceKey,
  trialPieceKey,
  pointsRetries,
  POINTS_ISOLATION,
  saveShopPlan,
  requestMoment,
  applyAnswer,
  applyFreezeEvent,
  paidCycleKey,
  liveAnswer,
  readShopPlan,
  readPlanTrial,
  noteShopPlanFailure,
  notePlanTried,
  readFeedCursor,
  saveFeedCursor,
  noteFeedFailure,
  spendable,
} from '../src/core/db/points.js';
import {testConfig, silentLog, caughtAsync} from './helpers/env.js';

const CORE_COPY = 'sbe_t_968';
const SHOP_ID = 967;
const config = testConfig({DB_CORE_NAME: CORE_COPY});
const SHOP_DB = `sbe_t_${SHOP_ID}`;
const OTHER_ID = 965;
const OTHER_DB = `sbe_t_${OTHER_ID}`;
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';
const PERSON = {kind: 'person', id: '42'};
const INSTALLED = new Date('2026-10-01T10:00:00.000Z');
const TRIAL_END = new Date('2026-10-18T10:00:00.000Z');

let reachable = false;
let shop = null;
let other = null;
const db = () => getPool(config, 'default');
const ledger = () => db().withSchema(SHOP_DB).table('points_ledger').orderBy('id');
const core = (name) => db().withSchema(CORE_COPY).table(name);
const points = () => readShopPoints(config, SHOP_ID);
const op = (id) => ({kind: 'operation', id});
const figures = async () => {
  const row = await points();
  return [row.balance, row.reserved];
};

test.before(async () => {
  try {
    await db().raw('SELECT 1');
    reachable = true;
  } catch {
    return;
  }
  for (const name of [CORE_COPY, SHOP_DB, OTHER_DB]) await db().raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(name)}`);
  await db().raw(`CREATE DATABASE ${quoteIdentifier(CORE_COPY)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  const report = await migrateCore(config, {log: silentLog()});
  if (report.error) throw report.error;
  for (const [id, name] of [[SHOP_ID, SHOP_DB], [OTHER_ID, OTHER_DB]]) {
    await core('shops').insert({
      id, shop_domain: `points-test-${id}.myshopify.com`, status: 'active', db_name: name,
      first_installed_at: INSTALLED, installed_at: INSTALLED,
    });
    await provisionShopDatabase(config, id, {log: silentLog()});
  }
  shop = await core('shops').where({id: SHOP_ID}).first();
  other = await core('shops').where({id: OTHER_ID}).first();
});

test.beforeEach(async () => {
  if (!reachable) return;
  for (const name of ['point_reserves', 'point_cycles', 'shop_points', 'shop_plans', 'shop_plan_trials']) await core(name).del();
  await core('shops').where({id: SHOP_ID}).update({revived_count: 0, status: 'active', db_name: SHOP_DB});
  await db().withSchema(SHOP_DB).table('points_ledger').del();
});

test.after(async () => {
  if (reachable) {
    for (const name of [SHOP_DB, OTHER_DB, CORE_COPY]) await db().raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(name)}`).catch(() => {});
  }
  await closePools();
});

const open = (allotted = 500) => openShopPoints(config, shop, {cycleKey: 'free:0', allotted, free: {index: 0, startedAt: INSTALLED}});
const reserve = (id, n, extra = {}) => reservePoints(config, shop, {ref: op(id), points: n, subject: PERSON, ...extra});
const settle = (id, n, extra = {}) => settleReserve(config, shop, {ref: op(id), spent: n, subject: PERSON, ...extra});
const trial = (extra = {}) => startTrial(config, shop, {handle: 'paid', trialEndsAt: TRIAL_END, points: 5000, ...extra});

// What the figures say is reserved is the sum of the open reserves.
async function holdsTogether() {
  assert.equal((await points()).reserved, await openReservesSum(config, SHOP_ID), 'reserved = the sum of the open reserves');
}

test('no figures yet: a spend is refused as such, not as "not enough"', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const error = await caughtAsync(() => reserve(1, 1));
  assert.ok(error instanceof PointsError);
  assert.equal(error.code, 'no_points');
});

test('the first cycle opens once: 500 points, one credit, one line of history; a reinstall keeps the figures (D-090 item 6)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const first = await open();
  assert.equal(first.opened, true);
  assert.equal(first.points.balance, 500);
  assert.deepEqual(first.points.free_cycle_started_at, INSTALLED);
  assert.equal((await open(5000)).opened, false);
  assert.equal((await points()).balance, 500);
  assert.equal((await core('point_cycles')).length, 1);
  assert.deepEqual((await ledger()).map((row) => [row.kind, row.balance_delta, row.subject_kind]), [['accrual', 500, 'system']]);
});

test('a reserve moves points from the balance; one beyond what may be spent changes nothing; the same reserve twice is one', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  const held = await reserve(7, 300, {toolId: 'catalog.bulk.edit', batchId: 7});
  assert.equal(held.reserved, true);
  assert.deepEqual([held.points.balance, held.points.reserved, spendable(held.points)], [200, 300, 200]);
  const beyond = await reserve(8, 201);
  assert.deepEqual([beyond.reserved, beyond.available], [false, 200]);
  assert.deepEqual(await figures(), [200, 300], 'nothing changed');
  assert.equal((await reserve(7, 300)).again, true);
  assert.equal((await points()).reserved, 300, 'not doubled');
  await holdsTogether();
  const lines = await ledger();
  assert.deepEqual(lines.map((row) => row.kind), ['accrual', 'reserve']);
  assert.deepEqual([lines[1].balance_delta, lines[1].reserved_delta, lines[1].subject_id, lines[1].tool_id], [-300, 300, '42', 'catalog.bulk.edit']);
});

test('two spends at once - a person and an agent - do not both pass: the second sees what the first left (§3.4)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  const results = await Promise.all([reserve(11, 300), reserve(12, 300, {subject: {kind: 'agent', id: 'key-1'}})]);
  assert.deepEqual(results.map((result) => result.reserved).sort(), [false, true]);
  assert.deepEqual(await figures(), [200, 300]);
  assert.equal((await core('point_reserves')).length, 1);
  await holdsTogether();
});

test('a settlement takes off what was written, returns the rest of the reserve, and happens once', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await reserve(21, 300);
  const settled = await settle(21, 120, {batchId: 21});
  assert.deepEqual([settled.settled, settled.charged, settled.lapsed], [true, 120, 0]);
  const now = await points();
  assert.deepEqual([now.balance, now.reserved, now.spent_in_cycle, now.free_cycle_spent], [380, 0, 120, 120]);
  assert.equal((await settle(21, 120)).again, true);
  assert.equal((await points()).balance, 380, 'not charged twice');
  await holdsTogether();
  const spend = (await ledger()).find((row) => row.kind === 'spend');
  assert.deepEqual([spend.balance_delta, spend.reserved_delta, spend.batch_id], [180, -300, 21]);
});

test('nothing written is charged nothing; more written than reserved is charged the reserve, not more', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await reservePoints(config, shop, {ref: {kind: 'edit', id: 31}, points: 1, subject: PERSON});
  assert.equal((await settleReserve(config, shop, {ref: {kind: 'edit', id: 31}, spent: 0, changeId: 31, subject: PERSON})).charged, 0);
  assert.equal((await points()).balance, 500);
  assert.equal((await ledger()).at(-1).kind, 'release');
  await reserve(32, 10);
  const over = await settle(32, 12);
  assert.deepEqual([over.charged, over.overReserve], [10, 2]);
  assert.equal((await points()).balance, 490);
});

// The reviewer's cases (R-30 a, R-35): Free 500, a trial with 5 000, an
// operation holding 4 000, the trial cancelled - in either order, the month
// ends with the same balance; with a part written, 400.
async function trialCancelled({written, order}) {
  await open();
  await trial();
  await reserve(41, 4000);
  if (order === 'settle first') {
    await settle(41, written);
    await enterFree(config, shop, {freePoints: 500});
  } else {
    await enterFree(config, shop, {freePoints: 500});
    await settle(41, written);
  }
  return figures();
}

test('leaving a trial for Free: the month\'s total is the same in either order, and the plan\'s reserve comes back only up to Free\'s ceiling (R-30 a, R-35)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const reset = async () => {
    for (const name of ['point_reserves', 'point_cycles', 'shop_points', 'shop_plan_trials']) await core(name).del();
  };
  const partFirst = await trialCancelled({written: 100, order: 'settle first'});
  await reset();
  const partLast = await trialCancelled({written: 100, order: 'cut first'});
  assert.deepEqual(partFirst, [400, 0], '500 − 100 written');
  assert.deepEqual(partLast, [400, 0], 'not 3 900: the trial\'s reserve does not bring the trial back');
  await reset();
  assert.deepEqual(await trialCancelled({written: 4000, order: 'settle first'}), [0, 0]);
  await reset();
  assert.deepEqual(await trialCancelled({written: 4000, order: 'cut first'}), [0, 0]);
  const now = await points();
  assert.deepEqual([now.cycle_kind, now.cycle_key, now.cycle_allotted], ['free', freePieceKey(0, 'cut', trialPieceKey('paid', TRIAL_END, 0)), 500],
    'the shop is on a piece of Free month 0 that names the trial it left (I-148)');
  assert.ok((await ledger()).some((row) => row.kind === 'lapse'), 'what does not come back is in the history');
  assert.equal((await enterFree(config, shop, {freePoints: 500})).entered, false, 'on Free already: nothing to enter');
});

test('on Free after the trial, what is spent is Free\'s - not the trial\'s (R-35)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await trial();
  await enterFree(config, shop, {freePoints: 500});
  const free = await points();
  await reserve(42, 50);
  await settle(42, 50);
  const now = await points();
  assert.deepEqual([now.free_cycle_spent, now.spent_in_cycle], [free.free_cycle_spent + 50, free.spent_in_cycle + 50]);
  assert.equal((await readPlanTrial(config, SHOP_ID, 'paid')).points_spent, 0, 'the trial spent nothing');
});

// ─── the order of events (R-38, R-40) ─────────────────────────────────────────
//
// The reference is "settled, then the cycle changed"; the other order must
// end the same. Each case runs both, from a clean shop each time.

const PAID = 'paid:2026-10-05T00:00:00.000Z:m0';
const paid = () => accrueCycle(config, shop, {cycleKey: PAID, cycleKind: 'paid', handle: 'paid', allotted: 5000});
const cut = (extra = {}) => enterFree(config, shop, {freePoints: 500, ...extra});

async function clean() {
  for (const name of ['point_reserves', 'point_cycles', 'shop_points', 'shop_plan_trials']) await core(name).del();
}

// [settled first, changed first]: the figures and the row after each.
async function bothOrders(prepare, change, settleIt) {
  const results = [];
  for (const order of ['settled first', 'changed first']) {
    await clean();
    await prepare();
    if (order === 'settled first') {
      await settleIt();
      await change();
    } else {
      await change();
      await settleIt();
    }
    results.push({figures: await figures(), row: await points()});
    await holdsTogether();
  }
  return results;
}

test('Free afresh while the paid cycle\'s operation runs: 500 in either order; the month counts from 0 (R-38 a)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  for (const written of [100, 4000]) {
    const [first, last] = await bothOrders(
      async () => {
        await open();
        await paid();
        await reserve(131, 4000);
      },
      () => cut({rule: 'fresh'}),
      () => settle(131, written));
    assert.deepEqual(first.figures, [500, 0], `written ${written}, settled first`);
    assert.deepEqual(last.figures, [500, 0], `written ${written}, afresh first: not ${500 - written} - the paid reserve is not Free's`);
    for (const {row} of [first, last]) assert.deepEqual([row.free_cycle_spent, row.spent_in_cycle], [0, 0]);
  }
});

test('a paid reserve from the Free month before, settled after the cut: up to the ceiling, as if settled before (R-38 b, R-40 R5)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  for (const [written, expected] of [[100, 500], [4900, 100]]) {
    const [first, last] = await bothOrders(
      async () => {
        await open();
        await paid();
        await reserve(132, 4900);
        await rollFreeMonth(config, shop, {index: 1, startedAt: new Date('2026-11-01T10:00:00.000Z')});
      },
      () => cut(),
      () => settle(132, written));
    assert.deepEqual(first.figures, [expected, 0], `written ${written}, settled first`);
    assert.deepEqual(last.figures, [expected, 0], `written ${written}, cut first: not burnt whole, and its spend is month 0's`);
    for (const {row} of [first, last]) assert.deepEqual([row.free_cycle_spent, row.spent_in_cycle], [0, 0], 'month 1 spent nothing');
  }
});

test('two reserves of the plan left behind: each held against the other, in either order (R-40 R1)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  for (const [written, expected] of [[[100, 400], 0], [[100, 0], 400]]) {
    const [first, last] = await bothOrders(
      async () => {
        await open();
        await paid();
        await reserve(141, 400);
        await reserve(142, 400);
      },
      () => cut(),
      async () => {
        await settle(141, written[0]);
        await settle(142, written[1]);
      });
    assert.deepEqual([first.figures, last.figures], [[expected, 0], [expected, 0]], `written ${written.join(' and ')}: 500 − ${written[0] + written[1]}`);
    assert.equal(last.row.free_cycle_spent + last.row.balance <= 500, true, 'never above the month\'s ceiling');
  }
});

test('a movement by hand on Free after the cut is neither taken back nor given back by the old plan\'s reserve (R-40 R2, I-150)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await paid();
  await reserve(151, 4000);
  await settle(151, 100);
  await cut();
  await movePointsByHand(config, shop, {delta: 100, note: 'support', subject: PERSON});
  const reference = await figures();
  assert.deepEqual(reference, [500, 0], 'settled, cut to 400, then 100 by hand');

  await clean();
  await open();
  await paid();
  await reserve(151, 4000);
  await cut();
  await movePointsByHand(config, shop, {delta: 100, note: 'support', subject: PERSON});
  assert.deepEqual([(await points()).balance, (await points()).cycle_allotted], [100, 600], 'the month\'s ceiling moved with the balance');
  await settle(151, 100);
  assert.deepEqual(await figures(), reference, 'not 400 - the support\'s 100 kept; not 600 - Free\'s 400 and the 100, no more');
});

test('a debit by hand on Free moves the ceiling down with the balance: the old plan\'s reserve does not give it back (R-45 V10, I-150)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await paid();
  await reserve(152, 4000);
  await cut();
  await movePointsByHand(config, shop, {delta: 200, note: 'support', subject: PERSON});
  await movePointsByHand(config, shop, {delta: -150, note: 'taken back', subject: PERSON});
  assert.deepEqual([(await points()).balance, (await points()).cycle_allotted], [50, 550]);
  await settle(152, 100);
  assert.deepEqual(await figures(), [450, 0], 'settled first it is 400, then +200 and −150: 450 - not 600');
});

test('reserves of the plan left behind from this month and the month before: each held only against this month\'s (R-45 V1)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // 400 held in month 0, written in full; 300 held in month 1, 100 written;
  // the cut in month 1. Settled first: 4 300 + 0 + 200, the month spent 100 -
  // cut to 400. Either order, either reserve first.
  const prepare = async () => {
    await open();
    await paid();
    await reserve(161, 400);
    await rollFreeMonth(config, shop, {index: 1, startedAt: new Date('2026-11-01T10:00:00.000Z')});
    await reserve(162, 300);
  };
  for (const settleBoth of [
    async () => { await settle(162, 100); await settle(161, 400); },
    async () => { await settle(161, 400); await settle(162, 100); },
  ]) {
    const [first, last] = await bothOrders(prepare, () => cut(), settleBoth);
    assert.deepEqual([first.figures, last.figures], [[400, 0], [400, 0]], 'month 0\'s reserve does not hold against month 1');
  }
});

test('a reserve of an earlier piece of Free in the same month: held by the cut, never above the ceiling (R-40 R6)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const [first, last] = await bothOrders(
    async () => {
      await open();
      await reserve(171, 300);
      await paid();
    },
    () => cut(),
    () => settle(171, 100));
  assert.deepEqual([first.figures, last.figures], [[400, 0], [400, 0]], '500 − 100 written');
  assert.deepEqual([last.row.free_cycle_spent, last.row.spent_in_cycle], [100, 100]);
});

test('a later piece of the trial while a Free operation runs: what it leaves comes back as it would have before the piece (R-38, I-153; R-40 R7)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // On Free in month 1: 30 left of the trial and 20 by hand, 40 of them held
  // by an operation; then the trial resumes with what is left of it (30).
  const prepare = async () => {
    await open();
    await trial();
    await reserve(181, 4970);
    await settle(181, 4970);
    await rollFreeMonth(config, shop, {index: 1, startedAt: new Date('2026-11-01T10:00:00.000Z')});
    await cut();
    await movePointsByHand(config, shop, {delta: 20, note: 'support', subject: PERSON});
    await reserve(182, 40);
  };
  const piece = new Date('2026-11-20T10:00:00.000Z');
  for (const [written, expected] of [[0, 50], [10, 40], [40, 30]]) {
    const [first, last] = await bothOrders(prepare, () => trial({trialEndsAt: piece}), () => settle(182, written));
    assert.deepEqual([first.figures, last.figures], [[expected, 0], [expected, 0]], `written ${written}`);
  }
  await clean();
  await prepare();
  assert.equal((await trial({trialEndsAt: piece})).amount, 30, 'what is left of the trial, less only the trial\'s own reserves - not Free\'s 40');
  const row = await points();
  assert.deepEqual([row.carry_balance, row.carry_points, row.carry_free_index, row.carry_free_allotted, row.carry_free_spent, row.spent_in_cycle],
    [10, 30, 1, 520, 0, 4970], 'the piece remembers the Free piece it left; it has spent what the trial spent (R-48)');
});

// R-43: the trial's own reserve open across the cancel and the resume. The
// three orders - settled, cut, resumed - end the same.
async function cancelAndResume(order, {prepare, between = async () => {}, written}) {
  await clean();
  await prepare();
  const steps = {
    settle: () => settle(201, written),
    cut: async () => {
      await cut();
      await between();
    },
    resume: () => trial({trialEndsAt: new Date('2026-11-20T10:00:00.000Z')}),
  };
  for (const step of order) await steps[step]();
  await holdsTogether();
  return figures();
}

const ORDERS = [['settle', 'cut', 'resume'], ['cut', 'settle', 'resume'], ['cut', 'resume', 'settle']];

test('the trial\'s own operation across a cancel and a resume: the same in all three orders (R-43, I-153; R-45 V9)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const prepare = async () => {
    await open();
    await trial();
    await reserve(201, 4000);
  };
  for (const order of ORDERS) {
    assert.deepEqual(await cancelAndResume(order, {prepare, written: 100}), [4900, 0], `${order.join(' - ')}: 5 000 − 100`);
    assert.equal((await readPlanTrial(config, SHOP_ID, 'paid')).points_spent, 100, `${order.join(' - ')}: the 100 are the trial's`);
  }
});

test('... with a movement by hand between the cancel and the resume (R-43)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // The reviewer's case: 4 600 spent on the trial, 300 held, 500 by hand on Free.
  const prepare = async () => {
    await open();
    await trial();
    await reserve(200, 4600);
    await settle(200, 4600);
    await reserve(201, 300);
  };
  const between = () => movePointsByHand(config, shop, {delta: 500, note: 'support', subject: PERSON});
  for (const written of [0, 100]) {
    for (const order of ORDERS) {
      assert.deepEqual(await cancelAndResume(order, {prepare, between, written}), [500, 0], `written ${written}, ${order.join(' - ')}: not 800`);
    }
  }
});

test('... with the Free month turning between the cancel and the resume (R-43)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const prepare = async () => {
    await open();
    await trial();
    await reserve(201, 4000);
  };
  const between = () => accrueCycle(config, shop, {cycleKey: 'free:1', cycleKind: 'free', allotted: 500, free: {index: 1, startedAt: new Date('2026-11-01T10:00:00.000Z')}});
  for (const order of ORDERS) {
    assert.deepEqual(await cancelAndResume(order, {prepare, between, written: 100}), [4900, 0], `${order.join(' - ')}: what is left of the trial`);
  }
});

test('two Free operations open when the trial begins: each brings back what it would have before it, settled or let go (R-45 V4, V5)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // Free 5 300 (500 and 4 800 by hand), 400 held by two operations; the trial
  // gives 5 000 - the balance then is 4 900. Settled first: 5 300 → max(5 300, 5 000).
  const prepare = async () => {
    await clean();
    await open();
    await movePointsByHand(config, shop, {delta: 4800, note: 'support', subject: PERSON});
    await reserve(211, 200);
    await reserve(212, 200);
  };
  await prepare();
  await settle(211, 0);
  await settle(212, 0);
  await trial();
  assert.deepEqual(await figures(), [5300, 0], 'the reference');
  await prepare();
  await trial();
  assert.deepEqual(await figures(), [5000, 400]);
  await settle(211, 0);
  await settle(212, 0);
  assert.deepEqual(await figures(), [5300, 0], 'settled after the trial began');
  await prepare();
  await trial();
  assert.equal(await releaseReservesOfShop(config, SHOP_ID), 2);
  assert.deepEqual(await figures(), [5300, 0], 'let go after the trial began');
});

test('a join keeps what the trial remembers: a Free operation settled after the first paid cycle joined (R-45 V2)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const prepare = async () => {
    await open();
    await movePointsByHand(config, shop, {delta: 5000, note: 'support', subject: PERSON});
    await reserve(221, 200);
    await trial();
  };
  const join = () => accrueCycle(config, shop, {cycleKey: PAID, cycleKind: 'paid', handle: 'paid', allotted: 0, mode: 'join', joinedWith: trialPieceKey('paid', TRIAL_END, 0)});
  const [first, last] = await bothOrders(prepare, join, () => settle(221, 50));
  assert.deepEqual([first.figures, last.figures], [[5450, 0], [5450, 0]], 'max(5 300 + 150, 5 000)');
});

test('three of the trial\'s operations across a cancel and a resume: each sees what the others spent and hold in that Free month (R-43, I-153)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // 4 100 spent on the trial in month 0, and 100 held there; in month 1 two
  // more hold 300 and 500; cancelled - cut to 0; 5 000 by hand; resumed with
  // nothing left of the trial. Written 200, 0 and 100 (month 0's, in full).
  // Settled first: 100 + 500 + 0 = 600, month 1 spent 200 - cut to 300,
  // +5 000 by hand: 5 300, more than the trial's 600.
  const prepare = async () => {
    await clean();
    await open();
    await trial();
    await reserve(240, 4100);
    await settle(240, 4100);
    await reserve(243, 100);
    await rollFreeMonth(config, shop, {index: 1, startedAt: new Date('2026-11-01T10:00:00.000Z')});
    await reserve(241, 300);
    await reserve(242, 500);
  };
  const cancel = async () => {
    await cut();
    await movePointsByHand(config, shop, {delta: 5000, note: 'support', subject: PERSON});
  };
  const resume = () => trial({trialEndsAt: new Date('2026-11-20T10:00:00.000Z')});
  // Written 200, 0, 100 - and 200, 500, 100: the second one spent in full,
  // the first one's 500 held against it were the month's after all - 5 000.
  const written = (second) => ({241: 200, 242: second, 243: 100});
  // In three orders - month 0's reserve first among them (R-53 W1).
  for (const order of [[241, 242, 243], [243, 241, 242], [242, 241, 243]]) {
    for (const [second, expected] of [[0, 5300], [500, 5000]]) {
      const all = async () => {
        for (const id of order) await settle(id, written(second)[id]);
      };
      const label = `${order.join('-')}, second written ${second}`;
      await prepare();
      await all();
      await cancel();
      await resume();
      assert.deepEqual(await figures(), [expected, 0], `${label}: the reference`);
      await prepare();
      await cancel();
      await resume();
      assert.deepEqual(await figures(), [5000, 900]);
      // An operation on the new piece holds 1 000 meanwhile: it is not of the
      // picture, and holds nothing against the old ones.
      await reserve(244, 1000);
      await all();
      assert.deepEqual(await figures(), [expected - 1000, 1000],
        `${label}: not more (the first one's 200 count in the month; the second one is held against the first), not less (month 0 holds nothing in month 1; the new piece's 1 000 are not of the picture)`);
      await settle(244, 0);
      assert.deepEqual(await figures(), [expected, 0], `${label}: the reference`);
    }
  }
  // The Free month turns while the piece runs (R-53 W2, W3): the picture
  // stays month 1's - what it spent and holds.
  await prepare();
  await cancel();
  await resume();
  await rollFreeMonth(config, shop, {index: 2, startedAt: new Date('2026-12-01T10:00:00.000Z')});
  await settle(241, 200);
  assert.deepEqual(await figures(), [5000, 600], 'the first one: nothing back - 500 still held in month 1');
  await settle(242, 0);
  await settle(243, 100);
  assert.deepEqual(await figures(), [5300, 0], 'the reference');
});

test('two of the trial\'s operations, Free\'s balance between what is left of the trial before and after: the remaining grows with each (R-43, I-153)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // 4 500 spent on the trial, two operations hold 200 each; cancelled - cut to
  // 0; 250 by hand; resumed: max(250, 100 left of the trial). Settled first:
  // 500 left of the trial, max(250, 500) = 500.
  const prepare = async () => {
    await clean();
    await open();
    await trial();
    await reserve(260, 4500);
    await settle(260, 4500);
    await reserve(261, 200);
    await reserve(262, 200);
  };
  const cancel = async () => {
    await cut();
    await movePointsByHand(config, shop, {delta: 250, note: 'support', subject: PERSON});
  };
  const resume = () => trial({trialEndsAt: new Date('2026-11-20T10:00:00.000Z')});
  await prepare();
  await settle(261, 0);
  await settle(262, 0);
  await cancel();
  await resume();
  assert.deepEqual(await figures(), [500, 0], 'the reference');
  await prepare();
  await cancel();
  await resume();
  assert.deepEqual(await figures(), [250, 400]);
  await settle(261, 0);
  assert.deepEqual(await figures(), [300, 200], 'max(250, 300) − 250');
  await settle(262, 0);
  assert.deepEqual(await figures(), [500, 0], 'max(250, 500) − max(250, 300): the remaining grew with the first');
});

test('an operation of another plan\'s trial does not grow this trial\'s remaining (R-43, I-153)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // The trial of "paid": 4 000 held; cancelled; the trial of "big" begins
  // with its 5 000. Settled first, the 3 900 left would have gone with the
  // cut - never into "big".
  const prepare = async () => {
    await clean();
    await open();
    await trial();
    await reserve(251, 4000);
    await cut();
  };
  const big = () => startTrial(config, shop, {handle: 'big', trialEndsAt: new Date('2026-11-20T10:00:00.000Z'), points: 5000});
  await prepare();
  await settle(251, 100);
  await big();
  const reference = await figures();
  await prepare();
  await big();
  await settle(251, 100);
  assert.deepEqual(await figures(), reference);
  assert.deepEqual(reference, [5000, 0]);
});

test('a later piece is the same trial: extended or resumed, joined and topped up - the same as an unbroken trial (R-48)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const joinAndTopUp = async () => {
    const piece = (await points()).cycle_key;
    await accrueCycle(config, shop, {cycleKey: PAID, cycleKind: 'paid', handle: 'paid', allotted: 0, mode: 'join', joinedWith: piece});
    await accrueCycle(config, shop, {cycleKey: `${PAID}:up:big`, cycleKind: 'paid', handle: 'big', allotted: 10000, mode: 'top_up'});
    return figures();
  };
  const spend = async () => {
    await clean();
    await open();
    await trial();
    await reserve(270, 4900);
    await settle(270, 4900);
  };
  await spend();
  assert.deepEqual(await joinAndTopUp(), [5100, 0], 'unbroken: 10 000 − 4 900 spent');
  await spend();
  await trial({trialEndsAt: new Date('2026-10-25T10:00:00.000Z')});
  assert.deepEqual(await joinAndTopUp(), [5100, 0], 'extended: the same, not 10 000');
  await spend();
  await cut();
  await trial({trialEndsAt: new Date('2026-11-20T10:00:00.000Z')});
  assert.deepEqual(await joinAndTopUp(), [5100, 0], 'cancelled and resumed: the same, not 10 000');
});

test('a top-up ends the picture: a reserve from before the trial\'s piece never brings more than settling it first (R-49)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // The reviewer's case: Free 5 500 (5 000 by hand), 500 held; the trial;
  // joined; topped up to 10 000. Settled first: 5 500 → max(5 500, 5 000) →
  // max(5 500, 10 000) = 10 000.
  const prepare = async () => {
    await clean();
    await open();
    await movePointsByHand(config, shop, {delta: 5000, note: 'support', subject: PERSON});
    await reserve(280, 500);
    await trial();
  };
  const joinAndTopUp = async () => {
    await accrueCycle(config, shop, {cycleKey: PAID, cycleKind: 'paid', handle: 'paid', allotted: 0, mode: 'join', joinedWith: trialPieceKey('paid', TRIAL_END, 0)});
    await accrueCycle(config, shop, {cycleKey: `${PAID}:up:big`, cycleKind: 'paid', handle: 'big', allotted: 10000, mode: 'top_up'});
  };
  const [first, last] = await bothOrders(prepare, joinAndTopUp, () => settle(280, 0));
  assert.deepEqual([first.figures, last.figures], [[10000, 0], [10000, 0]], 'not 10 500');

  // The trial's own operation open across a cancel, a resume, the join and
  // the top-up: what it spent is the trial's - held by the top-up and counted
  // in the cycle; what it leaves lapses - less than settling it first (6 800),
  // never more.
  await clean();
  await open();
  await trial();
  await reserve(281, 3000);
  await settle(281, 3000);
  await reserve(282, 1000);
  await cut();
  await trial({trialEndsAt: new Date('2026-11-20T10:00:00.000Z')});
  await accrueCycle(config, shop, {cycleKey: PAID, cycleKind: 'paid', handle: 'paid', allotted: 0, mode: 'join', joinedWith: (await points()).cycle_key});
  await accrueCycle(config, shop, {cycleKey: `${PAID}:up:big`, cycleKind: 'paid', handle: 'big', allotted: 10000, mode: 'top_up'});
  assert.deepEqual(await figures(), [6000, 1000], '10 000 − 3 000 spent − 1 000 held');
  await settle(282, 200);
  assert.deepEqual(await figures(), [6000, 0]);
  assert.equal((await points()).spent_in_cycle, 3200, 'its 200 are the cycle\'s');
});

test('what is left of the trial floors at 0: an overspent trial does not come back with a reserve\'s leftover (R-50)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // The reviewer's case: 1 000 by hand on the trial, 5 000 spent, 1 000 held.
  const prepare = async () => {
    await open();
    await trial();
    await movePointsByHand(config, shop, {delta: 1000, note: 'support', subject: PERSON});
    await reserve(200, 5000);
    await settle(200, 5000);
    await reserve(201, 1000);
  };
  for (const written of [0, 400]) {
    for (const order of ORDERS) {
      assert.deepEqual(await cancelAndResume(order, {prepare, written}), [0, 0], `written ${written}, ${order.join(' - ')}: nothing left of the trial`);
    }
  }
});

test('a late copy of a trial that has become a paid cycle is not a new piece (R-51)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  for (const paidInfo of [{paid: {cycleStart: TRIAL_END, monthIndex: 0}}, {}]) {
    await clean();
    await open();
    await trial();
    await accrueCycle(config, shop, {cycleKey: PAID, cycleKind: 'paid', handle: 'paid', allotted: 0, mode: 'join', joinedWith: trialPieceKey('paid', TRIAL_END, 0), ...paidInfo});
    await reserve(290, 3000);
    await settle(290, 3000);
    const late = await trial();
    assert.deepEqual([late.started, late.stale, (await points()).cycle_kind, (await points()).balance], [false, true, 'paid', 2000],
      `${paidInfo.paid ? 'by the paid cycle\'s start' : 'by the join'}: not 5 000 again`);
  }
  // The paid cycle over and the shop on Free when the late copy comes: only
  // the paid cycle's start tells. That the first paid cycle starts no earlier
  // than trialEndsAt is an assumption until it is checked live (R-56, step 4).
  await clean();
  await open();
  await trial();
  await accrueCycle(config, shop, {cycleKey: PAID, cycleKind: 'paid', handle: 'paid', allotted: 0, mode: 'join', joinedWith: trialPieceKey('paid', TRIAL_END, 0),
    paid: {cycleStart: TRIAL_END, monthIndex: 0}});
  await cut({rule: 'fresh'});
  const lateOnFree = await trial();
  assert.deepEqual([lateOnFree.started, lateOnFree.stale, (await points()).cycle_kind, (await points()).balance], [false, true, 'free', 500],
    'on Free after the paid cycle: the trial that became it does not come back');
  assert.equal((await trial({trialEndsAt: new Date('2027-05-01T10:00:00.000Z')})).started, true, 'a trial ending after the paid cycle began is a trial');
});

test('a Free operation that outlived a paid cycle and then a trial of another plan lapses: the picture is Free\'s only when Free was left (R-53 W9)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // Settled first, on the paid cycle: not its own - lapses; the paid
  // cycle's 4 000 (5 000, 1 000 taken back by hand) stay, the trial gives 1 000.
  await open();
  await reserve(295, 200);
  await paid();
  await movePointsByHand(config, shop, {delta: -1000, note: 'taken back', subject: PERSON});
  await startTrial(config, shop, {handle: 'big', trialEndsAt: new Date('2026-11-20T10:00:00.000Z'), points: 1000});
  assert.deepEqual(await figures(), [4000, 200]);
  await settle(295, 0);
  assert.deepEqual(await figures(), [4000, 0], 'no Free picture of the paid cycle');
});

test('the trial\'s remaining counts only the trial\'s reserves, not those of a paid cycle of the same plan (R-45 V6)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await trial();
  await reserve(231, 1000);
  await settle(231, 1000);
  await paid();
  await reserve(232, 300);
  await cut();
  const resumed = await trial({trialEndsAt: new Date('2026-11-20T10:00:00.000Z')});
  assert.equal(resumed.amount, 4000, '5 000 − 1 000 spent on the trial; the paid cycle\'s 300 are not the trial\'s');
});

test('two shops never wait for each other: first opens and first reserves of two shops at once all pass (R-39)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  assert.equal(POINTS_ISOLATION, 'read committed');
  const openOther = () => openShopPoints(config, other, {cycleKey: 'free:0', allotted: 500, free: {index: 0, startedAt: INSTALLED}});
  const reserveOther = (ref) => reservePoints(config, other, {ref, points: 10, subject: PERSON});
  // The same shop opened twice at once, the second time with another first
  // cycle - a paid plan seen at install (R-46 a).
  const openPaid = () => openShopPoints(config, shop, {cycleKey: PAID, cycleKind: 'paid', handle: 'paid', allotted: 5000, free: {index: 0, startedAt: INSTALLED}});
  const retriesBefore = pointsRetries();
  for (let round = 1; round <= 6; round += 1) {
    await clean();
    const opened = await Promise.allSettled([open(), openOther(), round % 2 ? open() : openPaid()]);
    assert.deepEqual(opened.map((result) => result.status), ['fulfilled', 'fulfilled', 'fulfilled'], `round ${round}: ${opened.map((result) => result.reason?.message).join(' / ')}`);
    assert.deepEqual([opened[0].value.opened, opened[2].value.opened].sort(), [false, true], 'the same shop opened twice at once: once');
    assert.equal((await core('point_cycles').where({shop_id: SHOP_ID})).length, 1, 'one first cycle credited - the loser credited none');
    const start = (await points()).balance;
    const reserved = await Promise.allSettled([
      reserve(round, 10), reserveOther(op(round)),
      reservePoints(config, shop, {ref: {kind: 'edit', id: round}, points: 10, subject: PERSON}), reserveOther({kind: 'edit', id: round}),
    ]);
    assert.deepEqual(reserved.map((result) => result.status), ['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled'],
      `round ${round}: ${reserved.map((result) => result.reason?.message).join(' / ')}`);
    assert.deepEqual([(await points()).balance, (await readShopPoints(config, OTHER_ID)).balance], [start - 20, 480]);
  }
  assert.equal(pointsRetries(), retriesBefore, 'and no transaction had to be run again: READ COMMITTED locks no gaps');
});

test('a shop/redact under way: a spend waits for it and is refused, never made for the database being erased (R-25, R-40 R11)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  const redact = await db().transaction();
  try {
    await redact.withSchema(CORE_COPY).table('shops').where({id: SHOP_ID}).update({status: 'redacted'});
    const spend = caughtAsync(() => reserve(191, 10));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await redact.commit();
    assert.equal((await spend)?.code, 'shop_mismatch', 'it waited for the shop\'s row and read it erased');
  } finally {
    if (!redact.isCompleted()) await redact.rollback();
  }
  assert.deepEqual(await figures(), [500, 0]);
  assert.equal((await core('point_reserves')).length, 0);
});

test('what a trial remembers ends with the next change of cycle: a new paid cycle, or Free (R-38, I-153)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // Free 5 500 (500 and 5 000 by hand), 500 held; the trial gives 5 000 =
  // the balance then, so what the operation leaves would all come back.
  const prepare = async () => {
    await clean();
    await open();
    await movePointsByHand(config, shop, {delta: 5000, note: 'support', subject: PERSON});
    await reserve(195, 500);
    await trial();
    const row = await points();
    assert.deepEqual([row.carry_key, row.carry_balance, row.carry_points], ['free:0', 5000, 5000]);
  };
  await prepare();
  const nothingCarried = async (when) => {
    const row = await points();
    const carry = Object.entries(row).filter(([name]) => name.startsWith('carry_'));
    assert.equal(carry.length, 7, 'the seven fields of the picture');
    assert.deepEqual(carry.filter(([, value]) => value !== null), [], `${when}: the picture is gone`);
  };
  await paid();
  await nothingCarried('a new paid cycle');
  await settle(195, 0);
  assert.deepEqual(await figures(), [5000, 0], 'a new paid cycle: Free\'s 500 lapse');

  await prepare();
  await rollFreeMonth(config, shop, {index: 1, startedAt: new Date('2026-11-01T10:00:00.000Z')});
  await cut();
  await nothingCarried('Free');
  await settle(195, 0);
  assert.deepEqual(await figures(), [500, 0], 'Free again in month 1: month 0\'s reserve lapses, it is not the trial\'s to carry');
});

test('entering Free records the month without a credit: a shop that began on a paid plan does not get the month afresh later (R-36)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await openShopPoints(config, shop, {cycleKey: PAID, cycleKind: 'paid', handle: 'paid', allotted: 5000, free: {index: 0, startedAt: INSTALLED}});
  await cut();
  assert.equal((await points()).balance, 500);
  const again = await accrueCycle(config, shop, {cycleKey: 'free:0', cycleKind: 'free', allotted: 500, free: {index: 0, startedAt: INSTALLED}});
  assert.equal(again.accrued, false, 'free:0 is recorded - with 0');
});

test('a new cycle while an operation holds its reserve: it lives on, what is left lapses, what it spent is the old cycle\'s (R-30 b)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await reserve(43, 100);
  await accrueCycle(config, shop, {cycleKey: 'free:1', cycleKind: 'free', allotted: 500, free: {index: 1, startedAt: new Date('2026-11-01T10:00:00.000Z')}});
  assert.deepEqual(await figures(), [500, 100], 'a new cycle sets the balance, it does not add to it');
  const settled = await settle(43, 40);
  assert.equal(settled.lapsed, 60);
  const now = await points();
  assert.deepEqual([now.balance, now.reserved, now.spent_in_cycle, now.free_cycle_spent], [500, 0, 0, 0], 'the old cycle\'s spend is not the new one\'s');
  const lines = await ledger();
  const spend = lines.find((row) => row.kind === 'spend');
  const lapse = lines.find((row) => row.kind === 'lapse');
  assert.deepEqual([spend.reserved_delta, spend.balance_after, spend.reserved_after], [-40, 500, 60], 'the spend line: 40 written, 60 still held');
  assert.deepEqual([lapse.reserved_delta, lapse.balance_after, lapse.reserved_after], [-60, 500, 0], 'then the 60 lapse');
  await holdsTogether();
});

test('a cycle is credited once even when two processes see it begin; a top-up once and in the same cycle; a join carries the reserves on (D-124 item 2, Q-066)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await reserve(51, 100);
  await settle(51, 100);
  const cycle = {cycleKey: 'paid:2026-10-05T00:00:00.000Z:m0', cycleKind: 'paid', handle: 'paid', allotted: 5000,
    paid: {cycleStart: new Date('2026-10-05T00:00:00.000Z'), monthIndex: 0}};
  const both = await Promise.all([accrueCycle(config, shop, cycle), accrueCycle(config, shop, cycle)]);
  assert.deepEqual(both.map((result) => result.accrued).sort(), [false, true]);
  let now = await points();
  assert.deepEqual([now.balance, now.spent_in_cycle, now.free_cycle_spent, now.paid_month_index], [5000, 0, 100, 0]);

  await reserve(52, 1000);
  await settle(52, 1000);
  await reserve(54, 300);
  const up = {cycleKey: `${cycle.cycleKey}:up:big`, cycleKind: 'paid', handle: 'big', allotted: 8000, mode: 'top_up'};
  await accrueCycle(config, shop, up);
  now = await points();
  assert.equal(now.balance, 6700, 'the new plan\'s points less what this cycle spent (1 000) and holds (300)');
  assert.deepEqual([now.cycle_key, now.cycle_handle, now.cycle_allotted], [cycle.cycleKey, 'big', 8000], 'a top-up is the same cycle');
  assert.equal((await accrueCycle(config, shop, up)).accrued, false, 'the same top-up once');
  assert.equal((await settle(54, 100)).lapsed, 0, 'a reserve made before the plan went up comes back');
  assert.equal((await points()).balance, 6900);

  await reserve(53, 200);
  const joinKey = 'paid:2026-11-04T00:00:00.000Z:m0';
  await accrueCycle(config, shop, {cycleKey: joinKey, cycleKind: 'paid', handle: 'big', allotted: 0, mode: 'join', joinedWith: cycle.cycleKey});
  now = await points();
  assert.deepEqual([now.balance, now.spent_in_cycle, now.cycle_key], [6700, 1100, joinKey], 'joined: nothing credited, nothing reset');
  assert.equal((await settle(53, 50)).lapsed, 0, 'the reserve went on with the joined cycle');
  assert.deepEqual([(await points()).balance, (await points()).spent_in_cycle], [6850, 1150]);
  const row = await core('point_cycles').where({cycle_key: joinKey}).first();
  assert.deepEqual([row.allotted, row.joined_with], [0, cycle.cycleKey]);
});

test('the Free month turns on a paid plan without a credit; leaving for Free in that month cuts, it does not credit afresh (R-36)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await accrueCycle(config, shop, {cycleKey: 'paid:2026-10-05T00:00:00.000Z:m0', cycleKind: 'paid', handle: 'paid', allotted: 5000});
  await reserve(61, 700);
  await settle(61, 700);
  assert.equal((await points()).free_cycle_spent, 700, 'month 0 counts the paid spend too');
  const rolled = await rollFreeMonth(config, shop, {index: 1, startedAt: new Date('2026-11-01T10:00:00.000Z')});
  assert.equal(rolled.rolled, true);
  let now = await points();
  assert.deepEqual([now.free_cycle_index, now.free_cycle_spent, now.balance], [1, 0, 4300], 'the month turned; the paid balance did not move');
  assert.equal((await core('point_cycles').where({cycle_key: 'free:1'}).first()).allotted, 0);
  assert.equal((await rollFreeMonth(config, shop, {index: 1, startedAt: new Date('2026-11-01T10:00:00.000Z')})).rolled, false, 'once');

  await reserve(62, 300);
  await settle(62, 300);
  await enterFree(config, shop, {freePoints: 500});
  now = await points();
  assert.deepEqual([now.cycle_key, now.balance, now.spent_in_cycle], [freePieceKey(1, 'cut', 'paid:2026-10-05T00:00:00.000Z:m0'), 200, 300],
    '500 − 300 spent in month 1, no second 500; the piece shows what the month spent');
  assert.equal((await caughtAsync(() => rollFreeMonth(config, shop, {index: 2, startedAt: new Date('2026-12-01T10:00:00.000Z')})))?.code, 'on_free', 'on Free the month turns with its points');
});

test('Free afresh after a paid cycle ended on its own: once per ended cycle, only after a paid one (Q-069 option 1)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await accrueCycle(config, shop, {cycleKey: 'paid:2026-10-05T00:00:00.000Z:m0', cycleKind: 'paid', handle: 'paid', allotted: 5000});
  await reserve(63, 4800);
  await settle(63, 4800);
  const fresh = {freePoints: 500, rule: 'fresh'};
  await enterFree(config, shop, fresh);
  let now = await points();
  assert.deepEqual([now.balance, now.cycle_key, now.free_cycle_spent, now.spent_in_cycle], [500, freePieceKey(0, 'fresh', 'paid:2026-10-05T00:00:00.000Z:m0'), 0, 0]);
  assert.equal((await core('point_cycles').where({cycle_key: now.cycle_key}).first()).allotted, 500);
  await reserve(64, 100);
  await settle(64, 100);
  assert.equal((await enterFree(config, shop, fresh)).entered, false, 'the same ended cycle gives Free afresh once');
  now = await points();
  assert.equal(now.balance, 400);
  await trial();
  assert.equal((await caughtAsync(() => enterFree(config, shop, fresh)))?.code, 'bad_fresh', 'a trial cancelled is cut, never afresh');
});

test('a plan\'s trial: in full once; a later piece gets what is left - less what its reserves hold - never more than an unbroken trial (R-34, I-145)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  const first = await trial();
  assert.deepEqual([first.first, first.amount, (await points()).balance], [true, 5000, 5000]);
  await reserve(71, 1000);
  await settle(71, 1000);
  await reserve(72, 2000);
  assert.deepEqual([(await readPlanTrial(config, SHOP_ID, 'paid')).points_credited, (await readPlanTrial(config, SHOP_ID, 'paid')).points_spent], [5000, 1000]);

  // Extended while the operation holds 2 000: a new trialEndsAt, nothing more.
  const extended = await trial({trialEndsAt: new Date('2026-10-25T10:00:00.000Z')});
  assert.equal(extended.amount, 2000, '5 000 − 1 000 spent − 2 000 held');
  assert.deepEqual(await figures(), [2000, 2000], 'balance plus reserve 4 000, plus 1 000 spent - 5 000 in all');
  const row = await points();
  assert.deepEqual([row.spent_in_cycle, row.carry_key, row.carry_balance, row.carry_points], [1000, trialPieceKey('paid', TRIAL_END, 0), 2000, 2000],
    'a later piece is the same trial: it has spent what the trial spent (R-48), and remembers the piece before');
  assert.equal((await settle(72, 500)).lapsed, 0, 'what the reserve leaves is the trial\'s - it comes back');
  assert.deepEqual(await figures(), [3500, 0]);
  await holdsTogether();
});

test('a later piece of the trial with the same trialEndsAt: what is left, not nothing; the trial does not take Free\'s points away (R-34)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await trial();
  await reserve(73, 4600);
  await settle(73, 4600);
  await enterFree(config, shop, {freePoints: 500});
  assert.deepEqual(await figures(), [0, 0], 'Free month spent past 500');
  const again = await trial();
  assert.deepEqual([again.amount, (await points()).balance, (await points()).cycle_kind], [400, 400, 'trial'], 'the same trialEndsAt - still what is left of the trial');
  assert.equal((await points()).cycle_key, trialPieceKey('paid', TRIAL_END, 1), 'a piece of its own, not the old one again');
  assert.equal((await trial()).started, false, 'asking again changes nothing');

  await clean();
  await open();
  await trial();
  await reserve(74, 4950);
  await settle(74, 4950);
  await enterFree(config, shop, {freePoints: 500});
  assert.equal((await points()).balance, 0, 'the month spent 4 950 - past Free\'s 500');
  await movePointsByHand(config, shop, {delta: 300, note: 'support', subject: PERSON});
  const resumed = await trial({trialEndsAt: new Date('2026-11-20T10:00:00.000Z')});
  assert.deepEqual([resumed.amount, (await points()).balance], [50, 300], 'max(300 of Free, 50 left of the trial)');
});

test('a manual movement needs its reason and never takes the free balance below zero', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  assert.equal((await caughtAsync(() => movePointsByHand(config, shop, {delta: 50, note: ' ', subject: PERSON})))?.code, 'no_note');
  assert.equal((await movePointsByHand(config, shop, {delta: 50, note: 'support #1', subject: PERSON})).points.balance, 550);
  await reserve(81, 400);
  assert.equal((await movePointsByHand(config, shop, {delta: -200, note: 'refund', subject: PERSON})).moved, false, '150 free, not 200');
  assert.equal((await ledger()).find((row) => row.kind === 'manual').note, 'support #1');
  await holdsTogether();
});

test('the generation of the shop\'s database: a shop that came back reserves its batch 1 anew; a stale row is refused (R-22, R-31)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await reserve(1, 100);
  await core('shops').where({id: SHOP_ID}).update({revived_count: 1});
  assert.equal((await caughtAsync(() => reserve(2, 1)))?.code, 'shop_mismatch', 'the row of the old generation');
  const anew = await reservePoints(config, {...shop, revived_count: 1}, {ref: op(1), points: 100, subject: PERSON});
  assert.equal(anew.again, false, 'not taken for a repeat of the old batch 1');
  assert.equal((await points()).balance, 300);
  await holdsTogether();
});

test('a reserve key met again closed, or for other points, is refused - never a free operation (R-31)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await reserve(91, 50);
  await settle(91, 50);
  assert.equal((await caughtAsync(() => reserve(91, 50)))?.code, 'reserve_conflict');
  await reserve(92, 100);
  assert.equal((await caughtAsync(() => reserve(92, 60)))?.code, 'reserve_conflict');
});

test('a spend begins only in an active shop; one under way settles in an uninstalled shop too (R-31)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await reserve(93, 100);
  await core('shops').where({id: SHOP_ID}).update({status: 'uninstalled'});
  assert.equal((await caughtAsync(() => reserve(94, 1)))?.code, 'shop_not_active');
  assert.equal((await settle(93, 30)).charged, 30);
  assert.deepEqual(await figures(), [470, 0]);
});

test('the figures and their line of history change together, for the same shop, or not at all (R-25)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  assert.equal((await caughtAsync(() => reservePoints(config, {...shop, db_name: 'sbe_t_966'}, {ref: op(101), points: 100, subject: PERSON})))?.code, 'shop_mismatch');
  assert.equal((await caughtAsync(() => reservePoints(config, {...shop, db_host_key: 'big-1'}, {ref: op(101), points: 1, subject: PERSON})))?.code, 'other_server');
  await db().raw(`RENAME TABLE ${quoteIdentifier(SHOP_DB)}.points_ledger TO ${quoteIdentifier(SHOP_DB)}.points_ledger_off`);
  try {
    assert.ok(await caughtAsync(() => reserve(102, 100)), 'the history could not be written');
  } finally {
    await db().raw(`RENAME TABLE ${quoteIdentifier(SHOP_DB)}.points_ledger_off TO ${quoteIdentifier(SHOP_DB)}.points_ledger`);
  }
  assert.deepEqual(await figures(), [500, 0], 'and the figures did not move');
  assert.equal((await core('point_reserves')).length, 0);
});

test('ctx.points is bound to the shop of the context: its figures and its history, one shop (I-144)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const ctx = createTenantContext(config, shop, {log: silentLog()});
  await ctx.points.open({cycleKey: 'free:0', allotted: 500, free: {index: 0, startedAt: INSTALLED}});
  await ctx.points.reserve({ref: op(111), points: 25, subject: PERSON});
  assert.deepEqual([(await ctx.points.read()).balance, (await ledger()).length], [475, 2]);
  assert.equal(ctx.dbName, SHOP_DB);
});

test('what is held after the settlements before shop/redact is let go, back to the balance (step 3 uses it)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await reserve(121, 200);
  await reservePoints(config, shop, {ref: {kind: 'edit', id: 122}, points: 1, subject: PERSON});
  assert.equal(await releaseReservesOfShop(config, SHOP_ID), 2);
  assert.deepEqual(await figures(), [500, 0]);
  await holdsTogether();
});

test('let go before shop/redact by the rules of a settlement: a reserve of a cycle that ended lapses, it does not come back (R-40)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await reserve(123, 100);
  await accrueCycle(config, shop, {cycleKey: 'paid:2026-10-05T00:00:00.000Z:m0', cycleKind: 'paid', handle: 'paid', allotted: 5000});
  await reserve(124, 200);
  assert.equal(await releaseReservesOfShop(config, SHOP_ID), 2);
  assert.deepEqual(await figures(), [5000, 0], 'the paid cycle\'s 200 back; Free\'s 100 lapsed with month 0\'s cycle');
  await holdsTogether();
});

test('the CHECKs are the last line: a balance below zero is refused by the database itself', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  const error = await caughtAsync(() => core('shop_points').where({shop_id: SHOP_ID}).update({balance: -1}));
  assert.ok(error, 'refused');
  assert.match(String(error.message), /ck_shop_points_balance/);
});

// The one JSON column of sbe_core (tests/json-columns.test.js names it): the
// ids at the feed's cursor, written and read the way the application does
// (writeJson / readJson, I-086), with the awkward values of that file.
test('the cursor of the Partner API feed: its ids come back as they went in; a failure keeps the cursor', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await core('partner_feed').del();
  assert.deepEqual((await readFeedCursor(config)).seenIds, [], 'no row - nothing read yet');
  const at = new Date('2026-10-16T16:00:00.123Z');
  const ids = ['gid://partners/Event/1', '10.00', 'null', 'true', 'Fish & "Chips" — ✓', ''];
  const saved = await saveFeedCursor(config, {cursorAt: at, seenIds: ids});
  assert.deepEqual(saved.seenIds, ids);
  assert.deepEqual(saved.cursorAt, at);
  assert.ok(saved.polledAt instanceof Date);
  await noteFeedFailure(config, 'http_429');
  const failed = await readFeedCursor(config);
  assert.deepEqual([failed.seenIds, failed.failure], [ids, 'http_429'], 'the cursor holds');
  assert.equal((await caughtAsync(() => noteFeedFailure(config, 'Bearer abc')))?.code, 'bad_failure');
  assert.equal((await saveFeedCursor(config, {cursorAt: at, seenIds: []})).failure, null, 'a good read clears the failure');
  await core('partner_feed').del();
});

test('the copy of the subscription: saved from the answer, a failure noted as a code keeps it, a tried plan once', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const trialEnd = new Date('2026-10-22T10:00:00.000Z');
  const sent = await requestMoment(config);
  const {applied, plan: saved} = await saveShopPlan(config, SHOP_ID, {handle: 'paid', status: 'trial', trialEndsAt: trialEnd, billingPeriod: 'EVERY_30_DAYS'}, {via: 'return', requestedAt: sent});
  assert.equal(applied, true);
  assert.deepEqual([saved.handle, saved.status, saved.checked_via, saved.billing_period], ['paid', 'trial', 'return', 'EVERY_30_DAYS']);
  assert.deepEqual(saved.trial_ends_at, trialEnd);
  assert.deepEqual(saved.checked_at, sent, 'checked_at - when the request was sent');
  await noteShopPlanFailure(config, SHOP_ID, 'http_429', {requestedAt: await requestMoment(config)});
  const failed = await readShopPlan(config, SHOP_ID);
  assert.deepEqual([failed.handle, failed.failure], ['paid', 'http_429'], 'the last known plan holds');
  assert.ok(failed.failed_at instanceof Date);
  assert.equal((await caughtAsync(() => noteShopPlanFailure(config, SHOP_ID, 'HTTP 429: {"token": "..."}', {requestedAt: sent})))?.code, 'bad_failure', 'a code, never a body');
  assert.equal((await saveShopPlan(config, SHOP_ID, {handle: 'paid', status: 'active'}, {via: 'daily', requestedAt: await requestMoment(config)})).plan.failed_at, null,
    'a good answer clears the failure');
  assert.equal(await notePlanTried(config, SHOP_ID, 'paid'), true);
  assert.equal(await notePlanTried(config, SHOP_ID, 'paid'), false);
  const now = await requestMoment(config);
  assert.equal((await caughtAsync(() => saveShopPlan(config, SHOP_ID, {status: 'gold'}, {via: 'daily', requestedAt: now})))?.code, 'bad_value');
  assert.equal((await caughtAsync(() => saveShopPlan(config, SHOP_ID, {handle: 'p'.repeat(65), status: 'active'}, {via: 'daily', requestedAt: now})))?.code, 'bad_handle',
    'a handle longer than its column - refused with a code, not by the database (R-37)');
  assert.equal((await caughtAsync(() => saveShopPlan(config, SHOP_ID, {handle: 'paid', status: 'active'}, {via: 'daily'})))?.code, 'bad_date',
    'no answer without the moment its request was sent (R-56 a)');
  assert.equal((await readShopPlan(config, SHOP_ID)).handle, 'paid', 'and the copy holds');
});

// R-56 a, R-112: answers in the order their requests were sent, not in the
// order they come back.
test('the copy by the moment of the request: a late answer to an earlier request changes nothing; two first copies at once - one row, the later wins; a failure of an older request fails nothing', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const at = (text) => new Date(`2026-10-17T${text}Z`);
  await core('shop_plans').where({shop_id: SHOP_ID}).del();
  // Two first copies at once - the row is not there yet: never a duplicate key.
  const both = await Promise.all([
    saveShopPlan(config, SHOP_ID, {handle: 'paid', status: 'active'}, {via: 'open', requestedAt: at('01:00:00.200')}),
    saveShopPlan(config, SHOP_ID, {handle: 'paid', status: 'trial'}, {via: 'confirm', requestedAt: at('01:00:00.100')}),
  ]);
  assert.ok(both.some((result) => result.applied), 'one of them is the copy');
  let copy = await readShopPlan(config, SHOP_ID);
  assert.deepEqual([copy.status, copy.checked_at], ['active', at('01:00:00.200')], 'whichever came first - the later request\'s answer is the copy');
  // An answer to an earlier request, back late.
  const late = await saveShopPlan(config, SHOP_ID, {handle: null, status: 'none'}, {via: 'daily', requestedAt: at('01:00:00.150')});
  assert.equal(late.applied, false);
  assert.equal((await readShopPlan(config, SHOP_ID)).status, 'active', 'the late null overwrote nothing');
  // The same moment again - not later, not applied.
  assert.equal((await saveShopPlan(config, SHOP_ID, {handle: null, status: 'none'}, {via: 'daily', requestedAt: at('01:00:00.200')})).applied, false);
  // A failure of an older request: the copy is a later request's, which did not fail.
  assert.equal(await noteShopPlanFailure(config, SHOP_ID, 'timeout', {requestedAt: at('01:00:00.150')}), 0);
  copy = await readShopPlan(config, SHOP_ID);
  assert.deepEqual([copy.failed_at, copy.failure], [null, null]);
  // A failure of a later one is noted, and the copy holds.
  assert.equal(await noteShopPlanFailure(config, SHOP_ID, 'timeout', {requestedAt: at('01:00:00.300')}), 1);
  copy = await readShopPlan(config, SHOP_ID);
  assert.deepEqual([copy.status, copy.failure], ['active', 'timeout']);
  // A later answer applies.
  assert.equal((await saveShopPlan(config, SHOP_ID, {handle: null, status: 'none'}, {via: 'daily', requestedAt: at('01:00:00.400')})).applied, true);
  assert.equal((await readShopPlan(config, SHOP_ID)).status, 'none');
  await core('shop_plans').where({shop_id: SHOP_ID}).del();
});

// ─── Time caught up with (stage 7, step 4a) ───────────────────────────────────

// The shop's first installation moved back by `interval` from the database's
// NOW(3) for the test, and put back after it - the Free months count from it.
async function installedAgo(interval, work) {
  await core('shops').where({id: SHOP_ID}).update({first_installed_at: db().raw(`NOW(3) - INTERVAL ${interval}`)});
  try {
    return await work();
  } finally {
    await core('shops').where({id: SHOP_ID}).update({first_installed_at: INSTALLED});
  }
}

// What a transaction that moves the figures does first (step 4, R-107 b):
// time caught up with, then the change - here entering Free by a cut.
const leaveCaughtUp = () => db().transaction(async (trx) => {
  await catchUpWithin(trx, config, shop);
  return enterFreeWithin(trx, config, shop, {freePoints: 500});
}, {isolationLevel: POINTS_ISOLATION});

test('a Free month turned on Free comes with its points, once; on a paid plan it turns without them (R-88, I-141, R-36)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await installedAgo('2 MONTH - INTERVAL 1 HOUR', async () => {
    await open();
    await reserve(301, 120);
    await settle(301, 120);
    assert.equal((await points()).balance, 380);
    const caught = await catchUp(config, shop);
    assert.equal(caught.caught, true);
    const now = await points();
    assert.deepEqual([now.cycle_kind, now.cycle_key, now.free_cycle_index, now.balance, now.free_cycle_spent], ['free', 'free:2', 2, 500, 0],
      'the month the shop is in now - not month 1 on the way: the count is from the anchor');
    assert.equal((await core('point_cycles').where({shop_id: SHOP_ID, cycle_key: 'free:2'}).first()).allotted, 500);
    assert.equal((await catchUp(config, shop)).caught, false, 'and once');
    assert.equal((await points()).balance, 500);
  });
  await core('point_cycles').del();
  await core('shop_points').del();
  await installedAgo('1 MONTH - INTERVAL 1 HOUR', async () => {
    await openShopPoints(config, shop, {cycleKey: PAID, cycleKind: 'paid', handle: 'paid', allotted: 5000, free: {index: 0, startedAt: INSTALLED}});
    await catchUp(config, shop);
    const now = await points();
    assert.deepEqual([now.cycle_kind, now.cycle_key, now.free_cycle_index, now.balance], ['paid', PAID, 1, 5000], 'a paid shop keeps its figures');
    assert.equal((await core('point_cycles').where({shop_id: SHOP_ID, cycle_key: 'free:1'}).first()).allotted, 0, 'the month recorded without a credit');
  });
});

test('the Free month is counted from the anchor, never month by month: 31.01 → 28.02 → 31.03 (I-141)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const anchor = new Date('2026-01-31T10:00:00.000Z');
  await core('shops').where({id: SHOP_ID}).update({first_installed_at: anchor});
  try {
    await openShopPoints(config, shop, {cycleKey: 'free:0', allotted: 500, free: {index: 0, startedAt: anchor}});
    const at = async (now) => {
      await db().transaction((trx) => catchUpWithin(trx, config, shop, {now}), {isolationLevel: POINTS_ISOLATION});
      const row = await points();
      return [row.free_cycle_index, row.free_cycle_started_at.toISOString()];
    };
    assert.deepEqual(await at(new Date('2026-02-28T10:00:00.000Z')), [1, '2026-02-28T10:00:00.000Z']);
    assert.deepEqual(await at(new Date('2026-03-31T10:00:00.000Z')), [2, '2026-03-31T10:00:00.000Z'], 'the 31st, not the 28th again');
    assert.deepEqual(await at(new Date('2026-03-30T10:00:00.000Z')), [2, '2026-03-31T10:00:00.000Z'], 'a moment before the row\'s month changes nothing');
  } finally {
    await core('shops').where({id: SHOP_ID}).update({first_installed_at: INSTALLED});
  }
});

test('a paid cycle credited while the Free month turns: the paid shop is never put on Free\'s 500 (R-107 a)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await installedAgo('1 MONTH - INTERVAL 1 HOUR', async () => {
    for (let round = 0; round < 4; round += 1) {
      await core('point_cycles').del();
      await core('shop_points').del();
      await open();
      const paid = () => accrueCycle(config, shop, {cycleKey: PAID, cycleKind: 'paid', handle: 'paid', allotted: 5000,
        paid: {cycleStart: new Date('2026-10-05T00:00:00.000Z'), monthIndex: 0}});
      const month = () => catchUp(config, shop);
      await Promise.all((round % 2 === 0 ? [paid, month] : [month, paid]).map((start) => start()));
      const now = await points();
      assert.deepEqual([now.cycle_kind, now.balance, now.free_cycle_index], ['paid', 5000, 1], `round ${round}: whichever came first`);
    }
  });
  // And the primitive refuses it outright.
  await core('point_cycles').del();
  await core('shop_points').del();
  await openShopPoints(config, shop, {cycleKey: PAID, cycleKind: 'paid', handle: 'paid', allotted: 5000, free: {index: 0, startedAt: INSTALLED}});
  const error = await caughtAsync(() => accrueCycle(config, shop, {cycleKey: 'free:1', cycleKind: 'free', allotted: 500, free: {index: 1, startedAt: new Date('2026-11-01T10:00:00.000Z')}}));
  assert.equal(error?.code, 'not_on_free');
  assert.equal((await points()).balance, 5000);
});

test('leaving a paid plan in a month the row has not turned to yet: the month first, then the cut - in both orders (R-107 b)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // 5 000 on a paid plan, 4 900 spent in month 0: 100 left. In month 1 the
  // shop leaves: min(100, 500 − 0) = 100. Cut on month 0's count and then
  // the month turned on Free would give 500.
  const prepare = async () => {
    for (const name of ['point_reserves', 'point_cycles', 'shop_points']) await core(name).del();
    await openShopPoints(config, shop, {cycleKey: PAID, cycleKind: 'paid', handle: 'paid', allotted: 5000, free: {index: 0, startedAt: INSTALLED}});
    await reserve(311, 4900);
    await settle(311, 4900);
  };
  await installedAgo('1 MONTH - INTERVAL 1 HOUR', async () => {
    await prepare();
    await leaveCaughtUp();
    await catchUp(config, shop);
    let now = await points();
    assert.deepEqual([now.cycle_kind, now.free_cycle_index, now.balance], ['free', 1, 100], 'the transition caught up first');
    await prepare();
    await catchUp(config, shop);
    await cut();
    await catchUp(config, shop);
    now = await points();
    assert.deepEqual([now.cycle_kind, now.free_cycle_index, now.balance], ['free', 1, 100], 'the month turned first, then the cut');
  });
});

test('the anchor of a paid cycle is the database\'s, never given: new startTime - NOW(3); the same - kept (R-109 f, I-142)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  const year = new Date('2026-10-05T00:00:00.000Z');
  const before = await requestMoment(config);
  await accrueCycle(config, shop, {cycleKey: `paid:${year.toISOString()}:m0`, cycleKind: 'paid', handle: 'paid', allotted: 5000, paid: {cycleStart: year, monthIndex: 0}});
  const after = await requestMoment(config);
  const first = await points();
  assert.ok(first.paid_anchor_at >= before && first.paid_anchor_at <= after, 'NOW(3) of the accrual');
  await accrueCycle(config, shop, {cycleKey: `paid:${year.toISOString()}:m1`, cycleKind: 'paid', handle: 'paid', allotted: 5000, paid: {cycleStart: year, monthIndex: 1}});
  const second = await points();
  assert.deepEqual([second.paid_anchor_at, second.paid_month_index], [first.paid_anchor_at, 1], 'the next month of the same year keeps the anchor');
  const nextYear = new Date('2027-10-05T00:00:00.000Z');
  await new Promise((resolve) => setTimeout(resolve, 5));
  await accrueCycle(config, shop, {cycleKey: `paid:${nextYear.toISOString()}:m0`, cycleKind: 'paid', handle: 'paid', allotted: 5000, paid: {cycleStart: nextYear, monthIndex: 0}});
  assert.ok((await points()).paid_anchor_at > first.paid_anchor_at, 'a new startTime - a new anchor');
  const error = await caughtAsync(() => accrueCycle(config, shop, {cycleKey: 'paid:x:m0', cycleKind: 'paid', handle: 'paid', allotted: 5000,
    paid: {cycleStart: nextYear, monthIndex: 0, anchorAt: new Date('2020-01-01T00:00:00.000Z')}}));
  assert.equal(error?.code, 'bad_anchor', 'a date given for the anchor is refused');
});

test('a top-up on a trial\'s piece is refused in the primitive: the piece\'s reserves would count twice (R-56 d)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await trial();
  await reserve(321, 300);
  const before = await points();
  const error = await caughtAsync(() => accrueCycle(config, shop, {cycleKey: `${before.cycle_key}:up:pro`, cycleKind: 'trial', handle: 'pro', allotted: 9000, mode: 'top_up'}));
  assert.equal(error?.code, 'top_up_on_trial');
  assert.deepEqual(await points(), before, 'nothing moved');
  assert.equal(await core('point_cycles').where({shop_id: SHOP_ID}).where('cycle_key', 'like', '%:up:%').count({n: '*'}).first().then((row) => Number(row.n)), 0);
});

// ─── An answer of the Partner API and what follows (stage 7, step 4b) ─────────

const CYCLE_START = new Date('2026-10-05T00:00:00.000Z');
const answer = (extra = {}) => ({
  status: 'active', handle: 'paid', billingPeriod: 'EVERY_30_DAYS', trialEndsAt: null,
  cycleStartAt: CYCLE_START, cycleEndAt: new Date('2026-11-04T00:00:00.000Z'), pendingHandle: null, cancelAtEndOfCycle: false, ...extra,
});
const trialAnswer = (extra = {}) => answer({status: 'trial', trialEndsAt: TRIAL_END, cycleStartAt: null, cycleEndAt: null, ...extra});
const apply = async (copy, {at = null} = {}) => applyAnswer(config, shop, copy, {requestedAt: at ?? await requestMoment(config), via: 'confirm'});
const cycleRow = (key) => core('point_cycles').where({shop_id: SHOP_ID, cycle_key: key}).first();

// config/business.json changed by `edit` for the length of `run` (AUTOPILOT
// §4, R-109 c: a value in the file changes what the code does).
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

test('a new paid cycle is credited by its answer, once; the same answer again - nothing; an answer to an earlier request that comes late - nothing at all (R-104, R-7)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  const early = await requestMoment(config);
  const first = await apply(answer());
  assert.deepEqual([first.applied, first.followed, first.points.balance, first.points.cycle_key], [true, 'reset', 5000, paidCycleKey(CYCLE_START, 0)]);
  assert.equal(paidCycleKey(CYCLE_START, 0), PAID);
  assert.deepEqual(first.points.paid_cycle_start, CYCLE_START, 'paid always (R-56 c)');
  assert.equal((await apply(answer())).followed, 'same');
  const next = new Date('2026-11-04T00:00:00.000Z');
  const late = await apply(answer({cycleStartAt: next, cycleEndAt: new Date('2026-12-04T00:00:00.000Z')}), {at: early});
  assert.deepEqual([late.applied, late.followed], [false, null]);
  assert.equal(await cycleRow(paidCycleKey(next, 0)), undefined, 'the late answer\'s cycle is not credited');
  assert.deepEqual((await readShopPlan(config, SHOP_ID)).cycle_start_at, CYCLE_START, 'nor its copy written');
});

test('two answers at once: whichever comes back first, the outcome is the later request\'s (R-104)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const next = new Date('2026-11-04T00:00:00.000Z');
  for (const order of [['older', 'newer'], ['newer', 'older']]) {
    for (const name of ['point_reserves', 'point_cycles', 'shop_points', 'shop_plans']) await core(name).del();
    await open();
    const older = await requestMoment(config);
    await new Promise((resolve) => setTimeout(resolve, 3));
    const newer = await requestMoment(config);
    const run = {
      older: () => apply(answer(), {at: older}),
      newer: () => apply(answer({cycleStartAt: next, cycleEndAt: new Date('2026-12-04T00:00:00.000Z')}), {at: newer}),
    };
    await Promise.all(order.map((name) => run[name]()));
    const now = await points();
    assert.deepEqual([now.cycle_key, now.balance], [paidCycleKey(next, 0), 5000], order.join(' - '));
    assert.deepEqual((await readShopPlan(config, SHOP_ID)).cycle_start_at, next);
  }
});

test('a trial, then its first paid cycle joins it and ends it (trial.own_cycle false); a copy of that trial after it - no new piece (R-56 b, c)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  const piece = await apply(trialAnswer());
  assert.deepEqual([piece.followed, piece.points.balance], ['trial', 5000], 'trial.points null - the plan\'s');
  const pieceKey = piece.points.cycle_key;
  await reserve(401, 1000);
  await settle(401, 1000);
  const join = await apply(answer({cycleStartAt: TRIAL_END, cycleEndAt: new Date('2026-11-17T10:00:00.000Z')}));
  assert.equal(join.followed, 'join');
  const row = await cycleRow(paidCycleKey(TRIAL_END, 0));
  assert.deepEqual([row.allotted, row.joined_with, row.after_trial], [0, pieceKey, pieceKey]);
  assert.deepEqual([join.points.balance, join.points.spent_in_cycle], [4000, 1000], 'one cycle with the trial');
  assert.deepEqual(join.points.paid_cycle_start, TRIAL_END, 'paid on a join too (R-56 c)');
  const again = await apply(trialAnswer());
  assert.deepEqual([again.applied, again.followed, again.points.balance, again.points.cycle_kind], [true, 'stale_trial', 4000, 'paid'],
    'told by after_trial, not by the clocks');
});

test('trial.own_cycle true: the first paid cycle is a reset of its own, and it still ends the piece (Q-066, R-56 b; R-109 c)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withBusiness((raw) => { raw.trial.own_cycle = true; }, async () => {
    await open();
    const pieceKey = (await apply(trialAnswer())).points.cycle_key;
    await reserve(402, 1000);
    await settle(402, 1000);
    const paid = await apply(answer({cycleStartAt: TRIAL_END, cycleEndAt: new Date('2026-11-17T10:00:00.000Z')}));
    assert.deepEqual([paid.followed, paid.points.balance, paid.points.spent_in_cycle], ['reset', 5000, 0]);
    const row = await cycleRow(paidCycleKey(TRIAL_END, 0));
    assert.deepEqual([row.allotted, row.joined_with, row.after_trial], [5000, null, pieceKey]);
    assert.equal((await apply(trialAnswer())).followed, 'stale_trial');
  });
});

test('trial.points: the trial\'s own points when the file names them (Q-066; R-109 c)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withBusiness((raw) => { raw.trial.points = 1234; }, async () => {
    await open();
    assert.equal((await apply(trialAnswer())).points.balance, 1234);
  });
});

test('a plan up within the same cycle tops up to its points less what the cycle spent; down - nothing till the next cycle (D-124 item 2)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withBusiness((raw) => { raw.plans.handles.pro = {points: 9000, tools: '*', price_note: 'test'}; }, async () => {
    await open();
    await apply(answer());
    await reserve(403, 1000);
    await settle(403, 1000);
    const up = await apply(answer({handle: 'pro'}));
    assert.deepEqual([up.followed, up.points.balance, up.points.cycle_key, up.points.cycle_handle], ['top_up', 8000, PAID, 'pro']);
    assert.ok(await cycleRow(`${PAID}:up:pro`));
    const down = await apply(answer({handle: 'paid', pendingHandle: 'paid'}));
    assert.deepEqual([down.followed, down.points.balance], ['same', 8000]);
  });
});

test('back in the same cycle after leaving it for Free: up to the plan\'s points less what the cycle spent - Free\'s pieces of it included; again - :back:2 (R-105, R-114)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // The Revizor's example: nothing spent, left, the cut gives 500, 500 spent
  // on Free, the same cycle back - 4 500, not 5 000 (5 500 in one cycle).
  await open();
  await apply(answer());
  await cut();
  assert.equal((await points()).balance, 500);
  await reserve(404, 500);
  await settle(404, 500);
  const back = await apply(answer());
  assert.deepEqual([back.followed, back.points.balance, back.points.cycle_key, back.points.cycle_kind, back.points.spent_in_cycle], ['back', 4500, PAID, 'paid', 500]);
  assert.equal((await cycleRow(`${PAID}:back:1`)).allotted, 4500);
  assert.equal((await apply(answer())).followed, 'same');
  // Left again: the month has spent its 500 - the cut leaves 0; back again -
  // the cycle has still spent 500 in all.
  await cut();
  assert.equal((await points()).balance, 0);
  const again = await apply(answer());
  assert.deepEqual([again.followed, again.points.balance], ['back', 4500]);
  assert.ok(await cycleRow(`${PAID}:back:2`));
  await holdsTogether();
});

test('back in the same cycle: an open reserve of Free comes into it - held now, what is left of it returns within the cycle (R-105)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await apply(answer());
  await cut();
  await reserve(405, 100);
  const back = await apply(answer());
  assert.deepEqual([back.followed, back.points.balance], ['back', 5000 - 100], 'what the cycle still holds');
  assert.equal((await core('point_reserves').where({shop_id: SHOP_ID, ref_id: 405}).first()).cycle_key, PAID);
  await settle(405, 40);
  const now = await points();
  assert.deepEqual([now.balance, now.reserved, now.spent_in_cycle], [4900 + 60, 0, 40], 'the 60 left came back, the 40 are the cycle\'s');
  await holdsTogether();
});

test('back in a cycle that joined its trial: what the trial spent is the cycle\'s too - 5 000 less every spend of both (R-127, R-48)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await apply(trialAnswer());
  await reserve(407, 4000);
  await settle(407, 4000);
  const joined = await apply(answer({cycleStartAt: TRIAL_END, cycleEndAt: new Date('2026-11-17T10:00:00.000Z')}));
  assert.equal(joined.followed, 'join');
  await reserve(408, 500);
  await settle(408, 500);
  assert.equal((await points()).balance, 500);
  await cut();
  const back = await apply(answer({cycleStartAt: TRIAL_END, cycleEndAt: new Date('2026-11-17T10:00:00.000Z')}));
  assert.deepEqual([back.followed, back.points.balance, back.points.spent_in_cycle], ['back', 5000 - 4000 - 500, 4500],
    'without the trial\'s spends it would be 4 500 - 4 000 above the norm');
});

test('back in the same cycle sets the cycle\'s figure, it does not keep Free\'s: a Free month credited while on Free does not come into the paid cycle (R-128 b)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // Installed a minute ago, so the cut is in Free month 0 whatever today's
  // date: counted from INSTALLED, it fell into a later month once the
  // calendar went a month past it, and a row never turns back (02.12).
  await installedAgo('1 MINUTE', async () => {
    await open();
    await apply(answer());
    await reserve(409, 4800);
    await settle(409, 4800);
    await cut();
    assert.equal((await points()).balance, 0);
    await installedAgo('1 MONTH - INTERVAL 1 HOUR', async () => {
      await catchUp(config, shop);
      assert.deepEqual([(await points()).cycle_key, (await points()).balance], ['free:1', 500], 'a new month of Free, its 500');
      const back = await apply(answer());
      assert.deepEqual([back.followed, back.points.balance], ['back', 200], 'the cycle\'s 5 000 less its 4 800 - not Free\'s 500');
      assert.equal((await cycleRow(`${PAID}:back:1`)).allotted, 200);
    });
  });
});

test('back in a month of a year: Free spent in an earlier month of the year is not this month\'s (R-128 a)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  const year = answer({billingPeriod: 'ANNUAL', cycleEndAt: new Date('2027-10-05T00:00:00.000Z')});
  await apply(year);
  // Month 0: left, 300 spent on Free, back.
  await cut();
  await reserve(410, 300);
  await settle(410, 300);
  assert.deepEqual([(await apply(year)).followed, (await points()).balance], ['back', 4700]);
  // That spend two hours ago, and the year begun a month and an hour ago: month 1.
  await core('point_reserves').where({shop_id: SHOP_ID, ref_id: 410}).update({created_at: db().raw('NOW(3) - INTERVAL 2 HOUR')});
  await core('shop_points').where({shop_id: SHOP_ID}).update({paid_anchor_at: db().raw('NOW(3) - INTERVAL 1 MONTH - INTERVAL 1 HOUR')});
  const m1 = await apply(year);
  assert.deepEqual([m1.followed, m1.points.cycle_key, m1.points.balance], ['reset', paidCycleKey(CYCLE_START, 1), 5000]);
  // Month 1: left, 100 on Free, back - month 0's 300 is not month 1's.
  await cut();
  await reserve(411, 100);
  await settle(411, 100);
  const back = await apply(year);
  assert.deepEqual([back.followed, back.points.cycle_key, back.points.balance], ['back', paidCycleKey(CYCLE_START, 1), 4900]);
});

test('an annual plan: the next month of the year is credited by its own key, its anchor kept (I-142)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  const year = answer({billingPeriod: 'ANNUAL', cycleEndAt: new Date('2027-10-05T00:00:00.000Z')});
  const m0 = await apply(year);
  assert.equal(m0.points.cycle_key, paidCycleKey(CYCLE_START, 0));
  await core('shop_points').where({shop_id: SHOP_ID}).update({paid_anchor_at: db().raw('NOW(3) - INTERVAL 1 MONTH - INTERVAL 1 HOUR')});
  const anchor = (await points()).paid_anchor_at;
  const m1 = await apply(year);
  assert.deepEqual([m1.followed, m1.points.cycle_key, m1.points.balance, m1.points.paid_month_index], ['reset', paidCycleKey(CYCLE_START, 1), 5000, 1]);
  assert.deepEqual(m1.points.paid_anchor_at, anchor, 'the same year - the same anchor');
});

test('an answer catches time up first: the Free month the row has not turned to yet is turned before the cycle is credited (R-107 b)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await installedAgo('1 MONTH - INTERVAL 1 HOUR', async () => {
    await open();
    assert.equal((await points()).free_cycle_index, 0);
    const paid = await apply(answer());
    assert.deepEqual([paid.followed, paid.points.cycle_key, paid.points.free_cycle_index, paid.points.balance], ['reset', PAID, 1, 5000]);
    assert.equal((await cycleRow('free:1')).allotted, 500, 'month 1 came on Free with its points, then the paid cycle');
  });
});

test('a trial answered for a removed shop is followed too - its figures wait for its return (the Revizor, 04:15)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await core('shops').where({id: SHOP_ID}).update({status: 'uninstalled'});
  const piece = await apply(trialAnswer());
  assert.deepEqual([piece.followed, piece.points.cycle_kind], ['trial', 'trial']);
});

test('removed and installed again while the subscription lives: the figures untouched (R-18 a; R-109 b)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await apply(answer());
  await reserve(406, 300);
  await settle(406, 300);
  await core('shops').where({id: SHOP_ID}).update({status: 'uninstalled'});
  assert.equal((await apply(answer())).followed, 'same', 'an answer about a removed shop is followed too');
  await core('shops').where({id: SHOP_ID}).update({status: 'active'});
  const back = await apply(answer());
  assert.deepEqual([back.followed, back.points.balance, back.points.cycle_key], ['same', 4700, PAID]);
});

test('a live answer is a plan other than the default (R-120); a handle the file does not know - the default plan\'s points; a billing period not a code - refused before the copy (R-125)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const business = getBusinessConfig();
  assert.deepEqual([liveAnswer(answer(), business), liveAnswer(answer({handle: 'free'}), business), liveAnswer(answer({status: 'none', handle: null}), business)], [true, false, false]);
  await open();
  assert.equal((await apply(answer({handle: 'free'}))).followed, 'none', 'Free by a subscription - leaving, step 4c');
  const gold = await apply(answer({handle: 'gold'}));
  assert.deepEqual([gold.followed, gold.points.balance, gold.points.cycle_handle], ['reset', 500, 'gold']);
  await core('shop_plans').where({shop_id: SHOP_ID}).del();
  const error = await caughtAsync(() => apply(answer({billingPeriod: 'EVERY_30_DAYS_AND_A_VERY_LONG_TAIL'})));
  assert.equal(error?.code, 'bad_billing_period');
  assert.equal(await readShopPlan(config, SHOP_ID), null, 'nothing written');
});

// ─── Leaving for Free (stage 7, step 4c) ──────────────────────────────────────

const NONE = {status: 'none', handle: null, billingPeriod: null, trialEndsAt: null, cycleStartAt: null, cycleEndAt: null, pendingHandle: null, cancelAtEndOfCycle: false};
const leaving = async () => {
  const row = await points();
  return [row.cycle_kind, row.leave_at === null ? null : row.leave_rule];
};
const lastLine = async () => (await ledger()).at(-1);

test('a trial cancelled - Free at once, cut (C-3); a second "none" changes nothing (R-115 a)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await apply(trialAnswer());
  await reserve(420, 300);
  await settle(420, 300);
  const left = await apply(NONE);
  assert.deepEqual([left.followed, left.points.cycle_kind, left.points.balance, left.points.leave_at], ['left', 'free', 200, null], 'min(4 700, 500 − 300)');
  assert.equal((await lastLine()).kind, 'cut');
  assert.equal((await apply(NONE)).followed, 'none', 'the copy before was none - no leaving');
});

test('a paid plan left early: cut when it left by default; keep_until_cycle_end - the paid figures until the end of the cycle, then cut (Q-068; R-109 c)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await apply(answer());
  await reserve(421, 1000);
  await settle(421, 1000);
  const cut = await apply(NONE);
  assert.deepEqual([cut.followed, cut.points.balance], ['left', 0], 'min(4 000, 500 − 1 000) - the month spent its 500');
  await withBusiness((raw) => { raw.leave_to_free.on_paid_end_early = 'keep_until_cycle_end'; }, async () => {
    for (const name of ['point_reserves', 'point_cycles', 'shop_points', 'shop_plans']) await core(name).del();
    await open();
    const paid = await apply(answer());
    await reserve(422, 1000);
    await settle(422, 1000);
    const kept = await apply(NONE);
    assert.deepEqual([kept.followed, kept.points.cycle_kind, kept.points.balance, kept.points.leave_rule], ['leaving', 'paid', 4000, 'cut']);
    // The end of the cycle by our clock: its anchor and its length by Shopify (30 days).
    assert.equal(new Date(kept.points.leave_at).getTime() - new Date(paid.points.paid_anchor_at).getTime(), 30 * 24 * 3600_000);
    // The end comes.
    await core('shop_points').where({shop_id: SHOP_ID}).update({leave_at: db().raw('NOW(3) - INTERVAL 1 SECOND')});
    const now = (await catchUp(config, shop)).points;
    assert.deepEqual([now.cycle_kind, now.balance, now.leave_at], ['free', 0, null]);
  });
});

test('keep_until_cycle_end on a year: until the end of its month of points (Q-068, a)); left early by the year\'s end, not by the month\'s (R-123)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const year = answer({billingPeriod: 'ANNUAL', cycleEndAt: new Date('2027-10-05T00:00:00.000Z')});
  await withBusiness((raw) => { raw.leave_to_free.on_paid_end_early = 'keep_until_cycle_end'; raw.leave_to_free.on_paid_cycle_end = 'fresh'; }, async () => {
    await open();
    const paid = await apply(year);
    const kept = await apply(NONE);
    const anchor = new Date(paid.points.paid_anchor_at);
    const monthOn = new Date(anchor);
    monthOn.setUTCMonth(monthOn.getUTCMonth() + 1);
    assert.deepEqual([kept.followed, new Date(kept.points.leave_at).getTime()], ['leaving', monthOn.getTime()], 'the end of month 0 of the year');
  });
  // The year begun 40 days ago - past its month 0, well within the year: left
  // early, so `cut`; by the month's end it would pass for a cycle ended, `fresh`.
  for (const name of ['point_reserves', 'point_cycles', 'shop_points', 'shop_plans']) await core(name).del();
  await withBusiness((raw) => { raw.leave_to_free.on_paid_cycle_end = 'fresh'; }, async () => {
    await open();
    await apply(year);
    await reserve(423, 1000);
    await settle(423, 1000);
    await core('shop_points').where({shop_id: SHOP_ID}).update({paid_anchor_at: db().raw('NOW(3) - INTERVAL 40 DAY')});
    const left = await apply(NONE);
    assert.deepEqual([left.followed, left.points.balance], ['left', 0], 'cut - not fresh 500');
  });
});

test('a paid cycle that ended on its own - cancelled at the end, Free pending, or left after the end by a late copy: at the end of the cycle, by on_paid_cycle_end - cut, or fresh (Q-069; R-109 c)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const clean = async () => { for (const name of ['point_reserves', 'point_cycles', 'shop_points', 'shop_plans']) await core(name).del(); };
  await open();
  await apply(answer({cancelAtEndOfCycle: true}));
  const scheduled = await apply(NONE);
  assert.deepEqual([scheduled.followed, scheduled.points.cycle_kind, scheduled.points.leave_rule], ['leaving', 'paid', 'cut'], 'at the end of the cycle, still to come');
  await clean();
  await open();
  await apply(answer({pendingHandle: 'free'}));
  assert.equal((await apply(NONE)).followed, 'leaving', 'Free pending from the end of the cycle');
  await withBusiness((raw) => { raw.leave_to_free.on_paid_cycle_end = 'fresh'; }, async () => {
    await clean();
    await open();
    await apply(answer());
    await reserve(424, 4800);
    await settle(424, 4800);
    // The cycle's 30 days are over by our clock: the copy came late. The
    // spend was the cycle's - made before its end.
    await core('shop_points').where({shop_id: SHOP_ID}).update({paid_anchor_at: db().raw('NOW(3) - INTERVAL 31 DAY')});
    await core('point_reserves').where({shop_id: SHOP_ID}).update({created_at: db().raw('NOW(3) - INTERVAL 2 DAY')});
    const ended = await apply(NONE);
    assert.deepEqual([ended.followed, ended.points.cycle_kind, ended.points.balance, ended.points.free_cycle_spent], ['left', 'free', 500, 0], 'fresh: Free\'s points from now on');
  });
});

test('Free afresh carried out late - the answer after the cycle\'s end: what was spent and held since the end is the Free month\'s, from the moment of the end on; what was made before lapses with the cycle - whichever settles first (R-143)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // Paid, 5 000; the cycle ended a day ago (our clock), the answer comes now.
  const prepare = async (settleBefore) => {
    for (const name of ['point_reserves', 'point_cycles', 'shop_points', 'shop_plans']) await core(name).del();
    await open();
    await apply(answer());
    await core('shop_points').where({shop_id: SHOP_ID}).update({paid_anchor_at: db().raw('NOW(3) - INTERVAL 31 DAY')});
    const end = new Date(new Date((await points()).paid_anchor_at).getTime() + 30 * 86_400_000);
    // The cycle's own: 100 spent, 40 still held - made two days ago.
    await reserve(431, 100);
    await settle(431, 100);
    await reserve(432, 40);
    await core('point_reserves').where({shop_id: SHOP_ID}).whereIn('ref_id', [431, 432]).update({created_at: db().raw('NOW(3) - INTERVAL 2 DAY')});
    // After the end, on the plan's points the answer had not taken away yet:
    // 300 spent; 25 spent and 50 held - both made at the very moment of the
    // end; 30 held.
    await reserve(433, 300);
    await settle(433, 300);
    await reserve(436, 25);
    await settle(436, 25);
    await reserve(434, 50);
    await core('point_reserves').where({shop_id: SHOP_ID}).whereIn('ref_id', [434, 436]).update({created_at: end});
    await reserve(435, 30);
    if (settleBefore) await settle(435, 20);
    return end;
  };
  await withBusiness((raw) => { raw.leave_to_free.on_paid_cycle_end = 'fresh'; }, async () => {
    const outcomes = [];
    for (const settleBefore of [true, false]) {
      await prepare(settleBefore);
      const left = await apply(NONE);
      assert.equal(left.followed, 'left');
      if (!settleBefore) await settle(435, 20);
      // The cycle's open reserve lapses whenever it settles.
      await settle(432, 10);
      const now = await points();
      outcomes.push([now.cycle_kind, now.balance, now.reserved, now.free_cycle_spent]);
      // 500 − 300 − 25 − 20 spent since the end − 50 held since it (at its moment too).
      assert.deepEqual(outcomes.at(-1), ['free', 105, 50, 345], settleBefore ? 'settled before the answer' : 'settled after it');
      await holdsTogether();
    }
    assert.deepEqual(outcomes[0], outcomes[1], 'the order does not change the outcome (R-38)');
    // What the end's reserve leaves comes back within the month.
    await settle(434, 10);
    assert.deepEqual([(await points()).balance, (await points()).free_cycle_spent], [145, 355]);
  });
});

test('a live answer lifts a leaving set - the same cycle, a plan up; Free by a subscription is no live answer and lifts nothing (R-115 b, R-120)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withBusiness((raw) => {
    raw.leave_to_free.on_paid_end_early = 'keep_until_cycle_end';
    raw.plans.handles.pro = {points: 9000, tools: '*', price_note: 'test'};
  }, async () => {
    await open();
    await apply(answer());
    assert.equal((await apply(NONE)).followed, 'leaving');
    const same = await apply(answer());
    assert.deepEqual([same.followed, same.points.leave_at], ['same', null], 'the same cycle - the leaving lifted');
    assert.equal((await apply(NONE)).followed, 'leaving');
    const up = await apply(answer({handle: 'pro'}));
    assert.deepEqual([up.followed, up.points.leave_at], ['top_up', null], 'a plan up - lifted too');
    // Free by a subscription: a leaving, and a second one lifts nothing.
    const free = await apply(answer({handle: 'free'}));
    assert.equal(free.followed, 'leaving');
    const again = await apply(answer({handle: 'free'}));
    assert.deepEqual([again.followed, again.points.leave_at !== null], ['none', true], 'active free twice - the leaving stays');
    await core('shop_points').where({shop_id: SHOP_ID}).update({leave_at: db().raw('NOW(3) - INTERVAL 1 SECOND')});
    assert.equal((await catchUp(config, shop)).points.cycle_kind, 'free', 'and comes in its time');
  });
});

test('when it left: the app removed after the last live copy - its uninstalled_at, otherwise the moment of the answer (R-116; our clock)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await apply(answer());
  await core('shops').where({id: SHOP_ID}).update({uninstalled_at: db().raw('NOW(3)'), status: 'uninstalled'});
  const removedAt = (await core('shops').where({id: SHOP_ID}).first()).uninstalled_at;
  assert.equal((await apply(NONE)).followed, 'left');
  assert.ok((await lastLine()).note.includes(new Date(removedAt).toISOString()), 'left at the uninstall');
  await core('shops').where({id: SHOP_ID}).update({uninstalled_at: null, status: 'active'});
});

test('a leaving caught up with later is the same as on time: cut in its month, then the months on Free with their points; a row turned past its month already - cut to the month it is in (R-116, R-122)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // Installed 1.10, paid, 4 900 of 5 000 spent in October: 100 left. Left
  // 20.10 by `cut`; caught up with on 15.12.
  const transaction = (work) => db().transaction(work, {isolationLevel: POINTS_ISOLATION});
  const prepare = async () => {
    for (const name of ['point_reserves', 'point_cycles', 'shop_points', 'shop_plans']) await core(name).del();
    await openShopPoints(config, shop, {cycleKey: PAID, cycleKind: 'paid', handle: 'paid', allotted: 5000, free: {index: 0, startedAt: INSTALLED}});
    await reserve(425, 4900);
    await settle(425, 4900);
  };
  const leaveAt = new Date('2026-10-20T00:00:00.000Z');
  const later = new Date('2026-12-15T00:00:00.000Z');
  await prepare();
  await core('shop_points').where({shop_id: SHOP_ID}).update({leave_at: leaveAt, leave_rule: 'cut'});
  await transaction((trx) => catchUpWithin(trx, config, shop, {now: later}));
  let now = await points();
  assert.deepEqual([now.cycle_kind, now.cycle_key, now.free_cycle_index, now.balance, now.leave_at], ['free', 'free:2', 2, 500, null],
    'cut to 0 in October, then November and December - 500');
  // The row turned to December on the paid plan before the leaving was set.
  await prepare();
  await transaction((trx) => catchUpWithin(trx, config, shop, {now: later}));
  assert.deepEqual([(await points()).cycle_kind, (await points()).free_cycle_index], ['paid', 2]);
  await core('shop_points').where({shop_id: SHOP_ID}).update({leave_at: leaveAt, leave_rule: 'cut'});
  await transaction((trx) => catchUpWithin(trx, config, shop, {now: later}));
  now = await points();
  assert.deepEqual([now.cycle_kind, now.free_cycle_index, now.balance], ['free', 2, 500], 'December\'s 500 - not min(100, 500)');
  assert.equal((await lastLine()).kind, 'accrual', 'raised to the month\'s points - not a cut');
  // Left 20.11 - a month the row had not turned to - caught up with 25.11: the
  // month turned first on the paid plan, then the cut by November's spend.
  await prepare();
  await core('shop_points').where({shop_id: SHOP_ID}).update({leave_at: new Date('2026-11-20T00:00:00.000Z'), leave_rule: 'cut'});
  await transaction((trx) => catchUpWithin(trx, config, shop, {now: new Date('2026-11-25T00:00:00.000Z')}));
  now = await points();
  assert.deepEqual([now.cycle_kind, now.free_cycle_index, now.balance], ['free', 1, 100], 'min(100, 500 − 0) - November spent nothing; not October\'s 4 900');
  // `fresh` caught up with in a later month spent from: what December spent
  // from the paid plan's rest before the answer is December's (R-135 a).
  await prepare();
  await transaction((trx) => catchUpWithin(trx, config, shop, {now: later}));
  await reserve(428, 50);
  await settle(428, 50);
  await core('shop_points').where({shop_id: SHOP_ID}).update({leave_at: leaveAt, leave_rule: 'fresh'});
  await transaction((trx) => catchUpWithin(trx, config, shop, {now: later}));
  now = await points();
  assert.deepEqual([now.cycle_kind, now.balance, now.free_cycle_spent], ['free', 450, 50], 'max(0, 500 − 50) - not 500 with December\'s 50 forgiven');
});

test('while frozen a plan up is not topped up either (R-135 b, Q-073); back in the cycle counts only what was moved by hand since its month began (R-135 c)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withBusiness((raw) => { raw.plans.handles.pro = {points: 9000, tools: '*', price_note: 'test'}; }, async () => {
    await open();
    await apply(answer());
    await applyFreezeEvent(config, SHOP_ID, {frozen: true, occurredAt: new Date('2026-10-17T02:00:00.000Z')});
    const up = await apply(answer({handle: 'pro'}));
    assert.deepEqual([up.followed, up.points.balance, up.points.cycle_handle], ['frozen', 5000, 'paid']);
  });
  for (const name of ['point_reserves', 'point_cycles', 'shop_points', 'shop_plans']) await core(name).del();
  await db().withSchema(SHOP_DB).table('points_ledger').del();
  await open();
  await movePointsByHand(config, shop, {delta: 300, note: 'before the cycle', subject: PERSON});
  await new Promise((resolve) => setTimeout(resolve, 5));
  await apply(answer());
  await apply(NONE);
  const back = await apply(answer());
  assert.deepEqual([back.followed, back.points.balance], ['back', 5000], 'the credit made before the cycle began is not counted again');
});

test('back in the cycle keeps what support moved by hand: a debit after a refund stays, a credit on Free stays; a return that lowers the balance is a cut (R-132)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await open();
  await apply(answer());
  await reserve(426, 1000);
  await settle(426, 1000);
  await movePointsByHand(config, shop, {delta: -2000, note: 'refund', subject: PERSON});
  await apply(NONE);
  assert.equal((await points()).balance, 0);
  await movePointsByHand(config, shop, {delta: 300, note: 'compensation', subject: PERSON});
  const back = await apply(answer());
  assert.deepEqual([back.followed, back.points.balance], ['back', 5000 - 1000 - 2000 + 300], 'the refund\'s debit and the credit both stay');
  // A month of Free while on Free, the cycle spent 4 800: back to 200 - a cut.
  for (const name of ['point_reserves', 'point_cycles', 'shop_points', 'shop_plans']) await core(name).del();
  await db().withSchema(SHOP_DB).table('points_ledger').del();
  // Installed a minute ago: the leaving in Free month 0 whatever today's date
  // (the test above, 02.12).
  await installedAgo('1 MINUTE', async () => {
    await open();
    await apply(answer());
    await reserve(427, 4800);
    await settle(427, 4800);
    await apply(NONE);
    await installedAgo('1 MONTH - INTERVAL 1 HOUR', async () => {
      await catchUp(config, shop);
      assert.equal((await points()).balance, 500);
      assert.equal((await apply(answer())).points.balance, 200);
      const line = await lastLine();
      assert.deepEqual([line.kind, line.balance_delta], ['cut', -300]);
    });
  });
});

test('a frozen subscription: set and lifted by the feed in the order of its events, never by a direct answer; while frozen a new cycle is not credited (R-108, Q-073)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const at = (text) => new Date(`2026-10-17T${text}Z`);
  await open();
  assert.equal(await applyFreezeEvent(config, SHOP_ID, {frozen: true, occurredAt: at('02:00:00.000')}), true, 'no copy yet - one made');
  let copy = await readShopPlan(config, SHOP_ID);
  assert.deepEqual([copy.status, copy.frozen, copy.handle], ['none', 1, null]);
  assert.equal(await applyFreezeEvent(config, SHOP_ID, {frozen: false, occurredAt: at('01:00:00.000')}), false, 'an older event changes nothing');
  const frozen = await apply(answer());
  assert.deepEqual([frozen.followed, frozen.points.cycle_kind, frozen.points.balance], ['frozen', 'free', 500], 'not credited while frozen');
  copy = await readShopPlan(config, SHOP_ID);
  assert.deepEqual([copy.status, copy.frozen], ['active', 1], 'the direct answer is written, the mark stays');
  assert.equal(await applyFreezeEvent(config, SHOP_ID, {frozen: false, occurredAt: at('03:00:00.000')}), true);
  const thawed = await apply(answer());
  assert.deepEqual([thawed.followed, thawed.points.balance], ['reset', 5000], 'unfrozen - the cycle it is in');
  assert.equal((await caughtAsync(() => applyFreezeEvent(config, SHOP_ID, {frozen: 'yes', occurredAt: at('04:00:00.000')})))?.code, 'bad_value');
  const sent = await requestMoment(config);
  assert.equal((await caughtAsync(() => saveShopPlan(config, SHOP_ID, {status: 'frozen', handle: 'paid'}, {via: 'feed', requestedAt: sent})))?.code, 'bad_value',
    'frozen is no status of a copy any more');
});

test('the figures of a removed shop are opened for an answer about it (the Revizor, 05:16)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await core('shops').where({id: SHOP_ID}).update({status: 'uninstalled'});
  const opened = await open();
  assert.equal(opened.opened, true);
});
