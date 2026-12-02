// The change journal (stage 3, step 1; D-048, D-064) against the real MariaDB.
//
// What is checked is the rule and the database under it: an edit of a field
// that already has active edits - at most one sending and one waiting behind
// it - replaces the waiting one and queues behind the one sending, so an
// in-between value never reaches Shopify; the value an edit expects to find in
// Shopify is settled when it goes out; every transition happens only from the
// statuses it may follow; and two edits of one field arriving together do not
// break the rule. Since step 2 also what the table draws over the mirror and
// how a conflict is overwritten. A fake would prove none of the locking.
//
// Shop id 995, database sbe_t_995, dropped afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';

import {getPool, closePools, quoteIdentifier, readServerClock} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createRepositories, NotInMirrorError, ChangeStateError} from '../src/core/db/tenant.js';
import {planEdit, expectedValue, createInlineEdit, overwriteConflict, retryFailed, JournalInvariantError} from '../src/core/changes/journal.js';
import {productRowFromNode, variantRowFromNode, applyVariantAggregates} from '../src/connectors/shopify/mapper.js';
import {writeJson} from '../src/core/db/json.js';
import {testConfig, silentLog, caughtAsync} from './helpers/env.js';
import {asLiveNode} from './helpers/fakes.js';
import {shopRow} from './helpers/shop.js';
import {coreShop, clearShopPoints} from './helpers/core.js';

const config = testConfig();
const log = silentLog();

const TEST_SHOP_ID = 995;
const TEST_DB = buildTenantDbName(config, TEST_SHOP_ID);
// The shop's row: an edit of a cell reserves its point with it (stage 7,
// step 3), in the tests' copy of sbe_core.
const SHOP_ROW = shopRow({id: TEST_SHOP_ID, shop_domain: 'change-journal-test.myshopify.com'});
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

const PRODUCT = 101;
const VARIANT = 1001;
const OTHER_VARIANT = 2001;

// When Shopify recorded a write of ours - Shopify's clock, DATETIME text
// (changes.remote_applied_at, I-106).
const WRITTEN = '2026-09-24 10:00:05.000';

let reachable = false;
let repo = null;

// One product with one variant, and a second product, in the mirror - the
// journal refuses edits of anything the mirror does not hold.
async function seedMirror() {
  for (const [productId, variantId] of [[PRODUCT, VARIANT], [PRODUCT + 1, OTHER_VARIANT]]) {
    const product = productRowFromNode(asLiveNode({
      id: `gid://shopify/Product/${productId}`,
      title: `Product ${productId}`,
      handle: `product-${productId}`,
      status: 'ACTIVE',
      vendor: 'Vendor',
      productType: 'Gear',
      tags: [],
      variantsCount: {count: 1},
      featuredMedia: null,
      updatedAt: '2026-09-24T10:00:00Z',
    }, 'product'));
    const variants = [variantRowFromNode(asLiveNode({
      id: `gid://shopify/ProductVariant/${variantId}`,
      __parentId: `gid://shopify/Product/${productId}`,
      title: 'Default Title',
      sku: `SKU-${variantId}`,
      price: '10.00',
      compareAtPrice: null,
      position: 1,
      selectedOptions: [{name: 'Title', value: 'Default Title'}],
      inventoryItem: {id: `gid://shopify/InventoryItem/${variantId}`},
      updatedAt: '2026-09-24T10:00:00Z',
    }, 'variant'))];
    applyVariantAggregates(product, variants);
    await repo.mirror.writeProduct({product, variants, complete: true});
  }
}

// An edit of the variant's price, as the edit API will make it.
const priceEdit = (newValue, {oldValue = '10.00', actor = 'staff-a'} = {}) =>
  createInlineEdit({repo, userId: actor}, {
    entity: 'variant',
    entityId: VARIANT,
    productId: PRODUCT,
    field: 'price',
    oldValue,
    newValue,
  });

const priceChanges = async () => (await repo.changes.table().where({entity: 'variant', entity_id: VARIANT, field: 'price'}).orderBy('id'))
  .map((row) => ({id: Number(row.id), status: row.status}));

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
  await coreShop(config, SHOP_ROW);
  repo = createRepositories(config, TEST_DB, {shop: SHOP_ROW});
  await seedMirror();
});

