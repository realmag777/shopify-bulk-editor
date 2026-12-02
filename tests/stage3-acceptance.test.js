// Stage 3 acceptance in one process (PLAN, stage 3; step 6): each item of the
// acceptance through the whole path the live one takes -
//   the page (public/app/products.js on the fake DOM) and its fetch
//   -> the real list, prefs, edit and extension routes, behind a stand-in for
//      the session middleware
//   -> the journal and the mirror on MariaDB
//   -> the write queue on Redis, under the tests' prefix
//   -> a real BullMQ worker running the write processor
//   -> the real GraphQL client
//   -> Shopify.
// Shopify is the only thing not real: an in-memory shop under the client's
// fetch (tests/helpers/fake-shopify-writes.js), which also plays the staff
// member changing a price or the stock in the admin. The Diagnostics
// extension is loaded as the app loads it in development: its price-0 filter,
// and its write pause switched through its own route, as the Diagnostics page
// does it (D-069).
//
// What only the live check (step 7) can add: Shopify's own answers, the
// admin's session and App Bridge, a real browser.
//
// Shop 984, database sbe_t_984, dropped afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';
import {once, setMaxListeners} from 'node:events';
import {readFileSync} from 'node:fs';

import express from 'express';
import {Queue, Worker} from 'bullmq';

import {installFakeDom} from './helpers/fake-dom.js';
import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createTenantContext} from '../src/core/db/tenant.js';
import {readJson} from '../src/core/db/json.js';
import {Hooks} from '../src/core/hooks.js';
import {closeQueues} from '../src/core/queue.js';
import {keys} from '../src/core/redis.js';
import {loadExtensions} from '../src/core/extensions/loader.js';
import {productRowFromNode, variantRowFromNode, applyVariantAggregates} from '../src/connectors/shopify/mapper.js';
import {createGraphqlClient} from '../src/connectors/shopify/graphql.js';
import {apiProductsRouter} from '../src/http/routes/api-products.js';
import {apiPrefsRouter} from '../src/http/routes/api-prefs.js';
import {apiChangesRouter} from '../src/http/routes/api-changes.js';
import {extRouter} from '../src/http/routes/ext.js';
import {createWriteProcessor, enqueueWrite, writeDeduplicationId, WRITE_JOB} from '../src/workers/write.js';
import {testConfig, silentLog} from './helpers/env.js';
import {shopRow} from './helpers/shop.js';
import {coreShop} from './helpers/core.js';
import {asCoreRepo, asAuth, asLiveNode} from './helpers/fakes.js';
import {connectRedis} from './helpers/redis.js';
import {fakeShopifyWrites, throttledAnswer} from './helpers/fake-shopify-writes.js';

// ─── The page's world ─────────────────────────────────────────────────────────

const document = installFakeDom();
setMaxListeners(0, document);
const lang = JSON.parse(readFileSync(new URL('../languages/en.json', import.meta.url), 'utf8'));
const diagnosticsWords = JSON.parse(readFileSync(new URL('../ext/diagnostics/languages/en.json', import.meta.url), 'utf8'));
globalThis.SBE = {lang};
// The admin's language, as App Bridge gives it (D-061).
globalThis.shopify = {config: {locale: 'en-US'}};

// The page's requests go to the server below over real HTTP. The GraphQL
// client does not use this fetch: it is handed the fake Shopify's.
const httpFetch = globalThis.fetch;
let base = null;
globalThis.fetch = (path, options) => httpFetch(`${base}${path}`, options);

const page = await import('../public/app/products.js');
const {api} = await import('../public/app/api.js');

// ─── The shop ─────────────────────────────────────────────────────────────────

const config = testConfig();
// The worker and the extension run as in development: the pause and the
// filter exist only there (D-045, D-069).
const devConfig = testConfig({NODE_ENV: 'development'});
const log = silentLog();

