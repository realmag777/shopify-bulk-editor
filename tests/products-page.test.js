// public/app/products.js - the product page (stage 2, step 5) - on the fake
// DOM, with fetch answering in place of the server.
//
// Three things are checked.
// 1. The formatting: prices from the mirror's DECIMAL strings, the date in the
//    browser's time zone to the minute (D-059), the status words.
// 2. Shop data stays text: a title, vendor, SKU or sidebar title with markup in
//    it shows as that markup, and no element is made from it (D-055 item 4,
//    D-056). And the second layer (I-078): with the plugin's innerHTML put
//    back into cell.js, the page's rows are still text - the page never hands
//    the cell a string of shop data.
// 3. The page's wiring: the first load, search, sorting, paging and moving a
//    column each send the request they should.
//
// The fake DOM runs no scripts; the proof in a browser is D-056.

import test from 'node:test';
import assert from 'node:assert/strict';
import {once, setMaxListeners} from 'node:events';
import {readFileSync} from 'node:fs';

import {installFakeDom} from './helpers/fake-dom.js';

const document = installFakeDom();
setMaxListeners(0, document);
const lang = JSON.parse(readFileSync(new URL('../languages/en.json', import.meta.url), 'utf8'));
globalThis.SBE = {lang};

// fetch for public/app/api.js: every request is recorded, answer() replies.
// All but GET /api/tools - what the person may do, asked once a page (stage
// 6, step 4): everything, unless a test hands the page its own `access`.
const TOOL_IDS = ['catalog.view', 'catalog.edit.inline', 'catalog.bulk.edit', 'catalog.bulk.rollback', 'access.manage'];
const requests = [];
let answer = () => new Response('{"error":"not_found"}', {status: 404});
globalThis.fetch = async (path, options = {}) => {
  if (path === '/api/tools') return json({tools: TOOL_IDS.map((id) => ({id, access: {read: true, 'read+write': true}}))});
  requests.push({path, method: options.method, body: options.body === undefined ? undefined : JSON.parse(options.body)});
  return answer(path, options);
};
const json = (body, status = 200) => new Response(JSON.stringify(body), {status});
// What toolAccess() makes of /api/tools: tool -> the levels the person may use.
const accessOf = (levels) => new Map(TOOL_IDS.map((id) => [id, {read: ['read', 'read+write'].includes(levels[id]), 'read+write': levels[id] === 'read+write'}]));
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const page = await import('../public/app/products.js');
const {default: Table} = await import('../public/ui/table/table.js');
const {default: Cell} = await import('../public/ui/table/cell.js');

const {
  formatMoney, formatPrice, priceText, formatUpdated, statusText, previewUrl, formatRow, formatVariant,
  headerFor, listQuery, adminLocale, footerFor, FOOTER_MIN_ROWS, PER_PAGE, PER_PAGE_OPTIONS, perPageFrom,
} = page;
const {PER_PAGE_CHOICES} = await import('../src/http/routes/api-prefs.js');
const {OPERATION_OVER_EVENT} = await import('../public/app/operations.js');

// The no-break space Intl puts between an amount and a sign written after it.
const NBSP = ' ';

const PAYLOAD = '<img src=x onerror=alert(1)>';
const SCRIPT = '<script>alert(1)</script>';
const SVG = '<svg onload=alert(1)>';

// The columns /api/products gives, as api-products.js builds them.
const COLUMNS = [
  {key: 'preview', label: 'Preview', type: 'image', sortable: false},
  {key: 'title', label: 'Title', type: 'string', sortable: true},
  {key: 'status', label: 'Status', type: 'enum', sortable: false},
  {key: 'vendor', label: 'Vendor', type: 'string', sortable: false},
  {key: 'product_type', label: 'Type', type: 'string', sortable: false},
  {key: 'price', label: 'Price', type: 'money', sortable: true},
  {key: 'sku', label: 'SKU', type: 'string', sortable: false},
  {key: 'updated_at', label: 'Updated', type: 'datetime', sortable: true},
];

function apiRow(overrides = {}) {
  return {
    id: 101,
    title: 'Classic Snowboard',
    status: 'ACTIVE',
    vendor: 'Vendor',
    product_type: 'Gear',
    variants_count: 1,
    price: '100.0000',
    sku: 'SNOW-001',
    price_min: '100.0000',
    price_max: '100.0000',
    image_url: null,
    updated_at: '2026-09-23T13:58:26.000Z',
    ...overrides,
  };
}

async function drawRows(rows) {
  const wrapper = document.createElement('div');
  document.body.appendChild(wrapper);
  const drawn = once(document, 'data-table-drawn');
  new Table(wrapper, {
    attributes: {'data-per-page': 50, 'data-records-count': rows.length},
    header: headerFor(COLUMNS, {orderBy: 'title', order: 'asc'}),
    raw_rows_data: rows,
    format_data: (row) => formatRow(row, COLUMNS, {onVariants: () => {}}),
  }, '');
  await drawn;
  return wrapper;
}

const cellText = (wrapper, id, key) =>
  wrapper.querySelector(`data-table-row`) && [...wrapper.querySelectorAll('data-table-row')]
    .find((row) => row.getAttribute('data-id') === String(id))
    ?.querySelectorAll('data-table-cell')[COLUMNS.findIndex((c) => c.key === key)]?.textContent;

const elementsNamed = (root, ...names) => names.reduce((sum, name) => sum + root.querySelectorAll(name).length, 0);

// ─── Formatting ───────────────────────────────────────────────────────────────

// Stage 9, step 1b: the status, the vendor, the type and the tags are edited
// in their cells - a text the way the title is, the status from its list;
// what the person saw is the raw value; a person who may not edit them gets
// the locked words (shopify_unprobed until M9-2).
test('the status, the vendor and the type open in their cells: a text, and the status from its list; the tags do not (R-222)', () => {
  // A column of tags as an extension might add it: still not edited in place.
  const columns = [...COLUMNS, {key: 'tags', label: 'Tags', type: 'tags', sortable: false}];
  const row = apiRow({status: 'DRAFT', vendor: 'Acme', product_type: '', tags: 'sale, sbe-seed'});
  const all = formatRow(row, columns);
  assert.deepEqual(all.extra.editable, ['title', 'status', 'vendor', 'product_type'], 'no variant id in the row - the price is not edited here');
  assert.deepEqual(all.extra.editable_types, {status: 'select'});
  assert.deepEqual(all.extra.targets.vendor, {entity: 'product', entityId: 101, field: 'vendor'});
  assert.equal(all.extra.targets.tags, undefined);
  assert.deepEqual([all.extra.seen.status, all.extra.seen.vendor, all.extra.seen.product_type], ['DRAFT', 'Acme', '']);
  assert.deepEqual([all.extra.mirror.status, all.extra.mirror.vendor, all.extra.mirror.product_type], ['DRAFT', 'Acme', '']);
  assert.equal(all.status.text, 'Draft');
  assert.deepEqual(all.status.value, {value: 'DRAFT', options: {ACTIVE: 'Active', UNLISTED: 'Unlisted', DRAFT: 'Draft', ARCHIVED: 'Archived'}});
  assert.equal(all.vendor.value, 'Acme');
  assert.equal(all.product_type.value, '');
  const locked = formatRow(row, columns, {canEdit: (key) => key === 'title', whyLocked: () => 'Only the store owner can edit this field through Mintwort for now.'});
  assert.deepEqual(locked.extra.editable, ['title']);
  assert.deepEqual(Object.keys(locked.extra.locked), ['status', 'vendor', 'product_type']);
});

test('prices: two decimals at least, no trailing zeros past them, a range for several variants', () => {
  assert.equal(formatMoney('80.0000'), '80.00');
  assert.equal(formatMoney('80.1250'), '80.125');
  assert.equal(formatMoney('0.0000'), '0.00');
  assert.equal(formatMoney('1000'), '1000.00');
  assert.equal(formatMoney(null), '');

  assert.equal(priceText(apiRow()), '100.00');
  assert.equal(priceText(apiRow({variants_count: 3, price: null, price_min: '80.0000', price_max: '95.0000'})), '80.00 – 95.00');
  assert.equal(priceText(apiRow({variants_count: 2, price: null, price_min: '10.0000', price_max: '10.0000'})), '10.00');
});

test('with the shop\'s currency a price is money the browser\'s way, never rounded past four decimals (D-060)', () => {
  const gb = {locale: 'en-GB'};
  assert.equal(formatPrice('80.0000', 'EUR', gb), '€80.00');
  assert.equal(formatPrice('80.1250', 'EUR', gb), '€80.125');
  assert.equal(formatPrice('1234.5000', 'USD', gb), 'US$1,234.50');
  // en-GB writes the yen JP¥, apart from the yuan; the point here: no decimals.
  assert.equal(formatPrice('1500.0000', 'JPY', gb), 'JP¥1,500', 'a currency without decimals shows none');
  // A no-break space (U+00A0) between the amount and the sign, as Intl writes it.
  assert.equal(formatPrice('80.0000', 'EUR', {locale: 'de-DE'}), '80,00 €');
  // No currency, or a code Intl does not know: the plain number.
  assert.equal(formatPrice('80.0000', null, gb), '80.00');
  assert.equal(formatPrice('80.0000', 'NOPE', gb), '80.00');
  assert.equal(formatPrice(null, 'EUR', gb), '');

  assert.equal(
    priceText(apiRow({variants_count: 3, price: null, price_min: '80.0000', price_max: '95.0000'}), 'EUR'),
    `${formatPrice('80.0000', 'EUR')} – ${formatPrice('95.0000', 'EUR')}`
  );
});

