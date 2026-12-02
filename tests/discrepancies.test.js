// Discrepancies with changes made outside Mintwort (stage 5, step 5; D-071 items 5-6,
// tenant/008), against the real MariaDB: the rule after the write
// (core/operations/discrepancies.js) on Shopify's clock, the one before the
// write (operations.conflict), the queue an operation holds when it ends with
// them, "Continue the queue", the event, and what the warning before an
// operation counts.
//
// Operations and their journal rows are put in the database directly, so the
// moments Shopify recorded our writes are exactly the ones a test needs. A
// webhook is the rows the mapper makes of its body: the product with its
// updated_at_remote, the variants by id.
//
// Shop id 974, database sbe_t_974, dropped afterwards.
import test from 'node:test';
import assert from 'node:assert/strict';
import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createRepositories, OPERATION_KIND, ROLLBACK_KIND, DISCREPANCY_EVENT, discrepancyEventKey} from '../src/core/db/tenant.js';
import {writeJson} from '../src/core/db/json.js';
import {findAfterWrite} from '../src/core/operations/discrepancies.js';
import {testConfig, silentLog} from './helpers/env.js';

const config = testConfig();
const log = silentLog();
const SHOP_ID = 974;
const DB = buildTenantDbName(config, SHOP_ID);
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

let reachable = false;
let repo = null;

const PRODUCT = 501;
const VARIANT = 5011;
const OTHER_VARIANT = 5012;

// An operation - a bulk edit, or a rollback (`kind`): over `minutesAgo`
// minutes ago by the database's clock, or running. Its id.
async function operation({status = 'done', minutesAgo = 1, kind = OPERATION_KIND} = {}) {
  const over = ['done', 'done_with_errors', 'cancelled'].includes(status);
  const [id] = await repo.raw('batches').insert({
    kind,
    tool_id: kind === ROLLBACK_KIND ? 'catalog.bulk.rollback' : 'catalog.bulk.edit',
    source: 'ui',
    actor: 'staff-a',
    status,
    started_at: getPool(config, 'default').raw('NOW(3) - INTERVAL ? MINUTE', [minutesAgo + 5]),
    finished_at: over ? getPool(config, 'default').raw('NOW(3) - INTERVAL ? MINUTE', [minutesAgo]) : null,
  });
  return Number(id);
}

async function editBatch() {
  const [id] = await repo.raw('batches').insert({kind: 'inline_edit', tool_id: 'catalog.edit.inline', source: 'ui', actor: 'staff-b', status: 'done'});
  return Number(id);
}

// A journal row. `writtenAt` - when Shopify recorded our write, its clock.
async function row(batchId, {entity = 'variant', entityId = VARIANT, field = 'price', was = '10.00', becomes = '11.00', status = 'applied', writtenAt = null} = {}) {
  const [id] = await repo.raw('changes').insert({
    batch_id: batchId,
    entity,
    entity_id: entityId,
    product_id: PRODUCT,
    field,
    old_value: writeJson(was),
    new_value: writeJson(becomes),
    status,
    applied_at: status === 'applied' ? getPool(config, 'default').raw('NOW(3)') : null,
    remote_applied_at: writtenAt,
  });
  return Number(id);
}

// A products/update webhook as the mapper hands it on: `updatedAt` - Shopify's
// clock; `prices` - variant id -> price, the mirror's number.
const webhook = ({updatedAt, prices = {}, title = 'Blue Hat'}) => ({
  product: {id: PRODUCT, title, updated_at_remote: updatedAt},
  variants: Object.entries(prices).map(([id, price]) => ({id: Number(id), product_id: PRODUCT, price})),
});

const find = (hook) => findAfterWrite({repo, log, ...hook});
const discrepancies = async (batchId) => (await repo.discrepancies.ofOperation(batchId)).rows;
const heldIds = async () => (await repo.operations.held()).map((held) => held.id);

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

// ─── After the write ──────────────────────────────────────────────────────────

