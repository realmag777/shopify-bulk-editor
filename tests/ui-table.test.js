// The donor's table and sidebar (public/ui, stage 2 step 2) with shop data in
// them.
//
// D-055 item 4: a cell writes its value as text, markup only for a column that
// declares html: true; the sidebar title is text. D-057 carries the same rule
// to the link and select elements, the select helper, the textarea and
// message(). The fake DOM parses markup
// like a browser does for these cases, so a title that went through innerHTML
// or DOMParser would become an IMG element here - and the tests look for one.
// A control test puts the same string into an html: true column and sees the
// IMG appear, which shows the check can fail.
//
// Nothing here runs scripts or loads images. The proof that nothing fires in a
// browser is the live check with a real product (D-056).
//
// Also covered: the adapted places of the transfer - the strings come from
// languages/en.json through window.SBE.lang, and column positions go to the
// staff member's prefs on the server (I-073).

import test from 'node:test';
import assert from 'node:assert/strict';
import {once, setMaxListeners} from 'node:events';
import {readFileSync} from 'node:fs';

import {installFakeDom} from './helpers/fake-dom.js';

const document = installFakeDom();
// The donor's header adds mousemove and mouseup listeners to the document on
// every draw and never removes them (I-073); Node would warn past ten.
setMaxListeners(0, document);

// The page carries the strings as window.SBE.lang (views/layout.html); the
// real file stands in for the server's merged strings.
const lang = JSON.parse(readFileSync(new URL('../languages/en.json', import.meta.url), 'utf8'));
globalThis.SBE = {lang};

// fetch for public/app/api.js: records each request and answers with answer().
const requests = [];
let answer = () => new Response('{"error":"not_found"}', {status: 404});
globalThis.fetch = async (path, options = {}) => {
  requests.push({path, method: options.method, body: options.body === undefined ? undefined : JSON.parse(options.body)});
  return answer(path, options);
};
const json = (body, status = 200) => new Response(JSON.stringify(body), {status});

const {default: Table} = await import('../public/ui/table/table.js');
const {default: Sidebar} = await import('../public/ui/lib/sidebar.js');
const {default: Helper} = await import('../public/ui/table/lib/helper.js');
const {default: Link} = await import('../public/ui/table/ae/link.js');
const {default: Select} = await import('../public/ui/table/ae/select.js');
const {default: Textarea} = await import('../public/ui/table/ae/textarea.js');
const {message} = await import('../public/ui/lib/functions.js');

const PAYLOAD = '<img src=x onerror=alert(1)>';

async function drawTable({header, rows, constantKey = '', extra = {}}) {
  const wrapper = document.createElement('div');
  document.body.appendChild(wrapper);
  const drawn = once(document, 'data-table-drawn');
  const table = new Table(wrapper, {
    header,
    raw_rows_data: rows,
    format_data: (row) => ({...row, extra: {id: row.id}}),
    attributes: {'data-per-page': 50, 'data-records-count': rows.length},
    ...extra,
  }, constantKey);
  await drawn;
  return {table, wrapper};
}

const htmlWritesWith = (needle) => document.htmlWrites.filter((write) => write.value.includes(needle));

// ─── Cells ────────────────────────────────────────────────────────────────────

test('a product title with markup is written into its cell as text', async () => {
  const before = htmlWritesWith('onerror').length;
  const {table, wrapper} = await drawTable({
    header: [
      {key: 'title', value: 'Title', width: '60%'},
      {key: 'vendor', value: 'Vendor', width: '40%'},
    ],
    rows: [{id: 1, title: PAYLOAD, vendor: '<b>Acme</b>'}],
  });

  const title = table.get_cell(1, 'title').container;
  assert.equal(title.textContent, PAYLOAD);
  assert.equal(title.children.length, 0, 'the title cell holds text, no elements');
  assert.equal(table.get_cell(1, 'vendor').container.textContent, '<b>Acme</b>');

  assert.equal(wrapper.querySelectorAll('img').length, 0);
  assert.equal(wrapper.querySelectorAll('b').length, 0);
  assert.equal(htmlWritesWith('onerror').length, before, 'the title never went through innerHTML');
});

test('control: the same title in a column that declares html: true becomes markup', async () => {
  const {table, wrapper} = await drawTable({
    header: [
      {key: 'title', value: 'Title', width: '50%'},
      {key: 'badge', value: 'Badge', width: '50%', html: true},
    ],
    rows: [{id: 7, title: 'Plain', badge: PAYLOAD}],
  });

  assert.equal(table.get_cell(7, 'title').container.textContent, 'Plain');
  const images = wrapper.querySelectorAll('img');
  assert.equal(images.length, 1, 'markup in an html: true column is parsed - so the check above can fail');
  assert.equal(images[0].getAttribute('onerror'), 'alert(1)');
});

