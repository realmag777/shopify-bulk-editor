// The rights of people on the routes (stage 6, step 3; D-114, D-115, D-116),
// in the mode the app runs in - enforce - against the real MariaDB: the
// people and their rights in the shop's own tables, read by the real routers
// through the one check of access. A guard that lets a person through runs
// the route, which then answers what it answers - 200, 404 for an id that is
// not there; a guard that does not answers 403 with the reason and runs
// nothing.
//
// Shop id 970, database sbe_t_970, dropped afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import express from 'express';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createTenantContext, OPERATION_KIND} from '../src/core/db/tenant.js';
import {Hooks} from '../src/core/hooks.js';
import {closeRedis, getProducerClient} from '../src/core/redis.js';
import {CORE_TOOLS} from '../src/core/tools/registry.js';
import {ACCESS_CONFIGURED_OPTION} from '../src/core/access/rights.js';
import {personRegistrar} from '../src/core/access/people.js';
import {productRowFromNode, variantRowFromNode, applyVariantAggregates} from '../src/connectors/shopify/mapper.js';
import {apiProductsRouter} from '../src/http/routes/api-products.js';
import {apiOperationsRouter} from '../src/http/routes/api-operations.js';
import {apiChangesRouter} from '../src/http/routes/api-changes.js';
import {apiToolsRouter} from '../src/http/routes/api-tools.js';
import {apiSystemRouter} from '../src/http/routes/api-system.js';
import {extRouter} from '../src/http/routes/ext.js';
import {testConfig, silentLog} from './helpers/env.js';
import {shopRow} from './helpers/shop.js';
import {coreShop, clearShopPoints} from './helpers/core.js';
import {asLiveNode, asAuth} from './helpers/fakes.js';

const enforce = testConfig({ACCESS_RIGHTS: 'enforce'});
const devEnforce = testConfig({ACCESS_RIGHTS: 'enforce', NODE_ENV: 'development'});
const log = silentLog();
const SHOP_ID = 970;
const DB = buildTenantDbName(enforce, SHOP_ID);
const SHOP_ROW = shopRow({id: SHOP_ID, shop_domain: 'access-routes-test.myshopify.com', currency: 'USD'});
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

// The people of the shop, as the online exchange saved them. `ghost` was
// never registered.
// `probes` - what the probes with each person's own token answered (D-121):
// the writer's role edits titles and prices; the titler's titles only
// ("Create and edit" without "Edit price"); the viewer's nothing ("View only"
// - Shopify sends it write_products all the same, S-87).
const YES = {products: true, prices: true};
const NO = {products: false, prices: false};
const PEOPLE = {
  owner: {accountOwner: true, scope: 'write_products', probes: YES},
  writer: {scope: 'write_products', probes: YES},
  titler: {scope: 'write_products', probes: {products: true, prices: false}},
  viewer: {scope: 'write_products', probes: NO},
  reader: {scope: 'read_products', probes: NO},
  nobody: {scope: '', probes: NO},
};

let reachable = false;
const ctxFor = (userId, config = enforce) => createTenantContext(config, SHOP_ROW, {userId, log});
const repo = () => ctxFor('owner').repo;
const gid = (type, id) => `gid://shopify/${type}/${id}`;

async function writeCatalogue() {
  const product = productRowFromNode(asLiveNode({
    id: gid('Product', 701), title: 'Blue Hat', handle: 'blue-hat', status: 'ACTIVE', vendor: 'Vendor', productType: 'Gear',
    tags: [], variantsCount: {count: 1}, featuredMedia: null, updatedAt: '2026-10-02T10:00:00Z',
  }, 'product'));
  const variants = [variantRowFromNode(asLiveNode({
    id: gid('ProductVariant', 7011), __parentId: gid('Product', 701), title: 'Default', sku: 'HAT-1',
    price: '10.00', compareAtPrice: null, position: 1, selectedOptions: [{name: 'Title', value: 'Default'}],
    inventoryItem: {id: gid('InventoryItem', 7011)}, updatedAt: '2026-10-02T10:00:00Z',
  }, 'variant'))];
  applyVariantAggregates(product, variants);
  await repo().mirror.writeProducts([{product, variants}], {complete: true});
}

