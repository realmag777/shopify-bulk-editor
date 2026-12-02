// The rights of people (stage 6, step 3; foundations §2; D-114, D-115): what
// the one check of access decides by, rule by rule in the order of the plan.
// The rights are built here by hand - what rightsOf reads from the shop's
// database is the business of tests/access-routes.test.js, which goes
// through the real tables and routes.

import test from 'node:test';
import assert from 'node:assert/strict';

import {checkAccess, personSubject, AccessDeniedError, ALL_TOOLS} from '../src/core/access/check.js';
import {rightsOf, grantedLevel, refusalOf, refusalOfAll, fieldRefusalOf, isCatalogTool, effectiveLevel, ACCESS_CONFIGURED_OPTION} from '../src/core/access/rights.js';
import {shopifyLevels} from '../src/core/access/people.js';
import {CORE_TOOLS} from '../src/core/tools/registry.js';
import {loadCoreFields} from '../src/core/fields/registry.js';
import {Hooks} from '../src/core/hooks.js';
import {caughtAsync, testConfig} from './helpers/env.js';
import {shopRegistry} from './helpers/plan.js';
import {asTenantRepo} from './helpers/fakes.js';

const enforce = testConfig({ACCESS_RIGHTS: 'enforce'});
const openConfig = testConfig({ACCESS_RIGHTS: 'open'});

function extTool(overrides) {
  return {
    title: 'Demo',
    description: 'A tool for the test.',
    stage: 'tier',
    levels: ['read', 'read+write'],
    cost: {points: 0, unit: 'call'},
    writes: 'catalog',
    preview: 'diff',
    reversible: false,
    mcp: false,
    input: {type: 'object'},
    output: {type: 'object'},
    ext: 'demo',
    ...overrides,
  };
}

// The core's tools, and three an extension adds: one of the catalogue that
// came after the main checkbox was set, one that is not of the catalogue -
// as access.manage will be - and one of the lab.
const LATER = 'catalog.demo.later';
const MANAGE = 'access.demo.manage';
const LAB = 'catalog.demo.lab';
// The shop's registry: a plan with every tool; the lab's tool off - and, in
// `labOn`, switched on (stage 7, step 2: the lab is the one check's, after the
// rights - R-61).
let registry;
let labOn;
test.before(async () => {
  const hooks = new Hooks();
  hooks.addFilter('tools.registry', async (list) => [
    ...list,
    extTool({id: LATER}),
    extTool({id: MANAGE, writes: 'none', preview: 'none'}),
    extTool({id: LAB, stage: 'lab'}),
  ]);
  registry = await shopRegistry({hooks});
  labOn = await shopRegistry({hooks, lab: [LAB]});
});

// Rights as rightsOf makes them, for a person. `probes` - what the probes with
// the person's own token answered (D-121): by default a role that lets them
// edit titles and prices.
function personRights({id = '42', registered = true, owner = false, scope = 'write_products', configured = false, allowAll = false, tools = {}, probes = {products: true, prices: true}} = {}) {
  return {
    subject: personSubject(id),
    person: registered ? {user_id: id, account_owner: owner, shopify_scope: scope} : null,
    owner,
    configured,
    allowAll,
    tools: new Map(Object.entries(tools)),
    shopify: registered ? shopifyLevels(scope) : {},
    probes: registered ? probes : {},
  };
}

// What the check says for each tool at each level: {toolId: {read, 'read+write'}}
// - true, or the refusal's code; '-' where the tool has no such level.
async function verdicts(rights, toolIds = [CORE_TOOLS.VIEW, CORE_TOOLS.INLINE_EDIT, CORE_TOOLS.BULK_EDIT, CORE_TOOLS.BULK_ROLLBACK, LATER, MANAGE, LAB], {shop = registry} = {}) {
  const out = {};
  for (const toolId of toolIds) {
    out[toolId] = {};
    for (const level of ['read', 'read+write']) {
      if (!shop.get(toolId).levels.includes(level)) {
        out[toolId][level] = '-';
        continue;
      }
      const error = await caughtAsync(() => checkAccess({registry: shop, toolId, level, subject: rights.subject, rights}));
      out[toolId][level] = error === null ? true : error.code;
    }
  }
  return out;
}

