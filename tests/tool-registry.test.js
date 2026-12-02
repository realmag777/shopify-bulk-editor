// The tool registry (stage 5, step 1; D-089 §1, D-090): the core's tools from
// our own file, an extension's through the gated `tools.registry` filter, and
// the rules a description is held to.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  loadCoreTools,
  buildToolRegistry,
  validateTool,
  CORE_TOOLS,
  ACCESS_LEVELS,
} from '../src/core/tools/registry.js';
import {Hooks} from '../src/core/hooks.js';
import {silentLog} from './helpers/env.js';
import {asTenantRepo} from './helpers/fakes.js';

// A description that passes; each test breaks one thing.
function tool(overrides = {}) {
  return {
    id: 'catalog.health.empty_descriptions',
    title: 'Empty descriptions',
    description: 'Finds products whose description is empty.',
    stage: 'lab',
    levels: ['read'],
    cost: {points: 0, unit: 'check'},
    writes: 'none',
    preview: 'none',
    reversible: false,
    mcp: true,
    input: {type: 'object', properties: {}},
    output: {type: 'object', properties: {}},
    ...overrides,
  };
}

test('the core has the edit of a cell, frozen, described by the rules', () => {
  const tools = loadCoreTools();
  const inline = tools.find((t) => t.id === CORE_TOOLS.INLINE_EDIT);
  assert.ok(inline, 'catalog.edit.inline is a core tool');
  assert.deepEqual(validateTool(inline), []);
  assert.deepEqual([...inline.levels], ['read', 'read+write']);
  assert.equal(inline.writes, 'catalog');
  assert.equal(inline.preview, 'cell', 'what is written is seen in the cell before it is');
  assert.deepEqual({...inline.cost}, {points: 1, unit: 'product'}, 'one point per product written (§3.3)');
  assert.equal(inline.ext, null);
  assert.ok(Object.isFrozen(inline) && Object.isFrozen(inline.levels) && Object.isFrozen(inline.input.properties));
  assert.deepEqual([...ACCESS_LEVELS], ['read', 'read+write']);
});

// The acceptance of stage 5, item 12 (D-090 item 9, D-102 item 1): the mass
// operation and its rollback are tools of the registry like the edit of a cell
// - the operation a point a product and rolled back by the journal, the
// rollback free and not rolled back in turn.
test('acceptance 12: the mass operation and its rollback are core tools, described by the rules', () => {
  const tools = loadCoreTools();
  const bulk = tools.find((t) => t.id === CORE_TOOLS.BULK_EDIT);
  const rollback = tools.find((t) => t.id === CORE_TOOLS.BULK_ROLLBACK);
  assert.ok(bulk && rollback, 'both are core tools');
  for (const entry of [bulk, rollback]) {
    assert.deepEqual(validateTool(entry), [], entry.id);
    assert.deepEqual([...entry.levels], ['read', 'read+write']);
    assert.equal(entry.writes, 'catalog');
    assert.equal(entry.preview, 'diff', 'a preview of what changes, confirmed by number');
    assert.ok(Object.isFrozen(entry));
  }
  assert.deepEqual([{...bulk.cost}, bulk.reversible], [{points: 1, unit: 'product'}, 'journal']);
  assert.deepEqual([{...rollback.cost}, rollback.reversible], [{points: 0, unit: 'product'}, false], 'free, and not rolled back in turn');
});

// Stage 6, step 4 (D-114): who may use which tool is a tool too - it writes
// no data of the shop, costs nothing, and is not offered to an agent.
test('the management of access is a core tool: read shows, read+write changes; free, writes nothing of the shop', () => {
  const access = loadCoreTools().find((t) => t.id === CORE_TOOLS.ACCESS);
  assert.ok(access, 'access.manage is a core tool');
  assert.equal(CORE_TOOLS.ACCESS, 'access.manage');
  assert.deepEqual(validateTool(access), []);
  assert.deepEqual([...access.levels], ['read', 'read+write']);
  assert.deepEqual([access.writes, access.preview, access.reversible, access.mcp], ['none', 'none', false, false]);
  assert.deepEqual({...access.cost}, {points: 0, unit: 'change'});
  assert.equal(access.ext, null);
});