async function setPeople() {
  await repo().raw('people').del();
  for (const [id, person] of Object.entries(PEOPLE)) {
    await repo().people.saveExchange(id, {accountOwner: person.accountOwner === true, collaborator: false, scope: person.scope, probes: person.probes});
  }
}

// The owner's settings (Q-057): saved, with the main checkbox and the rows
// given; `null` - not saved.
async function setSettings(settings = null) {
  await repo().raw('access_rights').del();
  await repo().raw('access_subjects').del();
  await repo().raw('options').where({option_key: ACCESS_CONFIGURED_OPTION}).del();
  if (settings === null) return;
  await repo().options.set(ACCESS_CONFIGURED_OPTION, {by: 'owner'});
  for (const [id, given] of Object.entries(settings)) {
    if (given.allowAll) await repo().raw('access_subjects').insert({subject_kind: 'person', subject_id: id, allow_all: 1, updated_by: 'owner'});
    for (const [toolId, level] of Object.entries(given.tools ?? {})) {
      await repo().raw('access_rights').insert({subject_kind: 'person', subject_id: id, tool_id: toolId, level, granted_by: 'owner'});
    }
  }
}

// An operation of the history, of a tool: what Stop and "Continue the queue"
// are asked about.
async function operationOf(toolId, status = 'done', actor = 'writer') {
  const [id] = await repo().raw('batches').insert({
    kind: toolId === CORE_TOOLS.BULK_ROLLBACK ? 'rollback' : OPERATION_KIND, source: 'ui', actor, tool_id: toolId, status, products_total: 1,
    description: JSON.stringify({field: 'price', action: 'increase_percent', params: {percent: '10'}}),
  });
  return String(id);
}

