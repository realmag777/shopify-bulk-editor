// /api/access - the tool access.manage (stage 6, step 4; D-114, D-117 item 7)
// against the real MariaDB, in enforce: what the page is told - whether the
// owner's settings are in force (Q-057), the people with their settings, what
// each may do now and where Shopify caps it - and the rules of a save: the
// first one the owner's, nobody the owner's rights, nobody but the owner their
// own, nobody more than they may use (Q-058), each change in the journal.
//
// Shop id 969, database sbe_t_969, dropped afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import express from 'express';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createTenantContext, ACCESS_CONFIGURED} from '../src/core/db/tenant.js';
import {Hooks} from '../src/core/hooks.js';
import {closeRedis} from '../src/core/redis.js';
import {CORE_TOOLS} from '../src/core/tools/registry.js';
import {apiAccessRouter} from '../src/http/routes/api-access.js';
import {testConfig, silentLog} from './helpers/env.js';
import {shopRow} from './helpers/shop.js';

const enforce = testConfig({ACCESS_RIGHTS: 'enforce'});
const devEnforce = testConfig({ACCESS_RIGHTS: 'enforce', NODE_ENV: 'development'});
const log = silentLog();
const SHOP_ID = 969;
const DB = buildTenantDbName(enforce, SHOP_ID);
const SHOP_ROW = shopRow({id: SHOP_ID, shop_domain: 'access-api-test.myshopify.com'});
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

let reachable = false;
const repo = () => createTenantContext(enforce, SHOP_ROW, {userId: 'owner', log}).repo;
const {VIEW, INLINE_EDIT, BULK_EDIT, BULK_ROLLBACK, ACCESS, INBOX, CHECKS} = CORE_TOOLS;

async function setPeople() {
  const r = repo();
  await r.raw('people').del();
  // `probes` (D-121): the writer's role edits titles and prices; the viewer's
  // nothing - "View only", which Shopify sends write_products all the same.
  await r.people.saveExchange('owner', {accountOwner: true, firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', scope: 'write_products', probes: {products: true, prices: true}});
  await r.people.saveExchange('writer', {firstName: 'Grace', lastName: 'Hopper', scope: 'write_products', probes: {products: true, prices: true}});
  await r.people.saveExchange('viewer', {firstName: 'Vera', lastName: 'Viewer', scope: 'write_products', probes: {products: false, prices: false}});
  await r.people.saveExchange('reader', {email: 'reader@example.com', scope: 'read_products', probes: {products: false, prices: false}});
  await r.people.saveExchange('nobody', {scope: ''});
}

async function reset() {
  const r = repo();
  await r.raw('access_changes').del();
  await r.raw('access_rights').del();
  await r.raw('access_subjects').del();
  await r.raw('options').where({option_key: ACCESS_CONFIGURED}).del();
  await setPeople();
}

async function serve({config = enforce} = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const userId = req.get('x-person') || null;
    req.ctx = createTenantContext(config, SHOP_ROW, {userId, testSubject: Boolean(config.isDevelopment && userId === 'perf-script'), log});
    next();
  });
  app.use('/api/access', apiAccessRouter({config, hooks: new Hooks({log}), log}));
  app.use((error, req, res, _next) => res.status(500).json({error: 'internal_error', message: error.message}));
  const server = app.listen(0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/access`;
  const call = async (method, person, path = '', body) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {'x-person': person, ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {status: response.status, body: await response.json()};
  };
  return {server, get: (person, path) => call('GET', person, path), put: (person, body) => call('PUT', person, '', body)};
}

async function withServer(options, fn) {
  const served = await serve(options);
  try {
    return await fn(served);
  } finally {
    await new Promise((resolve) => served.server.close(resolve));
  }
}

const settings = (userId, tools, allowAll = false) => ({userId, allowAll, tools});
const personOf = (state, userId) => state.people.find((one) => one.userId === userId);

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
});

test.beforeEach(async () => {
  if (reachable) await reset();
});

test.after(async () => {
  if (reachable) await getPool(enforce, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`).catch(() => {});
  await closeRedis();
  await closePools();
});