test('a description is held to the rules - each break is named', () => {
  assert.deepEqual(validateTool(tool()), []);
  const broken = [
    [{id: 'Catalog.Edit'}, /id must be dotted/],
    [{id: 'catalog'}, /id must be dotted/],
    [{id: `catalog.${'x'.repeat(60)}`}, /at most 64/],
    [{title: ''}, /title is required/],
    [{description: ''}, /description is required/],
    [{stage: 'beta'}, /stage must be one of/],
    [{levels: []}, /levels must be/],
    [{levels: ['read+write']}, /levels must be/],
    [{levels: ['read', 'read']}, /levels must be/],
    [{levels: ['read', 'admin']}, /levels must be/],
    [{cost: {points: -1, unit: 'x'}}, /cost must be/],
    [{cost: {points: 1.5, unit: 'x'}}, /cost must be/],
    [{cost: {points: 1}}, /cost must be/],
    [{writes: 'everything'}, /writes must be one of/],
    [{preview: 'maybe'}, /preview must be one of/],
    [{writes: 'catalog', levels: ['read', 'read+write'], preview: 'none'}, /needs a preview/],
    [{writes: 'catalog', preview: 'diff', levels: ['read']}, /needs the read\+write level/],
    [{reversible: 'magic'}, /reversible must be/],
    [{mcp: 'yes'}, /mcp must be true or false/],
    [{input: {}}, /input must be a schema/],
    [{output: null}, /output must be a schema/],
  ];
  for (const [overrides, problem] of broken) {
    assert.ok(validateTool(tool(overrides)).some((p) => problem.test(p)), JSON.stringify(overrides));
  }
  assert.deepEqual(validateTool(null), ['not an object']);
});

test('an extension\'s tool joins through the filter; a duplicate or a broken one is dropped with a warning', async () => {
  const hooks = new Hooks();
  const log = silentLog();
  hooks.addFilter('tools.registry', async (tools) => [
    ...tools,
    {...tool(), ext: 'health'},
    {...tool({id: CORE_TOOLS.INLINE_EDIT}), ext: 'impostor'},
    {...tool({id: 'catalog.health.broken', stage: 'beta'}), ext: 'health'},
  ]);

  const registry = await buildToolRegistry({hooks, ctx: null, log});

  assert.equal(registry.get('catalog.health.empty_descriptions')?.ext, 'health');
  assert.equal(registry.get(CORE_TOOLS.INLINE_EDIT).ext, null, 'a core tool is not redefined');
  assert.equal(registry.has('catalog.health.broken'), false);
  assert.deepEqual(log.entries.filter((e) => e.level === 'warn').map((e) => e.m), [
    'Tool ignored: id already in the registry',
    'Tool ignored: invalid description',
  ]);
  assert.equal(registry.size, loadCoreTools().length + 1);
});

test('no hooks: the core\'s tools alone', async () => {
  const registry = await buildToolRegistry();
  assert.deepEqual(registry.list().map((t) => t.id), loadCoreTools().map((t) => t.id));
  assert.equal(registry.get('nothing.here'), null);
});

test('api.addTool: the tool is in a shop\'s registry only while the shop has the extension enabled', async () => {
  const {loadExtensions} = await import('../src/core/extensions/loader.js');
  assert.equal(typeof loadExtensions, 'function');
  // The gate is the loader's own (HOOKS_AND_EXTENSIONS, section 3): exercised
  // through a registry built the way loadExtensions builds one.
  const {testConfig} = await import('./helpers/env.js');
  const hooks = new Hooks();
  const registry = await loadExtensionsWithTool({hooks, config: testConfig()});
  const enabled = {repo: asTenantRepo({options: {get: async () => ['toolmaker']}})};
  const disabled = {repo: asTenantRepo({options: {get: async () => []}})};

  assert.equal((await buildToolRegistry({hooks, ctx: enabled})).has('catalog.toolmaker.demo'), true);
  assert.equal((await buildToolRegistry({hooks, ctx: disabled})).has('catalog.toolmaker.demo'), false);
  assert.ok(registry);
});

// A throwaway extension on disk would drag migrations in; the loader's
// createApi is reached through a registry instead.
async function loadExtensionsWithTool({hooks, config}) {
  const loader = await import('../src/core/extensions/loader.js');
  const registry = new loader.ExtensionRegistry({config, log: silentLog(), hooks});
  const api = loader.createApi(registry, {slug: 'toolmaker', name: 'Toolmaker', core: false});
  api.addTool({...tool({id: 'catalog.toolmaker.demo'})});
  return registry;
}
