// Origin: sbe-reference/botoscope/exts/products/assets/js/app.js, variations.js (REFERENCE)
//
// The product page (stage 2, step 5; PLAN, stage 2, tasks 3 and 4): the
// plugin's table over /api/products. Written anew after the plugin's products
// app: the table set up with format_data, the search box, data_is_mutated for
// sorting and column moves, set_page for paging, and the variants of a product
// in a sidebar, as variations.js drew them.
//
// Since stage 3 (step 4) the title and the price are edited in place, with the
// plugin's own cell mechanics: extra.editable names the cells, a click opens
// the plugin's input, Enter sends it through data_is_mutated('edit_cell') to
// edit_table_cell (public/ui/lib/functions.js), Escape leaves it. What the
// edit becomes - the icon after the value, the conflict's and the failure's
// two ways out, the poll - is changes.js.
//
// Shop data reaches the page as text and stays text, twice over (D-055 item 4,
// I-078):
// 1. the table writes a cell's string with textContent (public/ui/table/cell.js);
// 2. and this page does not hand it strings of shop data at all. Every value
//    goes into its cell as a ready text node, through the cell's callback, so
//    it stays text whatever the cell would do with a string - even with the
//    plugin's innerHTML back. That is the second layer instead of escaping:
//    an escaped string written with textContent would show its entities, and
//    "Fish & Chips" would read "Fish &amp; Chips".
// Markup this page needs - the preview image, the variants button - is built
// as nodes; Helper.create_element gets no string of shop data (CLAUDE.md).
//
// The formatting functions take strings and give strings, without the DOM, so
// tests run them in Node (tests/products-page.test.js).

import {api, t, ApiError, formatNumber, refusalText, toolAccess, may, mayWriteField, fieldRefusalText, planRefusalText} from './api.js';
import {pointsState, plansButton} from './points.js';
import Table from '../ui/table/table.js';
import Helper from '../ui/table/lib/helper.js';
import Sidebar from '../ui/lib/sidebar.js';
import {message, edit_table_cell} from '../ui/lib/functions.js';
import {openBulkEdit} from './bulk-edit.js';
import {OPERATION_OVER_EVENT, pressGuard} from './operations.js';
import {formatMoney, adminLocale, formatPrice} from './money-format.js';
import {stickHead} from './sticky-head.js';
import {
  POLL_MS,
  RESOLVE_ACTIONS,
  productCellTarget,
  PRODUCT_CELL_FIELDS,
  variantCellTarget,
  editState,
  shownValue,
  currentValue,
  waitingValue,
  parseMoneyInput,
  moneyEditorValue,
  sameMoney,
  keepsShopifyValue,
  actionText,
  stateText,
  saveErrorText,
  resolveErrorText,
  resolveEdit,
  createTracker,
  applyChanges,
  isActive,
  later,
} from './changes.js';

export const TABLE_KEY = 'products';
export const PER_PAGE = 50;

// The rows-per-page switch (D-063). The prefs API keeps exactly these
// (src/http/routes/api-prefs.js, PER_PAGE_CHOICES); a test holds the two
// together.
export const PER_PAGE_OPTIONS = Object.freeze([10, 25, 50, 100]);

const PREFS_PATH = `/api/prefs/table-cols/${TABLE_KEY}`;

// Rows per page from the staff member's prefs: a value the switch offers, or
// the table's own 50.
export function perPageFrom(prefs) {
  const value = prefs?.perPage;
  return PER_PAGE_OPTIONS.includes(value) ? value : PER_PAGE;
}

// Widths of the core columns, 100% together; a column an extension adds gets
// DEFAULT_WIDTH and the table scrolls sideways.
// The checkboxes are 40px and the rest share what is left - under 100%, so the
// last column fills the row and nothing is pushed past the right edge (D-096).
const WIDTHS = Object.freeze({
  select: '40px',
  preview: '6%',
  title: '22%',
  status: '8%',
  vendor: '11%',
  product_type: '10%',
  price: '13%',
  sku: '12%',
  updated_at: '11%',
});
const DEFAULT_WIDTH = '10%';

// ─── Formatting: strings in, strings out ──────────────────────────────────────

// Prices: money-format.js, shared with the pages that have no table.
export {formatMoney, adminLocale, formatPrice};

// One price for a single-variant product; the range for one with several, or
// one price when the range is a single value.
export function priceText(row, currency = null, {locale = undefined} = {}) {
  const options = {locale};
  if (Number(row.variants_count) === 1) return formatPrice(row.price ?? row.price_min, currency, options);
  const low = formatPrice(row.price_min, currency, options);
  const high = formatPrice(row.price_max, currency, options);
  return low === high ? low : `${low} – ${high}`;
}

// When Shopify last changed the product (updated_at_remote, Shopify's clock,
// stored in UTC) in the merchant's own time zone: the date and the time to the
// minute (D-059). The page passes the admin's language (D-061) and leaves the
// time zone to the browser; timeZone is there for tests.
export function formatUpdated(value, {locale = undefined, timeZone = undefined} = {}) {
  if (!value) return '';
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return '';
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    timeZone,
  }).format(at);
}

// The status's values in the cell's list, as the table writes them (stage 9).
export const STATUS_VALUES = Object.freeze(['ACTIVE', 'UNLISTED', 'DRAFT', 'ARCHIVED']);
export const statusOptions = () => Object.fromEntries(STATUS_VALUES.map((value) => [value, statusText(value)]));

export function statusText(status) {
  const key = `products.status.${String(status ?? '').toLowerCase()}`;
  const text = t(key);
  return text === key ? String(status ?? '') : text;
}

export function variantsLabel(count, matching = undefined) {
  // With a filter on variants: how many of them it lets through (R-206).
  if (matching !== undefined) return t('products.variants_matching', matching, count);
  return t('products.variants', count);
}

// ─── Filters (stage 9, step 4) ────────────────────────────────────────────────
//
// The bar above the table narrows the list, the count and a mass operation
// alike - the server reads them in one form (selection.js, parseFilters). The
// staff member's filters are kept with the table's layout in prefs, and said
// beside the bulk button, so that a forgotten filter does not narrow an
// operation unseen (R-213 e).

export const COMPARE_AT_FILTERS = Object.freeze(['set', 'empty']);
const FILTER_DECIMAL = /^\d{1,14}(\.\d{1,4})?$/;

// The staff member's kept filters, or none.
export function filtersFrom(prefs) {
  const filters = prefs?.filters;
  return filters !== null && typeof filters === 'object' && !Array.isArray(filters) ? {...filters} : {};
}

export const hasFilters = (filters) => Object.keys(filters ?? {}).length > 0;