test('the header keeps its title span, and a column title is text', async () => {
  const {table, wrapper} = await drawTable({
    header: [{key: 'title', value: '<i>Title</i>', width: '100%', order: 'asc'}],
    rows: [{id: 1, title: 'A'}],
  });

  const head = wrapper.querySelector('data-table-head');
  const span = head.querySelector('.data-table-hf-cell');
  assert.ok(span, 'the header cell still has its title span');
  assert.equal(span.textContent, '<i>Title</i>');
  assert.equal(head.querySelectorAll('i').length, 0);

  // The span still works as the donor's: a click on the title flips the order.
  const ordered = once(document, 'data-table-order-col-data');
  span.dispatchEvent(new Event('click'));
  const [event] = await ordered;
  assert.equal(event.detail.data.order, 'desc');
  assert.equal(table.container.dataset.order, 'desc');
});

test('an empty table shows the no-data string from languages/en.json', async () => {
  const {wrapper} = await drawTable({
    header: [{key: 'title', value: 'Title', width: '100%'}],
    rows: [],
  });

  const cells = wrapper.querySelectorAll('data-table-row data-table-cell');
  assert.equal(cells.length, 1);
  assert.equal(cells[0].textContent, lang.common.no_data);
});

// ─── Sidebar ──────────────────────────────────────────────────────────────────

test('the sidebar title is text, and the template never carries it', () => {
  const shade = document.createElement('div');
  shade.className = 'transparent-window';
  document.body.appendChild(shade);

  const sidebar = new Sidebar('products', 1, PAYLOAD, '70%');

  const heading = sidebar.element.querySelector('header h3');
  assert.equal(heading.textContent, PAYLOAD);
  assert.equal(heading.children.length, 0);
  assert.equal(sidebar.element.querySelectorAll('img').length, 0);
  assert.ok(document.parsedHtml.every((html) => !html.includes('onerror')), 'the title never reached the HTML parser');

  assert.equal(sidebar.element.querySelector('.botoscope-sidebar-close a').textContent, lang.common.close);
  assert.equal(sidebar.content_container.textContent, lang.common.loading);
  assert.ok(shade.classList.contains('active'));
  assert.ok(document.body.contains(sidebar.element));

  sidebar.close();
  assert.equal(shade.classList.contains('active'), false);
});

test('a sidebar without a title has no header', () => {
  const sidebar = new Sidebar('products', 2, '', '70%');
  assert.equal(sidebar.element.querySelector('header'), null);
  sidebar.close();
});

// ─── Column positions: the staff member's prefs on the server ─────────────────

// A fresh list each time: the donor's prepare_cols_positions deletes entries
// from the header list it is given.
const threeColumns = () => [
  {key: 'title', value: 'Title', width: '40%'},
  {key: 'vendor', value: 'Vendor', width: '30%'},
  {key: 'price', value: 'Price', width: '30%'},
];

test('column positions are read from the prefs API and saved back to it', async () => {
  requests.length = 0;
  answer = (path, options) => (options.method === 'GET' ? json({positions: ['vendor', 'title']}) : json({ok: true}));

  const {table} = await drawTable({header: threeColumns(), rows: [{id: 1, title: 'A', vendor: 'B', price: '1.00'}], constantKey: 'products'});

  assert.deepEqual(table.data.header.map((column) => column.key), ['vendor', 'title', 'price'], 'saved order first, unsaved columns after');
  assert.deepEqual(requests, [{path: '/api/prefs/table-cols/products', method: 'GET', body: undefined}]);

  await table.set_table_col_positions(['price', 'title', 'vendor']);
  assert.deepEqual(requests[1], {path: '/api/prefs/table-cols/products', method: 'PUT', body: {positions: ['price', 'title', 'vendor']}});
});

// The products page reads the prefs itself - rows per page decides its first
// request (D-063) - and hands them to the table, which then does not ask again.
// null means the page could not read them: the default order, still no request.
test('prefs handed to the table are used as they are, without asking again', async () => {
  requests.length = 0;
  answer = () => json({positions: ['price', 'title']});

  const {table} = await drawTable({
    header: threeColumns(),
    rows: [{id: 1, title: 'A', vendor: 'B', price: '1.00'}],
    constantKey: 'products',
    extra: {prefs: {positions: ['vendor', 'title'], widths: {}, perPage: 25}},
  });
  assert.deepEqual(table.data.header.map((column) => column.key), ['vendor', 'title', 'price']);
  assert.equal(requests.length, 0);

  const unread = await drawTable({header: threeColumns(), rows: [], constantKey: 'products', extra: {prefs: null}});
  assert.deepEqual(unread.table.data.header.map((column) => column.key), ['title', 'vendor', 'price']);
  assert.equal(requests.length, 0);
});