test('the date is shown in the browser\'s time zone, with the time to the minute', () => {
  const at = '2026-09-23T13:58:26.000Z';
  assert.equal(formatUpdated(at, {locale: 'en-GB', timeZone: 'Europe/Warsaw'}), '23/09/2026, 15:58');
  assert.equal(formatUpdated(at, {locale: 'en-GB', timeZone: 'America/New_York'}), '23/09/2026, 09:58');
  assert.equal(formatUpdated(at, {locale: 'en-GB', timeZone: 'Asia/Tokyo'}), '23/09/2026, 22:58');
  assert.equal(formatUpdated(at), new Intl.DateTimeFormat(undefined, {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).format(new Date(at)), 'without options: the browser\'s own locale and zone');
  assert.equal(formatUpdated(null), '');
  assert.equal(formatUpdated('not a date'), '');
});

// Midnight and noon in a 12-hour clock, with the values of S-49: Shopify's
// updatedAt jumped 12 hours overnight, and on a 12-hour clock that looks like
// an AM/PM slip. The page writes each instant as it is - and in UTC+2, the
// zone of the screenshots, exactly what they showed.
test('midnight and noon read right on a 12-hour clock (S-49)', () => {
  const utc = {locale: 'en-US', timeZone: 'UTC'};
  assert.equal(formatUpdated('2026-09-24T00:13:08Z', utc), '09/24/2026, 12:13 AM');
  assert.equal(formatUpdated('2026-09-23T12:13:03Z', utc), '09/23/2026, 12:13 PM');

  const plusTwo = {locale: 'en-US', timeZone: 'Etc/GMT-2'}; // UTC+2: the Etc/ sign is inverted
  assert.equal(formatUpdated('2026-09-24T00:13:08Z', plusTwo), '09/24/2026, 02:13 AM');
  assert.equal(formatUpdated('2026-09-23T12:13:03Z', plusTwo), '09/23/2026, 02:13 PM');
  assert.equal(formatUpdated('2026-09-23T23:05:50Z', plusTwo), '09/24/2026, 01:05 AM');
});

// ─── The admin's language (D-061) ─────────────────────────────────────────────

test('the admin\'s language comes from App Bridge; a bad or missing tag leaves the browser\'s', () => {
  assert.equal(adminLocale({locale: 'fr-FR'}), 'fr-FR');
  assert.equal(adminLocale({locale: 'en-us'}), 'en-US', 'the canonical form of the tag');
  assert.equal(adminLocale({locale: 'pl'}), 'pl');
  for (const bad of ['!!', 'en_US', '', 42, null, undefined]) {
    assert.equal(adminLocale({locale: bad}), undefined, `${JSON.stringify(bad)} falls back to the browser`);
  }
  assert.equal(adminLocale(null), undefined, 'no config');
  assert.equal(adminLocale(), undefined, 'no App Bridge: Node has no shopify global');
});

test('prices, ranges, variants and dates are written in the admin\'s language; the zone stays the browser\'s', () => {
  const row = apiRow({price: '1234.5000', updated_at: '2026-09-23T12:13:03.000Z'});
  const de = formatRow(row, COLUMNS, {currency: 'EUR', locale: 'de-DE'});
  const us = formatRow(row, COLUMNS, {currency: 'EUR', locale: 'en-US'});
  assert.equal(de.price.text, `1.234,50${NBSP}€`);
  assert.equal(us.price.text, '€1,234.50');
  assert.equal(de.updated_at.text, formatUpdated(row.updated_at, {locale: 'de-DE'}));
  assert.equal(us.updated_at.text, formatUpdated(row.updated_at, {locale: 'en-US'}));
  assert.notEqual(de.updated_at.text, us.updated_at.text, 'the two languages write the date differently');

  const range = apiRow({variants_count: 2, price: null, price_min: '10.0000', price_max: '100.0000'});
  assert.equal(priceText(range, 'USD', {locale: 'de-DE'}), `10,00${NBSP}$ – 100,00${NBSP}$`);
  assert.equal(
    formatVariant({id: 1, title: 'M', sku: 'X', price: '9.9500', compare_at_price: '12.0000'}, 'USD', {locale: 'de-DE'}).compare_at_price.text,
    `12,00${NBSP}$`
  );
});

test('status words come from the strings; an unknown status shows as it is', () => {
  assert.equal(statusText('ACTIVE'), lang.products.status.active);
  assert.equal(statusText('DRAFT'), lang.products.status.draft);
  assert.equal(statusText('SOMETHING'), 'SOMETHING');
});

test('a preview is an https image, made small on the Shopify CDN; nothing else becomes a source', () => {
  assert.equal(previewUrl('https://cdn.shopify.com/s/files/a.jpg?v=1'), 'https://cdn.shopify.com/s/files/a.jpg?v=1&width=120');
  assert.equal(previewUrl('https://example.com/a.jpg'), 'https://example.com/a.jpg');
  assert.equal(previewUrl('javascript:alert(1)'), null);
  assert.equal(previewUrl('data:image/svg+xml,<svg onload=alert(1)>'), null);
  assert.equal(previewUrl('not a url'), null);
  assert.equal(previewUrl(null), null);
});

test('the request carries the page, the size, the sort and the search', () => {
  assert.equal(listQuery({page: 2, perPage: 50, search: '', orderBy: 'title', order: 'asc'}), '/api/products?page=2&perPage=50&orderBy=title&order=asc');
  assert.equal(listQuery({page: 1, perPage: 50, search: '50% & more', orderBy: 'price', order: 'desc'}), '/api/products?page=1&perPage=50&orderBy=price&order=desc&search=50%25+%26+more');
});

// ─── Shop data stays text ─────────────────────────────────────────────────────

const HOSTILE = apiRow({id: 666, title: PAYLOAD, vendor: SCRIPT, product_type: '<b>Gear</b>', sku: SVG});

test('markup in a title, vendor, type or SKU shows as text; no element is made from it', async () => {
  const wrapper = await drawRows([HOSTILE]);
  assert.equal(cellText(wrapper, 666, 'title'), PAYLOAD);
  assert.equal(cellText(wrapper, 666, 'vendor'), SCRIPT);
  assert.equal(cellText(wrapper, 666, 'product_type'), '<b>Gear</b>');
  assert.equal(cellText(wrapper, 666, 'sku'), SVG);
  assert.equal(elementsNamed(wrapper, 'img', 'script', 'svg', 'b'), 0);
});

test('second layer: with the plugin\'s innerHTML back in cell.js, the rows are still text', async () => {
  const fixed = Cell.prototype.draw_content;
  Cell.prototype.draw_content = function (value) {
    this.container.innerHTML = value;
  };
  try {
    const wrapper = await drawRows([HOSTILE]);
    assert.equal(cellText(wrapper, 666, 'title'), PAYLOAD);
    assert.equal(elementsNamed(wrapper, 'img', 'script', 'svg', 'b'), 0);
  } finally {
    Cell.prototype.draw_content = fixed;
  }
});

test('a product with several variants: the range on one line, a dash for the SKU, the variants badge under the price', async () => {
  const wrapper = await drawRows([
    apiRow({id: 102, title: 'Jacket', variants_count: 3, price: null, sku: null, price_min: '80.0000', price_max: '95.0000'}),
    apiRow({id: 103}),
  ]);
  assert.equal(cellText(wrapper, 102, 'sku'), '—');

  const priceCell = (id) => [...wrapper.querySelectorAll('data-table-row')]
    .find((r) => r.getAttribute('data-id') === String(id))
    .querySelectorAll('data-table-cell')[COLUMNS.findIndex((c) => c.key === 'price')];

  const several = priceCell(102).querySelector('.sbe-price');
  assert.ok(several, 'the price sits in its box');
  assert.equal(several.querySelector('.sbe-price-amount').textContent, '80.00 – 95.00');
  const badge = several.querySelector('a.sbe-variants-badge');
  assert.ok(badge, 'the variants badge is there');
  assert.equal(badge.textContent, lang.products.variants.replace('{0}', '3'));
  assert.equal(priceCell(102).querySelectorAll('br').length, 0, 'no line break inside the price');
  assert.equal(priceCell(102).querySelectorAll('.botoscope-select-variation').length, 0, 'not the plugin\'s 23px link');

  assert.equal(priceCell(103).querySelector('.sbe-price-amount').textContent, '100.00');
  assert.equal(priceCell(103).querySelectorAll('.sbe-variants-badge').length, 0, 'one variant, no badge');
});

test('a price opens in the editor as the admin\'s language writes it, with the currency\'s decimals; what was seen stays the decimal (D-068)', () => {
  const row = apiRow({id: 101, variant_id: 10101, price: '1234.5000'});
  assert.equal(formatRow(row, COLUMNS, {currency: 'EUR', locale: 'de-DE'}).price.value, '1234,50');
  assert.equal(formatRow(row, COLUMNS, {currency: 'USD', locale: 'en-US'}).price.value, '1234.50');
  assert.equal(formatRow(apiRow({id: 101, variant_id: 10101, price: '1500.0000'}), COLUMNS, {currency: 'JPY', locale: 'en-US'}).price.value, '1500');
  assert.equal(formatVariant({id: 1, title: 'M', sku: 'X', price: '9.9500', compare_at_price: null}, 'EUR', {locale: 'fr-FR'}).price.value, '9,95');
  assert.equal(formatVariant({id: 1, title: 'M', sku: 'X', price: '1.2340', compare_at_price: null}, 'KWD', {locale: 'de-DE'}).price.value, '1,234');
  // What the staff member saw goes to the edit API as the decimal it takes.
  assert.equal(formatRow(row, COLUMNS, {currency: 'EUR', locale: 'de-DE'}).extra.seen.price, '1234.50');
});

test('the variants sidebar names a variant by its options - "Denominations: $10", "Size: M / Color: Red" - as text (D-068)', async () => {
  assert.equal(page.variantName({title: '$10', selected_options: [{name: 'Denominations', value: '$10'}]}), 'Denominations: $10');
  assert.equal(
    page.variantName({title: 'M / Red', selected_options: [{name: 'Size', value: 'M'}, {name: 'Color', value: 'Red'}]}),
    'Size: M / Color: Red'
  );
  assert.equal(page.variantName({title: 'M', selected_options: []}), 'M', 'no options: its own title');
  assert.equal(page.variantName({title: 'M', selected_options: null}), 'M');

  const shade = document.createElement('div');
  shade.className = 'transparent-window';
  document.body.appendChild(shade);
  answer = () => json({
    product: {id: 103, title: 'Gift Card', variants_count: 2},
    variants: [
      {id: 1, title: '$10', sku: 'GC-10', barcode: null, price: '11.0000', compare_at_price: null, position: 1,
        selected_options: [{name: 'Denominations', value: '$10'}], edits: {}},
      {id: 2, title: 'odd', sku: 'GC-X', barcode: null, price: '25.0000', compare_at_price: null, position: 2,
        selected_options: [{name: PAYLOAD, value: SCRIPT}], edits: {}},
    ],
  });

  const sidebar = await page.openVariants({id: 103, title: 'Gift Card', variants_count: 2}, {currency: 'USD'});
  await settle();
  const names = [...sidebar.element.querySelectorAll('data-table-row')]
    .map((row) => [...row.querySelectorAll('data-table-cell')].find((cell) => cell.getAttribute('data-key') === 'title').textContent);
  assert.deepEqual(names, ['Denominations: $10', `${PAYLOAD}: ${SCRIPT}`]);
  assert.equal(elementsNamed(sidebar.element, 'img', 'script', 'svg'), 0, 'an option\'s name and value are text');
  sidebar.close();
});

test('the variants sidebar: its title is text, and so are the variants', async () => {
  const shade = document.createElement('div');
  shade.className = 'transparent-window';
  document.body.appendChild(shade);

  answer = (path) => json({
    product: {id: 102, title: PAYLOAD, variants_count: 2},
    variants: [
      {id: 1, title: SCRIPT, sku: SVG, barcode: null, price: '80.0000', compare_at_price: null, position: 1, selected_options: []},
      {id: 2, title: 'M', sku: 'JKT-M', barcode: null, price: '90.0000', compare_at_price: '99.0000', position: 2, selected_options: []},
    ],
  });
  requests.length = 0;

  const sidebar = await page.openVariants({id: 102, title: PAYLOAD, variants_count: 2}, {currency: 'EUR'});
  await settle();

  assert.deepEqual(requests.map((r) => r.path), ['/api/products/102/variants']);
  assert.equal(sidebar.element.querySelector('header h3').textContent, PAYLOAD);
  const cells = [...sidebar.element.querySelectorAll('data-table-row data-table-cell')].map((cell) => cell.textContent);
  const eur = (value) => formatPrice(value, 'EUR');
  assert.deepEqual(cells, [SCRIPT, SVG, eur('80.0000'), '', 'M', 'JKT-M', eur('90.0000'), eur('99.0000')]);
  assert.equal(elementsNamed(sidebar.element, 'img', 'script', 'svg'), 0);

  // The plugin's footer repeats the header under the table; not in the sidebar.
  assert.equal(sidebar.element.querySelector('data-table-foot').style.display, 'none');
  sidebar.close();
});

// ─── The page ─────────────────────────────────────────────────────────────────

test('the page: first load, search, sorting, paging and moving a column send what they should', async () => {
  document.body.textContent = '';
  const root = document.createElement('div');
  root.id = 'sbe-products';
  document.body.appendChild(root);

  const rows = Array.from({length: 3}, (_, i) => apiRow({id: 300 + i, title: `Product ${i}`}));
  answer = (path, options) => {
    if (path.startsWith('/api/prefs/')) return json(options.method === 'PUT' ? JSON.parse(options.body) : {positions: null, widths: {}});
    const query = new URL(path, 'http://x').searchParams;
    return json({total: 120, page: Number(query.get('page')), perPage: 50, currency: 'EUR', rows, columns: COLUMNS});
  };
  requests.length = 0;

  const drawn = once(document, 'data-table-drawn');
  const controller = await page.initProductsPage(root);
  await drawn;
  assert.equal(root.dataset.state, 'ready');
  // The header that follows the page is set up (sticky-head.js; on the fake
  // DOM, without a window, it does nothing).
  assert.equal(typeof controller.stickyHead?.update, 'function');
  // The staff member's prefs first - rows per page decides the list request -
  // and only once: the table is handed them instead of asking again (D-063).
  // Then the suggestions of the filter bar, which the page does not wait for.
  assert.deepEqual(requests.map((r) => r.path), [
    '/api/prefs/table-cols/products',
    '/api/products?page=1&perPage=50&orderBy=title&order=asc',
    '/api/products/filter-values',
  ]);
  // The currency comes once, with the list, and every price wears it.
  assert.equal(root.querySelector('data-table-row .sbe-price-amount').textContent, formatPrice('100.0000', 'EUR'));

  // Search: Enter in the box.
  requests.length = 0;
  const input = root.querySelector('input');
  input.value = 'snow board';
  const enter = new Event('keyup');
  Object.defineProperty(enter, 'key', {value: 'Enter'});
  input.dispatchEvent(enter);
  await settle();
  assert.deepEqual(requests.map((r) => r.path), ['/api/products?page=1&perPage=50&orderBy=title&order=asc&search=snow+board']);

  // Sorting: the price column's button. Not the current sort, so its first
  // click sorts ascending.
  requests.length = 0;
  // The page's own column of checkboxes comes first (stage 5, step 2).
  const priceHeader = root.querySelectorAll('data-table-head data-table-cell')[1 + COLUMNS.findIndex((c) => c.key === 'price')];
  priceHeader.querySelector('.data-table-order-btn').click();
  await settle();
  assert.deepEqual(requests.map((r) => r.path), ['/api/products?page=1&perPage=50&orderBy=price&order=asc&search=snow+board']);

  // Paging: 120 products are three pages; the pagination counts from 0.
  requests.length = 0;
  const pageTwo = root.querySelector('.data-table-pagination a[data-page="1"]');
  assert.ok(pageTwo, 'the pagination offers page 2');
  pageTwo.click();
  await settle();
  assert.deepEqual(requests.map((r) => r.path), ['/api/products?page=2&perPage=50&orderBy=price&order=asc&search=snow+board']);
  assert.equal(controller.state.page, 2);

  // Moving a column saves the order for the staff member.
  requests.length = 0;
  root.querySelector('data-table-head .data-table-move-col-right').click();
  await settle();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'PUT');
  assert.equal(requests[0].path, '/api/prefs/table-cols/products');
  // The checkboxes come first and never move; the saved order does not hold
  // them (D-096), so the first move is the image column's.
  assert.deepEqual(requests[0].body.positions.slice(0, 2), ['title', 'preview'], 'the first column moved right');
  assert.equal(requests[0].body.positions.includes('select'), false);

  // A column moved left into the first place: the checkboxes take it back,
  // and the order saved still does not hold them.
  requests.length = 0;
  const titleLeft = root.querySelector('data-table-head data-table-cell[data-key="title"] .data-table-move-col-left');
  assert.ok(titleLeft, 'the second column has its arrow to the left');
  titleLeft.click();
  await settle();
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].body.positions.slice(0, 2), ['title', 'preview']);
  assert.equal(requests[0].body.positions.includes('select'), false);
  assert.equal(root.querySelector('data-table-head data-table-cell').dataset.key, 'select', 'the checkboxes are first again');
});