const SHOP_ID = 984;
const DB = buildTenantDbName(config, SHOP_ID);
const SHOP_ROW = shopRow({id: SHOP_ID, shop_domain: 'stage3-acceptance.myshopify.com', currency: 'USD'});
const STAFF = 'staff-e2e';
const QUEUE = 'write-e2e-test';
const SKIP = 'MariaDB or Redis is not reachable - start them with "docker compose up -d"';

// Five products with one variant each, one test apiece, and a gift card with
// two, as on the dev store (S-55).
const CATALOGUE = [
  [101, 'Alpha', [[1001, '10.00']]],
  [102, 'Bravo', [[2001, '20.00']]],
  [103, 'Charlie', [[3001, '30.00']]],
  [104, 'Delta', [[4001, '40.00']]],
  [105, 'Echo', [[5001, '50.00']]],
  [106, 'Gift Card', [[6001, '10.00', {name: 'Denominations', value: '$10'}], [6002, '25.00', {name: 'Denominations', value: '$25'}]]],
];

const ctxFor = () => createTenantContext(config, SHOP_ROW, {userId: STAFF, log});
const repo = () => ctxFor().repo;
const gid = (type, id) => `gid://shopify/${type}/${id}`;

async function seedMirror() {
  const groups = CATALOGUE.map(([id, title, variants]) => {
    const product = productRowFromNode(asLiveNode({
      id: gid('Product', id),
      title,
      handle: `product-${id}`,
      status: 'ACTIVE',
      vendor: 'Vendor',
      productType: 'Gear',
      tags: [],
      variantsCount: {count: variants.length},
      featuredMedia: null,
      updatedAt: '2026-09-24T10:00:00Z',
    }, 'product'));
    const rows = variants.map(([variantId, price, option = null], index) => {
      const selected = option ?? {name: 'Title', value: `V${index + 1}`};
      return variantRowFromNode(asLiveNode({
        id: gid('ProductVariant', variantId),
        __parentId: gid('Product', id),
        title: selected.value,
        sku: `SKU-${variantId}`,
        price,
        compareAtPrice: null,
        position: index + 1,
        selectedOptions: [selected],
        inventoryItem: {id: gid('InventoryItem', variantId)},
        updatedAt: '2026-09-24T10:00:00Z',
      }, 'variant'));
    });
    applyVariantAggregates(product, rows);
    return {product, variants: rows};
  });
  await repo().mirror.writeProducts(groups, {complete: true});
}

// ─── The helpers of a staff member at the table ───────────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, what, {timeoutMs = 15_000, everyMs = 20} = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(everyMs);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function keyup(element, keyCode) {
  const event = new Event('keyup');
  Object.defineProperty(event, 'keyCode', {value: keyCode});
  element.dispatchEvent(event);
}

const cellOf = (row, key) => (row ? [...row.querySelectorAll('data-table-cell')].find((cell) => cell.getAttribute('data-key') === key) : undefined);
const rowIn = (scope, id) => [...scope.querySelectorAll('data-table-row')].find((row) => row.getAttribute('data-id') === String(id));

// A click on the cell, the text typed, Enter - as a staff member does it.
// Returns what the input opened with.
function typeInto(cell, text) {
  cell.click();
  const input = cell.querySelector('input');
  assert.ok(input, 'the plugin\'s input opened');
  const opened = input.value;
  input.value = text;
  keyup(input, 13);
  return opened;
}

const stateOf = (cell) => {
  const icon = cell?.querySelector('.sbe-edit-state');
  return icon ? icon.className.split(' ').find((name) => name.startsWith('sbe-edit-') && name !== 'sbe-edit-state').slice('sbe-edit-'.length) : null;
};
const valueOf = (cell) => cell?.childNodes[0]?.textContent ?? '';
const growls = () => [...document.querySelectorAll('#growls .growl-message')].map((growl) => growl.textContent);

const decoded = (change) => ({
  ...change,
  old_value: readJson(change.old_value),
  new_value: readJson(change.new_value),
  remote_value_at_conflict: readJson(change.remote_value_at_conflict),
});
const changesOf = async (entityId) =>
  (await repo().changes.table().where({entity_id: entityId}).orderBy('id')).map(decoded);