test('a table without a key asks nothing; a failed read leaves the default order', async () => {
  requests.length = 0;
  await drawTable({header: threeColumns(), rows: [], constantKey: ''});
  assert.equal(requests.length, 0);

  answer = () => json({error: 'internal'}, 500);
  const {table} = await drawTable({header: threeColumns(), rows: [{id: 1, title: 'A', vendor: 'B', price: '1.00'}], constantKey: 'products'});
  assert.equal(requests.length, 1);
  assert.deepEqual(table.data.header.map((column) => column.key), ['title', 'vendor', 'price']);
});

// ─── Elements and notices (D-057) ─────────────────────────────────────────────

const holder = () => {
  const element = document.createElement('div');
  document.body.appendChild(element);
  return element;
};

test('a link label with markup is text; html: true on the link value lets markup in', () => {
  const plain = holder();
  new Link('k', {title: PAYLOAD, 'data-id': '7'}, plain);
  const anchor = plain.querySelector('a');
  assert.equal(anchor.textContent, PAYLOAD);
  assert.equal(plain.querySelectorAll('img').length, 0);
  assert.equal(anchor.getAttribute('data-id'), '7', 'other keys still become attributes');

  const control = holder();
  new Link('k', {title: PAYLOAD, html: true}, control);
  assert.equal(control.querySelectorAll('img').length, 1, 'control: a declared html link is parsed');
  assert.equal(control.querySelector('a').hasAttribute('html'), false, 'the flag is not an attribute');
});

test('option labels of the select element and of Helper.create_html_select are text', () => {
  const wrapper = holder();
  new Select('k', 'b', wrapper, {options: {a: PAYLOAD, b: 'Plain'}});
  const options = [...wrapper.querySelectorAll('option')];
  assert.deepEqual(options.map((option) => option.textContent), [PAYLOAD, 'Plain']);
  assert.equal(options[1].getAttribute('selected'), 'true');
  assert.equal(wrapper.querySelectorAll('img').length, 0);

  const select = Helper.create_html_select({a: PAYLOAD, b: {id: 'x', title: '<b>Vendor</b>'}}, 'a');
  assert.deepEqual([...select.querySelectorAll('option')].map((option) => option.textContent), [PAYLOAD, '<b>Vendor</b>']);
  assert.equal(select.querySelectorAll('img').length + select.querySelectorAll('b').length, 0);
});

test('a textarea keeps its value as it is: nothing parsed, "&amp;" stays "&amp;"', () => {
  const text = '<p>Fish &amp; chips</p>' + PAYLOAD;
  const wrapper = holder();
  const textarea = new Textarea('k', text, wrapper);
  assert.equal(textarea.input.value, text);
  assert.equal(wrapper.querySelectorAll('img').length, 0);

  // Control: the donor's way. Markup inside a textarea runs nothing, but the
  // references are decoded - what went in is not what comes back.
  const donorWay = document.createElement('textarea');
  donorWay.innerHTML = text;
  assert.equal(donorWay.value, '<p>Fish & chips</p>' + PAYLOAD);
});

test('a notice shows its text as text; {html: true} lets markup in', () => {
  message(PAYLOAD, 'notice', -1);
  const growls = document.getElementById('growls');
  assert.equal(growls.querySelector('.growl-message').textContent, PAYLOAD);
  assert.equal(growls.querySelectorAll('img').length, 0);

  message(PAYLOAD, 'error', -1, {html: true});
  assert.equal(growls.querySelectorAll('img').length, 1, 'control: markup asked for is parsed');
});

// ─── Header and footer keys (I-079) ───────────────────────────────────────────

test('header and footer cells carry the key of their column, so a column can be styled whole', async () => {
  const {wrapper} = await drawTable({header: threeColumns(), rows: [{id: 1, title: 'A', vendor: 'B', price: '1.00'}]});
  const keys = (part) => [...wrapper.querySelectorAll(`${part} data-table-cell`)].map((cell) => cell.getAttribute('data-key'));
  assert.deepEqual(keys('data-table-head'), ['title', 'vendor', 'price']);
  assert.deepEqual(keys('data-table-foot'), ['title', 'vendor', 'price']);
  assert.deepEqual(keys('data-table-row'), ['title', 'vendor', 'price']);
});