// The filters in words, for "Filters: ..."; '' for none.
export function filtersText(filters, {currency = null, locale} = {}) {
  const said = [];
  const money = (value) => formatPrice(value, currency, {locale});
  if (Array.isArray(filters?.status) && filters.status.length > 0) {
    said.push(t('products.filters.said.status', filters.status.map(statusText).join(' / ')));
  }
  if (filters?.vendor !== undefined) said.push(t('products.filters.said.vendor', filters.vendor));
  if (filters?.product_type !== undefined) said.push(t('products.filters.said.product_type', filters.product_type));
  if (filters?.tag) said.push(t(filters.tag.has === false ? 'products.filters.said.tag_has_not' : 'products.filters.said.tag_has', filters.tag.value));
  if (filters?.price_min !== undefined) said.push(t('products.filters.said.price_min', money(filters.price_min)));
  if (filters?.price_max !== undefined) said.push(t('products.filters.said.price_max', money(filters.price_max)));
  if (filters?.compare_at === 'set') said.push(t('products.filters.said.compare_at_set'));
  if (filters?.compare_at === 'empty') said.push(t('products.filters.said.compare_at_empty'));
  if (filters?.sku_empty === true) said.push(t('products.filters.said.sku_empty'));
  return said.join('; ');
}

// What the bar holds, as filters: {filters}, or {error} - the key of the words
// - with the examples of a price for a price that does not read. An empty
// field is no filter.
export function filtersOfBar(values, {locale, currency} = {}) {
  const filters = {};
  if (STATUS_VALUES.includes(values.status)) filters.status = [values.status];
  const words = (key) => String(values[key] ?? '').trim();
  if (words('vendor')) filters.vendor = words('vendor');
  if (words('product_type')) filters.product_type = words('product_type');
  if (words('tag')) {
    if (words('tag').includes(',')) return {error: 'products.filters.tag_comma'};
    filters.tag = {value: words('tag'), has: values.tag_has !== 'not'};
  }
  for (const key of ['price_min', 'price_max']) {
    if (!words(key)) continue;
    const read = parseMoneyInput(words(key), {locale, currency});
    if (!read.ok || !FILTER_DECIMAL.test(read.value)) {
      return {error: 'products.filters.price_format', examples: read.examples ?? parseMoneyInput('x', {locale, currency}).examples};
    }
    filters[key] = read.value;
  }
  if (COMPARE_AT_FILTERS.includes(values.compare_at)) filters.compare_at = values.compare_at;
  if (values.sku_empty === true) filters.sku_empty = true;
  return {filters};
}

// ─── Cell values: text as nodes ───────────────────────────────────────────────

// A cell value that puts its text in as a text node (the second layer, above).
export function textValue(text) {
  const value = text === null || text === undefined ? '' : String(text);
  return {
    text: value,
    callback: (cell) => cell.set_node(document.createTextNode(value)),
  };
}

// The product's image, small: the Shopify CDN resizes on request, so a page of
// fifty rows does not download fifty full-size images. Only an https address
// becomes an image source - a javascript: or data: one from the mirror does
// not.
export function previewUrl(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.hostname === 'cdn.shopify.com') parsed.searchParams.set('width', '120');
    return parsed.href;
  } catch {
    return null;
  }
}

// The column of the checkboxes of a mass operation (stage 5, step 2): the
// page's own, not a field. Checked rows are kept across the pages of one
// search and cleared with a new search (D-093).
export const SELECT_COLUMN = Object.freeze({key: 'select', label: '', sortable: false});

// The saved order with the checkboxes first, whatever it holds: the column is
// the page's, not the staff member's, and a column the saved order does not
// know would otherwise go last and out of sight (D-096).
export function pinSelectFirst(prefs) {
  if (!prefs || !Array.isArray(prefs.positions)) return prefs;
  return {...prefs, positions: [SELECT_COLUMN.key, ...prefs.positions.filter((key) => key !== SELECT_COLUMN.key)]};
}

function selectValue(id, selection) {
  return {
    text: '',
    callback: (cell) => {
      if (!selection) return;
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.className = 'sbe-row-select';
      box.checked = selection.has(String(id));
      box.setAttribute('aria-label', t('products.select_row'));
      box.addEventListener('change', () => selection.toggle(String(id), box.checked));
      cell.set_node(box);
    },
  };
}

function previewValue(url) {
  const src = previewUrl(url);
  return {
    text: '',
    callback: (cell) => {
      if (!src) return;
      const image = document.createElement('img');
      image.setAttribute('src', src);
      image.setAttribute('alt', '');
      image.setAttribute('loading', 'lazy');
      cell.set_node(image);
    },
  };
}

// ─── Editing in place (stage 3) ───────────────────────────────────────────────

// The icon of an edit's state after the cell's value. A conflict's and a
// failure's open a panel with their two ways out; the others only say what
// they are. The glyph is products.css's; the words are the title - as text,
// through setAttribute - and a button carries no shop data as markup.
function editIcon(edit, {onAction, format}) {
  const state = editState(edit);
  if (!state) return null;
  const icon = document.createElement('button');
  icon.setAttribute('type', 'button');
  icon.className = `sbe-edit-state sbe-edit-${state}`;
  icon.setAttribute('title', stateText(state));
  icon.setAttribute('aria-label', stateText(state));
  if (RESOLVE_ACTIONS[state] && onAction) {
    icon.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      togglePanel(icon, edit, state, {onAction, format});
    });
  }
  return icon;
}

// The panel under a conflicted or failed value: what happened, in words - a
// conflict shows Shopify's value and the one wanted, a failure Shopify's
// reason - and the two buttons. All of it text. One panel open at a time.
//
// The buttons (D-074): side by side and of one width, each on one line, the
// one that keeps Shopify's value filled and the other outlined; a conflict's
// named by the value they leave. products.css stacks them in a narrow cell
// and cuts a long value short - the full words stay in the button's title and
// in the line above.
function togglePanel(icon, edit, state, {onAction, format}) {
  const cell = icon.parentNode;
  const open = cell?.querySelector('.sbe-edit-panel');
  for (const panel of document.querySelectorAll('.sbe-edit-panel')) {
    panel.parentNode?.classList.remove('sbe-has-panel');
    panel.remove();
  }
  if (open || !cell) return;

  // An empty value - a type cleared here or empty in Shopify - is a dash,
  // not nothing (R-225).
  const said = (value) => (value === null || value === undefined || value === '' ? '—' : format(value));
  const panel = document.createElement('div');
  panel.className = 'sbe-edit-panel';
  const words = document.createElement('p');
  words.textContent = state === 'conflict'
    ? t('changes.conflict_text', said(edit.remoteValue), said(edit.newValue))
    : (edit.error || stateText(state));
  panel.appendChild(words);
  const actions = document.createElement('div');
  actions.className = 'sbe-edit-actions';
  for (const action of RESOLVE_ACTIONS[state]) {
    const button = document.createElement('button');
    button.setAttribute('type', 'button');
    button.className = `sbe-edit-action sbe-edit-action-${action} `
      + (keepsShopifyValue(action) ? 'sbe-edit-action-primary' : 'sbe-edit-action-secondary');
    const label = actionText(action, edit, said);
    button.textContent = label;
    button.setAttribute('title', label);
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      panel.remove();
      cell.classList.remove('sbe-has-panel');
      onAction(edit, action);
    });
    actions.appendChild(button);
  }
  panel.appendChild(actions);
  panel.addEventListener('click', (event) => event.stopPropagation());
  cell.classList.add('sbe-has-panel');
  cell.appendChild(panel);
  keepOnScreen(panel);
}

