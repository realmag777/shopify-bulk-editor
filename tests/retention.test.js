// The cleanup of the journal after its term (D-073; D-071 item 1; D-106 item 1;
// D-107), against the real MariaDB: which batches leave and how - an edit of a
// cell whole, an operation and a rollback keeping their batch row marked
// purged_at - which stay (the last edit of a field in conflict or failed that
// nobody resolved; an operation that holds the queue), the discrepancies and
// the events after the same term, and the portions and the budget of a run
// (core/changes/retention.js, tenant.js retention).
//
// Batches and rows are put in the database directly, dated by its own clock.
//
// Shop id 976, database sbe_t_976, dropped afterwards.
import test from 'node:test';
import assert from 'node:assert/strict';
import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createRepositories, OPERATION_KIND, ROLLBACK_KIND, JOURNAL_KEPT_DAYS, discrepancyEventKey} from '../src/core/db/tenant.js';
import {writeJson} from '../src/core/db/json.js';
import {cleanJournal} from '../src/core/changes/retention.js';
import {pointsOf} from '../src/core/db/points.js';
import {testConfig, silentLog} from './helpers/env.js';
import {shopRow} from './helpers/shop.js';

const config = testConfig();
const log = silentLog();
const SHOP_ID = 976;
const DB = buildTenantDbName(config, SHOP_ID);
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

let reachable = false;
let repo = null;
const ago = (days) => getPool(config, 'default').raw('NOW(3) - INTERVAL ? DAY', [days]);

// A batch over `daysAgo` days ago by the database's clock, made an hour before
// - or `madeDaysAgo` days ago.
async function batch({kind = 'inline_edit', status = 'done', daysAgo, madeDaysAgo = null, held = false, released = false} = {}) {
  const operation = kind !== 'inline_edit';
  const [id] = await repo.raw('batches').insert({
    kind,
    tool_id: kind === 'inline_edit' ? 'catalog.edit.inline' : kind === ROLLBACK_KIND ? 'catalog.bulk.rollback' : 'catalog.bulk.edit',
    source: 'ui',
    actor: 'staff-a',
    status,
    created_at: madeDaysAgo === null
      ? getPool(config, 'default').raw('NOW(3) - INTERVAL ? DAY - INTERVAL 1 HOUR', [daysAgo])
      : getPool(config, 'default').raw('NOW(3) - INTERVAL ? DAY', [madeDaysAgo]),
    finished_at: ['done', 'done_with_errors', 'cancelled'].includes(status) ? ago(daysAgo) : null,
    queue_held_at: operation && held ? ago(daysAgo) : null,
    queue_released_at: operation && held && released ? ago(daysAgo) : null,
  });
  return Number(id);
}

// `n` rows of the journal of a batch; `entityId` - the first variant.
async function rows(batchId, n, {status = 'applied', entityId = 5000 + batchId * 100, field = 'price'} = {}) {
  const ids = [];
  for (let i = 0; i < n; i += 1) {
    const [id] = await repo.raw('changes').insert({
      batch_id: batchId,
      entity: 'variant',
      entity_id: entityId + i,
      product_id: 900,
      field,
      old_value: writeJson('1.00'),
      new_value: writeJson('2.00'),
      status,
    });
    ids.push(Number(id));
  }
  return ids;
}

async function discrepancy(batchId, changeId, {daysAgo}) {
  await repo.raw('discrepancies').insert({
    batch_id: batchId, change_id: changeId, product_id: 900, variant_id: 5000, field: 'price',
    our_value: writeJson('2.00'), their_value: writeJson('3.00'), source: 'after_write',
    detected_at: ago(daysAgo), dedupe_key: `test:${batchId}:${changeId}`,
  });
}

async function event(key, {status = 'open', daysAgo}) {
  await repo.raw('events').insert({
    source: 'catalog.bulk.edit', type: 'operation.discrepancies', severity: 'warning', dedupe_key: key,
    status, reactions: writeJson(['dismiss']), data: writeJson({}), created_at: ago(daysAgo), updated_at: ago(daysAgo),
  });
}