test('before the owner\'s settings (Q-057, D-121): the page is the owner\'s; it shows everyone who came, with what each may do now - as Shopify lets them, by the probes', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await withServer({}, async (served) => {
    assert.equal((await served.get('writer')).status, 403, 'access.manage is the owner\'s alone till then');
    assert.equal((await served.get('ghost')).body.reason, 'not_registered');
    const {status, body} = await served.get('owner');
    assert.equal(status, 200);
    assert.equal(body.configured, null);
    assert.deepEqual(body.me.owner, true);
    assert.equal(body.me.levels[BULK_EDIT], 'read+write');
    assert.deepEqual(body.tools.map((tool) => tool.id), [VIEW, INLINE_EDIT, BULK_EDIT, BULK_ROLLBACK, ACCESS, INBOX, CHECKS]);
    assert.deepEqual(body.people.map((one) => one.userId).sort(), ['nobody', 'owner', 'reader', 'viewer', 'writer']);

    const writer = personOf(body, 'writer');
    assert.deepEqual(writer.label, {kind: 'name', text: 'Grace Hopper'});
    assert.equal(writer.emailVerified, false, 'no address kept: not verified');
    // Shopify lets the writer's own token change titles and prices (D-121).
    assert.deepEqual(writer.effective, {[VIEW]: 'read', [INLINE_EDIT]: 'read+write', [BULK_EDIT]: 'read+write', [BULK_ROLLBACK]: 'read+write', [ACCESS]: null, [INBOX]: null, [CHECKS]: 'read'});
    // Stage 9, step 2: the probe of inventory - not probed for this person.
    assert.deepEqual({...writer.shopify, probedAt: Boolean(writer.shopify.probedAt)}, {products: 'read+write', titles: true, prices: true, inventory: null, probedAt: true});
    assert.deepEqual(writer.cappedByShopify, []);
    // A "View only" role: write_products all the same (S-87), the probes say
    // no - to look and preview only, and the page says Shopify is why.
    const viewer = personOf(body, 'viewer');
    assert.deepEqual(viewer.effective, {[VIEW]: 'read', [INLINE_EDIT]: 'read', [BULK_EDIT]: 'read', [BULK_ROLLBACK]: 'read', [ACCESS]: null, [INBOX]: null, [CHECKS]: 'read'});
    assert.deepEqual([viewer.shopify.titles, viewer.shopify.prices], [false, false]);
    assert.deepEqual(viewer.cappedByShopify, [INLINE_EDIT, BULK_EDIT, BULK_ROLLBACK]);
    // Not probed yet: null - nothing written until a probe answers.
    assert.deepEqual([personOf(body, 'nobody').shopify.titles, personOf(body, 'nobody').shopify.probedAt], [null, null]);
    const reader = personOf(body, 'reader');
    assert.deepEqual(reader.label, {kind: 'email', text: 'reader@example.com'});
    assert.deepEqual(reader.effective, {[VIEW]: 'read', [INLINE_EDIT]: 'read', [BULK_EDIT]: 'read', [BULK_ROLLBACK]: 'read', [ACCESS]: null, [INBOX]: null, [CHECKS]: 'read'});
    assert.deepEqual(reader.cappedByShopify, [INLINE_EDIT, BULK_EDIT, BULK_ROLLBACK]);
    assert.deepEqual(personOf(body, 'nobody').effective, {[VIEW]: null, [INLINE_EDIT]: null, [BULK_EDIT]: null, [BULK_ROLLBACK]: null, [ACCESS]: null, [INBOX]: null, [CHECKS]: null});
    const owner = personOf(body, 'owner');
    assert.equal(owner.owner, true);
    assert.equal(owner.me, true);
    assert.ok(owner.lastSeenAt && owner.firstSeenAt);

    // Titles but not prices - "Create and edit" without "Edit price": each
    // probe's answer in its own place. The tools that write - at read+write;
    // which field, the check by field says.
    await repo().people.saveExchange('titler', {scope: 'write_products', probes: {products: true, prices: false}});
    const titler = personOf((await served.get('owner')).body, 'titler');
    assert.deepEqual([titler.shopify.titles, titler.shopify.prices], [true, false]);
    assert.deepEqual(titler.effective, {[VIEW]: 'read', [INLINE_EDIT]: 'read+write', [BULK_EDIT]: 'read+write', [BULK_ROLLBACK]: 'read+write', [ACCESS]: null, [INBOX]: null, [CHECKS]: 'read'});

    // A second person by the owner's name (07.10, 11:35): each is told apart -
    // the owner by the address, the other by the id.
    await repo().people.saveExchange('twin', {firstName: 'Ada', lastName: 'Lovelace', scope: 'write_products'});
    const twins = (await served.get('owner')).body;
    assert.deepEqual(personOf(twins, 'owner').label, {kind: 'name', text: 'Ada Lovelace', also: {kind: 'email', text: 'ada@example.com'}});
    assert.deepEqual(personOf(twins, 'twin').label, {kind: 'name', text: 'Ada Lovelace', also: {kind: 'id', text: 'twin'}});
    assert.deepEqual(personOf(twins, 'writer').label, {kind: 'name', text: 'Grace Hopper'});
  });
});

