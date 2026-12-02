// The panel of a mass operation (stage 5, step 2; D-093, D-095): what to
// change, on which products, the preview - the totals and the items page by
// page - and the confirmation by the number of products that change.
//
// It talks to /api/operations only. The preview freezes the selection into
// the person's draft on the server; the panel never holds the items, it pages
// through them. Every value from the shop - a title, a price - goes into the
// page as text (textContent), never as markup (D-057, CLAUDE.md); the panel
// builds its nodes itself and passes Helper.create_element nothing.
//
// The helpers that turn the form into a request and an answer into words take
// and give plain values, so tests run them in Node (tests/bulk-edit-page.test.js).
// The preview itself - the totals, the items, the confirmation - is shared with
// the rollback of an operation (stage 5, step 6): public/app/operation-preview.js.

import {api, t, formatNumber, toolAccess} from './api.js';
import Sidebar from '../ui/lib/sidebar.js';
import {refreshOperations} from './operations.js';
import {parseMoneyInput} from './changes.js';
import {node, statusLine, showPreview, operationErrorText, applyWords, awaitBuilt, buildingText} from './operation-preview.js';

// The words of an answer, where the panel's tests have always taken them.
export {ITEMS_PER_PAGE, durationText, estimateText, warningTexts, outcomeText, operationErrorText} from './operation-preview.js';

// The fields a mass operation writes and their actions - the registry's
// bulk_ops of its editable fields: title and price at stage 5; status, vendor
// and type at stage 9 (no "Clear" for the vendor: Shopify puts the store's
// name instead, S-95). The server checks them again.
export const BULK_FIELDS = Object.freeze({
  title: Object.freeze(['set', 'prepend', 'append', 'replace']),
  price: Object.freeze(['set', 'increase_percent', 'decrease_percent', 'increase_fixed', 'decrease_fixed', 'round']),
  status: Object.freeze(['set']),
  vendor: Object.freeze(['set', 'replace']),
  product_type: Object.freeze(['set', 'clear', 'replace']),
  // Step 3: tags added, removed, or the list replaced.
  tags: Object.freeze(['add', 'remove', 'set']),
  // Step 2b: the compare-at price - as a price, and emptied, or set from the
  // price raised by a percent.
  compare_at_price: Object.freeze(['set', 'clear', 'from_price', 'increase_percent', 'decrease_percent', 'increase_fixed', 'decrease_fixed', 'round']),
  // Step 2: the variant's SKU and barcode - texts that may be emptied.
  sku: Object.freeze(['set', 'clear', 'replace']),
  barcode: Object.freeze(['set', 'clear', 'replace']),
});
// The fields whose values the preview writes as money, in the shop's currency.
const MONEY_FIELDS = new Set(['price', 'compare_at_price']);
// Text fields: a value, a text before or after, a find and its replacement.
const TEXT_FIELDS = new Set(['title', 'vendor', 'product_type', 'sku', 'barcode']);
// One of its values (fields.json `options`), as Shopify spells them.
export const STATUS_VALUES = Object.freeze(['ACTIVE', 'UNLISTED', 'DRAFT', 'ARCHIVED']);
// A status as the table writes it: "Unlisted", not UNLISTED.
export const statusWords = (value) => (value ? t(`products.status.${String(value).toLowerCase()}`) : '');

// The rules of rounding, all up (D-095); which of them a currency has.
export const ENDINGS = Object.freeze(['.09', '.19', '.29', '.39', '.49', '.59', '.69', '.79', '.89', '.99']);
export const ROUND_RULES = Object.freeze(['up_1', 'up_0.05', 'up_0.10', ...ENDINGS]);

export function currencyDigits(currency) {
  if (!currency) return 2;
  try {
    return new Intl.NumberFormat('en', {style: 'currency', currency}).resolvedOptions().maximumFractionDigits;
  } catch {
    return 2;
  }
}

export function roundingsFor(digits) {
  if (digits === 0) return [];
  if (digits === 1) return ['up_1', 'up_0.10'];
  return [...ROUND_RULES];
}

