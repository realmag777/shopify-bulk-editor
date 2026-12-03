// Every route under /api goes through the one check of access (stage 5, step
// 1; D-089 §2.5, D-090 item9; PLAN, stage 5 acceptance: "a route that writes
// is not mounted without the check") - and from stage 6, step 3, every route
// that reads as well: a person with no right to a tool must not read through
// it either.
//
// The guard reads the route files, as tests/ui-sources.test.js reads the
// client code: a router.get / post / put / patch / delete whose first handler
// is not a guard - requireTool, requireCatalogTool, requireOperationTool -
// fails the build. The files and the routes left out, and why, are listed
// below - adding one to those lists is a decision, not a fix. Then the
// routers themselves: each route's guard is the right tool at the right
// level. And GET /api/tools lists the registry with what the person may do.

import test from 'node:test';
import assert from 'node:assert/strict';
import {readdir, readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {apiChangesRouter} from '../src/http/routes/api-changes.js';
import {apiToolsRouter} from '../src/http/routes/api-tools.js';
import {apiOperationsRouter} from '../src/http/routes/api-operations.js';
import {apiProductsRouter} from '../src/http/routes/api-products.js';
import {apiSystemRouter} from '../src/http/routes/api-system.js';
import {apiAccessRouter} from '../src/http/routes/api-access.js';
import {apiPointsRouter} from '../src/http/routes/api-points.js';
import {apiEventsRouter} from '../src/http/routes/api-events.js';
import {CORE_TOOLS} from '../src/core/tools/registry.js';
import {ALL_TOOLS} from '../src/core/access/check.js';
import {Hooks} from '../src/core/hooks.js';
import {testConfig, silentLog} from './helpers/env.js';
import {shopContext} from './helpers/plan.js';

const ROUTES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'http', 'routes');

// Route files whose routes are not uses of a tool - with the reason.
const EXEMPT_FILES = new Map([
  ['api-prefs.js', 'a person\'s own layout of the table, not an action on the shop\'s data'],
  ['ext.js', 'extensions\' own routes: those of a development-only extension ask for everything inside the router (stage 6, step 3); another extension\'s tool comes through api.addTool (HOOKS_AND_EXTENSIONS, section 5)'],
  ['webhooks.js', 'not /api: Shopify\'s deliveries, checked by HMAC'],
  ['pages.js', 'pages, not /api'],
  ['root.js', 'the root redirect, not /api'],
]);

// Routes that need no tool - with the reason.
const EXEMPT_ROUTES = new Map([
  ['api-system.js GET /status', 'how the app opens for anyone, and how it installs: no tool before it'],
  ['api-tools.js GET /', 'what the person may do with each tool - asked of anyone, the answer is theirs'],
]);