// The page asks App Bridge for the admin's language once, and a tag Intl
// would throw on does not cost it the table.
test('the page writes prices in the admin\'s language from App Bridge, and draws even with a bad tag (D-061)', async () => {
  for (const [locale, expected] of [['de-DE', `100,00${NBSP}€`], ['!!', formatPrice('100.0000', 'EUR')]]) {
    globalThis.shopify = {config: {locale}};
    try {
      document.body.textContent = '';
      const root = document.createElement('div');
      document.body.appendChild(root);
      answer = (path) => path.startsWith('/api/prefs/')
        ? json({positions: null, widths: {}})
        : json({total: 1, page: 1, perPage: 50, currency: 'EUR', rows: [apiRow()], columns: COLUMNS});

      const drawn = once(document, 'data-table-drawn');
      await page.initProductsPage(root);
      await drawn;
      assert.equal(root.dataset.state, 'ready', locale);
      assert.equal(root.querySelector('data-table-row .sbe-price-amount').textContent, expected, locale);
    } finally {
      delete globalThis.shopify;
    }
  }
});

// The footer repeats the header under the rows; under one search result it
// only looked odd (S-48). It is there under more than FOOTER_MIN_ROWS rows,
// and follows the rows as the list is loaded again (I-080).
test('the footer repeats the header only under more than ten rows', async () => {
  assert.equal(FOOTER_MIN_ROWS, 10);
  assert.deepEqual([0, 1, 10, 11, 50].map(footerFor), [0, 0, 0, 1, 1]);

  document.body.textContent = '';
  const root = document.createElement('div');
  document.body.appendChild(root);
  let count = 1;
  answer = (path) => {
    if (path.startsWith('/api/prefs/')) return json({positions: null, widths: {}});
    const rows = Array.from({length: count}, (_, i) => apiRow({id: 500 + i, title: `Product ${i}`}));
    return json({total: count, page: 1, perPage: 50, currency: null, rows, columns: COLUMNS});
  };
  const footer = () => root.querySelector('data-table-foot').style.display;

  const drawn = once(document, 'data-table-drawn');
  const controller = await page.initProductsPage(root);
  await drawn;
  assert.equal(footer(), 'none', 'one row: no footer');

  count = FOOTER_MIN_ROWS + 1;
  await controller.load(1);
  assert.equal(root.querySelectorAll('data-table-row').length, FOOTER_MIN_ROWS + 1);
  assert.notEqual(footer(), 'none', 'eleven rows: the footer is there');

  count = FOOTER_MIN_ROWS;
  await controller.load(1);
  assert.equal(footer(), 'none', 'ten rows: gone again');
  assert.equal(root.querySelectorAll('data-table-foot').length, 1, 'one footer, not one per redraw');
});

// ─── Rows per page (D-063) ────────────────────────────────────────────────────

test('rows per page: the page offers what the server keeps, and a saved value it does not offer is 50', () => {
  assert.deepEqual(PER_PAGE_OPTIONS, PER_PAGE_CHOICES, 'the switch and the prefs API agree');
  assert.equal(PER_PAGE, 50);
  assert.equal(perPageFrom({perPage: 10}), 10);
  assert.equal(perPageFrom({perPage: 100}), 100);
  for (const prefs of [{perPage: 7}, {perPage: '25'}, {perPage: null}, {}, null, undefined]) {
    assert.equal(perPageFrom(prefs), PER_PAGE, JSON.stringify(prefs));
  }
});

test('rows per page: the saved choice is asked for and shown; a new one is saved and loads page 1', async () => {
  document.body.textContent = '';
  const root = document.createElement('div');
  document.body.appendChild(root);

  const TOTAL = 15;
  const stored = {positions: null, widths: {}, perPage: 10};
  answer = (path, options) => {
    if (path.startsWith('/api/prefs/')) {
      if (options.method === 'PUT') Object.assign(stored, JSON.parse(options.body));
      return json(stored);
    }
    const query = new URL(path, 'http://x').searchParams;
    const perPage = Number(query.get('perPage'));
    const rows = Array.from({length: Math.min(perPage, TOTAL)}, (_, i) => apiRow({id: 700 + i, title: `P ${i}`}));
    return json({total: TOTAL, page: Number(query.get('page')), perPage, currency: null, rows, columns: COLUMNS});
  };
  requests.length = 0;

  const drawn = once(document, 'data-table-drawn');
  const controller = await page.initProductsPage(root);
  await drawn;

  assert.deepEqual(requests.map((r) => r.path), [
    '/api/prefs/table-cols/products',
    '/api/products?page=1&perPage=10&orderBy=title&order=asc',
    '/api/products/filter-values',
  ]);
  const select = root.querySelector('select');
  assert.ok(select, 'the switch is there');
  assert.deepEqual([...select.querySelectorAll('option')].map((option) => option.textContent), ['10', '25', '50', '100']);
  assert.equal(select.value, '10');
  assert.equal(root.querySelectorAll('data-table-row').length, 10);
  assert.ok(root.querySelector('.data-table-pagination a[data-page="1"]'), '15 products at 10 a page: a second page');

  // A new choice: saved for the staff member, and the list starts again at page 1.
  requests.length = 0;
  select.value = '25';
  select.dispatchEvent(new Event('change'));
  await settle();

  assert.deepEqual(requests.map((r) => [r.method ?? 'GET', r.path, r.body]), [
    ['PUT', '/api/prefs/table-cols/products', {perPage: 25}],
    ['GET', '/api/products?page=1&perPage=25&orderBy=title&order=asc', undefined],
  ]);
  assert.equal(controller.state.perPage, 25);
  assert.equal(controller.table.per_page, 25);
  assert.equal(root.querySelectorAll('data-table-row').length, TOTAL);
  assert.equal(root.querySelector('.data-table-pagination a[data-page="1"]'), null, 'all 15 fit one page of 25');
  assert.equal(stored.perPage, 25);
});

// ─── The toolbar (I-083) ──────────────────────────────────────────────────────

// Search on the left; on the right the caption, the switch and the top
// pagination, in that order. The plugin's pagination puts its box back into
// its wrapper on every draw, so the test redraws with one page and with two:
// the box must still be at the toolbar's end, and the bottom pagination under
// the table. Where things land on screen is a browser's business - measured
// on the stand for I-083.
// Stage 5, step 2 (D-093): rows are checked for a mass operation, across the
// pages of one search, and a new search clears them.
test('checked rows: one by one or the whole page from the header, the bar, and a new search clears them (D-096)', async () => {
  document.body.textContent = '';
  const root = document.createElement('div');
  document.body.appendChild(root);
  answer = (path) => {
    // A saved order that does not know the checkboxes: they still come first.
    if (path.startsWith('/api/prefs/')) return json({positions: ['preview', 'status', 'vendor', 'title', 'product_type', 'price', 'sku', 'updated_at'], widths: {}, perPage: 10});
    const query = new URL(path, 'http://x').searchParams;
    const rows = Array.from({length: 3}, (_, i) => apiRow({id: 900 + i, title: `S ${i}`}));
    return json({total: 3, page: Number(query.get('page')), perPage: 10, currency: null, rows, columns: COLUMNS});
  };
  const drawn = once(document, 'data-table-drawn');
  const controller = await page.initProductsPage(root);
  await drawn;

  const headerKeys = [...root.querySelectorAll('data-table-head data-table-cell')].map((cell) => cell.dataset.key);
  assert.equal(headerKeys[0], 'select', 'the checkboxes are the first column, whatever the saved order');
  const pageBox = () => root.querySelector('data-table-head .sbe-page-select');
  assert.ok(pageBox(), 'the header has the checkbox of the page');
  assert.ok(root.querySelector('data-table-head data-table-cell[data-key="preview"] .data-table-move-col-right'), 'the other columns move');
  assert.equal(root.querySelector('data-table-head data-table-cell[data-key="select"] .data-table-move-col-right'), null, 'the checkboxes do not move');

  const bar = root.querySelector('.sbe-selection-bar');
  const all = root.querySelector('.sbe-bulk-all');
  assert.equal(bar.hidden, true, 'no bar while nothing is checked');
  assert.equal(all.hidden, false);
  assert.equal(all.textContent, 'Bulk edit all found (3)');

  const boxes = root.querySelectorAll('.sbe-row-select');
  assert.equal(boxes.length, 3);
  boxes[1].checked = true;
  boxes[1].dispatchEvent(new Event('change'));
  assert.equal(bar.hidden, false);
  assert.equal(all.hidden, true, 'the toolbar button steps aside for the bar');
  assert.equal(root.querySelector('.sbe-selected-count').textContent, 'Selected: 1');
  assert.deepEqual([...controller.selected], ['901']);
  assert.equal(pageBox().indeterminate, true);

  pageBox().checked = true;
  pageBox().dispatchEvent(new Event('change'));
  await settle();
  assert.equal(root.querySelector('.sbe-selected-count').textContent, 'Selected: 3');
  assert.equal(pageBox().checked, true);

  root.querySelector('.sbe-clear-selection').click();
  await settle();
  assert.equal(controller.selected.size, 0);
  assert.equal(bar.hidden, true);

  boxes[0].checked = true;
  boxes[0].dispatchEvent(new Event('change'));
  const input = root.querySelector('.botoscope-products-search-input');
  input.value = 'another search';
  const enter = new Event('keyup');
  Object.defineProperty(enter, 'key', {value: 'Enter'});
  input.dispatchEvent(enter);
  await settle();
  assert.equal(controller.selected.size, 0, 'a new search clears the checked rows');
  assert.equal(bar.hidden, true);
});

