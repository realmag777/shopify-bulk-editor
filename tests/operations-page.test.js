// The running operations on the page (stage 5, step 3; D-097;
// public/app/operations.js): the words of the bar, the bar itself - its items,
// the stripe, the stop asked first, the finished one closed - the details with
// their filter, the history, and the stylesheets every page loads for them.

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

const requests = [];
let answer = () => new Response('{"error":"not_found"}', {status: 404});
globalThis.fetch = async (path, options = {}) => {
  requests.push({path, method: options.method, body: options.body === undefined ? undefined : JSON.parse(options.body)});
  return answer(path, options);
};
const json = (body, status = 200) => new Response(JSON.stringify(body), {status});
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const ops = await import('../public/app/operations.js');
const {operationText, valueFormat, statusText, progressText, heldByText, progressOf, pollDelay, itemStatusText, startedByText, initOperationsBar, openOperationDetails, initOperationsHistory, POLL_ACTIVE_MS, POLL_IDLE_MS} = ops;

const operation = (fields = {}) => ({
  id: '12',
  toolId: 'catalog.bulk.edit',
  toolTitle: 'Bulk edit',
  actor: '101',
  mine: true,
  status: 'running',
  position: 1,
  description: {field: 'price', action: 'increase_percent', params: {percent: '100', round: '.89'}},
  products: {total: 100, written: 37, settled: 37},
  values: {total: 261, waiting: 164, applied: 97, conflict: 0, failed: 0, cancelled: 0, replaced: 0},
  remainingSeconds: 90,
  createdAt: '2026-09-28T20:43:13.470Z',
  startedAt: '2026-09-28T20:43:14.000Z',
  finishedAt: null,
  ...fields,
});

// ─── Words ───────────────────────────────────────────────────────────────────

test('what was started, in words: the field, the action, the rule, the products', () => {
  assert.equal(operationText(operation()), 'Price +100%, rounded up to the ending .89 — 100 products');
  assert.equal(
    operationText(operation({description: {field: 'price', action: 'decrease_fixed', params: {amount: '5'}}, products: {total: 3}}), {currency: 'USD', locale: 'en-US'}),
    'Price −$5.00 — 3 products',
  );
  assert.equal(
    operationText(operation({description: {field: 'title', action: 'replace', params: {find: 'Old', with: 'New'}}, products: {total: 1200}}), {locale: 'en-US'}),
    'Title “Old” replaced with “New” — 1,200 products',
  );
  assert.equal(operationText(operation({description: {field: 'price', action: 'round', params: {round: 'up_1'}}})), 'Price rounded, rounded up to a whole number — 100 products');
  // Stage 9: a status by its words, a text by its value, a cleared type.
  assert.equal(operationText(operation({description: {field: 'status', action: 'set', params: {value: 'UNLISTED'}}, products: {total: 2}})), 'Status set to Unlisted — 2 products');
  assert.equal(operationText(operation({description: {field: 'vendor', action: 'set', params: {value: 'Acme'}}, products: {total: 2}})), 'Vendor set to Acme — 2 products');
  assert.equal(operationText(operation({description: {field: 'product_type', action: 'clear', params: {}}, products: {total: 2}})), 'Type cleared — 2 products');
  assert.equal(operationText(operation({description: {field: 'title', action: 'set', params: {value: 'Hat'}}, products: {total: 1}})), 'Title set to Hat — 1 product');
  // R-226: the compare-at price - its amounts in the shop's currency, "set from
  // the price" by its percent and with its rule, "cleared".
  const money = {currency: 'USD', locale: 'en-US'};
  const compareAt = (action, params) => operationText(operation({description: {field: 'compare_at_price', action, params}, products: {total: 2}}), money);
  assert.equal(compareAt('set', {amount: '25'}), 'Compare-at price set to $25.00 — 2 products');
  assert.equal(compareAt('from_price', {percent: '20'}), 'Compare-at price set from the price +20% — 2 products');
  assert.equal(compareAt('from_price', {percent: '20', round: '.99'}), 'Compare-at price set from the price +20%, rounded up to the ending .99 — 2 products');
  assert.equal(compareAt('clear', {}), 'Compare-at price cleared — 2 products');
  assert.equal(compareAt('increase_fixed', {amount: '5'}), 'Compare-at price +$5.00 — 2 products');
  assert.equal(valueFormat('compare_at_price', money)('12.5'), '$12.50', 'the details write it in the currency');
});

test('the state in words: the place in the queue, stopping, stopped, finished with or without discrepancies', () => {
  assert.equal(statusText(operation({status: 'queued', position: 2})), 'Queued (#2)');
  assert.equal(statusText(operation()), 'Running');
  assert.equal(statusText(operation({status: 'stopping'})), 'Stopping');
  assert.equal(statusText(operation({status: 'cancelled'})), 'Stopped');
  assert.equal(statusText(operation({status: 'done'})), 'Finished');
  assert.equal(statusText(operation({status: 'done_with_errors', values: {conflict: 2, failed: 0}})), 'Finished, with discrepancies');
  assert.equal(statusText(operation({status: 'done_with_errors', values: {conflict: 0, failed: 1}})), 'Finished, with errors');
});

// 07.10, 12:57: a running operation the pause of writing holds (development)
// says it waits, and no time to the end.
test('held by the pause of writing: "Waiting — writing paused", and no time left said', () => {
  const held = operation({writesPaused: true});
  assert.equal(statusText(held), 'Waiting — writing paused');
  assert.equal(progressText(held, {locale: 'en-US'}), '37 of 100 (37%)');
  assert.equal(statusText(operation({writesPaused: false})), 'Running');
});

test('how far: products settled of all, the time left; stopped and finished say what was written', () => {
  assert.equal(progressText(operation(), {locale: 'en-US'}), '37 of 100 (37%) · ~2 min left');
  assert.equal(progressText(operation({remainingSeconds: null}), {locale: 'en-US'}), '37 of 100 (37%)');
  assert.equal(progressText(operation({status: 'queued'}), {locale: 'en-US'}), '100 products; it starts when the operation ahead ends');
  assert.equal(progressText(operation({status: 'cancelled'}), {locale: 'en-US'}), 'Stopped: written 37 of 100');
  assert.equal(progressText(operation({status: 'done', products: {total: 100, written: 100, settled: 100}, values: {conflict: 0}}), {locale: 'en-US'}), 'Finished: 100 of 100, discrepancies 0');
  // Settled, not written, fills the stripe: a skipped product is done with too.
  assert.deepEqual(progressOf(operation({products: {total: 100, written: 30, settled: 40}})), {total: 100, settled: 40, written: 30, percent: 40});
  assert.equal(progressOf(operation({products: {total: 0, written: 0, settled: 0}})).percent, 0);
});

test('the bar is asked every 2.5 s while something is queued or running, every 15 s otherwise', () => {
  assert.equal(pollDelay({operations: [operation()]}), POLL_ACTIVE_MS);
  assert.equal(pollDelay({operations: [operation({status: 'queued'})]}), POLL_ACTIVE_MS);
  assert.equal(pollDelay({operations: [], finished: operation({status: 'done'})}), POLL_IDLE_MS);
  assert.equal(POLL_ACTIVE_MS, 2_500);
  assert.equal(POLL_IDLE_MS, 15_000);
});

test('a row of the operation in words', () => {
  assert.equal(itemStatusText({status: 'applied'}), 'Written');
  assert.equal(itemStatusText({status: 'waiting'}), 'Waiting');
  assert.equal(itemStatusText({status: 'conflict'}), 'Skipped: changed in Shopify');
  assert.equal(itemStatusText({status: 'cancelled'}), 'Cancelled by the stop');
  assert.equal(itemStatusText({status: 'failed', error: 'Price is too high'}), 'Error: Price is too high');
  assert.equal(itemStatusText({status: 'failed', error: 'gone'}), 'Error: the product or variant is no longer in the shop');
  assert.equal(itemStatusText({status: 'replaced'}), 'Replaced by a later edit');
});

test('who started it (D-098 item 3, D-116 item 1): the person; another by name, else by the verified address, else "User #id" (D-115 item 1)', () => {
  assert.equal(startedByText(operation()), 'Started by you');
  assert.equal(startedByText(operation({mine: false, actor: '555'})), 'Started by User #555', 'no one the server knows');
  assert.equal(startedByText(operation({mine: false, actor: '555', actorLabel: {kind: 'id', text: '555'}})), 'Started by User #555');
  assert.equal(startedByText(operation({mine: false, actor: '555', actorLabel: {kind: 'name', text: 'Ada Lovelace'}})), 'Started by Ada Lovelace');
  assert.equal(startedByText(operation({mine: false, actor: '555', actorLabel: {kind: 'email', text: 'ada@example.com'}})), 'Started by ada@example.com');
  // An id is text, never a number with a separator (I-126).
  assert.equal(startedByText(operation({mine: false, actor: '1234567'})), 'Started by User #1234567');
});

