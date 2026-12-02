// The shop's plan and lab in the one check of access (stage 7, step 2;
// foundations §1.4, §1.5, §2.5, §3.2): read once per context of the shop,
// after the rights of people, for every subject. A tool off the plan is
// refused as `not_in_plan` - the rollback never; a tool of the lab not
// switched on as `lab_off`; a registry of no shop as `no_plan`; a read that
// fails is thrown, not a refusal. /api/tools keeps `access` for the rights of
// people and says the plan's refusal beside it, so the panel does not hide a
// tool off the plan.

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {checkAccess, personSubject, AccessDeniedError, SHOP_REFUSALS} from '../src/core/access/check.js';
import {buildToolRegistry, CORE_TOOLS} from '../src/core/tools/registry.js';
import {BUSINESS_FILE, getBusinessConfig, resetBusinessConfigCache} from '../src/core/points/business.js';
import {apiToolsRouter} from '../src/http/routes/api-tools.js';
import {apiOperationsRouter} from '../src/http/routes/api-operations.js';
import {apiChangesRouter} from '../src/http/routes/api-changes.js';
import {extRouter} from '../src/http/routes/ext.js';
import {Hooks} from '../src/core/hooks.js';
import {caughtAsync, testConfig, silentLog} from './helpers/env.js';
import {asTenantRepo} from './helpers/fakes.js';
import {shopContext} from './helpers/plan.js';

const person = personSubject('42');
const open = {subject: person, open: true};
const config = testConfig();

// config/business.json with the Free plan naming only `tools`, for the
// length of `run`; then the real file again.
async function onFreeWith(tools, run) {
  const dir = mkdtempSync(path.join(tmpdir(), 'sbe-plan-'));
  try {
    const raw = JSON.parse(readFileSync(BUSINESS_FILE, 'utf8'));
    raw.plans.handles.free.tools = tools;
    const file = path.join(dir, 'business.json');
    writeFileSync(file, JSON.stringify(raw));
    resetBusinessConfigCache();
    getBusinessConfig({file});
    return await run();
  } finally {
    resetBusinessConfigCache();
    rmSync(dir, {recursive: true, force: true});
  }
}

const NO_WRITING = [CORE_TOOLS.VIEW, CORE_TOOLS.INLINE_EDIT, CORE_TOOLS.ACCESS];

// A context that counts its reads.
function countingContext({copy = null, lab = []} = {}) {
  const ctx = shopContext({}, {copy, lab});
  const reads = {plan: 0, lab: 0};
  const plan = ctx.points.plan;
  const enabled = ctx.repo.lab.enabled;
  ctx.points.plan = async () => {
    reads.plan += 1;
    return plan();
  };
  ctx.repo.lab.enabled = async () => {
    reads.lab += 1;
    return enabled();
  };
  return {ctx, reads};
}

const codeOf = async (args) => (await caughtAsync(() => checkAccess(args)))?.code ?? null;

test('the plan by the copy of the subscription: trial and active by their handle; none, frozen or no copy - the default; an unknown handle - the default, said once a process (I-154, R-60 b, d)', async () => {
  const log = silentLog();
  const planOfCopy = async (copy) => (await (await buildToolRegistry({ctx: shopContext({}, {copy}), log})).availability()).plan;
  assert.deepEqual(await planOfCopy({status: 'trial', handle: 'paid'}), {handle: 'paid', known: true, tools: '*'});
  assert.deepEqual(await planOfCopy({status: 'active', handle: 'paid'}), {handle: 'paid', known: true, tools: '*'});
  // Frozen - the feed's mark of its own since step 4c (R-108), over an active copy.
  for (const copy of [null, {status: 'none', handle: null}, {status: 'active', handle: 'paid', frozen: 1}, {status: 'trial', handle: 'paid', frozen: 1}]) {
    assert.equal((await planOfCopy(copy)).handle, 'free', JSON.stringify(copy));
  }
  assert.deepEqual(await planOfCopy({status: 'active', handle: 'gold-2027'}), {handle: 'free', known: false, tools: '*'});
  await planOfCopy({status: 'active', handle: 'gold-2027'});
  assert.equal(log.entries.filter((entry) => entry.level === 'warn' && entry.d?.handle === 'gold-2027').length, 1, 'said once a process for that handle');
});