// The panel is never narrower than its buttons need (products.css), so in a
// narrow cell it is wider than the cell - and a cell at the edge of the page,
// or a card's price placed in its corner on a phone, would carry part of it
// off the screen. Moved back in, 8 px from the edge.
export const PANEL_EDGE_PX = 8;

export function keepOnScreen(panel, viewportWidth = globalThis.innerWidth) {
  const box = panel.getBoundingClientRect?.();
  if (!box || !viewportWidth) return 0;
  let shift = 0;
  if (box.right > viewportWidth - PANEL_EDGE_PX) shift = viewportWidth - PANEL_EDGE_PX - box.right;
  if (box.left + shift < PANEL_EDGE_PX) shift = PANEL_EDGE_PX - box.left;
  if (shift !== 0) panel.style.transform = `translateX(${Math.round(shift)}px)`;
  return shift;
}

// A cell edited in place: its text as a text node (the second layer, above) -
// the current value, what Shopify holds - the value the plugin's input opens
// with, and the edit's icon after it. An edit that waits to be written is said
// under it, marked as waiting: never shown as if it were written (the message
// of 07.10, 12:57).
function editableValue(text, editorValue, edit, {onAction, format}) {
  return {
    text,
    value: editorValue,
    callback: (cell) => {
      cell.set_node(document.createTextNode(text));
      const icon = editIcon(edit, {onAction, format});
      if (icon) cell.append_node(icon);
      const next = waitingLine(edit, format);
      if (next) cell.append_node(next);
    },
  };
}

// "Waiting: $473.99" - what an edit waits to write, as text, or null.
function waitingLine(edit, format) {
  const waiting = waitingValue(edit);
  if (waiting === null) return null;
  // An emptied value waits as a dash, not as nothing (R-221).
  const words = t(`changes.next.${edit.status}`, waiting === '' ? '—' : String(format(waiting) ?? ''));
  const line = document.createElement('span');
  line.className = 'sbe-edit-next';
  line.textContent = words;
  line.setAttribute('title', words);
  return line;
}

// The price cell: the price or the range on one line, and for a product with
// several variants a small badge under it that opens them (PLAN, stage 2,
// task 3). The layout is products.css's; the badge is ours, not the plugin's
// 23px .botoscope-select-variation, which sat on top of the price.
function priceValue(row, onVariants, currency, locale) {
  const text = priceText(row, currency, {locale});
  const several = Number(row.variants_count) > 1 && onVariants;
  return {
    text,
    callback: (cell) => {
      const box = document.createElement('div');
      box.className = 'sbe-price';
      const amount = document.createElement('span');
      amount.className = 'sbe-price-amount';
      amount.textContent = text;
      box.appendChild(amount);
      if (several) {
        const badge = Helper.create_element('a', {href: '#', class: 'sbe-variants-badge'}, '', {
          name: 'click',
          callback: () => onVariants(row),
        });
        badge.textContent = variantsLabel(Number(row.variants_count), row.variants_matching);
        box.appendChild(badge);
      }
      cell.set_node(box);
    },
  };
}

// The fields a product row edits, by field: the title, and the price of a
// product with one variant (changes.js, productCellTarget).
export function productRowFields(row) {
  const fields = {};
  for (const key of [...PRODUCT_CELL_FIELDS, 'price']) {
    const target = productCellTarget(key, row);
    if (target) fields[target.field] = target;
  }
  return fields;
}

export const variantRowFields = (variant) => ({price: variantCellTarget('price', variant)});

// The cells of fields edited in place that do not open for this person, with
// why, in words: {field: words} (stage 6; the message of 06.10, 18:19). A
// click on one says it in the app's popup (sayWhyLocked). Only what
// `whyLocked` names - a field nobody edits in place is not locked, only read.
export function lockedCells(keys, mayEdit, whyLocked) {
  const locked = {};
  for (const key of keys) {
    if (mayEdit(key)) continue;
    const words = whyLocked(key);
    if (typeof words === 'string' && words) locked[key] = words;
  }
  return locked;
}

// The popup's time on screen: long enough to read two sentences.
export const LOCKED_MESSAGE_MS = 6_000;

// A click on a locked cell, from either table of the page (cell.js casts it on
// document): its words in the app's popup - a warning, yellow: green reads as
// "saved" (the message of 07.10, 11:06). Added once - the same function.
export function sayWhyLocked(event) {
  const data = event?.detail?.data;
  const words = data?.extra?.locked?.[data?.key];
  if (typeof words === 'string' && words) message(words, 'warning', LOCKED_MESSAGE_MS);
}

export const LOCKED_EVENT = 'data-table-cell-locked';

// A row of /api/products as the table's row: one value per column, and the
// product id in extra. The SKU of a product with several variants is a dash;
// its SKUs are in the variants sidebar. A column this page does not know - an
// extension's - shows the row's value under its key, as text.
//
// Editing (stage 3) adds to extra what the plugin's cell and the page need:
// editable - the cells edited in place; targets - what each edits; seen - the
// value the staff member sees, sent as the value they saw; mirror - the row's
// own value, which the plugin's cell overwrites with what was typed and the
// page puts back. A cell shows an open edit's value and icon (changes.js). A
// price opens in the editor as the admin's language writes it (D-068).
//
// canEdit - the person may edit a cell (catalog.edit.inline at read+write;
// stage 6, step 4): without it no cell opens for editing. A function of the
// field for the cap by field (D-121): a title opens for one Shopify lets edit
// products, a price for one it lets edit prices. whyLocked - for a cell that
// does not open, why, in words (lockedCells).
export function formatRow(row, columns, {onVariants = null, currency = null, locale = undefined, onAction = null, selection = null, canEdit = true, whyLocked = () => null} = {}) {
  const mayEdit = typeof canEdit === 'function' ? canEdit : () => canEdit;
  const single = Number(row.variants_count) === 1;
  const edits = row.edits ?? {};
  const shown = new Set(columns.map((column) => column.key));
  const targets = {};
  for (const key of [...PRODUCT_CELL_FIELDS, 'price']) {
    const target = shown.has(key) ? productCellTarget(key, row) : null;
    if (target) targets[key] = target;
  }
  // What an edit goes on from (the editor, seen), and what the cell shows -
  // the current value, an edit that waits said under it (07.10, 12:57).
  const title = String(shownValue(row.title, edits.title) ?? '');
  const price = shownValue(row.price ?? row.price_min, edits.price);
  const titleNow = String(currentValue(row.title, edits.title) ?? '');
  const priceNow = currentValue(row.price ?? row.price_min, edits.price);
  const act = (field) => (onAction ? (edit, action) => onAction(row, field, edit, action) : null);
  const amount = (value) => formatPrice(value, currency, {locale});
  const text = (value) => String(value ?? '');
  // Stage 9, step 1b: the status, the vendor and the type in place
  // - a text the way the title is; the status from its list.
  const seenOf = (key) => text(shownValue(row[key], edits[key]));
  const textCell = (key) => editableValue(text(currentValue(row[key], edits[key])), seenOf(key), edits[key], {onAction: act(key), format: text});
  const statusCell = () => editableValue(statusText(currentValue(row.status, edits.status)), {value: seenOf('status'), options: statusOptions()}, edits.status, {onAction: act('status'), format: statusText});

  const known = {
    select: () => selectValue(row.id, selection),
    preview: () => previewValue(row.image_url),
    title: () => editableValue(titleNow, title, edits.title, {onAction: act('title'), format: (value) => String(value ?? '')}),
    status: () => (targets.status ? statusCell() : textValue(statusText(row.status))),
    vendor: () => (targets.vendor ? textCell('vendor') : textValue(row.vendor)),
    product_type: () => (targets.product_type ? textCell('product_type') : textValue(row.product_type)),
    price: () => (targets.price
      ? editableValue(amount(priceNow), moneyEditorValue(price, {locale, currency}), edits.price, {onAction: act('price'), format: amount})
      : priceValue(row, onVariants, currency, locale)),
    sku: () => textValue(single ? row.sku : '—'),
    updated_at: () => textValue(formatUpdated(row.updated_at, {locale})),
  };

  const formatted = {
    extra: {
      id: row.id,
      editable: Object.keys(targets).filter((key) => mayEdit(key)),
      locked: lockedCells(Object.keys(targets), mayEdit, whyLocked),
      // The status opens the plugin's list (public/ui/table/ae/select.js).
      editable_types: {status: 'select'},
      targets,
      seen: {title, price: formatMoney(price), status: seenOf('status'), vendor: seenOf('vendor'), product_type: seenOf('product_type')},
      mirror: {title: row.title, price: row.price, status: row.status, vendor: row.vendor, product_type: row.product_type},
    },
  };
  for (const {key} of columns) formatted[key] = known[key] ? known[key]() : textValue(row[key]);
  return formatted;
}