test('a refusal of the check of access in words (stage 6, step 3): never registered (D-115 item 3), Shopify\'s permissions, no right; anything else is not one', async () => {
  const {ApiError, refusalText, personText} = await import('../public/app/api.js');
  const refused = (reason) => refusalText(new ApiError(403, 'forbidden', {error: 'forbidden', reason}));
  assert.equal(refused('not_registered'), 'Mintwort could not confirm your Shopify account yet. Reload the page; if this repeats, ask the store owner.');
  assert.equal(refused('shopify_scope'), 'Your Shopify permissions don\'t allow this. Ask the store owner to change them in Shopify.');
  assert.equal(refused('shopify_refused'), 'Shopify did not confirm your access to this app. Reload the page; if this repeats, ask the store owner.');
  assert.equal(refused('no_right'), 'You don\'t have access to this tool. Ask the store owner.');
  assert.equal(refused('tool_retired'), 'You don\'t have access to this tool. Ask the store owner.');
  // The cap by field (D-121): what Shopify lets the person change.
  assert.equal(refused('shopify_products'), 'Your Shopify permissions don\'t allow editing products. Ask the store owner to change them in Shopify.');
  assert.equal(refused('shopify_prices'), 'Your Shopify permissions don\'t allow editing prices. Ask the store owner to change them in Shopify.');
  // The probe of inventory (R-227 d): its words before its flag is lifted.
  assert.equal(refused('shopify_inventory'), 'Your Shopify permissions don\'t allow editing SKUs and barcodes. Ask the store owner to change them in Shopify.');
  assert.equal(refused('shopify_unprobed'), 'Only the store owner can edit this field through Mintwort for now.');
  assert.equal(refusalText(new ApiError(404, 'not_found', {error: 'not_found'})), null);
  assert.equal(refusalText(new ApiError(403, 'csrf', {error: 'csrf'})), null, 'only the check\'s own refusal');
  assert.equal(refusalText(new Error('network')), null);
  // A person: the name, the address, "User #id" - the id as text.
  assert.equal(personText({kind: 'name', text: 'Ada Lovelace'}, '42'), 'Ada Lovelace');
  assert.equal(personText({kind: 'email', text: 'ada@example.com'}, '42'), 'ada@example.com');
  assert.equal(personText({kind: 'id', text: '1234567'}, '1234567'), 'User #1234567');
  // Two people by one name (07.10, 11:35): the address or the id beside it.
  assert.equal(personText({kind: 'name', text: 'Ada Lovelace', also: {kind: 'email', text: 'ada@example.com'}}, '42'), 'Ada Lovelace (ada@example.com)');
  assert.equal(personText({kind: 'name', text: 'Ada Lovelace', also: {kind: 'id', text: '1234567'}}), 'Ada Lovelace (User #1234567)');
  assert.equal(personText(null, '42'), 'User #42');
  assert.equal(personText(null, null), 'User #?');
  // The test subject of development is said as such, never as a person (D-117 item 2).
  assert.equal(personText({kind: 'test', text: 'perf-script'}, 'perf-script'), 'Test subject: perf-script');
  assert.equal(startedByText(operation({mine: false, actor: 'perf-script', actorLabel: {kind: 'test', text: 'perf-script'}})), 'Started by Test subject: perf-script');
});

test('stopped by the check of access (stage 6, step 3): the state says why; a person\'s stop says "Stopped"', () => {
  const stopped = (stopReason) => statusText(operation({status: 'cancelled', stopReason}));
  assert.equal(stopped(null), 'Stopped');
  assert.equal(stopped('no_right'), 'Stopped: the author no longer has access to this tool');
  assert.equal(stopped('not_registered'), 'Stopped: the author no longer has access to this tool');
  assert.equal(stopped('shopify_scope'), 'Stopped: the author\'s Shopify permissions no longer allow editing products');
  // The cap by field (D-121): what Shopify lets the author change.
  assert.equal(stopped('shopify_prices'), 'Stopped: the author\'s Shopify permissions no longer allow editing prices');
  assert.equal(stopped('shopify_products'), 'Stopped: the author\'s Shopify permissions no longer allow editing products');
  assert.equal(stopped('shopify_inventory'), 'Stopped: the author\'s Shopify permissions no longer allow editing SKUs and barcodes');
  assert.equal(stopped('shopify_unprobed'), 'Stopped: the author no longer has access to this tool');
  assert.equal(stopped('shopify_refused'), 'Stopped: the author no longer has access to this tool');
  assert.equal(stopped('unknown_tool'), 'Stopped: this tool is no longer available in the store');
  assert.equal(stopped('tool_retired'), 'Stopped: this tool is no longer available in the store');
  assert.equal(stopped('something_new'), 'Stopped', 'a code the page does not know reads as a stop');
});

// ─── The bar ─────────────────────────────────────────────────────────────────

test('the bar: the running operation with its stripe, the next one queued, stop asked first, then sent', async () => {
  requests.length = 0;
  let state = {currency: 'USD', operations: [operation(), operation({id: '13', status: 'queued', position: 2, mine: false, actor: '555', products: {total: 50, written: 0, settled: 0}})], finished: null};
  answer = (path, options) => {
    if (path === '/api/operations/active') return json(state);
    if (path === '/api/operations/12/stop' && options.method === 'POST') return json({operation: operation({status: 'cancelled'})});
    return json({error: 'not_found'}, 404);
  };
  const container = document.createElement('div');
  container.hidden = true;
  document.body.appendChild(container);
  const bar = initOperationsBar(container, {locale: 'en-US'});
  await settle();

  assert.equal(container.hidden, false);
  assert.equal(bar.polling, true, 'answered, the bar asks on');
  const items = container.querySelectorAll('.sbe-opbar-item');
  assert.equal(items.length, 2);
  assert.equal(items[0].querySelector('.sbe-opbar-status').textContent, 'Running');
  assert.equal(items[0].querySelector('.sbe-opbar-what').textContent, 'Price +100%, rounded up to the ending .89 — 100 products');
  assert.equal(items[0].querySelector('.sbe-opbar-fill').style.width, '37%');
  assert.equal(items[0].querySelector('.sbe-opbar-progress').textContent, '37 of 100 (37%) · ~2 min left');
  assert.equal(items[0].querySelector('.sbe-opbar-who').textContent, 'Started by you');
  assert.equal(items[1].querySelector('.sbe-opbar-status').textContent, 'Queued (#2)');
  assert.equal(items[1].querySelector('.sbe-opbar-who').textContent, 'Started by User #555', 'every staff member sees who started it');
  assert.equal(items[1].querySelector('.sbe-opbar-stripe'), null, 'nothing to fill while it waits');

  // Stop: asked first, and a poll in between does not close the question.
  items[0].querySelector('.sbe-opbar-stop').click();
  assert.match(container.querySelector('.sbe-opbar-ask').textContent, /Stop the operation\?/);
  await bar.refresh();
  assert.ok(container.querySelector('.sbe-opbar-ask'), 'still asked after a poll');
  assert.equal(requests.filter((r) => r.path.endsWith('/stop')).length, 0, 'nothing sent before the answer');
  container.querySelector('.sbe-opbar-stop-yes').click();
  await settle();
  assert.deepEqual(requests.find((r) => r.path.endsWith('/stop')), {path: '/api/operations/12/stop', method: 'POST', body: {}});

  // "Keep going" closes the question and sends nothing.
  container.querySelectorAll('.sbe-opbar-stop')[0].click();
  container.querySelector('.sbe-opbar-stop-no').click();
  assert.equal(container.querySelector('.sbe-opbar-ask'), null);
  assert.equal(requests.filter((r) => r.path.endsWith('/stop')).length, 1);

  // The operation stopped, the next one runs: the stopped one stays till closed,
  // with what it wrote and "Roll back what was written" (step 6) - the server
  // says it may be rolled back.
  state = {
    currency: 'USD',
    operations: [operation({id: '13', status: 'running', position: 1, products: {total: 50, written: 0, settled: 0}})],
    finished: operation({status: 'cancelled', reversible: true}),
  };
  await bar.refresh();
  const stopped = container.querySelector('.sbe-opbar-cancelled');
  assert.equal(stopped.querySelector('.sbe-opbar-status').textContent, 'Stopped');
  assert.equal(stopped.querySelector('.sbe-opbar-progress').textContent, 'Stopped: written 37 of 100');
  const rollback = stopped.querySelector('.sbe-opbar-rollback');
  assert.equal(rollback.textContent, 'Roll back what was written');
  // What it does, on hover (stage 9, step 5).
  assert.equal(rollback.getAttribute('title'), lang.operations.rollback_hint);
  assert.notEqual(rollback.disabled, true);
  assert.equal(stopped.querySelector('.sbe-opbar-stop'), null, 'a stopped one cannot be stopped again');

  answer = (path) => (path === '/api/operations/12/close' ? json({closed: true}) : json({currency: 'USD', operations: [], finished: null}));
  stopped.querySelector('.sbe-opbar-close').click();
  await settle();
  assert.ok(requests.some((r) => r.path === '/api/operations/12/close' && r.method === 'POST'));
  assert.equal(container.hidden, true, 'nothing to show, the bar hides');
  bar.stop();
});

