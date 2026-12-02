// The catalogue's checks (stage 8, step 3): what the mirror knows of a
// product's description - by a read, by a webhook - and that a source which
// says nothing never erases it; the three checks over a real mirror; their
// events, raised "when more"; and the job - through the sync processor's own
// door - with its backfill of descriptions.
//
// Shop 990, database sbe_t_990, dropped afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createRepositories, CATALOG_CHECK_SAMPLE} from '../src/core/db/tenant.js';
import {
  productRowFromNode,
  variantRowFromNode,
  applyVariantAggregates,
  rowsFromWebhookBody,
  descriptionTextHasWords,
  descriptionHtmlHasWords,
} from '../src/connectors/shopify/mapper.js';
import {productWithVariantsQuery} from '../src/connectors/shopify/queries/products.js';
import {
  createSyncProcessor,
  runCatalogChecks,
  SYNC_JOB,
  DESCRIPTION_BACKFILL_KEY,
  DESCRIPTION_BACKFILL_PRIORITY,
} from '../src/workers/sync.js';
import {CORE_TOOLS} from '../src/core/tools/registry.js';
import {testConfig, silentLog} from './helpers/env.js';
import {shopRow, ctxShop} from './helpers/shop.js';
import {asCoreRepo, asLiveNode, LIVE_READS} from './helpers/fakes.js';

const config = testConfig();
const SHOP_ID = 990;
const DB = buildTenantDbName(config, SHOP_ID);
const SHOP = shopRow({id: SHOP_ID, shop_domain: 'checks-test.myshopify.com', db_name: DB});
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const PAYLOAD = '<img src=x onerror=alert(1)>';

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
  await provisionShopDatabase(config, SHOP_ID, {log: silentLog()});
  repo = createRepositories(config, DB);
});

test.beforeEach(async () => {
  if (!reachable) return;
  await repo.variants.table().del();
  await repo.products.table().del();
  await repo.raw('events').del();
  await repo.raw('sync_state').del();
});

test.after(async () => {
  if (reachable) await db().raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`).catch(() => {});
  await closePools();
});

// ─── What a source says of a description ──────────────────────────────────────

test('a read: Shopify\'s description(truncateAt: 1) - "..." has words, "" has none, live (S-92); a node that did not ask - not known', () => {
  assert.match(productWithVariantsQuery(), /description\(truncateAt: 1\)/);
  assert.deepEqual(LIVE_READS.map(({product}) => productRowFromNode(product).has_description), [1, 0]);
  const {description: _asked, ...unasked} = LIVE_READS[0].product;
  assert.equal(productRowFromNode(unasked).has_description, null);
  assert.equal(descriptionTextHasWords('  ​ '), 0);
  assert.equal(descriptionTextHasWords(null), 0);
});

test('a webhook: the markup goes, the entities are read, then the trim - &nbsp; and a bare image say nothing (R-154); no body_html - not known', () => {
  const live = JSON.parse(readFileSync(path.join(FIXTURES, 'webhook-products-update.json'), 'utf8'));
  assert.equal(rowsFromWebhookBody(live).product.has_description, 1, live.body_html);
  const {body_html: _html, ...without} = live;
  assert.equal(rowsFromWebhookBody(without).product.has_description, null);
  for (const [html, words] of [
    ['<p>&nbsp;</p>', 0],
    ['<p> <br/> </p>\n', 0],
    ['<!-- a note --><p></p>', 0],
    ['&#160;&#xA0;&ensp;&NBSP;', 0],
    ['<div>&#8203;﻿</div>', 0],
    ['<img src="board.jpg" alt="Board">', 0],
    [null, 0],
    ['', 0],
    ['&amp;', 1],
    ['<p>Warm.</p>', 1],
    ['<p>&hellip;</p>', 1],
    ['plain text', 1],
  ]) {
    assert.equal(descriptionHtmlHasWords(html), words, String(html));
  }
});

// ─── The mirror ───────────────────────────────────────────────────────────────

// A product as a page or single-product read returns it, held to the live
// answers: `description` - Shopify's truncated text; `asked: false` - a read
// that did not ask for it.
let clock = Date.parse('2026-10-17T07:00:00Z');
function node({id, title = `Board ${id}`, status = 'ACTIVE', image = true, description = '...', asked = true, prices = [10]}) {
  clock += 1000;
  const updatedAt = new Date(clock).toISOString().replace('.000Z', 'Z');
  const product = {
    id: `gid://shopify/Product/${id}`, handle: `board-${id}`, updatedAt, variantsCount: {count: prices.length},
    featuredMedia: image ? {preview: {image: {url: `https://cdn.shopify.com/${id}.jpg`}}} : null,
    ...(asked ? {description} : {}),
    title, status, vendor: 'Test', productType: 'board', tags: [],
    variants: {pageInfo: {hasNextPage: false, endCursor: null}, edges: prices.map((price, i) => ({node: {
      id: `gid://shopify/ProductVariant/${id * 10 + i}`, title: `V${i}`, barcode: null, position: i + 1,
      selectedOptions: [{name: 'Title', value: `V${i}`}], inventoryItem: {id: `gid://shopify/InventoryItem/${id * 10 + i}`},
      updatedAt, sku: null, price: String(price), compareAtPrice: null,
    }}))},
  };
  return asLiveNode(product, 'pageProduct');
}