// The routers of /api the way server.js mounts them, behind a session that
// takes the person from a header - each request its own context, as live: in
// development the scripts' sub is the test subject (session.js).
async function serve({config = enforce, registerPerson = null} = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const person = req.get('x-person');
    const userId = person === '' ? null : person;
    req.ctx = createTenantContext(config, SHOP_ROW, {userId, testSubject: Boolean(config.isDevelopment && userId === 'perf-script'), log});
    req.session = {token: 'id-token', shopDomain: SHOP_ROW.shop_domain, payload: {sub: person}};
    next();
  });
  const hooks = new Hooks({log});
  app.use('/api/products', apiProductsRouter({config, hooks, log}));
  app.use('/api/changes', apiChangesRouter({config, hooks, log, enqueue: async () => {}}));
  app.use('/api/tools', apiToolsRouter({config, hooks, log}));
  app.use('/api/operations', apiOperationsRouter({config, hooks, log, redis: {get: async () => null}, registerPerson, enqueue: async () => {}}));
  app.use('/api/system', apiSystemRouter({config, auth: {}, log, syncStatus: async () => ({sync: 'idle'}), startFullSync: async () => ({queued: true, jobId: 'j'})}));
  app.use('/api/ext', extRouter({config, log, registry: {routes: [{
    slug: 'diagnostics', method: 'get', path: '/summary', manifest: {slug: 'diagnostics', dev_only: true, core: false},
    handler: async (req, res) => res.json({ok: true}),
  }]}}));
  app.use((error, req, res, _next) => res.status(500).json({error: 'internal_error', message: error.message}));
  const server = app.listen(0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const answer = async (response) => ({status: response.status, body: await response.json()});
  const call = async (method, person, path, body) => answer(await fetch(`${base}${path}`, {
    method,
    headers: {'x-person': person, ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  return {
    server,
    get: (person, path) => call('GET', person, path),
    post: (person, path, body = {}) => call('POST', person, path, body),
  };
}

async function withServer(options, fn) {
  const served = await serve(options);
  try {
    return await fn(served);
  } finally {
    await new Promise((resolve) => served.server.close(resolve));
  }
}

// What each person gets on `path`: {person: status or 'status reason'}.
async function statuses(served, method, path, people, body) {
  const out = {};
  for (const person of people) {
    const {status, body: answer} = method === 'GET' ? await served.get(person, path) : await served.post(person, path, body);
    out[person] = status === 403 ? `403 ${answer.reason}` : status;
  }
  return out;
}

test.before(async () => {
  try {
    await getPool(enforce, 'default').raw('SELECT 1');
    reachable = true;
  } catch {
    reachable = false;
  }
  if (!reachable) return;
  await getPool(enforce, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`);
  await provisionShopDatabase(enforce, SHOP_ID, {log});
  // Its row in the tests' sbe_core: edits and operations reserve points (stage 7, step 3).
  await coreShop(enforce, SHOP_ROW);
  await writeCatalogue();
  await setPeople();
});

test.beforeEach(async () => {
  if (!reachable) return;
  await repo().raw('operation_draft_items').del();
  await repo().raw('operation_drafts').del();
  await repo().raw('changes').del();
  await repo().raw('batches').del();
  await clearShopPoints(enforce, SHOP_ID);
  await setPeople();
  await setSettings(null);
});

test.after(async () => {
  if (reachable) await getPool(enforce, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`).catch(() => {});
  await closeRedis();
  await closePools();
});

const EVERYONE = ['owner', 'writer', 'reader', 'nobody', 'ghost'];

test('before the owner\'s settings: the table, the bar, the history and the previews - by the Shopify permissions; a person never registered - in words', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async (served) => {
    // Nobody has no products in Shopify at all: Shopify's permissions refuse
    // (Q-061, D-117 item 6).
    const reading = {owner: 200, writer: 200, reader: 200, nobody: '403 shopify_scope', ghost: '403 not_registered'};
    assert.deepEqual(await statuses(served, 'GET', '/api/products', EVERYONE), reading);
    assert.deepEqual(await statuses(served, 'GET', '/api/products/701/variants', EVERYONE), reading);
    assert.deepEqual(await statuses(served, 'GET', '/api/operations/active', EVERYONE), reading);
    assert.deepEqual(await statuses(served, 'GET', '/api/operations', EVERYONE), reading);
    assert.deepEqual(await statuses(served, 'GET', '/api/changes/status?ids=1', EVERYONE), reading);
    assert.deepEqual(await statuses(served, 'GET', '/api/system/sync', EVERYONE), reading);
    // The preview is reading: the draft is made, nothing written.
    const preview = {field: 'price', action: 'increase_percent', params: {percent: '10'}, selection: {kind: 'search', search: ''}};
    assert.deepEqual(await statuses(served, 'POST', '/api/operations/preview', EVERYONE, preview), reading);
    // A request with no person is nobody, never the system.
    assert.deepEqual(await statuses(served, 'GET', '/api/products', ['']), {'': '403 not_registered'});
  });
});

test('before the settings (Q-057, D-121): what Shopify lets each person change, by the probes - an editor writes, a "View only" role does not; titles and prices each by its own probe', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async (served) => {
    const people = ['owner', 'writer', 'titler', 'viewer', 'reader', 'nobody', 'ghost'];
    // Through the guard, the field's probe, and then the route answers for
    // itself: no draft 999, no such variant or product - 404.
    const confirming = {owner: 404, writer: 404, titler: 404, viewer: '403 shopify_scope', reader: '403 shopify_scope', nobody: '403 shopify_scope', ghost: '403 not_registered'};
    assert.deepEqual(await statuses(served, 'POST', '/api/operations/drafts/999/confirm', people, {count: 1}), confirming);
    assert.deepEqual(await statuses(served, 'POST', '/api/operations/rollback/drafts/999/confirm', people, {count: 1}), confirming);
    const price = {entity: 'variant', entityId: 999999, field: 'price', oldValue: '1.00', newValue: '2.00'};
    const title = {entity: 'product', entityId: 999999, field: 'title', oldValue: 'A', newValue: 'B'};
    assert.deepEqual(await statuses(served, 'POST', '/api/changes', people, price), {...confirming, titler: '403 shopify_prices'});
    assert.deepEqual(await statuses(served, 'POST', '/api/changes', people, title), confirming);
    // A mass operation on prices: the titler previews it, and does not start it.
    const preview = {field: 'price', action: 'increase_percent', params: {percent: '10'}, selection: {kind: 'search', search: ''}};
    const draft = (await served.post('titler', '/api/operations/preview', preview)).body.draft;
    const refused = await served.post('titler', `/api/operations/drafts/${draft.id}/confirm`, {count: draft.totals.productsChanging});
    assert.deepEqual([refused.status, refused.body.reason], [403, 'shopify_prices']);
  });
  assert.equal((await repo().raw('batches').count({n: '*'}).first()).n, 0, 'nothing started');
});