test('read once per context, however many registries it builds - and a new context reads afresh: a plan changed between two requests is seen (R-60 a, R-62 b)', async () => {
  const first = countingContext({copy: {status: 'active', handle: 'paid'}});
  for (let n = 0; n < 3; n += 1) {
    const registry = await buildToolRegistry({ctx: first.ctx});
    await checkAccess({registry, toolId: CORE_TOOLS.BULK_EDIT, level: 'read+write', subject: person, rights: open});
    await checkAccess({registry, toolId: CORE_TOOLS.VIEW, level: 'read', subject: person, rights: open});
  }
  assert.deepEqual(first.reads, {plan: 1, lab: 1});
  // Building a registry reads nothing: only a check does.
  const idle = countingContext();
  await buildToolRegistry({ctx: idle.ctx});
  assert.deepEqual(idle.reads, {plan: 0, lab: 0});
  // The plan changed: the next request - a new context - sees it.
  await onFreeWith(NO_WRITING, async () => {
    const before = await buildToolRegistry({ctx: shopContext({}, {copy: {status: 'active', handle: 'paid'}})});
    assert.equal(await codeOf({registry: before, toolId: CORE_TOOLS.BULK_EDIT, level: 'read+write', subject: person, rights: open}), null);
    const after = await buildToolRegistry({ctx: shopContext({}, {copy: {status: 'none', handle: null}})});
    assert.equal(await codeOf({registry: after, toolId: CORE_TOOLS.BULK_EDIT, level: 'read+write', subject: person, rights: open}), 'not_in_plan');
  });
});

// Each of the two reads failing on its own (R-71): the copy of the
// subscription in sbe_core and the lab in the shop's database. A paid shop
// whose copy cannot be read must not be taken for one on Free - with a plan
// that lists its tools that would be not_in_plan, and the worker would stop
// the operation for good.
test('a read that fails - the copy of the subscription or the lab - is thrown, never taken for the default plan or an empty lab - and is read again next time (R-62 c, R-71)', async () => {
  await onFreeWith(NO_WRITING, async () => {
    for (const [holder, read] of [[(ctx) => ctx.points, 'plan'], [(ctx) => ctx.repo.lab, 'enabled']]) {
      const ctx = shopContext({}, {copy: {status: 'active', handle: 'paid'}});
      const own = holder(ctx)[read];
      let fail = true;
      holder(ctx)[read] = async () => {
        if (fail) throw new Error('database down');
        return own();
      };
      const registry = await buildToolRegistry({ctx});
      const error = await caughtAsync(() => checkAccess({registry, toolId: CORE_TOOLS.BULK_EDIT, level: 'read+write', subject: person, rights: open}));
      assert.ok(!(error instanceof AccessDeniedError), `${read}: not a refusal`);
      assert.equal(error?.message, 'database down', read);
      fail = false;
      assert.equal(await caughtAsync(() => checkAccess({registry, toolId: CORE_TOOLS.BULK_EDIT, level: 'read+write', subject: person, rights: open})), null, `${read}: the failed read was not kept - read again, the paid plan has the tool`);
    }
  });
});

test('a registry of no shop refuses every tool - no_plan, the system too - as missing rights do (R-60 c)', async () => {
  const registry = await buildToolRegistry();
  assert.equal(await codeOf({registry, toolId: CORE_TOOLS.VIEW, level: 'read', subject: person, rights: open}), 'no_plan');
  assert.equal(await codeOf({registry, toolId: CORE_TOOLS.BULK_EDIT, level: 'read+write'}), 'no_plan');
});

test('a tool off the plan: not_in_plan - for a person and for the system; "*" opens every tool; the rollback never refused by the plan (§1.5 item6)', async () => {
  await onFreeWith(NO_WRITING, async () => {
    const registry = await buildToolRegistry({ctx: shopContext()});
    const error = await caughtAsync(() => checkAccess({registry, toolId: CORE_TOOLS.BULK_EDIT, level: 'read', subject: person, rights: open}));
    assert.deepEqual([error?.code, error?.status, error?.plan], ['not_in_plan', 403, 'free'], 'the plan in the error, for the log');
    assert.equal(await codeOf({registry, toolId: CORE_TOOLS.BULK_EDIT, level: 'read+write'}), 'not_in_plan', 'the system: the plan is the shop\'s');
    assert.equal(await codeOf({registry, toolId: CORE_TOOLS.VIEW, level: 'read', subject: person, rights: open}), null);
    assert.equal(await codeOf({registry, toolId: CORE_TOOLS.BULK_ROLLBACK, level: 'read+write', subject: person, rights: open}), null, 'the rollback of what was written');
    assert.equal(await codeOf({registry, toolId: CORE_TOOLS.BULK_ROLLBACK, level: 'read+write'}), null);
  });
  const everything = await buildToolRegistry({ctx: shopContext()});
  for (const tool of everything.list()) {
    for (const level of tool.levels) assert.equal(await codeOf({registry: everything, toolId: tool.id, level, subject: person, rights: open}), null, tool.id);
  }
});

