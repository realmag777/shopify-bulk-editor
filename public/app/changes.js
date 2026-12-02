// The edits of the product page (stage 3, step 4; PLAN, stage 3, tasks 4 and
// 5): what an edited cell sends, what a cell shows while its edit is under way,
// the ways out of a conflict or a failure, and the poll. Since step 5 also how
// a price is typed and shown in the editor: in the admin's language (D-068).
//
// The server holds the truth. The list brings, per row, each field's latest
// open change (`edits`, I-087); an edit made here comes back from the edit API
// the same way; and the poll - GET /api/changes/status every two seconds while
// any tracked edit is pending or sending - brings the rest. Nothing here
// decides an edit's fate; it only shows it.
//
// Pure functions first, with no DOM: tests run them in Node
// (tests/changes-page.test.js).

import {api, t, ApiError, refusalText} from './api.js';

export const POLL_MS = 2000;
export const STATUS_IDS_MAX = 100;

// A timer that does not hold a process open where there is one to hold -
// Node, under the tests; a browser has no such thing and ignores it.
export function later(fn, ms) {
  const handle = setTimeout(fn, ms);
  handle?.unref?.();
  return handle;
}

const ACTIVE = new Set(['pending', 'sending']);

export const isActive = (change) => Boolean(change) && ACTIVE.has(change.status);

// ─── Which edit a cell makes ──────────────────────────────────────────────────

// {entity, entityId, field} for a cell of a product row, or null when the cell
// is not edited. The title is the product's; the price is edited as the
// variant's, and only for a product with one variant whose variant the mirror
// holds (variant_id, I-087): a range belongs to several.
// The product's own fields edited in place: the title since stage 3; the
// status, the vendor and the type since stage 9 (step 1b). The tags are not:
// the table has no column of them yet (R-222) - mass operations edit them.
export const PRODUCT_CELL_FIELDS = Object.freeze(['title', 'status', 'vendor', 'product_type']);

export function productCellTarget(key, row) {
  if (PRODUCT_CELL_FIELDS.includes(key)) return {entity: 'product', entityId: Number(row.id), field: key};
  if (key === 'price' && Number(row.variants_count) === 1 && row.variant_id !== null && row.variant_id !== undefined) {
    return {entity: 'variant', entityId: Number(row.variant_id), field: 'price'};
  }
  return null;
}

// The same for a row of the variants sidebar: its price.
export function variantCellTarget(key, variant) {
  return key === 'price' ? {entity: 'variant', entityId: Number(variant.id), field: 'price'} : null;
}

// ─── What a cell shows ────────────────────────────────────────────────────────

// An edit's state for its icon: pending, sending, applied, failed, conflict,
// replaced - or null for no icon. "Replaced" is shown to the staff member
// whose edit a newer one closed (D-064, item 3), for as long as the page runs.
export function editState(edit) {
  if (!edit) return null;
  if (edit.replacedMine) return 'replaced';
  if (['pending', 'sending', 'applied', 'failed', 'conflict'].includes(edit.status)) return edit.status;
  return null;
}

// The value an edit goes on from - what the editor opens with and what is sent
// as seen: an edit's own while it is on its way or through - pending, sending,
// applied, or the newer edit that replaced one made here - and otherwise the
// mirror's. A conflict and a failure show what Shopify holds.
export function shownValue(mirrorValue, edit) {
  const state = editState(edit);
  if (state === 'pending' || state === 'sending' || state === 'applied' || state === 'replaced') {
    return editValue(edit, mirrorValue);
  }
  return mirrorValue;
}

// An edit's own value: null is a value too - a type or tags emptied (stage 9,
// R-221) - so only an edit that names none leaves the mirror's.
const editValue = (edit, mirrorValue) => (edit.newValue === undefined ? mirrorValue : edit.newValue);

// The value a cell shows as the value (the message of 07.10, 12:57): what
// Shopify holds - the mirror's until an edit is written, the edit's own once
// it is (applied). An edit that waits is said beside it (waitingValue), never
// shown as if it were written. By the edit's own status: one marked replaced
// carries the newer edit's (applyChanges).
export function currentValue(mirrorValue, edit) {
  return edit?.status === 'applied' ? editValue(edit, mirrorValue) : mirrorValue;
}

// What an edit waits to write, beside the current value - pending or being
// sent - or null when none waits. An emptied value waits as '' (R-221).
export function waitingValue(edit) {
  if (edit?.status !== 'pending' && edit?.status !== 'sending') return null;
  return edit.newValue ?? '';
}