// Stage 9, step 4: the filter bar. The kept filters come with the prefs, go
// into the first list request, show in the bar and beside the bulk button
// (R-213 e); a change is kept and asked for; a wrong price or a tag with a
// comma sends nothing; "Clear filters" empties them. The suggestions fill the
// bar's lists (R-213 d); a row says how many of its variants pass (R-206).
test('the filter bar: kept filters asked for and said; a change kept and asked for; a wrong one sends nothing; cleared', async () => {
  document.body.textContent = '';
  const root = document.createElement('div');
  document.body.appendChild(root);
  const stored = {positions: null, widths: {}, perPage: 10, filters: {status: ['DRAFT'], tag: {value: 'sale', has: false}, price_min: '5.00', sku_empty: true}};
  answer = (path, options) => {
    if (path.startsWith('/api/prefs/')) {
      if (options.method === 'PUT') Object.assign(stored, JSON.parse(options.body));
      return json(stored);
    }
    if (path === '/api/products/filter-values') return json({vendors: ['Acme', 'Beta'], product_types: ['Hats'], tags: ['sale', 'sbe-seed']});
    const query = new URL(path, 'http://x').searchParams;
    const filtered = query.has('filters');
    const rows = [apiRow({id: 950, title: 'F 0', variants_count: 3, price: null, sku: null, price_min: '5.0000', price_max: '9.0000', ...(filtered ? {variants_matching: 2} : {})})];
    return json({total: 1, page: Number(query.get('page')), perPage: 10, currency: null, rows, columns: COLUMNS});
  };
  requests.length = 0;
  const drawn = once(document, 'data-table-drawn');
  const controller = await page.initProductsPage(root);
  await drawn;
  await settle();

  const listOf = (request) => new URL(request.path, 'http://x').searchParams;
  const first = requests.find((r) => r.path.startsWith('/api/products?'));
  assert.deepEqual(JSON.parse(listOf(first).get('filters')), stored.filters, 'the kept filters go into the first request');
  assert.deepEqual(controller.state.filters, stored.filters);

  const bar = root.querySelector('.sbe-filters');
  assert.ok(bar, 'the bar is there');
  const control = (name) => bar.querySelector(`.sbe-filter-${name} ${name === 'status' || name === 'compare-at' || name === 'tag-has' ? 'select' : 'input'}`);
  assert.equal(control('status').value, 'DRAFT');
  assert.equal(control('tag-has').value, 'not');
  assert.equal(bar.querySelector('.sbe-filter-tag-has input').value, 'sale');
  assert.equal(control('price-min').value, '5.00');
  assert.equal(control('price-max').value, '');
  assert.equal(control('compare-at').value, '');
  assert.equal(control('sku-empty').checked, true);
  assert.deepEqual([...control('status').querySelectorAll('option')].map((option) => option.textContent), ['Any', 'Active', 'Unlisted', 'Draft', 'Archived']);

  const note = root.querySelector('.botoscope-products-search-container .sbe-filters-note');
  assert.equal(note.hidden, false);
  assert.equal(note.textContent, 'Filters: status Draft; without tag sale; price from 5.00; a variant without SKU');

  // The suggestions, as options' values.
  const suggested = (id) => [...root.querySelectorAll(`#${id} option`)].map((option) => option.value);
  assert.deepEqual(suggested('sbe-filter-vendors'), ['Acme', 'Beta']);
  assert.deepEqual(suggested('sbe-filter-types'), ['Hats']);
  assert.deepEqual(suggested('sbe-filter-tags'), ['sale', 'sbe-seed']);
  assert.equal(control('vendor').getAttribute('list'), 'sbe-filter-vendors');

  // A row with a filter on variants: how many of them pass.
  assert.equal(root.querySelector('.sbe-variants-badge').textContent, '2 of 3 variants');

  // Checked rows go with a change of filters, as with a new search (D-093).
  const box = root.querySelector('.sbe-row-select');
  box.checked = true;
  box.dispatchEvent(new Event('change'));
  assert.equal(controller.selected.size, 1);

  requests.length = 0;
  control('vendor').value = ' Acme ';
  control('price-max').value = '10';
  bar.querySelector('.sbe-filters-apply').click();
  await settle();
  const want = {status: ['DRAFT'], vendor: 'Acme', tag: {value: 'sale', has: false}, price_min: '5.00', price_max: '10', sku_empty: true};
  const put = requests.find((r) => r.method === 'PUT');
  assert.deepEqual(put.body, {filters: want}, 'kept for the staff member');
  assert.deepEqual(JSON.parse(listOf(requests.find((r) => r.path.startsWith('/api/products?'))).get('filters')), want);
  assert.equal(listOf(requests.find((r) => r.path.startsWith('/api/products?'))).get('page'), '1');
  assert.equal(controller.selected.size, 0, 'the checked rows go');
  assert.match(note.textContent, /^Filters: status Draft; vendor Acme; without tag sale; price from 5\.00; price up to 10\.00; a variant without SKU$/);

  // The same filters again: nothing asked.
  requests.length = 0;
  bar.querySelector('.sbe-filters-apply').click();
  await settle();
  assert.deepEqual(requests, []);

  // A price that does not read, a tag with a comma: nothing sent.
  control('price-max').value = 'ten';
  bar.querySelector('.sbe-filters-apply').click();
  await settle();
  control('price-max').value = '10';
  bar.querySelector('.sbe-filter-tag-has input').value = 'a, b';
  bar.querySelector('.sbe-filters-apply').click();
  await settle();
  assert.deepEqual(requests, [], 'a wrong filter sends nothing');
  assert.deepEqual(controller.state.filters, want);

  // Enter in a field applies.
  bar.querySelector('.sbe-filter-tag-has input').value = 'sbe-seed';
  control('tag-has').value = 'has';
  const enter = new Event('keyup');
  Object.defineProperty(enter, 'key', {value: 'Enter'});
  bar.querySelector('.sbe-filter-tag-has input').dispatchEvent(enter);
  await settle();
  assert.deepEqual(controller.state.filters.tag, {value: 'sbe-seed', has: true});

  // "Bulk edit all found" takes them: the panel says them, the preview asks
  // with them (R-213 b, e). The sidebar needs the shade it opens over.
  const shade = document.createElement('div');
  shade.className = 'transparent-window';
  document.body.appendChild(shade);
  root.querySelector('.sbe-bulk-all').click();
  const panel = document.querySelector('.sbe-bulk');
  assert.ok(panel, 'the panel opens');
  assert.match(panel.querySelector('.sbe-bulk-filters').textContent, /^Filters: status Draft; vendor Acme; tag sbe-seed; /);
  panel.querySelector('.sbe-bulk-params input').value = 'New name';
  requests.length = 0;
  panel.querySelector('button.sbe-primary').click();
  await settle();
  const preview = requests.find((r) => r.path === '/api/operations/preview');
  assert.deepEqual(preview.body.selection, {kind: 'search', search: '', filters: controller.state.filters});

  // The search box goes with "Apply filters" (the admin check 28.10, F-3): a
  // search typed and not run is applied with the filters; the same filters
  // and a new search - the list asked again, nothing kept (a search is not
  // kept); the box emptied takes the old search off.
  const searchBox = root.querySelector('.botoscope-products-search-input');
  searchBox.value = ' SEED- ';
  requests.length = 0;
  bar.querySelector('.sbe-filters-apply').click();
  await settle();
  assert.equal(controller.state.search, 'SEED-');
  assert.equal(listOf(requests.find((r) => r.path.startsWith('/api/products?'))).get('search'), 'SEED-');
  assert.equal(requests.some((r) => r.method === 'PUT'), false, 'the same filters: nothing kept');
  searchBox.value = '';
  requests.length = 0;
  bar.querySelector('.sbe-filters-apply').click();
  await settle();
  assert.equal(controller.state.search, '');
  assert.equal(listOf(requests.find((r) => r.path.startsWith('/api/products?'))).has('search'), false);
  // Nothing changed at all - nothing asked.
  requests.length = 0;
  bar.querySelector('.sbe-filters-apply').click();
  await settle();
  assert.deepEqual(requests, []);

  // Cleared: every field empty, {} kept, the list asked without filters - and,
  // like Apply, with the search the box holds (R-254).
  searchBox.value = 'SEED-';
  requests.length = 0;
  bar.querySelector('.sbe-filters-clear').click();
  await settle();
  assert.deepEqual(requests.find((r) => r.method === 'PUT').body, {filters: {}});
  assert.equal(listOf(requests.find((r) => r.path.startsWith('/api/products?'))).has('filters'), false);
  assert.equal(listOf(requests.find((r) => r.path.startsWith('/api/products?'))).get('search'), 'SEED-');
  // Filters already none, the box emptied: Clear takes the search off.
  searchBox.value = '';
  requests.length = 0;
  bar.querySelector('.sbe-filters-clear').click();
  await settle();
  assert.equal(controller.state.search, '');
  assert.equal(listOf(requests.find((r) => r.path.startsWith('/api/products?'))).has('search'), false);
  assert.equal(control('status').value, '');
  assert.equal(control('vendor').value, '');
  assert.equal(control('tag-has').value, 'has');
  assert.equal(control('sku-empty').checked, false);
  assert.equal(note.hidden, true);
  assert.equal(note.textContent, '');
  assert.equal(root.querySelector('.sbe-variants-badge').textContent, '3 variants', 'without a filter on variants: the count');
});

// Stage 9, step 5: an empty list says why - no products yet, or nothing the
// search and the filters let through; the bulk buttons say what they do.
test('an empty list says why: no products yet, or nothing matches; the bulk buttons have a hint', async () => {
  document.body.textContent = '';
  const root = document.createElement('div');
  document.body.appendChild(root);
  let total = 0;
  answer = (path) => {
    if (path.startsWith('/api/prefs/')) return json({positions: null, widths: {}, perPage: 10});
    if (path === '/api/products/filter-values') return json({vendors: [], product_types: [], tags: []});
    const query = new URL(path, 'http://x').searchParams;
    const rows = Array.from({length: total}, (_, i) => apiRow({id: 960 + i, title: `E ${i}`}));
    return json({total, page: Number(query.get('page')), perPage: 10, currency: null, rows, columns: COLUMNS});
  };
  const drawn = once(document, 'data-table-drawn');
  await page.initProductsPage(root);
  await drawn;
  const note = root.querySelector('.sbe-products-empty');
  assert.equal(note.hidden, false);
  assert.equal(note.textContent, lang.products.empty);
  // The table's "No data" row is hidden while our words say why (R-241 a).
  assert.equal(root.classList.contains('sbe-products-is-empty'), true);
  const css = readFileSync(new URL('../public/css/products.css', import.meta.url), 'utf8');
  assert.match(css, /\.sbe-products-is-empty data-table-row\[data-id="-1"\] \{\s*display: none;\s*\}/);
  assert.equal(root.querySelector('.sbe-bulk-all').disabled, true, 'nothing found - nothing to edit (R-235 c)');
  assert.equal(root.querySelector('.sbe-bulk-all').getAttribute('title'), lang.bulk.hint);
  assert.equal(root.querySelector('.sbe-bulk-selected').getAttribute('title'), lang.bulk.hint);

  const input = root.querySelector('.botoscope-products-search-input');
  input.value = 'nothing like this';
  const enter = new Event('keyup');
  Object.defineProperty(enter, 'key', {value: 'Enter'});
  input.dispatchEvent(enter);
  await settle();
  assert.equal(note.textContent, lang.products.empty_found, 'a search that finds nothing');

  input.value = '';
  input.dispatchEvent(enter);
  await settle();
  assert.equal(note.textContent, lang.products.empty);
  root.querySelector('.sbe-filter-sku-empty input').checked = true;
  root.querySelector('.sbe-filters-apply').click();
  await settle();
  assert.equal(note.textContent, lang.products.empty_found, 'filters that find nothing');

  total = 2;
  root.querySelector('.sbe-filters-clear').click();
  await settle();
  assert.equal(note.hidden, true, 'products found - no note');
  assert.equal(note.textContent, '');
  assert.equal(root.querySelector('.sbe-bulk-all').disabled, false, 'something found - the button works again');
  assert.equal(root.classList.contains('sbe-products-is-empty'), false);
});

// R-230: every key round the bar - kept in prefs, shown by its own control (a
// price in the admin's language), and "Apply filters" with nothing touched
// gives the very same filters: none dropped, none kept unseen.
test('the bar round trip, key by key: kept filters shown by their controls; Apply untouched keeps them all (de prices too)', async () => {
  const cases = [
    [{status: ['UNLISTED']}, 'status', 'select', 'UNLISTED'],
    [{vendor: 'Acme Co'}, 'vendor', 'input', 'Acme Co'],
    [{product_type: 'Hats'}, 'product-type', 'input', 'Hats'],
    [{tag: {value: 'sale', has: true}}, 'tag-has', 'select', 'has'],
    [{tag: {value: 'sale', has: false}}, 'tag-has', 'select', 'not'],
    [{price_min: '5.50'}, 'price-min', 'input', '5,50'],
    [{price_max: '1234.50'}, 'price-max', 'input', '1234,50'],
    [{compare_at: 'set'}, 'compare-at', 'select', 'set'],
    [{compare_at: 'empty'}, 'compare-at', 'select', 'empty'],
    [{sku_empty: true}, 'sku-empty', 'input', true],
  ];
  globalThis.shopify = {config: {locale: 'de-DE'}};
  try {
    for (const [kept, name, tag, shown] of cases) {
      document.body.textContent = '';
      const root = document.createElement('div');
      document.body.appendChild(root);
      answer = (path, options) => {
        if (path.startsWith('/api/prefs/')) return json(options.method === 'PUT' ? JSON.parse(options.body) : {positions: null, widths: {}, perPage: 10, filters: kept});
        if (path === '/api/products/filter-values') return json({vendors: [], product_types: [], tags: []});
        return json({total: 1, page: 1, perPage: 10, currency: 'EUR', rows: [apiRow({id: 970})], columns: COLUMNS});
      };
      requests.length = 0;
      const drawn = once(document, 'data-table-drawn');
      const controller = await page.initProductsPage(root);
      await drawn;
      const label = JSON.stringify(kept);
      const first = requests.find((r) => r.path.startsWith('/api/products?'));
      assert.deepEqual(JSON.parse(new URL(first.path, 'http://x').searchParams.get('filters')), kept, `${label}: asked with it`);
      const control = root.querySelector(`.sbe-filter-${name} ${tag}`);
      assert.equal(name === 'sku-empty' ? control.checked : control.value, shown, `${label}: shown by its control`);
      if (kept.tag) assert.equal(root.querySelector('.sbe-filter-tag-has input').value, 'sale', `${label}: the tag`);
      assert.notEqual(root.querySelector('.sbe-filters-note').textContent, '', `${label}: said beside the button`);

      requests.length = 0;
      root.querySelector('.sbe-filters-apply').click();
      await settle();
      assert.deepEqual(controller.state.filters, kept, `${label}: Apply untouched keeps it`);
      assert.deepEqual(requests.filter((r) => r.method === 'PUT'), [], `${label}: nothing to keep anew`);
    }
  } finally {
    delete globalThis.shopify;
  }
});