const sentFor = (variantId) => shopify.sent.filter((sent) => sent.variantId === variantId).map((sent) => sent.price);

// The finished job of a batch. The page can see `applied` a moment before
// BullMQ moves the job to completed: the processor writes the edit's status
// and only then returns.
async function completedJobOf(batchId) {
  let found;
  await until(async () => {
    found = (await queue.getJobs(['completed'])).find((candidate) =>
      candidate.name === WRITE_JOB.BATCH && Number(candidate.data.batchId) === Number(batchId));
    return found !== undefined;
  }, `the job of batch ${batchId} to complete`);
  return found;
}

// ─── Everything, once ─────────────────────────────────────────────────────────

let reachable = false;
let redis = null;
let server = null;
let queue = null;
let runner = null;
let runnerConnection = null;
let root = null;
let controller = null;
const shopify = fakeShopifyWrites({shopId: SHOP_ID, catalogue: CATALOGUE});
// The client's waits, on a clock of its own that moves only when it waits.
const waits = [];
let clientClock = Date.parse('2026-09-24T18:00:00Z');

test.before(async () => {
  try {
    await getPool(config, 'default').raw('SELECT 1');
    redis = await connectRedis(config);
    reachable = redis !== null;
  } catch {
    reachable = false;
  }
  if (!reachable) return;

  await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`);
  await provisionShopDatabase(config, SHOP_ID, {log});
  // Its row in the tests' sbe_core: an edit reserves its point (stage 7, step 3).
  await coreShop(config, SHOP_ROW);
  await seedMirror();

  const hooks = new Hooks({log});
  const registry = await loadExtensions({config: devConfig, log, hooks});

  // The write queue, with quick retries: an attempt whose answer was lost
  // comes back in a tenth of a second instead of two.
  queue = new Queue(QUEUE, {
    connection: redis,
    prefix: config.redis.queuePrefix,
    defaultJobOptions: {attempts: 3, backoff: {type: 'fixed', delay: 100}},
  });
  await queue.obliterate({force: true}).catch(() => {});

  const client = createGraphqlClient({
    config: devConfig,
    log,
    auth: asAuth({
      getAccessToken: async () => 'shpat_e2e_token',
      forceRefresh: async () => {},
      markNeedsReauth: async () => new Error('not expected in these tests'),
    }),
    fetchImpl: shopify.fetchImpl,
    sleep: async (ms) => {
      waits.push(ms);
      clientClock += ms;
    },
    now: () => clientClock,
  });

  const processor = createWriteProcessor({
    config: devConfig,
    log,
    hooks,
    client,
    redis,
    repo: asCoreRepo({
      findShopByDomain: async (_config, domain) => (domain === SHOP_ROW.shop_domain ? SHOP_ROW : null),
      listActiveShops: async () => [SHOP_ROW],
    }),
    queue,
    enqueueRefetch: async () => {},
    pauseRetryMs: 50,
  });
  // A Worker needs maxRetriesPerRequest null; BullMQ does not close a
  // connection it was handed, so it is closed by hand afterwards. Two jobs at
  // once, as live (src/worker.js).
  runnerConnection = redis.duplicate({maxRetriesPerRequest: null});
  runner = new Worker(QUEUE, processor, {connection: runnerConnection, prefix: config.redis.queuePrefix, concurrency: 2});

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.ctx = ctxFor();
    next();
  });
  app.use('/api/products', apiProductsRouter({config, hooks, log}));
  app.use('/api/prefs', apiPrefsRouter({hooks, log}));
  app.use('/api/changes', apiChangesRouter({config, hooks, log, enqueue: (given, job) => enqueueWrite(given, job, queue)}));
  app.use('/api/ext', extRouter({config: devConfig, registry, log}));
  app.use((error, req, res, _next) => res.status(500).json({error: 'internal_error', message: error.message}));
  server = app.listen(0);
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;

  document.body.textContent = '';
  const shade = document.createElement('div');
  shade.className = 'transparent-window';
  document.body.appendChild(shade);
  root = document.createElement('div');
  root.id = 'sbe-products';
  document.body.appendChild(root);
  const drawn = once(document, 'data-table-drawn');
  controller = await page.initProductsPage(root, {pollEvery: 20});
  await drawn;
});

test.after(async () => {
  controller?.editing.tracker.stop();
  if (runner) await runner.close();
  if (runnerConnection) await runnerConnection.quit().catch(() => {});
  if (queue) {
    await queue.obliterate({force: true}).catch(() => {});
    await queue.close();
  }
  if (server) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  if (reachable) {
    await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`).catch(() => {});
    await redis.del(keys.lockWrite(devConfig, SHOP_ID)).catch(() => {});
    redis.disconnect();
  }
  await closeQueues();
  await closePools();
});