test('the first save is the owner\'s (Q-057): it keeps everyone\'s current rights as the settings; after it a new person has none', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // The test subject of development may manage access, but not put the settings in force.
  await repo().raw('access_subjects').insert({subject_kind: 'test', subject_id: 'perf-script', allow_all: 1});
  await withServer({config: devEnforce}, async (served) => {
    const refused = await served.put('perf-script', {people: [settings('writer', {[VIEW]: 'read'})]});
    assert.deepEqual([refused.status, refused.body.reason], [403, 'owner_first']);
  });
  await repo().raw('access_subjects').where({subject_kind: 'test'}).del();

  await withServer({}, async (served) => {
    const before = (await served.get('owner')).body;
    const asNow = (userId) => settings(userId, Object.fromEntries(Object.entries(personOf(before, userId).effective).map(([id, level]) => [id, level ?? 'none'])));
    const saved = await served.put('owner', {people: [asNow('writer'), asNow('viewer'), asNow('reader'), asNow('nobody')]});
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.configured.by, 'owner');
    assert.deepEqual(saved.body.configured.byLabel, {kind: 'name', text: 'Ada Lovelace'});
    // Nobody lost or won anything by it.
    for (const userId of ['writer', 'viewer', 'reader', 'nobody']) {
      assert.deepEqual(personOf(saved.body, userId).effective, personOf(before, userId).effective, userId);
    }
    // The inbox is not a tool of the catalogue: before the owner's settings it
    // is the owner's alone, so the first save keeps it none (R-153). The
    // catalogue's checks are one - read, as Shopify lets the person see
    // products (stage 8, step 3).
    assert.deepEqual(personOf(saved.body, 'writer').settings.tools, {[VIEW]: 'read', [INLINE_EDIT]: 'read+write', [BULK_EDIT]: 'read+write', [BULK_ROLLBACK]: 'read+write', [ACCESS]: 'none', [INBOX]: 'none', [CHECKS]: 'read'});

    // The journal: each change, and the settings put in force.
    const journal = (await served.get('owner', '/changes')).body;
    assert.equal(journal.rows[0].what, 'configured');
    assert.deepEqual(journal.rows[0].by, {kind: 'name', text: 'Ada Lovelace'});
    assert.equal(journal.total, 1 + 5 + 5 + 5, 'writer 5 tools - the checks among them - viewer 5, reader 5, the save itself');
    const one = journal.rows.find((row) => row.subject?.text === 'Grace Hopper' && row.tool?.id === BULK_EDIT);
    assert.deepEqual([one.before, one.after, one.tool.title], ['none', 'read+write', 'Bulk edit']);

    // After the save the probes only narrow: writing given to the viewer is
    // not theirs while Shopify does not let them.
    const given = await served.put('owner', {people: [settings('viewer', {[BULK_EDIT]: 'read+write'})]});
    assert.equal(personOf(given.body, 'viewer').settings.tools[BULK_EDIT], 'read+write');
    assert.equal(personOf(given.body, 'viewer').effective[BULK_EDIT], 'read');
    assert.ok(personOf(given.body, 'viewer').cappedByShopify.includes(BULK_EDIT));

    // A new person, after the settings: none.
    await repo().people.saveExchange('fresh', {scope: 'write_products'});
    assert.deepEqual(Object.values(personOf((await served.get('owner')).body, 'fresh').effective), [null, null, null, null, null, null, null]);
  });
});