// ─── A price in the admin's language (D-068, item 1; D-069) ───────────────────
//
// A price is typed, and opens in the editor, the way the admin's language
// writes numbers - shopify.config.locale, the language prices are shown in
// (D-061): 1,234.56 in en, 1.234,56 in de, 1 234,56 in fr. The separators are
// Intl's for that language. A price is taken only in that shape: digits, the
// thousands separator where the language puts it or nowhere, one decimal
// separator. Anything else - "12,50" in en, "12.50" in de, a currency sign - is
// refused with an example, never guessed: "1,234" is a thousand and more in en
// and one and a bit in de, and a wrong guess is a price a thousand times off.
// All of it on strings; a price never goes through a float.

// Latin digits whatever the language's own: they are what the editor takes.
function numberFormat(locale) {
  const options = {numberingSystem: 'latn', useGrouping: 'always'};
  try {
    return new Intl.NumberFormat(locale, options);
  } catch {
    return new Intl.NumberFormat(undefined, options);
  }
}

// Spaces people type for the thin and no-break ones a language groups with
// (fr: U+202F, pl and sv: U+00A0), and the apostrophes for de-CH's.
const SPACES = /[\u0020\u00A0\u2007\u2009\u202F]/g;
const APOSTROPHES = /['\u2019]/g;
const MINUS = /^[-\u2212]/;

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function numberSeparators(locale) {
  const parts = numberFormat(locale).formatToParts(1234567.5);
  return {
    group: parts.find((part) => part.type === 'group')?.value ?? ',',
    decimal: parts.find((part) => part.type === 'decimal')?.value ?? '.',
  };
}

// Digits after the point the shop's currency uses: 2 for USD, 0 for JPY, 3 for
// KWD; 2 while the shop has no currency, as formatMoney shows it.
export function currencyDigits(currency) {
  if (!currency) return 2;
  try {
    return new Intl.NumberFormat('en', {style: 'currency', currency}).resolvedOptions().minimumFractionDigits;
  } catch {
    return 2;
  }
}

// How to type a price here, for the refusal: with thousands and without, with
// the currency's number of decimals - 1,234.56 or 1234.56; 1.234,567 or
// 1234,567 for KWD in de; 1,234 or 1234 for JPY.
export function moneyExamples({locale, currency} = {}) {
  const {decimal} = numberSeparators(locale);
  const digits = currencyDigits(currency);
  const tail = digits > 0 ? `${decimal}${'5678'.slice(0, digits)}` : '';
  return {grouped: `${numberFormat(locale).format(1234n)}${tail}`, plain: `1234${tail}`};
}

// A typed price as the decimal string the edit API takes: {ok: true, value},
// or {ok: false, examples}. An empty field is let through - the edit API says
// a price is required - and so is a minus sign, for the API to say a price is
// not below zero. How many decimals the currency allows is the API's to say.
export function parseMoneyInput(text, {locale, currency} = {}) {
  let input = String(text ?? '').trim();
  if (input === '') return {ok: true, value: ''};
  const refused = {ok: false, examples: moneyExamples({locale, currency})};

  let sign = '';
  if (MINUS.test(input)) {
    sign = '-';
    input = input.slice(1);
  }
  const {group, decimal} = numberSeparators(locale);
  if (group.replace(SPACES, '') === '') input = input.replace(SPACES, group);
  if (group.replace(APOSTROPHES, '') === '') input = input.replace(APOSTROPHES, group);

  const shape = new RegExp(`^(\\d+(?:${escapeRegExp(group)}\\d+)*)(?:${escapeRegExp(decimal)}(\\d+))?$`);
  const match = shape.exec(input);
  if (!match) return refused;
  const [, whole, fraction] = match;
  const digits = whole.split(group).join('');
  // Thousands where the language puts them - 1,234,567, or 12,34,567 in hi -
  // not anywhere: "12,50" in en is not twelve hundred and fifty.
  if (whole !== digits && numberFormat(locale).format(BigInt(digits)) !== whole) return refused;
  return {ok: true, value: `${sign}${digits}${fraction === undefined ? '' : `.${fraction}`}`};
}

// The price the editor opens with, from the mirror's or an edit's decimal: the
// language's decimal separator and no thousands, which parseMoneyInput reads
// back to the same value; the currency's number of decimals, more only when
// the price has them. 1234.5000 is 1234.50 in en, 1234,50 in de, 1234 in JPY.
export function moneyEditorValue(value, {locale, currency} = {}) {
  if (value === null || value === undefined || value === '') return '';
  const text = String(value).trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) return text;
  const [, sign, whole, fraction = ''] = match;
  const kept = fraction.replace(/0+$/, '').padEnd(currencyDigits(currency), '0');
  return kept === '' ? `${sign}${whole}` : `${sign}${whole}${numberSeparators(locale).decimal}${kept}`;
}