const setPause = (paused) => api.post('/api/ext/diagnostics/write-pause', {paused});

// ─── PLAN, stage 3, acceptance ────────────────────────────────────────────────

test('1. a title and a price edited in the table appear in Shopify - the price in a row and in the variants sidebar', async (t) => {
  if (!reachable) return t.skip(SKIP);

  assert.equal(typeInto(cellOf(rowIn(root, 101), 'title'), 'Alpha, edited'), 'Alpha');
  assert.equal(typeInto(cellOf(rowIn(root, 102), 'price'), '12.50'), '20.00');
  await until(() => stateOf(cellOf(rowIn(root, 101), 'title')) === 'applied', 'the title to be saved');
  await until(() => stateOf(cellOf(rowIn(root, 102), 'price')) === 'applied', 'the price to be saved');

  // The gift card's variants, named by their option (D-068), one of them edited.
  rowIn(root, 106).querySelector('.sbe-variants-badge').click();
  const sidebar = () => document.querySelector('.botoscope-static-sidebar');
  await until(() => rowIn(sidebar() ?? document.createElement('div'), 6002), 'the variants sidebar');
  assert.deepEqual(
    [6001, 6002].map((id) => cellOf(rowIn(sidebar(), id), 'title').textContent),
    ['Denominations: $10', 'Denominations: $25']
  );
  assert.equal(typeInto(cellOf(rowIn(sidebar(), 6002), 'price'), '30'), '25.00');
  await until(() => stateOf(cellOf(rowIn(sidebar(), 6002), 'price')) === 'applied', 'the variant\'s price to be saved');
  sidebar().querySelector('.botoscope-sidebar-close').click();

  assert.equal(shopify.products.get(101).title, 'Alpha, edited');
  // Typed "30" goes in the currency's digits (D-109).
  assert.deepEqual([shopify.priceOf(2001), shopify.priceOf(6002)], ['12.50', '30.00']);
  assert.equal(valueOf(cellOf(rowIn(root, 101), 'title')), 'Alpha, edited');
  assert.equal(valueOf(cellOf(rowIn(root, 102), 'price')), '$12.50');
  // The mirror takes Shopify's answers (I-089) - a moment after the edit's
  // status: the status is written as the mutation answers (D-048), the mirror
  // from the answer next. The cell shows the edit's own value meanwhile.
  const mirrored = async () => {
    const variants = await repo().raw('variants').whereIn('id', [2001, 6002]).orderBy('id').select('price');
    return {title: (await repo().products.byId(101)).title, prices: variants.map((variant) => variant.price)};
  };
  await until(async () => (await mirrored()).prices[1] === '30.0000', 'the mirror to take the answers');
  assert.deepEqual(await mirrored(), {title: 'Alpha, edited', prices: ['12.5000', '30.0000']});
});

