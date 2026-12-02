import test from 'node:test';
import assert from 'node:assert/strict';

import {Hooks, HookError} from '../src/core/hooks.js';
import {caughtAsync} from './helpers/env.js';

function recordingLog() {
  const entries = [];
  return {
    entries,
    debug() {}, info() {}, warn() {},
    error: (message, data) => entries.push({message, data}),
    child() { return this; },
  };
}

test('a filter with no callbacks returns the value unchanged', async () => {
  const hooks = new Hooks();
  assert.equal(await hooks.applyFilters('nothing.here', 42, null), 42);
});

test('filters run in priority order', async () => {
  const hooks = new Hooks();
  hooks.addFilter('build', (v) => `${v}c`, 30);
  hooks.addFilter('build', (v) => `${v}a`, 10);
  hooks.addFilter('build', (v) => `${v}b`, 20);

  assert.equal(await hooks.applyFilters('build', '', null), 'abc');
});

// The defect in the donor: add() deleted any existing callback with the same
// priority, so two extensions using the default priority erased each other.
test('two callbacks with the same priority both run, in registration order', async () => {
  const hooks = new Hooks();
  hooks.addFilter('build', (v) => `${v}first`, 10, 'ext-a');
  hooks.addFilter('build', (v) => `${v}-second`, 10, 'ext-b');

  assert.equal(await hooks.applyFilters('build', '', null), 'first-second');
  assert.equal(hooks.list('filter', 'build').length, 2);
});

test('the shop context is the second argument of every callback', async () => {
  const hooks = new Hooks();
  const ctx = {shop: {id: 7}};
  let seen = null;

  hooks.addFilter('check', (value, context) => {
    seen = context;
    return value;
  });

  await hooks.applyFilters('check', 'v', ctx);
  assert.equal(seen, ctx);
});

test('extra arguments are passed through after the context', async () => {
  const hooks = new Hooks();
  let seen = null;

  hooks.addFilter('change.value', (value, ctx, meta) => {
    seen = meta;
    return value;
  });

  await hooks.applyFilters('change.value', 10, null, {field: 'price'});
  assert.deepEqual(seen, {field: 'price'});
});

// Forgetting `return` is a common mistake, and wiping the value would be a
// destructive default for a write-path filter.
test('a callback returning undefined leaves the value alone', async () => {
  const hooks = new Hooks();
  hooks.addFilter('keep', () => {});
  assert.equal(await hooks.applyFilters('keep', 'original', null), 'original');
});

test('async callbacks are awaited in order', async () => {
  const hooks = new Hooks();
  const order = [];

  hooks.addFilter('slow', async (v) => {
    await new Promise((r) => setTimeout(r, 20));
    order.push('slow');
    return `${v}1`;
  }, 10);

  hooks.addFilter('slow', async (v) => {
    order.push('fast');
    return `${v}2`;
  }, 20);

  assert.equal(await hooks.applyFilters('slow', '', null), '12');
  assert.deepEqual(order, ['slow', 'fast']);
});

// An error in a write-path filter must refuse the edit, not be swallowed: the
// alternative is writing a value an extension tried to reject.
test('a failing filter aborts the chain and names the extension', async () => {
  const hooks = new Hooks();
  let laterRan = false;

  hooks.addFilter('change.value', () => {
    throw new Error('price must not be zero');
  }, 10, 'diagnostics');

  hooks.addFilter('change.value', (v) => {
    laterRan = true;
    return v;
  }, 20, 'other');

  const error = await caughtAsync(() => hooks.applyFilters('change.value', 0, null));

  assert.ok(error instanceof HookError);
  assert.equal(error.owner, 'diagnostics');
  assert.equal(error.hookName, 'change.value');
  assert.ok(error.message.includes('price must not be zero'));
  assert.equal(laterRan, false);
});

// Actions are the opposite case: a notification that one listener mishandles
// must still reach the others.
test('a failing action is logged and the remaining callbacks still run', async () => {
  const log = recordingLog();
  const hooks = new Hooks({log});
  const ran = [];

  hooks.addAction('shop.installed', () => { ran.push('a'); }, 10, 'ext-a');
  hooks.addAction('shop.installed', () => { throw new Error('boom'); }, 20, 'ext-b');
  hooks.addAction('shop.installed', () => { ran.push('c'); }, 30, 'ext-c');

  await hooks.doAction('shop.installed', null);

  assert.deepEqual(ran, ['a', 'c']);
  assert.equal(log.entries.length, 1);
  assert.equal(log.entries[0].data.owner, 'ext-b');
});

test('the return value of an action is ignored', async () => {
  const hooks = new Hooks();
  hooks.addAction('ping', () => 'ignored');
  assert.equal(await hooks.doAction('ping', null), undefined);
});

// The donor's remove() deleted every callback of a hook. Removing one has to
// leave the others in place, or an extension unregistering itself disables the
// hook for everybody.
test('removeFilter removes one callback and leaves the rest', async () => {
  const hooks = new Hooks();
  const doubler = (v) => v * 2;

  hooks.addFilter('n', doubler, 10);
  hooks.addFilter('n', (v) => v + 1, 20);

  assert.equal(await hooks.applyFilters('n', 5, null), 11);
  assert.equal(hooks.removeFilter('n', doubler), true);
  assert.equal(await hooks.applyFilters('n', 5, null), 6);
});

test('removing a callback that was never added reports false', () => {
  const hooks = new Hooks();
  assert.equal(hooks.removeFilter('n', () => {}), false);
  assert.equal(hooks.removeAction('n', () => {}), false);
});

test('filters and actions with the same name do not collide', async () => {
  const hooks = new Hooks();
  let actionRan = false;

  hooks.addFilter('sync.completed', (v) => `${v}-filtered`);
  hooks.addAction('sync.completed', () => { actionRan = true; });

  assert.equal(await hooks.applyFilters('sync.completed', 'x', null), 'x-filtered');
  assert.equal(actionRan, false);

  await hooks.doAction('sync.completed', null);
  assert.equal(actionRan, true);
});

test('a non-function callback is refused at registration', () => {
  const hooks = new Hooks();
  assert.throws(() => hooks.addFilter('n', 'not a function'), TypeError);
});

test('removing a callback while the chain runs does not skip a neighbour', async () => {
  const hooks = new Hooks();
  const second = (v) => `${v}b`;

  hooks.addFilter('n', (v) => {
    hooks.removeFilter('n', second);
    return `${v}a`;
  }, 10);
  hooks.addFilter('n', second, 20);

  // The chain iterates over a copy, so a callback that unregisters a later one
  // does not silently change what this invocation does.
  assert.equal(await hooks.applyFilters('n', '', null), 'ab');
  assert.equal(await hooks.applyFilters('n', '', null), 'a');
});
