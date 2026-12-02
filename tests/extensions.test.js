import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {loadExtensions, isEnabledFor, OPTION_ENABLED} from '../src/core/extensions/loader.js';
import {Hooks} from '../src/core/hooks.js';
import {testConfig, silentLog} from './helpers/env.js';
import {ctxShop} from './helpers/shop.js';
import {asTenantRepo} from './helpers/fakes.js';

const dev = testConfig({NODE_ENV: 'development'});
const prod = testConfig({NODE_ENV: 'production'});

// A shop context with just enough of the real shape for the enablement check.
// The shop itself is built by createTenantContext (tests/helpers/shop.js).
function fakeCtx(enabled = []) {
  let stored = enabled;
  return {
    shop: ctxShop(),
    dbName: 'sbe_t_1',
    repo: asTenantRepo({
      options: {
        get: async (key, fallback) => (key === OPTION_ENABLED ? stored : fallback),
        set: async (key, value) => { if (key === OPTION_ENABLED) stored = value; },
      },
    }),
  };
}

// Writes a throwaway extension on disk. The loader imports real files, so the
// test has to give it real files.
async function scaffold(extensions) {
  const dir = await mkdtemp(path.join(tmpdir(), 'sbe-ext-'));

  for (const {slug, manifest, source} of extensions) {
    const extPath = path.join(dir, slug);
    await mkdir(extPath, {recursive: true});
    await writeFile(
      path.join(extPath, 'manifest.json'),
      JSON.stringify({slug, name: slug, version: '0.1.0', ...manifest})
    );
    if (source !== null) {
      await writeFile(path.join(extPath, 'index.js'), source);
    }
  }

  return dir;
}

const REGISTERS_A_FILTER = `
export default {
  register(api) {
    api.addFilter('build', (value) => value + ':touched');
    api.addAction('shop.installed', () => {});
    api.addRoute('get', '/ping', (req, res) => res.json({ok: true}));
    api.addPage('/', 'views/page.html', {label: 'Test page'});
  },
};
`;

test('loads an extension and registers what it asks for', async () => {
  const extDir = await scaffold([
    {slug: 'alpha', manifest: {core: true}, source: REGISTERS_A_FILTER},
  ]);

  const hooks = new Hooks({log: silentLog()});
  const registry = await loadExtensions({config: dev, log: silentLog(), hooks, extDir});

  assert.equal(registry.extensions.length, 1);
  assert.equal(registry.routes.length, 1);
  assert.equal(registry.pages.length, 1);
  assert.equal(registry.loaded[0].slug, 'alpha');
});

// The plugin the loader is modelled on required a process restart for this.
// Here the check happens per invocation, so the answer can change between two
// calls with no restart in between.
test('a callback runs only for a shop that has the extension enabled', async () => {
  const extDir = await scaffold([
    {slug: 'beta', manifest: {core: false}, source: REGISTERS_A_FILTER},
  ]);

  const hooks = new Hooks({log: silentLog()});
  await loadExtensions({config: dev, log: silentLog(), hooks, extDir});

  const off = fakeCtx([]);
  const on = fakeCtx(['beta']);

  assert.equal(await hooks.applyFilters('build', 'x', off), 'x');
  assert.equal(await hooks.applyFilters('build', 'x', on), 'x:touched');
});

test('enabling takes effect without reloading anything', async () => {
  const extDir = await scaffold([
    {slug: 'beta', manifest: {core: false}, source: REGISTERS_A_FILTER},
  ]);

  const hooks = new Hooks({log: silentLog()});
  await loadExtensions({config: dev, log: silentLog(), hooks, extDir});

  // Two separate contexts, as two requests would be. The enablement answer is
  // cached per context, not per process, so the second one sees the new value.
  assert.equal(await hooks.applyFilters('build', 'x', fakeCtx([])), 'x');
  assert.equal(await hooks.applyFilters('build', 'x', fakeCtx(['beta'])), 'x:touched');
});

test('a core extension runs for every shop without being listed', async () => {
  const extDir = await scaffold([
    {slug: 'alpha', manifest: {core: true}, source: REGISTERS_A_FILTER},
  ]);

  const hooks = new Hooks({log: silentLog()});
  await loadExtensions({config: dev, log: silentLog(), hooks, extDir});

  assert.equal(await hooks.applyFilters('build', 'x', fakeCtx([])), 'x:touched');
});

// D-026: dev_only is on for everyone in development.
test('a dev_only extension is enabled for every shop in development', async () => {
  const manifest = {slug: 'diagnostics', dev_only: true, core: false};

  assert.equal(await isEnabledFor(manifest, fakeCtx([]), dev), true);
  assert.equal(await isEnabledFor(manifest, null, dev), true);
});

// ...and not merely disabled in production: not loaded at all.
test('a dev_only extension is not loaded in production', async () => {
  const extDir = await scaffold([
    {slug: 'diagnostics', manifest: {dev_only: true}, source: REGISTERS_A_FILTER},
  ]);

  const hooks = new Hooks({log: silentLog()});
  const registry = await loadExtensions({config: prod, log: silentLog(), hooks, extDir});

  assert.equal(registry.extensions.length, 0);
  assert.equal(await hooks.applyFilters('build', 'x', fakeCtx(['diagnostics'])), 'x');
});