// D-121: writing a field again - an overwrite of a conflict, a retry of a
// failure - is writing it: its probe decides, as on the first edit. The
// titler may change titles in Shopify, not prices.
test('overwrite and retry: writing a price again needs Shopify to let the person change prices - the titler is refused, the writer is not', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const changes = repo().changes;
  const settle = async (id) => repo().batches.settle((await changes.byId(id)).batch_id);
  await withServer({}, async (served) => {
    const price = {entity: 'variant', entityId: 7011, field: 'price', oldValue: '10.00', newValue: '12.00'};
    const conflict = (await served.post('writer', '/api/changes', price)).body.change.id;
    assert.equal(await changes.markSending(conflict), true);
    assert.equal(await changes.markConflict(conflict, '11.00'), true);
    await settle(conflict);
    const overwrite = await served.post('titler', `/api/changes/${conflict}/resolve`, {action: 'overwrite'});
    assert.deepEqual([overwrite.status, overwrite.body.reason], [403, 'shopify_prices']);
    const overwritten = await served.post('writer', `/api/changes/${conflict}/resolve`, {action: 'overwrite'});
    assert.equal(overwritten.status, 201, JSON.stringify(overwritten.body));

    const failed = overwritten.body.change.id;
    assert.equal(await changes.markSending(failed), true);
    assert.equal(await changes.markFailed(failed, 'Shopify refused it'), true);
    await settle(failed);
    const retry = await served.post('titler', `/api/changes/${failed}/resolve`, {action: 'retry'});
    assert.deepEqual([retry.status, retry.body.reason], [403, 'shopify_prices']);
    const retried = await served.post('writer', `/api/changes/${failed}/resolve`, {action: 'retry'});
    assert.equal(retried.status, 201, JSON.stringify(retried.body));
  });
  assert.equal(Number((await repo().raw('batches').where({actor: 'titler'}).count({n: '*'}).first()).n), 0, 'nothing written by the titler');
});

test('a stop and "Continue the queue": the write level of the operation\'s own tool - an edit\'s or a rollback\'s', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const edit = await operationOf(CORE_TOOLS.BULK_EDIT);
  const rollback = await operationOf(CORE_TOOLS.BULK_ROLLBACK);
  await setSettings({writer: {tools: {[CORE_TOOLS.BULK_EDIT]: 'read+write'}}, reader: {tools: {[CORE_TOOLS.BULK_ROLLBACK]: 'read+write'}}});
  await repo().people.saveExchange('reader', {scope: 'write_products', probes: YES});
  await withServer({}, async (served) => {
    // Allowed: the operation is over - 409 not_active, not_held.
    assert.deepEqual(await statuses(served, 'POST', `/api/operations/${edit}/stop`, ['owner', 'writer', 'reader']), {owner: 409, writer: 409, reader: '403 no_right'});
    assert.deepEqual(await statuses(served, 'POST', `/api/operations/${rollback}/stop`, ['owner', 'writer', 'reader']), {owner: 409, writer: '403 no_right', reader: 409});
    assert.deepEqual(await statuses(served, 'POST', '/api/operations/queue/continue', ['writer', 'reader'], {operationId: edit}), {writer: 409, reader: '403 no_right'});
    assert.deepEqual(await statuses(served, 'POST', '/api/operations/queue/continue', ['writer', 'reader'], {operationId: rollback}), {writer: '403 no_right', reader: 409});
    // Not one of ours: as before the guard - 404 for :id, 400 for a body.
    assert.equal((await served.post('owner', '/api/operations/123456/stop')).status, 404);
    assert.equal((await served.post('owner', '/api/operations/queue/continue', {operationId: 'x'})).status, 400);
  });
});