test('the tools of the catalogue are the catalog.* namespace, an extension\'s too', () => {
  assert.deepEqual(registry.list().filter(isCatalogTool).map((tool) => tool.id), [
    CORE_TOOLS.VIEW, CORE_TOOLS.INLINE_EDIT, CORE_TOOLS.BULK_EDIT, CORE_TOOLS.BULK_ROLLBACK, CORE_TOOLS.CHECKS, LATER, LAB,
  ]);
});

test('never registered by an online exchange: refused everything, with the words for it (D-115 item 3)', async () => {
  const rights = personRights({registered: false, configured: true, allowAll: true});
  for (const levels of Object.values(await verdicts(rights))) {
    for (const verdict of Object.values(levels)) assert.ok(verdict === 'not_registered' || verdict === '-');
  }
  assert.equal(refusalOfAll(rights), 'not_registered');
});

test('the owner: everything - every tool, the lab\'s once the shop switched it on, everything at once - before the settings and after', async () => {
  for (const configured of [false, true]) {
    const rights = personRights({owner: true, scope: '', configured});
    for (const [toolId, levels] of Object.entries(await verdicts(rights, undefined, {shop: labOn}))) {
      assert.deepEqual(levels, {read: true, 'read+write': labOn.get(toolId).levels.includes('read+write') ? true : '-'}, toolId);
    }
    // Not switched on: the owner too is refused it - for the lab, not a right (§1.5 item 2).
    assert.deepEqual((await verdicts(rights, [LAB]))[LAB], {read: 'lab_off', 'read+write': 'lab_off'});
    assert.equal(refusalOfAll(rights), null);
  }
});

test('before the owner saves the settings (Q-057, D-121): what Shopify lets the person change, by the probes - an editor writes, a "View only" role looks; the rest is the owner\'s', async () => {
  // A row and the main checkbox are the owner's settings: not in force yet.
  const editor = personRights({scope: 'write_products', allowAll: true, tools: {[MANAGE]: 'read+write'}});
  assert.deepEqual(await verdicts(editor), {
    [CORE_TOOLS.VIEW]: {read: true, 'read+write': '-'},
    [CORE_TOOLS.INLINE_EDIT]: {read: true, 'read+write': true},
    [CORE_TOOLS.BULK_EDIT]: {read: true, 'read+write': true},
    [CORE_TOOLS.BULK_ROLLBACK]: {read: true, 'read+write': true},
    [LATER]: {read: true, 'read+write': true},
    [MANAGE]: {read: 'no_right', 'read+write': 'no_right'},
    [LAB]: {read: 'lab_off', 'read+write': 'lab_off'},
  });
  assert.deepEqual((await verdicts(editor, [LAB], {shop: labOn}))[LAB], {read: true, 'read+write': true}, 'the lab\'s tool once switched on - as any of the catalogue');
  assert.equal(refusalOfAll(editor), 'no_right', 'Diagnostics: the owner\'s before the settings');
  // A "View only" role brings write_products too (S-87): the probes say no.
  // Not probed yet - the same: nothing written until a probe answers.
  for (const probes of [{products: false, prices: false}, {products: null, prices: null}]) {
    const viewer = personRights({scope: 'write_products', probes});
    assert.deepEqual(await verdicts(viewer, [CORE_TOOLS.VIEW, CORE_TOOLS.INLINE_EDIT, CORE_TOOLS.BULK_EDIT]), {
      [CORE_TOOLS.VIEW]: {read: true, 'read+write': '-'},
      [CORE_TOOLS.INLINE_EDIT]: {read: true, 'read+write': 'shopify_scope'},
      [CORE_TOOLS.BULK_EDIT]: {read: true, 'read+write': 'shopify_scope'},
    }, JSON.stringify(probes));
  }
  // Titles but not prices: the tools write; which field, the check by field says.
  const titles = personRights({scope: 'write_products', probes: {products: true, prices: false}});
  assert.equal((await verdicts(titles, [CORE_TOOLS.BULK_EDIT]))[CORE_TOOLS.BULK_EDIT]['read+write'], true);
  // After the save the owner's settings decide, the probes only narrow them.
  const saved = personRights({scope: 'write_products', configured: true, tools: {[CORE_TOOLS.BULK_EDIT]: 'read+write'}, probes: {products: false, prices: false}});
  assert.deepEqual((await verdicts(saved, [CORE_TOOLS.BULK_EDIT]))[CORE_TOOLS.BULK_EDIT], {read: true, 'read+write': 'shopify_scope'});
});