test('the rules of a save (Q-058): not the owner\'s rights, not one\'s own, not more than one may use; a bad person or level is refused; nothing half-saved', async (t) => {
  if (!reachable) return t.skip(SKIP);
  // In force; the writer manages access and may read the mass operation only.
  await repo().options.set(ACCESS_CONFIGURED, {by: 'owner'});
  for (const [toolId, level] of [[ACCESS, 'read+write'], [VIEW, 'read'], [BULK_EDIT, 'read']]) {
    await repo().raw('access_rights').insert({subject_kind: 'person', subject_id: 'writer', tool_id: toolId, level});
  }
  await withServer({}, async (served) => {
    const refusals = [
      [{people: [settings('owner', {[VIEW]: 'none'})]}, 409, 'owner_rights'],
      [{people: [settings('writer', {[VIEW]: 'none'})]}, 409, 'own_rights'],
      [{people: [settings('reader', {[BULK_EDIT]: 'read+write'})]}, 403, 'above_own_level'],
      [{people: [settings('reader', {[INLINE_EDIT]: 'read'})]}, 403, 'above_own_level'],
      [{people: [settings('reader', {}, true)]}, 403, 'above_own_level'],
      [{people: [settings('stranger', {})]}, 400, 'invalid_person'],
      [{people: [settings('reader', {[VIEW]: 'read'}), settings('reader', {[VIEW]: 'none'})]}, 400, 'invalid_person'],
      [{people: [settings('reader', {[VIEW]: 'read+write'})]}, 400, 'invalid_level'],
      [{people: [settings('reader', {'catalog.nowhere': 'read'})]}, 400, 'invalid_level'],
      [{people: [settings('reader', {[VIEW]: 'read'}), settings('owner', {})]}, 409, 'owner_rights'],
      [{people: []}, 400, 'invalid_request'],
    ];
    for (const [body, status, code] of refusals) {
      const answer = await served.put('writer', body);
      assert.equal(answer.status, status, JSON.stringify(body));
      assert.equal(answer.body.reason ?? answer.body.error, code, JSON.stringify(body));
    }
    assert.equal((await repo().raw('access_rights').where({subject_id: 'reader'}).count({n: '*'}).first()).n, 0, 'nothing half-saved');

    // Within one's own: saved, and journaled with who did it.
    const saved = await served.put('writer', {people: [settings('reader', {[VIEW]: 'read', [BULK_EDIT]: 'read'})]});
    assert.equal(saved.status, 200);
    assert.deepEqual(personOf(saved.body, 'reader').settings.tools[BULK_EDIT], 'read');
    const journal = (await served.get('writer', '/changes')).body;
    assert.deepEqual(journal.rows.map((row) => [row.by.text, row.subject.text, row.tool.id, row.after]), [
      ['Grace Hopper', 'reader@example.com', BULK_EDIT, 'read'],
      ['Grace Hopper', 'reader@example.com', VIEW, 'read'],
    ].reverse().reverse());
    // Lowering is not giving: the writer may take back what the reader has.
    assert.equal((await served.put('writer', {people: [settings('reader', {[BULK_EDIT]: 'none'})]})).status, 200);

    // The owner gives anything, the main checkbox too; Shopify's cap is said.
    const owner = await served.put('owner', {people: [settings('reader', {}, true)]});
    assert.equal(owner.status, 200);
    const reader = personOf(owner.body, 'reader');
    assert.equal(reader.settings.allowAll, true);
    assert.equal(reader.effective[BULK_EDIT], 'read', 'read_products in Shopify: not above read');
    assert.ok(reader.cappedByShopify.includes(BULK_EDIT));
  });
});

test('/changes pages through the journal, newest first; a person who may not manage access reads none of it', async (t) => {
  if (!reachable) return t.skip(SKIP);
  await repo().options.set(ACCESS_CONFIGURED, {by: 'owner'});
  const r = repo();
  for (let i = 0; i < 53; i += 1) {
    await r.raw('access_changes').insert({changed_by: 'owner', subject_kind: 'person', subject_id: 'reader', what: 'tool', tool_id: VIEW, level_before: i % 2 ? 'read' : 'none', level_after: i % 2 ? 'none' : 'read'});
  }
  await withServer({}, async (served) => {
    const first = (await served.get('owner', '/changes')).body;
    assert.deepEqual([first.total, first.page, first.perPage, first.rows.length], [53, 1, 50, 50]);
    const second = (await served.get('owner', '/changes?page=2')).body;
    assert.equal(second.rows.length, 3);
    assert.ok(Number(first.rows[0].id) > Number(first.rows[1].id));
    assert.equal((await served.get('owner', '/changes?page=x')).status, 400);
    assert.equal((await served.get('reader', '/changes')).status, 403);
  });
});