const count = async (table, where = {}) => Number((await repo.raw(table).where(where).count({n: '*'}).first()).n);
const batchRow = (id) => repo.raw('batches').where({id}).first('id', 'purged_at');
// The shop's points too: the reserves of the edits that go go with them (stage
// 7, step 3; R-96) - tests/points-spend.test.js holds that.
const clean = (options = {}) => cleanJournal({ctx: {repo, log, points: pointsOf(config, shopRow({id: SHOP_ID}))}, pauseMs: 0, sleep: async () => {}, ...options});

test.before(async () => {
  try {
    await getPool(config, 'default').raw('SELECT 1');
    reachable = true;
  } catch {
    reachable = false;
    return;
  }
  await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`);
  await provisionShopDatabase(config, SHOP_ID, {log});
  repo = createRepositories(config, DB);
});

test.beforeEach(async () => {
  if (!reachable) return;
  for (const table of ['discrepancies', 'events', 'changes', 'batches']) await repo.raw(table).del();
});

test.after(async () => {
  if (reachable) await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`).catch(() => {});
  await closePools();
});

test('the term is 90 days', () => {
  assert.equal(JOURNAL_KEPT_DAYS, 90);
});

test('an edit of a cell older than the term goes whole; an operation and a rollback keep their batch row, marked; younger and unfinished ones stay', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const oldEdit = await batch({daysAgo: 91});
  await rows(oldEdit, 3);
  const youngEdit = await batch({daysAgo: 89});
  await rows(youngEdit, 2);
  const oldOperation = await batch({kind: OPERATION_KIND, daysAgo: 91});
  await rows(oldOperation, 5);
  const oldRollback = await batch({kind: ROLLBACK_KIND, daysAgo: 95});
  await rows(oldRollback, 4);
  const unfinished = await batch({kind: OPERATION_KIND, status: 'running', daysAgo: 120});
  await rows(unfinished, 2, {status: 'pending'});
  // Made long ago, over only lately - queued behind a held queue, say: the
  // term runs from its end.
  const lateEnd = await batch({kind: OPERATION_KIND, daysAgo: 10, madeDaysAgo: 120});
  await rows(lateEnd, 2);

  const tally = await clean();

  assert.deepEqual([tally.batches, tally.purged, tally.deleted, tally.rows, tally.kept, tally.done], [3, 2, 1, 12, 0, true]);
  assert.equal(await batchRow(oldEdit), undefined, 'the edit of a cell goes whole');
  assert.equal(await count('changes', {batch_id: oldEdit}), 0);
  for (const id of [oldOperation, oldRollback]) {
    const row = await batchRow(id);
    assert.ok(row?.purged_at instanceof Date, `operation ${id} is kept, marked`);
    assert.equal(await count('changes', {batch_id: id}), 0, `operation ${id} has no rows left`);
  }
  assert.equal(await count('changes', {batch_id: youngEdit}), 2, 'younger than the term');
  assert.equal(await count('changes', {batch_id: unfinished}), 2, 'not over');
  assert.equal(await count('changes', {batch_id: lateEnd}), 2, 'over less than the term ago, however old');
  assert.equal((await batchRow(lateEnd)).purged_at, null);
  assert.equal((await batchRow(unfinished)).purged_at, null);

  assert.deepEqual([(await clean()).batches, (await clean()).rows], [0, 0], 'nothing is due twice');
});

test('a batch holding the last edit of a field in conflict or failed that nobody resolved stays; one a newer edit resolved goes', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const conflictStays = await batch({daysAgo: 100});
  await rows(conflictStays, 1, {status: 'conflict', entityId: 7001});
  const failedStays = await batch({daysAgo: 100});
  await rows(failedStays, 1, {status: 'failed', entityId: 7002});
  const resolved = await batch({daysAgo: 100});
  await rows(resolved, 1, {status: 'conflict', entityId: 7003});
  // A newer edit of the same field of 7003 - a value taken or another typed.
  const newer = await batch({daysAgo: 1});
  await rows(newer, 1, {entityId: 7003});
  // A newer edit of another field of 7001 resolves nothing of its price.
  const otherField = await batch({daysAgo: 1});
  await rows(otherField, 1, {entityId: 7001, field: 'title'});

  const tally = await clean();

  assert.deepEqual([tally.kept, tally.deleted], [2, 1]);
  assert.ok(await batchRow(conflictStays), 'an unresolved conflict stays');
  assert.ok(await batchRow(failedStays), 'an unresolved failure stays');
  assert.equal(await batchRow(resolved), undefined, 'resolved by a newer edit: goes');
});