test.beforeEach(async () => {
  if (!reachable) return;
  await repo.changes.table().del();
  await repo.batches.table().del();
  await clearShopPoints(config, TEST_SHOP_ID);
});

test.after(async () => {
  if (reachable) {
    await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(TEST_DB)}`).catch(() => {});
  }
  await closePools();
});

// ─── The schema of tenant/004 ─────────────────────────────────────────────────

test('tenant/004: started_at, replaced_by, after_id and the index for a field\'s active edits', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const pool = getPool(config, 'default');
  const [columns] = await pool.raw(
    'SELECT TABLE_NAME AS t, COLUMN_NAME AS c, IS_NULLABLE AS n, COLUMN_DEFAULT AS d FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND COLUMN_NAME IN (?, ?, ?)',
    [TEST_DB, 'started_at', 'replaced_by', 'after_id']
  );
  const found = Object.fromEntries(columns.map((row) => [`${row.t}.${row.c}`, row.n]));
  assert.deepEqual(found, {'batches.started_at': 'YES', 'changes.replaced_by': 'YES', 'changes.after_id': 'YES'});
  assert.ok(columns.every((row) => row.d === null || row.d === 'NULL'), 'NULL by default');

  const [index] = await pool.raw(
    'SELECT COLUMN_NAME AS c FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = ? ORDER BY SEQ_IN_INDEX',
    [TEST_DB, 'changes', 'idx_changes_field_status']
  );
  assert.deepEqual(index.map((row) => row.c), ['entity', 'entity_id', 'field', 'status']);
});

// ─── The rule, without a database ─────────────────────────────────────────────

test('planEdit: nothing active - a fresh edit; one waiting - replace it, keep its place and base; one sending - wait behind it', () => {
  const sending = {id: 1, status: 'sending', after_id: null, old_value: '10.00'};
  const waiting = {id: 2, status: 'pending', after_id: 1, old_value: '12.00'};
  const alone = {id: 3, status: 'pending', after_id: null, old_value: '10.00'};

  assert.deepEqual(planEdit([], {oldValue: '10.00'}), {replaceId: null, afterId: null, oldValue: '10.00'});
  assert.deepEqual(planEdit([sending], {oldValue: '12.00'}), {replaceId: null, afterId: 1, oldValue: '12.00'});
  assert.deepEqual(planEdit([sending, waiting], {oldValue: '15.00'}), {replaceId: 2, afterId: 1, oldValue: '12.00'});
  assert.deepEqual(planEdit([alone], {oldValue: '12.00'}), {replaceId: 3, afterId: null, oldValue: '10.00'}, 'the base stays what Shopify holds');

  assert.throws(() => planEdit([sending, {...sending, id: 9}], {oldValue: 'x'}), JournalInvariantError);
  assert.throws(() => planEdit([waiting, {...waiting, id: 9}], {oldValue: 'x'}), JournalInvariantError);
});

// ─── Edits against the database ───────────────────────────────────────────────

test('a first edit: a batch of one, a pending change, on the database\'s clock, with its author', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const before = await readServerClock(config);
  const {batch, change, replaced} = await priceEdit('12.00');
  const after = await readServerClock(config);

  assert.equal(replaced, null);
  assert.equal(batch.kind, 'inline_edit');
  assert.equal(batch.source, 'ui');
  assert.equal(batch.actor, 'staff-a');
  assert.equal(batch.total, 1);
  assert.equal(batch.status, 'pending');
  assert.equal(batch.started_at, null);
  assert.ok(batch.created_at >= before && batch.created_at <= after, 'created_at from NOW(3)');

  assert.equal(change.batch_id, Number(batch.id));
  assert.equal(change.status, 'pending');
  assert.equal(change.after_id, null);
  assert.equal(change.replaced_by, null);
  assert.equal(change.old_value, '10.00');
  assert.equal(change.new_value, '12.00');
  assert.equal(change.product_id, PRODUCT);
});

test('a second edit before sending replaces the first: "replaced", its batch cancelled, the base kept', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const first = await priceEdit('12.00', {actor: 'staff-a'});
  // Staff member B saw A's 12 over the mirror and typed 15.
  const second = await priceEdit('15.00', {oldValue: '12.00', actor: 'staff-b'});

  assert.equal(second.replaced, first.change.id);
  const closed = await repo.changes.byId(first.change.id);
  assert.equal(closed.status, 'discarded');
  assert.equal(closed.replaced_by, second.change.id, 'A sees "replaced", and by what');

  assert.equal(second.change.old_value, '10.00', 'what Shopify still holds, not what B saw over it');
  assert.equal(second.change.after_id, null);
  assert.equal(second.batch.actor, 'staff-b', 'the edit is B\'s own');

  const firstBatch = await repo.batches.byId(first.batch.id);
  assert.equal(firstBatch.status, 'cancelled');
  assert.ok(firstBatch.finished_at instanceof Date);
  assert.equal((await repo.batches.byId(second.batch.id)).status, 'pending');
});

// The example of D-064: 10 → 12 is sending, 15 waits behind it, 18 replaces
// 15. Only 12 and 18 go to Shopify.
test('10 → 12 sending, 15 waiting, then 18: 15 is replaced by 18, and only 12 and 18 are left to send', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const c12 = await priceEdit('12.00');
  assert.equal(await repo.changes.markSending(c12.change.id), true);

  const c15 = await priceEdit('15.00', {oldValue: '12.00'});
  assert.equal(c15.replaced, null);
  assert.equal(c15.change.after_id, c12.change.id, 'waits behind the one sending');

  const c18 = await priceEdit('18.00', {oldValue: '15.00'});
  assert.equal(c18.replaced, c15.change.id);
  assert.equal(c18.change.after_id, c12.change.id, 'behind the same one sending');
  assert.equal(c18.change.old_value, '12.00', 'the base of the one it replaced');

  const active = await repo.changes.activeForField('variant', VARIANT, 'price');
  assert.deepEqual(active.map((c) => [c.new_value, c.status]), [['12.00', 'sending'], ['18.00', 'pending']], 'at most two active');

  const all = await priceChanges();
  assert.deepEqual(all.map((c) => c.status), ['sending', 'discarded', 'pending']);
  assert.equal((await repo.changes.byId(c15.change.id)).replaced_by, c18.change.id);

  // 18 cannot go while 12 is still sending.
  assert.deepEqual(await expectedValue(repo, c18.change), {ready: false, waitingFor: c12.change.id});
});

// What 18 expects to find in Shopify is settled when it goes out, from how 12
// ended (D-064): applied - 12; failed, conflicted or discarded - what 12
// expected, the 10 the chain started from.
test('the waiting edit\'s expected value follows how the one ahead ended - all outcomes', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const outcomes = {
    applied: (id) => repo.changes.markApplied(id),
    failed: (id) => repo.changes.markFailed(id, 'PRODUCT_VARIANT_DOES_NOT_EXIST'),
    conflict: (id) => repo.changes.markConflict(id, '11.00'),
    discarded: async (id) => {
      await repo.changes.markConflict(id, '11.00');
      return repo.changes.discard(id, 'conflict');
    },
  };
  const expected = {applied: '12.00', failed: '10.00', conflict: '10.00', discarded: '10.00'};

  for (const [outcome, settle] of Object.entries(outcomes)) {
    await repo.changes.table().del();
    const c12 = await priceEdit('12.00');
    await repo.changes.markSending(c12.change.id);
    await priceEdit('15.00', {oldValue: '12.00'});
    const c18 = await priceEdit('18.00', {oldValue: '15.00'});

    assert.equal(await settle(c12.change.id), true, outcome);
    assert.deepEqual(await expectedValue(repo, c18.change), {ready: true, value: expected[outcome]}, outcome);
  }
});

// A chain of three: 12 failed, 18 went out after it and failed too, 20 waits
// behind 18. Nothing of theirs reached Shopify, so 20 expects the 10 the chain
// started from - the walk goes past every edit that did not apply.
test('the walk goes past every edit ahead that did not apply, back to where the chain started', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const c12 = await priceEdit('12.00');
  await repo.changes.markSending(c12.change.id);
  const c18 = await priceEdit('18.00', {oldValue: '12.00'});
  await repo.changes.markFailed(c12.change.id, 'network');

  assert.equal(await repo.changes.markSending(c18.change.id), true);
  const c20 = await priceEdit('20.00', {oldValue: '18.00'});
  assert.equal(c20.change.after_id, c18.change.id);
  await repo.changes.markFailed(c18.change.id, 'network');

  assert.deepEqual(await expectedValue(repo, c20.change), {ready: true, value: '10.00'});

  // And had 18 applied, 20 would expect 18.
  await repo.changes.table().where({id: c18.change.id}).update({status: 'applied'});
  assert.deepEqual(await expectedValue(repo, c20.change), {ready: true, value: '18.00'});
});

// Two edits of one field at the same moment - a double click, two staff
// members: the product's row lock puts them in a line, and the rule holds.
test('two edits of one field at once: one waits for the other, and one pending is left', async (t) => {
  if (!reachable) return t.skip(SKIP);
  for (let round = 0; round < 5; round += 1) {
    await repo.changes.table().del();
    const [a, b] = await Promise.all([priceEdit('12.00', {actor: 'staff-a'}), priceEdit('13.00', {actor: 'staff-b'})]);

    const statuses = await priceChanges();
    assert.deepEqual(statuses.map((c) => c.status).sort(), ['discarded', 'pending'], `round ${round}`);
    const survivor = [a, b].find((e) => e.change.id === statuses.find((c) => c.status === 'pending').id);
    const loser = [a, b].find((e) => e !== survivor);
    assert.equal(survivor.replaced, loser.change.id, `round ${round}`);
    assert.equal((await repo.changes.byId(loser.change.id)).replaced_by, survivor.change.id);
  }
});

// Found by the stage 3 acceptance test (I-092): two edits of different
// products at the same moment met in the index gap of the field's active
// edits - each transaction locked the gap and waited for the other's insert -
// and one of them was a deadlock, a 500 to the staff member. Every pair here
// falls into the same gap of an empty journal, the way it did then.
test('edits of two products at the same moment are both taken: no deadlock in the index gap', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const otherPrice = (newValue) => createInlineEdit({repo, userId: 'staff-b'}, {
    entity: 'variant', entityId: OTHER_VARIANT, productId: PRODUCT + 1, field: 'price', oldValue: '10.00', newValue,
  });
  const title = (newValue) => createInlineEdit({repo, userId: 'staff-a'}, {
    entity: 'product', entityId: PRODUCT, productId: PRODUCT, field: 'title', oldValue: `Product ${PRODUCT}`, newValue,
  });
  for (let round = 0; round < 5; round += 1) {
    await repo.changes.table().del();
    await repo.batches.table().del();
    const results = await Promise.allSettled([priceEdit('12.00'), otherPrice('13.00'), title(`Title ${round}`)]);

    assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'fulfilled', 'fulfilled'],
      `round ${round}: ${results.filter((result) => result.status === 'rejected').map((result) => result.reason?.code ?? result.reason?.message).join(', ')}`);
    const rows = await repo.changes.table().orderBy('id').select('entity', 'entity_id', 'status');
    assert.deepEqual(rows.map((row) => row.status), ['pending', 'pending', 'pending'], `round ${round}`);
  }
});

test('an edit of something the mirror does not hold is refused, and nothing is written', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const missingProduct = await caughtAsync(() => createInlineEdit({repo, userId: 'x'}, {
    entity: 'product', entityId: 999, productId: 999, field: 'title', oldValue: 'a', newValue: 'b',
  }));
  assert.ok(missingProduct instanceof NotInMirrorError);

  // A variant of another product.
  const foreignVariant = await caughtAsync(() => createInlineEdit({repo, userId: 'x'}, {
    entity: 'variant', entityId: OTHER_VARIANT, productId: PRODUCT, field: 'price', oldValue: '10.00', newValue: '11.00',
  }));
  assert.ok(foreignVariant instanceof NotInMirrorError);

  assert.equal((await repo.batches.table().count({n: '*'}).first()).n, 0);
  assert.equal((await repo.changes.table().count({n: '*'}).first()).n, 0);
});

// ─── The worker's side of the transitions ─────────────────────────────────────

test('a transition happens only from the statuses it may follow', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const first = await priceEdit('12.00');
  await priceEdit('15.00', {oldValue: '12.00'});
  // Replaced before the worker got to it: it is not sent after all.
  assert.equal(await repo.changes.markSending(first.change.id), false);

  const {change} = await priceEdit('16.00', {oldValue: '15.00'});
  assert.equal(await repo.changes.markApplied(change.id), false, 'not applied before it was sent');
  assert.equal(await repo.changes.markSending(change.id), true);
  assert.equal(await repo.changes.markSending(change.id), false, 'not sent twice');
  assert.equal(await repo.changes.markApplied(change.id), true);
  assert.equal(await repo.changes.markFailed(change.id, 'late'), false, 'an applied change stays applied');
  assert.ok((await repo.changes.byId(change.id)).applied_at instanceof Date);
});

test('the worker takes a batch once, on the database\'s clock, and settles it from its changes', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const {batch, change} = await priceEdit('12.00');

  const started = await repo.batches.start(batch.id);
  assert.equal(started.status, 'running');
  assert.ok(started.started_at >= batch.created_at, 'started_at from NOW(3), after created_at');
  const again = await repo.batches.start(batch.id);
  assert.deepEqual(again.started_at, started.started_at, 'the first start is kept');

  assert.deepEqual(await repo.batches.settle(batch.id), {applied: 0, failed: 0, conflicts: 0, products_applied: 0, finished: false});

  await repo.changes.markSending(change.id);
  await repo.changes.markApplied(change.id, WRITTEN);
  assert.deepEqual(await repo.batches.settle(batch.id), {applied: 1, failed: 0, conflicts: 0, products_applied: 1, status: 'done', finished: true});
  const done = await repo.batches.byId(batch.id);
  assert.equal(done.status, 'done');
  assert.equal(done.applied, 1);
  assert.equal(done.products_applied, 1);
  assert.equal(done.tool_id, 'catalog.edit.inline', 'an edit of a cell is a use of that tool');
  assert.ok(done.finished_at >= done.started_at);
  assert.equal(await repo.batches.start(batch.id), null, 'a finished batch is not taken back');

  const failed = await priceEdit('13.00', {oldValue: '12.00'});
  await repo.changes.markConflict(failed.change.id, '11.00');
  assert.equal((await repo.batches.settle(failed.batch.id)).status, 'done_with_errors');
  assert.equal((await repo.changes.byId(failed.change.id)).remote_value_at_conflict, '11.00');
});

// ─── A batch of several edits (D-064, Rostislav's correction) ─────────────────
//
// A mass operation is one batch of many edits. Replacing one of them by hand
// must not cancel the other 499: a batch's status comes from its edits -
// cancelled only when every one of them was discarded, otherwise done or
// done_with_errors by the rest. Stage 4 makes such batches; here one is laid
// down row by row.

async function severalEdits(edits) {
  const [batchId] = await repo.batches.table().insert({kind: 'bulk', source: 'ui', actor: 'staff-a', total: edits.length});
  const ids = [];
  for (const e of edits) {
    const [id] = await repo.changes.table().insert({
      batch_id: batchId,
      entity: e.entity,
      entity_id: e.entityId,
      product_id: e.productId,
      field: e.field,
      old_value: writeJson(e.oldValue),
      new_value: writeJson(e.newValue),
    });
    ids.push(Number(id));
  }
  return {batchId: Number(batchId), ids};
}

const THREE = [
  {entity: 'product', entityId: PRODUCT, productId: PRODUCT, field: 'title', oldValue: 'Product 101', newValue: 'Sale 101'},
  {entity: 'variant', entityId: VARIANT, productId: PRODUCT, field: 'price', oldValue: '10.00', newValue: '12.00'},
  {entity: 'variant', entityId: OTHER_VARIANT, productId: PRODUCT + 1, field: 'price', oldValue: '10.00', newValue: '9.50'},
];

// Stage 5, step 1 (D-090 item 9; I-106): a batch counts the different products
// it wrote - once each, whatever the number of their edits - and not an edit
// that found its value already in Shopify, which has no time of writing. That
// count is what the batch will cost in points (stage 7).
test('a batch counts the different products written by us, not a value Shopify already held', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await repo.changes.table().del();
  await repo.batches.table().del();
  const {batchId, ids: [title, price, other]} = await severalEdits(THREE);

  for (const id of [title, price]) {
    await repo.changes.markSending(id);
    await repo.changes.markApplied(id, WRITTEN); // two edits of product 101
  }
  await repo.changes.markSending(other);
  await repo.changes.markApplied(other); // product 102: the value was already there

  const settled = await repo.batches.settle(batchId);
  assert.equal(settled.applied, 3);
  assert.equal(settled.products_applied, 1, 'product 101 once; 102 was not written by us');
  assert.equal((await repo.batches.byId(batchId)).products_applied, 1);
  assert.notEqual((await repo.changes.byId(title)).remote_applied_at, null);
  assert.equal((await repo.changes.byId(other)).remote_applied_at, null);

  // Only DATETIME text is taken - the connector converts Shopify's time.
  await assert.rejects(repo.changes.markApplied(other, '2026-09-24T10:00:05Z'), TypeError);
  // An edit that does not name its tool is not made.
  await assert.rejects(repo.changes.createEdit({
    entity: 'product', entityId: PRODUCT, productId: PRODUCT, field: 'title', oldValue: 'a', newValue: 'b', actor: 'staff-a',
  }, planEdit), /id of the tool/);
});

test('a batch of three with one edit replaced by hand is not cancelled: its status comes from the other two', async (t) => {
  if (!reachable) return t.skip(SKIP);
  for (const [ending, settleRest, expected] of [
    ['one applied, one conflict', async ([first, , third]) => {
      await repo.changes.markSending(first);
      await repo.changes.markApplied(first, WRITTEN);
      await repo.changes.markConflict(third, '9.00');
    }, {applied: 1, failed: 0, conflicts: 1, products_applied: 1, status: 'done_with_errors', finished: true}],
    ['both applied', async ([first, , third]) => {
      for (const id of [first, third]) {
        await repo.changes.markSending(id);
        await repo.changes.markApplied(id, WRITTEN);
      }
    }, {applied: 2, failed: 0, conflicts: 0, products_applied: 2, status: 'done', finished: true}],
  ]) {
    await repo.changes.table().del();
    await repo.batches.table().del();
    const {batchId, ids} = await severalEdits(THREE);

    // A staff member types a new price over the batch's second edit.
    const byHand = await priceEdit('13.00', {oldValue: '12.00'});
    assert.equal(byHand.replaced, ids[1], ending);
    assert.equal((await repo.changes.byId(ids[1])).replaced_by, byHand.change.id);
    assert.equal((await repo.batches.byId(batchId)).status, 'pending', `${ending}: two edits still to go`);

    await settleRest(ids);
    assert.deepEqual(await repo.batches.settle(batchId), expected, ending);
    assert.equal((await repo.batches.byId(batchId)).status, expected.status, ending);
  }
});

test('a batch is cancelled only when every one of its edits was discarded', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const {batchId, ids} = await severalEdits(THREE.slice(1));

  await priceEdit('13.00', {oldValue: '12.00'});
  assert.notEqual((await repo.batches.byId(batchId)).status, 'cancelled', 'one of two replaced');

  await createInlineEdit({repo, userId: 'staff-b'}, {
    entity: 'variant', entityId: OTHER_VARIANT, productId: PRODUCT + 1, field: 'price', oldValue: '9.50', newValue: '8.00',
  });
  const cancelled = await repo.batches.byId(batchId);
  assert.equal(cancelled.status, 'cancelled', 'both replaced');
  assert.ok(cancelled.finished_at instanceof Date);
  assert.deepEqual((await repo.changes.byBatch(batchId)).map((c) => c.status), ['discarded', 'discarded']);
  assert.equal(ids.length, 2);
});

// ─── What the table draws over the mirror (stage 3, step 2) ───────────────────

test('the latest change of each field of many rows, while it is open: active, or a conflict or failure nobody resolved', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const titleEdit = (newValue) => createInlineEdit({repo, userId: 'staff-a'}, {
    entity: 'product', entityId: PRODUCT, productId: PRODUCT, field: 'title', oldValue: 'Product 101', newValue,
  });
  const latest = async (entity, ids) =>
    (await repo.changes.latestForEntities(entity, ids)).map((c) => [c.entity_id, c.field, c.status, c.new_value]);

  // Sending 12 with 15 waiting behind it: the 15 is the one to show.
  const c12 = await priceEdit('12.00');
  await repo.changes.markSending(c12.change.id);
  await priceEdit('15.00', {oldValue: '12.00'});
  await titleEdit('New title');
  await createInlineEdit({repo, userId: 'staff-a'}, {
    entity: 'variant', entityId: OTHER_VARIANT, productId: PRODUCT + 1, field: 'price', oldValue: '10.00', newValue: '9.00',
  });

  assert.deepEqual(await latest('variant', [VARIANT]), [[VARIANT, 'price', 'pending', '15.00']]);
  assert.deepEqual(await latest('variant', [VARIANT, OTHER_VARIANT]), [
    [VARIANT, 'price', 'pending', '15.00'],
    [OTHER_VARIANT, 'price', 'pending', '9.00'],
  ]);
  assert.deepEqual(await latest('product', [PRODUCT, PRODUCT + 1]), [[PRODUCT, 'title', 'pending', 'New title']]);
  assert.deepEqual(await latest('product', []), []);

  // The title ends each way in turn: a conflict and a failure stay shown until
  // someone resolves them; applied or discarded, the mirror alone.
  await repo.changes.table().where({entity: 'product'}).del();
  const title = (await titleEdit('Mine')).change.id;
  await repo.changes.markSending(title);
  await repo.changes.markConflict(title, 'Theirs');
  assert.deepEqual(await latest('product', [PRODUCT]), [[PRODUCT, 'title', 'conflict', 'Mine']]);
  assert.equal(await repo.changes.discard(title, 'conflict'), true);
  assert.deepEqual(await latest('product', [PRODUCT]), []);

  const failed = (await titleEdit('Fails')).change.id;
  await repo.changes.markSending(failed);
  await repo.changes.markFailed(failed, 'Title is invalid');
  assert.deepEqual(await latest('product', [PRODUCT]), [[PRODUCT, 'title', 'failed', 'Fails']]);

  // A newer edit leaves the failure behind; once it is applied, nothing shows.
  const newer = (await titleEdit('Newer')).change.id;
  assert.deepEqual(await latest('product', [PRODUCT]), [[PRODUCT, 'title', 'pending', 'Newer']]);
  await repo.changes.markSending(newer);
  await repo.changes.markApplied(newer);
  assert.deepEqual(await latest('product', [PRODUCT]), []);
});

// ─── Overwriting a conflict (stage 3, step 2) ─────────────────────────────────

test('overwriting a conflict: the new edit and the conflict closed in one transaction; only a conflict of the same field, and only its latest change', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const c12 = await priceEdit('12.00');
  await repo.changes.markSending(c12.change.id);
  await repo.changes.markConflict(c12.change.id, '11.00');
  const conflict = await repo.changes.byId(c12.change.id);

  // The conflict of another field, or of another row, is not this edit's to close.
  const elsewhere = [
    {entity: 'product', entityId: PRODUCT, productId: PRODUCT, field: 'title'},
    {entity: 'variant', entityId: OTHER_VARIANT, productId: PRODUCT + 1, field: 'price'},
  ];
  for (const target of elsewhere) {
    const refused = await caughtAsync(() => repo.changes.createEdit(
      {...target, oldValue: 'x', newValue: 'y', actor: 'staff-a', toolId: 'catalog.edit.inline', resolves: {id: conflict.id, status: 'conflict'}}, planEdit
    ));
    assert.ok(refused instanceof ChangeStateError, JSON.stringify(target));
    assert.equal(refused.code, 'not_resolvable');
  }
  assert.deepEqual((await priceChanges()).map((c) => c.status), ['conflict'], 'nothing written');

  const overwrite = await overwriteConflict({repo, userId: 'staff-b'}, conflict, '12.00');
  assert.equal(overwrite.resolved, conflict.id);
  assert.deepEqual(
    [overwrite.change.old_value, overwrite.change.new_value, overwrite.change.after_id, overwrite.change.status],
    ['11.00', '12.00', null, 'pending']
  );
  const closed = await repo.changes.byId(conflict.id);
  assert.deepEqual([closed.status, closed.replaced_by], ['discarded', overwrite.change.id]);
  assert.equal((await repo.batches.byId(closed.batch_id)).status, 'cancelled');
  assert.equal(overwrite.batch.actor, 'staff-b');

  // Twice is once: the second finds it closed.
  const again = await caughtAsync(() => overwriteConflict({repo, userId: 'staff-b'}, conflict, '12.00'));
  assert.equal(again.code, 'not_resolvable');

  // A conflict with a newer edit of its field behind it is superseded.
  await repo.changes.table().del();
  const c13 = await priceEdit('13.00');
  await repo.changes.markSending(c13.change.id);
  await repo.changes.markConflict(c13.change.id, '11.00');
  await priceEdit('14.00', {oldValue: '11.00'});
  const behind = await repo.changes.byId(c13.change.id);
  const superseded = await caughtAsync(() => overwriteConflict({repo, userId: 'staff-b'}, behind, '13.00'));
  assert.equal(superseded.code, 'superseded');
  assert.deepEqual((await priceChanges()).map((c) => c.status), ['conflict', 'pending']);
});

// ─── Retrying and dismissing a failure (I-088) ────────────────────────────────

test('retrying a failure: the new edit and the failure closed in one transaction; each way out only for its own status', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const c12 = await priceEdit('12.00');
  await repo.changes.markSending(c12.change.id);
  await repo.changes.markFailed(c12.change.id, 'network');
  const failed = await repo.changes.byId(c12.change.id);

  // A failure is not overwritten, nor taken back as a conflict would be.
  assert.equal((await caughtAsync(() => overwriteConflict({repo, userId: 'staff-b'}, failed, '12.00'))).code, 'not_resolvable');
  assert.equal(await repo.changes.discard(failed.id, 'conflict'), false);
  assert.throws(() => repo.changes.discard(failed.id, 'pending'), TypeError);
  await assert.rejects(repo.changes.createEdit({
    entity: 'variant', entityId: VARIANT, productId: PRODUCT, field: 'price', oldValue: '10.00', newValue: '1.00',
    toolId: 'catalog.edit.inline', resolves: {id: failed.id, status: 'pending'},
  }, planEdit), /Only a conflict or a failure is resolved/);
  assert.deepEqual((await priceChanges()).map((c) => c.status), ['failed'], 'nothing written');

  const retry = await retryFailed({repo, userId: 'staff-b'}, failed, {oldValue: '10.0000', newValue: '12.00'});
  assert.equal(retry.resolved, failed.id);
  assert.deepEqual([retry.change.old_value, retry.change.new_value, retry.change.status], ['10.00', '12.00', 'pending']);
  const closed = await repo.changes.byId(failed.id);
  assert.deepEqual([closed.status, closed.replaced_by, closed.error], ['discarded', retry.change.id, 'network']);
  assert.equal((await repo.batches.byId(closed.batch_id)).status, 'cancelled');
  assert.equal(retry.batch.actor, 'staff-b');

  // A conflict is not retried; dismissing is for a failure only.
  await repo.changes.table().del();
  const c13 = await priceEdit('13.00');
  await repo.changes.markSending(c13.change.id);
  await repo.changes.markConflict(c13.change.id, '11.00');
  const conflict = await repo.changes.byId(c13.change.id);
  assert.equal((await caughtAsync(() => retryFailed({repo, userId: 'staff-b'}, conflict, {oldValue: '10.00', newValue: '13.00'}))).code, 'not_resolvable');
  assert.equal(await repo.changes.discard(conflict.id, 'failed'), false);
  assert.equal(await repo.changes.discard(conflict.id, 'conflict'), true);
});