// The header of the table from the columns of /api/products. A sortable column
// gets the sort button; the column the list is sorted by shows the current
// order, the others 'desc', so that their first click sorts ascending.
export function headerFor(columns, {orderBy, order}) {
  return columns.map((column) => ({
    key: column.key,
    value: column.label,
    width: WIDTHS[column.key] ?? DEFAULT_WIDTH,
    ...(column.sortable ? {order: column.key === orderBy ? order : 'desc'} : {}),
  }));
}

// A variant in the sidebar's table.
export const VARIANT_COLUMNS = Object.freeze(['title', 'sku', 'price', 'compare_at_price']);

// A variant as the sidebar names it: each option's name with its value -
// "Denominations: $10", "Size: M / Color: Red" (D-068, item 3) - from the
// selected_options the mirror keeps. The value alone read like an old price
// on a gift card. Without options, the variant's own title.
export function variantName(variant) {
  const options = (Array.isArray(variant?.selected_options) ? variant.selected_options : [])
    .filter((option) => typeof option?.name === 'string' && option.value !== null && option.value !== undefined);
  if (options.length === 0) return String(variant?.title ?? '');
  return options.map((option) => t('products.variant_option', option.name, String(option.value))).join(' / ');
}

// A variant's price is edited in place, as a single-variant product's is -
// for one who may edit a cell (canEdit and whyLocked, as formatRow).
export function formatVariant(variant, currency = null, {locale = undefined, onAction = null, canEdit = true, whyLocked = () => null} = {}) {
  const mayEdit = typeof canEdit === 'function' ? canEdit : () => canEdit;
  const edit = variant.edits?.price ?? null;
  const price = shownValue(variant.price, edit);
  const priceNow = currentValue(variant.price, edit);
  const amount = (value) => formatPrice(value, currency, {locale});
  return {
    title: textValue(variantName(variant)),
    sku: textValue(variant.sku),
    price: editableValue(amount(priceNow), moneyEditorValue(price, {locale, currency}), edit, {
      onAction: onAction ? (change, action) => onAction(variant, 'price', change, action) : null,
      format: amount,
    }),
    compare_at_price: textValue(formatPrice(variant.compare_at_price, currency, {locale})),
    extra: {
      id: variant.id,
      editable: mayEdit('price') ? ['price'] : [],
      locked: lockedCells(['price'], mayEdit, whyLocked),
      targets: {price: variantCellTarget('price', variant)},
      seen: {price: formatMoney(price)},
      mirror: {price: variant.price},
    },
  };
}

// The plugin's footer repeats the header under the rows. Under a long page it
// saves scrolling back up; under a few rows - a narrow search - it sits right
// below them and only looks odd (S-48). So it shows once there are more rows
// than this (I-080). The table reads the switch on every draw.
export const FOOTER_MIN_ROWS = 10;

export function footerFor(rowsCount) {
  return rowsCount > FOOTER_MIN_ROWS ? 1 : 0;
}

export function listQuery({page, perPage, search, filters, orderBy, order}) {
  const query = new URLSearchParams({page: String(page), perPage: String(perPage), orderBy, order});
  if (search) query.set('search', search);
  if (hasFilters(filters)) query.set('filters', JSON.stringify(filters));
  return `/api/products?${query}`;
}

function errorText(error) {
  // The one check of access refused (stage 6, step 3): why, in its words -
  // a person Shopify has not registered with us yet reads what to do (D-115
  // item 3).
  const refused = refusalText(error);
  if (refused) return refused;
  if (error instanceof ApiError && error.status === 401) return t('errors.session_expired');
  if (error instanceof ApiError && error.status === 409) return t('errors.shop_not_ready');
  return t('products.load_failed');
}

const narrow = () => Boolean(globalThis.matchMedia?.('(max-width: 768px)')?.matches);

// ─── Editing on the page (stage 3) ────────────────────────────────────────────

