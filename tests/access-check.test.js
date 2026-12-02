// The one check of access and the route guard (stage 5, step 1; D-089 §2.5,
// D-090 item 9; stage 6, step 3). The check refuses a tool the registry does
// not have, a level the tool does not offer, a retired tool - and, from stage
// 6, what the subject's rights do not allow (tests/access-rights.test.js). A
// person or an agent whose rights were not read is refused: a caller that
// forgot them must not let everyone through.

import test from 'node:test';
import assert from 'node:assert/strict';

import {checkAccess, subjectOf, personSubject, AccessDeniedError, ALL_TOOLS} from '../src/core/access/check.js';
import {buildToolRegistry, CORE_TOOLS} from '../src/core/tools/registry.js';
import {requireTool} from '../src/http/middleware/access.js';
import {Hooks} from '../src/core/hooks.js';
import {caughtAsync, testConfig} from './helpers/env.js';
import {shopRegistry, shopContext} from './helpers/plan.js';

const person = personSubject('42');
const open = {subject: person, open: true};
const config = testConfig();

function extTool(overrides) {
  return {
    id: 'catalog.demo.tool',
    title: 'Demo',
    description: 'A tool for the test.',
    stage: 'tier',
    levels: ['read'],
    cost: {points: 0, unit: 'call'},
    writes: 'none',
    preview: 'none',
    reversible: false,
    mcp: false,
    input: {type: 'object'},
    output: {type: 'object'},
    ext: 'demo',
    ...overrides,
  };
}

async function registryWith(...tools) {
  const hooks = new Hooks();
  hooks.addFilter('tools.registry', async (list) => [...list, ...tools]);
  return shopRegistry({hooks});
}

test('allowed: a tool of the registry at a level it offers, for rights that allow it', async () => {
  const registry = await shopRegistry();
  for (const level of ['read', 'read+write']) {
    const access = await checkAccess({registry, toolId: CORE_TOOLS.INLINE_EDIT, level, subject: person, rights: open});
    assert.equal(access.tool.id, CORE_TOOLS.INLINE_EDIT);
    assert.equal(access.level, level);
    assert.deepEqual(access.subject, {kind: 'person', id: '42'});
  }
});

test('refused: a tool not in the registry, a level the tool does not offer, a retired tool - each with its code, whatever the rights', async () => {
  const registry = await registryWith(extTool(), extTool({id: 'catalog.demo.old', stage: 'retired'}));
  for (const [toolId, level, code] of [
    ['catalog.nowhere', 'read', 'unknown_tool'],
    ['catalog.demo.tool', 'read+write', 'level_not_offered'],
    ['catalog.demo.old', 'read', 'tool_retired'],
  ]) {
    const error = await caughtAsync(() => checkAccess({registry, toolId, level, subject: person, rights: open}));
    assert.ok(error instanceof AccessDeniedError, toolId);
    assert.equal(error.code, code, toolId);
    assert.equal(error.status, 403);
  }
  // A tool on its way out still works until it is retired (§1.5 item 6).
  const leaving = await registryWith(extTool({stage: 'retiring'}));
  assert.equal((await checkAccess({registry: leaving, toolId: 'catalog.demo.tool', level: 'read'})).tool.stage, 'retiring');
});

test('a person whose rights were not read is refused; the system needs none', async () => {
  const registry = await shopRegistry();
  const error = await caughtAsync(() => checkAccess({registry, toolId: CORE_TOOLS.VIEW, level: 'read', subject: person}));
  assert.equal(error?.code, 'no_rights');
  assert.equal((await checkAccess({registry, toolId: CORE_TOOLS.BULK_EDIT, level: 'read+write'})).subject.kind, 'system');
  // Everything at once, the same way.
  assert.equal((await caughtAsync(() => checkAccess({registry: null, toolId: ALL_TOOLS, level: 'read', subject: person})))?.code, 'no_rights');
  assert.equal((await checkAccess({registry: null, toolId: ALL_TOOLS, level: 'read+write', subject: person, rights: open})).tool, null);
  assert.equal((await caughtAsync(() => checkAccess({registry: null, toolId: ALL_TOOLS, level: 'write', rights: open})))?.code, 'level_not_offered');
});

test('who asks: the person of the session token; a request with none is nobody, never the system; a job of its own is the system', () => {
  assert.deepEqual(subjectOf({userId: '8123'}), {kind: 'person', id: '8123'});
  assert.deepEqual(subjectOf({userId: null}), {kind: 'person', id: null});
  assert.deepEqual(subjectOf(null), {kind: 'person', id: null});
  assert.deepEqual(personSubject(''), {kind: 'system', id: null});
  assert.deepEqual(personSubject(null), {kind: 'system', id: null});
  assert.deepEqual(personSubject(77), {kind: 'person', id: '77'});
});

test('the guard is resolved when it is mounted: a core tool that does not exist or a level that is not one stops the process', () => {
  assert.throws(() => requireTool('catalog.edit.inlin', 'read+write'), /not a core tool/);
  assert.throws(() => requireTool(CORE_TOOLS.INLINE_EDIT, 'write'), /is not a level/);
  const guard = requireTool(CORE_TOOLS.INLINE_EDIT, 'read+write');
  assert.deepEqual({...guard.requiresTool}, {toolId: CORE_TOOLS.INLINE_EDIT, level: 'read+write'});
  assert.deepEqual({...requireTool(ALL_TOOLS, 'read+write').requiresTool}, {toolId: ALL_TOOLS, level: 'read+write'});
});

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

test('the guard: allowed - the route runs with the access on the request; refused - 403 with the reason, nothing else; no shop - 409', async () => {
  const req = {ctx: shopContext({userId: '42'})};
  let passed = null;
  await requireTool(CORE_TOOLS.INLINE_EDIT, 'read+write', {config})(req, response(), (error) => {
    passed = error ?? 'next';
  });
  assert.equal(passed, 'next');
  assert.equal(req.access.tool.id, CORE_TOOLS.INLINE_EDIT);
  assert.deepEqual(req.access.subject, {kind: 'person', id: '42'});
  assert.equal(req.rights.open, true, 'the rights are read once and kept on the request');

  const refusing = requireTool(CORE_TOOLS.INLINE_EDIT, 'read+write', {
    config,
    check: async () => {
      throw new AccessDeniedError('no_right', 'not for this person');
    },
  });
  const res = response();
  let called = false;
  await refusing({ctx: {userId: '7'}}, res, () => {
    called = true;
  });
  assert.equal(called, false, 'the route does not run');
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.body, {error: 'forbidden', reason: 'no_right'});

  // Anything that is not a refusal is an error for the error handler.
  const broken = requireTool(CORE_TOOLS.INLINE_EDIT, 'read', {
    config,
    check: async () => {
      throw new Error('database down');
    },
  });
  let handed = null;
  await broken({ctx: {}}, response(), (error) => {
    handed = error;
  });
  assert.equal(handed?.message, 'database down');

  // The router of /api/system serves a shop not installed yet as well: a
  // guarded route of it says the shop is not ready, as the rest of /api.
  const noShop = response();
  let ran = false;
  await requireTool(CORE_TOOLS.VIEW, 'read', {config})({ctx: null}, noShop, () => {
    ran = true;
  });
  assert.equal(ran, false);
  assert.equal(noShop.statusCode, 409);
  assert.deepEqual(noShop.body, {error: 'shop_not_ready'});
});