async function write(fields) {
  const {variants: connection, ...product} = node(fields);
  const row = productRowFromNode(product);
  const variants = connection.edges.map(({node: variant}) => variantRowFromNode(variant, row.id));
  applyVariantAggregates(row, variants);
  return repo.mirror.writeProduct({product: row, variants, complete: true, snapshotAt: null});
}

const described = async (id) => (await repo.products.table().where({id}).first('has_description'))?.has_description ?? null;

test('what the mirror knows of a description stays when a source says nothing; a source that says - wins', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await write({id: 501, description: '...'});
  assert.equal(await described(501), 1);
  await write({id: 501, asked: false});
  assert.equal(await described(501), 1, 'a read that did not ask erases nothing');
  await write({id: 501, description: ''});
  assert.equal(await described(501), 0);
  const body = {...JSON.parse(readFileSync(path.join(FIXTURES, 'webhook-products-update.json'), 'utf8')), id: 501};
  const {body_html: _html, ...without} = body;
  const {product, variants} = rowsFromWebhookBody({...without, updated_at: new Date(clock += 1000).toISOString()});
  await repo.mirror.writeProduct({product, variants: variants.map((v) => ({...v, product_id: 501})), complete: false, eventAt: null});
  assert.equal(await described(501), 0, 'a webhook without body_html - the same');
});

// The mirror of the checks below: what each product is, and what it counts in.
async function catalogue() {
  await write({id: 101, title: PAYLOAD, image: false, description: '', prices: [0, 5]}); // no image, zero price, no description
  await write({id: 102, status: 'ARCHIVED', image: false, description: '', prices: [0]}); // archived - nothing
  await write({id: 103, status: 'UNLISTED', prices: [3]}); // unlisted - counted, all well
  await write({id: 104, status: 'DRAFT', asked: false}); // its description not known
  for (const id of [105, 106, 107, 108, 109, 110]) await write({id, image: false}); // no image
}

test('the checks over the mirror: archived products not counted, unlisted ones are; the first five by id; descriptions only the known ones, and how many those are', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await catalogue();
  const found = await repo.checks.catalog();
  assert.equal(CATALOG_CHECK_SAMPLE, 5);
  assert.deepEqual(found.noImage, {count: 7, products: [101, 105, 106, 107, 108].map((id) => ({id: String(id), title: id === 101 ? PAYLOAD : `Board ${id}`}))});
  assert.deepEqual(found.zeroPrice, {count: 1, products: [{id: '101', title: PAYLOAD}]});
  assert.deepEqual(found.noDescription, {count: 1, products: [{id: '101', title: PAYLOAD}], checked: 8, total: 9});
  // An image address that came empty is no image either.
  await repo.products.table().where({id: 103}).update({image_url: ''});
  assert.equal((await repo.checks.catalog()).noImage.count, 8);
});

const statusOf = async (name) => {
  const row = await repo.events.byKey(`catalog.checks:${name}`);
  return row ? [row.status, row.data.count] : null;
};