// What editing needs on a page: one tracker for the edits it follows, the
// tables that show them - the list and an open variants sidebar - and the two
// things a staff member does, save a cell and resolve an edit. A price is read
// in the admin's language, for the shop's currency (D-068).
export function createEditing({pollEvery = POLL_MS, locale = undefined, currency = null} = {}) {
  const views = new Set();
  const tracker = createTracker({
    every: pollEvery,
    onChanges: (changes) => {
      for (const view of views) view.apply(changes);
    },
    onLost: () => message(t('changes.errors.poll_failed'), 'error', 8000),
  });

  // A table that shows edits. It takes what the poll brings into its rows and
  // draws them again - but not over an open editor, which a redraw would throw
  // away with what is being typed: then it looks again in half a second.
  function view(table, fieldsOf) {
    let again = null;
    const editorOpen = () => Boolean(table.container?.querySelector('.input-div-wrapper'));
    const shown = {
      table,
      fieldsOf,
      refresh() {
        if (editorOpen()) {
          if (again === null) {
            again = later(() => {
              again = null;
              shown.refresh();
            }, 500);
          }
          return;
        }
        table.redraw(table.data.raw_rows_data, true);
      },
      apply(changes) {
        if (applyChanges(table.data.raw_rows_data, changes, fieldsOf)) shown.refresh();
      },
    };
    views.add(shown);
    return shown;
  }

  // An open edit the list brought is followed as if made here: a reload in
  // the middle of an edit goes on showing it to its end.
  function followOpen(rows) {
    for (const row of rows) {
      for (const edit of Object.values(row.edits ?? {})) if (isActive(edit)) tracker.track(edit);
    }
  }

  // Enter in an edited cell (data_is_mutated('edit_cell')). The plugin's cell
  // has written what was typed into the row; the row keeps the mirror's value,
  // and what was typed goes to the edit API as an edit - unless it is what the
  // staff member saw, which is no edit at all. A price the admin's language
  // does not write that way is refused here, with how to type it (D-068), and
  // one of the same value as the one seen - 12.5 for 12.50 - is no edit.
  async function saveCell(shown, {key, value, extra}) {
    const row = shown.table.data.raw_rows_data.find((candidate) => String(candidate.id) === String(extra?.id));
    const target = extra?.targets?.[key];
    if (!row || !target) return null;
    row[key] = extra.mirror[key];
    // The rest of the plugin's Enter - it draws what was typed into the cell
    // and closes its input - runs before anything below: a refusal or an
    // unchanged value is then drawn over it, not under it.
    await null;

    let typed = String(value ?? '').trim();
    if (key === 'price') {
      const read = parseMoneyInput(value, {locale, currency});
      if (!read.ok) {
        message(t('changes.errors.price_format', read.examples.grouped, read.examples.plain), 'error', 8000);
        shown.refresh();
        return null;
      }
      typed = read.value;
    }
    const seen = extra.seen[key];
    let answer = null;
    if (key === 'price' ? !sameMoney(typed, seen) : typed !== seen) {
      try {
        answer = await edit_table_cell({key, value: typed, extra}, '/api/changes', {
          entity: target.entity,
          entityId: target.entityId,
          field: target.field,
          oldValue: seen,
        });
        row.edits = {...(row.edits ?? {}), [target.field]: answer.change};
        tracker.track(answer.change);
        if (answer.queued === false) message(t('changes.queued_later'), 'warning', 6000);
      } catch (error) {
        message(saveErrorText(error), 'error', 8000);
      }
    }
    shown.refresh();
    return answer;
  }

  // One of an edit's two ways out (I-087, I-088). Taking Shopify's value
  // shows it at once - the conflict brought it - and so does letting a failure
  // go; overwriting and trying again are new edits, followed like any.
  async function resolveCell(shown, row, field, edit, action) {
    let answer = null;
    try {
      answer = await resolveEdit(edit.id, action);
      row.edits = {...(row.edits ?? {})};
      if (action === 'take_shopify' || action === 'dismiss') {
        if (action === 'take_shopify' && answer.change?.remoteValue !== undefined && answer.change.remoteValue !== null) {
          row[field] = answer.change.remoteValue;
        }
        delete row.edits[field];
      } else {
        row.edits[field] = answer.change;
        tracker.track(answer.change);
        if (answer.queued === false) message(t('changes.queued_later'), 'warning', 6000);
      }
    } catch (error) {
      message(resolveErrorText(error), 'error', 8000);
    }
    shown.refresh();
    return answer;
  }

  return {tracker, view, forget: (shown) => views.delete(shown), followOpen, saveCell, resolveCell};
}

// ─── The page ─────────────────────────────────────────────────────────────────

export async function openVariants(row, {currency = null, locale = undefined, editing = createEditing(), canEdit = true, whyLocked = () => null} = {}) {
  document.addEventListener(LOCKED_EVENT, sayWhyLocked);
  const sidebar = new Sidebar(TABLE_KEY, row.id, row.title ?? '', narrow() ? '100%' : '70%');
  try {
    const answer = await api.get(`/api/products/${encodeURIComponent(row.id)}/variants`);
    sidebar.clear();
    const wrapper = document.createElement('div');
    sidebar.content_container.appendChild(wrapper);
    let shown = null;
    const table = new Table(wrapper, {
      attributes: {
        class: 'product-variants',
        'data-per-page': -1,
        'data-records-count': answer.variants.length,
        stop_col_move: true,
      },
      header: VARIANT_COLUMNS.map((key) => ({key, value: t(`products.variant_columns.${key}`), width: '25%'})),
      // The plugin's footer repeats the header under the table; in a sidebar
      // of a few rows it is only noise. Table has the switch: footer 0.
      footer: 0,
      raw_rows_data: answer.variants,
      format_data: (variant) => formatVariant(variant, currency, {
        locale,
        canEdit,
        whyLocked,
        onAction: (item, field, edit, action) => editing.resolveCell(shown, item, field, edit, action),
      }),
    }, '');
    shown = editing.view(table, variantRowFields);
    table.data_is_mutated = (operation, data) => {
      if (operation === 'edit_cell') editing.saveCell(shown, data);
    };
    editing.followOpen(answer.variants);
    // Closed, the sidebar's table is no longer told about edits.
    sidebar.element.querySelector('.botoscope-sidebar-close')?.addEventListener('click', () => editing.forget(shown));
  } catch (error) {
    sidebar.clear();
    sidebar.content_container.textContent = errorText(error);
  }
  return sidebar;
}