test('the filters in words, and what the bar holds as filters', () => {
  assert.equal(page.filtersText({}), '');
  assert.equal(page.filtersText({status: ['ACTIVE', 'UNLISTED'], product_type: 'Hats', tag: {value: 'sale', has: true}, compare_at: 'set'}),
    'status Active / Unlisted; type Hats; tag sale; with a compare-at price');
  assert.equal(page.filtersText({compare_at: 'empty', price_max: '9.5'}, {currency: 'EUR', locale: 'en'}), 'price up to €9.50; without a compare-at price');
  assert.deepEqual(page.filtersFrom(null), {});
  assert.deepEqual(page.filtersFrom({filters: ['x']}), {});
  assert.deepEqual(page.filtersFrom({filters: {sku_empty: true}}), {sku_empty: true});

  const of = (values, options) => page.filtersOfBar(values, options);
  assert.deepEqual(of({status: '', vendor: ' ', product_type: '', tag: '', tag_has: 'has', price_min: '', price_max: '', compare_at: '', sku_empty: false}), {filters: {}}, 'empty fields are no filters');
  assert.deepEqual(of({status: 'LIVE'}), {filters: {}}, 'a status the list does not know is none');
  assert.deepEqual(of({compare_at: 'maybe'}), {filters: {}});
  assert.deepEqual(of({tag: ' sale ', tag_has: 'not'}), {filters: {tag: {value: 'sale', has: false}}});
  assert.deepEqual(of({price_min: '1,234.5'}, {locale: 'en'}), {filters: {price_min: '1234.5'}}, 'read in the admin\'s language');
  assert.deepEqual(of({price_min: '12,5'}, {locale: 'de'}), {filters: {price_min: '12.5'}});
  assert.equal(of({price_min: '-1'}).error, 'products.filters.price_format');
  assert.equal(of({price_max: '1.23456'}).error, 'products.filters.price_format', 'more decimals than the list takes');
  assert.ok(of({price_max: 'x'}).examples.plain, 'with examples for the words');
  assert.deepEqual(of({tag: 'a,b'}), {error: 'products.filters.tag_comma'});
  assert.equal(page.listQuery({page: 2, perPage: 10, search: '', filters: {}, orderBy: 'title', order: 'asc'}), '/api/products?page=2&perPage=10&orderBy=title&order=asc');
  assert.equal(new URL(page.listQuery({page: 1, perPage: 10, search: 'x', filters: {sku_empty: true}, orderBy: 'title', order: 'asc'}), 'http://x').searchParams.get('filters'), '{"sku_empty":true}');
});

// Step 3: the operation took the checked rows. Left checked, they would go into
// the next preview too and meet the running operation (D-098 item 4).
test('a confirmation that starts an operation clears the checked rows: the next selection starts from none', async () => {
  document.body.textContent = '';
  const shade = document.createElement('div');
  shade.className = 'transparent-window';
  document.body.appendChild(shade);
  const root = document.createElement('div');
  document.body.appendChild(root);
  const draft = {id: '5', status: 'ready', expired: false, totals: {products: 1, productsChanging: 1, productsUnchanged: 0, items: 1, change: 1, same: 0, invalid: 0, reasons: {}}};
  answer = (path) => {
    if (path.startsWith('/api/prefs/')) return json({positions: ['preview', 'title', 'status', 'vendor', 'product_type', 'price', 'sku', 'updated_at'], widths: {}, perPage: 10});
    if (path === '/api/operations/preview') return json({draft, estimate: {minutes: 1, restoreRate: 100, restoreRateKnown: true}});
    if (path.startsWith('/api/operations/drafts/5/items')) return json({total: 0, page: 1, perPage: 50, rows: []});
    if (path === '/api/operations/drafts/5/confirm') return json({confirmed: true, operation: {id: '9', status: 'running'}});
    if (path.startsWith('/api/products')) {
      return json({total: 2, page: 1, perPage: 10, currency: 'USD', rows: [apiRow({id: 900}), apiRow({id: 901})], columns: COLUMNS});
    }
    return json({error: 'not_found'}, 404);
  };
  const drawn = once(document, 'data-table-drawn');
  const controller = await page.initProductsPage(root);
  await drawn;

  const box = root.querySelector('.sbe-row-select');
  box.checked = true;
  box.dispatchEvent(new Event('change'));
  assert.equal(controller.selected.size, 1);
  root.querySelector('.sbe-selection-bar .sbe-bulk-open').click();
  const panel = document.querySelector('.sbe-bulk');
  const selects = panel.querySelectorAll('select');
  selects[0].value = 'price';
  selects[0].dispatchEvent(new Event('change'));
  selects[1].value = 'increase_percent';
  selects[1].dispatchEvent(new Event('change'));
  panel.querySelector('.sbe-bulk-params input[type="text"]').value = '10';
  panel.querySelector('button').click();
  await settle();
  const listsBefore = requests.filter((r) => r.path.startsWith('/api/products')).length;
  panel.querySelector('.sbe-bulk-confirm input').value = '1';
  panel.querySelector('.sbe-bulk-confirm button').click();
  await settle();

  assert.equal(controller.selected.size, 0, 'the operation took them');
  assert.equal(root.querySelector('.sbe-selection-bar').hidden, true);
  assert.equal([...root.querySelectorAll('.sbe-row-select')].some((checkbox) => checkbox.checked), false);
  // Step 4: the page is asked again - its rows in the operation come with
  // their waiting values.
  assert.equal(requests.filter((r) => r.path.startsWith('/api/products')).length, listsBefore + 1);
});

// Step 4: an operation over while the page is open - the bar says so on the
// document (operations.js) - and the rows are asked again, so they show what
// it wrote. Not under the person's typing: once they leave the field.
test('an operation over while the page is open: the rows are asked again; not while the person types, then once they leave the field', async () => {
  document.body.textContent = '';
  const root = document.createElement('div');
  document.body.appendChild(root);
  answer = (path) => {
    if (path.startsWith('/api/prefs/')) return json({positions: null, widths: {}, perPage: 10});
    if (path.startsWith('/api/products')) return json({total: 1, page: 1, perPage: 10, currency: 'USD', rows: [apiRow({id: 910})], columns: COLUMNS});
    return json({error: 'not_found'}, 404);
  };
  const drawn = once(document, 'data-table-drawn');
  await page.initProductsPage(root);
  await drawn;
  const lists = () => requests.filter((r) => r.path.startsWith('/api/products')).length;
  const over = () => document.dispatchEvent(new CustomEvent(OPERATION_OVER_EVENT, {detail: {ids: ['9']}}));

  let before = lists();
  over();
  await settle();
  assert.equal(lists(), before + 1, 'asked again');

  // Typing in the search box: not now.
  const input = root.querySelector('.botoscope-products-search-input');
  Object.defineProperty(document, 'activeElement', {value: input, configurable: true});
  before = lists();
  over();
  await settle();
  assert.equal(lists(), before, 'nothing under the person\'s typing');
  // They leave the field: now.
  Object.defineProperty(document, 'activeElement', {value: document.body, configurable: true});
  root.dispatchEvent(new Event('focusout'));
  await settle();
  assert.equal(lists(), before + 1, 'asked once they left it');
  root.dispatchEvent(new Event('focusout'));
  await settle();
  assert.equal(lists(), before + 1, 'and only once');
  delete document.activeElement;
});

test('the toolbar: search, then rows per page, then the top pagination at the end - through every redraw', async () => {
  document.body.textContent = '';
  const root = document.createElement('div');
  document.body.appendChild(root);
  const TOTAL = 15;
  answer = (path) => {
    if (path.startsWith('/api/prefs/')) return json({positions: null, widths: {}, perPage: 10});
    const query = new URL(path, 'http://x').searchParams;
    const perPage = Number(query.get('perPage'));
    const rows = Array.from({length: Math.min(perPage, TOTAL)}, (_, i) => apiRow({id: 800 + i, title: `T ${i}`}));
    return json({total: TOTAL, page: Number(query.get('page')), perPage, currency: null, rows, columns: COLUMNS});
  };

  const drawn = once(document, 'data-table-drawn');
  const controller = await page.initProductsPage(root);
  await drawn;

  const toolbar = root.querySelector('.botoscope-products-search-container');
  const end = toolbar.querySelector('.sbe-toolbar-end');
  const layout = () => ({
    toolbar: [...toolbar.children].map((el) => el.className),
    end: [...end.children].map((el) => el.className || el.tagName.toLowerCase()),
    pageTwo: Boolean(end.querySelector('a[data-page="1"]')),
    // The table's own wrapper, last - after the toolbar and the selection bar:
    // only the bottom pagination.
    bottom: root.children[root.children.length - 1].querySelectorAll('.data-table-pagination').length,
  });

  const expected = (pageTwo) => ({
    toolbar: ['botoscope-products-search-input', 'botoscope-btn sbe-bulk-open sbe-bulk-all', 'sbe-filters-note', 'sbe-toolbar-end'],
    end: ['sbe-per-page-label', 'sbe-per-page', 'data-table-pagination'],
    pageTwo,
    bottom: 1,
  });
  assert.deepEqual(layout(), expected(true), 'two pages');

  const select = end.querySelector('select');
  select.value = '25';
  select.dispatchEvent(new Event('change'));
  await settle();
  assert.deepEqual(layout(), expected(false), 'one page: the box stays, empty');

  select.value = '10';
  select.dispatchEvent(new Event('change'));
  await settle();
  assert.deepEqual(layout(), expected(true), 'two pages again: drawn back into the toolbar, not into the table');
  assert.equal(controller.table.pagination_1.container.parentNode, end);
});