// Step 4: an operation the bar saw active and sees over says so on the
// document, once - a page of products asks for its rows again.
test('the bar says on the document when an operation it saw queued or running is over, once', async () => {
  let state = {currency: 'USD', operations: [operation(), operation({id: '13', status: 'queued', position: 2})], finished: null};
  answer = (path) => (path === '/api/operations/active' ? json(state) : json({error: 'not_found'}, 404));
  const heard = [];
  const listener = (event) => heard.push(event.detail.ids);
  document.addEventListener(ops.OPERATION_OVER_EVENT, listener);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const bar = initOperationsBar(container, {locale: 'en-US'});
  // Stopped whatever the assertions say: a bar left polling keeps the test
  // process alive.
  try {
    await settle();
    assert.deepEqual(heard, [], 'nothing over at the first ask');

    // 12 finished, 13 runs now.
    state = {currency: 'USD', operations: [operation({id: '13', status: 'running', position: 1})], finished: operation({status: 'done'})};
    await bar.refresh();
    assert.deepEqual(heard, [['12']]);
    await bar.refresh();
    assert.deepEqual(heard, [['12']], 'said once');
    // 13 stopped by someone.
    state = {currency: 'USD', operations: [], finished: operation({id: '13', status: 'cancelled'})};
    await bar.refresh();
    assert.deepEqual(heard, [['12'], ['13']]);
  } finally {
    bar.stop();
    document.removeEventListener(ops.OPERATION_OVER_EVENT, listener);
  }
});