// The bar of filters, built as nodes; shop data - the suggestions - goes in as
// values of options, never as markup. `onApply` gets what the bar holds.
// Enter in a field applies too.
function filterBar(filters, {onApply, onClear}) {
  const bar = document.createElement('div');
  bar.className = 'sbe-filters';
  const controls = {};
  const labels = {};
  const field = (key, words, control) => {
    const label = document.createElement('label');
    label.className = `sbe-filter sbe-filter-${key.replace(/_/g, '-')}`;
    const caption = document.createElement('span');
    caption.className = 'sbe-filter-caption';
    caption.textContent = words;
    label.append(caption, control);
    bar.appendChild(label);
    labels[key] = label;
    return control;
  };
  const select = (options, value) => {
    const list = document.createElement('select');
    for (const [key, words] of options) {
      const option = document.createElement('option');
      option.value = key;
      option.textContent = words;
      list.appendChild(option);
    }
    list.value = value;
    return list;
  };
  const lists = {};
  const input = (key, value, listId = null) => {
    const box = document.createElement('input');
    box.type = 'text';
    box.maxLength = 255;
    box.value = value ?? '';
    if (listId) {
      const list = document.createElement('datalist');
      list.id = listId;
      lists[key] = list;
      bar.appendChild(list);
      box.setAttribute('list', listId);
    }
    box.addEventListener('keyup', (event) => {
      if (event.key === 'Enter') onApply(values());
    });
    return box;
  };

  const status = Array.isArray(filters.status) && filters.status.length === 1 ? filters.status[0] : '';
  controls.status = field('status', t('products.filters.status'),
    select([['', t('products.filters.any')], ...STATUS_VALUES.map((value) => [value, statusText(value)])], status));
  controls.vendor = field('vendor', t('products.filters.vendor'), input('vendor', filters.vendor, 'sbe-filter-vendors'));
  controls.product_type = field('product_type', t('products.filters.product_type'), input('product_type', filters.product_type, 'sbe-filter-types'));
  controls.tag_has = field('tag_has', t('products.filters.tag'),
    select([['has', t('products.filters.tag_has')], ['not', t('products.filters.tag_has_not')]], filters.tag?.has === false ? 'not' : 'has'));
  controls.tag = input('tag', filters.tag?.value, 'sbe-filter-tags');
  controls.tag.setAttribute('aria-label', t('products.filters.tag'));
  labels.tag_has.appendChild(controls.tag);
  controls.price_min = field('price_min', t('products.filters.price_min'), input('price_min', filters.price_min));
  controls.price_max = field('price_max', t('products.filters.price_max'), input('price_max', filters.price_max));
  controls.compare_at = field('compare_at', t('products.filters.compare_at'),
    select([['', t('products.filters.any')], ['set', t('products.filters.compare_at_set')], ['empty', t('products.filters.compare_at_empty')]], filters.compare_at ?? ''));
  const sku = document.createElement('input');
  sku.type = 'checkbox';
  sku.checked = filters.sku_empty === true;
  controls.sku_empty = field('sku_empty', t('products.filters.sku_empty'), sku);

  const button = (className, words) => {
    const pressed = document.createElement('button');
    pressed.type = 'button';
    pressed.className = `botoscope-btn ${className}`;
    pressed.textContent = words;
    bar.appendChild(pressed);
    return pressed;
  };
  const apply = button('sbe-filters-apply sbe-primary', t('products.filters.apply'));
  const clear = button('sbe-filters-clear sbe-secondary', t('products.filters.clear'));
  apply.addEventListener('click', () => onApply(values()));
  clear.addEventListener('click', () => {
    for (const [key, control] of Object.entries(controls)) {
      if (control.type === 'checkbox') control.checked = false;
      else control.value = key === 'tag_has' ? 'has' : '';
    }
    onClear();
  });

  function values() {
    const held = {};
    for (const [key, control] of Object.entries(controls)) held[key] = control.type === 'checkbox' ? control.checked : control.value;
    return held;
  }
  // The suggestions, once the server gives them (R-213 d).
  function suggest(found) {
    const fill = (list, words) => {
      if (!list || !Array.isArray(words)) return;
      list.textContent = '';
      for (const word of words) {
        const option = document.createElement('option');
        option.value = String(word);
        list.appendChild(option);
      }
    };
    fill(lists.vendor, found?.vendors);
    fill(lists.product_type, found?.product_types);
    fill(lists.tag, found?.tags);
  }
  // A price kept as the server's decimal, shown in the admin's language.
  function showPrices(format) {
    for (const key of ['price_min', 'price_max']) {
      if (filters[key] !== undefined) controls[key].value = format(filters[key]);
    }
  }
  return {bar, values, suggest, showPrices};
}

