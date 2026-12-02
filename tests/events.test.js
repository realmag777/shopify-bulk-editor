// The inbox (stage 8, step 1; foundations §5; R-152, R-153): an event raised
// again - always, or "when more" from the count a person reacted at, closed
// by itself at 0 (`resolved`); a person's reactions - only those offered, only
// to an open or snoozed one; the three views - a snoozed one back when its time
// is up, by the database's clock; the sources a person may see, in the query.
// On the real MariaDB: the shop's database sbe_t_989. Then the routes: who
// sees which sources, and an event of another's source is not found.

import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {BUSINESS_FILE, getBusinessConfig, resetBusinessConfigCache} from '../src/core/points/business.js';
import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createRepositories, EVENT_VIEWS} from '../src/core/db/tenant.js';
import {rightsFromRows} from '../src/core/access/rights.js';
import {personSubject} from '../src/core/access/check.js';
import {CORE_TOOLS} from '../src/core/tools/registry.js';
import {apiEventsRouter, visibleSources, PLATFORM_SOURCE} from '../src/http/routes/api-events.js';
import {testConfig, silentLog, caughtAsync} from './helpers/env.js';
import {asTenantRepo} from './helpers/fakes.js';
import {shopContext} from './helpers/plan.js';

const config = testConfig();
const log = silentLog();
const SHOP_ID = 989;
const DB = buildTenantDbName(config, SHOP_ID);
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

let reachable = false;
let repo = null;
const db = () => getPool(config, 'default');

test.before(async () => {
  try {
    await db().raw('SELECT 1');
    reachable = true;
  } catch {
    return;
  }
  await db().raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`);
  await provisionShopDatabase(config, SHOP_ID, {log});
  repo = createRepositories(config, DB);
});

test.beforeEach(async () => {
  if (reachable) await repo.raw('events').del();
});

test.after(async () => {
  if (reachable) await db().raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`).catch(() => {});
  await closePools();
});

const check = (key, count, extra = {}) => repo.events.raise({
  source: 'catalog.checks', type: 'catalog.no_image', severity: 'info', key, reactions: ['dismiss', 'snooze'],
  data: {count}, reopen: 'when_more', ...extra,
});
const statusOf = async (key) => {
  const row = await repo.events.byKey(key);
  return row ? [row.status, row.data.count, row.reacted_count] : null;
};

test('raised "always": opened again whatever became of it, the mark of the reaction cleared (an operation\'s discrepancies)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const raise = (count) => repo.events.raise({source: 'catalog.bulk.edit', type: 'operation.discrepancies', severity: 'warning', key: 'operation:1:discrepancies', reactions: ['dismiss'], data: {batchId: 1, count}});
  assert.equal(await raise(3), 'raised');
  const {id} = await repo.events.byKey('operation:1:discrepancies');
  assert.equal((await repo.events.react(id, {reaction: 'dismiss', by: '42'})).event.status, 'dismissed');
  assert.equal(await raise(1), 'raised');
  assert.deepEqual(await statusOf('operation:1:discrepancies'), ['open', 1, null], 'fewer, and open again all the same');
});

test('raised "when more": dismissed at 12 - 5, then 6 - still closed; 13 - open again; the mark never lowered while it is closed (R-152 a)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  assert.equal(await check('k', 12), 'raised');
  const {id} = await repo.events.byKey('k');
  const reacted = await repo.events.react(id, {reaction: 'dismiss', by: '42'});
  assert.deepEqual([reacted.event.status, reacted.event.reacted_count, reacted.event.resolved_by], ['dismissed', 12, '42']);
  assert.equal(await check('k', 5), 'kept');
  assert.deepEqual(await statusOf('k'), ['dismissed', 5, 12]);
  assert.equal(await check('k', 6), 'kept');
  assert.deepEqual(await statusOf('k'), ['dismissed', 6, 12], 'not opened by 6 - the person dismissed 12');
  assert.equal(await check('k', 12), 'kept', 'as many as dismissed - not more');
  assert.equal(await check('k', 13), 'raised');
  assert.deepEqual(await statusOf('k'), ['open', 13, null]);
  // Open: more or fewer only follow - no new notice.
  const before = (await repo.events.byKey('k')).updated_at;
  assert.equal(await check('k', 20), 'kept');
  assert.deepEqual((await repo.events.byKey('k')).updated_at, before);
});

