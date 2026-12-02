// The notices of tools leaving the lab or retiring (stage 8, step 4;
// foundations §1.5 item3, 5): `lab` of a tool's description and its check; the
// warning for a day closer than the notice owed; the events a shop gets -
// only one that has the tool, from exit_notice_days and a day before its day,
// once, closed by itself after it - through a real context of a shop; the
// job through the sync processor's own door; and what GET /api/tools says.
//
// Shop 964, database sbe_t_964, dropped afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createTenantContext} from '../src/core/db/tenant.js';
import {buildToolRegistry, validateTool, labExitAt, labExitTooSoon, ToolRegistry, makeAvailability, LAB_NOTICE_MARGIN_MS} from '../src/core/tools/registry.js';
import {getBusinessConfig} from '../src/core/points/business.js';
import {createSyncProcessor, runLabNotices, SYNC_JOB, LAB_NOTICES_EVERY_MS, RECONCILE_EVERY_MS} from '../src/workers/sync.js';
import {toolView} from '../src/http/routes/api-tools.js';
import {Hooks} from '../src/core/hooks.js';
import {testConfig, silentLog} from './helpers/env.js';
import {shopRow} from './helpers/shop.js';
import {asCoreRepo} from './helpers/fakes.js';

const config = testConfig();
const SHOP_ID = 964;
const DB = buildTenantDbName(config, SHOP_ID);
const SHOP = shopRow({id: SHOP_ID, shop_domain: 'lab-notices-test.myshopify.com', db_name: DB});
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';
const DAY = 24 * 3600_000;
const EXIT = '2026-11-20';
const EXIT_AT = Date.parse(`${EXIT}T00:00:00Z`);

let reachable = false;
const ctx = () => createTenantContext(config, SHOP, {log: silentLog()});

function tool(overrides = {}) {
  return {
    id: 'demo.lab.leaving', title: 'Leaving', description: 'A tool of the lab on its way out.', stage: 'lab', levels: ['read'],
    cost: {points: 0, unit: 'call'}, writes: 'none', preview: 'none', reversible: false, mcp: false,
    input: {type: 'object'}, output: {type: 'object'}, ext: 'demo',
    lab: {notice: 'It joins the paid plan.', exitsAt: EXIT, toPlans: ['paid']},
    ...overrides,
  };
}

function hooksWith(...tools) {
  const hooks = new Hooks();
  hooks.addFilter('tools.registry', async (list) => [...list, ...tools]);
  return hooks;
}

test.before(async () => {
  try {
    await getPool(config, 'default').raw('SELECT 1');
    reachable = true;
  } catch {
    return;
  }
  await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`);
  await provisionShopDatabase(config, SHOP_ID, {log: silentLog()});
});

test.beforeEach(async () => {
  if (!reachable) return;
  const repo = ctx().repo;
  await repo.raw('events').del();
  await repo.raw('lab_tools').del();
});

test.after(async () => {
  if (reachable) await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`).catch(() => {});
  await closePools();
});

// ─── The description ──────────────────────────────────────────────────────────

test('`lab` of a description: a lab\'s or a retiring tool\'s, a notice, a real day, plans; anything else is a problem', () => {
  assert.deepEqual(validateTool(tool()), []);
  assert.deepEqual(validateTool(tool({stage: 'retiring', lab: {notice: 'Going.', exitsAt: EXIT, toPlans: []}})), []);
  assert.deepEqual(validateTool(tool({lab: undefined})), [], 'a lab\'s tool need not say when it leaves');
  for (const [bad, problem] of [
    [{stage: 'tier'}, /stages lab, retiring/],
    [{lab: {notice: ' ', exitsAt: EXIT, toPlans: []}}, /lab.notice/],
    [{lab: {notice: 'x', exitsAt: '2026-02-30', toPlans: []}}, /lab.exitsAt/],
    [{lab: {notice: 'x', exitsAt: '20.11.2026', toPlans: []}}, /lab.exitsAt/],
    [{lab: {notice: 'x', exitsAt: EXIT, toPlans: 'paid'}}, /lab.toPlans/],
    [{lab: 'soon'}, /lab must be/],
  ]) {
    assert.match(validateTool(tool(bad)).join('; '), problem, JSON.stringify(bad));
  }
  assert.equal(labExitAt(tool()), EXIT_AT);
});