test('the webhook of our own write is none; another value later than it, inside the window, is - once, with its event, and an operation over holds the queue', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const batchId = await operation();
  const changeId = await row(batchId, {writtenAt: '2026-09-29 10:00:00.000'});

  assert.equal(await find(webhook({updatedAt: '2026-09-29 10:00:00.000', prices: {[VARIANT]: 11}})), 0, 'our own write');
  // A change made before our write, its webhook come late: our write is over it.
  assert.equal(await find(webhook({updatedAt: '2026-09-29 09:55:00.000', prices: {[VARIANT]: 9}})), 0, 'changed before our write');
  assert.deepEqual(await heldIds(), []);

  assert.equal(await find(webhook({updatedAt: '2026-09-29 10:05:00.000', prices: {[VARIANT]: 12}})), 1);
  const [found] = await discrepancies(batchId);
  assert.equal(found.source, 'after_write');
  assert.equal(found.product_id, PRODUCT);
  assert.equal(found.variant_id, VARIANT);
  assert.equal(found.field, 'price');
  assert.equal(found.our_value, '11.00');
  assert.equal(found.their_value, '12.00', 'money as the journal keeps it: in the digits of the currency (D-109)');
  assert.equal(found.written_at.toISOString(), '2026-09-29T10:00:00.000Z');
  assert.equal(found.shopify_updated_at.toISOString(), '2026-09-29T10:05:00.000Z');

  const event = await repo.events.byKey(discrepancyEventKey(batchId));
  assert.equal(event.type, DISCREPANCY_EVENT);
  assert.equal(event.source, 'catalog.bulk.edit');
  assert.equal(event.severity, 'warning');
  assert.equal(event.status, 'open');
  assert.deepEqual(event.reactions, ['dismiss']);
  assert.deepEqual(event.data, {batchId, values: 1, before: 0, after: 1});
  assert.deepEqual(await heldIds(), [batchId], 'over: the queue is held at once');

  assert.equal(await find(webhook({updatedAt: '2026-09-29 10:05:00.000', prices: {[VARIANT]: 12}})), 0, 'the same webhook again');
  assert.equal((await discrepancies(batchId)).length, 1);
  assert.equal(changeId > 0, true);
});

test('an edit through Mintwort after the operation is ours: its webhook is none, and the next change is measured against it', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const batchId = await operation();
  await row(batchId, {writtenAt: '2026-09-29 10:00:00.000'});
  await row(await editBatch(), {was: '11.00', becomes: '12.50', writtenAt: '2026-09-29 10:10:00.000'});

  assert.equal(await find(webhook({updatedAt: '2026-09-29 10:10:00.000', prices: {[VARIANT]: 12.5}})), 0);
  // Something else of the product changed later: its webhook carries our value.
  assert.equal(await find(webhook({updatedAt: '2026-09-29 10:15:00.000', prices: {[VARIANT]: 12.5}, title: 'Blue Hat 2'})), 0);
  assert.equal(await find(webhook({updatedAt: '2026-09-29 10:20:00.000', prices: {[VARIANT]: 13}})), 1);
  const [found] = await discrepancies(batchId);
  assert.equal(found.our_value, '12.50');
  assert.equal(found.written_at.toISOString(), '2026-09-29T10:10:00.000Z');
});

test('the window is Shopify\'s clock: an hour after the operation\'s last write, however late the webhook comes; later than that - none', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const batchId = await operation();
  await row(batchId, {writtenAt: '2026-09-29 10:00:00.000'});
  await row(batchId, {entityId: OTHER_VARIANT, writtenAt: '2026-09-29 10:20:00.000'});

  assert.equal(await find(webhook({updatedAt: '2026-09-29 11:20:01.000', prices: {[VARIANT]: 12, [OTHER_VARIANT]: 11}})), 0, 'past the window');
  assert.equal(await find(webhook({updatedAt: '2026-09-29 11:19:59.000', prices: {[VARIANT]: 12, [OTHER_VARIANT]: 11}})), 1, 'inside it');
});

test('an operation over longer ago than its window and the retries of a webhook, by the database\'s clock, is not looked at', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const batchId = await operation({minutesAgo: 6 * 60});
  await row(batchId, {writtenAt: '2026-09-29 10:00:00.000'});
  assert.equal(await find(webhook({updatedAt: '2026-09-29 10:05:00.000', prices: {[VARIANT]: 12}})), 0);
});