test('"when more" raised at once with a key not there yet: one event, no error (R-155 a); one opened again comes first in its view - a new notice (R-155 b)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const both = await Promise.all([check('race', 3), check('race', 3)]);
  assert.deepEqual(both.sort(), ['kept', 'raised']);
  assert.equal(Number((await repo.raw('events').where({dedupe_key: 'race'}).count({n: '*'}).first()).n), 1);
  // Many at once, so that some meet: each key raised once, never an error.
  const keys = Array.from({length: 10}, (_, n) => `race:${n}`);
  const outcomes = await Promise.all(keys.flatMap((key) => [check(key, 1), check(key, 1)]));
  assert.equal(outcomes.filter((one) => one === 'raised').length, 10);
  assert.equal(Number((await repo.raw('events').whereIn('dedupe_key', keys).count({n: '*'}).first()).n), 10);
  await repo.raw('events').whereIn('dedupe_key', keys).del();
  // Dismissed long ago; another event since; more found - first again.
  await check('old', 2);
  const old = await repo.events.byKey('old');
  await repo.events.react(old.id, {reaction: 'dismiss', by: '42'});
  await repo.raw('events').where({dedupe_key: 'old'}).update({updated_at: db().raw('NOW(3) - INTERVAL 1 DAY')});
  await repo.raw('events').where({dedupe_key: 'race'}).update({updated_at: db().raw('NOW(3) - INTERVAL 1 HOUR')});
  assert.deepEqual((await repo.events.list({view: 'open'})).rows.map((row) => row.dedupe_key), ['race']);
  assert.equal(await check('old', 3), 'raised');
  assert.deepEqual((await repo.events.list({view: 'open'})).rows.map((row) => row.dedupe_key), ['old', 'race']);
});

test('"when more" at 0: an open or snoozed one closes by itself - resolved, by the system; a person\'s close stays theirs; none is made for 0; resolved, then more - open again (R-152 b)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  assert.equal(await check('none', 0), 'none');
  assert.equal(await repo.events.byKey('none'), null);
  await check('a', 4);
  assert.equal(await check('a', 0), 'resolved');
  const resolved = await repo.events.byKey('a');
  assert.deepEqual([resolved.status, resolved.resolved_by, resolved.resolved_at instanceof Date], ['resolved', 'system', true]);
  assert.equal(await check('a', 2), 'raised', 'found again');
  // Dismissed by a person, then nothing found: theirs it stays.
  await check('b', 4);
  const {id} = await repo.events.byKey('b');
  await repo.events.react(id, {reaction: 'dismiss', by: '42'});
  assert.equal(await check('b', 0), 'kept');
  assert.deepEqual(await statusOf('b'), ['dismissed', 0, 4]);
  // Snoozed, then nothing found: resolved.
  await check('c', 4);
  const c = await repo.events.byKey('c');
  await repo.events.react(c.id, {reaction: 'snooze', by: '42', days: 1});
  assert.equal(await check('c', 0), 'resolved');
  assert.equal((await caughtAsync(() => check('d', -1)))?.name, 'TypeError');
  assert.equal((await caughtAsync(() => check('d', undefined)))?.name, 'TypeError');
});

test('snoozed: in its view until its time, then open again by the database\'s clock - counted; more than when it was snoozed opens it at once', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await check('s', 3);
  const {id} = await repo.events.byKey('s');
  const snoozed = await repo.events.react(id, {reaction: 'snooze', by: '42', days: 7});
  assert.equal(snoozed.event.status, 'snoozed');
  const ids = async (view) => (await repo.events.list({view})).rows.map((row) => row.id);
  assert.deepEqual([await ids('open'), await ids('snoozed'), await repo.events.count()], [[], [id], 0]);
  await repo.raw('events').where({id}).update({snoozed_until: db().raw('NOW(3) - INTERVAL 1 SECOND')});
  assert.deepEqual([await ids('open'), await ids('snoozed'), await repo.events.count()], [[id], [], 1], 'back when its time is up');
  // Snoozed again, then more found: open at once.
  await repo.events.react(id, {reaction: 'snooze', by: '42', days: 1});
  assert.equal(await check('s', 4), 'raised');
  assert.equal((await repo.events.byKey('s')).status, 'open');
});

test('a reaction: only one the event offers, only to an open or snoozed one, a snooze of 1 or 7 days; apply and delegate are not built yet', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await repo.events.raise({source: 'catalog.bulk.edit', type: 'operation.discrepancies', severity: 'warning', key: 'x', reactions: ['dismiss', 'apply'], data: {count: 1}});
  const {id} = await repo.events.byKey('x');
  assert.deepEqual(await repo.events.react(id, {reaction: 'snooze', by: '42', days: 1}), {error: 'reaction_not_offered'});
  assert.deepEqual(await repo.events.react(id, {reaction: 'apply', by: '42'}), {error: 'reaction_not_built'});
  assert.deepEqual(await repo.events.react(999999, {reaction: 'dismiss', by: '42'}), {error: 'not_found'});
  await check('y', 2);
  const y = await repo.events.byKey('y');
  assert.deepEqual(await repo.events.react(y.id, {reaction: 'snooze', by: '42', days: 3}), {error: 'invalid_days'});
  await repo.events.react(id, {reaction: 'dismiss', by: '42'});
  assert.deepEqual(await repo.events.react(id, {reaction: 'dismiss', by: '42'}), {error: 'not_open'});
  assert.equal((await repo.events.byKey('x')).status, 'dismissed', 'the second does nothing');
});