test('a day closer than the notice owed and the window\'s margin: the days left - a warning, once a process; far enough - nothing; its day gone, the stage still the same - its own warning (R-161)', async () => {
  const exitNoticeDays = 10;
  // The notice is owed from exit_notice_days; the window opens a margin
  // earlier, so a day set closer than both may come late (R-161 a).
  assert.equal(labExitTooSoon(tool(), {now: EXIT_AT - 10.5 * DAY, exitNoticeDays}), 10);
  assert.equal(labExitTooSoon(tool(), {now: EXIT_AT - 9.5 * DAY, exitNoticeDays}), 9);
  assert.equal(labExitTooSoon(tool(), {now: EXIT_AT - 11 * DAY, exitNoticeDays}), null);
  assert.equal(labExitTooSoon(tool(), {now: EXIT_AT + DAY, exitNoticeDays}), null);

  // The warnings, by the process's clock: a day four days ahead; a day gone.
  const soon = new Date(Date.now() + 4 * DAY).toISOString().slice(0, 10);
  const gone = new Date(Date.now() - 2 * DAY).toISOString().slice(0, 10);
  const log = silentLog();
  const hooks = hooksWith(
    tool({id: 'demo.lab.soon', lab: {notice: 'Soon.', exitsAt: soon, toPlans: []}}),
    tool({id: 'demo.lab.gone', lab: {notice: 'Gone.', exitsAt: gone, toPlans: []}}),
  );
  await buildToolRegistry({hooks, log});
  await buildToolRegistry({hooks, log});
  const warned = log.entries.filter((e) => e.level === 'warn').map((e) => [e.m, e.d.tool]);
  assert.deepEqual(warned, [
    ['A tool leaves sooner than the notice owed to the shops', 'demo.lab.soon'],
    ['A tool\'s day to leave has passed, its stage is the same: change it in the registry', 'demo.lab.gone'],
  ]);
});

test('the look and the tick fit the window\'s margin: a look every term, a tick every hour - the notice never later than owed (R-160)', () => {
  assert.ok(LAB_NOTICES_EVERY_MS + RECONCILE_EVERY_MS <= LAB_NOTICE_MARGIN_MS, `${LAB_NOTICES_EVERY_MS} + ${RECONCILE_EVERY_MS} of ${LAB_NOTICE_MARGIN_MS}`);
});

// ─── The events ───────────────────────────────────────────────────────────────

const statusOf = async (key) => {
  const row = await ctx().repo.events.byKey(key);
  return row ? [row.status, row.data.count] : null;
};

test('a lab\'s tool switched on: from exit_notice_days and a day before its day - one notice, of the tool, warning; again - kept; dismissed - stays; on its day - closes by itself', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const leaving = tool();
  const opens = EXIT_AT - (getBusinessConfig().lab.exitNoticeDays + 1) * DAY;
  const look = async (now, hooks = hooksWith(leaving)) => (await runLabNotices({ctx: ctx(), hooks, now})).notices[leaving.id];
  const key = `lab:${leaving.id}:exit:${EXIT}`;

  assert.equal(await look(opens), 'none', 'not switched on: nothing');
  await ctx().repo.lab.set(leaving, true, 'owner');
  assert.equal(await look(opens - 1), 'none', 'before the window: nothing');
  assert.equal(await look(opens), 'raised');
  const event = await ctx().repo.events.byKey(key);
  assert.deepEqual([event.source, event.type, event.severity, event.reactions], [leaving.id, 'lab.exit', 'warning', ['dismiss', 'snooze']]);
  assert.deepEqual(event.data, {count: 1, notice: 'It joins the paid plan.', exitsAt: EXIT, toPlans: ['paid']});
  assert.equal(await look(opens + DAY), 'kept', 'once');

  await ctx().repo.events.react(event.id, {reaction: 'dismiss', by: 'owner'});
  assert.equal(await look(opens + 2 * DAY), 'kept');
  assert.deepEqual(await statusOf(key), ['dismissed', 1], 'dismissed stays so');

  // A new day is a new notice; on that day it closes by itself.
  const later = tool({lab: {notice: 'Later.', exitsAt: '2026-11-25', toPlans: []}});
  const laterAt = Date.parse('2026-11-25T00:00:00Z');
  assert.equal(await look(laterAt - 2 * DAY, hooksWith(later)), 'raised');
  assert.equal(await look(laterAt, hooksWith(later)), 'resolved');
  assert.deepEqual(await statusOf(`lab:${leaving.id}:exit:2026-11-25`), ['resolved', 0]);
});

