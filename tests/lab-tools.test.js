// The tools of the lab a shop switched on (stage 7, step 2; tenant/016;
// foundations §1.5 item 2): ctx.repo.lab on the real tables - off unless a row
// says on, every switch in lab_tool_changes in the same transaction, only a
// tool of the lab - and the one check reading them through a real context.
// Shop id 963, database sbe_t_963, dropped afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {provisionShopDatabase, buildTenantDbName} from '../src/core/db/provision.js';
import {createTenantContext} from '../src/core/db/tenant.js';
import {checkAccess, personSubject} from '../src/core/access/check.js';
import {buildToolRegistry, CORE_TOOLS} from '../src/core/tools/registry.js';
import {Hooks} from '../src/core/hooks.js';
import {caughtAsync, testConfig, silentLog} from './helpers/env.js';
import {shopRow} from './helpers/shop.js';

const config = testConfig();
const log = silentLog();
const SHOP_ID = 963;
const DB = buildTenantDbName(config, SHOP_ID);
const SHOP_ROW = shopRow({id: SHOP_ID, shop_domain: 'lab-tools-test.myshopify.com'});
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';
const LAB = 'catalog.demo.lab';
const person = personSubject('42');
const open = {subject: person, open: true};

let reachable = false;
const ctx = () => createTenantContext(config, SHOP_ROW, {userId: '42', log});

function hooksWithLab() {
  const hooks = new Hooks();
  hooks.addFilter('tools.registry', async (list) => [...list, {
    id: LAB, title: 'Lab', description: 'A tool of the lab.', stage: 'lab', levels: ['read'],
    cost: {points: 0, unit: 'call'}, writes: 'none', preview: 'none', reversible: false, mcp: false,
    input: {type: 'object'}, output: {type: 'object'}, ext: 'demo',
  }]);
  return hooks;
}

test.before(async () => {
  try {
    await getPool(config, 'default').raw('SELECT 1');
    reachable = true;
  } catch {
    return;
  }
  await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`);
  await provisionShopDatabase(config, SHOP_ID, {log});
});

test.after(async () => {
  if (reachable) await getPool(config, 'default').raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(DB)}`).catch(() => {});
  await closePools();
});

test('a tool of the lab: off unless switched on; on and off again, each switch with who and when, in one transaction', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const registry = await buildToolRegistry({hooks: hooksWithLab(), ctx: ctx()});
  const tool = registry.get(LAB);
  const repo = ctx().repo;
  assert.deepEqual([...(await repo.lab.enabled())], [], 'off unless a row says on');
  assert.equal(await repo.lab.set(tool, true, '42'), true);
  assert.deepEqual([...(await repo.lab.enabled())], [LAB]);
  assert.equal(await repo.lab.set(tool, false, null), false);
  assert.deepEqual([...(await repo.lab.enabled())], []);
  const history = await repo.lab.history(LAB);
  assert.deepEqual(history.map((row) => [row.enabled, row.changed_by]), [[1, '42'], [0, null]]);
  assert.ok(history.every((row) => row.changed_at instanceof Date));
});

test('only a tool of the lab is switched: one of a plan is refused, nothing written (R-60 g)', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const registry = await buildToolRegistry({ctx: ctx()});
  const repo = ctx().repo;
  const error = await caughtAsync(() => repo.lab.set(registry.get(CORE_TOOLS.BULK_EDIT), true, '42'));
  assert.match(String(error?.message), /not a tool of the lab/);
  assert.equal((await repo.lab.history(CORE_TOOLS.BULK_EDIT)).length, 0);
});

test('the one check through a real context of the shop: the lab\'s tool refused while off, open once switched on - a new context sees the switch', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const hooks = hooksWithLab();
  const check = async () => (await caughtAsync(async () => checkAccess({registry: await buildToolRegistry({hooks, ctx: ctx()}), toolId: LAB, level: 'read', subject: person, rights: open})))?.code ?? null;
  await ctx().repo.lab.set((await buildToolRegistry({hooks, ctx: ctx()})).get(LAB), false, null);
  assert.equal(await check(), 'lab_off');
  await ctx().repo.lab.set((await buildToolRegistry({hooks, ctx: ctx()})).get(LAB), true, '42');
  assert.equal(await check(), null);
  // The shop has no copy of a subscription: the default plan, every tool.
  assert.equal(await caughtAsync(async () => checkAccess({registry: await buildToolRegistry({ctx: ctx()}), toolId: CORE_TOOLS.BULK_EDIT, level: 'read+write', subject: person, rights: open})), null);
});