// A stale options row must not resurrect a dev_only extension in production.
test('a dev_only extension stays off in production even if options list it', async () => {
  const manifest = {slug: 'diagnostics', dev_only: true};
  assert.equal(await isEnabledFor(manifest, fakeCtx(['diagnostics']), prod), false);
});

// Without a shop in hand we cannot know what is enabled, so only what is on for
// everyone may run. Page rendering is the case that matters.
test('with no context only implicitly enabled extensions run', async () => {
  assert.equal(await isEnabledFor({slug: 'a', core: true}, null, dev), true);
  assert.equal(await isEnabledFor({slug: 'b', core: false}, null, dev), false);
});

// One broken extension must not stop the process from starting.
test('an extension that throws on register is skipped, the others load', async () => {
  const extDir = await scaffold([
    {slug: 'broken', manifest: {core: true}, source: 'export default {register(){throw new Error("nope");}};'},
    {slug: 'alpha', manifest: {core: true}, source: REGISTERS_A_FILTER},
  ]);

  const log = silentLog();
  const hooks = new Hooks({log});
  const registry = await loadExtensions({config: dev, log, hooks, extDir});

  assert.deepEqual(registry.loaded.map((e) => e.slug), ['alpha']);
  assert.ok(log.entries.some((e) => e.level === 'error' && e.m.includes('broken')));
  assert.equal(await hooks.applyFilters('build', 'x', fakeCtx([])), 'x:touched');
});

test('an extension with no index.js or no register() is skipped with a warning', async () => {
  const extDir = await scaffold([
    {slug: 'empty', manifest: {core: true}, source: null},
    {slug: 'noregister', manifest: {core: true}, source: 'export default {};'},
  ]);

  const log = silentLog();
  const registry = await loadExtensions({config: dev, log, hooks: new Hooks({log}), extDir});

  assert.equal(registry.extensions.length, 0);
  assert.equal(log.entries.filter((e) => e.level === 'warn').length, 2);
});

// An extension adds a menu entry through the filter, not by editing a partial.
test('addPage contributes a nav item through the nav.items filter', async () => {
  const extDir = await scaffold([
    {slug: 'alpha', manifest: {core: true}, source: REGISTERS_A_FILTER},
  ]);

  const hooks = new Hooks({log: silentLog()});
  await loadExtensions({config: dev, log: silentLog(), hooks, extDir});

  const items = await hooks.applyFilters('nav.items', [{path: '/app', label: 'Home'}], fakeCtx([]));

  assert.equal(items.length, 2);
  assert.equal(items[1].path, '/app/ext/alpha');
  assert.equal(items[1].label, 'Test page');
  assert.equal(items[1].tool, null, 'no tool named - the entry is for anyone');
});

// D-123 item 3: the tool a page needs goes with its menu entry, as a core
// entry's; Diagnostics names everything at once.
test('addPage: the tool the page needs goes with its menu entry; Diagnostics names everything at once', async () => {
  const extDir = await scaffold([{slug: 'beta', manifest: {core: true}, source: `export default {register(api) { api.addPage('/', 'views/page.html', {label: 'B', tool: 'catalog.view'}); }};`}]);
  const hooks = new Hooks({log: silentLog()});
  await loadExtensions({config: dev, log: silentLog(), hooks, extDir});
  const items = await hooks.applyFilters('nav.items', [], fakeCtx([]));
  assert.deepEqual(items.map((item) => [item.path, item.tool]), [['/app/ext/beta', 'catalog.view']]);
  const source = readFileSync(new URL('../ext/diagnostics/index.js', import.meta.url), 'utf8');
  assert.match(source, /api\.addPage\('\/', 'views\/page\.html', \{label: 'Diagnostics', priority: 900, tool: '\*'\}\)/);
});

test('a disabled extension contributes no nav item', async () => {
  const extDir = await scaffold([
    {slug: 'beta', manifest: {core: false}, source: REGISTERS_A_FILTER},
  ]);

  const hooks = new Hooks({log: silentLog()});
  await loadExtensions({config: dev, log: silentLog(), hooks, extDir});

  const items = await hooks.applyFilters('nav.items', [{path: '/app', label: 'Home'}], fakeCtx([]));
  assert.equal(items.length, 1);
});

// The real extension, loaded from the repository rather than a fixture.
test('the shipped diagnostics extension loads in development', async () => {
  const hooks = new Hooks({log: silentLog()});
  const registry = await loadExtensions({config: dev, log: silentLog(), hooks});

  const diagnostics = registry.loaded.find((e) => e.slug === 'diagnostics');

  assert.ok(diagnostics, 'diagnostics did not load');
  assert.equal(diagnostics.devOnly, true);
  assert.ok(registry.routes.some((r) => r.slug === 'diagnostics' && r.path === '/summary'));
  assert.ok(registry.pages.some((p) => p.slug === 'diagnostics'));

  // dev_only, so it is on for every shop in development without a options row.
  assert.deepEqual(
    (await registry.enabledFor(null)).map((e) => e.slug),
    ['diagnostics']
  );
});