test('after the owner\'s settings: a new person - nothing; the main checkbox - everything; rows - as given; Shopify\'s cap stays', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await setSettings({
    writer: {allowAll: true},
    reader: {allowAll: true},
    nobody: {tools: {[CORE_TOOLS.VIEW]: 'read'}},
  });
  await repo().people.saveExchange('fresh', {scope: 'write_products', probes: YES});
  await withServer({}, async (served) => {
    const people = ['owner', 'writer', 'reader', 'nobody', 'fresh'];
    // Nobody's row of catalog.view does not open the catalogue: no products in
    // Shopify at all (Q-061, D-117 item 6).
    assert.deepEqual(await statuses(served, 'GET', '/api/products', people), {owner: 200, writer: 200, reader: 200, nobody: '403 shopify_scope', fresh: '403 no_right'});
    // The bar: a tool of the catalogue at read - catalog.view is one.
    assert.deepEqual(await statuses(served, 'GET', '/api/operations/active', people), {owner: 200, writer: 200, reader: 200, nobody: '403 shopify_scope', fresh: '403 no_right'});
    assert.deepEqual(await statuses(served, 'POST', '/api/operations/preview', people, {field: 'price', action: 'increase_percent', params: {percent: '10'}, selection: {kind: 'search', search: ''}}), {
      owner: 200, writer: 200, reader: 200, nobody: '403 shopify_scope', fresh: '403 no_right',
    });
    // The main checkbox does not lift the cap (Q-056): the reader has only
    // read_products in Shopify.
    assert.deepEqual(await statuses(served, 'POST', '/api/operations/drafts/999/confirm', people, {count: 1}), {
      owner: 404, writer: 404, reader: '403 shopify_scope', nobody: '403 shopify_scope', fresh: '403 no_right',
    });
  });
});

test('the table: one who may only view sees the mirror\'s values, not the edits of its cells (catalog.edit.inline at read)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // The reader (read_products in Shopify) may only view; the writer may view
  // and read the edits.
  await setSettings({
    owner: {},
    reader: {tools: {[CORE_TOOLS.VIEW]: 'read'}},
    writer: {tools: {[CORE_TOOLS.VIEW]: 'read', [CORE_TOOLS.INLINE_EDIT]: 'read'}},
  });
  await withServer({}, async (served) => {
    // An edit of the price, open in the journal: nothing takes its write job
    // here, so it stays pending.
    const made = await served.post('owner', '/api/changes', {entity: 'variant', entityId: 7011, field: 'price', oldValue: '10.00', newValue: '12.00'});
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const viewer = await served.get('reader', '/api/products');
    const editsReader = await served.get('writer', '/api/products');
    assert.equal(viewer.status, 200);
    assert.equal(editsReader.status, 200);
    assert.deepEqual(viewer.body.rows.map((row) => row.edits), [{}]);
    assert.equal(viewer.body.rows[0].price, '10.00');
    assert.deepEqual(Object.keys(editsReader.body.rows[0].edits), ['price'], 'one who may read the edits sees them');
    // The variants of the sidebar the same way.
    assert.deepEqual((await served.get('reader', '/api/products/701/variants')).body.variants.map((variant) => variant.edits), [{}]);
    assert.deepEqual(Object.keys((await served.get('writer', '/api/products/701/variants')).body.variants[0].edits), ['price']);
  });
});