test('the views and the sources: newest notice first, a page at a time; only the sources given - in the query, so the count and the pages are the person\'s (R-153)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  for (let n = 1; n <= 3; n += 1) {
    await repo.events.raise({source: 'catalog.bulk.edit', type: 'operation.discrepancies', severity: 'warning', key: `op:${n}`, reactions: ['dismiss'], data: {count: n}});
    await repo.raw('events').where({dedupe_key: `op:${n}`}).update({updated_at: db().raw('NOW(3) - INTERVAL ? MINUTE', [10 - n])});
  }
  await check('img', 5);
  await repo.events.raise({source: PLATFORM_SOURCE, type: 'lab.exit', severity: 'warning', key: 'lab', reactions: ['dismiss'], data: {}});
  const all = await repo.events.list({view: 'open'});
  assert.equal(all.total, 5);
  assert.deepEqual(all.rows.slice(-3).map((row) => row.dedupe_key), ['op:3', 'op:2', 'op:1'], 'newest first');
  const mine = await repo.events.list({view: 'open', sources: [PLATFORM_SOURCE, 'catalog.checks']});
  assert.deepEqual([mine.total, mine.rows.map((row) => row.source).sort()], [2, ['catalog.checks', 'platform']]);
  assert.equal(await repo.events.count({sources: ['catalog.bulk.edit']}), 3);
  assert.equal(await repo.events.count({sources: []}), 0, 'no source - nothing');
  const paged = await repo.events.list({view: 'open', sources: ['catalog.bulk.edit'], page: 2, perPage: 2});
  assert.deepEqual([paged.total, paged.rows.map((row) => row.dedupe_key)], [3, ['op:1']]);
  assert.deepEqual([...EVENT_VIEWS], ['open', 'snoozed', 'closed']);
  await assert.rejects(() => repo.events.list({view: 'all'}), TypeError);
});

// ─── The routes ───────────────────────────────────────────────────────────────

const owner = {user_id: '1', account_owner: true, shopify_scope: 'read_products,write_products'};
const staff = {user_id: '7', account_owner: false, shopify_scope: 'read_products,write_products', shopify_edits_products: 1, shopify_edits_prices: 1};
const rightsOf = (person, tools, configured = true) => rightsFromRows({subject: personSubject(person.user_id), person, configured, held: {allowAll: false, tools: new Map(Object.entries(tools))}});
const request = (rights, fields = {}) => ({ctx: shopContext({userId: rights.subject.id, shop: {id: SHOP_ID}, ...fields}), rights});

test('who sees which sources: the owner - all; one with the inbox - the platform and the tools they may read, off the plan too (the rights of people only)', async () => {
  assert.equal(await visibleSources(request(rightsOf(owner, {}))), null);
  const sources = await visibleSources(request(rightsOf(staff, {[CORE_TOOLS.INBOX]: 'read', [CORE_TOOLS.VIEW]: 'read', [CORE_TOOLS.BULK_EDIT]: 'read'})));
  assert.deepEqual(sources, [PLATFORM_SOURCE, CORE_TOOLS.VIEW, CORE_TOOLS.BULK_EDIT, CORE_TOOLS.INBOX]);
  const none = await visibleSources(request(rightsOf(staff, {[CORE_TOOLS.INBOX]: 'read'})));
  assert.deepEqual(none, [PLATFORM_SOURCE, CORE_TOOLS.INBOX]);
  // A tool gone from the plan: what it already said stays the person's to see.
  const dir = mkdtempSync(path.join(tmpdir(), 'sbe-business-'));
  try {
    const raw = JSON.parse(readFileSync(BUSINESS_FILE, 'utf8'));
    raw.plans.handles.free.tools = [CORE_TOOLS.VIEW, CORE_TOOLS.INLINE_EDIT, CORE_TOOLS.BULK_ROLLBACK, CORE_TOOLS.ACCESS, CORE_TOOLS.INBOX];
    const file = path.join(dir, 'business.json');
    writeFileSync(file, JSON.stringify(raw));
    resetBusinessConfigCache();
    getBusinessConfig({file});
    const offPlan = await visibleSources(request(rightsOf(staff, {[CORE_TOOLS.INBOX]: 'read', [CORE_TOOLS.BULK_EDIT]: 'read'})));
    assert.deepEqual(offPlan, [PLATFORM_SOURCE, CORE_TOOLS.BULK_EDIT, CORE_TOOLS.INBOX]);
  } finally {
    resetBusinessConfigCache();
    rmSync(dir, {recursive: true, force: true});
  }
});