// `access` - toolAccess()'s answer; a test gives its own.
export async function initProductsPage(root, {pollEvery = POLL_MS, access = toolAccess()} = {}) {
  // The staff member's prefs first: rows per page decides the first request.
  // The table is handed them and does not ask again; null when they could not
  // be read, and the defaults hold (D-063).
  let prefs = null;
  try {
    prefs = await api.get(PREFS_PATH);
  } catch {
    prefs = null;
  }
  const state = {page: 1, perPage: perPageFrom(prefs), search: '', filters: filtersFrom(prefs), orderBy: 'title', order: 'asc'};

  let first;
  try {
    first = await api.get(listQuery(state));
  } catch (error) {
    root.dataset.state = 'error';
    root.textContent = errorText(error);
    return null;
  }
  const {columns} = first;
  // What the person may do here (stage 6, step 4): without the mass operation
  // no checkboxes and no "Bulk edit"; without the edit of a cell no cell opens
  // for editing. The server refuses them all the same.
  const allowed = await access;
  const bulkAllowed = may(allowed, 'catalog.bulk.edit', 'read');
  const editAllowed = may(allowed, 'catalog.edit.inline', 'read+write');
  // And by field (D-121): what Shopify lets the person change. And by the
  // shop's plan (stage 7, step 5; R-63): the edit of cells off the plan.
  const editPlanRefused = editAllowed ? planRefusalText(allowed, 'catalog.edit.inline', 'read+write') : null;
  const editField = (field) => editAllowed && !editPlanRefused && mayWriteField(allowed, field);
  // Why a cell edited in place does not open, said on a click (06.10, 18:19):
  // no right to edit cells here, the shop's plan, or Shopify does not let the
  // person change the field.
  const whyLocked = (field) => (editAllowed ? (editPlanRefused ?? fieldRefusalText(allowed, field)) : t('products.locked_no_right'));
  document.addEventListener(LOCKED_EVENT, sayWhyLocked);
  // The checkboxes of a mass operation come first; the rest are the list's.
  const pageColumns = bulkAllowed ? [SELECT_COLUMN, ...columns] : columns;
  const selected = new Set();
  const selection = {
    has: (id) => selected.has(id),
    toggle: (id, on) => {
      if (on) selected.add(id);
      else selected.delete(id);
      drawSelected();
    },
  };
  let shownRows = first.rows;
  let foundTotal = first.total;
  // The shop's currency, sent once with the list (D-060); null until the shop
  // has one in sbe_core, and then prices are plain numbers.
  const currency = first.currency ?? null;
  // Prices and dates in the language of the admin (D-061), read once.
  const locale = adminLocale();
  // One tracker for every edit the page follows (stage 3); prices typed in
  // the admin's language, for the shop's currency (D-068).
  const editing = createEditing({pollEvery, locale, currency});
  const onVariants = (row) => openVariants(row, {currency, locale, editing, canEdit: editField, whyLocked});
  let listView = null;
  const onAction = (row, field, edit, action) => editing.resolveCell(listView, row, field, edit, action);

  // The search box, as the plugin's: Enter runs it, clearing the field runs it
  // empty.
  const toolbar = Helper.create_element('div', {class: 'botoscope-products-search-container'});
  const input = Helper.create_element('input', {
    type: 'search',
    class: 'botoscope-products-search-input',
    maxlength: '255',
    placeholder: t('products.search'),
  }, '', {
    name: 'keyup',
    callback: (event) => {
      if (event.key === 'Enter') runSearch();
    },
  });
  input.addEventListener('search', () => runSearch());
  toolbar.appendChild(input);

  // A mass operation (stage 5, step 2; D-096). With nothing checked, the
  // toolbar offers it on everything the search finds, with their number; with
  // rows checked, the selection bar above the table offers it, and the toolbar
  // button steps aside. Built as nodes, the words as text.
  const actionButton = (className, words, icon = null) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `botoscope-btn ${className}`;
    if (icon) {
      const glyph = document.createElement('span');
      glyph.className = icon;
      glyph.setAttribute('aria-hidden', 'true');
      button.appendChild(glyph);
    }
    const label = document.createElement('span');
    label.className = 'sbe-button-label';
    label.textContent = words;
    button.appendChild(label);
    return button;
  };
  const bulkAll = actionButton('sbe-bulk-open sbe-bulk-all', t('bulk.open'), 'icon-pencil');
  // What it does, on hover (stage 9, step 5).
  bulkAll.setAttribute('title', t('bulk.hint'));
  toolbar.appendChild(bulkAll);
  // Off the shop's plan the button stays greyed whatever is found (below).
  let bulkOffPlan = false;
  // The filters said beside the button, checked rows or not (R-213 e).
  const filtersNote = document.createElement('span');
  filtersNote.className = 'sbe-filters-note';
  toolbar.appendChild(filtersNote);

  const selectionBar = document.createElement('div');
  selectionBar.className = 'sbe-selection-bar';
  selectionBar.hidden = true;
  const selectedCount = document.createElement('strong');
  selectedCount.className = 'sbe-selected-count';
  const bulkSelected = actionButton('sbe-bulk-open sbe-bulk-selected', t('bulk.open'), 'icon-pencil');
  bulkSelected.setAttribute('title', t('bulk.hint'));
  const clearSelection = actionButton('sbe-clear-selection sbe-secondary', t('products.clear_selection'));
  selectionBar.append(selectedCount, bulkSelected, clearSelection);

  // Rows per page (D-063), on the right-hand side of the toolbar; the top
  // pagination joins it there below, at the very end (I-083). Built as nodes,
  // the caption as text.
  const toolbarEnd = document.createElement('div');
  toolbarEnd.className = 'sbe-toolbar-end';
  const perPageCaption = document.createElement('span');
  perPageCaption.className = 'sbe-per-page-label';
  perPageCaption.textContent = t('products.per_page');
  const perPageSelect = document.createElement('select');
  perPageSelect.className = 'sbe-per-page';
  perPageSelect.setAttribute('aria-label', t('products.per_page'));
  for (const value of PER_PAGE_OPTIONS) {
    const option = document.createElement('option');
    option.value = String(value);
    option.textContent = formatNumber(value);
    perPageSelect.appendChild(option);
  }
  perPageSelect.value = String(state.perPage);
  perPageSelect.addEventListener('change', () => setPerPage(Number(perPageSelect.value)));
  toolbarEnd.append(perPageCaption, perPageSelect);
  toolbar.appendChild(toolbarEnd);

  // The filters (stage 9, step 4), under the toolbar; their suggestions come
  // when the server gives them, and the bar works without them.
  const filtering = filterBar(state.filters, {
    onApply: (held) => {
      const read = filtersOfBar(held, {locale, currency});
      if (read.error) {
        message(t(read.error, read.examples?.plain), 'error', 8000);
        return;
      }
      applyWithSearch(read.filters);
    },
    onClear: () => applyWithSearch({}),
  });
  // What the page shows is what is applied: a search typed and not yet run
  // goes with the filters, and a box emptied takes the old search off - for
  // "Apply filters" and "Clear filters" alike (the admin check 28.10, F-3,
  // R-254: an empty box over a search still in force said "Nothing matches",
  // and "Bulk edit all found" took that search).
  function applyWithSearch(filters) {
    const search = input.value.trim();
    const searchChanged = search !== state.search;
    state.search = search;
    if (!setFilters(filters) && searchChanged) {
      selected.clear();
      drawSelected();
      load(1);
    }
  }
  filtering.showPrices((value) => moneyEditorValue(value, {locale, currency}));
  api.get('/api/products/filter-values').then(filtering.suggest).catch(() => {});

  // An empty list says why (stage 9, step 5): no products in the mirror yet,
  // or none the search and the filters let through.
  const emptyNote = document.createElement('p');
  emptyNote.className = 'sbe-products-empty';
  emptyNote.hidden = true;

  const wrapper = document.createElement('div');
  root.textContent = '';
  root.append(toolbar, filtering.bar, emptyNote, selectionBar, wrapper);

  // The header of the checkboxes: one that checks or clears the rows of the
  // page, and no moving or widening - the column stays first and narrow
  // (D-096). set_node empties the cell first, the move arrows and the width
  // handle with it.
  let pageBox = null;
  function drawPageBox(cell) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'sbe-page-select';
    box.setAttribute('aria-label', t('products.select_page'));
    box.setAttribute('title', t('products.select_page'));
    box.addEventListener('change', () => {
      for (const row of shownRows) {
        if (box.checked) selected.add(String(row.id));
        else selected.delete(String(row.id));
      }
      drawSelected();
      redrawShown();
    });
    pageBox = box;
    cell.set_node(box);
    drawPageBoxState();
  }
  function drawPageBoxState() {
    if (!pageBox) return;
    const shown = shownRows.map((row) => String(row.id));
    const on = shown.filter((id) => selected.has(id)).length;
    pageBox.checked = shown.length > 0 && on === shown.length;
    pageBox.indeterminate = on > 0 && on < shown.length;
  }


  const table = new Table(wrapper, {
    attributes: {
      class: TABLE_KEY,
      id: 'sbe-products-table',
      'data-per-page': state.perPage,
      'data-records-count': first.total,
      'data-order-by': state.orderBy,
      'data-order': state.order,
    },
    header: headerFor(pageColumns, state).map((column) => (column.key === SELECT_COLUMN.key ? {...column, callback: drawPageBox} : column)),
    footer: footerFor(first.rows.length),
    prefs: bulkAllowed ? pinSelectFirst(prefs) : prefs,
    raw_rows_data: first.rows,
    format_data: (row) => formatRow(row, pageColumns, {onVariants, currency, locale, onAction, selection, canEdit: editField, whyLocked}),
  }, TABLE_KEY);
  listView = editing.view(table, productRowFields);
  editing.followOpen(first.rows);
  // The header stays in sight under the bar while the page scrolls - wide
  // screens only (sticky-head.js).
  const stickyHead = stickHead(table.container, {bar: document.getElementById('sbe-operations-bar')});

  // The top pagination moves to the end of the toolbar and stays there. The
  // plugin's pagination puts its box back into its own wrapper on every draw,
  // so that wrapper becomes the toolbar's right side. Beside the plugin's
  // floated toolbar the box had collapsed and slid under it, and the toolbar
  // took the buttons' clicks (I-083).
  if (table.pagination_1?.container) {
    table.pagination_1.wrapper = toolbarEnd;
    table.pagination_1.append = true;
    toolbarEnd.appendChild(table.pagination_1.container);
  }

  // Only the answer to the latest request is drawn: a slow page must not land
  // on top of the search that came after it.
  let latest = 0;
  async function load(page) {
    const ticket = ++latest;
    table.create_loader(t('common.loading'));
    try {
      const answer = await api.get(listQuery({...state, page}));
      if (ticket !== latest) return;
      state.page = answer.page;
      shownRows = answer.rows;
      foundTotal = answer.total;
      drawSelected();
      drawEmpty();
      table.records_count = answer.total;
      table.set_attribute_value('records-count', answer.total);
      if (table.pagination_1) table.pagination_1.current_page = answer.page - 1;
      if (table.pagination_2) table.pagination_2.current_page = answer.page - 1;
      table.data.footer = footerFor(answer.rows.length);
      table.redraw(answer.rows, true);
      editing.followOpen(answer.rows);
    } catch (error) {
      if (ticket !== latest) return;
      table.delete_loader();
      message(errorText(error), 'error', 5000);
    }
  }

  function runSearch() {
    const value = input.value.trim();
    if (value === state.search) return;
    state.search = value;
    // Checked rows belong to the search they were checked in (D-093).
    selected.clear();
    drawSelected();
    load(1);
  }

  // New filters: like a new search, the checked rows go (D-093); the staff
  // member keeps them, and the list starts again at page 1. False - the same
  // filters, nothing done.
  function setFilters(filters) {
    if (JSON.stringify(filters) === JSON.stringify(state.filters)) return false;
    state.filters = filters;
    selected.clear();
    drawSelected();
    drawFiltersNote();
    api.put(PREFS_PATH, {filters}).catch(() => message(t('products.filters.save_failed'), 'error', 5000));
    load(1);
    return true;
  }
  function drawFiltersNote() {
    const words = filtersText(state.filters, {currency, locale});
    filtersNote.hidden = words === '';
    filtersNote.textContent = words ? t('products.filters.summary', words) : '';
  }
  drawFiltersNote();
  function drawEmpty() {
    emptyNote.hidden = foundTotal !== 0;
    // Our words say why; the table's own "No data" row would say it twice
    // (R-241 a) - products.css hides it while the page is empty.
    root.classList.toggle('sbe-products-is-empty', foundTotal === 0);
    emptyNote.textContent = foundTotal !== 0 ? ''
      : t(state.search !== '' || hasFilters(state.filters) ? 'products.empty_found' : 'products.empty');
  }
  drawEmpty();

  // A new number of rows: the table and both paginations count pages with it,
  // the staff member keeps it, and the list starts again at page 1.
  function setPerPage(value) {
    if (!PER_PAGE_OPTIONS.includes(value) || value === state.perPage) return;
    state.perPage = value;
    table.per_page = value;
    table.set_attribute_value('per-page', value);
    for (const pagination of [table.pagination_1, table.pagination_2]) {
      if (pagination) pagination.per_page = value;
    }
    api.put(PREFS_PATH, {perPage: value}).catch(() => message(t('products.per_page_save_failed'), 'error', 5000));
    load(1);
  }

  // The pagination counts pages from 0, the API from 1.
  table.set_page = (index) => load(index + 1);

  table.data_is_mutated = (operation, data) => {
    switch (operation) {
      case 'edit_cell':
        editing.saveCell(listView, data);
        break;
      case 'move_col_right':
      case 'move_col_left': {
        // The checkboxes stay first (D-096): a move that shifted them is
        // undone before the table redraws, and the saved order never holds them.
        const header = table.data.header;
        const at = header.findIndex((column) => column.key === SELECT_COLUMN.key);
        if (at > 0) header.unshift(...header.splice(at, 1));
        const positions = header.map((column) => column.key).filter((key) => key !== SELECT_COLUMN.key);
        table.set_table_col_positions(positions).catch(() => message(t('products.save_failed'), 'error', 5000));
        break;
      }
      case 'order_col_data':
        state.orderBy = data.key;
        state.order = data.order;
        load(1);
        break;
    }
  };

  // The numbers of the page in the admin's language: 10,035, not 10035 - the
  // one rule for numbers (api.js, formatNumber; D-114).
  function countText(n) {
    return formatNumber(n, locale);
  }
  function drawSelected() {
    const n = selected.size;
    selectionBar.hidden = n === 0;
    bulkAll.hidden = n > 0 || !bulkAllowed;
    selectedCount.textContent = t('products.selected', countText(n));
    bulkAll.querySelector('.sbe-button-label').textContent = t('bulk.open_all', countText(foundTotal));
    // Nothing found - nothing to edit (R-235 c).
    bulkAll.disabled = bulkOffPlan || foundTotal === 0;
    drawPageBoxState();
  }
  function redrawShown() {
    table.redraw(shownRows, true);
    editing.followOpen(shownRows);
  }
  drawSelected();
  clearSelection.addEventListener('click', () => {
    selected.clear();
    drawSelected();
    redrawShown();
  });
  const openBulk = () => openBulkEdit({
    selectedIds: [...selected], search: state.search, total: foundTotal, currency, locale,
    // The filters go with the selection of either kind (R-213 b).
    filters: state.filters,
    filtersText: filtersText(state.filters, {currency, locale}),
    formatMoney: (value) => formatPrice(value, currency, {locale}),
    // What the page was told the person may do: to preview only, or more.
    access: allowed,
    // The operation took the checked rows: the next one starts from none, or
    // its selection would meet this one's and be refused (D-098 item 4). The
    // page is asked again: its rows in the operation come with their waiting
    // values, followed like any open edit until they are written (step 4).
    onStarted: () => {
      selected.clear();
      drawSelected();
      load(state.page);
    },
  });
  bulkAll.addEventListener('click', openBulk);
  bulkSelected.addEventListener('click', openBulk);
  // Off the shop's plan, or a lab's tool switched off (stage 7, step 5; R-63,
  // foundations §1.4): the buttons stay, greyed, with why - on which plans the
  // tool is - and the way to the page of plans.
  const planRefused = bulkAllowed ? planRefusalText(allowed, 'catalog.bulk.edit', 'read') : null;
  if (planRefused) {
    bulkOffPlan = true;
    bulkAll.disabled = true;
    bulkSelected.disabled = true;
    const why = document.createElement('span');
    why.className = 'sbe-plan-refusal';
    const words = document.createElement('span');
    words.textContent = planRefused;
    why.appendChild(words);
    // Beside the button it explains, not at the end of the toolbar.
    bulkAll.after(why);
    pointsState().then((points) => {
      const button = plansButton(points, {className: 'botoscope-btn sbe-secondary sbe-points-plans'});
      if (button) why.appendChild(button);
    });
  }

  // An operation over while the page is open (stage 5, step 4): the page is
  // asked again, so the rows show what it wrote. Not under the person's typing
  // - a cell or the search - but once they leave the field.
  let reloadWhenFree = false;
  const typing = () => {
    const focused = root.ownerDocument?.activeElement ?? null;
    return Boolean(focused && root.contains(focused)
      && (['INPUT', 'TEXTAREA', 'SELECT'].includes(focused.tagName) || focused.isContentEditable === true));
  };
  // Not under a pressed button either: its click would be lost (pressGuard).
  const reloadSoon = pressGuard(root, () => load(state.page));
  root.ownerDocument?.addEventListener(OPERATION_OVER_EVENT, () => {
    // A page taken out of the document has nothing to show.
    if (!root.ownerDocument.body?.contains(root)) return;
    if (typing()) reloadWhenFree = true;
    else reloadSoon();
  });
  root.addEventListener('focusout', () => {
    if (!reloadWhenFree) return;
    // Where the focus went is known only after the event.
    setTimeout(() => {
      if (typing()) return;
      reloadWhenFree = false;
      load(state.page);
    }, 0);
  });

  root.dataset.state = 'ready';
  return {table, state, load, editing, selected, stickyHead};
}

const root = globalThis.document?.getElementById?.('sbe-products');
if (root) initProductsPage(root);
