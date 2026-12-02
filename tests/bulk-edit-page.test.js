// The panel of a mass operation (stage 5, step 2; public/app/bulk-edit.js):
// the form made into a request, the answers into words, and the panel itself
// on the fake DOM - the preview asked for, the totals and the items drawn as
// text, the confirmation sent with the typed number.

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {installFakeDom} from './helpers/fake-dom.js';

const document = installFakeDom();
const lang = JSON.parse(readFileSync(new URL('../languages/en.json', import.meta.url), 'utf8'));
globalThis.SBE = {lang};
// The layout's shade, which a sidebar darkens (views/layout.html).
const shade = document.createElement('div');
shade.className = 'transparent-window';
document.body.appendChild(shade);

// Every request is recorded, answer() replies - all but GET /api/tools, what
// the person may do (stage 6), asked once a page: everything, unless a test
// hands the panel its own `access`.
const requests = [];
let answer = () => new Response('{"error":"not_found"}', {status: 404});
globalThis.fetch = async (path, options = {}) => {
  if (path === '/api/tools') {
    const tools = ['catalog.view', 'catalog.edit.inline', 'catalog.bulk.edit', 'catalog.bulk.rollback'].map((id) => ({id, access: {read: true, 'read+write': true}}));
    return new Response(JSON.stringify({tools}), {status: 200});
  }
  requests.push({path, method: options.method, body: options.body === undefined ? undefined : JSON.parse(options.body)});
  return answer(path, options);
};
const json = (body, status = 200) => new Response(JSON.stringify(body), {status});
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const panel = await import('../public/app/bulk-edit.js');
const {previewRequest, durationText, estimateText, warningTexts, outcomeText, operationErrorText, ruleText, roundingsFor, currencyDigits, openBulkEdit} = panel;

// ─── The form as a request ────────────────────────────────────────────────────

