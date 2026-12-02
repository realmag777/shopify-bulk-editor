// Two writes of the mirror at the same moment (Q-037, D-072), against the real
// MariaDB - a fake would prove nothing about locks.
//
// Who writes one shop's mirror at once: the webhook queue, the sync queue and
// the write queue's mutation answers. Before Q-037, under REPEATABLE READ, one
// write of each pair below failed in 20 rounds out of 20 - ER_CHECKREAD for one
// product written twice, a deadlock for two new products.
//
// What is checked: both writes land, the newer version stays whichever commits
// last - for a new product too, variants and all - and nothing needs a second
// run. And when the server does roll a mirror write back for a deadlock, the
// write is run again and lands.
//
// Shop id 983, database sbe_t_983, dropped afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';

import {getPool, closePools, quoteIdentifier, readServerClock} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createRepositories, dbDateTime} from '../src/core/db/tenant.js';
import {productRowFromNode, variantRowFromNode, applyVariantAggregates} from '../src/connectors/shopify/mapper.js';
import {testConfig, silentLog} from './helpers/env.js';
import {asLiveNode} from './helpers/fakes.js';

const config = testConfig();
const log = silentLog();

const TEST_SHOP_ID = 983;
const TEST_DB = buildTenantDbName(config, TEST_SHOP_ID);
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';
const ROUNDS = 20;

let reachable = false;
let repo = null;

// What the repositories said about transactions run again after a lock
// conflict - the only thing kept of their log.
const retries = [];
const capture = {
  debug: (message, data) => {
    if (/after a lock conflict/.test(message)) retries.push(data);
  },
  info() {},
  warn() {},
  error() {},
  child() {
    return capture;
  },
};

const at = (base, seconds) => new Date(Date.parse(base) + seconds * 1000).toISOString().replace('.000Z', 'Z');

// The moment an authoritative read began, on the database's clock (D-050).
const snapshot = async () => dbDateTime(await readServerClock(config, 'default'));

// A product as the mapper makes it from Shopify's node, with its variants.
function group(id, {title = `Product ${id}`, updatedAt = '2026-09-25T09:00:00Z', variantIds = [id * 10]} = {}) {
  const product = productRowFromNode(asLiveNode({
    id: `gid://shopify/Product/${id}`,
    title,
    handle: `product-${id}`,
    status: 'ACTIVE',
    vendor: 'Vendor',
    productType: 'Gear',
    tags: [],
    variantsCount: {count: variantIds.length},
    featuredMedia: null,
    updatedAt,
  }, 'product'));
  const variants = variantIds.map((variantId, index) => variantRowFromNode(asLiveNode({
    id: `gid://shopify/ProductVariant/${variantId}`,
    __parentId: `gid://shopify/Product/${id}`,
    title: `Variant ${variantId}`,
    sku: `SKU-${variantId}`,
    price: '10.00',
    compareAtPrice: null,
    position: index + 1,
    selectedOptions: [{name: 'Title', value: `Variant ${variantId}`}],
    inventoryItem: {id: `gid://shopify/InventoryItem/${variantId}`},
    updatedAt,
  }, 'variant')));
  applyVariantAggregates(product, variants);
  return {product, variants};
}

// A write as an authoritative read makes it: the whole set of variants.
const read = async (id, options) => ({...group(id, options), complete: true, snapshotAt: await snapshot()});

async function stored(id) {
  const row = await repo.raw('products').where({id}).first('title');
  const variants = await repo.raw('variants').where({product_id: id}).orderBy('id').select('id');
  return row ? {title: row.title, variants: variants.map((v) => Number(v.id))} : null;
}

const outcome = (results) => results.map((r) => (r.status === 'fulfilled' ? 'ok' : r.reason?.code ?? String(r.reason)));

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
  repo = createRepositories(config, TEST_DB, {log: capture});
});

test.beforeEach(() => {
  retries.length = 0;
});