test('GET /api/tools: each tool with what the person may do, by their rights', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async (served) => {
    const access = async (person) => Object.fromEntries((await served.get(person, '/api/tools')).body.tools.map((tool) => [tool.id, tool.access]));
    assert.deepEqual((await access('reader'))[CORE_TOOLS.BULK_EDIT], {read: true, 'read+write': false});
    assert.deepEqual((await access('writer'))[CORE_TOOLS.BULK_EDIT], {read: true, 'read+write': true}, 'before the settings - as Shopify lets them (D-121)');
    assert.deepEqual((await access('viewer'))[CORE_TOOLS.BULK_EDIT], {read: true, 'read+write': false}, 'a "View only" role - to look only');
    assert.deepEqual((await access('ghost'))[CORE_TOOLS.VIEW], {read: false, 'read+write': false});
    assert.deepEqual((await access('owner'))[CORE_TOOLS.VIEW], {read: true, 'read+write': false}, 'catalog.view has no write level');
    // Everything at once (D-123 item 3) - what the menu shows Diagnostics by:
    // the owner only, before the settings.
    const all = async (person) => (await served.get(person, '/api/tools')).body.all;
    assert.deepEqual([await all('owner'), await all('writer'), await all('viewer'), await all('ghost')], [true, false, false, false]);
    // The fields (D-121): what each may write, and why not.
    const fields = async (person) => (await served.get(person, '/api/tools')).body.fields;
    // Stage 9: the status, the vendor, the type - their probe not yet
    // confirmed by an experiment (M9-2): no person but the owner.
    const unprobed = {status: {write: false, why: 'shopify_unprobed'}, vendor: {write: false, why: 'shopify_unprobed'}, product_type: {write: false, why: 'shopify_unprobed'}, tags: {write: false, why: 'shopify_unprobed'}};
    // Step 2: the SKU and the barcode - the probe of inventory, not confirmed.
    const variantUnprobed = {sku: {write: false, why: 'shopify_unprobed'}, barcode: {write: false, why: 'shopify_unprobed'}, compare_at_price: {write: false, why: 'shopify_unprobed'}};
    assert.deepEqual(await fields('titler'), {title: {write: true, why: null}, ...unprobed, ...variantUnprobed, price: {write: false, why: 'shopify_prices'}});
    assert.deepEqual(await fields('writer'), {title: {write: true, why: null}, ...unprobed, ...variantUnprobed, price: {write: true, why: null}});
    assert.deepEqual(await fields('viewer'), {title: {write: false, why: 'shopify_products'}, ...unprobed, ...variantUnprobed, price: {write: false, why: 'shopify_prices'}});
  });
  // After the owner's settings: the settings, which the probes only narrow.
  await setSettings({writer: {tools: {[CORE_TOOLS.BULK_EDIT]: 'read+write'}}, viewer: {tools: {[CORE_TOOLS.BULK_EDIT]: 'read+write'}}});
  await withServer({}, async (served) => {
    const bulk = async (person) => (await served.get(person, '/api/tools')).body.tools.find((tool) => tool.id === CORE_TOOLS.BULK_EDIT).access;
    assert.deepEqual(await bulk('writer'), {read: true, 'read+write': true}, 'given by the owner');
    assert.deepEqual(await bulk('viewer'), {read: true, 'read+write': false}, 'given by the owner, but Shopify does not let them');
  });
});

test('Diagnostics in development: everything - the owner, or the main checkbox in force; the routes of a dev-only extension the same', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({config: devEnforce}, async (served) => {
    assert.deepEqual(await statuses(served, 'POST', '/api/system/sync', ['owner', 'writer', 'ghost']), {owner: 202, writer: '403 no_right', ghost: '403 not_registered'});
    assert.deepEqual(await statuses(served, 'GET', '/api/ext/diagnostics/summary', ['owner', 'writer']), {owner: 200, writer: '403 no_right'});
  });
  // The main checkbox, in force once the owner saved the settings.
  await setSettings({writer: {allowAll: true}});
  await withServer({config: devEnforce}, async (served) => {
    assert.deepEqual(await statuses(served, 'POST', '/api/system/sync', ['writer', 'reader']), {writer: 202, reader: '403 no_right'});
    assert.deepEqual(await statuses(served, 'GET', '/api/ext/diagnostics/summary', ['writer', 'reader']), {writer: 200, reader: '403 no_right'});
  });
});