test('a value with a row of ours still to be sent is left alone; a running operation holds the queue when it ends - once', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const batchId = await operation({status: 'running'});
  await row(batchId, {writtenAt: '2026-09-29 10:00:00.000'});
  const waiting = await row(await editBatch(), {was: '11.00', becomes: '13.00', status: 'pending'});

  assert.equal(await find(webhook({updatedAt: '2026-09-29 10:05:00.000', prices: {[VARIANT]: 13}})), 0, 'maybe our own write on its way');
  await repo.raw('changes').where({id: waiting}).update({status: 'discarded'});

  assert.equal(await find(webhook({updatedAt: '2026-09-29 10:05:00.000', prices: {[VARIANT]: 13}})), 1);
  assert.deepEqual(await heldIds(), [], 'running: not held yet');

  assert.equal((await repo.operations.settle(batchId)).finished, true);
  assert.deepEqual(await heldIds(), [batchId], 'held when it ends');
  assert.equal(await repo.operations.releaseHold(batchId, 'staff-c'), 1);
  const released = await repo.operations.byId(batchId);
  assert.equal(released.queue_released_by, 'staff-c');
  await repo.operations.settle(batchId);
  assert.deepEqual(await heldIds(), [], 'settled again, not held again');
});

// D-104 item 3, D-127 (R-185): a rollback writes over whatever stands, so its
// discrepancies are only the ones after its write - another program writing
// over the rollback's value inside its window. They hold the queue as an
// operation's do: a running rollback when it ends, one over at once.
test('a rollback\'s discrepancy after its write holds the queue: a running one when it ends, one over at once', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const running = await operation({status: 'running', kind: ROLLBACK_KIND});
  await row(running, {was: '11.00', becomes: '10.00', writtenAt: '2026-09-29 10:00:00.000'});
  assert.equal(await find(webhook({updatedAt: '2026-09-29 10:05:00.000', prices: {[VARIANT]: 14}})), 1);
  assert.equal((await discrepancies(running))[0].source, 'after_write');
  assert.deepEqual(await heldIds(), [], 'running: not held yet');
  assert.equal((await repo.operations.settle(running)).finished, true);
  assert.deepEqual(await heldIds(), [running], 'the rollback ended: it holds the queue');
  assert.equal(await repo.operations.releaseHold(running, 'staff-c'), 1);

  const over = await operation({kind: ROLLBACK_KIND});
  await row(over, {entityId: OTHER_VARIANT, was: '21.00', becomes: '20.00', writtenAt: '2026-09-29 11:00:00.000'});
  assert.equal(await find(webhook({updatedAt: '2026-09-29 11:05:00.000', prices: {[OTHER_VARIANT]: 25}})), 1);
  assert.deepEqual(await heldIds(), [over], 'over: held at once');
});

test('their value found once stays one; another later one after the queue was continued holds it again', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const batchId = await operation();
  await row(batchId, {writtenAt: '2026-09-29 10:00:00.000'});
  assert.equal(await find(webhook({updatedAt: '2026-09-29 10:05:00.000', prices: {[VARIANT]: 12}})), 1);
  assert.equal(await repo.operations.releaseHold(batchId, 'staff-c'), 1);
  assert.deepEqual(await heldIds(), []);
  // Someone dismissed the event meanwhile.
  await repo.raw('events').where({dedupe_key: discrepancyEventKey(batchId)}).update({status: 'dismissed', resolved_by: 'staff-c'});

  // The product changed again - something else - and its webhook brings their
  // price back: nothing new, the queue stays free.
  assert.equal(await find(webhook({updatedAt: '2026-09-29 10:15:00.000', prices: {[VARIANT]: '12.00'}, title: 'Blue Hat 2'})), 0);
  assert.deepEqual(await heldIds(), []);
  assert.equal((await discrepancies(batchId)).length, 1);

  assert.equal(await find(webhook({updatedAt: '2026-09-29 10:30:00.000', prices: {[VARIANT]: 14}})), 1);
  assert.deepEqual(await heldIds(), [batchId]);
  const event = await repo.events.byKey(discrepancyEventKey(batchId));
  assert.deepEqual(event.data, {batchId, values: 1, before: 0, after: 1}, 'one value, changed twice');
  assert.deepEqual([event.status, event.resolved_by], ['open', null], 'a new notice: opened again');
});

