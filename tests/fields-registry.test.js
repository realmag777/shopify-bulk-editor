import test from 'node:test';
import assert from 'node:assert/strict';

import {
  loadCoreFields,
  buildFieldRegistry,
  validateField,
  FieldRegistry,
  FIELD_TYPES,
  ENTITIES,
  FIELD_PROBES,
  probeOfField,
} from '../src/core/fields/registry.js';
import {Hooks} from '../src/core/hooks.js';
import {ExtensionRegistry, createApi} from '../src/core/extensions/loader.js';
import {loadFieldMap} from '../src/connectors/shopify/mapper.js';
import {testConfig, silentLog} from './helpers/env.js';
import {asTenantRepo} from './helpers/fakes.js';

function recordingLog() {
  const warnings = [];
  return {
    warnings,
    debug() {}, info() {}, error() {},
    warn: (message, data) => warnings.push({message, data}),
    child() { return this; },
  };
}

function validField(overrides = {}) {
  return {
    key: 'ext_field',
    entity: 'product',
    type: 'string',
    label: 'Ext field',
    description: 'A field contributed by an extension, for testing.',
    ...overrides,
  };
}

// Q-047, D-091: api.addFields goes through the gated fields.registry filter,
// as api.addTool does - the loader's own gate, reached through a registry
// built the way loadExtensions builds one.
test('api.addFields: the fields are in a shop\'s registry only while the shop has the extension enabled', async () => {
  const hooks = new Hooks();
  const registry = new ExtensionRegistry({config: testConfig(), log: silentLog(), hooks});
  createApi(registry, {slug: 'fieldmaker', name: 'Fieldmaker', core: false})
    .addFields([validField({key: 'fieldmaker_note'}), validField({key: 'price'})]);
  const enabled = {repo: asTenantRepo({options: {get: async () => ['fieldmaker']}})};
  const disabled = {repo: asTenantRepo({options: {get: async () => []}})};

  const log = recordingLog();
  const on = await buildFieldRegistry({hooks, ctx: enabled, log});
  assert.equal(on.get('fieldmaker_note')?.ext, 'fieldmaker');
  assert.equal(on.get('price').ext, null, 'a core field is not redefined by an extension');
  assert.deepEqual(log.warnings.map((w) => [w.message, w.data.field]), [['Field ignored: key already in the registry', 'price']]);

  assert.equal((await buildFieldRegistry({hooks, ctx: disabled})).get('fieldmaker_note'), null);
});

test('the core registry holds exactly the eight fields of stages 0-4 and the barcode of stage 9', () => {
  const fields = loadCoreFields();
  const keys = fields.map((f) => f.key);

  assert.deepEqual(keys.sort(), [
    'barcode',
    'compare_at_price',
    'price',
    'product_type',
    'sku',
    'status',
    'tags',
    'title',
    'vendor',
  ]);
});

test('every core field describes itself well enough to be used', () => {
  for (const field of loadCoreFields()) {
    assert.deepEqual(validateField(field), [], `field ${field.key}`);
    assert.ok(ENTITIES.includes(field.entity));
    assert.ok(FIELD_TYPES.includes(field.type));
    // The description is what an AI agent reads before touching the field. A
    // one-word label restated is not a description.
    assert.ok(field.description.length > 30, `field ${field.key} needs a real description`);
  }
});

// HOOKS_AND_EXTENSIONS, section 4: editable on stage 3 are title and price,
// everything else is read-only until a decision says otherwise.
test('editable: title and price; since stage 9 the status, the vendor and the type - their probe not yet confirmed', () => {
  const editable = loadCoreFields().filter((f) => f.editable).map((f) => f.key);
  assert.deepEqual(editable.sort(), ['barcode', 'compare_at_price', 'price', 'product_type', 'sku', 'status', 'tags', 'title', 'vendor']);
  const unconfirmed = loadCoreFields().filter((f) => !f.probe_confirmed).map((f) => f.key);
  assert.deepEqual(unconfirmed.sort(), ['barcode', 'compare_at_price', 'product_type', 'sku', 'status', 'tags', 'vendor']);
});

// D-121 item 2 (stage 9): a field whose probe no experiment has confirmed - no
// person but the owner writes it, though the probe's request carries it.
test('a probe not confirmed by an experiment decides nothing: probeOfField - null', () => {
  for (const key of ['status', 'vendor', 'product_type', 'tags']) {
    assert.equal(loadCoreFields().find((f) => f.key === key).probe, 'products', `${key} is written by the probe of products`);
    assert.equal(probeOfField(key), null, `${key} - no person but the owner yet`);
  }
  assert.equal(probeOfField('title'), 'products');
  assert.equal(loadCoreFields().find((f) => f.key === 'title').probe_confirmed, true, 'confirmed unless said otherwise');
  assert.match(validateField(validField({probe: 'products', probe_confirmed: 'no'})).join(';'), /probe_confirmed is true or false/);
});