test('the cap by field (D-121): a person writes a field only if its probe said yes; a field without a probe - only the owner; the owner, the test subject, the system - no cap', async () => {
  const check = (rights, field) => caughtAsync(() => checkAccess({registry, toolId: CORE_TOOLS.BULK_EDIT, level: 'read+write', subject: rights.subject, rights, field})).then((error) => (error === null ? true : error.code));
  const titlesOnly = personRights({probes: {products: true, prices: false}});
  assert.deepEqual([await check(titlesOnly, 'title'), await check(titlesOnly, 'price')], [true, 'shopify_prices']);
  const pricesOnly = personRights({probes: {products: false, prices: true}});
  assert.deepEqual([await check(pricesOnly, 'title'), await check(pricesOnly, 'price')], ['shopify_products', true]);
  // compare_at_price: in the probe of prices (D-122); written since stage 9,
  // step 2b, and until the experiment M9-2 (experiment 3) - the owner's alone.
  assert.deepEqual([await check(titlesOnly, 'compare_at_price'), await check(pricesOnly, 'compare_at_price')], ['shopify_unprobed', 'shopify_unprobed']);
  // SKU: no probe checked - nobody but the owner writes it.
  assert.equal(await check(personRights(), 'sku'), 'shopify_unprobed');
  // Stage 9 (D-121 item 2): the status, the vendor, the type - in the probe of
  // products, not yet confirmed by an experiment (M9-2): a person whose probe
  // of products said yes writes the title, but not these; the owner does.
  for (const field of ['status', 'vendor', 'product_type', 'tags']) {
    assert.equal(await check(titlesOnly, field), 'shopify_unprobed', field);
    assert.equal(await check(personRights({owner: true, probes: {products: false, prices: false}}), field), true, `${field} - the owner`);
  }
  assert.equal(await check(titlesOnly, 'title'), true);
  assert.equal(await check(personRights({owner: true, probes: {products: false, prices: false}}), 'sku'), true);
  // R-227 d: once the experiment confirms the probe of inventory (a change of
  // the registry alone), its refusal has its own code and words - not the
  // fallback "No right to ...".
  const fields = loadCoreFields();
  const at = fields.findIndex((field) => field.key === 'sku');
  const kept = fields[at];
  fields[at] = {...kept, probe_confirmed: true};
  try {
    const noInventory = personRights({probes: {products: true, prices: true, inventory: false}});
    const error = await caughtAsync(() => checkAccess({registry, toolId: CORE_TOOLS.BULK_EDIT, level: 'read+write', subject: noInventory.subject, rights: noInventory, field: 'sku'}));
    assert.equal(error.code, 'shopify_inventory');
    assert.equal(error.message, 'The person\'s Shopify permissions do not allow changing SKUs and barcodes');
    assert.equal(await check(personRights({probes: {products: false, prices: false, inventory: true}}), 'sku'), true);
  } finally {
    fields[at] = kept;
  }
  assert.equal(await check(personRights({owner: true, probes: {products: false, prices: false}}), 'price'), true);
  // Reading needs no field's right.
  assert.equal(await caughtAsync(() => checkAccess({registry, toolId: CORE_TOOLS.BULK_EDIT, level: 'read', subject: titlesOnly.subject, rights: titlesOnly, field: 'price'})), null);
  assert.equal(fieldRefusalOf({subject: {kind: 'test', id: 'perf-script'}, tools: new Map(), allowAll: true}, 'price'), null);
  assert.equal(fieldRefusalOf({open: true, subject: personSubject('1')}, 'price'), null);
  assert.equal(fieldRefusalOf({...titlesOnly, refused: true}, 'title'), 'shopify_refused');
});