// The rule the buttons' clicks depend on (I-083): the pagination sits above
// its neighbours, with none of the donor's offsets that would move it.
test('the pagination is lifted above its neighbours and not moved', () => {
  const css = readFileSync(new URL('../public/ui/css/table/lib/pagination.css', import.meta.url), 'utf8');
  const rule = css.match(/\.data-table-pagination\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(rule, /position:\s*relative/);
  assert.match(rule, /z-index:\s*1/);
  assert.doesNotMatch(rule, /\b(top|bottom|left|right):/);
});

test('a list that cannot be loaded says so in the page', async () => {
  const root = document.createElement('div');
  answer = () => json({error: 'shop_not_ready'}, 409);
  const controller = await page.initProductsPage(root);
  assert.equal(controller, null);
  assert.equal(root.dataset.state, 'error');
  assert.equal(root.textContent, lang.errors.shop_not_ready);
});

// ─── Editing in place (stage 3, step 4) ───────────────────────────────────────
//
// The plugin's own cell mechanics end to end: a click opens its input, Enter
// sends the edit through data_is_mutated('edit_cell'), Escape leaves it. Then
// what the page shows while the edit goes its way, driven by the answers of a
// stand-in server: the icon, the poll, a conflict's and a failure's two ways
// out, "replaced". Shop data stays text throughout.

const POLL = 15;
const wait = (ms = POLL * 4) => new Promise((resolve) => setTimeout(resolve, ms));

// An edit as the edit API shows one (api-changes.js, changeView).
const edit = (overrides = {}) => ({
  id: 7,
  status: 'pending',
  entity: 'product',
  entityId: 101,
  productId: 101,
  field: 'title',
  oldValue: 'Classic Snowboard',
  newValue: 'New title',
  afterId: null,
  replacedBy: null,
  error: null,
  remoteValue: null,
  ...overrides,
});

async function openPage(rows, route = () => undefined, {access} = {}) {
  document.body.textContent = '';
  const root = document.createElement('div');
  root.id = 'sbe-products';
  document.body.appendChild(root);
  answer = (path, options) => {
    const own = route(path, options);
    if (own) return own;
    if (path.startsWith('/api/prefs/')) return json({positions: null, widths: {}});
    if (path.startsWith('/api/products?')) return json({total: rows.length, page: 1, perPage: 50, currency: null, rows, columns: COLUMNS});
    return json({error: 'not_found'}, 404);
  };
  requests.length = 0;
  const drawn = once(document, 'data-table-drawn');
  const controller = await page.initProductsPage(root, {pollEvery: POLL, access});
  await drawn;
  requests.length = 0;
  return {root, controller};
}

function cellIn(root, id, key) {
  const row = [...root.querySelectorAll('data-table-row')].find((candidate) => candidate.getAttribute('data-id') === String(id));
  return row ? [...row.querySelectorAll('data-table-cell')].find((cell) => cell.getAttribute('data-key') === key) : undefined;
}

function keyup(element, keyCode) {
  const event = new Event('keyup');
  Object.defineProperty(event, 'keyCode', {value: keyCode});
  element.dispatchEvent(event);
}

// A click on the cell, the text typed, Enter (or another key) - as a staff
// member does it. Returns what the input opened with.
function typeInto(cell, text, keyCode = 13) {
  cell.click();
  const input = cell.querySelector('input');
  assert.ok(input, 'the plugin\'s input opened');
  const opened = input.value;
  input.value = text;
  keyup(input, keyCode);
  return opened;
}

const posted = (path) => requests.filter((request) => request.method === 'POST' && request.path === path);
const iconOf = (cell) => cell.querySelector('.sbe-edit-state');
const valueOf = (cell) => cell.childNodes[0]?.textContent ?? '';
const buttonsOf = (element) => [...element.querySelectorAll('button')];
const growl = () => document.querySelector('#growls .growl-message')?.textContent ?? null;

test('an edited title: the click opens the plugin\'s input with it, Enter sends the edit, the cell shows it waiting', async () => {
  const {root, controller} = await openPage([apiRow({id: 101, variant_id: 10101})], (path, options) => {
    if (path === '/api/changes' && options.method === 'POST') return json({change: edit(), replaced: null, queued: true}, 201);
    if (path.startsWith('/api/changes/status')) return json({changes: [edit({status: 'sending'})]});
    return undefined;
  });

  const opened = typeInto(cellIn(root, 101, 'title'), '  New title  ');
  await wait(5);

  assert.equal(opened, 'Classic Snowboard');
  assert.deepEqual(posted('/api/changes').map((request) => request.body), [
    {entity: 'product', entityId: 101, field: 'title', oldValue: 'Classic Snowboard', newValue: 'New title'},
  ]);
  const title = cellIn(root, 101, 'title');
  // Not written yet: the cell shows what Shopify holds, and under it, marked as
  // waiting, the value on its way (07.10, 12:57).
  assert.equal(valueOf(title), 'Classic Snowboard');
  assert.equal(title.querySelector('.sbe-edit-next').textContent, 'Waiting: New title');
  assert.equal(iconOf(title).getAttribute('title'), lang.changes.state.pending);
  assert.ok(iconOf(title).classList.contains('sbe-edit-pending'));
  // The row keeps the mirror's value; the editor opens with the one waiting.
  assert.equal(controller.table.data.raw_rows_data[0].title, 'Classic Snowboard');
  assert.equal(typeInto(title, 'x', 27), 'New title');
  controller.editing.tracker.stop();
});

// Stage 9, step 1b (R-221): the vendor, the status from its list and an
// emptied type through the page - the cell, the edit API, the poll.
test('the vendor in its cell: Enter sends it, the cell waits, the poll writes it; an empty one refused - the cell shows the mirror\'s again', async () => {
  const vendorEdit = (overrides = {}) => edit({field: 'vendor', oldValue: 'Vendor', newValue: 'Acme Co', ...overrides});
  const statuses = ['pending', 'applied'];
  let refusal = null;
  const {root, controller} = await openPage([apiRow({id: 101, variant_id: 10101})], (path, options) => {
    if (path === '/api/changes' && options.method === 'POST') return refusal ? json(refusal.body, refusal.status) : json({change: vendorEdit(), replaced: null, queued: true}, 201);
    if (path.startsWith('/api/changes/status')) return json({changes: [vendorEdit({status: statuses.shift() ?? 'applied'})]});
    return undefined;
  });
  assert.equal(typeInto(cellIn(root, 101, 'vendor'), ' Acme Co '), 'Vendor');
  await wait(5);
  assert.deepEqual(posted('/api/changes').map((request) => request.body), [{entity: 'product', entityId: 101, field: 'vendor', oldValue: 'Vendor', newValue: 'Acme Co'}]);
  assert.equal(cellIn(root, 101, 'vendor').querySelector('.sbe-edit-next').textContent, 'Waiting: Acme Co');
  await wait();
  await wait();
  assert.equal(valueOf(cellIn(root, 101, 'vendor')), 'Acme Co', 'the poll brought it to the cell');
  controller.editing.tracker.stop();

  refusal = {status: 400, body: {error: 'invalid_value', reason: 'required'}};
  const second = await openPage([apiRow({id: 101, variant_id: 10101})], (path, options) => (path === '/api/changes' && options.method === 'POST' ? json(refusal.body, refusal.status) : undefined));
  typeInto(cellIn(second.root, 101, 'vendor'), '   ');
  await wait(5);
  assert.equal(growl(), lang.changes.reasons.required);
  assert.equal(cellIn(second.root, 101, 'vendor').textContent, 'Vendor', 'the mirror\'s value again');
  second.controller.editing.tracker.stop();
});

test('the status from its list in the cell: four values in words; a change sends the value; the cell waits in words', async () => {
  const statusEdit = edit({field: 'status', oldValue: 'ACTIVE', newValue: 'UNLISTED'});
  const {root, controller} = await openPage([apiRow({id: 101, variant_id: 10101})], (path, options) => {
    if (path === '/api/changes' && options.method === 'POST') return json({change: statusEdit, replaced: null, queued: true}, 201);
    if (path.startsWith('/api/changes/status')) return json({changes: [statusEdit]});
    return undefined;
  });
  const cell = cellIn(root, 101, 'status');
  cell.click();
  const select = cell.querySelector('select');
  assert.ok(select, 'a list, not an input');
  assert.deepEqual([...select.querySelectorAll('option')].map((option) => option.textContent), ['Active', 'Unlisted', 'Draft', 'Archived']);
  select.value = 'UNLISTED';
  select.dispatchEvent(new Event('change'));
  await wait(5);
  assert.deepEqual(posted('/api/changes').map((request) => request.body), [{entity: 'product', entityId: 101, field: 'status', oldValue: 'ACTIVE', newValue: 'UNLISTED'}]);
  const after = cellIn(root, 101, 'status');
  assert.equal(valueOf(after), 'Active');
  assert.equal(after.querySelector('.sbe-edit-next').textContent, 'Waiting: Unlisted');
  controller.editing.tracker.stop();

  // R-221 (c): Escape, or leaving the list, closes it - nothing sent.
  const second = await openPage([apiRow({id: 101, variant_id: 10101})], () => undefined);
  const status = cellIn(second.root, 101, 'status');
  status.click();
  keyup(status.querySelector('select'), 27);
  await wait(5);
  assert.equal(cellIn(second.root, 101, 'status').querySelector('select'), null, 'Escape closed it');
  cellIn(second.root, 101, 'status').click();
  cellIn(second.root, 101, 'status').querySelector('select').dispatchEvent(new Event('blur'));
  await wait(5);
  assert.equal(cellIn(second.root, 101, 'status').querySelector('select'), null, 'leaving it closed it');
  assert.equal(posted('/api/changes').length, 0);
  second.controller.editing.tracker.stop();
});

test('an emptied type: the cell waits for "—" and, written, shows it empty; the next edit goes from empty (R-221)', async () => {
  const typeEdit = (overrides = {}) => edit({field: 'product_type', oldValue: 'Gear', newValue: null, ...overrides});
  const statuses = ['pending', 'applied'];
  const {root, controller} = await openPage([apiRow({id: 101, variant_id: 10101})], (path, options) => {
    if (path === '/api/changes' && options.method === 'POST') return json({change: typeEdit(), replaced: null, queued: true}, 201);
    if (path.startsWith('/api/changes/status')) return json({changes: [typeEdit({status: statuses.shift() ?? 'applied'})]});
    return undefined;
  });
  typeInto(cellIn(root, 101, 'product_type'), '');
  await wait(5);
  assert.deepEqual(posted('/api/changes').map((request) => request.body), [{entity: 'product', entityId: 101, field: 'product_type', oldValue: 'Gear', newValue: ''}]);
  assert.equal(cellIn(root, 101, 'product_type').querySelector('.sbe-edit-next').textContent, 'Waiting: —');
  await wait();
  await wait();
  const written = cellIn(root, 101, 'product_type');
  assert.equal(valueOf(written), '', 'written - empty, not the old type');
  assert.equal(typeInto(written, 'x', 27), '', 'the next edit opens from empty');
  controller.editing.tracker.stop();
});

test('a price is edited as its variant\'s, in the admin\'s language; unchanged or left with Escape, nothing is sent', async () => {
  // German in the admin: the price opens as 100,00 and is typed the same way.
  globalThis.shopify = {config: {locale: 'de-DE'}};
  try {
    const {root, controller} = await openPage([
      apiRow({id: 101, variant_id: 10101}),
      apiRow({id: 102, title: 'Jacket', variants_count: 3, price: null, sku: null, price_min: '80.0000', price_max: '95.0000', variant_id: null}),
    ], (path, options) => {
      if (path === '/api/changes' && options.method === 'POST') {
        return json({change: edit({id: 8, entity: 'variant', entityId: 10101, field: 'price', oldValue: '100.00', newValue: '12.50'}), replaced: null, queued: true}, 201);
      }
      return undefined;
    });

    assert.equal(typeInto(cellIn(root, 101, 'price'), '100,00'), '100,00', 'the input opens with the price as German writes it');
    await wait(5);
    typeInto(cellIn(root, 101, 'price'), '100');
    await wait(5);
    assert.equal(posted('/api/changes').length, 0, 'Enter with the same price, however written, sends nothing');
    assert.equal(valueOf(cellIn(root, 101, 'price')), '100.00', 'and the cell shows the price, not what was typed');

    typeInto(cellIn(root, 101, 'title'), 'Something else', 27);
    await wait(5);
    assert.equal(posted('/api/changes').length, 0, 'Escape sends nothing');
    assert.equal(cellIn(root, 101, 'title').textContent, 'Classic Snowboard');

    // A decimal point is not German: refused with how to type it, nothing sent.
    typeInto(cellIn(root, 101, 'price'), '12.50');
    await wait(5);
    assert.equal(posted('/api/changes').length, 0);
    assert.equal(growl(), lang.changes.errors.price_format.replace('{0}', '1.234,56').replace('{1}', '1234,56'));
    assert.equal(valueOf(cellIn(root, 101, 'price')), '100.00', 'the cell shows the mirror\'s price again');
    assert.equal(iconOf(cellIn(root, 101, 'price')), null);

    typeInto(cellIn(root, 101, 'price'), ' 12,50 ');
    await wait(5);
    assert.deepEqual(posted('/api/changes').map((request) => request.body), [
      {entity: 'variant', entityId: 10101, field: 'price', oldValue: '100.00', newValue: '12.50'},
    ]);
    // The price Shopify holds, and under it the one waiting to be written.
    assert.equal(valueOf(cellIn(root, 101, 'price')), '100.00');
    assert.equal(cellIn(root, 101, 'price').querySelector('.sbe-edit-next').textContent, 'Waiting: 12.50');

    // A range belongs to several variants: it is not edited in the row.
    const range = cellIn(root, 102, 'price');
    range.click();
    assert.equal(range.querySelector('input'), null);
    assert.equal(range.classList.contains('data-table-is-editable'), false);
    controller.editing.tracker.stop();
  } finally {
    delete globalThis.shopify;
  }
});

test('in English the same 12,50 is refused, and 1,234.50 is a price (D-068)', async () => {
  globalThis.shopify = {config: {locale: 'en-US'}};
  try {
    const {root, controller} = await openPage([apiRow({id: 101, variant_id: 10101})], (path, options) => {
      if (path === '/api/changes' && options.method === 'POST') {
        return json({change: edit({id: 8, entity: 'variant', entityId: 10101, field: 'price', oldValue: '100.00', newValue: '1234.50'}), replaced: null, queued: true}, 201);
      }
      return undefined;
    });

    assert.equal(typeInto(cellIn(root, 101, 'price'), '12,50'), '100.00');
    await wait(5);
    assert.equal(posted('/api/changes').length, 0, 'not guessed as 12.50, nor as 1250');
    assert.equal(growl(), lang.changes.errors.price_format.replace('{0}', '1,234.56').replace('{1}', '1234.56'));

    typeInto(cellIn(root, 101, 'price'), '1,234.50');
    await wait(5);
    assert.deepEqual(posted('/api/changes').map((request) => request.body.newValue), ['1234.50']);
    controller.editing.tracker.stop();
  } finally {
    delete globalThis.shopify;
  }
});

test('the poll follows the edit to its end - sending, then saved - and then stops', async () => {
  const statuses = ['sending', 'applied'];
  const {root, controller} = await openPage([apiRow({id: 101, variant_id: 10101})], (path, options) => {
    if (path === '/api/changes' && options.method === 'POST') return json({change: edit(), replaced: null, queued: true}, 201);
    if (path.startsWith('/api/changes/status')) return json({changes: [edit({status: statuses.shift() ?? 'applied'})]});
    return undefined;
  });

  typeInto(cellIn(root, 101, 'title'), 'New title');
  await wait();
  await wait();

  const polls = () => requests.filter((request) => request.path.startsWith('/api/changes/status'));
  assert.equal(polls()[0].path, '/api/changes/status?ids=7');
  const title = cellIn(root, 101, 'title');
  assert.ok(iconOf(title).classList.contains('sbe-edit-applied'), iconOf(title).className);
  assert.equal(title.textContent, 'New title');
  assert.equal(controller.editing.tracker.polling, false, 'nothing on its way: the poll has stopped');
  const asked = polls().length;
  await wait();
  assert.equal(polls().length, asked);
});

test('a refused edit says why in words - an extension in its own - and the cell shows the mirror\'s value again', async () => {
  let refusal = {status: 422, body: {error: 'refused', extension: 'diagnostics', message: 'A price of 0 is not allowed'}};
  const {root, controller} = await openPage([apiRow({id: 101, variant_id: 10101})], (path, options) => {
    if (path === '/api/changes' && options.method === 'POST') return json(refusal.body, refusal.status);
    return undefined;
  });

  typeInto(cellIn(root, 101, 'price'), '0');
  await wait(5);
  assert.equal(growl(), 'A price of 0 is not allowed');
  assert.equal(cellIn(root, 101, 'price').textContent, '100.00');
  assert.equal(iconOf(cellIn(root, 101, 'price')), null);

  refusal = {status: 400, body: {error: 'invalid_value', reason: 'max_length'}};
  typeInto(cellIn(root, 101, 'title'), 'x'.repeat(256));
  await wait(5);
  assert.equal(growl(), lang.changes.reasons.max_length);
  assert.equal(cellIn(root, 101, 'title').textContent, 'Classic Snowboard');
  controller.editing.tracker.stop();
});

test('a conflict: its icon opens the words and two ways out; taking Shopify\'s value shows it - all of it text', async () => {
  const conflict = edit({status: 'conflict', newValue: 'Mine', remoteValue: PAYLOAD});
  const {root, controller} = await openPage([apiRow({id: 101, variant_id: 10101, edits: {title: conflict}})], (path, options) => {
    if (path === '/api/changes/7/resolve' && options.method === 'POST') return json({change: {...conflict, status: 'discarded'}});
    return undefined;
  });

  const title = cellIn(root, 101, 'title');
  assert.equal(valueOf(title), 'Classic Snowboard', 'a conflict shows what the mirror holds');
  const icon = iconOf(title);
  assert.ok(icon.classList.contains('sbe-edit-conflict'));
  icon.click();

  const panel = title.querySelector('.sbe-edit-panel');
  assert.equal(panel.querySelector('p').textContent, lang.changes.conflict_text.replace('{0}', PAYLOAD).replace('{1}', 'Mine'));
  assert.equal(elementsNamed(panel, 'img', 'script', 'svg'), 0, 'Shopify\'s value is text');
  // Named by the value each leaves, Shopify's filled (D-074) - and still text.
  assert.deepEqual(buttonsOf(panel).map((button) => button.textContent), [`Keep ${PAYLOAD}`, 'Use Mine']);
  assert.deepEqual(buttonsOf(panel).map((button) => button.getAttribute('title')), [`Keep ${PAYLOAD}`, 'Use Mine'], 'the full words, for a value cut short');
  assert.deepEqual(
    buttonsOf(panel).map((button) => ['primary', 'secondary'].filter((kind) => button.classList.contains(`sbe-edit-action-${kind}`))),
    [['primary'], ['secondary']]
  );
  assert.equal(panel.querySelector('.sbe-edit-actions').childNodes.length, 2, 'the buttons in a row of their own');
  assert.equal(title.querySelector('input'), null, 'a click on the icon opens no editor');

  buttonsOf(panel)[0].click();
  await wait(5);
  assert.deepEqual(posted('/api/changes/7/resolve').map((request) => request.body), [{action: 'take_shopify'}]);
  const after = cellIn(root, 101, 'title');
  assert.equal(after.textContent, PAYLOAD, 'Shopify\'s value, as text');
  assert.equal(iconOf(after), null);
  assert.equal(elementsNamed(after, 'img', 'script', 'svg'), 0);
  controller.editing.tracker.stop();
});

// R-225: an empty value in a conflict - a type we cleared, a type Shopify has
// empty - is a dash, in the words and on both buttons, not nothing.
test('a conflict with an empty value says it as a dash: in the words and on both buttons (R-225)', async () => {
  const cleared = edit({id: 71, field: 'product_type', status: 'conflict', newValue: null, remoteValue: 'Hoodie'});
  const emptyThere = edit({id: 72, entityId: 102, productId: 102, field: 'product_type', status: 'conflict', newValue: 'Bag', remoteValue: ''});
  const {root, controller} = await openPage([
    apiRow({id: 101, variant_id: 10101, product_type: 'Gear', edits: {product_type: cleared}}),
    apiRow({id: 102, variant_id: 10201, title: 'Second', product_type: '', edits: {product_type: emptyThere}}),
  ]);
  const panelOf = (id) => {
    const cell = cellIn(root, id, 'product_type');
    iconOf(cell).click();
    return cell.querySelector('.sbe-edit-panel');
  };
  const ours = panelOf(101);
  assert.equal(ours.querySelector('p').textContent, lang.changes.conflict_text.replace('{0}', 'Hoodie').replace('{1}', '—'));
  assert.deepEqual(buttonsOf(ours).map((button) => button.textContent), ['Keep Hoodie', 'Use —']);
  const theirs = panelOf(102);
  assert.equal(theirs.querySelector('p').textContent, lang.changes.conflict_text.replace('{0}', '—').replace('{1}', 'Bag'));
  assert.deepEqual(buttonsOf(theirs).map((button) => button.textContent), ['Keep —', 'Use Bag']);
  controller.editing.tracker.stop();
});

test('a price conflict names its buttons by the two prices, written as the cell writes them (D-074)', async () => {
  const conflict = edit({id: 12, entity: 'variant', entityId: 10101, field: 'price', status: 'conflict', oldValue: '133.00', newValue: '144', remoteValue: '155.00'});
  for (const [locale, keep, use] of [['en-US', 'Keep $155.00', 'Use $144.00'], ['de-DE', `Keep 155,00${NBSP}$`, `Use 144,00${NBSP}$`]]) {
    globalThis.shopify = {config: {locale}};
    try {
      document.body.textContent = '';
      const root = document.createElement('div');
      document.body.appendChild(root);
      answer = (path) => (path.startsWith('/api/prefs/')
        ? json({positions: null, widths: {}})
        : json({total: 1, page: 1, perPage: 50, currency: 'USD', rows: [apiRow({id: 101, variant_id: 10101, edits: {price: conflict}})], columns: COLUMNS}));
      const drawn = once(document, 'data-table-drawn');
      const controller = await page.initProductsPage(root, {pollEvery: POLL});
      await drawn;

      const price = cellIn(root, 101, 'price');
      iconOf(price).click();
      const panel = price.querySelector('.sbe-edit-panel');
      assert.deepEqual(buttonsOf(panel).map((button) => button.textContent), [keep, use], locale);
      assert.equal(panel.querySelector('p').textContent, lang.changes.conflict_text.replace('{0}', keep.slice(5)).replace('{1}', use.slice(4)), locale);
      controller.editing.tracker.stop();
    } finally {
      delete globalThis.shopify;
    }
  }
});

test('a panel wider than its cell is moved back onto the screen, 8 px from its edge (D-074)', () => {
  const panel = (left, right) => ({style: {}, getBoundingClientRect: () => ({left, right})});

  const pastLeft = panel(-34, 166);
  assert.equal(page.keepOnScreen(pastLeft, 375), 42, 'a card\'s price on a phone');
  assert.equal(pastLeft.style.transform, 'translateX(42px)');

  assert.equal(page.keepOnScreen(panel(300, 500), 480), -28, 'a cell at the right edge');

  const inside = panel(20, 220);
  assert.equal(page.keepOnScreen(inside, 375), 0);
  assert.equal(inside.style.transform, undefined, 'a panel on the screen is not touched');

  assert.equal(page.keepOnScreen(panel(-50, 450), 375), 58, 'wider than the screen: its start stays in sight');
  assert.equal(page.keepOnScreen({style: {}}, 375), 0, 'nothing to measure, nothing moved');
});

test('an opened panel is kept on the screen: a card\'s price on a phone', async () => {
  // The fake DOM has no layout: the panel is given the box it had in a
  // browser at 375 px (I-095), everything else none.
  const proto = Object.getPrototypeOf(document.createElement('div'));
  const had = Object.getOwnPropertyDescriptor(proto, 'getBoundingClientRect');
  proto.getBoundingClientRect = function box() {
    return this.className === 'sbe-edit-panel' ? {left: -34, right: 166} : {left: 0, right: 0};
  };
  const width = globalThis.innerWidth;
  globalThis.innerWidth = 375;
  try {
    const conflict = edit({id: 12, entity: 'variant', entityId: 10101, field: 'price', status: 'conflict', newValue: '144', remoteValue: '155.00'});
    const {root, controller} = await openPage([apiRow({id: 101, variant_id: 10101, edits: {price: conflict}})]);
    iconOf(cellIn(root, 101, 'price')).click();
    assert.equal(cellIn(root, 101, 'price').querySelector('.sbe-edit-panel').style.transform, 'translateX(42px)');
    controller.editing.tracker.stop();
  } finally {
    if (had) Object.defineProperty(proto, 'getBoundingClientRect', had);
    else delete proto.getBoundingClientRect;
    globalThis.innerWidth = width;
  }
});

test('a failure: its reason and two ways out; trying again is a new edit, followed like any', async () => {
  const failed = edit({id: 8, status: 'failed', entity: 'variant', entityId: 10101, field: 'price', newValue: '12.50', error: SCRIPT});
  const {root, controller} = await openPage([apiRow({id: 101, variant_id: 10101, edits: {price: failed}})], (path, options) => {
    if (path === '/api/changes/8/resolve' && options.method === 'POST') {
      return json({change: {...failed, id: 9, status: 'pending', error: null}, replaced: null, queued: true}, 201);
    }
    if (path.startsWith('/api/changes/status')) return json({changes: [{...failed, id: 9, status: 'sending', error: null}]});
    return undefined;
  });

  const price = cellIn(root, 101, 'price');
  assert.equal(valueOf(price), '100.00');
  iconOf(price).click();
  const panel = price.querySelector('.sbe-edit-panel');
  assert.equal(panel.querySelector('p').textContent, SCRIPT, 'Shopify\'s words, as text');
  assert.equal(elementsNamed(panel, 'script'), 0);
  assert.deepEqual(buttonsOf(panel).map((button) => button.textContent), [lang.changes.retry, lang.changes.dismiss]);
  // Letting it go leaves Shopify's value as it is: that one is filled (D-074).
  assert.deepEqual(
    buttonsOf(panel).map((button) => button.classList.contains('sbe-edit-action-primary')),
    [false, true]
  );

  buttonsOf(panel)[0].click();
  await wait();
  assert.deepEqual(posted('/api/changes/8/resolve').map((request) => request.body), [{action: 'retry'}]);
  assert.ok(requests.some((request) => request.path === '/api/changes/status?ids=9'), 'the new edit is followed');
  const after = cellIn(root, 101, 'price');
  // On its way, not written yet: the price Shopify holds, the one being sent under it.
  assert.equal(valueOf(after), '100.00');
  assert.equal(after.querySelector('.sbe-edit-next').textContent, 'Sending: 12.50');
  assert.ok(iconOf(after).classList.contains('sbe-edit-sending'));
  controller.editing.tracker.stop();
});

test('replaced: whoever made an edit a newer one closed sees "replaced", with the newer value', async () => {
  const answers = [
    [edit({status: 'discarded', replacedBy: 9})],
    [edit({id: 9, status: 'pending', newValue: 'Theirs'})],
  ];
  const {root, controller} = await openPage([apiRow({id: 101, variant_id: 10101})], (path, options) => {
    if (path === '/api/changes' && options.method === 'POST') return json({change: edit(), replaced: null, queued: true}, 201);
    if (path.startsWith('/api/changes/status')) return json({changes: answers.shift() ?? [edit({id: 9, status: 'applied', newValue: 'Theirs'})]});
    return undefined;
  });

  typeInto(cellIn(root, 101, 'title'), 'New title');
  // Until the poll has walked all three answers - two fixed waits were not
  // always enough on a loaded machine (node:26-slim, full run, 28.10).
  for (let i = 0; i < 50 && cellIn(root, 101, 'title').textContent !== 'Theirs'; i += 1) await wait(POLL);

  const title = cellIn(root, 101, 'title');
  assert.equal(title.textContent, 'Theirs');
  assert.ok(iconOf(title).classList.contains('sbe-edit-replaced'));
  assert.equal(iconOf(title).getAttribute('title'), lang.changes.state.replaced);
  controller.editing.tracker.stop();
});

test('a poll does not throw away an editor that is open: the table waits until it closes', async () => {
  const statuses = ['sending', 'applied'];
  const {root, controller} = await openPage([
    apiRow({id: 101, variant_id: 10101, edits: {title: edit()}}),
    apiRow({id: 103, title: 'Other', variant_id: 10301}),
  ], (path) => (path.startsWith('/api/changes/status') ? json({changes: [edit({status: statuses.shift() ?? 'applied'})]}) : undefined));

  const other = cellIn(root, 103, 'title');
  other.click();
  const input = other.querySelector('input');
  input.value = 'Half typed';
  await wait();
  await wait();
  assert.equal(cellIn(root, 103, 'title').querySelector('input'), input, 'the editor and what was typed are still there');

  keyup(input, 27);
  await wait(700);
  assert.ok(iconOf(cellIn(root, 101, 'title')).classList.contains('sbe-edit-applied'), 'drawn once the editor closed');
  controller.editing.tracker.stop();
});

test('the variants sidebar: a variant\'s price is edited in place, as the variant\'s', async () => {
  answer = (path, options) => {
    if (path === '/api/products/102/variants') {
      return json({
        product: {id: 102, title: 'Jacket', variants_count: 2},
        variants: [
          {id: 1, title: 'S', sku: 'S', barcode: null, price: '80.0000', compare_at_price: null, position: 1, selected_options: [], edits: {}},
          {id: 2, title: 'M', sku: 'M', barcode: null, price: '90.0000', compare_at_price: null, position: 2, selected_options: [],
            edits: {price: edit({id: 5, entity: 'variant', entityId: 2, field: 'price', status: 'conflict', newValue: '95.00', remoteValue: '91.00'})}},
        ],
      });
    }
    if (path === '/api/changes' && options.method === 'POST') {
      return json({change: edit({id: 6, entity: 'variant', entityId: 1, field: 'price', oldValue: '80.00', newValue: '85'}), replaced: null, queued: true}, 201);
    }
    return json({error: 'not_found'}, 404);
  };
  requests.length = 0;
  const shade = document.createElement('div');
  shade.className = 'transparent-window';
  document.body.appendChild(shade);
  const editing = page.createEditing({pollEvery: POLL});
  const sidebar = await page.openVariants({id: 102, title: 'Jacket', variants_count: 2}, {editing});
  await wait(5);

  const priceOf = (id) => [...[...sidebar.element.querySelectorAll('data-table-row')]
    .find((row) => row.getAttribute('data-id') === String(id))
    .querySelectorAll('data-table-cell')].find((cell) => cell.getAttribute('data-key') === 'price');
  assert.ok(iconOf(priceOf(2)).classList.contains('sbe-edit-conflict'), 'the open edit the variants brought');

  assert.equal(typeInto(priceOf(1), '85'), '80.00');
  await wait(5);
  assert.deepEqual(posted('/api/changes').map((request) => request.body), [
    {entity: 'variant', entityId: 1, field: 'price', oldValue: '80.00', newValue: '85'},
  ]);
  assert.ok(iconOf(priceOf(1)).classList.contains('sbe-edit-pending'));
  editing.tracker.stop();
  sidebar.close();
});

// ─── What the person may use (stage 6, step 4) ────────────────────────────────

// The page hides what the person may not use; the server refuses it all the
// same (api-changes, api-operations - tests/access-routes.test.js).
test('what the person may not use is not offered: without the mass operation no checkboxes and no "Bulk edit"; without the edit of a cell no cell opens', async () => {
  const rows = [
    apiRow({id: 101, variant_id: 10101}),
    apiRow({id: 102, title: 'Jacket', variants_count: 2, price: null, sku: null, price_min: '80.0000', price_max: '90.0000', variant_id: null}),
  ];
  const variants = (path) => (path === '/api/products/102/variants'
    ? json({product: {id: 102, title: 'Jacket', variants_count: 2}, variants: [
      {id: 1, title: 'S', sku: 'S', barcode: null, price: '80.0000', compare_at_price: null, position: 1, selected_options: [], edits: {}},
      {id: 2, title: 'M', sku: 'M', barcode: null, price: '90.0000', compare_at_price: null, position: 2, selected_options: [], edits: {}},
    ]})
    : undefined);
  const reader = await openPage(rows, variants, {access: accessOf({'catalog.view': 'read', 'catalog.edit.inline': 'read'})});
  const keys = [...reader.root.querySelectorAll('data-table-head data-table-cell')].map((cell) => cell.dataset.key);
  assert.equal(keys.includes('select'), false, 'no column of checkboxes');
  assert.equal(reader.root.querySelectorAll('.sbe-row-select').length, 0);
  assert.equal(reader.root.querySelector('.sbe-bulk-all').hidden, true, 'no "Bulk edit all found"');
  for (const key of ['title', 'price']) {
    const cell = cellIn(reader.root, 101, key);
    cell.click();
    assert.equal(cell.querySelector('input'), null, `the ${key} does not open for editing`);
  }

  // Nor a variant's price, in the sidebar the page opens.
  const shade = document.createElement('div');
  shade.className = 'transparent-window';
  document.body.appendChild(shade);
  cellIn(reader.root, 102, 'price').querySelector('.sbe-variants-badge').click();
  await wait(20);
  const variantPrices = [...document.querySelectorAll('.product-variants data-table-row data-table-cell')].filter((cell) => cell.getAttribute('data-key') === 'price');
  assert.equal(variantPrices.length, 2, 'the sidebar shows the variants');
  variantPrices[0].click();
  assert.equal(variantPrices[0].querySelector('input'), null, 'the variant\'s price does not open for editing');
  document.querySelector('.botoscope-static-sidebar .botoscope-sidebar-close a')?.click();
  reader.controller.editing.tracker.stop();

  // A look at the mass operation and the edit of a cell: both offered.
  const writer = await openPage(rows, () => undefined, {access: accessOf({'catalog.view': 'read', 'catalog.edit.inline': 'read+write', 'catalog.bulk.edit': 'read'})});
  assert.equal(writer.root.querySelector('data-table-head data-table-cell').dataset.key, 'select');
  assert.equal(writer.root.querySelector('.sbe-bulk-all').hidden, false);
  assert.equal(typeInto(cellIn(writer.root, 101, 'title'), 'Classic Snowboard', 27), 'Classic Snowboard');
  writer.controller.editing.tracker.stop();

  // No answer about the rights: nothing hidden - the server decides.
  const unknown = await openPage(rows, () => undefined, {access: null});
  assert.equal(unknown.root.querySelector('data-table-head data-table-cell').dataset.key, 'select');
  assert.equal(unknown.root.querySelector('.sbe-bulk-all').hidden, false);
  unknown.controller.editing.tracker.stop();
});

// D-121: the cap by field - a title opens for one Shopify lets edit products,
// a price for one it lets edit prices ("Create and edit" without "Edit price").
test('by field: a title opens for editing, a price does not, when Shopify lets the person edit products but not prices', async () => {
  const access = accessOf({'catalog.view': 'read', 'catalog.edit.inline': 'read+write', 'catalog.bulk.edit': 'read+write'});
  access.fields = {title: {write: true, why: null}, price: {write: false, why: 'shopify_prices'}};
  // The page listens itself: what an earlier test's sidebar added is taken off.
  document.removeEventListener(page.LOCKED_EVENT, page.sayWhyLocked);
  const opened = await openPage([apiRow({id: 101, variant_id: 10101})], () => undefined, {access});
  assert.equal(typeInto(cellIn(opened.root, 101, 'title'), 'Classic Snowboard', 27), 'Classic Snowboard', 'the title opens');
  assert.equal(growl(), null, 'and says nothing');
  const price = cellIn(opened.root, 101, 'price');
  price.click();
  assert.equal(price.querySelector('input'), null, 'the price does not');
  // ...and says why, in the app's popup (06.10, 18:19) - a yellow warning, not
  // the green that reads as "saved" (07.10, 11:06).
  assert.equal(growl(), lang.errors.shopify_prices);
  assert.equal(document.querySelector('#growls .growl').classList.contains('growl-warning'), true);
  opened.controller.editing.tracker.stop();
});

// 06.10, 18:19: a cell others may edit and this person may not says why on a
// click; a field nobody edits in place says nothing.
test('a cell the person may not edit says why on a click: no right to edit cells - the owner\'s permission; a SKU, which nobody edits in place, says nothing', async () => {
  const access = accessOf({'catalog.view': 'read', 'catalog.edit.inline': 'read', 'catalog.bulk.edit': 'read'});
  document.removeEventListener(page.LOCKED_EVENT, page.sayWhyLocked);
  const opened = await openPage([apiRow({id: 101, variant_id: 10101})], () => undefined, {access});
  const title = cellIn(opened.root, 101, 'title');
  title.click();
  assert.equal(title.querySelector('input'), null);
  assert.equal(growl(), lang.products.locked_no_right);
  document.querySelector('#growls').remove();
  cellIn(opened.root, 101, 'sku').click();
  assert.equal(growl(), null, 'nothing to say');
  opened.controller.editing.tracker.stop();
});

test('lockedCells: a field edited in place that does not open, with its words; one that opens, or with no words, is not locked; a variant\'s price the same', () => {
  const why = (field) => (field === 'price' ? 'Prices are not yours' : null);
  assert.deepEqual(page.lockedCells(['title', 'price'], (field) => field === 'title', why), {price: 'Prices are not yours'});
  assert.deepEqual(page.lockedCells(['title', 'price'], () => true, why), {});
  assert.deepEqual(page.lockedCells(['title'], () => false, why), {}, 'no words - not locked');
  const variant = formatVariant({id: 1, title: 'M', sku: 'X', price: '9.9500', compare_at_price: null}, 'USD', {locale: 'en-US', canEdit: () => false, whyLocked: why});
  assert.deepEqual([variant.extra.editable, variant.extra.locked], [[], {price: 'Prices are not yours'}]);
  const open = formatVariant({id: 1, title: 'M', sku: 'X', price: '9.9500', compare_at_price: null}, 'USD', {locale: 'en-US', whyLocked: why});
  assert.deepEqual([open.extra.editable, open.extra.locked], [['price'], {}]);
});

// ─── The shop's plan (stage 7, step 5; R-63) ─────────────────────────────────

test('a tool off the shop\'s plan stays on the page, greyed, with why - on which plans it is (R-63, R-140, foundations §1.4); a cell off the plan does not open and says so', async () => {
  const rows = [apiRow({id: 101, variant_id: 10101})];
  const off = accessOf(Object.fromEntries(TOOL_IDS.map((id) => [id, 'read+write'])));
  off.refusals = new Map([
    ['catalog.bulk.edit', {read: 'not_in_plan', 'read+write': 'not_in_plan'}],
    ['catalog.edit.inline', {read: null, 'read+write': 'not_in_plan'}],
  ]);
  off.plans = new Map([['catalog.bulk.edit', ['paid']], ['catalog.edit.inline', ['paid']]]);
  const {root} = await openPage(rows, () => undefined, {access: off});
  const all = root.querySelector('.sbe-bulk-all');
  assert.equal(all.hidden, false, 'shown');
  assert.equal(all.disabled, true, 'not to be pressed');
  assert.equal(root.querySelector('.sbe-bulk-selected').disabled, true);
  assert.equal(root.querySelector('.sbe-plan-refusal').textContent, lang.errors.not_in_plan_on.replace('{0}', 'Paid'));
  // R-240: a search finds products, and off the plan the button stays greyed
  // all the same - "something found" does not switch it on.
  const searchBox = root.querySelector('.botoscope-products-search-input');
  searchBox.value = 'hat';
  const enterKey = new Event('keyup');
  Object.defineProperty(enterKey, 'key', {value: 'Enter'});
  searchBox.dispatchEvent(enterKey);
  await settle();
  assert.ok(requests.some((r) => r.path.includes('search=hat')), 'the search was asked');
  assert.equal(root.querySelector('.sbe-bulk-all').disabled, true, 'off the plan, after a search, still greyed');
  // The checkboxes are the rights of people's: they stay.
  assert.ok(root.querySelectorAll('.sbe-row-select').length > 0);
  const cell = cellIn(root, 101, 'title');
  cell.click();
  assert.equal(cell.querySelector('input'), null, 'the title does not open for editing');
  assert.deepEqual(page.lockedCells(['title'], () => false, () => lang.errors.not_in_plan_on.replace('{0}', 'Paid')), {title: lang.errors.not_in_plan_on.replace('{0}', 'Paid')});
});