test('their events: of the source catalog.checks, info, dismiss and snooze; again - kept; dismissed comes back only above its count; at 0 it closes by itself', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await catalogue();
  const first = await runCatalogChecks({ctx: {repo}});
  assert.deepEqual(Object.fromEntries(Object.entries(first.outcome).map(([name, {count, event}]) => [name, [count, event]])),
    {no_image: [7, 'raised'], zero_price: [1, 'raised'], no_description: [1, 'raised']});
  const event = await repo.events.byKey('catalog.checks:no_description');
  assert.deepEqual([event.source, event.type, event.severity, event.reactions], [CORE_TOOLS.CHECKS, 'catalog.no_description', 'info', ['dismiss', 'snooze']]);
  assert.deepEqual([event.data.checked, event.data.total], [8, 9]);

  assert.deepEqual(Object.values((await runCatalogChecks({ctx: {repo}})).outcome).map((one) => one.event), ['kept', 'kept', 'kept']);

  const noImage = await repo.events.byKey('catalog.checks:no_image');
  await repo.events.react(noImage.id, {reaction: 'dismiss', by: 'owner'});
  await write({id: 105}); // an image now: 6
  await runCatalogChecks({ctx: {repo}});
  assert.deepEqual(await statusOf('no_image'), ['dismissed', 6], 'fewer - stays dismissed');
  await write({id: 111, image: false});
  await runCatalogChecks({ctx: {repo}});
  assert.deepEqual(await statusOf('no_image'), ['dismissed', 7], 'back to the count it was dismissed at - still');
  await write({id: 112, image: false});
  await runCatalogChecks({ctx: {repo}});
  assert.deepEqual(await statusOf('no_image'), ['open', 8], 'above it - open again');

  await write({id: 101, title: PAYLOAD, image: false, description: '', prices: [5, 5]});
  const zero = await runCatalogChecks({ctx: {repo}});
  assert.equal(zero.outcome.zero_price.event, 'resolved');
  const resolved = await repo.events.byKey('catalog.checks:zero_price');
  assert.deepEqual([resolved.status, resolved.resolved_by, resolved.data.count], ['resolved', 'system', 0]);
});

// ─── The job ──────────────────────────────────────────────────────────────────

function processor() {
  const queued = [];
  const log = silentLog();
  const run = createSyncProcessor({
    config,
    log,
    client: {},
    redis: {},
    repo: asCoreRepo({findShopByDomain: async () => SHOP}),
    createContext: () => ({shop: ctxShop(SHOP), repo, log}),
    enqueueFull: async (_config, payload, queue, options) => queued.push({payload, queue, options}),
  });
  const job = {id: 'checks', name: SYNC_JOB.CATALOG_CHECKS, data: {shopId: SHOP_ID, shopDomain: SHOP.shop_domain, reason: 'reconcile'}, moveToDelayed: async () => {}};
  return {check: () => run(job), queued, log};
}

test('the job: the checks, and while a description is not known a full sync below the rest - once a day, by the database\'s clock; none once all are known', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await catalogue();
  const {check, queued, log} = processor();

  const first = await check();
  assert.equal(first.outcome, 'checked');
  assert.deepEqual(first.counts, {no_image: 7, zero_price: 1, no_description: 1});
  assert.deepEqual(first.events, {no_image: 'raised', zero_price: 'raised', no_description: 'raised'});
  assert.deepEqual(queued.map((q) => [q.payload.shopId, q.payload.reason, q.options]),
    [[SHOP_ID, 'description_backfill', {priority: DESCRIPTION_BACKFILL_PRIORITY}]]);
  assert.deepEqual([first.backfill.unknown, first.backfill.times], [1, 1]);
  assert.ok(log.entries.some((e) => e.level === 'info' && e.m === 'Catalog checked'));

  const second = await check();
  assert.equal(second.backfill, null, 'within the day: not again');
  assert.equal(queued.length, 1);

  // A day on, by the clock that wrote the mark.
  const [[{earlier}]] = await db().raw('SELECT DATE_SUB(NOW(3), INTERVAL 25 HOUR) AS earlier');
  await repo.syncState.set(DESCRIPTION_BACKFILL_KEY, {...(await repo.syncState.get(DESCRIPTION_BACKFILL_KEY)), queuedAt: new Date(earlier).toISOString()});
  assert.equal((await check()).backfill.times, 2);
  assert.equal(queued.length, 2);

  await write({id: 104, status: 'DRAFT', description: '...'});
  await repo.syncState.set(DESCRIPTION_BACKFILL_KEY, {queuedAt: new Date(earlier).toISOString(), unknown: 1, times: 2});
  assert.equal((await check()).backfill, null, 'all known - nothing to read');
  assert.equal(queued.length, 2);
});