test('2. the same field changed in the admin between the edit and its sending: a conflict, and Shopify\'s value is not overwritten', async (t) => {
  if (!reachable) return t.skip(SKIP);

  // The write pause of the Diagnostics page holds the edit, as it will on the
  // live check (D-069).
  assert.deepEqual(await setPause(true), {available: true, paused: true});
  typeInto(cellOf(rowIn(root, 103), 'price'), '35.00');
  await until(() => stateOf(cellOf(rowIn(root, 103), 'price')) === 'pending', 'the edit to wait');
  const [edit] = await changesOf(3001);
  const jobId = await queue.getDeduplicationJobId(writeDeduplicationId(SHOP_ID, Number(edit.batch_id)));
  await until(async () => (await queue.getJobState(jobId)) === 'delayed', 'the job to be held');

  // Meanwhile, in the admin.
  shopify.setPrice(3001, '31.00');
  assert.deepEqual(await setPause(false), {available: true, paused: false});
  await until(() => stateOf(cellOf(rowIn(root, 103), 'price')) === 'conflict', 'the conflict');

  assert.equal(shopify.priceOf(3001), '31.00', 'Shopify keeps the admin\'s value');
  assert.deepEqual(sentFor(3001), [], 'nothing was sent for it');
  const [conflict] = await changesOf(3001);
  assert.deepEqual([conflict.status, conflict.remote_value_at_conflict], ['conflict', '31.00']);

  // The icon opens the words and the two ways out (I-090).
  const cell = cellOf(rowIn(root, 103), 'price');
  cell.querySelector('.sbe-edit-state').click();
  assert.equal(
    cell.querySelector('.sbe-edit-panel p').textContent,
    lang.changes.conflict_text.replace('{0}', '$31.00').replace('{1}', '$35.00')
  );
  // Named by the value each leaves, Shopify's filled (D-074).
  assert.deepEqual(
    [...cell.querySelectorAll('.sbe-edit-action')].map((button) => [button.textContent, button.classList.contains('sbe-edit-action-primary')]),
    [['Keep $31.00', true], ['Use $35.00', false]]
  );
});

test('3. stock changed in the admin is not a conflict for a price edit', async (t) => {
  if (!reachable) return t.skip(SKIP);

  shopify.setStock(4001, 7);
  typeInto(cellOf(rowIn(root, 104), 'price'), '44.00');
  await until(() => ['applied', 'conflict', 'failed'].includes(stateOf(cellOf(rowIn(root, 104), 'price'))), 'the edit to end');

  assert.equal(stateOf(cellOf(rowIn(root, 104), 'price')), 'applied');
  assert.equal(shopify.priceOf(4001), '44.00');
});

test('4. two quick edits of one field send only the last value to Shopify', async (t) => {
  if (!reachable) return t.skip(SKIP);

  await setPause(true);
  typeInto(cellOf(rowIn(root, 105), 'price'), '51.00');
  await until(() => stateOf(cellOf(rowIn(root, 105), 'price')) === 'pending', 'the first edit to wait');
  // The editor opens with the edit on its way, and the second replaces it.
  assert.equal(typeInto(cellOf(rowIn(root, 105), 'price'), '52.00'), '51.00');
  await until(async () => (await changesOf(5001)).length === 2, 'the second edit');
  await setPause(false);
  await until(() => stateOf(cellOf(rowIn(root, 105), 'price')) === 'applied', 'the last edit to be saved');
  // Room for a second write, were there one to come.
  await sleep(300);

  assert.deepEqual(sentFor(5001), ['52.00'], 'Shopify got the last value only');
  const [first, second] = await changesOf(5001);
  assert.deepEqual([first.status, Number(first.replaced_by)], ['discarded', Number(second.id)]);
  assert.equal(second.status, 'applied');
  assert.equal(second.old_value, '50.00', 'the second expects what was there before either (D-064)');
});

test('5. every change is in the journal with its old and new value and its author', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const changes = (await repo().changes.table().orderBy('id')).map(decoded);
  assert.ok(changes.length >= 7, `the edits of 1-4 are all there (${changes.length})`);
  for (const change of changes) {
    const batch = await repo().batches.byId(change.batch_id);
    assert.equal(batch.actor, STAFF, `change ${change.id}: its author`);
    assert.equal(typeof change.old_value, 'string', `change ${change.id}: its old value`);
    assert.equal(typeof change.new_value, 'string', `change ${change.id}: its new value`);
  }
  const title = changes.find((change) => change.field === 'title');
  assert.deepEqual([title.old_value, title.new_value], ['Alpha', 'Alpha, edited']);
});