// A decimal string in one spelling - no leading zeros, no trailing ones after
// the point, no minus on zero - or null for what is not one. Two prices are
// the same when their spellings are: "12.5" is the "12.50" the editor showed.
export function canonicalDecimal(value) {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const whole = match[2].replace(/^0+(?=\d)/, '');
  const fraction = (match[3] ?? '').replace(/0+$/, '');
  const body = fraction ? `${whole}.${fraction}` : whole;
  return body === '0' ? '0' : `${match[1]}${body}`;
}

export function sameMoney(left, right) {
  const canonical = canonicalDecimal(left);
  return canonical !== null && canonical === canonicalDecimal(right);
}

// ─── Words ────────────────────────────────────────────────────────────────────

export function stateText(state) {
  return state ? t(`changes.state.${state}`) : '';
}

// What the staff member reads when an edit is refused - never the request
// itself (D-037); an extension's refusal in its own words (I-087).
export function saveErrorText(error) {
  if (!(error instanceof ApiError)) return t('changes.errors.save_failed');
  // The one check of access refused (stage 6, step 3).
  const refused = refusalText(error);
  if (refused) return refused;
  const body = error.body ?? {};
  if (error.status === 400 && body.error === 'invalid_value' && body.reason) {
    const text = t(`changes.reasons.${body.reason}`);
    return text === `changes.reasons.${body.reason}` ? t('changes.errors.save_failed') : text;
  }
  if (error.status === 404) return t('changes.errors.not_found');
  if (error.status === 422) {
    if (typeof body.message === 'string' && body.message.trim() !== '') return body.message;
    if (body.reason) {
      const text = t(`changes.reasons.${body.reason}`);
      if (text !== `changes.reasons.${body.reason}`) return text;
    }
    return t('changes.errors.refused');
  }
  if (error.status === 401) return t('errors.session_expired');
  // The shop has not the points for it (stage 7, step 3; D-124 item 5; R-63).
  if (error.status === 409 && body.error === 'not_enough_points') return notEnoughText(body);
  return t('changes.errors.save_failed');
}

// Not enough points for an edit, "Use" or "Retry" (R-63): how many it needs
// and the shop has; more come on Home.
export function notEnoughText(body) {
  return t('changes.errors.not_enough_points', body?.needed ?? '?', body?.available ?? '?');
}

export function resolveErrorText(error) {
  const refused = refusalText(error);
  if (refused) return refused;
  if (error instanceof ApiError && error.status === 409 && error.body?.error === 'not_enough_points') return notEnoughText(error.body);
  if (error instanceof ApiError && error.status === 409 && ['not_resolvable', 'superseded'].includes(error.body?.error)) {
    return t(`changes.errors.${error.body.error}`);
  }
  if (error instanceof ApiError && (error.status === 422 || error.status === 400)) return saveErrorText(error);
  if (error instanceof ApiError && error.status === 404) return t('changes.errors.not_found');
  return t('changes.errors.resolve_failed');
}

// ─── Talking to the edit API ──────────────────────────────────────────────────

export const saveEdit = ({entity, entityId, field, oldValue, newValue}, client = api) =>
  client.post('/api/changes', {entity, entityId, field, oldValue, newValue});

// The ways out of an edit that ended without reaching Shopify (I-087, I-088):
// a conflict - take_shopify, overwrite; a failure - dismiss, retry.
export const RESOLVE_ACTIONS = Object.freeze({
  conflict: ['take_shopify', 'overwrite'],
  failed: ['retry', 'dismiss'],
});

export const resolveEdit = (id, action, client = api) =>
  client.post(`/api/changes/${encodeURIComponent(id)}/resolve`, {action});

// The way out that leaves Shopify's value as it is - taking it in a conflict,
// letting a failed edit go - is the panel's main button; the other is the
// outlined one (D-074).
export const keepsShopifyValue = (action) => action === 'take_shopify' || action === 'dismiss';