test('before the settings: read_products only - read on the catalogue, writing refused by Shopify\'s permissions; nothing - nothing, by Shopify\'s permissions too', async () => {
  assert.deepEqual(await verdicts(personRights({scope: 'read_products'}), [CORE_TOOLS.VIEW, CORE_TOOLS.BULK_EDIT, MANAGE]), {
    [CORE_TOOLS.VIEW]: {read: true, 'read+write': '-'},
    [CORE_TOOLS.BULK_EDIT]: {read: true, 'read+write': 'shopify_scope'},
    [MANAGE]: {read: 'no_right', 'read+write': 'no_right'},
  });
  assert.deepEqual(await verdicts(personRights({scope: ''}), [CORE_TOOLS.VIEW, CORE_TOOLS.BULK_EDIT]), {
    [CORE_TOOLS.VIEW]: {read: 'shopify_scope', 'read+write': '-'},
    [CORE_TOOLS.BULK_EDIT]: {read: 'shopify_scope', 'read+write': 'shopify_scope'},
  });
});

test('write_X includes read_X: Shopify\'s one write_products and a scope that names both mean the same (D-115 item 2)', async () => {
  const alone = await verdicts(personRights({scope: 'write_products'}));
  const both = await verdicts(personRights({scope: 'read_products,write_products'}));
  const reversed = await verdicts(personRights({scope: ' write_products , read_products '}));
  assert.deepEqual(both, alone);
  assert.deepEqual(reversed, alone);
});

test('after the settings: the main checkbox - every tool, one an extension added later too, the lab\'s only once switched on (§1.5 item 2, R-61)', async () => {
  const rights = personRights({configured: true, allowAll: true});
  const seen = await verdicts(rights);
  for (const toolId of [CORE_TOOLS.VIEW, CORE_TOOLS.INLINE_EDIT, CORE_TOOLS.BULK_EDIT, CORE_TOOLS.BULK_ROLLBACK, LATER, MANAGE]) {
    assert.equal(seen[toolId].read, true, toolId);
  }
  assert.equal(seen[LATER]['read+write'], true);
  assert.equal(seen[MANAGE]['read+write'], true);
  assert.deepEqual(seen[LAB], {read: 'lab_off', 'read+write': 'lab_off'}, 'off: the lab says no, not the rights');
  assert.deepEqual((await verdicts(rights, [LAB], {shop: labOn}))[LAB], {read: true, 'read+write': true}, 'switched on: the main checkbox reaches it');
  // A row, without the main checkbox: as rights by people do - once it is switched on.
  const row = personRights({configured: true, tools: {[LAB]: 'read'}});
  assert.deepEqual((await verdicts(row, [LAB], {shop: labOn}))[LAB], {read: true, 'read+write': 'no_right'});
  assert.deepEqual((await verdicts(row, [LAB]))[LAB], {read: 'lab_off', 'read+write': 'no_right'}, 'the rights first: no right is said as such');
  // "Not above one's own" (Q-058, the page of Access): the main checkbox may
  // give the lab's tool at its top level - the rights reach it, the lab is the shop's.
  assert.equal(effectiveLevel(rights, registry.get(LAB)), 'read+write');
  assert.equal(effectiveLevel(row, registry.get(LAB)), 'read');
  assert.equal(refusalOfAll(rights), null, 'Diagnostics: the main checkbox in force');
});

test('after the settings: by rows - read reads, read+write writes too, no row is none; Shopify no longer gives rights', async () => {
  const rights = personRights({configured: true, tools: {[CORE_TOOLS.VIEW]: 'read', [CORE_TOOLS.BULK_EDIT]: 'read', [CORE_TOOLS.INLINE_EDIT]: 'read+write'}});
  assert.deepEqual(await verdicts(rights, [CORE_TOOLS.VIEW, CORE_TOOLS.INLINE_EDIT, CORE_TOOLS.BULK_EDIT, CORE_TOOLS.BULK_ROLLBACK, MANAGE]), {
    [CORE_TOOLS.VIEW]: {read: true, 'read+write': '-'},
    [CORE_TOOLS.INLINE_EDIT]: {read: true, 'read+write': true},
    [CORE_TOOLS.BULK_EDIT]: {read: true, 'read+write': 'no_right'},
    [CORE_TOOLS.BULK_ROLLBACK]: {read: 'no_right', 'read+write': 'no_right'},
    [MANAGE]: {read: 'no_right', 'read+write': 'no_right'},
  });
  assert.equal(refusalOfAll(rights), 'no_right');
  // A new person, after the settings: none at all, whatever Shopify allows.
  assert.equal((await verdicts(personRights({configured: true}), [CORE_TOOLS.VIEW]))[CORE_TOOLS.VIEW].read, 'no_right');
});