test('switched off while the notice is open: it closes by itself; a retiring tool its plan opens - tool.retiring; no tool leaving - nothing read', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const leaving = tool();
  await ctx().repo.lab.set(leaving, true, 'owner');
  assert.equal((await runLabNotices({ctx: ctx(), hooks: hooksWith(leaving), now: EXIT_AT - DAY})).notices[leaving.id], 'raised');
  await ctx().repo.lab.set(leaving, false, 'owner');
  assert.equal((await runLabNotices({ctx: ctx(), hooks: hooksWith(leaving), now: EXIT_AT - DAY})).notices[leaving.id], 'resolved');

  const retiring = tool({id: 'demo.old.report', stage: 'retiring', lab: {notice: 'Use the new report.', exitsAt: EXIT, toPlans: []}});
  assert.equal((await runLabNotices({ctx: ctx(), hooks: hooksWith(retiring), now: EXIT_AT - DAY})).notices[retiring.id], 'raised');
  const event = await ctx().repo.events.byKey(`tool:${retiring.id}:retiring:${EXIT}`);
  assert.deepEqual([event.type, event.source, event.data.count], ['tool.retiring', retiring.id, 1]);

  // A retiring tool the shop's plan does not open: nothing (R-160).
  const elsewhere = tool({id: 'demo.other.report', stage: 'retiring', lab: {notice: 'Elsewhere.', exitsAt: EXIT, toPlans: []}});
  const planWithout = new ToolRegistry([elsewhere], {availability: async () => makeAvailability({handle: 'free', tools: ['catalog.view'], lab: []})});
  assert.deepEqual((await runLabNotices({ctx: ctx(), registry: planWithout, now: EXIT_AT - DAY})).notices, {[elsewhere.id]: 'none'});
});

test('a notice whose tool left the set closes by itself - its day moved, its stage changed by hand, its extension off; a dismissed one stays so (R-158)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const leaving = tool();
  await ctx().repo.lab.set(leaving, true, 'owner');
  const now = EXIT_AT - DAY;
  // Events of other producers, open and snoozed: never the lab's to close (R-162).
  await ctx().repo.events.raise({source: 'catalog.checks', type: 'catalog.no_image', severity: 'info', key: 'catalog.checks:no_image', reactions: ['dismiss', 'snooze'], data: {count: 3}, reopen: 'when_more'});
  await ctx().repo.events.raise({source: 'catalog.bulk.edit', type: 'operation.discrepancies', severity: 'warning', key: 'operation:1:discrepancies', reactions: ['dismiss', 'snooze'], data: {batchId: 1, values: 1}});
  await ctx().repo.events.react((await ctx().repo.events.byKey('operation:1:discrepancies')).id, {reaction: 'snooze', by: 'owner', days: 1});
  assert.equal((await runLabNotices({ctx: ctx(), hooks: hooksWith(leaving), now})).notices[leaving.id], 'raised');

  // The day moved, the old notice open: the old one closes, the new one is raised.
  const moved = tool({lab: {...leaving.lab, exitsAt: '2026-11-21'}});
  assert.deepEqual(await runLabNotices({ctx: ctx(), hooks: hooksWith(moved), now}), {notices: {[leaving.id]: 'raised'}, closed: 1});
  assert.deepEqual(await statusOf(`lab:${leaving.id}:exit:${EXIT}`), ['resolved', 1]);
  const closed = await ctx().repo.events.byKey(`lab:${leaving.id}:exit:${EXIT}`);
  assert.equal(closed.resolved_by, 'system');

  // Its stage changed by hand on the day - `lab` taken off - the notice closes.
  const snoozedKey = `lab:${leaving.id}:exit:2026-11-21`;
  await ctx().repo.events.react((await ctx().repo.events.byKey(snoozedKey)).id, {reaction: 'snooze', by: 'owner', days: 1});
  assert.deepEqual(await runLabNotices({ctx: ctx(), hooks: hooksWith(tool({stage: 'tier', lab: undefined})), now}), {notices: {}, closed: 1});
  assert.deepEqual(await statusOf(snoozedKey), ['resolved', 1], 'a snoozed one too');

  // A dismissed one, its tool gone with its extension: it stays dismissed.
  const other = tool({id: 'demo.lab.other'});
  await ctx().repo.lab.set(other, true, 'owner');
  await runLabNotices({ctx: ctx(), hooks: hooksWith(other), now});
  const otherKey = `lab:${other.id}:exit:${EXIT}`;
  await ctx().repo.events.react((await ctx().repo.events.byKey(otherKey)).id, {reaction: 'dismiss', by: 'owner'});
  assert.deepEqual(await runLabNotices({ctx: ctx(), hooks: hooksWith(), now}), {notices: {}, closed: 0});
  assert.deepEqual(await statusOf(otherKey), ['dismissed', 1]);

  // Through every look the other producers' events stayed as they were.
  assert.equal((await ctx().repo.events.byKey('catalog.checks:no_image')).status, 'open');
  assert.equal((await ctx().repo.events.byKey('operation:1:discrepancies')).status, 'snoozed');
});