test('a shift of updatedAt with nothing changed is none; a title counts as a price does', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const batchId = await operation();
  await row(batchId, {writtenAt: '2026-09-29 10:00:00.000'});
  await row(batchId, {entity: 'product', entityId: PRODUCT, field: 'title', was: 'Blue Hat', becomes: 'Blue Hat (new)', writtenAt: '2026-09-29 10:00:00.000'});

  assert.equal(await find(webhook({updatedAt: '2026-09-29 10:40:00.000', prices: {[VARIANT]: '11.0000'}, title: 'Blue Hat (new)'})), 0);
  assert.equal(await find(webhook({updatedAt: '2026-09-29 10:41:00.000', prices: {[VARIANT]: 11}, title: 'Blue Hat (sale)'})), 1);
  const [found] = await discrepancies(batchId);
  assert.equal(found.field, 'title');
  assert.equal(found.variant_id, null);
  assert.equal(found.their_value, 'Blue Hat (sale)');
});

// ─── Before the write ─────────────────────────────────────────────────────────

test('before the write: a row of an operation that finds another value goes to conflict with its discrepancy, in one go', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const batchId = await operation({status: 'running'});
  const changeId = await row(batchId, {status: 'sending'});
  const change = await repo.changes.byId(changeId);

  assert.equal(await repo.operations.conflict(change, '10.50'), true);
  const settled = await repo.changes.byId(changeId);
  assert.equal(settled.status, 'conflict');
  assert.equal(settled.remote_value_at_conflict, '10.50');
  const [found] = await discrepancies(batchId);
  assert.equal(found.source, 'before_write');
  assert.equal(found.our_value, '10.00', 'what the row expected - the preview\'s value');
  assert.equal(found.their_value, '10.50');
  assert.equal(found.written_at, null);
  assert.deepEqual((await repo.events.byKey(discrepancyEventKey(batchId))).data, {batchId, values: 1, before: 1, after: 0});

  assert.equal(await repo.operations.conflict(change, '10.50'), false, 'not active any more');
  assert.equal((await discrepancies(batchId)).length, 1);

  const ended = await repo.operations.settle(batchId);
  assert.equal(ended.status, 'done_with_errors');
  assert.deepEqual(await heldIds(), [batchId]);
});

// ─── The queue ────────────────────────────────────────────────────────────────

test('no queued operation starts while one holds the queue; continuing it starts the next', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const held = await operation({status: 'running'});
  await repo.operations.conflict(await repo.changes.byId(await row(held, {status: 'sending'})), '10.50');
  await repo.operations.settle(held);
  const [next] = await repo.raw('batches').insert({kind: OPERATION_KIND, tool_id: 'catalog.bulk.edit', source: 'ui', actor: 'staff-b', status: 'queued'});

  assert.equal(await repo.operations.claimNext(), null);
  assert.equal((await repo.operations.byId(next)).status, 'queued');
  assert.equal(await repo.operations.releaseHold(held, 'staff-b'), 1);
  assert.equal(await repo.operations.releaseHold(held, 'staff-b'), 0, 'free already');
  assert.deepEqual(await repo.operations.claimNext(), {batchId: Number(next), draftId: null});
  assert.equal((await repo.operations.byId(next)).status, 'running');
});

// ─── The counts and the warning ───────────────────────────────────────────────

test('the counts by operation, and the recent ones after the write: values, operations, the minutes after our write', async (t) => {
  if (!reachable) return t.skip(SKIP);
  assert.equal(await repo.discrepancies.recent({days: 30}), null, 'none yet');
  const first = await operation();
  await row(first, {writtenAt: '2026-09-29 10:00:00.000'});
  await row(first, {entityId: OTHER_VARIANT, writtenAt: '2026-09-29 10:00:00.000'});
  assert.equal(await find(webhook({updatedAt: '2026-09-29 10:05:00.000', prices: {[VARIANT]: 12, [OTHER_VARIANT]: 11}})), 1);
  assert.equal(await find(webhook({updatedAt: '2026-09-29 10:20:00.000', prices: {[VARIANT]: 12, [OTHER_VARIANT]: 15}})), 1);
  const second = await operation({status: 'running'});
  await repo.operations.conflict(await repo.changes.byId(await row(second, {entityId: 7777, status: 'sending'})), '1.00');

  const counts = await repo.discrepancies.countsOf([first, second]);
  assert.deepEqual(counts.get(first), {values: 2, before: 0, after: 2});
  assert.deepEqual((await repo.events.byKey(discrepancyEventKey(first))).data, {batchId: first, values: 2, before: 0, after: 2}, 'the event counts the second too');
  assert.deepEqual(counts.get(second), {values: 1, before: 1, after: 0});
  assert.deepEqual(await repo.discrepancies.recent({days: 30}), {values: 2, operations: 1, minutes: {median: 5, longest: 20}});
});