// A conflict's two ways out are named by the value each leaves - "Keep
// $155.00", "Use $144.00" - written as the cell writes it, so the staff member
// sees what they choose without reading the line above again (D-074). A
// failure's keep their words. The words are the strings' (changes.keep_value,
// changes.use_value); t() puts the value in with a function, so a value with
// "$&" in it stays what it is.
export function actionText(action, edit, format = (value) => String(value ?? '')) {
  if (action === 'take_shopify') return t('changes.keep_value', format(edit.remoteValue));
  if (action === 'overwrite') return t('changes.use_value', format(edit.newValue));
  return t(`changes.${action}`);
}

// ─── The poll ─────────────────────────────────────────────────────────────────

// Follows edits until they end. Every `every` ms, while any of them is pending
// or sending, one request per hundred ids; each answer goes to onChanges. An
// edit a newer one replaced is followed by the newer one. Three failures in a
// row stop the poll and say so once: the page is out of touch, not broken.
export function createTracker({
  onChanges,
  onLost = () => {},
  client = api,
  every = POLL_MS,
  schedule = later,
  cancel = (handle) => clearTimeout(handle),
}) {
  const known = new Map();
  let timer = null;
  let failures = 0;

  const waiting = () => [...known.values()].filter(isActive).map((change) => change.id);

  function plan() {
    if (timer === null && waiting().length > 0) timer = schedule(tick, every);
  }

  async function tick() {
    timer = null;
    const ids = waiting();
    if (ids.length === 0) return;
    try {
      const answers = [];
      for (let i = 0; i < ids.length; i += STATUS_IDS_MAX) {
        const {changes} = await client.get(`/api/changes/status?ids=${ids.slice(i, i + STATUS_IDS_MAX).join(',')}`);
        answers.push(...changes);
      }
      failures = 0;
      for (const change of answers) {
        known.set(change.id, change);
        // Replaced: follow the edit that replaced it.
        if (change.status === 'discarded' && change.replacedBy && !known.has(change.replacedBy)) {
          known.set(change.replacedBy, {id: change.replacedBy, status: 'pending'});
        }
      }
      if (answers.length > 0) onChanges(answers);
    } catch {
      failures += 1;
      if (failures >= 3) {
        onLost();
        return;
      }
    }
    plan();
  }

  return {
    // Starts following an edit - one made here, or an open one the list brought.
    track(change) {
      if (!change?.id) return;
      known.set(change.id, change);
      plan();
    },
    stop() {
      if (timer !== null) cancel(timer);
      timer = null;
      known.clear();
    },
    get polling() {
      return timer !== null;
    },
    known,
  };
}

// ─── The rows ─────────────────────────────────────────────────────────────────

// Puts what the poll brought into rows of a table. `fieldsOf(row)` names the
// row's edited fields with their target: {field: {entity, entityId}}. A change
// lands on the row whose field it edits; one that replaced an edit made here
// carries the mark on (replacedMine). An edit closed with Shopify's value
// taken leaves that value in the row - the mirror's own may not have it yet.
// Returns whether any row changed.
export function applyChanges(rows, changes, fieldsOf) {
  let touched = false;
  for (const change of changes) {
    for (const row of rows) {
      for (const [field, target] of Object.entries(fieldsOf(row))) {
        if (target.entity !== change.entity || Number(target.entityId) !== Number(change.entityId) || field !== change.field) continue;
        const current = row.edits?.[field] ?? null;
        // Only a change as new as the one shown, or the one that replaced it.
        if (current && Number(change.id) < Number(current.id)) continue;
        row.edits = {...(row.edits ?? {})};
        if (current && change.id === current.id && change.status === 'discarded' && change.replacedBy) {
          // Replaced: the mark, and the value shown until the newer one is known.
          row.edits[field] = {...change, replacedMine: true, newValue: current.newValue};
        } else if (change.status === 'discarded') {
          if (!change.replacedBy && change.remoteValue !== null && change.remoteValue !== undefined) row[field] = change.remoteValue;
          delete row.edits[field];
        } else if (current?.replacedMine) {
          // The newer edit, and whatever becomes of it: the mark stays.
          row.edits[field] = {...change, replacedMine: true};
        } else {
          row.edits[field] = change;
        }
        touched = true;
      }
    }
  }
  return touched;
}