// D-121, D-122: who besides the owner writes a field is Shopify's answer to its
// probe with the person's own token. The fields we write today and their
// probes; compare-at price is in the probe of prices - the same mutation, both
// fields (D-122). A field with no probe checked - SKU - no person but the owner.
test('every editable field names its probe; title - products, price and compare-at price - prices; SKU and barcode - inventory (stage 9), not yet confirmed', () => {
  assert.deepEqual([...FIELD_PROBES], ['products', 'prices', 'inventory']);
  const probes = Object.fromEntries(loadCoreFields().map((field) => [field.key, field.probe]));
  assert.equal(probes.title, 'products');
  assert.equal(probes.price, 'prices');
  assert.equal(probes.compare_at_price, 'prices');
  assert.equal(probes.sku, 'inventory');
  assert.equal(probes.barcode, 'inventory');
  // The compare-at price is written since stage 9, step 2b, in the probe of
  // prices - not yet confirmed by an experiment (M9-2, experiment 3).
  assert.deepEqual([probeOfField('title'), probeOfField('price'), probeOfField('compare_at_price'), probeOfField('sku'), probeOfField('barcode'), probeOfField('nope')], ['products', 'prices', null, null, null, null]);
  assert.match(validateField(validField({editable: true})).join(';'), /an editable field names its probe/);
  assert.deepEqual(validateField(validField({editable: true, probe: null})), [], 'none checked yet - said so');
  assert.match(validateField(validField({probe: 'skus'})).join(';'), /probe must be one of products, prices, inventory/);
});

test('every core field has a Shopify mapping, and every mapping has a field', () => {
  const fieldKeys = loadCoreFields().map((f) => f.key).sort();
  const mapKeys = Object.keys(loadFieldMap().fields).sort();

  assert.deepEqual(mapKeys, fieldKeys);
});

test('a field is rejected when it cannot be understood', () => {
  assert.deepEqual(validateField(null), ['not an object']);

  assert.ok(validateField(validField({key: 'Not Snake Case'})).length > 0);
  assert.ok(validateField(validField({entity: 'order'})).length > 0);
  assert.ok(validateField(validField({type: 'colour'})).length > 0);
  assert.ok(validateField(validField({label: ''})).length > 0);
  assert.ok(validateField(validField({description: undefined})).length > 0);

  // An enum without options would render an empty select and validate nothing.
  assert.ok(validateField(validField({type: 'enum'})).length > 0);
  assert.deepEqual(validateField(validField({type: 'enum', options: ['A']})), []);
});

test('an extension can add a field through the fields.registry filter', async () => {
  const hooks = new Hooks();
  hooks.addFilter('fields.registry', (fields) => [...fields, validField()], 10, 'ext-test');

  const registry = await buildFieldRegistry({hooks});

  // Nine core fields since stage 9 (the barcode), and the extension's.
  assert.equal(registry.size, 10);
  assert.ok(registry.has('ext_field'));
  assert.equal(registry.get('ext_field').entity, 'product');
});

// An extension redefining `price` would also redefine what the write path
// validates before sending a price to Shopify. It is refused, loudly.
test('an extension cannot redefine a core field', async () => {
  const log = recordingLog();
  const hooks = new Hooks();
  hooks.addFilter(
    'fields.registry',
    (fields) => [...fields, validField({key: 'price', label: 'Hijacked', editable: true})],
    10,
    'ext-test'
  );

  const registry = await buildFieldRegistry({hooks, log});

  assert.equal(registry.size, 9);
  assert.equal(registry.get('price').label, 'Price');
  assert.equal(log.warnings.length, 1);
  assert.equal(log.warnings[0].data.field, 'price');
});

test('a malformed extension field is dropped, not thrown', async () => {
  const log = recordingLog();
  const registry = await buildFieldRegistry({
    extraFields: [validField({type: 'nonsense', ext: 'ext-test'})],
    log,
  });

  assert.equal(registry.size, 9);
  assert.equal(log.warnings.length, 1);
  assert.equal(log.warnings[0].data.ext, 'ext-test');
});

test('a filter that returns nothing usable leaves the core registry intact', async () => {
  const hooks = new Hooks();
  hooks.addFilter('fields.registry', () => null, 10, 'ext-test');

  const registry = await buildFieldRegistry({hooks});
  assert.equal(registry.size, 9);
});

test('the registry answers the questions the table and the write path ask', () => {
  const registry = new FieldRegistry(loadCoreFields());

  assert.deepEqual(registry.keys('variant').sort(), ['barcode', 'compare_at_price', 'price', 'sku']);
  assert.equal(registry.forEntity('product').length, 5);
  assert.deepEqual(registry.editable().map((f) => f.key).sort(), ['barcode', 'compare_at_price', 'price', 'product_type', 'sku', 'status', 'tags', 'title', 'vendor']);
  assert.equal(registry.get('nope'), null);
  assert.equal(registry.has('nope'), false);
  // The key is the mirror column, and that is stated in one place.
  assert.equal(registry.column('compare_at_price'), 'compare_at_price');
});

test('registry entries are frozen, so a page handler cannot edit the shared description', () => {
  const registry = new FieldRegistry(loadCoreFields());
  const field = registry.get('title');

  assert.throws(() => {
    field.editable = false;
  }, TypeError);
});