test('an operation that holds the queue stays with its discrepancies and its event; one whose hold was continued goes, and they go with it', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const holding = await batch({kind: OPERATION_KIND, daysAgo: 100, held: true});
  const [holdingRow] = await rows(holding, 2);
  await discrepancy(holding, holdingRow, {daysAgo: 100});
  await event(discrepancyEventKey(holding), {daysAgo: 100});
  const continued = await batch({kind: OPERATION_KIND, daysAgo: 100, held: true, released: true});
  const [continuedRow] = await rows(continued, 2);
  await discrepancy(continued, continuedRow, {daysAgo: 100});
  await event(discrepancyEventKey(continued), {daysAgo: 100});

  const tally = await clean();

  assert.equal((await batchRow(holding)).purged_at, null, 'not purged while it holds the queue');
  assert.equal(await count('changes', {batch_id: holding}), 2);
  assert.equal(await count('discrepancies', {batch_id: holding}), 1, 'its report is still to be read');
  assert.equal(await count('events', {dedupe_key: discrepancyEventKey(holding)}), 1);
  assert.ok((await batchRow(continued)).purged_at instanceof Date);
  assert.equal(await count('discrepancies', {batch_id: continued}), 0);
  assert.equal(await count('events', {dedupe_key: discrepancyEventKey(continued)}), 0);
  assert.deepEqual([tally.purged, tally.discrepancies, tally.events, tally.openEvents], [1, 1, 1, 1]);
});

test('discrepancies and events older than the term go - an open event too, counted; younger ones stay', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const operation = await batch({kind: OPERATION_KIND, daysAgo: 10});
  const [first, second] = await rows(operation, 2);
  await discrepancy(operation, first, {daysAgo: 91});
  await discrepancy(operation, second, {daysAgo: 89});
  await event('old-closed', {status: 'dismissed', daysAgo: 91});
  await event('old-open', {status: 'open', daysAgo: 91});
  await event('old-snoozed', {status: 'snoozed', daysAgo: 92});
  await event('young-open', {status: 'open', daysAgo: 89});

  const tally = await clean();

  assert.deepEqual([tally.discrepancies, tally.events, tally.openEvents], [1, 3, 2]);
  assert.deepEqual((await repo.raw('discrepancies').select('change_id')).map((row) => Number(row.change_id)), [second]);
  assert.deepEqual((await repo.raw('events').select('dedupe_key')).map((row) => row.dedupe_key), ['young-open']);
});

test('a portion at a time; a run its budget cuts off goes on in the next, and an operation is marked before its first row goes', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const operation = await batch({kind: OPERATION_KIND, daysAgo: 91});
  await rows(operation, 7);
  const edit = await batch({daysAgo: 91});
  await rows(edit, 3);

  // A clock that moves only when the run pauses: the budget of three pauses.
  let now = 0;
  const limits = [];
  const spy = {...repo, retention: {...repo.retention, deleteRows: (id, options) => {
    limits.push(options.limit);
    return repo.retention.deleteRows(id, options);
  }}};
  const run = () => cleanJournal({ctx: {repo: spy, log, points: pointsOf(config, shopRow({id: SHOP_ID}))}, portion: 2, pauseMs: 1, budgetMs: 3, clock: () => now, sleep: async () => { now += 1; }});

  const first = await run();
  assert.equal(first.done, false, 'cut off by the budget');
  assert.ok((await batchRow(operation)).purged_at instanceof Date, 'marked before its rows went');
  const left = await count('changes', {batch_id: operation});
  assert.ok(left > 0 && left < 7, `some rows left: ${left}`);
  assert.ok(limits.every((limit) => limit === 2), 'every deletion is one portion');

  now = 0;
  const second = await run();
  now = 0;
  const third = second.done ? second : await run();
  assert.equal(third.done, true);
  assert.equal(await count('changes', {batch_id: operation}), 0, 'the rest went in the next run');
  assert.equal(await batchRow(edit), undefined);
  assert.equal(first.purged + second.purged + (third === second ? 0 : third.purged), 1, 'marked once');
});