// The words of a rule: t() splits its key at the dots, so a rule is not a key.
export function ruleText(rule) {
  if (rule === 'up_1') return t('bulk.rule.up_1');
  if (rule === 'up_0.05') return t('bulk.rule.up_005');
  if (rule === 'up_0.10') return t('bulk.rule.up_010');
  return t('bulk.rule.ending', rule);
}

const ROUNDABLE = new Set(['increase_percent', 'decrease_percent', 'increase_fixed', 'decrease_fixed', 'from_price']);

// The request of a preview from what the form holds: {body} or {error} - the
// key of the words for what is missing. `values` are the inputs as typed.
export function previewRequest({scope, selectedIds = [], search = '', filters = {}, field, action, values = {}, locale, currency}) {
  if (!Object.hasOwn(BULK_FIELDS, field) || !BULK_FIELDS[field].includes(action)) return {error: 'bulk.error.choose_action'};
  let selection;
  if (scope === 'checked') {
    if (selectedIds.length === 0) return {error: 'bulk.error.nothing_checked'};
    selection = {kind: 'ids', ids: [...selectedIds]};
  } else {
    selection = {kind: 'search', search};
  }
  // The table's filters, with either kind (stage 9, step 4; R-213 b): they
  // find a search's products, and on a variant's field they narrow the
  // variants of checked rows too.
  if (filters && Object.keys(filters).length > 0) selection.filters = filters;

  const decimal = (text) => {
    const parsed = parseMoneyInput(text, {locale, currency});
    return parsed.ok && parsed.value !== '' && !parsed.value.startsWith('-') ? parsed.value : null;
  };
  const params = {};
  if (field === 'status') {
    if (!STATUS_VALUES.includes(values.value)) return {error: 'bulk.error.choose_status'};
    params.value = values.value;
  } else if (field === 'tags') {
    // Replacing with nothing empties the list; adding or removing nothing is
    // no action.
    const tags = String(values.tags ?? '');
    if (action !== 'set' && tags.split(',').every((tag) => tag.trim() === '')) return {error: 'bulk.error.tags'};
    params.tags = tags;
  } else if (TEXT_FIELDS.has(field)) {
    if (action === 'set') params.value = String(values.value ?? '');
    if (action === 'prepend' || action === 'append') params.text = String(values.text ?? '');
    if (action === 'replace') {
      params.find = String(values.find ?? '');
      params.with = String(values.with ?? '');
    }
  } else if (action === 'clear') {
    // The compare-at price emptied (stage 9, step 2b): nothing to ask.
  } else if (action === 'round') {
    if (!values.round) return {error: 'bulk.error.choose_rule'};
    params.round = values.round;
  } else {
    const key = action.endsWith('_percent') || action === 'from_price' ? 'percent' : 'amount';
    const number = decimal(values[key]);
    if (number === null) return {error: key === 'percent' ? 'bulk.error.percent' : 'bulk.error.amount'};
    params[key] = number;
    if (ROUNDABLE.has(action) && values.rounding) {
      if (!values.round) return {error: 'bulk.error.choose_rule'};
      params.round = values.round;
    }
  }
  return {body: {field, action, params, selection}};
}

// ─── The panel ───────────────────────────────────────────────────────────────

function labelled(text, control) {
  const label = node('label', {className: 'sbe-bulk-field'});
  label.append(node('span', {text}), control);
  return label;
}

function selectOf(options, value = null) {
  const select = node('select');
  for (const [key, text] of options) {
    const option = node('option', {text, attributes: {value: key}});
    select.appendChild(option);
  }
  // Set, not left to the first option: what the panel reads is what it set.
  select.value = value ?? options[0]?.[0] ?? '';
  return select;
}