const ROUTE = /router\.(get|post|put|patch|delete)\(\s*(['"`])((?:(?!\2).)*)\2\s*,\s*([A-Za-z_$][\w$]*(?:\([^)]*\))?)/g;
const GUARD_MAKERS = ['requireTool', 'requireCatalogTool', 'requireOperationTool'];
const GUARDS = new RegExp(String.raw`const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:${GUARD_MAKERS.join('|')})\(`, 'g');

test('every route under /api has a guard of the one check of access as its first handler', async () => {
  const files = (await readdir(ROUTES)).filter((name) => name.endsWith('.js'));
  assert.ok(files.includes('api-changes.js') && files.includes('api-products.js'));
  const unguarded = [];
  const exempted = [];
  let routes = 0;

  for (const name of files) {
    if (EXEMPT_FILES.has(name)) continue;
    const source = await readFile(path.join(ROUTES, name), 'utf8');
    const guards = new Set([...source.matchAll(GUARDS)].map((m) => m[1]));
    for (const [, method, , routePath, first] of source.matchAll(ROUTE)) {
      routes += 1;
      const key = `${name} ${method.toUpperCase()} ${routePath}`;
      if (EXEMPT_ROUTES.has(key)) {
        exempted.push(key);
        continue;
      }
      if (!(GUARD_MAKERS.some((maker) => first.startsWith(`${maker}(`)) || guards.has(first))) unguarded.push(key);
    }
    // A route the pattern cannot read is not let through unread.
    const calls = [...source.matchAll(/router\.(get|post|put|patch|delete)\(/g)].length;
    const read = [...source.matchAll(ROUTE)].length;
    assert.equal(read, calls, `${name}: a route the guard test cannot read`);
  }

  assert.deepEqual(unguarded, []);
  assert.deepEqual(exempted.sort(), [...EXEMPT_ROUTES.keys()].sort(), 'every exempted route is still there');
  assert.ok(routes >= 20, 'the routes were found');
});

function routesOf(router) {
  return router.stack
    .filter((layer) => layer.route)
    .flatMap((layer) => Object.keys(layer.route.methods).map((method) => ({
      method,
      path: layer.route.path,
      guard: layer.route.stack[0]?.handle?.requiresTool ?? null,
    })));
}

const guardsOf = (router) => routesOf(router).map(({method, path: p, guard}) => [method, p, guard && {...guard}]);
const config = testConfig();
const log = silentLog();

test('the edit routes are uses of catalog.edit.inline: making and resolving at read+write, the status poll at read', () => {
  assert.deepEqual(guardsOf(apiChangesRouter({config, hooks: new Hooks(), log, enqueue: async () => {}})), [
    ['post', '/', {toolId: CORE_TOOLS.INLINE_EDIT, level: 'read+write'}],
    ['get', '/status', {toolId: CORE_TOOLS.INLINE_EDIT, level: 'read'}],
    ['post', '/:id/resolve', {toolId: CORE_TOOLS.INLINE_EDIT, level: 'read+write'}],
  ]);
});

test('the table is catalog.view at read (Q-054): the list, the filter bar\'s suggestions and a product\'s variants', () => {
  assert.deepEqual(guardsOf(apiProductsRouter({config, hooks: new Hooks(), log})), [
    ['get', '/', {toolId: CORE_TOOLS.VIEW, level: 'read'}],
    ['get', '/filter-values', {toolId: CORE_TOOLS.VIEW, level: 'read'}],
    ['get', '/:id/variants', {toolId: CORE_TOOLS.VIEW, level: 'read'}],
  ]);
});

test('the routes of a mass operation: its preview and draft catalog.bulk.edit, a rollback\'s catalog.bulk.rollback; the bar, the details and the history any tool of the catalogue at read (Q-053); a stop and "Continue the queue" the operation\'s own tool at read+write, by the rights of people only (R-69)', () => {
  const ANY = {toolId: 'catalog.*', level: 'read'};
  const OWN = {toolId: '(operation)', level: 'read+write', plan: false};
  assert.deepEqual(guardsOf(apiOperationsRouter({config, hooks: new Hooks(), log, redis: {get: async () => null}})), [
    ['post', '/preview', {toolId: CORE_TOOLS.BULK_EDIT, level: 'read'}],
    ['get', '/drafts/:id', {toolId: CORE_TOOLS.BULK_EDIT, level: 'read'}],
    ['get', '/drafts/:id/items', {toolId: CORE_TOOLS.BULK_EDIT, level: 'read'}],
    ['post', '/drafts/:id/confirm', {toolId: CORE_TOOLS.BULK_EDIT, level: 'read+write'}],
    // The rollback (step 6): a tool of its own, free (D-101 item5).
    ['post', '/:id/rollback', {toolId: CORE_TOOLS.BULK_ROLLBACK, level: 'read'}],
    ['get', '/rollback/drafts/:id', {toolId: CORE_TOOLS.BULK_ROLLBACK, level: 'read'}],
    ['get', '/rollback/drafts/:id/items', {toolId: CORE_TOOLS.BULK_ROLLBACK, level: 'read'}],
    ['post', '/rollback/drafts/:id/confirm', {toolId: CORE_TOOLS.BULK_ROLLBACK, level: 'read+write'}],
    ['get', '/active', ANY],
    // Continuing the queue lets operations write again: as a stop.
    ['post', '/queue/continue', OWN],
    ['get', '/', ANY],
    ['get', '/:id', ANY],
    ['get', '/:id/items', ANY],
    ['get', '/:id/discrepancies', ANY],
    ['post', '/:id/stop', OWN],
    ['post', '/:id/close', ANY],
  ]);
});

test('the routes of the system: the status needs none, the sync status and the check of the plan are catalog.view; a full sync (D-131, in production too) and the development-only probes ask for everything', () => {
  const system = (cfg) => guardsOf(apiSystemRouter({config: cfg, auth: {}, log}));
  assert.deepEqual(system(testConfig({NODE_ENV: 'production'})), [
    ['get', '/status', null],
    ['post', '/plan/check', {toolId: CORE_TOOLS.VIEW, level: 'read'}],
    ['get', '/sync', {toolId: CORE_TOOLS.VIEW, level: 'read'}],
    ['post', '/sync', {toolId: ALL_TOOLS, level: 'read+write'}],
  ]);
  assert.deepEqual(system(testConfig({NODE_ENV: 'development'})), [
    ['get', '/status', null],
    ['post', '/plan/check', {toolId: CORE_TOOLS.VIEW, level: 'read'}],
    ['get', '/sync', {toolId: CORE_TOOLS.VIEW, level: 'read'}],
    ['post', '/sync', {toolId: ALL_TOOLS, level: 'read+write'}],
    ['post', '/online-probe', {toolId: ALL_TOOLS, level: 'read+write'}],
    ['post', '/refresh-probe', {toolId: ALL_TOOLS, level: 'read+write'}],
  ]);
});

test('the routes of Access are access.manage (stage 6, step 4): the people and the journal at read, a save at read+write', () => {
  assert.deepEqual(guardsOf(apiAccessRouter({config, hooks: new Hooks(), log})), [
    ['get', '/', {toolId: CORE_TOOLS.ACCESS, level: 'read'}],
    ['put', '/', {toolId: CORE_TOOLS.ACCESS, level: 'read+write'}],
    ['get', '/changes', {toolId: CORE_TOOLS.ACCESS, level: 'read'}],
  ]);
});

test('the inbox (stage 8, step 1): seeing and the count - inbox.events at read; a reaction - at read+write (the source\'s right is the handler\'s)', () => {
  assert.deepEqual(guardsOf(apiEventsRouter({config, hooks: new Hooks(), log})), [
    ['get', '/', {toolId: CORE_TOOLS.INBOX, level: 'read'}],
    ['get', '/count', {toolId: CORE_TOOLS.INBOX, level: 'read'}],
    ['post', '/:id/dismiss', {toolId: CORE_TOOLS.INBOX, level: 'read+write'}],
    ['post', '/:id/snooze', {toolId: CORE_TOOLS.INBOX, level: 'read+write'}],
  ]);
});

test('the points (stage 7, step 5): the figures for whoever may read a tool of the catalogue (as the bar, Q-053); the history for the owner or the main checkbox (foundations §3.5); the lab\'s switch - access.manage at read+write', () => {
  assert.deepEqual(guardsOf(apiPointsRouter({config, hooks: new Hooks(), log})), [
    ['get', '/', {toolId: 'catalog.*', level: 'read'}],
    ['get', '/history', {toolId: ALL_TOOLS, level: 'read+write'}],
  ]);
  assert.deepEqual(guardsOf(apiToolsRouter({config, hooks: new Hooks(), log})), [
    ['get', '/', null],
    ['put', '/lab', {toolId: CORE_TOOLS.ACCESS, level: 'read+write'}],
  ]);
});

async function listTools(hooks, ctx) {
  const router = apiToolsRouter({config, hooks, log});
  const layer = router.stack.find((l) => l.route?.path === '/' && l.route.methods.get);
  let body = null;
  const res = {json(value) {
    body = value;
    return this;
  }};
  let failure = null;
  await layer.route.stack[0].handle({ctx}, res, (error) => {
    failure = error;
  });
  if (failure) throw failure;
  return body.tools;
}

test('GET /api/tools: every tool of the shop, with what the person may do - an unavailable one is listed, not hidden (§1.4)', async () => {
  const hooks = new Hooks();
  hooks.addFilter('tools.registry', async (list) => [...list, {
    id: 'catalog.demo.old',
    title: 'Old',
    description: 'A retired tool.',
    stage: 'retired',
    levels: ['read'],
    cost: {points: 0, unit: 'call'},
    writes: 'none',
    preview: 'none',
    reversible: false,
    mcp: false,
    input: {type: 'object'},
    output: {type: 'object'},
    ext: 'demo',
  }]);

  // The rights themselves are tests/access-routes.test.js's; here they are
  // open, as before stage 6.
  const tools = await listTools(hooks, shopContext({userId: '42'}));
  const inline = tools.find((tool) => tool.id === CORE_TOOLS.INLINE_EDIT);
  assert.deepEqual(inline.access, {read: true, 'read+write': true});
  assert.deepEqual(inline.refusal, {read: null, 'read+write': null});
  assert.deepEqual([inline.lab, inline.plans], [null, ['free', 'paid']], 'open on both plans of config/business.json');
  assert.deepEqual(inline.cost, {points: 1, unit: 'product'});
  assert.equal(inline.preview, 'cell');
  assert.equal('input' in inline, false, 'the schemas are the registry\'s business, not the page\'s');
  assert.deepEqual(tools.find((tool) => tool.id === CORE_TOOLS.VIEW).access, {read: true, 'read+write': false});

  const old = tools.find((tool) => tool.id === 'catalog.demo.old');
  assert.deepEqual(old.access, {read: false, 'read+write': false});
});