test('the cap (Q-056): without write_products no writing to the catalogue, whatever the settings say - reading as they say', async () => {
  for (const settings of [{allowAll: true}, {tools: {[CORE_TOOLS.BULK_EDIT]: 'read+write', [CORE_TOOLS.VIEW]: 'read', [MANAGE]: 'read+write'}}]) {
    const rights = personRights({scope: 'read_products', configured: true, ...settings});
    const seen = await verdicts(rights, [CORE_TOOLS.VIEW, CORE_TOOLS.BULK_EDIT, MANAGE]);
    assert.deepEqual(seen[CORE_TOOLS.BULK_EDIT], {read: true, 'read+write': 'shopify_scope'});
    assert.deepEqual(seen[CORE_TOOLS.VIEW], {read: true, 'read+write': '-'});
    // A tool that does not write the catalogue is not capped.
    assert.deepEqual(seen[MANAGE], {read: true, 'read+write': true});
  }
});

test('the cap on reading (Q-061, D-117 item 6): no read_products and no write_products - no tool of the catalogue at all, even with the main checkbox', async () => {
  for (const settings of [{allowAll: true}, {tools: {[CORE_TOOLS.VIEW]: 'read', [CORE_TOOLS.BULK_EDIT]: 'read+write', [MANAGE]: 'read+write'}}]) {
    const seen = await verdicts(personRights({scope: '', configured: true, ...settings}), [CORE_TOOLS.VIEW, CORE_TOOLS.INLINE_EDIT, CORE_TOOLS.BULK_EDIT, CORE_TOOLS.BULK_ROLLBACK, MANAGE]);
    assert.deepEqual(seen[CORE_TOOLS.VIEW], {read: 'shopify_scope', 'read+write': '-'});
    for (const toolId of [CORE_TOOLS.INLINE_EDIT, CORE_TOOLS.BULK_EDIT, CORE_TOOLS.BULK_ROLLBACK]) {
      assert.deepEqual(seen[toolId], {read: 'shopify_scope', 'read+write': 'shopify_scope'}, toolId);
    }
    // Not a tool of the catalogue: as the settings say.
    assert.deepEqual(seen[MANAGE], {read: true, 'read+write': true});
  }
  // A scope of other resources only is no products either.
  assert.equal((await verdicts(personRights({scope: 'read_orders', configured: true, allowAll: true}), [CORE_TOOLS.VIEW]))[CORE_TOOLS.VIEW].read, 'shopify_scope');
});

test('Shopify refused the person in this request (D-117 item 1): refused everything, the owner too, whatever was saved', async () => {
  for (const rights of [
    personRights({owner: true}),
    personRights({configured: true, allowAll: true}),
    personRights({scope: 'write_products'}),
  ]) {
    const refused = {...rights, refused: true};
    for (const levels of Object.values(await verdicts(refused))) {
      for (const verdict of Object.values(levels)) assert.ok(verdict === 'shopify_refused' || verdict === '-', JSON.stringify(levels));
    }
    assert.equal(refusalOfAll(refused), 'shopify_refused');
  }
});