// Opens the panel. `selectedIds` - the rows checked in the table; `search`,
// `filters` and `total` - the table's search, its filters and how many
// products they find; `filtersText` - the filters in words; `formatMoney` -
// how the table writes a price, so the preview writes them the same way;
// `onStarted` - what the page does once a confirmation started an operation;
// `access` - toolAccess()'s answer: who may only preview gets no confirmation
// (D-120). A test gives its own.
export function openBulkEdit({selectedIds = [], search = '', filters = {}, filtersText = '', total = 0, currency = null, locale = undefined, formatMoney = null, onStarted = null, access = toolAccess()} = {}) {
  const sidebar = new Sidebar('products-bulk', 'bulk', t('bulk.title'), globalThis.matchMedia?.('(max-width: 768px)')?.matches ? '100%' : '60%');
  const root = node('div', {className: 'sbe-bulk'});
  // The sidebar opens saying "Loading"; the panel is drawn at once.
  sidebar.clear();
  sidebar.content_container.appendChild(root);
  const rules = roundingsFor(currencyDigits(currency));
  // The one rule for numbers (api.js, formatNumber; D-114).
  const count = (n) => formatNumber(n, locale);

  // Which products.
  const scope = node('fieldset', {className: 'sbe-bulk-scope'});
  scope.appendChild(node('legend', {text: t('bulk.scope')}));
  const scopeRadio = (value, text, disabled) => {
    const input = node('input', {attributes: {type: 'radio', name: 'sbe-bulk-scope', value}});
    input.disabled = disabled;
    const label = node('label');
    label.append(input, node('span', {text}));
    scope.appendChild(label);
    return input;
  };
  const checkedRadio = scopeRadio('checked', t('bulk.scope_checked', count(selectedIds.length)), selectedIds.length === 0);
  const foundWords = search ? t('bulk.scope_found_search', count(total), search)
    : filtersText ? t('bulk.scope_found_filtered', count(total)) : t('bulk.scope_found_all', count(total));
  const foundRadio = scopeRadio('found', foundWords, total === 0);
  (selectedIds.length > 0 ? checkedRadio : foundRadio).checked = true;
  // The filters said where the products are chosen (R-213 e).
  if (filtersText) scope.appendChild(node('p', {className: 'sbe-bulk-filters', text: t('bulk.scope_filters', filtersText)}));

  // What to change.
  const fieldSelect = selectOf(Object.keys(BULK_FIELDS).map((key) => [key, t(`bulk.field.${key}`)]));
  const actionSelect = node('select');
  const params = node('div', {className: 'sbe-bulk-params'});
  const inputs = {};

  function drawActions() {
    actionSelect.textContent = '';
    const actions = BULK_FIELDS[fieldSelect.value].filter((action) => action !== 'round' || rules.length > 0);
    for (const action of actions) {
      // The tags have their own words: "Replace all with", not "Set to".
      const words = fieldSelect.value === 'tags' ? t(`bulk.action_tags.${action}`) : t(`bulk.action.${action}`);
      actionSelect.appendChild(node('option', {text: words, attributes: {value: action}}));
    }
    actionSelect.value = actions[0];
    drawParamsAnew();
  }

  function drawParams() {
    params.textContent = '';
    for (const key of Object.keys(inputs)) delete inputs[key];
    const text = (key, words) => {
      inputs[key] = node('input', {attributes: {type: 'text', maxlength: '255'}});
      params.appendChild(labelled(words, inputs[key]));
    };
    const field = fieldSelect.value;
    const action = actionSelect.value;
    // "New title", "New status"... - the field's own words for its value.
    const valueWords = field === 'title' ? t('bulk.param.value') : t(`bulk.param.value_${field}`);
    if (field === 'status') {
      inputs.value = selectOf([['', t('bulk.param.choose_status')], ...STATUS_VALUES.map((value) => [value, statusWords(value)])]);
      params.appendChild(labelled(valueWords, inputs.value));
      return;
    }
    if (field === 'tags') {
      inputs.tags = node('input', {attributes: {type: 'text'}});
      params.appendChild(labelled(t('bulk.param.tags'), inputs.tags));
      return;
    }
    if (TEXT_FIELDS.has(field)) {
      if (action === 'set') text('value', valueWords);
      if (action === 'prepend' || action === 'append') text('text', t('bulk.param.text'));
      if (action === 'replace') {
        text('find', t('bulk.param.find'));
        text('with', t('bulk.param.with'));
      }
      return;
    }
    const ruleSelect = () => selectOf([['', t('bulk.param.choose_rule')], ...rules.map((rule) => [rule, ruleText(rule)])]);
    if (action === 'clear') return;
    if (action === 'round') {
      inputs.round = ruleSelect();
      params.appendChild(labelled(t('bulk.param.rule'), inputs.round));
      return;
    }
    if (action.endsWith('_percent') || action === 'from_price') text('percent', t('bulk.param.percent'));
    else text('amount', t('bulk.param.amount'));
    if (ROUNDABLE.has(action) && rules.length > 0) {
      // A rule only when the person ticks it (D-095): without it nothing is
      // rounded but the currency's own cents.
      inputs.rounding = node('input', {attributes: {type: 'checkbox'}});
      inputs.round = ruleSelect();
      inputs.round.disabled = true;
      inputs.rounding.addEventListener('change', () => {
        inputs.round.disabled = !inputs.rounding.checked;
      });
      const rounding = node('label', {className: 'sbe-bulk-rounding'});
      rounding.append(inputs.rounding, node('span', {text: t('bulk.param.rounding')}), inputs.round);
      params.appendChild(rounding);
    }
  }

  const previewButton = node('button', {className: 'botoscope-btn sbe-primary', text: t('bulk.preview'), attributes: {type: 'button'}});
  const previewStatus = statusLine();
  const result = node('div', {className: 'sbe-bulk-result'});
  // A preview - and its confirmation - is of the form as it was asked: any
  // change of the form takes it away, and an answer to an older request is
  // not drawn. Else the field changed to Tags would still offer to confirm
  // the status previewed before it (the admin check 28.10, F-1).
  let asked = 0;
  function forgetPreview() {
    asked += 1;
    result.textContent = '';
    previewStatus.clear();
  }
  function drawParamsAnew() {
    drawParams();
    forgetPreview();
    for (const input of Object.values(inputs)) {
      input.addEventListener('input', forgetPreview);
      input.addEventListener('change', forgetPreview);
    }
  }

  fieldSelect.addEventListener('change', drawActions);
  actionSelect.addEventListener('change', drawParamsAnew);
  checkedRadio.addEventListener('change', forgetPreview);
  foundRadio.addEventListener('change', forgetPreview);
  drawActions();
  root.append(scope, labelled(t('bulk.field_label'), fieldSelect), labelled(t('bulk.action_label'), actionSelect), params, previewButton, previewStatus.line, result);

  previewButton.addEventListener('click', async () => {
    const values = {};
    for (const [key, input] of Object.entries(inputs)) values[key] = input.type === 'checkbox' ? input.checked : input.value;
    // The values are written for the field previewed, whatever is picked later.
    const format = MONEY_FIELDS.has(fieldSelect.value) && formatMoney ? formatMoney
      : fieldSelect.value === 'status' ? statusWords : (value) => value;
    const request = previewRequest({
      scope: checkedRadio.checked ? 'checked' : 'found',
      selectedIds,
      search,
      filters,
      field: fieldSelect.value,
      action: actionSelect.value,
      values,
      locale,
      currency,
    });
    forgetPreview();
    const mine = asked;
    if (request.error) {
      previewStatus.say(t(request.error));
      return;
    }
    previewButton.disabled = true;
    result.textContent = t('common.loading');
    try {
      // A large preview is built in the background (D-128): the line says how
      // far it has got until the draft is ready. A change of the form or the
      // panel closed stops the wait.
      const current = () => mine === asked && root.isConnected !== false;
      const answer = await awaitBuilt(await api.post('/api/operations/preview', request.body), {
        poll: (id) => api.get(`/api/operations/drafts/${encodeURIComponent(id)}`),
        onProgress: (progress) => {
          result.textContent = '';
          result.appendChild(node('p', {className: 'sbe-bulk-building', text: buildingText(progress)}));
        },
        current,
      });
      const allowed = await access;
      if (!answer || mine !== asked) return;
      showPreview(result, answer, {
        format,
        canApply: applyWords(allowed, 'catalog.bulk.edit', answer.draft?.field ?? request.body.field),
        onOperation: (operation) => {
          // The operation is in the bar now, on every page (D-097): the panel
          // steps aside, and the bar is asked at once.
          sidebar.close();
          refreshOperations();
          onStarted?.(operation);
        },
      });
    } catch (error) {
      if (mine !== asked) return;
      result.textContent = '';
      previewStatus.say(operationErrorText(error));
    } finally {
      previewButton.disabled = false;
    }
  });

  return sidebar;
}