test('the confirmation asks again after the person is exchanged anew (D-115 item 3): Shopify cut the right - no operation; Shopify did not answer - the rights last saved', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const preview = {field: 'price', action: 'increase_percent', params: {percent: '10'}, selection: {kind: 'search', search: ''}};
  // The writer writes by the owner's settings (D-119); what Shopify says on
  // the exchange is the cap over them.
  await setSettings({writer: {tools: {[CORE_TOOLS.BULK_EDIT]: 'read+write'}}});

  // Shopify now says the writer may only read products.
  const cut = async (req) => {
    await req.ctx.repo.people.saveExchange(req.ctx.userId, {scope: 'read_products'});
  };
  await withServer({registerPerson: cut}, async (served) => {
    const draft = (await served.post('writer', '/api/operations/preview', preview)).body.draft;
    const confirmed = await served.post('writer', `/api/operations/drafts/${draft.id}/confirm`, {count: draft.totals.productsChanging});
    assert.equal(confirmed.status, 403);
    assert.deepEqual(confirmed.body, {error: 'forbidden', reason: 'shopify_scope'});
  });
  assert.equal((await repo().raw('batches').count({n: '*'}).first()).n, 0, 'no operation');

  // Shopify refused the exchange - 400, 401, 403: a refusal, not a failure;
  // no operation (D-117 item 1). The 02.10 live check went the other way.
  await repo().people.saveExchange('writer', {scope: 'write_products'});
  for (const status of [400, 401, 403]) {
    const refused = async () => ({exchanged: false, reason: 'exchange_refused', status});
    await withServer({registerPerson: refused}, async (served) => {
      const draft = (await served.post('writer', '/api/operations/preview', preview)).body.draft;
      const confirmed = await served.post('writer', `/api/operations/drafts/${draft.id}/confirm`, {count: draft.totals.productsChanging});
      assert.equal(confirmed.status, 403, String(status));
      assert.deepEqual(confirmed.body, {error: 'forbidden', reason: 'shopify_refused'});
    });
  }
  assert.equal((await repo().raw('batches').count({n: '*'}).first()).n, 0, 'no operation');

  // Shopify not available - no answer, 5xx, 429: the saved write_products
  // stands. Our own failure of the registration - the same.
  const unavailable = [
    async () => ({exchanged: false, reason: 'exchange_failed', status: 503}),
    async () => ({exchanged: false, reason: 'exchange_failed', status: null}),
    async () => {
      throw new Error('Redis is down');
    },
  ];
  for (const down of unavailable) {
    await repo().raw('changes').del();
    await repo().raw('batches').del();
    await withServer({registerPerson: down}, async (served) => {
      const draft = (await served.post('writer', '/api/operations/preview', preview)).body.draft;
      const confirmed = await served.post('writer', `/api/operations/drafts/${draft.id}/confirm`, {count: draft.totals.productsChanging});
      assert.equal(confirmed.status, 200);
      assert.equal(confirmed.body.confirmed, true);
    });
  }

  // The same through the real registrar, before Shopify's own answers.
  const shopifyAnswers = (code) => personRegistrar({
    config: enforce,
    auth: asAuth({exchangeOnline: async () => {
      throw Object.assign(new Error(`HTTP ${code}`), {name: 'HttpResponseError', response: {code}});
    }}),
    redis: getProducerClient(enforce),
    log,
  });
  for (const [code, status] of [[401, 403], [403, 403], [429, 200], [502, 200]]) {
    await repo().raw('changes').del();
    await repo().raw('batches').del();
    await withServer({registerPerson: shopifyAnswers(code)}, async (served) => {
      const draft = (await served.post('writer', '/api/operations/preview', preview)).body.draft;
      const confirmed = await served.post('writer', `/api/operations/drafts/${draft.id}/confirm`, {count: draft.totals.productsChanging});
      assert.equal(confirmed.status, status, `Shopify answered ${code}`);
      if (status === 403) assert.equal(confirmed.body.reason, 'shopify_refused');
    });
  }
});