test('6. the test filter of the Diagnostics extension refuses a price of 0 with a clear message', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const before = {changes: (await repo().changes.table()).length, sent: shopify.sent.length};
  for (const zero of ['0', '0.00']) {
    // The plugin's message() shows one message at a time, a new one in place
    // of the last: cleared, so that each refusal is seen on its own.
    const shown = document.getElementById('growls');
    if (shown) shown.textContent = '';
    typeInto(cellOf(rowIn(root, 101), 'price'), zero);
    await until(() => growls().includes(diagnosticsWords.price_zero_refused), `the refusal of ${zero}, in the extension's words`);
  }
  await sleep(100);

  assert.equal(stateOf(cellOf(rowIn(root, 101), 'price')), null);
  assert.equal(valueOf(cellOf(rowIn(root, 101), 'price')), '$10.00');
  assert.deepEqual({changes: (await repo().changes.table()).length, sent: shopify.sent.length}, before, 'nothing kept, nothing sent');
});

// ─── The write path through the client (PLAN, stage 3, task 6) ────────────────

test('a mutation Shopify throttles is repeated by the client after the wait its bucket asks for, and runs once', async (t) => {
  if (!reachable) return t.skip(SKIP);

  let throttled = 0;
  shopify.before((label) => {
    if (label !== 'productVariantsBulkUpdate' || throttled > 0) return undefined;
    throttled += 1;
    return throttledAnswer({requested: 50, available: 10});
  });
  const waitsBefore = waits.length;
  const checksBefore = shopify.requests.filter((request) => request.label === 'writeCheck').length;
  try {
    typeInto(cellOf(rowIn(root, 102), 'price'), '23.00');
    await until(() => stateOf(cellOf(rowIn(root, 102), 'price')) === 'applied', 'the edit to be saved');
  } finally {
    shopify.before(null);
  }

  assert.equal(throttled, 1);
  // (50 - 10) points at 100 a second, and a little over: 450 ms (graphql.js).
  assert.deepEqual(waits.slice(waitsBefore), [450]);
  assert.deepEqual(sentFor(2001), ['12.50', '23.00'], 'the throttled request did not run; the repeat ran once');
  assert.equal(shopify.priceOf(2001), '23.00');
  // The client repeated it inside the one attempt: a throttle is not an answer
  // that may have run, so the job neither failed an attempt nor read again.
  assert.equal(shopify.requests.filter((request) => request.label === 'writeCheck').length - checksBefore, 1, 'one check read');
  const [, edit] = await changesOf(2001);
  const job = await completedJobOf(edit.batch_id);
  assert.equal(job.attemptsMade, 1, 'one attempt');
});

test('a mutation whose answer is lost: the edit stays sending, and the next attempt finds it done by reading - it runs once', async (t) => {
  if (!reachable) return t.skip(SKIP);

  let lost = 0;
  shopify.before((label, variables) => {
    if (label !== 'productVariantsBulkUpdate' || lost > 0) return undefined;
    lost += 1;
    // It runs in Shopify, and the answer never arrives.
    shopify.execute(label, variables);
    throw new TypeError('fetch failed');
  });
  const checksBefore = shopify.requests.filter((request) => request.label === 'writeCheck').length;
  try {
    typeInto(cellOf(rowIn(root, 104), 'price'), '45.00');
    await until(() => stateOf(cellOf(rowIn(root, 104), 'price')) === 'applied', 'the edit to be settled');
  } finally {
    shopify.before(null);
  }

  assert.equal(lost, 1);
  assert.deepEqual(sentFor(4001), ['44.00', '45.00'], '45.00 ran once and was not sent again');
  assert.equal(
    shopify.requests.filter((request) => request.label === 'writeCheck').length - checksBefore,
    2,
    'read before the send, and read again to settle it (D-048)'
  );
  const [, edit] = await changesOf(4001);
  assert.equal(edit.status, 'applied');
  const job = await completedJobOf(edit.batch_id);
  assert.equal(job.attemptsMade, 2, 'the attempt without an answer failed, the next one settled it');
});