test('the test subject of development (D-117 item 2): its rows, whenever they are - not Shopify, no cap, never "not registered"', async () => {
  const test = (fields) => ({subject: {kind: 'test', id: 'perf-script'}, person: null, owner: false, configured: false, allowAll: false, tools: new Map(), shopify: {}, ...fields});
  // Nothing set: nothing - as a person without a row, not as one never registered.
  for (const levels of Object.values(await verdicts(test()))) {
    for (const verdict of Object.values(levels)) assert.ok(verdict === 'no_right' || verdict === '-', JSON.stringify(levels));
  }
  // The main checkbox, before the owner's settings and after: everything, writing too - the lab's once switched on.
  for (const configured of [false, true]) {
    const seen = await verdicts(test({configured, allowAll: true}));
    for (const toolId of [CORE_TOOLS.VIEW, CORE_TOOLS.INLINE_EDIT, CORE_TOOLS.BULK_EDIT, CORE_TOOLS.BULK_ROLLBACK, LATER, MANAGE]) {
      assert.equal(seen[toolId].read, true, `${toolId}, configured ${configured}`);
    }
    assert.equal(seen[CORE_TOOLS.BULK_EDIT]['read+write'], true);
    assert.deepEqual(seen[LAB], {read: 'lab_off', 'read+write': 'lab_off'});
    assert.deepEqual((await verdicts(test({configured, allowAll: true}), [LAB], {shop: labOn}))[LAB], {read: true, 'read+write': true});
    assert.equal(refusalOfAll(test({configured, allowAll: true})), null, 'Diagnostics');
  }
  // Rows by tool: as given.
  const rows = await verdicts(test({tools: new Map([[CORE_TOOLS.VIEW, 'read'], [CORE_TOOLS.BULK_EDIT, 'read']])}), [CORE_TOOLS.VIEW, CORE_TOOLS.BULK_EDIT, CORE_TOOLS.INLINE_EDIT]);
  assert.deepEqual(rows, {
    [CORE_TOOLS.VIEW]: {read: true, 'read+write': '-'},
    [CORE_TOOLS.BULK_EDIT]: {read: true, 'read+write': 'no_right'},
    [CORE_TOOLS.INLINE_EDIT]: {read: 'no_right', 'read+write': 'no_right'},
  });
  assert.equal(refusalOfAll(test({tools: new Map([[CORE_TOOLS.VIEW, 'read']])})), 'no_right');
});

test('an agent (§2.4): no Shopify behind it - nothing before the settings, its rows after, no cap', async () => {
  const agent = {subject: {kind: 'agent', id: 'key-1'}, person: null, owner: false, configured: false, allowAll: false, tools: new Map([[CORE_TOOLS.BULK_EDIT, 'read+write']]), shopify: {}};
  assert.equal(refusalOf(agent, registry.get(CORE_TOOLS.BULK_EDIT), 'read'), 'no_right');
  assert.equal(refusalOf({...agent, configured: true}, registry.get(CORE_TOOLS.BULK_EDIT), 'read+write'), null);
  assert.equal(grantedLevel({...agent, configured: true}, registry.get(CORE_TOOLS.VIEW)), null);
});

test('open (an emergency rollback) and the system: every right, nothing read - the shop\'s plan and lab still in force (R-68 a)', async () => {
  // A context whose every read fails: open and the system read nothing.
  const ctx = {repo: new Proxy({}, {get: () => {
    throw new Error('read');
  }})};
  const opened = await rightsOf(ctx, personSubject('42'), openConfig);
  assert.equal(opened.open, true);
  const system = await rightsOf(ctx, personSubject(null), enforce);
  assert.equal(system.system, true);
  for (const rights of [opened, system]) {
    for (const levels of Object.values(await verdicts({...rights, subject: rights.subject}, undefined, {shop: labOn}))) {
      for (const verdict of Object.values(levels)) assert.ok(verdict === true || verdict === '-');
    }
    // ACCESS_RIGHTS=open opens the rights of people, not the shop's plan or lab.
    assert.deepEqual((await verdicts({...rights, subject: rights.subject}, [LAB]))[LAB], {read: 'lab_off', 'read+write': 'lab_off'});
    assert.equal(refusalOfAll(rights), null);
  }
});

// Stage 9, step 2 (tenant/020): the probe of inventory read from the person,
// and a person whom Shopify lets change only SKUs and barcodes still writes
// something - the mass operation is theirs to use; the fields cap the rest.
test('the probe of inventory: read from the person; Shopify letting only the SKU and the barcode is still writing something', async () => {
  const ctx = {repo: asTenantRepo({
    people: {byId: async () => ({user_id: '42', account_owner: false, shopify_scope: 'read_products,write_products', shopify_edits_products: 0, shopify_edits_prices: 0, shopify_edits_inventory: 1})},
    options: {get: async (key, fallback) => fallback},
    access: {of: async () => ({allowAll: false, tools: new Map()})},
  })};
  const rights = await rightsOf(ctx, personSubject('42'), enforce);
  assert.deepEqual(rights.probes, {products: false, prices: false, inventory: true});
  assert.deepEqual((await verdicts(rights, [CORE_TOOLS.BULK_EDIT]))[CORE_TOOLS.BULK_EDIT], {read: true, 'read+write': true});
  const none = personRights({probes: {products: false, prices: false, inventory: false}});
  assert.deepEqual((await verdicts(none, [CORE_TOOLS.BULK_EDIT]))[CORE_TOOLS.BULK_EDIT], {read: true, 'read+write': 'shopify_scope'});
});