// Stage 9: the status - one of four values; the vendor and the type as
// texts; "Clear" for the type, not for the vendor (S-95).
test('the status, the vendor and the type: their actions, their requests, and the status chosen from its four values', async () => {
  assert.deepEqual(previewRequest({scope: 'found', field: 'status', action: 'set', values: {value: 'UNLISTED'}}).body, {field: 'status', action: 'set', params: {value: 'UNLISTED'}, selection: {kind: 'search', search: ''}});
  assert.deepEqual(previewRequest({scope: 'found', field: 'status', action: 'set', values: {value: ''}}), {error: 'bulk.error.choose_status'});
  assert.deepEqual(previewRequest({scope: 'found', field: 'vendor', action: 'replace', values: {find: 'Acme', with: 'Acme Co'}}).body.params, {find: 'Acme', with: 'Acme Co'});
  assert.deepEqual(previewRequest({scope: 'found', field: 'product_type', action: 'clear', values: {}}).body.params, {});
  assert.deepEqual(previewRequest({scope: 'found', field: 'vendor', action: 'clear', values: {}}), {error: 'bulk.error.choose_action'});

  const sidebar = openBulkEdit({total: 3, currency: 'USD', locale: 'en'});
  const root = sidebar.content_container;
  const [fieldSelect, actionSelect] = root.querySelectorAll('select');
  assert.deepEqual([...fieldSelect.querySelectorAll('option')].map((o) => o.textContent), ['Title', 'Price', 'Status', 'Vendor', 'Type', 'Tags', 'Compare-at price', 'SKU', 'Barcode']);
  fieldSelect.value = 'status';
  fieldSelect.dispatchEvent(new Event('change'));
  assert.deepEqual([...actionSelect.querySelectorAll('option')].map((o) => o.textContent), ['Set to']);
  const values = root.querySelectorAll('.sbe-bulk-params select')[0];
  assert.deepEqual([...values.querySelectorAll('option')].map((o) => o.textContent), ['Choose a status', 'Active', 'Unlisted', 'Draft', 'Archived']);
  assert.equal(root.querySelector('.sbe-bulk-params label span').textContent, 'New status', 'its own words, not "New title"');
  // The preview, the details and the rollback write a status as the table does.
  assert.equal(panel.statusWords('UNLISTED'), 'Unlisted');
  const {valueFormat, operationText} = await import('../public/app/operations.js');
  assert.equal(valueFormat('status')('ARCHIVED'), 'Archived');
  assert.equal(valueFormat('vendor')('Acme'), 'Acme');
  fieldSelect.value = 'vendor';
  fieldSelect.dispatchEvent(new Event('change'));
  assert.deepEqual([...actionSelect.querySelectorAll('option')].map((o) => o.textContent), ['Set to', 'Replace text']);
  fieldSelect.value = 'product_type';
  fieldSelect.dispatchEvent(new Event('change'));
  assert.deepEqual([...actionSelect.querySelectorAll('option')].map((o) => o.textContent), ['Set to', 'Clear', 'Replace text']);
  actionSelect.value = 'clear';
  actionSelect.dispatchEvent(new Event('change'));
  assert.equal(root.querySelectorAll('.sbe-bulk-params input').length, 0, '"Clear" asks nothing');
  // Step 3: the tags - their own words for the actions, one input.
  fieldSelect.value = 'tags';
  fieldSelect.dispatchEvent(new Event('change'));
  assert.deepEqual([...actionSelect.querySelectorAll('option')].map((o) => o.textContent), ['Add tags', 'Remove tags', 'Replace all tags with']);
  assert.equal(root.querySelector('.sbe-bulk-params label span').textContent, 'Tags, separated by commas');
  // Step 2: the SKU and the barcode - set, clear, replace; their own words.
  for (const [field, words] of [['sku', 'New SKU'], ['barcode', 'New barcode']]) {
    fieldSelect.value = field;
    fieldSelect.dispatchEvent(new Event('change'));
    assert.deepEqual([...actionSelect.querySelectorAll('option')].map((o) => o.textContent), ['Set to', 'Clear', 'Replace text'], field);
    assert.equal(root.querySelector('.sbe-bulk-params label span').textContent, words);
  }
  assert.deepEqual(previewRequest({scope: 'found', field: 'sku', action: 'clear', values: {}}).body.params, {});
  assert.deepEqual(previewRequest({scope: 'found', field: 'barcode', action: 'set', values: {value: '0123'}}).body.params, {value: '0123'});
  sidebar.close();
  assert.deepEqual(previewRequest({scope: 'found', field: 'tags', action: 'add', values: {tags: 'sale, new'}}).body.params, {tags: 'sale, new'});
  assert.deepEqual(previewRequest({scope: 'found', field: 'tags', action: 'remove', values: {tags: ' , '}}), {error: 'bulk.error.tags'});
  assert.deepEqual(previewRequest({scope: 'found', field: 'tags', action: 'set', values: {tags: ''}}).body.params, {tags: ''}, 'replace with nothing - empties');
  assert.equal(operationText({description: {field: 'tags', action: 'add', params: {tags: 'new, sale'}}, products: {total: 2}}), 'Tags “new, sale” added — 2 products');
  assert.equal(operationText({description: {field: 'tags', action: 'set', params: {tags: ''}}, products: {total: 1}}), 'Tags cleared — 1 product');
  // R-219 (U3b, U4): replaced with a list, and removed - each its own words.
  assert.equal(operationText({description: {field: 'tags', action: 'set', params: {tags: 'a, b'}}, products: {total: 2}}), 'Tags replaced with “a, b” — 2 products');
  assert.equal(operationText({description: {field: 'tags', action: 'remove', params: {tags: 'sale'}}, products: {total: 2}}), 'Tags “sale” removed — 2 products');
  // A text value wraps; an amount stays on its line (the live check 28.10:
  // a list of tags squeezed the product's name into letters).
  const {valueClass} = await import('../public/app/operation-preview.js');
  assert.equal(valueClass('tags', 'sbe-bulk-value'), 'sbe-bulk-value sbe-value-text');
  assert.equal(valueClass('title', 'sbe-op-value'), 'sbe-op-value sbe-value-text');
  assert.equal(valueClass('price', 'sbe-bulk-value'), 'sbe-bulk-value');
  assert.equal(valueClass('compare_at_price', 'sbe-op-value'), 'sbe-op-value');
  const css = readFileSync(new URL('../public/css/operations.css', import.meta.url), 'utf8');
  assert.match(css, /\.sbe-bulk-value\.sbe-value-text[^{]*\{[^}]*white-space: normal/);
  // The item's status in the details: no word broken, wrapped at spaces (R-223).
  assert.match(css, /\.sbe-opdetails-table:not\(\.sbe-opdetails-report\) td:last-child \{\s*overflow-wrap: normal;\s*\}/);
});

test('the form becomes the request the API takes: which products, the action, its values', () => {
  assert.deepEqual(previewRequest({scope: 'checked', selectedIds: ['1', '2'], field: 'title', action: 'append', values: {text: ' (2026)'}}), {
    body: {field: 'title', action: 'append', params: {text: ' (2026)'}, selection: {kind: 'ids', ids: ['1', '2']}},
  });
  assert.deepEqual(previewRequest({scope: 'found', search: 'hat', field: 'title', action: 'replace', values: {find: 'Hat', with: 'Cap'}}).body, {
    field: 'title', action: 'replace', params: {find: 'Hat', with: 'Cap'}, selection: {kind: 'search', search: 'hat'},
  });
  // A percent as the admin's language types it.
  assert.deepEqual(previewRequest({scope: 'found', field: 'price', action: 'increase_percent', values: {percent: '12,5'}, locale: 'de', currency: 'EUR'}).body.params, {percent: '12.5'});
  assert.deepEqual(previewRequest({scope: 'found', field: 'price', action: 'decrease_fixed', values: {amount: '1.50'}, locale: 'en', currency: 'USD'}).body.params, {amount: '1.50'});
  assert.deepEqual(previewRequest({scope: 'found', field: 'price', action: 'round', values: {round: '.99'}}).body.params, {round: '.99'});

  assert.deepEqual(previewRequest({scope: 'checked', selectedIds: [], field: 'title', action: 'set', values: {value: 'x'}}), {error: 'bulk.error.nothing_checked'});
  assert.deepEqual(previewRequest({scope: 'found', field: 'title', action: 'increase_percent'}), {error: 'bulk.error.choose_action'});
  assert.deepEqual(previewRequest({scope: 'found', field: 'price', action: 'increase_percent', values: {percent: 'ten'}}), {error: 'bulk.error.percent'});
  assert.deepEqual(previewRequest({scope: 'found', field: 'price', action: 'increase_fixed', values: {amount: '-1'}}), {error: 'bulk.error.amount'});
  assert.deepEqual(previewRequest({scope: 'found', field: 'price', action: 'round', values: {}}), {error: 'bulk.error.choose_rule'});
});

// Stage 9, step 4 (R-213 b, e): the table's filters go with the selection of
// either kind, and the panel says them - a forgotten filter does not narrow
// an operation unseen.
test('the table\'s filters go with either kind of selection, and the panel says them', () => {
  const filters = {price_max: '10', sku_empty: true};
  assert.deepEqual(previewRequest({scope: 'found', search: 'hat', filters, field: 'title', action: 'set', values: {value: 'x'}}).body.selection,
    {kind: 'search', search: 'hat', filters});
  assert.deepEqual(previewRequest({scope: 'checked', selectedIds: ['7'], filters, field: 'price', action: 'round', values: {round: '.99'}}).body.selection,
    {kind: 'ids', ids: ['7'], filters});
  assert.deepEqual(previewRequest({scope: 'found', filters: {}, field: 'title', action: 'set', values: {value: 'x'}}).body.selection,
    {kind: 'search', search: ''}, 'no filters - no key');

  const scopeWords = (options) => {
    const root = openBulkEdit({currency: 'USD', locale: 'en', ...options}).content_container;
    return {
      radios: [...root.querySelectorAll('.sbe-bulk-scope label span')].map((span) => span.textContent),
      filters: root.querySelector('.sbe-bulk-filters')?.textContent ?? null,
    };
  };
  assert.deepEqual(scopeWords({total: 4, filters, filtersText: 'price up to $10.00; a variant without SKU'}), {
    radios: ['The checked rows (0)', 'Everything the filters find (4)'],
    filters: 'Filters: price up to $10.00; a variant without SKU. Prices, compare-at prices, SKUs and barcodes change only on the variants these filters let through.',
  });
  assert.deepEqual(scopeWords({total: 2, search: 'hat', filters, filtersText: 'no SKU'}).radios[1], 'Everything the search finds (2): hat');
  assert.deepEqual(scopeWords({total: 9}), {radios: ['The checked rows (0)', 'Every product (9)'], filters: null});
});

// D-095: a rule only when the person ticked it.
test('a rule of rounding goes with the request only when it is ticked', () => {
  const base = {scope: 'found', field: 'price', action: 'increase_percent', locale: 'en', currency: 'USD'};
  assert.deepEqual(previewRequest({...base, values: {percent: '10', rounding: false, round: '.99'}}).body.params, {percent: '10'});
  assert.deepEqual(previewRequest({...base, values: {percent: '10', rounding: true, round: '.99'}}).body.params, {percent: '10', round: '.99'});
  assert.deepEqual(previewRequest({...base, values: {percent: '10', rounding: true, round: ''}}), {error: 'bulk.error.choose_rule'});
  // The rules a currency has: none for JPY.
  assert.equal(currencyDigits('JPY'), 0);
  assert.deepEqual(roundingsFor(currencyDigits('JPY')), []);
  assert.equal(roundingsFor(currencyDigits('USD')).length, 13);
  assert.equal(ruleText('up_0.05'), 'Up to 0.05');
  assert.equal(ruleText('.99'), 'Up to the ending .99');
});

// R-216: the preview of a status writes it as the table does - "Draft",
// "Unlisted" - not as Shopify spells it (the live check 28.10, 00:17).
test('the preview of a status: its rows say "Draft" and "Unlisted"', async () => {
  const draft = {id: '11', status: 'ready', expired: false, field: 'status', totals: {products: 1, productsChanging: 1, productsUnchanged: 0, items: 1, change: 1, same: 0, invalid: 0, reasons: {}}};
  answer = (path) => {
    if (path === '/api/operations/preview') return json({draft, estimate: {minutes: 1, restoreRate: 100, restoreRateKnown: true}});
    if (path.startsWith('/api/operations/drafts/11/items')) {
      return json({total: 1, page: 1, perPage: 50, rows: [{seq: 0, productId: '1', variantId: null, productTitle: 'Hat', variantTitle: null, oldValue: 'DRAFT', newValue: 'UNLISTED', outcome: 'change', reason: null, extension: null}]});
    }
    return json({error: 'not_found'}, 404);
  };
  const sidebar = openBulkEdit({selectedIds: ['1'], total: 1, currency: 'USD', locale: 'en'});
  const root = sidebar.content_container;
  const [fieldSelect, actionSelect] = root.querySelectorAll('select');
  fieldSelect.value = 'status';
  fieldSelect.dispatchEvent(new Event('change'));
  actionSelect.value = 'set';
  const value = root.querySelector('.sbe-bulk-params select');
  value.value = 'UNLISTED';
  root.querySelector('button').click();
  await settle();
  const cells = [...root.querySelectorAll('.sbe-bulk-table td.sbe-bulk-value')].map((td) => td.textContent);
  assert.deepEqual(cells, ['Draft', 'Unlisted']);
  // R-220 (a): the cells themselves wrap as text (the fix of «Backpac k»).
  assert.deepEqual([...root.querySelectorAll('.sbe-bulk-table td.sbe-bulk-value')].map((td) => td.className), ['sbe-bulk-value sbe-value-text', 'sbe-bulk-value sbe-value-text']);
  // A text's heading reads from the left, above it (the live check 01:10).
  const heads = [...root.querySelectorAll('.sbe-bulk-table th.sbe-bulk-value')];
  assert.deepEqual(heads.map((th) => th.className), ['sbe-bulk-value sbe-value-text', 'sbe-bulk-value sbe-value-text']);
  sidebar.close();
});

// The admin check 28.10 (F-1): the status previewed, the field changed to
// Tags - the old preview and its confirmation stayed under the new form.
test('a change of the form takes the preview and its confirmation away; an answer to an older request is not drawn (F-1)', async () => {
  const draft = {id: '13', status: 'ready', expired: false, field: 'status', totals: {products: 1, productsChanging: 1, productsUnchanged: 0, items: 1, change: 1, same: 0, invalid: 0, reasons: {}}};
  let release = null;
  answer = (path) => {
    if (path === '/api/operations/preview') {
      if (release === null) return json({draft, estimate: {minutes: 1, restoreRate: 100, restoreRateKnown: true}});
      return new Promise((resolve) => { release = () => resolve(json({draft, estimate: {minutes: 1, restoreRate: 100, restoreRateKnown: true}})); });
    }
    if (path.startsWith('/api/operations/drafts/13/items')) {
      return json({total: 1, page: 1, perPage: 50, rows: [{seq: 0, productId: '1', variantId: null, productTitle: 'Hat', variantTitle: null, oldValue: 'DRAFT', newValue: 'UNLISTED', outcome: 'change', reason: null, extension: null}]});
    }
    return json({error: 'not_found'}, 404);
  };
  const sidebar = openBulkEdit({selectedIds: ['1'], total: 3, currency: 'USD', locale: 'en'});
  const root = sidebar.content_container;
  const [fieldSelect, actionSelect] = root.querySelectorAll('select');
  const result = root.querySelector('.sbe-bulk-result');
  const previewStatus = () => {
    fieldSelect.value = 'status';
    fieldSelect.dispatchEvent(new Event('change'));
    root.querySelector('.sbe-bulk-params select').value = 'UNLISTED';
    root.querySelector('button').click();
  };
  const shown = () => result.querySelectorAll('.sbe-bulk-table td').length > 0;

  // Each way the form changes - the field, the action, a value, the products.
  const changes = {
    field: () => { fieldSelect.value = 'tags'; fieldSelect.dispatchEvent(new Event('change')); },
    action: () => { actionSelect.dispatchEvent(new Event('change')); },
    value: () => { root.querySelector('.sbe-bulk-params select').dispatchEvent(new Event('change')); },
    products: () => { root.querySelector('input[value="found"]').dispatchEvent(new Event('change')); },
  };
  for (const [name, change] of Object.entries(changes)) {
    previewStatus();
    await settle();
    assert.ok(shown(), `${name}: the preview is drawn first`);
    change();
    assert.equal(result.textContent, '', `${name}: the preview and its confirmation are gone`);
    assert.equal(result.querySelector('input'), null, `${name}: no confirmation field`);
  }

  // An answer that comes after the form changed is not drawn.
  release = () => {};
  previewStatus();
  await settle();
  changes.field();
  release();
  await settle();
  assert.equal(shown(), false, 'the late answer is dropped');
  assert.equal(result.textContent, '');
  sidebar.close();
});

// D-128: a large preview built in the background - the words while it builds,
// the wait for its draft, and the panel through it.
test('a preview building in the background: N of M products, "starting" before the job counted, "waiting" when stuck; the wait ends ready, null when the form moved on, an error when it failed', async () => {
  const {buildingText, awaitBuilt} = await import('../public/app/operation-preview.js');
  assert.equal(buildingText({done: 1500, total: 2000, stuck: false}), 'Preparing the preview: 1,500 of 2,000 products.');
  assert.equal(buildingText({done: 2100, total: 2000, stuck: false}), 'Preparing the preview: 2,000 of 2,000 products.', 'never past M');
  assert.equal(buildingText({done: 0, total: null, stuck: false}), 'Preparing the preview…');
  // Stuck: what to do, nothing promised (R-268).
  assert.equal(buildingText({done: 5, total: 9, stuck: true}), 'The preview is waiting for Mintwort\'s background work and has not moved for a minute. If it still does not move in a few minutes, close this and preview again.');

  const building = (done) => ({draft: {id: '7', status: 'building', progress: {done, total: 2, stuck: false}}});
  const ready = {draft: {id: '7', status: 'ready'}, estimate: {minutes: 1}};
  const answers = [building(1), ready];
  const seen = [];
  const polled = [];
  const wait = async () => {};
  const done = await awaitBuilt(building(0), {poll: async (id) => { polled.push(id); return answers.shift(); }, onProgress: (p) => seen.push(p.done), wait});
  assert.deepEqual([done, seen, polled], [ready, [0, 1], ['7', '7']]);
  // The form moved on: the wait stops, null - nothing more is asked.
  let current = true;
  const stopped = await awaitBuilt(building(0), {poll: async () => { current = false; return building(1); }, current: () => current, wait});
  assert.equal(stopped, null);
  // Moved on while the first answer was on its way (R-266): nothing drawn,
  // nothing asked.
  const drawn = [];
  assert.equal(await awaitBuilt(building(0), {poll: async () => ready, onProgress: (p) => drawn.push(p), current: () => false, wait}), null);
  assert.deepEqual(drawn, []);
  // Moved on during the pause: the draft is not asked at all.
  let asked = 0;
  current = true;
  const before = await awaitBuilt(building(0), {poll: async () => { asked += 1; return ready; }, onProgress: () => { current = false; }, current: () => current, wait});
  assert.deepEqual([before, asked], [null, 0]);
  // Failed: an error with its code, in the words of operationErrorText.
  const failed = await awaitBuilt({draft: {id: '7', status: 'failed', failure: 'internal'}}, {poll: async () => null, wait}).catch((error) => error);
  assert.equal(failed.code, 'preview_failed');
  assert.equal(operationErrorText(failed), 'The preview could not be prepared. Try again.');
  assert.equal(operationErrorText({code: 'preview_not_queued'}), 'The preview could not be started. Try again in a minute.');
});

// R-266: the form changed while the POST of a large preview was on its way -
// its "Preparing…" must not land under the new form.
test('the form changed while a large preview\'s POST was on its way: no "Preparing…" under the new form, the draft never asked', {timeout: 10_000}, async () => {
  let polled = 0;
  answer = (path) => {
    if (path === '/api/operations/preview') {
      return new Promise((resolve) => setTimeout(() => resolve(json({draft: {id: '31', status: 'building', progress: {done: 0, total: 120000, stuck: false}}}, 202)), 150));
    }
    if (path === '/api/operations/drafts/31') polled += 1;
    return json({error: 'not_found'}, 404);
  };
  const sidebar = openBulkEdit({selectedIds: ['1'], total: 1, currency: 'USD', locale: 'en'});
  const root = sidebar.content_container;
  const [fieldSelect] = root.querySelectorAll('select');
  fieldSelect.value = 'price';
  fieldSelect.dispatchEvent(new Event('change'));
  root.querySelector('.sbe-bulk-params input').value = '10';
  root.querySelector('button').click();
  await settle();
  fieldSelect.value = 'title';
  fieldSelect.dispatchEvent(new Event('change'));
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  assert.equal(root.querySelector('.sbe-bulk-building'), null);
  assert.equal(root.querySelector('.sbe-bulk-result').textContent, '');
  assert.equal(polled, 0);
  sidebar.close();
});

test('the panel through a background build: 202 - the line "Preparing…", the draft asked again, then the preview as ever', {timeout: 10_000}, async () => {
  const totals = {products: 2, productsChanging: 2, productsUnchanged: 0, items: 2, change: 2, same: 0, invalid: 0, reasons: {}};
  let asked = 0;
  answer = (path, options) => {
    if (path === '/api/operations/preview') return json({draft: {id: '21', status: 'building', progress: {done: 0, total: 2, stuck: false}}}, 202);
    if (path === '/api/operations/drafts/21') {
      asked += 1;
      return json({draft: {id: '21', status: 'ready', expired: false, field: 'title', totals}, estimate: {minutes: 1, restoreRate: 100, restoreRateKnown: true}});
    }
    if (path.startsWith('/api/operations/drafts/21/items')) {
      return json({total: 2, page: 1, perPage: 50, rows: [
        {seq: 0, productId: '1', variantId: null, productTitle: 'Hat', variantTitle: null, oldValue: 'Hat', newValue: 'Hat!', outcome: 'change', reason: null, extension: null},
        {seq: 1, productId: '2', variantId: null, productTitle: 'Cap', variantTitle: null, oldValue: 'Cap', newValue: 'Cap!', outcome: 'change', reason: null, extension: null},
      ]});
    }
    return json({error: 'not_found'}, 404);
  };
  const sidebar = openBulkEdit({selectedIds: ['1', '2'], total: 2, currency: 'USD', locale: 'en'});
  const root = sidebar.content_container;
  const [fieldSelect, actionSelect] = root.querySelectorAll('select');
  fieldSelect.value = 'title';
  fieldSelect.dispatchEvent(new Event('change'));
  actionSelect.value = 'append';
  actionSelect.dispatchEvent(new Event('change'));
  root.querySelector('.sbe-bulk-params input').value = '!';
  root.querySelector('button').click();
  await settle();
  assert.equal(root.querySelector('.sbe-bulk-building').textContent, 'Preparing the preview: 0 of 2 products.');
  assert.equal(root.querySelector('.sbe-bulk-confirm'), null, 'nothing to confirm while it builds');
  for (let i = 0; i < 40 && asked === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  await settle();
  await settle();
  assert.equal(asked, 1);
  assert.match(root.querySelector('.sbe-bulk-result').textContent, /Will change: 2 products/);
  sidebar.close();
});

// Stage 9, step 2b (R-212 e): a compare-at price not above the price is
// written, but said - how many in the totals, and by its row.
test('the preview of a compare-at price: the count of those not above the price, and the row\'s own words', async () => {
  const draft = {id: '12', status: 'ready', expired: false, field: 'compare_at_price', totals: {products: 1, productsChanging: 1, productsUnchanged: 0, items: 2, change: 2, same: 0, invalid: 0, reasons: {}, notes: {at_or_below_price: 1}}};
  answer = (path) => {
    if (path === '/api/operations/preview') return json({draft, estimate: {minutes: 1, restoreRate: 100, restoreRateKnown: true}});
    if (path.startsWith('/api/operations/drafts/12/items')) {
      return json({total: 2, page: 1, perPage: 50, rows: [
        {seq: 0, productId: '1', variantId: '11', productTitle: 'Hat', variantTitle: 'S', oldValue: null, newValue: '25.00', outcome: 'change', reason: null, extension: null},
        {seq: 1, productId: '1', variantId: '12', productTitle: 'Hat', variantTitle: 'M', oldValue: '20.00', newValue: '25.00', outcome: 'change', reason: 'at_or_below_price', extension: null},
      ]});
    }
    return json({error: 'not_found'}, 404);
  };
  const sidebar = openBulkEdit({selectedIds: ['1'], total: 1, currency: 'USD', locale: 'en', formatMoney: (v) => `$${Number(v).toFixed(2)}`});
  const root = sidebar.content_container;
  const [fieldSelect, actionSelect] = root.querySelectorAll('select');
  fieldSelect.value = 'compare_at_price';
  fieldSelect.dispatchEvent(new Event('change'));
  assert.deepEqual([...actionSelect.querySelectorAll('option')].map((o) => o.textContent).slice(0, 3), ['Set to', 'Clear', 'Set from the price, raised by a percent']);
  actionSelect.value = 'set';
  actionSelect.dispatchEvent(new Event('change'));
  root.querySelector('.sbe-bulk-params input[type="text"]').value = '25';
  root.querySelector('button').click();
  await settle();
  const totals = [...root.querySelectorAll('.sbe-bulk-totals li')].map((li) => li.textContent);
  assert.ok(totals.includes('Compare-at price not above the price - Shopify shows no sale for it: 1 value'), totals.join(' | '));
  const results = [...root.querySelectorAll('.sbe-bulk-table tr')].slice(1).map((tr) => [...tr.querySelectorAll('td')].at(-1).textContent);
  assert.deepEqual(results, ['Will change', 'Will change (not above the price - no sale shown)']);
  // R-226: the values of a compare-at price in the shop's currency.
  const values = [...root.querySelectorAll('.sbe-bulk-table tr')].slice(1).map((tr) => [...tr.querySelectorAll('td')].slice(2, 4).map((td) => td.textContent));
  assert.deepEqual(values, [['—', '$25.00'], ['$20.00', '$25.00']]);
  // "Clear" asks nothing; "set from the price" asks a percent and offers a rule.
  actionSelect.value = 'clear';
  actionSelect.dispatchEvent(new Event('change'));
  assert.equal(root.querySelectorAll('.sbe-bulk-params input').length, 0, '"Clear" asks nothing');
  actionSelect.value = 'from_price';
  actionSelect.dispatchEvent(new Event('change'));
  assert.equal(root.querySelector('.sbe-bulk-params label span').textContent, 'Percent');
  assert.ok(root.querySelector('.sbe-bulk-rounding input[type="checkbox"]'), 'a rule may be ticked');
  sidebar.close();
  assert.deepEqual(previewRequest({scope: 'found', field: 'compare_at_price', action: 'from_price', values: {percent: '20'}, locale: 'en', currency: 'USD'}).body.params, {percent: '20'});
  assert.deepEqual(previewRequest({scope: 'found', field: 'compare_at_price', action: 'from_price', values: {percent: '20', rounding: true, round: '.99'}, locale: 'en', currency: 'USD'}).body.params, {percent: '20', round: '.99'}, 'the rule goes with it');
  assert.deepEqual(previewRequest({scope: 'found', field: 'compare_at_price', action: 'clear', values: {}}).body.params, {});
});

// ─── Answers as words ─────────────────────────────────────────────────────────

test('a selection meeting an operation queued or running on the same field is refused in words (D-098 item 4)', () => {
  assert.equal(
    operationErrorText({code: 'overlap', body: {products: 3, position: 1, field: 'price'}}),
    'Products of the selection already in operation #1 (field Price): 3. Wait until it ends and make the preview again.',
  );
  assert.equal(operationErrorText({code: 'already_confirmed'}), 'This preview is confirmed already: its operation is in the bar above.');
});

test('the time, the outcome and a refusal in words', () => {
  assert.equal(durationText(0), 'under a minute');
  assert.equal(durationText(21), '21 min');
  assert.equal(durationText(209), '3 h 29 min');
  // Shopify's API units, never "points": those are the shop's points of
  // Mintwort, said in the same preview (stage 7, step 5).
  assert.equal(estimateText({minutes: 21, restoreRate: 100, restoreRateKnown: true}), 'About 21 min at the speed Shopify allows this store (100 API units a second).');
  assert.match(estimateText({minutes: 21, restoreRate: 100, restoreRateKnown: false}), /counted as Shopify's Standard plan/);
  assert.ok(!/points/.test(estimateText({minutes: 21, restoreRate: 100, restoreRateKnown: false})));
  assert.equal(outcomeText({outcome: 'change'}), 'Will change');
  assert.equal(outcomeText({outcome: 'invalid', reason: 'negative'}), 'Cannot be changed: the price would be below zero');
  assert.equal(outcomeText({outcome: 'invalid', reason: 'refused', extension: 'diagnostics'}), 'Cannot be changed: refused by the extension diagnostics');
  assert.equal(operationErrorText({code: 'count_mismatch', body: {products: 2}}), 'The number does not match: 2 products will change.');
  assert.equal(operationErrorText({code: 'expired'}), 'The preview is more than an hour old. Make it again.');
  assert.equal(operationErrorText({code: 'something_new'}), 'Something went wrong. Try again.');
  // Every reason the server can give has its words (validate.js, bulk-ops.js, preview.js).
  for (const reason of ['negative', 'old_value_not_money', 'invalid_result', 'refused', 'required', 'max_length', 'control_characters', 'min', 'max', 'decimals', 'type']) {
    assert.notEqual(outcomeText({outcome: 'invalid', reason}).endsWith(`bulk.reason.${reason}`), true, reason);
  }
});

// ─── The panel ────────────────────────────────────────────────────────────────

test('the panel: the preview asked for, its totals and items as text, the confirmation with the typed number', async () => {
  requests.length = 0;
  const draft = {
    id: '7', status: 'ready', expired: false,
    totals: {products: 2, productsChanging: 1, productsUnchanged: 1, items: 2, change: 1, same: 1, invalid: 0, reasons: {}},
  };
  answer = (path) => {
    if (path === '/api/operations/preview') return json({draft, estimate: {minutes: 1, restoreRate: 100, restoreRateKnown: true}});
    if (path.startsWith('/api/operations/drafts/7/items')) {
      return json({total: 2, page: 1, perPage: 50, rows: [
        {seq: 0, productId: '1', variantId: '11', productTitle: '<img src=x onerror=alert(1)>', variantTitle: 'V1', oldValue: '10.0000', newValue: '11.00', outcome: 'change', reason: null, extension: null},
        {seq: 1, productId: '2', variantId: '21', productTitle: 'Plain', variantTitle: 'V1', oldValue: '0.0000', newValue: '0.00', outcome: 'same', reason: null, extension: null},
      ]});
    }
    if (path === '/api/operations/drafts/7/confirm') return json({confirmed: true, operation: null});
    return json({error: 'not_found'}, 404);
  };

  const formatMoney = (value) => `$${Number(value).toFixed(2)}`;
  const sidebar = openBulkEdit({selectedIds: ['1', '2'], search: '', total: 3, currency: 'USD', locale: 'en', formatMoney});
  const root = sidebar.content_container;
  // The sidebar comes with its own «Loading»; the panel takes its place (D-096).
  assert.doesNotMatch(root.textContent, /^Loading/);
  const selects = root.querySelectorAll('select');
  selects[0].value = 'price';
  selects[0].dispatchEvent(new Event('change'));
  selects[1].value = 'increase_percent';
  selects[1].dispatchEvent(new Event('change'));
  root.querySelector('.sbe-bulk-params input[type="text"]').value = '10';
  root.querySelector('button').click();
  await settle();

  assert.deepEqual(requests[0], {
    path: '/api/operations/preview', method: 'POST',
    body: {field: 'price', action: 'increase_percent', params: {percent: '10'}, selection: {kind: 'ids', ids: ['1', '2']}},
  });
  const text = root.textContent;
  assert.match(text, /Will change: 1 product \(1 value\)/, 'one product, "1 product" (29.09, N2); one value, "1 value" (R-195)');
  assert.match(text, /About 1 min at the speed Shopify allows this store \(100 API units a second\)\./);
  // A title from the shop is text in its cell, never markup.
  const cells = [...root.querySelectorAll('td')];
  assert.ok(cells.some((cell) => cell.textContent === '<img src=x onerror=alert(1)>'));
  assert.equal(root.querySelectorAll('img').length, 0);
  // Prices as the table writes them, not the mirror's four digits (D-096).
  assert.deepEqual([...root.querySelectorAll('td.sbe-bulk-value')].map((cell) => cell.textContent), ['$10.00', '$11.00', '$0.00', '$0.00']);

  // The rows come before the confirmation: they are seen before the number is typed.
  const confirm = root.querySelector('.sbe-bulk-confirm');
  // The warning before an operation, said before the number is typed (D-071 item 6).
  const caution = [...confirm.querySelectorAll('.sbe-bulk-warning p')].map((p) => p.textContent);
  assert.equal(caution.length, 1);
  assert.match(caution[0], /^While the operation runs, pause apps that sync prices or stock./);
  const parts = [...root.querySelector('.sbe-bulk-result').children];
  assert.ok(parts.indexOf(root.querySelector('.sbe-bulk-items')) < parts.indexOf(confirm));

  // The tab shown is marked.
  const active = () => [...root.querySelectorAll('.sbe-bulk-tab')].filter((tab) => tab.classList.contains('sbe-active')).map((tab) => tab.textContent);
  assert.deepEqual(active(), ['All']);
  [...root.querySelectorAll('.sbe-bulk-tab')].find((tab) => tab.textContent === 'Will change').click();
  await settle();
  assert.deepEqual(active(), ['Will change']);
  assert.match(requests.at(-1).path, /outcome=change/);

  // A number that is not a number: said under the button, nothing sent.
  const sent = requests.length;
  confirm.querySelector('input').value = 'one';
  confirm.querySelector('button').click();
  await settle();
  assert.equal(requests.length, sent);
  const confirmStatus = confirm.querySelector('.sbe-bulk-status');
  assert.equal(confirmStatus.hidden, false);
  assert.match(confirmStatus.textContent, /1/);

  confirm.querySelector('input').value = '1';
  confirm.querySelector('button').click();
  await settle();
  assert.deepEqual(requests.at(-1), {path: '/api/operations/drafts/7/confirm', method: 'POST', body: {count: 1}});
  // Said in the panel, under the button, in words that leave no doubt; the
  // page's notification would cover the rows (D-097).
  assert.match(confirmStatus.textContent, /its progress is on the bar/);
  assert.equal(confirm.querySelector('button').disabled, true, 'confirmed once');
  assert.equal(document.querySelector('#growls'), null, 'no notification over the panel');
  sidebar.close();
  assert.ok(document);
});

// D-120: read on the mass operation is its preview. The panel and the rows
// are there; in place of the confirmation - words, no number, no button.
test('who may only preview: the preview and its rows, and in place of the confirmation "You can preview, but applying needs the store owner\'s permission"', async () => {
  requests.length = 0;
  const draft = {
    id: '9', status: 'ready', expired: false,
    totals: {products: 1, productsChanging: 1, productsUnchanged: 0, items: 3, change: 3, same: 0, invalid: 0, reasons: {}},
  };
  answer = (path) => {
    if (path === '/api/operations/preview') return json({draft, estimate: {minutes: 1, restoreRate: 100, restoreRateKnown: true}});
    if (path.startsWith('/api/operations/drafts/9/items')) {
      return json({total: 1, page: 1, perPage: 50, rows: [
        {seq: 0, productId: '1', variantId: '11', productTitle: 'Hat', variantTitle: 'V1', oldValue: '10.0000', newValue: '11.00', outcome: 'change', reason: null, extension: null},
      ]});
    }
    return json({error: 'not_found'}, 404);
  };
  const access = new Map([['catalog.view', {read: true, 'read+write': false}], ['catalog.bulk.edit', {read: true, 'read+write': false}]]);
  const sidebar = openBulkEdit({selectedIds: ['1'], search: '', total: 1, currency: 'USD', locale: 'en', access});
  const root = sidebar.content_container;
  const selects = root.querySelectorAll('select');
  selects[0].value = 'price';
  selects[0].dispatchEvent(new Event('change'));
  selects[1].value = 'increase_percent';
  selects[1].dispatchEvent(new Event('change'));
  root.querySelector('.sbe-bulk-params input[type="text"]').value = '10';
  root.querySelector('button').click();
  await settle();

  // One product of three variants: "1 product (3 values)" (R-195).
  assert.match(root.textContent, /Will change: 1 product \(3 values\)/);
  assert.equal(root.querySelectorAll('.sbe-bulk-items td').length > 0, true, 'the rows are seen');
  const confirm = root.querySelector('.sbe-bulk-confirm');
  assert.equal(confirm.querySelector('.sbe-bulk-preview-only').textContent, 'You can preview, but applying needs the store owner\'s permission.');
  assert.equal(confirm.querySelectorAll('input').length + confirm.querySelectorAll('button').length, 0, 'no number to type, no button');
  assert.equal(requests.some((r) => r.path.endsWith('/confirm')), false);
  sidebar.close();
});

// D-121: the mass operation may be applied, but not on prices - Shopify does
// not let the person's role change them: its words in place of the confirmation.
test('who may apply but not on prices: the preview of prices, and "your Shopify permissions don\'t allow editing prices" in place of the confirmation', async () => {
  const draft = {
    id: '10', status: 'ready', field: 'price', expired: false,
    totals: {products: 1, productsChanging: 1, productsUnchanged: 0, items: 1, change: 1, same: 0, invalid: 0, reasons: {}},
  };
  answer = (path) => {
    if (path === '/api/operations/preview') return json({draft, estimate: {minutes: 1, restoreRate: 100, restoreRateKnown: true}});
    if (path.startsWith('/api/operations/drafts/10/items')) return json({total: 0, page: 1, perPage: 50, rows: []});
    return json({error: 'not_found'}, 404);
  };
  const access = new Map([['catalog.bulk.edit', {read: true, 'read+write': true}]]);
  access.fields = {title: {write: true, why: null}, price: {write: false, why: 'shopify_prices'}};
  const sidebar = openBulkEdit({selectedIds: ['1'], search: '', total: 1, currency: 'USD', locale: 'en', access});
  const root = sidebar.content_container;
  const selects = root.querySelectorAll('select');
  selects[0].value = 'price';
  selects[0].dispatchEvent(new Event('change'));
  selects[1].value = 'increase_percent';
  selects[1].dispatchEvent(new Event('change'));
  root.querySelector('.sbe-bulk-params input[type="text"]').value = '10';
  root.querySelector('button').click();
  await settle();
  const confirm = root.querySelector('.sbe-bulk-confirm');
  assert.equal(confirm.querySelector('.sbe-bulk-preview-only').textContent, 'You can preview, but your Shopify permissions don\'t allow editing prices.');
  assert.equal(confirm.querySelectorAll('input').length + confirm.querySelectorAll('button').length, 0);
  sidebar.close();

  // The probe of inventory (R-227 d): a SKU refused says so.
  draft.field = 'sku';
  access.fields = {sku: {write: false, why: 'shopify_inventory'}};
  const skuPanel = openBulkEdit({selectedIds: ['1'], search: '', total: 1, currency: 'USD', locale: 'en', access});
  const skuRoot = skuPanel.content_container;
  const [skuField, skuAction] = skuRoot.querySelectorAll('select');
  skuField.value = 'sku';
  skuField.dispatchEvent(new Event('change'));
  skuAction.value = 'set';
  skuAction.dispatchEvent(new Event('change'));
  skuRoot.querySelector('.sbe-bulk-params input[type="text"]').value = 'X-1';
  skuRoot.querySelector('button').click();
  await settle();
  assert.equal(skuRoot.querySelector('.sbe-bulk-confirm .sbe-bulk-preview-only').textContent, 'You can preview, but your Shopify permissions don\'t allow editing SKUs and barcodes.');
  skuPanel.close();
});

test('a preview that cannot be asked: said under the Preview button, nothing sent (D-097)', async () => {
  requests.length = 0;
  const sidebar = openBulkEdit({selectedIds: ['1'], search: '', total: 1, currency: 'USD', locale: 'en'});
  const root = sidebar.content_container;
  const selects = root.querySelectorAll('select');
  selects[0].value = 'price';
  selects[0].dispatchEvent(new Event('change'));
  selects[1].value = 'increase_percent';
  selects[1].dispatchEvent(new Event('change'));
  root.querySelector('button').click();
  await settle();
  assert.equal(requests.length, 0);
  // The first status line of the panel is the one under Preview.
  const status = root.querySelector('.sbe-bulk-status');
  assert.equal(status.hidden, false);
  assert.equal(status.textContent, lang.bulk.error.percent);
  assert.equal(document.querySelector('#growls'), null);
  sidebar.close();
});

test('a preview where nothing changes: the rows that cannot, no estimate, nothing to confirm (D-096)', async () => {
  requests.length = 0;
  const draft = {
    id: '8', status: 'ready', expired: false,
    totals: {products: 1, productsChanging: 0, productsUnchanged: 0, items: 1, change: 0, same: 0, invalid: 1, reasons: {negative: 1}},
  };
  answer = (path) => {
    if (path === '/api/operations/preview') return json({draft, estimate: {minutes: 0, restoreRate: 100, restoreRateKnown: true}});
    if (path.startsWith('/api/operations/drafts/8/items')) {
      return json({total: 1, page: 1, perPage: 50, rows: [
        {seq: 0, productId: '1', variantId: '11', productTitle: 'Hat', variantTitle: 'V1', oldValue: '19.9900', newValue: null, outcome: 'invalid', reason: 'negative', extension: null},
      ]});
    }
    return json({error: 'not_found'}, 404);
  };

  const sidebar = openBulkEdit({selectedIds: ['1'], search: '', total: 1, currency: 'USD', locale: 'en', formatMoney: (value) => `$${Number(value).toFixed(2)}`});
  const root = sidebar.content_container;
  const selects = root.querySelectorAll('select');
  selects[0].value = 'price';
  selects[0].dispatchEvent(new Event('change'));
  selects[1].value = 'decrease_percent';
  selects[1].dispatchEvent(new Event('change'));
  root.querySelector('.sbe-bulk-params input[type="text"]').value = '200';
  root.querySelector('button').click();
  await settle();

  assert.equal(requests[0].body.params.percent, '200');
  assert.equal(root.querySelector('.sbe-bulk-estimate'), null, 'no time to wait for nothing');
  assert.match(root.querySelector('.sbe-bulk-confirm').textContent, /Nothing would change/);
  assert.equal(root.querySelector('.sbe-bulk-confirm input'), null);
  assert.deepEqual([...root.querySelectorAll('td.sbe-bulk-value')].map((cell) => cell.textContent), ['$19.99', '—']);
  assert.match(root.textContent, /Cannot be changed: the price would be below zero/);
  sidebar.close();
});

// Stage 5, step 5 (D-071 item 6).
test('the warning before an operation: always the advice; what other programs did after our writes, and how soon', () => {
  const [advice] = warningTexts(null);
  assert.match(advice, /^While the operation runs, pause apps that sync prices or stock./);
  assert.deepEqual(warningTexts({days: 30, afterWrite: null}), [advice]);
  assert.deepEqual(warningTexts({days: 30, afterWrite: {values: 12, operations: 3, minutes: {median: 5, longest: 40}}}), [
    advice,
    'In the last 30 days other programs changed 12 values after our operations: typically 5 min after our write, at most 40 min.',
  ]);
  assert.equal(warningTexts({days: 30, afterWrite: {values: 1, operations: 1, minutes: {median: 7, longest: 7}}})[1],
    'In the last 30 days another program changed 1 value after our operations, 7 min after our write.');
});