test('the job, through the sync processor\'s own door: the shop\'s registry with its extensions\' tools, its events', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const leaving = tool();
  await ctx().repo.lab.set(leaving, true, 'owner');
  const log = silentLog();
  const run = createSyncProcessor({
    config,
    log,
    hooks: hooksWith(tool({lab: {...leaving.lab, exitsAt: new Date(Date.now() + 3 * DAY).toISOString().slice(0, 10)}})),
    client: {},
    redis: {},
    repo: asCoreRepo({findShopByDomain: async () => SHOP}),
    createContext: () => ctx(),
  });
  const result = await run({id: 'lab', name: SYNC_JOB.LAB_NOTICES, data: {shopId: SHOP_ID, shopDomain: SHOP.shop_domain}, moveToDelayed: async () => {}});
  assert.deepEqual(result, {outcome: 'looked', notices: {[leaving.id]: 'raised'}, closed: 0});
  assert.ok(log.entries.some((e) => e.level === 'info' && e.m === 'Lab notices'));
});

test('the job asks Shopify nothing, so a shop that needs its sign-in again is looked at all the same - never deferred, never piling up (R-159)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const leaving = tool();
  await ctx().repo.lab.set(leaving, true, 'owner');
  const deferred = [];
  const run = createSyncProcessor({
    config,
    log: silentLog(),
    hooks: hooksWith(tool({lab: {...leaving.lab, exitsAt: new Date(Date.now() + 3 * DAY).toISOString().slice(0, 10)}})),
    client: {},
    redis: {},
    repo: asCoreRepo({findShopByDomain: async () => ({...SHOP, auth_state: 'needs_reauth'})}),
    createContext: () => ctx(),
  });
  const job = {id: 'lab', name: SYNC_JOB.LAB_NOTICES, data: {shopId: SHOP_ID, shopDomain: SHOP.shop_domain}, moveToDelayed: async (at) => { deferred.push(at); }};
  assert.equal((await run(job)).outcome, 'looked');
  assert.deepEqual(deferred, []);

  // One no longer active, or gone: nothing.
  const gone = createSyncProcessor({config, log: silentLog(), client: {}, redis: {}, repo: asCoreRepo({findShopByDomain: async () => ({...SHOP, status: 'uninstalled'})}), createContext: () => ctx()});
  assert.equal(await gone(job), 'ignored');
});

test('GET /api/tools says it: labNotice - the notice, the day, the plans; null for a tool without one, and once its day is gone (R-161 b)', () => {
  assert.deepEqual(toolView(tool(), {read: true}, {now: EXIT_AT - DAY}).labNotice, {notice: 'It joins the paid plan.', exitsAt: EXIT, toPlans: ['paid']});
  assert.equal(toolView(tool(), {read: true}, {now: EXIT_AT}).labNotice, null, 'the plate does not speak of a day gone');
  assert.equal(toolView(tool({lab: undefined}), {read: true}).labNotice, null);
});