// ─── Many products at once: a page of the reconciliation (D-102 item 2), a batch
// of the full sync (D-104 item 4) ───────────────────────────────────────────────

// What the operations watched wrote of many products at once - by our own
// write: stamped applied rows, in the journal's order; a product past the
// first chunk of the question too.
test('what the operations wrote of many products: their stamped applied rows only', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const op = await operation({status: 'done'});
  const other = await operation({status: 'done'});
  const insert = (batchId, productId, {status = 'applied', writtenAt = '2026-09-29 10:00:00.000'} = {}) => repo.raw('changes').insert({
    batch_id: batchId,
    entity: 'variant',
    entity_id: productId * 10,
    product_id: productId,
    field: 'price',
    old_value: writeJson('1.00'),
    new_value: writeJson('2.00'),
    status,
    remote_applied_at: status === 'applied' ? writtenAt : null,
  });
  await insert(op, 601);
  await insert(op, 602, {writtenAt: null});
  await insert(op, 603, {status: 'conflict'});
  await insert(other, 604);

  await insert(op, 606);
  await insert(op, 601, {writtenAt: '2026-09-29 10:05:00.000'});

  const products = async (batchIds, productIds) => (await repo.discrepancies.writtenOf(batchIds, productIds)).map((change) => change.product_id);
  assert.deepEqual(await products([op], [601, 602, 603, 604, 605]), [601, 601], 'not "already there", not a conflict, not another operation\'s');
  assert.deepEqual(await products([op, other], [601, 604]), [601, 604, 601], "the journal's order");
  // 250 products a question: the one asked after them is still answered.
  const many = Array.from({length: 250}, (_, i) => 90_000 + i);
  assert.deepEqual(await products([op], [...many, 606]), [606]);
  assert.deepEqual(await products([], [601]), []);
  assert.deepEqual(await products([op], []), []);
});

// The journal's last word on values of more than one entity and field: asked
// by (entity, field), the ids of each in one list (I-119) - exactly the values
// asked, not another field of the same variant, not the same field of another.
test("the journal's last word: exactly the values asked, however many", async (t) => {
  if (!reachable) return t.skip(SKIP);
  const op = await operation({status: 'done'});
  const put = (entityId, field, becomes, {entity = 'variant', status = 'applied', writtenAt = '2026-09-29 10:00:00.000'} = {}) => repo.raw('changes').insert({
    batch_id: op,
    entity,
    entity_id: entityId,
    product_id: 701,
    field,
    old_value: writeJson('1.00'),
    new_value: writeJson(becomes),
    status,
    remote_applied_at: status === 'applied' ? writtenAt : null,
  });
  await put(7011, 'price', '2.00');
  await put(7011, 'price', '3.00', {writtenAt: '2026-09-29 10:07:00.000'});
  await put(7011, 'compare_at_price', '9.00');
  await put(7013, 'compare_at_price', '8.00');
  await put(7013, 'price', '7.00');
  await put(7012, 'price', '4.00', {status: 'pending'});
  await put(701, 'title', 'Hat', {entity: 'product'});

  // 250 keys of nothing first: the ones that matter are in the second chunk.
  const nothing = Array.from({length: 250}, (_, i) => ({entity: 'variant', entityId: 80_000 + i, field: 'price'}));
  const last = await repo.discrepancies.lastOf([
    ...nothing,
    {entity: 'variant', entityId: 7011, field: 'price'},
    {entity: 'variant', entityId: 7013, field: 'compare_at_price'},
    {entity: 'variant', entityId: 7012, field: 'price'},
    {entity: 'product', entityId: 701, field: 'title'},
  ]);
  assert.deepEqual([...last.keys()].sort(), ['product:701:title', 'variant:7011:price', 'variant:7012:price', 'variant:7013:compare_at_price']);
  const price = last.get('variant:7011:price');
  assert.deepEqual([price.value, price.writtenAt.toISOString(), price.open], ['3.00', '2026-09-29T10:07:00.000Z', false]);
  assert.equal(last.get('variant:7013:compare_at_price').value, '8.00');
  assert.deepEqual([last.get('variant:7012:price').value, last.get('variant:7012:price').open], [undefined, true]);
  assert.equal(last.get('product:701:title').value, 'Hat');
  assert.deepEqual(await repo.discrepancies.lastOf([]), new Map());
});