test('the rights first: no right is said as such, off the plan or not; the plan\'s refusal only for one the rights let in (R-58)', async () => {
  const nobody = {subject: person, person: {user_id: '42', account_owner: false, shopify_scope: 'write_products'}, owner: false, configured: true, allowAll: false, tools: new Map(), shopify: {products: 'read+write'}, probes: {}};
  await onFreeWith(NO_WRITING, async () => {
    const registry = await buildToolRegistry({ctx: shopContext()});
    assert.equal(await codeOf({registry, toolId: CORE_TOOLS.BULK_EDIT, level: 'read', subject: person, rights: nobody}), 'no_right');
    assert.equal(await codeOf({registry, toolId: CORE_TOOLS.BULK_EDIT, level: 'read', subject: person, rights: open}), 'not_in_plan');
  });
  assert.deepEqual([...SHOP_REFUSALS].sort(), ['lab_off', 'no_plan', 'not_in_plan']);
});

async function listTools(ctx, hooks = null) {
  const router = apiToolsRouter({config, hooks, log: silentLog()});
  const layer = router.stack.find((l) => l.route?.path === '/' && l.route.methods.get);
  let body = null;
  let failure = null;
  await layer.route.stack[0].handle({ctx, rights: open}, {json(value) {
    body = value;
    return this;
  }}, (error) => {
    failure = error;
  });
  if (failure) throw failure;
  return body;
}

test('/api/tools: a tool off the plan stays listed with access by the rights, its refusal and the plans it is on; the shop\'s plan beside (§1.4, R-58)', async () => {
  await onFreeWith(NO_WRITING, async () => {
    const body = await listTools(shopContext({userId: '42'}));
    const bulk = body.tools.find((tool) => tool.id === CORE_TOOLS.BULK_EDIT);
    assert.deepEqual(bulk.access, {read: true, 'read+write': true}, 'the rights let the person in: the menu keeps it');
    assert.deepEqual(bulk.refusal, {read: 'not_in_plan', 'read+write': 'not_in_plan'});
    assert.deepEqual(bulk.plans, ['paid']);
    // The rollback by the check's own rule: on every plan, as it is never
    // refused by one (R-70).
    const rollback = body.tools.find((tool) => tool.id === CORE_TOOLS.BULK_ROLLBACK);
    assert.deepEqual([rollback.refusal, rollback.plans], [{read: null, 'read+write': null}, ['free', 'paid']]);
    assert.deepEqual(body.plan, {handle: 'free', known: true});
  });
});

test('/api/tools and the lab: a tool of the lab is "off" until switched on, listed either way, on every plan (§1.5)', async () => {
  const hooks = new Hooks();
  hooks.addFilter('tools.registry', async (list) => [...list, {
    id: 'catalog.demo.lab', title: 'Lab', description: 'A tool of the lab.', stage: 'lab', levels: ['read'],
    cost: {points: 0, unit: 'call'}, writes: 'none', preview: 'none', reversible: false, mcp: false,
    input: {type: 'object'}, output: {type: 'object'}, ext: 'demo',
  }]);
  const off = (await listTools(shopContext({userId: '42'}), hooks)).tools.find((tool) => tool.id === 'catalog.demo.lab');
  // On every plan, Free too (foundations §1.5 item1, §1.2; R-75); whether it is
  // switched on - `lab`.
  assert.deepEqual([off.lab, off.access.read, off.refusal.read, off.plans], ['off', true, 'lab_off', ['free', 'paid']]);
  const on = (await listTools(shopContext({userId: '42'}, {lab: ['catalog.demo.lab']}), hooks)).tools.find((tool) => tool.id === 'catalog.demo.lab');
  assert.deepEqual([on.lab, on.access.read, on.refusal.read, on.plans], ['on', true, null, ['free', 'paid']]);
});

test('a route of an extension that is not for development only does not start: no tool of its own to check yet (HOOKS §5, R-59)', () => {
  const route = (manifest) => ({routes: [{slug: 'demo', method: 'get', path: '/x', manifest, handler: async () => {}}]});
  assert.throws(() => extRouter({config, log: silentLog(), registry: route({slug: 'demo', dev_only: false})}), /not dev_only/);
  assert.throws(() => extRouter({config, log: silentLog(), registry: route({slug: 'demo'})}), /not dev_only/);
  assert.doesNotThrow(() => extRouter({config, log: silentLog(), registry: route({slug: 'demo', dev_only: true})}));
});

// ─── Stage 7, step 5 ──────────────────────────────────────────────────────────

// The guard of a route, run on a request of `ctx`: 'next', or the refusal's
// reason.
async function guarded(router, method, route, req) {
  const layer = router.stack.find((l) => l.route?.path === route && l.route.methods[method]);
  let outcome = null;
  const res = {
    status() {
      return this;
    },
    json(value) {
      outcome = value?.reason ?? value?.error ?? 'answered';
      return this;
    },
  };
  await layer.route.stack[0].handle(req, res, (error) => {
    outcome = error ? `error: ${error.message}` : 'next';
  });
  return outcome;
}