test('the bar after a finish: the numbers and the discrepancies, and the link to the details', async () => {
  requests.length = 0;
  answer = (path) => {
    if (path === '/api/operations/active') {
      return json({currency: 'USD', operations: [], finished: operation({status: 'done_with_errors', products: {total: 100, written: 97, settled: 100}, values: {conflict: 3, failed: 0}, remainingSeconds: null})});
    }
    if (path === '/api/operations/12') return json({currency: 'USD', operation: operation({status: 'done'})});
    if (path.startsWith('/api/operations/12/items')) return json({total: 0, page: 1, perPage: 50, rows: []});
    return json({error: 'not_found'}, 404);
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const bar = initOperationsBar(container, {locale: 'en-US'});
  await settle();
  const item = container.querySelector('.sbe-opbar-item');
  assert.equal(item.querySelector('.sbe-opbar-status').textContent, 'Finished, with discrepancies');
  // Discrepancies, and the queue not held by it: the bar says the queue goes on (D-104 item 3).
  assert.equal(item.querySelector('.sbe-opbar-progress').textContent, 'Finished: 97 of 100, discrepancies 3 · the queue goes on');
  item.querySelector('.sbe-opbar-details').click();
  await settle();
  assert.ok(requests.some((r) => r.path === '/api/operations/12'));
  bar.stop();
  document.querySelector('.botoscope-static-sidebar .botoscope-sidebar-close a')?.click();
});

// ─── The details ─────────────────────────────────────────────────────────────

test('the details: the rows with their status as text, prices in the currency, a filter by status', async () => {
  requests.length = 0;
  answer = (path) => {
    if (path === '/api/operations/12') return json({currency: 'USD', operation: operation({status: 'cancelled'})});
    if (path.startsWith('/api/operations/12/items')) {
      return json({total: 2, page: 1, perPage: 50, rows: [
        {productId: '1', variantId: '11', productTitle: '<img src=x onerror=alert(1)>', variantTitle: 'Default Title', oldValue: '155.0000', newValue: '310.89', status: 'applied'},
        {productId: '2', variantId: '21', productTitle: 'Plain', variantTitle: 'Red', oldValue: '10.0000', newValue: '20.89', status: 'cancelled'},
      ]});
    }
    return json({error: 'not_found'}, 404);
  };
  const sidebar = openOperationDetails('12', {locale: 'en-US'});
  await settle();
  const root = sidebar.content_container;
  assert.match(root.querySelector('.sbe-opdetails-what').textContent, /Price \+100%/);
  assert.match(root.querySelector('.sbe-opdetails-state').textContent, /Stopped · Stopped: written 37 of 100/);
  assert.equal(root.querySelector('.sbe-opdetails-written').textContent, 'Written products: 37');
  const cells = [...root.querySelectorAll('td')].map((cell) => cell.textContent);
  assert.ok(cells.includes('<img src=x onerror=alert(1)>'), 'a title from the shop is text');
  assert.equal(root.querySelectorAll('img').length, 0);
  assert.deepEqual([...root.querySelectorAll('td.sbe-op-value')].map((cell) => cell.textContent), ['$155.00', '$310.89', '$10.00', '$20.89']);
  assert.ok(cells.includes('Written') && cells.includes('Cancelled by the stop'));

  const tab = [...root.querySelectorAll('.sbe-opdetails-tab')].find((button) => button.textContent === 'Skipped: changed in Shopify');
  tab.click();
  await settle();
  assert.match(requests.at(-1).path, /\/api\/operations\/12\/items\?page=1&perPage=50&status=conflict$/);
  assert.equal(tab.classList.contains('sbe-active'), true);
  sidebar.close();
});

test('the details say who started it (D-116 item 1), a name as text; stopped by the check of access - why', async () => {
  answer = (path) => {
    if (path === '/api/operations/14') {
      return json({currency: 'USD', operation: operation({id: '14', status: 'cancelled', stopReason: 'shopify_scope', mine: false, actor: '555', actorLabel: {kind: 'name', text: '<b>Ada</b>'}})});
    }
    if (path.startsWith('/api/operations/14/items')) return json({total: 0, page: 1, perPage: 50, rows: []});
    return json({error: 'not_found'}, 404);
  };
  const sidebar = openOperationDetails('14', {locale: 'en-US'});
  await settle();
  const root = sidebar.content_container;
  assert.equal(root.querySelector('.sbe-opdetails-who').textContent, 'Started by <b>Ada</b>');
  assert.equal(root.querySelectorAll('b').length, 0, 'a name from Shopify is text');
  assert.match(root.querySelector('.sbe-opdetails-state').textContent, /^Stopped: the author's Shopify permissions no longer allow editing products · /);
  sidebar.close();
});

// R-220 (a): in the details and the report of discrepancies a text value -
// tags - and its heading read from the left and wrap; an amount does not.
test('the details and the report of an operation on tags: the values and their headings as text', async () => {
  const tagsOp = operation({id: '15', status: 'done', description: {field: 'tags', action: 'add', params: {tags: 'sale'}}});
  answer = (path) => {
    if (path === '/api/operations/15') return json({currency: 'USD', operation: tagsOp});
    if (path.startsWith('/api/operations/15/items')) {
      return json({total: 1, page: 1, perPage: 50, rows: [{seq: 0, productId: '1', variantId: null, productTitle: 'Hat', variantTitle: null, oldValue: 'gift, outdoor', newValue: 'gift, outdoor, sale', status: 'applied'}]});
    }
    if (path.startsWith('/api/operations/15/discrepancies')) {
      return json({total: 1, page: 1, perPage: 50, rows: [{productTitle: 'Hat', variantTitle: null, sku: 'H-1', field: 'tags', ours: 'gift, sale', theirs: 'gift', changedAt: '2026-10-28T00:00:00Z', source: 'after', minutesAfter: 3}]});
    }
    return json({error: 'not_found'}, 404);
  };
  const sidebar = openOperationDetails('15', {locale: 'en-US'});
  await settle();
  const root = sidebar.content_container;
  const classes = (selector) => [...root.querySelectorAll(selector)].map((cell) => cell.className);
  assert.deepEqual(classes('.sbe-opdetails-table td.sbe-op-value'), ['sbe-op-value sbe-value-text', 'sbe-op-value sbe-value-text']);
  assert.deepEqual(classes('.sbe-opdetails-table th.sbe-op-value'), ['sbe-op-value sbe-value-text', 'sbe-op-value sbe-value-text']);
  sidebar.close();
  const report = openOperationDetails('15', {locale: 'en-US', tab: 'discrepancies'});
  await settle();
  const cells = [...report.content_container.querySelectorAll('.sbe-opdetails-report td.sbe-op-value')].map((cell) => cell.className);
  assert.deepEqual(cells, ['sbe-op-value sbe-value-text', 'sbe-op-value sbe-value-text']);
  report.close();
});

// R-225 (b): a type emptied to "" (a webhook of the clearing writes it so) is
// a dash in the details and in the report, as the preview writes it.
test('the details and the report: an empty value, "" or none, is a dash', async () => {
  const typeOp = operation({id: '16', status: 'done', description: {field: 'product_type', action: 'set', params: {value: 'Bag'}}});
  answer = (path) => {
    if (path === '/api/operations/16') return json({currency: 'USD', operation: typeOp});
    if (path.startsWith('/api/operations/16/items')) {
      return json({total: 2, page: 1, perPage: 50, rows: [
        {seq: 0, productId: '1', variantId: null, productTitle: 'Hat', variantTitle: null, oldValue: '', newValue: 'Bag', status: 'applied'},
        {seq: 1, productId: '2', variantId: null, productTitle: 'Cap', variantTitle: null, oldValue: null, newValue: 'Bag', status: 'applied'},
      ]});
    }
    if (path.startsWith('/api/operations/16/discrepancies')) {
      return json({total: 1, page: 1, perPage: 50, rows: [{productTitle: 'Hat', variantTitle: null, sku: 'H-1', field: 'product_type', ours: 'Bag', theirs: '', changedAt: '2026-10-28T00:00:00Z', source: 'after', minutesAfter: 3}]});
    }
    return json({error: 'not_found'}, 404);
  };
  const sidebar = openOperationDetails('16', {locale: 'en-US'});
  await settle();
  const values = [...sidebar.content_container.querySelectorAll('.sbe-opdetails-table td.sbe-op-value')].map((cell) => cell.textContent);
  assert.deepEqual(values, ['—', 'Bag', '—', 'Bag']);
  sidebar.close();
  const report = openOperationDetails('16', {locale: 'en-US', tab: 'discrepancies'});
  await settle();
  assert.deepEqual([...report.content_container.querySelectorAll('.sbe-opdetails-report td.sbe-op-value')].map((cell) => cell.textContent), ['Bag', '—']);
  report.close();
});

test('the bar refused by the check of access: no bar, and no asking again for the same refusal', async () => {
  requests.length = 0;
  answer = (path) => (path === '/api/operations/active' ? json({error: 'forbidden', reason: 'no_right'}, 403) : json({error: 'not_found'}, 404));
  const container = document.createElement('div');
  document.body.appendChild(container);
  const bar = initOperationsBar(container, {locale: 'en-US'});
  try {
    await settle();
    assert.equal(container.hidden, true);
    assert.equal(container.children.length, 0);
    assert.equal(requests.filter((r) => r.path === '/api/operations/active').length, 1);
    assert.equal(bar.polling, false, 'the poll stopped: the next ask would be refused the same');
  } finally {
    // A bar that went on polling would keep the process alive.
    bar.stop();
    container.remove();
  }
});

// ─── The history ─────────────────────────────────────────────────────────────

test('the history: when, who, the tool, what, how many written, the state; a row opens the details', async () => {
  requests.length = 0;
  answer = (path) => {
    if (path.startsWith('/api/operations?')) {
      return json({total: 2, page: 1, perPage: 20, currency: 'USD', rows: [
        operation({status: 'cancelled'}),
        operation({id: '9', mine: false, actor: '555', status: 'done', products: {total: 3, written: 3, settled: 3}, description: {field: 'title', action: 'append', params: {text: ' <b>new</b>'}}}),
      ]});
    }
    if (path === '/api/operations/9') return json({currency: 'USD', operation: operation({id: '9', status: 'done'})});
    if (path.startsWith('/api/operations/9/items')) return json({total: 0, page: 1, perPage: 50, rows: []});
    return json({error: 'not_found'}, 404);
  };
  const root = document.createElement('div');
  document.body.appendChild(root);
  initOperationsHistory(root, {locale: 'en-US'});
  await settle();
  assert.deepEqual(requests.map((r) => r.path), ['/api/operations?page=1&perPage=20']);
  const rows = root.querySelectorAll('.sbe-ophistory-table tr');
  assert.equal(rows.length, 3, 'the header and two operations');
  const first = [...rows[1].querySelectorAll('td')].map((cell) => cell.textContent);
  assert.deepEqual(first.slice(1), ['You', 'Bulk edit', 'Price +100%, rounded up to the ending .89 — 100 products', '37 of 100', 'Stopped', 'Open']);
  const second = [...rows[2].querySelectorAll('td')].map((cell) => cell.textContent);
  assert.equal(second[1], 'User #555');
  assert.equal(second[3], 'Title “ <b>new</b>” added at the end — 3 products', 'the text of an action is text');
  assert.equal(root.querySelectorAll('b').length, 0);
  assert.equal(root.dataset.state, 'ready');

  rows[2].querySelector('.sbe-ophistory-open').click();
  await settle();
  assert.ok(requests.some((r) => r.path === '/api/operations/9'));
  document.querySelector('.botoscope-static-sidebar .botoscope-sidebar-close a')?.click();
});

// ─── Found in the admin, 29.09 ───────────────────────────────────────────────

// N4: a press that took a poll in lost its click - the button was replaced
// between the press and the release, and the browser fired no click. The bar
// is not redrawn under a pressed pointer; after the release it is, once.
test('a poll does not replace the button under a pressed pointer: its click comes, and the bar is redrawn after the release', async () => {
  let written = 37;
  answer = (path) => (path === '/api/operations/active'
    ? json({currency: 'USD', operations: [operation({products: {total: 100, written, settled: written}})], finished: null})
    : json({error: 'not_found'}, 404));
  const container = document.createElement('div');
  document.body.appendChild(container);
  const bar = initOperationsBar(container, {locale: 'en-US'});
  try {
    await settle();
    const stop = container.querySelector('.sbe-opbar-stop');
    container.dispatchEvent(new Event('pointerdown'));
    written = 51;
    await bar.refresh();
    assert.equal(container.querySelector('.sbe-opbar-stop'), stop, 'the button pressed is the one still there');
    assert.match(container.querySelector('.sbe-opbar-progress').textContent, /^37 of 100/, 'not redrawn yet');
    stop.click();
    document.dispatchEvent(new Event('pointerup'));
    await settle();
    assert.ok(container.querySelector('.sbe-opbar-ask'), 'the click came: the question is asked');
    assert.match(container.querySelector('.sbe-opbar-progress').textContent, /^51 of 100/, 'redrawn after the release');
    // Without a press a poll redraws at once, as before.
    written = 60;
    await bar.refresh();
    assert.match(container.querySelector('.sbe-opbar-progress').textContent, /^60 of 100/);
  } finally {
    bar.stop();
  }
});

// N2: one product is "1 product".
test('one product is "1 product", in what was started and in the queue', () => {
  const one = operation({status: 'queued', products: {total: 1, written: 0, settled: 0}});
  assert.equal(operationText(one, {currency: 'USD', locale: 'en-US'}), 'Price +100%, rounded up to the ending .89 — 1 product');
  assert.equal(progressText(one, {locale: 'en-US'}), '1 product; it starts when the operation ahead ends');
  assert.equal(progressText(operation({status: 'queued'}), {locale: 'en-US'}), '100 products; it starts when the operation ahead ends');
});

// N5: the stripe of the details is the bar's - while the operation goes. A
// stopped one has every product settled, and a full stripe over "written 37 of
// 100" said the opposite of the words.
test('the details of an operation over have no stripe; of one running, the stripe of what is settled', async () => {
  for (const [status, stripes] of [['cancelled', 0], ['done', 0], ['running', 1]]) {
    answer = (path) => {
      if (path === '/api/operations/12') return json({currency: 'USD', operation: operation({status})});
      if (path.startsWith('/api/operations/12/items')) return json({total: 0, page: 1, perPage: 50, rows: []});
      return json({error: 'not_found'}, 404);
    };
    const sidebar = openOperationDetails('12', {locale: 'en-US'});
    await settle();
    assert.equal(sidebar.content_container.querySelectorAll('.sbe-opbar-stripe').length, stripes, status);
    sidebar.close();
  }
});

// Stage 9, step 5: an empty history says where operations come from.
test('an empty history says where operations come from', async () => {
  document.body.textContent = '';
  answer = (path) => (path.startsWith('/api/operations?') ? json({total: 0, page: 1, perPage: 20, currency: 'USD', rows: []}) : json({error: 'not_found'}, 404));
  const root = document.createElement('div');
  document.body.appendChild(root);
  initOperationsHistory(root, {locale: 'en-US'});
  await settle();
  assert.equal(root.querySelector('.sbe-opdetails-empty').textContent, 'No operations yet. A bulk edit started from Products shows up here, with its details and a way to roll it back.');
});

// N7: the history says an operation is over when the bar does.
test('the history is asked again when an operation it may show is over', async () => {
  // A history of an earlier test still in the page would be asked too.
  document.body.textContent = '';
  document.body.appendChild(shade);
  requests.length = 0;
  answer = (path) => (path.startsWith('/api/operations?')
    ? json({total: 1, page: 1, perPage: 20, currency: 'USD', rows: [operation()]})
    : json({error: 'not_found'}, 404));
  const root = document.createElement('div');
  document.body.appendChild(root);
  initOperationsHistory(root, {locale: 'en-US'});
  await settle();
  const asked = () => requests.filter((r) => r.path.startsWith('/api/operations?')).length;
  assert.equal(asked(), 1);
  document.dispatchEvent(new CustomEvent(ops.OPERATION_OVER_EVENT, {detail: {ids: ['12']}}));
  await settle();
  assert.equal(asked(), 2, 'asked again');
  root.remove?.() ?? root.parentNode?.removeChild(root);
  document.dispatchEvent(new CustomEvent(ops.OPERATION_OVER_EVENT, {detail: {ids: ['12']}}));
  await settle();
  assert.equal(asked(), 2, 'a history taken out of the page asks nothing');
});

// ─── Every page ──────────────────────────────────────────────────────────────

test('every page gets the stylesheets of the bar once, after its own; the menu has the history and Access, each entry with the tool its page needs', async () => {
  const {pageStyles, OPERATION_STYLES, UI_STYLES} = await import('../src/http/routes/pages.js');
  assert.deepEqual(pageStyles([]), [...OPERATION_STYLES]);
  const products = pageStyles([...UI_STYLES, '/css/products.css']);
  assert.equal(products.filter((href) => href === '/ui/css/lib/sidebar.css').length, 1);
  assert.equal(products.at(-1), '/css/operations.css', 'the bar\'s stylesheet comes last');
  assert.ok(products.indexOf('/css/products.css') < products.indexOf('/css/operations.css'));
  assert.equal(OPERATION_STYLES.includes('/ui/css/base.css'), false, 'base.css stays off the pages without the table (I-077)');
  const {pagesRouter} = await import('../src/http/routes/pages.js');
  const {coreNavItems} = pagesRouter({config: {shopify: {}}, hooks: {applyFilters: async (name, value) => value}, log: {debug() {}}});
  assert.deepEqual(coreNavItems().map((item) => [item.path, item.tool ?? null]), [
    ['/app', null],
    ['/app/products', 'catalog.view'],
    ['/app/operations', 'catalog.*'],
    // The inbox (stage 8, step 2): its own tool.
    ['/app/inbox', 'inbox.events'],
    ['/app/access', 'access.manage'],
  ]);
});

// ─── Discrepancies (stage 5, step 5; D-071 item 5) ─────────────────────────────

test('discrepancies count both kinds; a queued operation behind a held queue says it waits', () => {
  const done = operation({status: 'done', products: {total: 10, written: 9, settled: 10}, values: {conflict: 1, failed: 0}, discrepancies: {values: 3, before: 1, after: 2}, remainingSeconds: null});
  assert.equal(statusText(done), 'Finished, with discrepancies');
  assert.equal(progressText(done, {locale: 'en-US'}), 'Finished: 9 of 10, discrepancies 3 · the queue goes on');
  // Holding the queue it is "Queue paused" on the bar; its own line does not say the queue goes on.
  assert.equal(progressText({...done, holdsQueue: true}, {locale: 'en-US'}), 'Finished: 9 of 10, discrepancies 3');
  assert.equal(progressText({...done, values: {conflict: 0}, discrepancies: {values: 0, before: 0, after: 0}}, {locale: 'en-US'}), 'Finished: 9 of 10, discrepancies 0', 'no discrepancies, nothing to say of the queue');
  // An operation from before step 5 has its skipped values only.
  const older = operation({status: 'done_with_errors', products: {total: 10, written: 9, settled: 10}, values: {conflict: 2, failed: 0}, discrepancies: {values: 0, before: 0, after: 0}});
  assert.equal(progressText(older, {locale: 'en-US'}), 'Finished: 9 of 10, discrepancies 2 · the queue goes on');
  assert.equal(progressText(operation({status: 'queued', products: {total: 5}}), {locale: 'en-US', held: true}), '5 products; it waits: the queue is paused');
  assert.equal(progressText(operation({status: 'queued', products: {total: 1}}), {locale: 'en-US', held: true}), '1 product; it waits: the queue is paused');
  // Which operations hold it, as the server says (D-110).
  assert.equal(progressText(operation({status: 'queued', products: {total: 5}, heldBy: ['447']}), {locale: 'en-US', held: true}), '5 products; it waits: the queue is held by operation #447');
  assert.equal(progressText(operation({status: 'queued', products: {total: 1}, heldBy: ['447', '450']}), {locale: 'en-US', held: true}), '1 product; it waits: the queue is held by operations #447 and #450');
  assert.equal(progressText(operation({status: 'queued', products: {total: 5}, heldBy: ['447', '450', '452']}), {locale: 'en-US', held: true}), '5 products; it waits: the queue is held by operations #447, #450 and #452');
  assert.equal(heldByText(['9']), 'operation #9');
});

// D-110: two operations hold the queue. Each row's "Continue the queue" sends its
// own operation; the one waiting names who still holds it.
test('two operations hold the queue: each row continues its own, and the one waiting names who still holds it', async () => {
  requests.length = 0;
  const holding = (id) => operation({id, status: 'done_with_errors', products: {total: 5, written: 4, settled: 5}, values: {conflict: 1, failed: 0}, discrepancies: {values: 1, before: 1, after: 0}, holdsQueue: true, remainingSeconds: null});
  let holds = ['447', '450'];
  answer = (path, options) => {
    if (path === '/api/operations/active') {
      const waiting = holds.length > 0
        ? operation({id: '455', status: 'queued', position: 1, products: {total: 1}, heldBy: holds})
        : operation({id: '455', status: 'running'});
      return json({currency: 'USD', operations: [waiting], finished: null, held: holds.map(holding)});
    }
    if (path === '/api/operations/queue/continue' && options.method === 'POST') {
      holds = holds.filter((id) => id !== JSON.parse(options.body).operationId);
      return json({released: 1, held: holds, started: holds.length === 0 ? ['455'] : []});
    }
    return json({error: 'not_found'}, 404);
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const bar = initOperationsBar(container, {locale: 'en-US'});
  const waitingLine = () => container.querySelector('.sbe-opbar-queued .sbe-opbar-progress').textContent;
  const heldRows = () => [...container.querySelectorAll('.sbe-opbar-held')];
  try {
    await settle();
    assert.deepEqual(heldRows().map((box) => box.dataset.id), ['447', '450']);
    // Each row says its number - the one the waiting line names.
    assert.deepEqual(heldRows().map((box) => box.querySelector('.sbe-opbar-number').textContent), ['Operation #447', 'Operation #450']);
    assert.equal(waitingLine(), '1 product; it waits: the queue is held by operations #447 and #450');

    heldRows()[0].querySelector('.sbe-opbar-continue').click();
    await settle();
    assert.deepEqual(requests.filter((r) => r.path === '/api/operations/queue/continue').map((r) => r.body), [{operationId: '447'}]);
    assert.deepEqual(heldRows().map((box) => box.dataset.id), ['450'], 'the other still holds the queue');
    assert.equal(waitingLine(), '1 product; it waits: the queue is held by operation #450');

    heldRows()[0].querySelector('.sbe-opbar-continue').click();
    await settle();
    assert.deepEqual(requests.filter((r) => r.path === '/api/operations/queue/continue').map((r) => r.body), [{operationId: '447'}, {operationId: '450'}]);
    assert.deepEqual(heldRows(), []);
    assert.equal(container.querySelector('.sbe-opbar-item .sbe-opbar-status').textContent, 'Running', 'no hold left: the queue went on');
  } finally {
    bar.stop();
  }
});

test('the queue held by discrepancies: every staff member sees it once, with its report and "Continue the queue", which is sent', async () => {
  requests.length = 0;
  const held = operation({status: 'done_with_errors', products: {total: 100, written: 97, settled: 100}, values: {conflict: 1, failed: 0}, discrepancies: {values: 3, before: 1, after: 2}, holdsQueue: true, remainingSeconds: null});
  let continued = false;
  answer = (path, options) => {
    if (path === '/api/operations/active') {
      return continued
        ? json({currency: 'USD', operations: [operation({id: '13', status: 'running'})], finished: null, held: []})
        : json({currency: 'USD', operations: [operation({id: '13', status: 'queued', position: 1, products: {total: 4}})], finished: held, held: [held]});
    }
    if (path === '/api/operations/queue/continue' && options.method === 'POST') {
      continued = true;
      return json({released: 1, started: ['13']});
    }
    return json({error: 'not_found'}, 404);
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const bar = initOperationsBar(container, {locale: 'en-US'});
  try {
    await settle();
    const items = [...container.querySelectorAll('.sbe-opbar-item')];
    assert.equal(items.length, 2, 'the queued one and the one holding the queue - not the finished one again');
    assert.equal(items[0].querySelector('.sbe-opbar-progress').textContent, '4 products; it waits: the queue is paused');
    const box = container.querySelector('.sbe-opbar-held');
    assert.equal(box.querySelector('.sbe-opbar-status').textContent, 'Queue paused');
    assert.equal(box.querySelector('.sbe-opbar-progress').textContent,
      'Other programs changed 3 values around this operation. The next operation waits until someone continues the queue.');
    assert.equal(box.querySelector('.sbe-opbar-report').textContent, 'Report');
    box.querySelector('.sbe-opbar-continue').click();
    await settle();
    assert.ok(requests.some((r) => r.path === '/api/operations/queue/continue' && r.method === 'POST' && r.body?.operationId === held.id), 'its own hold (D-110)');
    assert.equal(container.querySelector('.sbe-opbar-held'), null);
    assert.equal(container.querySelector('.sbe-opbar-item .sbe-opbar-status').textContent, 'Running');
  } finally {
    bar.stop();
  }
});

test('the report of the discrepancies: its tab, the rows as text, values in the currency, before our write or how long after it', async () => {
  requests.length = 0;
  answer = (path) => {
    if (path === '/api/operations/12') return json({currency: 'USD', operation: operation({status: 'done_with_errors', discrepancies: {values: 2, before: 1, after: 1}})});
    if (path.startsWith('/api/operations/12/discrepancies')) {
      return json({total: 2, page: 1, perPage: 50, rows: [
        {id: '1', productId: '1', variantId: '11', productTitle: '<b>Hat</b>', variantTitle: 'Red', sku: 'SKU-1', field: 'price', ours: '10.0000', theirs: '12', source: 'after', changedAt: '2026-09-29T10:05:00.000Z', minutesAfter: 5},
        {id: '2', productId: '2', variantId: null, productTitle: 'Scarf', variantTitle: null, sku: null, field: 'title', ours: 'Scarf', theirs: 'Scarf (sale)', source: 'before', changedAt: '2026-09-29T10:06:00.000Z', minutesAfter: null},
        {id: '3', productId: '3', variantId: '31', productTitle: 'Cap', variantTitle: 'Blue', sku: 'SKU-3', field: 'price', ours: '5.00', theirs: '6.00', source: 'after', changedAt: '2026-09-29T10:07:00.000Z', minutesAfter: 0},
      ]});
    }
    return json({error: 'not_found'}, 404);
  };
  const sidebar = openOperationDetails('12', {locale: 'en-US', tab: ops.DISCREPANCIES_TAB});
  await settle();
  const root = sidebar.content_container;
  assert.match(requests.find((r) => r.path.includes('/discrepancies')).path, /\/api\/operations\/12\/discrepancies\?page=1&perPage=50$/);
  const active = [...root.querySelectorAll('.sbe-opdetails-tab')].find((button) => button.classList.contains('sbe-active'));
  assert.equal(active.textContent, 'Discrepancies (2)');
  const cells = [...root.querySelectorAll('td')].map((cell) => cell.textContent);
  assert.ok(cells.includes('<b>Hat</b>'), 'a title from the shop is text');
  assert.equal(root.querySelectorAll('b').length, 0);
  assert.deepEqual([...root.querySelectorAll('td.sbe-op-value')].map((cell) => cell.textContent), ['$10.00', '$12.00', 'Scarf', 'Scarf (sale)', '$5.00', '$6.00']);
  for (const words of ['5 min after our write', 'Before our write: not written', 'Less than a minute after our write', 'SKU-1', 'Price', 'Title']) assert.ok(cells.includes(words), words);
  assert.ok(!cells.includes('0 min after our write'));
  sidebar.close();
});

// ─── The rollback (stage 5, step 6; D-101 item 5, D-102) ───────────────────────

test('a rollback in words: what it rolls back, no row "changed later" (D-127), who continued the queue and why; who may start one', () => {
  const rollback = operation({id: '13', toolId: 'catalog.bulk.rollback', kind: 'rollback', rollbackOf: '12', description: {field: 'price', action: 'rollback', params: {operationId: '12'}}, products: {total: 2, written: 0, settled: 0}});
  assert.equal(operationText(rollback), 'Rollback of operation #12 (Price) — 2 products');
  assert.equal(operationText({...rollback, products: {total: 1}}), 'Rollback of operation #12 (Price) — 1 product');
  assert.ok(!ops.ITEM_STATUSES.includes('later'), 'a rollback leaves nothing alone');
  assert.equal(lang.operations.item.later, undefined);

  assert.equal(ops.canRollBack(operation({status: 'done', reversible: true})), true);
  assert.equal(ops.canRollBack(operation({status: 'done', reversible: false})), false, 'the server said no: a rollback, not over, nothing written');
  assert.equal(ops.canRollBack(operation({status: 'done', reversible: true, rolledBack: {id: '13', status: 'running'}})), false, 'its rollback is under way, on the bar');
  assert.equal(ops.canRollBack(operation({status: 'done', reversible: true, rolledBack: {id: '13', status: 'cancelled'}})), true, 'a stopped rollback: the rest may be rolled back');
  assert.equal(ops.canRollBack(operation({status: 'done', reversible: true, rolledBack: {id: '13', status: 'done_with_errors'}})), true, 'values left alone may be returnable later');
  // D-127 (R-188): rolled back "done", the values may have changed again since - the button stays; the preview says if nothing returns.
  assert.equal(ops.canRollBack(operation({status: 'done', reversible: true, rolledBack: {id: '13', status: 'done'}})), true, 'a rollback "done" leaves the button');
  assert.equal(ops.canRollBack(operation({status: 'done', reversible: true, rolledBack: {id: '13', status: 'queued'}})), false, 'its rollback waits in the queue');

  assert.equal(ops.releasedText(operation({queueReleased: {by: '101', mine: true, forRollback: '13'}})), 'Queue continued by you: rollback #13 started.');
  assert.equal(ops.releasedText(operation({queueReleased: {by: '555', mine: false, forRollback: null}})), 'Queue continued by User #555.');
  assert.equal(ops.releasedText(operation({queueReleased: {by: '555', byLabel: {kind: 'name', text: 'Ada Lovelace'}, mine: false, forRollback: null}})), 'Queue continued by Ada Lovelace.');
  assert.equal(ops.releasedText(operation()), '');
});

test('the bar offers "Roll back what was written" where the server allows it: on a finished operation and on the one holding the queue; not on a rollback', async () => {
  const held = operation({id: '14', status: 'done_with_errors', products: {total: 5, written: 5, settled: 5}, discrepancies: {values: 1, before: 0, after: 1}, holdsQueue: true, reversible: true, remainingSeconds: null});
  let state = {currency: 'USD', operations: [], finished: held, held: [held]};
  answer = (path) => (path === '/api/operations/active' ? json(state) : json({error: 'not_found'}, 404));
  const container = document.createElement('div');
  document.body.appendChild(container);
  const bar = initOperationsBar(container, {locale: 'en-US'});
  try {
    await settle();
    const box = container.querySelector('.sbe-opbar-held');
    assert.deepEqual([...box.querySelectorAll('button')].map((b) => b.textContent), ['Report', 'Roll back what was written', 'Continue the queue']);

    const rollback = operation({id: '15', status: 'done', kind: 'rollback', reversible: false, rollbackOf: '14', description: {field: 'price', action: 'rollback', params: {operationId: '14'}}, remainingSeconds: null});
    state = {currency: 'USD', operations: [], finished: rollback, held: []};
    await bar.refresh();
    assert.equal(container.querySelector('.sbe-opbar-rollback'), null, 'a rollback is not rolled back in turn');
    assert.equal(container.querySelector('.sbe-opbar-what').textContent, 'Rollback of operation #14 (Price) — 100 products');
  } finally {
    bar.stop();
  }
});

// The panel of a rollback's preview: the words the answer's totals make, the
// items a page at a time with "Now" and "Before the operation", and the confirmation by
// the number of products that return.
const rollbackPreview = {
  draft: {
    id: '7', tool: 'catalog.bulk.rollback', field: 'price', action: 'rollback', params: {operationId: '12'}, status: 'ready',
    totals: {products: 4, productsChanging: 2, productsUnchanged: 2, productsGone: 1, items: 5, change: 3, same: 1, invalid: 1, reasons: {gone: 1}},
  },
  operation: operation({status: 'done', reversible: true}),
  estimate: {minutes: 1, productsPerSecond: 8, restoreRate: 100, restoreRateKnown: true},
  warning: {days: 30, afterWrite: null},
};

// D-128, R-257: a large rollback is built in the background - the line while
// it builds, then the preview as ever.
test('the rollback\'s preview built in the background: "Preparing…", the draft asked again, then the preview', {timeout: 10_000}, async () => {
  let asked = 0;
  answer = (path, options) => {
    if (path === '/api/operations/12/rollback' && options.method === 'POST') {
      return json({draft: {...rollbackPreview.draft, status: 'building', progress: {done: 0, total: 4, stuck: false}}, operation: rollbackPreview.operation}, 202);
    }
    if (path === '/api/operations/rollback/drafts/7') {
      asked += 1;
      return json(rollbackPreview);
    }
    if (path.startsWith('/api/operations/rollback/drafts/7/items')) return json({total: 0, page: 1, perPage: 50, outcome: null, rows: []});
    if (path === '/api/operations/active') return json({currency: 'USD', operations: [], finished: null, held: []});
    return json({error: 'not_found'}, 404);
  };
  const sidebar = ops.openRollback(operation({status: 'done', reversible: true}), {currency: 'USD', locale: 'en-US'});
  await settle();
  assert.equal(sidebar.content_container.querySelector('.sbe-bulk-building').textContent, 'Preparing the preview: 0 of 4 products.');
  for (let i = 0; i < 40 && asked === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  await settle();
  await settle();
  const totals = [...sidebar.content_container.querySelectorAll('.sbe-bulk-totals li')].map((li) => li.textContent);
  assert.match(totals[0], /^Will return: 2 products/);
  sidebar.close();
});

// One product of one value: "1 product (1 value)" (R-195, R-201).
test('the rollback\'s preview of one value: "Will return: 1 product (1 value)"', async () => {
  const one = {...rollbackPreview, draft: {...rollbackPreview.draft, totals: {products: 1, productsChanging: 1, productsUnchanged: 0, productsGone: 0, items: 1, change: 1, same: 0, invalid: 0, reasons: {}}}};
  answer = (path, options) => {
    if (path === '/api/operations/12/rollback' && options.method === 'POST') return json(one);
    if (path.startsWith('/api/operations/rollback/drafts/7/items')) return json({total: 0, page: 1, perPage: 50, outcome: null, rows: []});
    if (path === '/api/operations/active') return json({currency: 'USD', operations: [], finished: null, held: []});
    return json({error: 'not_found'}, 404);
  };
  const sidebar = ops.openRollback(operation({status: 'done', reversible: true}), {currency: 'USD', locale: 'en-US'});
  await settle();
  const totals = [...sidebar.content_container.querySelectorAll('.sbe-bulk-totals li')].map((li) => li.textContent);
  assert.equal(totals[0], 'Will return: 1 product (1 value)');
  sidebar.close();
});

test('the rollback\'s preview: what returns - whatever was changed since (D-127) - the items as text with "Now" and "Before the operation", confirmed by the number - the bar asked at once', async () => {
  requests.length = 0;
  answer = (path, options) => {
    if (path === '/api/operations/12/rollback' && options.method === 'POST') return json(rollbackPreview);
    if (path.startsWith('/api/operations/rollback/drafts/7/items')) {
      return json({total: 2, page: 1, perPage: 50, outcome: null, rows: [
        {seq: 0, productId: '1', variantId: '11', productTitle: '<i>Cap</i>', variantTitle: 'Red', oldValue: '11.0000', newValue: '10.00', outcome: 'change', reason: null},
        {seq: 1, productId: '2', variantId: '21', productTitle: 'Hat', variantTitle: 'Blue', oldValue: '40.0000', newValue: '40.00', outcome: 'same', reason: null},
      ]});
    }
    if (path === '/api/operations/rollback/drafts/7/confirm' && options.method === 'POST') {
      if (JSON.parse(options.body).count !== 2) return json({error: 'count_mismatch', products: 2}, 422);
      return json({confirmed: true, released: true, operation: operation({id: '13', kind: 'rollback', status: 'running'})});
    }
    if (path === '/api/operations/active') return json({currency: 'USD', operations: [], finished: null, held: []});
    return json({error: 'not_found'}, 404);
  };
  const started = [];
  const sidebar = ops.openRollback(operation({status: 'done', reversible: true, holdsQueue: true}), {currency: 'USD', locale: 'en-US', onStarted: (started_) => started.push(started_.id)});
  await settle();
  const root = sidebar.content_container;
  assert.deepEqual(requests[0], {path: '/api/operations/12/rollback', method: 'POST', body: {}});
  assert.equal(root.querySelector('.sbe-rollback-what').textContent, 'Price +100%, rounded up to the ending .89 — 100 products');
  const notes = [...root.querySelectorAll('.sbe-bulk-note')].map((p) => p.textContent);
  assert.equal(notes.length, 2);
  // D-127: the person is told that what was changed since is written over.
  assert.equal(notes[0], 'Every value this operation wrote goes back to what it was before the operation - whatever was changed since, in the Shopify admin, by another app or by another operation.');
  assert.match(notes[1], /holds the queue with its discrepancies/);
  assert.deepEqual([...root.querySelectorAll('.sbe-bulk-totals li')].map((li) => li.textContent), [
    'Will return: 2 products (3 values)',
    'Already as before the operation: 1 value',
    'Gone from the shop: 1 product (1 value)',
  ]);
  assert.deepEqual([...root.querySelectorAll('.sbe-bulk-tab')].map((b) => b.textContent),
    ['All', 'Will return', 'Already as before', 'Gone from the shop']);
  assert.deepEqual([...root.querySelectorAll('.sbe-bulk-table th')].map((th) => th.textContent), ['Product', 'Variant', 'Now', 'Before the operation', 'Result']);
  const cells = [...root.querySelectorAll('.sbe-bulk-table td')].map((td) => td.textContent);
  assert.deepEqual(cells, ['<i>Cap</i>', 'Red', '$11.00', '$10.00', 'Will return', 'Hat', 'Blue', '$40.00', '$40.00', 'Already as before']);
  assert.equal(root.querySelectorAll('i').length, 0, 'a title from the shop is text');

  const tab = [...root.querySelectorAll('.sbe-bulk-tab')].find((b) => b.textContent === 'Already as before');
  tab.click();
  await settle();
  assert.match(requests.at(-1).path, /\/api\/operations\/rollback\/drafts\/7\/items\?page=1&perPage=50&outcome=same$/);

  assert.match(root.querySelector('.sbe-bulk-confirm').textContent, /2 products will return\. Type their number to confirm\./);
  const count = root.querySelector('.sbe-bulk-confirm input');
  count.value = '3';
  const confirm = [...root.querySelectorAll('.sbe-bulk-confirm button')].find((b) => b.textContent === 'Confirm');
  confirm.click();
  await settle();
  // The server checks the number; its answer is said in the rollback's words.
  assert.equal(root.querySelector('.sbe-bulk-confirm .sbe-bulk-status-error').textContent, 'The number does not match: 2 products will return.');
  assert.deepEqual(started, []);
  count.value = '2';
  confirm.click();
  await settle();
  assert.deepEqual(requests.filter((r) => r.path.endsWith('/confirm')).map((r) => r.body), [{count: 3}, {count: 2}]);
  assert.deepEqual(started, ['13']);
  assert.ok(requests.some((r) => r.path === '/api/operations/active'), 'the bar asked at once');
});

// D-120: read on the rollback is its preview - the words in place of the
// confirmation, as for the mass operation.
test('who may only preview a rollback: its preview and rows, and "You can preview, but applying needs the store owner\'s permission" in place of the confirmation', async () => {
  requests.length = 0;
  answer = (path, options) => {
    if (path === '/api/operations/12/rollback' && options.method === 'POST') return json(rollbackPreview);
    if (path.startsWith('/api/operations/rollback/drafts/7/items')) {
      return json({total: 1, page: 1, perPage: 50, outcome: null, rows: [
        {seq: 0, productId: '1', variantId: '11', productTitle: 'Cap', variantTitle: 'Red', oldValue: '11.0000', newValue: '10.00', outcome: 'change', reason: null},
      ]});
    }
    return json({error: 'not_found'}, 404);
  };
  const access = new Map([['catalog.bulk.edit', {read: true, 'read+write': true}], ['catalog.bulk.rollback', {read: true, 'read+write': false}]]);
  const sidebar = ops.openRollback(operation({status: 'done', reversible: true}), {currency: 'USD', locale: 'en-US', access});
  await settle();
  const root = sidebar.content_container;
  assert.equal(root.querySelectorAll('.sbe-bulk-table td').length > 0, true, 'the rows are seen');
  const confirm = root.querySelector('.sbe-bulk-confirm');
  assert.equal(confirm.querySelector('.sbe-bulk-preview-only').textContent, 'You can preview, but applying needs the store owner\'s permission.');
  assert.equal(confirm.querySelectorAll('input').length + confirm.querySelectorAll('button').length, 0);
  assert.equal(requests.some((r) => r.path.endsWith('/confirm')), false);
  document.querySelector('.botoscope-static-sidebar .botoscope-sidebar-close a')?.click();
});

// D-121: a rollback writes the operation's field back - a field Shopify does
// not let the person change is previewed, not applied.
test('who may roll back but not change prices in Shopify: the rollback of prices is previewed, "your Shopify permissions don\'t allow editing prices" in place of the confirmation', async () => {
  requests.length = 0;
  answer = (path, options) => {
    if (path === '/api/operations/12/rollback' && options.method === 'POST') return json(rollbackPreview);
    if (path.startsWith('/api/operations/rollback/drafts/7/items')) return json({total: 0, page: 1, perPage: 50, outcome: null, rows: []});
    return json({error: 'not_found'}, 404);
  };
  const access = new Map([['catalog.bulk.edit', {read: true, 'read+write': true}], ['catalog.bulk.rollback', {read: true, 'read+write': true}]]);
  access.fields = {title: {write: true, why: null}, price: {write: false, why: 'shopify_prices'}};
  const sidebar = ops.openRollback(operation({status: 'done', reversible: true}), {currency: 'USD', locale: 'en-US', access});
  await settle();
  const confirm = sidebar.content_container.querySelector('.sbe-bulk-confirm');
  assert.equal(confirm.querySelector('.sbe-bulk-preview-only').textContent, 'You can preview, but your Shopify permissions don\'t allow editing prices.');
  assert.equal(confirm.querySelectorAll('input').length + confirm.querySelectorAll('button').length, 0);
  assert.equal(requests.some((r) => r.path.endsWith('/confirm')), false);
  document.querySelector('.botoscope-static-sidebar .botoscope-sidebar-close a')?.click();
});

test('a rollback refused says why in its panel: a rollback of a rollback, an operation not over, nothing written', async () => {
  for (const [error, words] of [
    ['not_reversible', /A rollback is not rolled back in turn/],
    ['not_over', /has not ended yet/],
    ['nothing_written', /wrote nothing/],
    ['purged', /older than 90 days: its values were removed from the journal, so it can no longer be rolled back/],
  ]) {
    answer = (path) => (path === '/api/operations/12/rollback' ? json({error, keptDays: 90}, 409) : json({error: 'not_found'}, 404));
    const sidebar = ops.openRollback(operation({status: 'done', reversible: true}), {currency: 'USD', locale: 'en-US'});
    await settle();
    assert.match(sidebar.content_container.querySelector('.sbe-bulk-status-error').textContent, words, error);
    sidebar.close();
  }
});

test('the history: "Roll back" on an operation that may be rolled back, which opens the preview; a rollback has none; one rolled back says by which', async () => {
  document.body.textContent = '';
  document.body.appendChild(shade);
  requests.length = 0;
  answer = (path) => {
    if (path.startsWith('/api/operations?')) {
      return json({total: 3, page: 1, perPage: 20, currency: 'USD', rows: [
        operation({id: '13', status: 'done', kind: 'rollback', reversible: false, rollbackOf: '12', toolTitle: 'Roll back an operation', description: {field: 'price', action: 'rollback', params: {operationId: '12'}}, products: {total: 2, written: 2, settled: 2}}),
        operation({id: '12', status: 'done', reversible: true, rolledBack: {id: '13', status: 'cancelled'}}),
        operation({id: '11', status: 'done', reversible: true}),
      ]});
    }
    if (path === '/api/operations/11/rollback') return json({...rollbackPreview, operation: operation({id: '11', status: 'done', reversible: true})});
    return json({error: 'not_found'}, 404);
  };
  const root = document.createElement('div');
  document.body.appendChild(root);
  initOperationsHistory(root, {locale: 'en-US'});
  await settle();
  const rows = root.querySelectorAll('.sbe-ophistory-table tr');
  const cellsOf = (row) => [...row.querySelectorAll('td')].map((cell) => cell.textContent);
  assert.deepEqual(cellsOf(rows[1]).slice(2, 6), ['Roll back an operation', 'Rollback of operation #12 (Price) — 2 products', '2 of 2', 'Finished']);
  assert.equal(rows[1].querySelector('.sbe-ophistory-rollback'), null, 'a rollback is not rolled back in turn');
  assert.equal(cellsOf(rows[2])[5], 'Finished · rolled back: #13');
  assert.ok(rows[2].querySelector('.sbe-ophistory-rollback'), 'the rest of a stopped rollback may be rolled back again - the preview says what is left');
  assert.equal(rows[3].querySelector('.sbe-ophistory-rollback').getAttribute('title'), lang.operations.rollback_hint);
  rows[3].querySelector('.sbe-ophistory-rollback').click();
  await settle();
  assert.ok(requests.some((r) => r.path === '/api/operations/11/rollback' && r.method === 'POST'));
  document.querySelector('.botoscope-static-sidebar .botoscope-sidebar-close a')?.click();
  root.remove?.() ?? root.parentNode?.removeChild(root);
});

// D-107: an operation older than the journal's term keeps its line in the
// history and its details, and says in words why it has no rollback.
test('an operation older than the journal: the history says it cannot be rolled back, the details say when its rows went', async () => {
  document.body.textContent = '';
  document.body.appendChild(shade);
  answer = (path) => {
    if (path.startsWith('/api/operations?')) {
      return json({total: 1, page: 1, perPage: 20, currency: 'USD', keptDays: 90, rows: [
        operation({id: '7', status: 'done', reversible: false, purgedAt: '2026-12-30T10:00:00.000Z'}),
      ]});
    }
    if (path === '/api/operations/7') return json({currency: 'USD', keptDays: 90, operation: operation({id: '7', status: 'done', reversible: false, purgedAt: '2026-12-30T10:00:00.000Z'})});
    if (path.startsWith('/api/operations/7/items')) return json({total: 0, page: 1, perPage: 50, rows: []});
    return json({error: 'not_found'}, 404);
  };
  const root = document.createElement('div');
  document.body.appendChild(root);
  initOperationsHistory(root, {locale: 'en-US'});
  await settle();
  const row = root.querySelectorAll('.sbe-ophistory-table tr')[1];
  assert.equal(row.querySelector('.sbe-ophistory-rollback'), null, 'no "Roll back"');
  assert.equal(row.querySelector('.sbe-ophistory-purged').textContent, 'Older than 90 days: its values were removed from the journal, so it can no longer be rolled back.');
  root.remove?.() ?? root.parentNode?.removeChild(root);

  const sidebar = openOperationDetails('7', {locale: 'en-US'});
  await settle();
  const said = sidebar.content_container.querySelector('.sbe-opdetails-purged').textContent;
  assert.match(said, /^This operation is older than 90 days. On .+ its values and its report of discrepancies were removed from the journal: the list of its products is gone, and it can no longer be rolled back.$/);
  // No count of discrepancies that went with its report, no tabs over no list.
  assert.equal(sidebar.content_container.querySelector('.sbe-opdetails-state').textContent, 'Finished · Finished: 37 of 100');
  assert.equal(sidebar.content_container.querySelector('.sbe-opdetails-tabs').hidden, true);
  assert.match(said, /2026/, 'the day its rows went');
  assert.equal(sidebar.content_container.querySelector('.sbe-opdetails-table'), null, 'no table of rows');
  assert.equal(sidebar.content_container.querySelector('.sbe-opdetails-empty').textContent, 'The list of products is gone: the values of an operation older than 90 days are removed from the journal.');
  document.querySelector('.botoscope-static-sidebar .botoscope-sidebar-close a')?.click();
});

test('the details of a rollback open the operation it rolls back; an operation says who continued the queue for its rollback', async () => {
  requests.length = 0;
  answer = (path) => {
    if (path === '/api/operations/13') {
      return json({currency: 'USD', operation: operation({id: '13', status: 'done', kind: 'rollback', rollbackOf: '12', description: {field: 'price', action: 'rollback', params: {operationId: '12'}}})});
    }
    if (path === '/api/operations/12') {
      return json({currency: 'USD', operation: operation({status: 'done', queueReleased: {by: '555', mine: false, forRollback: '13', at: '2026-09-30T14:00:00.000Z'}, rolledBack: {id: '13', status: 'done'}})});
    }
    if (/^\/api\/operations\/1[23]\/items/.test(path)) return json({total: 0, page: 1, perPage: 50, rows: []});
    return json({error: 'not_found'}, 404);
  };
  const sidebar = openOperationDetails('13', {locale: 'en-US'});
  await settle();
  const source = sidebar.content_container.querySelector('.sbe-opdetails-source');
  assert.equal(source.textContent, 'Open operation #12');
  source.click();
  await settle();
  assert.ok(requests.some((r) => r.path === '/api/operations/12'));
  const opened = [...document.querySelectorAll('.sbe-opdetails-released')].map((p) => p.textContent);
  assert.ok(opened.includes('Queue continued by User #555: rollback #13 started.'), opened.join(' | '));
  assert.ok([...document.querySelectorAll('.sbe-opdetails-rolled-back')].some((p) => p.textContent === 'rolled back: #13'));
  document.querySelector('.botoscope-static-sidebar .botoscope-sidebar-close a')?.click();
});

// ─── What the person may use (stage 6, step 4) ───────────────────────────────

// The bar and the history hide the buttons of what the person may not use;
// the server refuses them all the same (tests/access-routes.test.js).
test('the bar and the history offer only what the person may use: Stop and "Continue the queue" at the write level of the operation\'s tool, a rollback at the read level of the rollback\'s', async () => {
  const accessOf = (bulk, rollback) => new Map([
    ['catalog.bulk.edit', {read: bulk !== 'none', 'read+write': bulk === 'read+write'}],
    ['catalog.bulk.rollback', {read: rollback !== 'none', 'read+write': rollback === 'read+write'}],
  ]);
  const held = operation({id: '14', status: 'done_with_errors', products: {total: 5, written: 5, settled: 5}, discrepancies: {values: 1, before: 0, after: 1}, holdsQueue: true, reversible: true, remainingSeconds: null});
  answer = (path) => {
    if (path === '/api/operations/active') return json({currency: 'USD', operations: [operation()], finished: null, held: [held]});
    if (path.startsWith('/api/operations?')) return json({total: 1, page: 1, perPage: 20, currency: 'USD', rows: [operation({id: '11', status: 'done', reversible: true})]});
    return json({error: 'not_found'}, 404);
  };
  const offered = async (access) => {
    const container = document.createElement('div');
    const history = document.createElement('div');
    document.body.append(container, history);
    const bar = initOperationsBar(container, {locale: 'en-US', access});
    initOperationsHistory(history, {locale: 'en-US', access});
    await settle();
    bar.stop();
    const seen = {
      stop: container.querySelectorAll('.sbe-opbar-stop').length,
      held: [...container.querySelectorAll('.sbe-opbar-held button')].map((b) => b.textContent),
      historyRollback: history.querySelectorAll('.sbe-ophistory-rollback').length,
    };
    for (const element of [container, history]) element.remove?.() ?? element.parentNode?.removeChild(element);
    return seen;
  };
  const everything = {stop: 1, held: ['Report', 'Roll back what was written', 'Continue the queue'], historyRollback: 1};
  assert.deepEqual(await offered(accessOf('read', 'none')), {stop: 0, held: ['Report'], historyRollback: 0}, 'a look at the mass operation only');
  assert.deepEqual(await offered(accessOf('read+write', 'none')), {stop: 1, held: ['Report', 'Continue the queue'], historyRollback: 0});
  assert.deepEqual(await offered(accessOf('read', 'read')), {stop: 0, held: ['Report', 'Roll back what was written'], historyRollback: 1});
  assert.deepEqual(await offered(accessOf('read+write', 'read')), everything);
  assert.deepEqual(await offered(null), everything, 'no answer about the rights: nothing hidden - the server decides');
});