// The handler after the guard.
async function call(router, method, route, req) {
  const layer = router.stack.find((one) => one.route?.path === route && one.route.methods[method]);
  let status = 200;
  let body = null;
  const res = {status(code) { status = code; return this; }, json(value) { body = value; return this; }};
  let failure = null;
  await layer.route.stack.at(-1).handle(req, res, (error) => { failure = error; });
  if (failure) throw failure;
  return {status, body};
}

test('the routes: a view or a page not of its shape - 400; an event of a source the person may not see - not found, as one that is not; a snooze of other days - 400', async () => {
  const router = apiEventsRouter({config, log: silentLog()});
  const reacted = [];
  const event = {id: 5, source: CORE_TOOLS.BULK_EDIT, type: 'operation.discrepancies', severity: 'warning', status: 'open', reactions: ['dismiss'], data: {batchId: 1}, created_at: new Date(), updated_at: new Date(), snoozed_until: null, resolved_at: null, resolved_by: null};
  const repoOf = () => asTenantRepo({
    events: {
      byId: async (id) => (String(id) === '5' ? event : null),
      react: async (id, options) => { reacted.push([id, options.reaction]); return {event: {...event, status: 'dismissed', resolved_by: '7'}}; },
      list: async () => ({total: 0, rows: []}),
    },
    people: {byIds: async () => new Map()},
    operations: {held: async () => []},
  });
  const reader = rightsOf(staff, {[CORE_TOOLS.INBOX]: 'read+write', [CORE_TOOLS.VIEW]: 'read'});
  assert.equal((await call(router, 'get', '/', {...request(reader, {repo: repoOf()}), query: {view: 'all'}})).status, 400);
  assert.equal((await call(router, 'get', '/', {...request(reader, {repo: repoOf()}), query: {page: 'x'}})).status, 400);
  // Not their source: not found, and nothing done.
  assert.equal((await call(router, 'post', '/:id/dismiss', {...request(reader, {repo: repoOf()}), params: {id: '5'}})).status, 404);
  assert.deepEqual(reacted, []);
  // Theirs: done.
  const writer = rightsOf(staff, {[CORE_TOOLS.INBOX]: 'read+write', [CORE_TOOLS.BULK_EDIT]: 'read'});
  const done = await call(router, 'post', '/:id/dismiss', {...request(writer, {repo: repoOf()}), params: {id: '5'}});
  assert.deepEqual([done.status, done.body.event.status, reacted], [200, 'dismissed', [['5', 'dismiss']]]);
  assert.equal((await call(router, 'post', '/:id/snooze', {...request(writer, {repo: repoOf()}), params: {id: '5'}, body: {days: 3}})).status, 400);
  assert.equal((await call(router, 'post', '/:id/dismiss', {...request(writer, {repo: repoOf()}), params: {id: 'x'}})).status, 404);
});

test('an operation\'s discrepancies say whether the operation holds the queue now, not when raised; other events - nothing; no discrepancies - the holds not read (R-156 a)', async () => {
  const router = apiEventsRouter({config, log: silentLog()});
  const at = new Date();
  const row = (id, type, batchId) => ({id, source: CORE_TOOLS.BULK_EDIT, type, severity: 'warning', status: 'open', reactions: ['dismiss'], data: {batchId}, created_at: at, updated_at: at, snoozed_until: null, resolved_at: null, resolved_by: null});
  let rows = [row(1, 'operation.discrepancies', 41), row(2, 'operation.discrepancies', 42), row(3, 'catalog.checks:no_image', 41)];
  let heldReads = 0;
  const repo = asTenantRepo({
    events: {
      list: async () => ({total: rows.length, rows}),
      byId: async (id) => rows.find((one) => String(one.id) === String(id)) ?? null,
      react: async (id) => ({event: {...rows.find((one) => String(one.id) === String(id)), status: 'dismissed', resolved_by: '7'}}),
    },
    people: {byIds: async () => new Map()},
    operations: {held: async () => { heldReads += 1; return [{id: 41}]; }},
  });
  const writer = rightsOf(staff, {[CORE_TOOLS.INBOX]: 'read+write', [CORE_TOOLS.BULK_EDIT]: 'read'});
  const listed = await call(router, 'get', '/', {...request(writer, {repo}), query: {}});
  assert.deepEqual(listed.body.rows.map((one) => [one.id, one.queueHeld]), [['1', true], ['2', false], ['3', null]]);
  const dismissed = await call(router, 'post', '/:id/dismiss', {...request(writer, {repo}), params: {id: '1'}});
  assert.equal(dismissed.body.event.queueHeld, true);
  assert.equal(heldReads, 2);
  rows = [row(3, 'catalog.checks:no_image', 41)];
  await call(router, 'get', '/', {...request(writer, {repo}), query: {}});
  assert.equal(heldReads, 2, 'no discrepancies - no read of the holds');
});