test('the test subject of development (D-117 item 2): its own rows, never "not registered", never exchanged; in production the same sub is nobody', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // The real registrar, before a Shopify that refuses everyone: the test
  // subject must never reach it.
  const exchanges = [];
  const auth = asAuth({exchangeOnline: async () => {
    exchanges.push(1);
    throw Object.assign(new Error('HTTP 400'), {name: 'HttpResponseError', response: {code: 400}});
  }});
  const registerPerson = personRegistrar({config: devEnforce, auth, redis: getProducerClient(devEnforce), log});
  // No rows: nothing, as a person without rights - not as one never registered.
  await withServer({config: devEnforce, registerPerson}, async (served) => {
    assert.deepEqual(await statuses(served, 'GET', '/api/products', ['perf-script']), {'perf-script': '403 no_right'});
  });
  // The main checkbox for it - before the owner's settings too.
  await repo().raw('access_subjects').insert({subject_kind: 'test', subject_id: 'perf-script', allow_all: 1, updated_by: 'script'});
  await withServer({config: devEnforce, registerPerson}, async (served) => {
    assert.deepEqual(await statuses(served, 'GET', '/api/products', ['perf-script']), {'perf-script': 200});
    assert.deepEqual(await statuses(served, 'POST', '/api/system/sync', ['perf-script']), {'perf-script': 202}, 'Diagnostics');
    const preview = (await served.post('perf-script', '/api/operations/preview', {field: 'price', action: 'increase_percent', params: {percent: '10'}, selection: {kind: 'search', search: ''}})).body.draft;
    const confirmed = await served.post('perf-script', `/api/operations/drafts/${preview.id}/confirm`, {count: preview.totals.productsChanging});
    assert.equal(confirmed.status, 200, 'not through the branch of Shopify\'s answer at all');
    // Who started it: said as the test subject (D-117 item 2).
    assert.deepEqual(confirmed.body.operation.actorLabel, {kind: 'test', text: 'perf-script'});
  });
  assert.equal(exchanges.length, 0, 'Shopify was never asked about it');
  assert.equal(await repo().people.byId('perf-script'), null, 'and it is no person');
  // Production: the same sub is a person Shopify never registered.
  const production = testConfig({ACCESS_RIGHTS: 'enforce', NODE_ENV: 'production'});
  await withServer({config: production}, async (served) => {
    assert.deepEqual(await statuses(served, 'GET', '/api/products', ['perf-script']), {'perf-script': '403 not_registered'});
  });
  await repo().raw('access_subjects').where({subject_kind: 'test'}).del();
});

test('the bar, the details and the history say who started an operation (D-116 item 1) - the name, else the verified address, else the id - and why the worker stopped one', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await repo().people.saveExchange('writer', {firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', scope: 'write_products'});
  await repo().people.saveExchange('reader', {email: 'grace@example.com', scope: 'read_products'});
  const byName = await operationOf(CORE_TOOLS.BULK_EDIT, 'cancelled');
  await repo().raw('batches').where({id: byName}).update({stop_reason: 'shopify_scope'});
  const byAddress = await operationOf(CORE_TOOLS.BULK_EDIT, 'done', 'reader');
  const byStranger = await operationOf(CORE_TOOLS.BULK_EDIT, 'done', 'stranger');
  await withServer({}, async (served) => {
    const one = async (id) => (await served.get('owner', `/api/operations/${id}`)).body.operation;
    const stopped = await one(byName);
    assert.deepEqual(stopped.actorLabel, {kind: 'name', text: 'Ada Lovelace'});
    assert.equal(stopped.stopReason, 'shopify_scope');
    assert.deepEqual((await one(byAddress)).actorLabel, {kind: 'email', text: 'grace@example.com'});
    assert.deepEqual((await one(byStranger)).actorLabel, {kind: 'id', text: 'stranger'});
    assert.equal((await one(byAddress)).stopReason, null);
    const history = (await served.get('reader', '/api/operations')).body.rows;
    assert.deepEqual(history.map((row) => row.actorLabel.kind), ['id', 'email', 'name']);
    // Only what a label needs leaves the server: no scope, no times.
    assert.equal(JSON.stringify(history).includes('write_products'), false);
  });
});

test('open - the emergency rollback: everyone everything, as before stage 6', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const open = testConfig({ACCESS_RIGHTS: 'open'});
  await withServer({config: open}, async (served) => {
    assert.deepEqual(await statuses(served, 'GET', '/api/products', ['nobody', 'ghost']), {nobody: 200, ghost: 200});
    assert.deepEqual(await statuses(served, 'POST', '/api/operations/drafts/999/confirm', ['nobody'], {count: 1}), {nobody: 404});
  });
});