test.after(async () => {
  if (reachable) {
    await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(TEST_DB)}`).catch(() => {});
  }
  await closePools();
});

test('one product written twice at once: both land, the newer stays, nothing is run again', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const id = 101;
  await repo.mirror.writeProduct(await read(id));

  for (let round = 0; round < ROUNDS; round += 1) {
    const older = await read(id, {title: `older ${round}`, updatedAt: at('2026-09-25T10:00:00Z', round * 2)});
    const newer = await read(id, {title: `newer ${round}`, updatedAt: at('2026-09-25T10:00:01Z', round * 2)});
    const pair = round % 2 === 0 ? [older, newer] : [newer, older];
    const results = await Promise.allSettled(pair.map((write) => repo.mirror.writeProduct(write)));
    assert.deepEqual(outcome(results), ['ok', 'ok'], `round ${round}`);
    assert.equal((await stored(id)).title, `newer ${round}`, `round ${round}`);
  }
  assert.deepEqual(retries, [], 'a write was run again');
});

test('two new products written at once: both land, nothing is run again', async (t) => {
  if (!reachable) return t.skip(SKIP);
  for (let round = 0; round < ROUNDS; round += 1) {
    const first = 1000 + round * 2;
    const second = first + 1;
    const results = await Promise.allSettled([
      read(first).then((write) => repo.mirror.writeProduct(write)),
      read(second).then((write) => repo.mirror.writeProduct(write)),
    ]);
    assert.deepEqual(outcome(results), ['ok', 'ok'], `round ${round}`);
    assert.ok(await stored(first), `round ${round}: ${first} is missing`);
    assert.ok(await stored(second), `round ${round}: ${second} is missing`);
  }
  assert.deepEqual(retries, [], 'a write was run again');
});

test('one new product from two writers at once: the newer version and only its variants stay', async (t) => {
  if (!reachable) return t.skip(SKIP);
  for (let round = 0; round < ROUNDS; round += 1) {
    const id = 2000 + round;
    const older = await read(id, {title: `older ${round}`, updatedAt: '2026-09-25T10:00:00Z', variantIds: [id * 10 + 1]});
    const newer = await read(id, {title: `newer ${round}`, updatedAt: '2026-09-25T10:00:05Z', variantIds: [id * 10 + 2, id * 10 + 3]});
    const pair = round % 2 === 0 ? [older, newer] : [newer, older];
    const results = await Promise.allSettled(pair.map((write) => repo.mirror.writeProduct(write)));
    assert.deepEqual(outcome(results), ['ok', 'ok'], `round ${round}`);
    assert.deepEqual(await stored(id), {title: `newer ${round}`, variants: [id * 10 + 2, id * 10 + 3]}, `round ${round}`);
  }
  assert.deepEqual(retries, [], 'a write was run again');
});

// Waits until some transaction is waiting for a lock - the mirror write, which
// holds the first product and wants the second. Reading INNODB_TRX needs the
// PROCESS privilege; without it, a fixed wait long enough for two statements.
async function untilSomeoneWaits(knex) {
  const deadline = Date.now() + 3000;
  try {
    while (Date.now() < deadline) {
      const [rows] = await knex.raw("SELECT COUNT(*) AS n FROM information_schema.INNODB_TRX WHERE trx_state = 'LOCK WAIT'");
      if (Number(rows[0].n) > 0) return;
      await delay(20);
    }
  } catch {
    await delay(500);
  }
}

test('a mirror write rolled back for a deadlock is run again and lands', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const [first, second] = [3001, 3002];
  await repo.mirror.writeProducts([first, second].map((id) => group(id)), {complete: true, snapshotAt: await snapshot()});
  retries.length = 0;

  const knex = getPool(config, 'default');
  const blocker = await knex.transaction();
  const products = () => blocker.withSchema(TEST_DB).table('products');
  let writing = null;
  try {
    // Ballast: rows this transaction adds first. The server rolls back the
    // lighter side of a deadlock - the one that changed fewer rows - and this
    // makes that side the mirror write, which has changed none when it waits.
    // Tombstones of ids nobody writes, in their own table: an UPDATE of
    // products here would lock the rows it scans, both products among them,
    // and there would be no circle at all.
    await blocker.withSchema(TEST_DB).table('product_tombstones')
      .insert(Array.from({length: 200}, (_, i) => ({product_id: 900000 + i, deleted_at: '2026-09-25 00:00:00.000'})));
    await products().where({id: second}).forUpdate().first('id');

    // Locks the first product, then waits for the second.
    writing = repo.mirror.writeProducts(
      [group(first, {title: 'rewritten', updatedAt: '2026-09-25T11:00:00Z'}), group(second, {title: 'rewritten', updatedAt: '2026-09-25T11:00:00Z'})],
      {complete: true, snapshotAt: await snapshot()}
    );
    await untilSomeoneWaits(knex);

    // Closes the circle: the server rolls the mirror write back.
    await products().where({id: first}).forUpdate().first('id');
    await blocker.commit();
  } catch (error) {
    await blocker.rollback().catch(() => {});
    throw error;
  }

  const result = await writing;
  assert.equal(result.products, 2);
  assert.equal(retries.length, 1, `runs again: ${JSON.stringify(retries)}`);
  assert.deepEqual(retries[0], {operation: 'mirror.writeProducts', attempt: 1, errno: 1213});
  assert.equal((await stored(first)).title, 'rewritten');
  assert.equal((await stored(second)).title, 'rewritten');
});

// Q-039: a write of the mirror and a delete of the same product at once. The
// delete here is deleteProducts's own three statements, in its order and its
// isolation, held open so that the order of events is exact; the write is the
// real mirror code. Before the fix the write read the tombstones before it
// locked anything, so a delete that committed in between was missed and the
// product came back next to its tombstone.
async function openDelete(id) {
  const trx = await getPool(config, 'default').transaction({isolationLevel: 'read committed'});
  await trx.withSchema(TEST_DB).table('variants').where({product_id: id}).del();
  await trx.withSchema(TEST_DB).table('products').where({id}).del();
  await trx.withSchema(TEST_DB).table('product_tombstones')
    .insert({product_id: id, deleted_at: trx.raw('NOW(3)')})
    .onConflict('product_id').merge(['deleted_at']);
  return trx;
}

const tombstoned = async (id) => Boolean(await repo.raw('product_tombstones').where({product_id: id}).first('product_id'));

test('Q-039: a delete committed while a webhook write waits for the product does not let the write bring it back', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const id = 4001;
  await repo.mirror.writeProduct({...group(id), eventAt: '2026-09-25 10:00:00.000000'});

  const deleting = await openDelete(id);
  const writing = repo.mirror.writeProduct({
    ...group(id, {title: 'from a webhook', updatedAt: '2026-09-25T10:00:05Z'}),
    eventAt: '2026-09-25 10:00:05.000000',
  });
  await untilSomeoneWaits(getPool(config, 'default'));
  await deleting.commit();

  assert.deepEqual(await writing, {skipped: 'tombstoned', variants: 0, variantsRemoved: 0});
  assert.equal(await stored(id), null);
  assert.equal(await tombstoned(id), true);
});

test('Q-039: the same for a product the mirror never held - nothing to lock before the write, the check after it waits', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const id = 4002;

  const deleting = await openDelete(id);
  const writing = repo.mirror.writeProduct({...group(id, {title: 'created, then deleted'}), eventAt: '2026-09-25 10:00:05.000000'});
  await untilSomeoneWaits(getPool(config, 'default'));
  await deleting.commit();

  assert.deepEqual(await writing, {skipped: 'tombstoned', variants: 0, variantsRemoved: 0});
  assert.equal(await stored(id), null);
  assert.equal(await repo.raw('variants').where({product_id: id}).first('id'), undefined);
  assert.equal(await tombstoned(id), true);
});

test('Q-039: a page of an export read before the delete does not bring the product back', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const id = 4003;
  await repo.mirror.writeProduct({...group(id), eventAt: '2026-09-25 10:00:00.000000'});
  const readBefore = await snapshot();
  await delay(20);

  const deleting = await openDelete(id);
  const writing = repo.mirror.writeProducts([group(id)], {complete: true, snapshotAt: readBefore});
  await untilSomeoneWaits(getPool(config, 'default'));
  await deleting.commit();

  const result = await writing;
  assert.equal(result.products, 0);
  assert.equal(result.skippedTombstoned, 1);
  assert.equal(await stored(id), null);
  assert.equal(await tombstoned(id), true);
});