test('a stop and "Continue the queue" of an operation whose tool left the plan: by the rights of people only - let through; writing with the tool is still refused (R-69)', async () => {
  const router = apiOperationsRouter({config, hooks: new Hooks(), log: silentLog(), redis: {get: async () => null}});
  const changes = apiChangesRouter({config, hooks: new Hooks(), log: silentLog(), enqueue: async () => {}});
  const operation = {id: 5, tool_id: CORE_TOOLS.BULK_EDIT, status: 'running'};
  const ctxOf = () => shopContext({userId: '42', shop: {id: 1}, repo: asTenantRepo({operations: {byId: async (id) => (String(id) === '5' ? operation : null)}})});
  await onFreeWith([CORE_TOOLS.VIEW, CORE_TOOLS.ACCESS], async () => {
    assert.equal(await guarded(router, 'post', '/:id/stop', {ctx: ctxOf(), rights: open, params: {id: '5'}}), 'next');
    assert.equal(await guarded(router, 'post', '/queue/continue', {ctx: ctxOf(), rights: open, body: {operationId: 5}}), 'next');
    // What writes or spends is the plan's to refuse.
    assert.equal(await guarded(router, 'post', '/drafts/:id/confirm', {ctx: ctxOf(), rights: open, params: {id: '9'}}), 'not_in_plan');
    assert.equal(await guarded(changes, 'post', '/', {ctx: ctxOf(), rights: open, body: {}}), 'not_in_plan');
    // The rights of people still decide a stop: refused by them, not by the plan.
    const nobody = {subject: person, person: {user_id: '42', account_owner: false, shopify_scope: 'write_products'}, owner: false, configured: true, allowAll: false, tools: new Map(), shopify: {products: 'read+write'}, probes: {}};
    const refused = await guarded(router, 'post', '/:id/stop', {ctx: ctxOf(), rights: nobody, params: {id: '5'}});
    assert.ok(refused !== 'next' && !SHOP_REFUSALS.includes(refused), refused);
  });
  // The one check itself: `plan: false` skips only the plan and the lab.
  await onFreeWith(NO_WRITING, async () => {
    const registry = await buildToolRegistry({ctx: shopContext()});
    assert.equal(await codeOf({registry, toolId: CORE_TOOLS.BULK_EDIT, level: 'read+write', subject: person, rights: open}), 'not_in_plan');
    assert.equal(await codeOf({registry, toolId: CORE_TOOLS.BULK_EDIT, level: 'read+write', subject: person, rights: open, plan: false}), null);
  });
});

test('PUT /api/tools/lab: a tool of the lab switched on or off, with who; not a tool of the lab, or a body not of its shape - 400 (§1.5 item2)', async () => {
  const hooks = new Hooks();
  hooks.addFilter('tools.registry', async (list) => [...list, {
    id: 'catalog.demo.lab', title: 'Lab', description: 'A tool of the lab.', stage: 'lab', levels: ['read'],
    cost: {points: 0, unit: 'call'}, writes: 'none', preview: 'none', reversible: false, mcp: false,
    input: {type: 'object'}, output: {type: 'object'}, ext: 'demo',
  }]);
  const router = apiToolsRouter({config, hooks, log: silentLog()});
  const layer = router.stack.find((l) => l.route?.path === '/lab' && l.route.methods.put);
  const put = async (body) => {
    const switched = [];
    const ctx = shopContext({userId: '42', shop: {id: 1}});
    ctx.repo.lab.set = async (tool, enabled, by) => switched.push([tool.id, enabled, by]);
    let status = 200;
    let answer = null;
    const res = {
      status(code) {
        status = code;
        return this;
      },
      json(value) {
        answer = value;
        return this;
      },
    };
    await layer.route.stack.at(-1).handle({ctx, body}, res, (error) => {
      if (error) throw error;
    });
    return {status, answer, switched};
  };
  assert.deepEqual(await put({toolId: 'catalog.demo.lab', enabled: true}), {status: 200, answer: {toolId: 'catalog.demo.lab', lab: 'on'}, switched: [['catalog.demo.lab', true, '42']]});
  assert.deepEqual((await put({toolId: 'catalog.demo.lab', enabled: false})).answer, {toolId: 'catalog.demo.lab', lab: 'off'});
  assert.deepEqual(await put({toolId: CORE_TOOLS.BULK_EDIT, enabled: true}), {status: 400, answer: {error: 'not_lab_tool'}, switched: []});
  assert.deepEqual(await put({toolId: 'catalog.nothing', enabled: true}), {status: 400, answer: {error: 'not_lab_tool'}, switched: []});
  for (const body of [{toolId: 'catalog.demo.lab', enabled: 'yes'}, {enabled: true}, null]) {
    assert.deepEqual(await put(body), {status: 400, answer: {error: 'invalid_request'}, switched: []}, JSON.stringify(body));
  }
});