test('rightsOf: the person, whether the owner saved the settings, the subject\'s rows; nobody - a request with no person - reads no person', async () => {
  const asked = [];
  const ctx = {repo: asTenantRepo({
    people: {byId: async (id) => {
      asked.push(['person', id]);
      return id === '42' ? {user_id: '42', account_owner: false, shopify_scope: 'read_products,write_products'} : null;
    }},
    options: {get: async (key, fallback) => {
      asked.push(['option', key]);
      return key === ACCESS_CONFIGURED_OPTION ? {by: '1'} : fallback;
    }},
    access: {of: async (kind, id) => {
      asked.push(['access', kind, id]);
      return {allowAll: true, tools: new Map([[CORE_TOOLS.VIEW, 'read']])};
    }},
  })};
  const rights = await rightsOf(ctx, personSubject('42'), enforce);
  assert.equal(rights.owner, false);
  assert.equal(rights.configured, true);
  assert.equal(rights.allowAll, true);
  assert.equal(rights.tools.get(CORE_TOOLS.VIEW), 'read');
  assert.deepEqual(rights.shopify, {products: 'read+write'});
  assert.deepEqual(asked.sort(), [['access', 'person', '42'], ['option', ACCESS_CONFIGURED_OPTION], ['person', '42']]);

  asked.length = 0;
  const nobody = await rightsOf(ctx, {kind: 'person', id: null}, enforce);
  assert.equal(nobody.person, null);
  assert.deepEqual(asked, [['option', ACCESS_CONFIGURED_OPTION]]);
  const error = await caughtAsync(() => checkAccess({registry, toolId: CORE_TOOLS.VIEW, level: 'read', subject: nobody.subject, rights: nobody}));
  assert.ok(error instanceof AccessDeniedError);
  assert.equal(error.code, 'not_registered');
  assert.equal((await caughtAsync(() => checkAccess({registry: null, toolId: ALL_TOOLS, level: 'read', subject: nobody.subject, rights: nobody})))?.code, 'not_registered');

  // The test subject: its own rows, no person read (D-117 item 2).
  asked.length = 0;
  const tester = await rightsOf(ctx, {kind: 'test', id: 'perf-script'}, enforce);
  assert.equal(tester.person, null);
  assert.equal(tester.allowAll, true);
  assert.deepEqual(asked.sort(), [['access', 'test', 'perf-script'], ['option', ACCESS_CONFIGURED_OPTION]]);
  assert.equal((await checkAccess({registry, toolId: CORE_TOOLS.BULK_EDIT, level: 'read+write', subject: tester.subject, rights: tester})).subject.kind, 'test');
});

test('who a request and an author are: the scripts\' sub is the test subject in development only', async () => {
  const {subjectOf, actorSubject, TEST_SUBJECT_ID} = await import('../src/core/access/check.js');
  assert.equal(TEST_SUBJECT_ID, 'perf-script');
  assert.deepEqual(subjectOf({userId: 'perf-script', testSubject: true}), {kind: 'test', id: 'perf-script'});
  assert.deepEqual(subjectOf({userId: 'perf-script', testSubject: false}), {kind: 'person', id: 'perf-script'});
  const dev = testConfig({NODE_ENV: 'development'});
  assert.deepEqual(actorSubject('perf-script', dev), {kind: 'test', id: 'perf-script'});
  assert.deepEqual(actorSubject('perf-script', testConfig({NODE_ENV: 'production'})), {kind: 'person', id: 'perf-script'});
  assert.deepEqual(actorSubject('42', dev), {kind: 'person', id: '42'});
  assert.deepEqual(actorSubject(null, dev), {kind: 'system', id: null});
});
