// The actions of a mass operation on one value (stage 5, step 2): what
// `bulk_ops` of the field registry names, for the fields a mass operation
// may write - the editable ones: title and price at stage 5; status, vendor
// and type at stage 9.
//
// checkAction looks at the parameters once, for the whole operation, and
// hands them back in one form. applyAction makes one new value out of one old
// value. The new value then meets the same checks as a typed one
// (validate.js) and the change.value filter - preview.js does that - so an
// action is never a way around them.
//
// A refusal is a word, never the value (D-037).

import {currencyDigits, tagList, tagsText} from '../fields/validate.js';
import {parseDecimal, toMinor, fromMinor, applyPercent, applyRounding, roundingsFor} from './money.js';

// A text parameter fits a title: 255 characters (S-53).
export const TEXT_MAX = 255;
// "+1000%" is past any price list; a larger number is a typing mistake. The
// same bound down: past 100% a price goes below zero, and the preview shows
// each such row as invalid rather than refusing the whole action (D-096).
export const PERCENT_MAX = 1000;
const PERCENT_DIGITS = 4;

// The actions this code knows, by the type of the field.
export const ACTIONS = Object.freeze({
  // `clear` - an empty text, where the field may be empty (stage 9: the type,
  // not the vendor - S-95).
  string: Object.freeze(['set', 'clear', 'prepend', 'append', 'replace']),
  // `clear` and `from_price` (stage 9, step 2b): the compare-at price emptied,
  // or set from the variant's price raised by a percent.
  money: Object.freeze(['set', 'clear', 'from_price', 'increase_percent', 'decrease_percent', 'increase_fixed', 'decrease_fixed', 'round']),
  // One of the field's values (stage 9: the status).
  enum: Object.freeze(['set']),
  // Tags (stage 9, step 3): added to the product's, taken from them, or the
  // whole list replaced - written as the whole list (productUpdate).
  tags: Object.freeze(['add', 'remove', 'set']),
});

// "a, b" as typed: the tags, as Shopify will keep them. Adding or removing
// nothing is no action; replacing with nothing empties the list.
function checkTagsParam(action, params) {
  if (typeof params.tags !== 'string' || [...params.tags].length > TAGS_PARAM_MAX) return refuse('invalid_tags');
  const tags = tagList(params.tags);
  if (action !== 'set' && tags.length === 0) return refuse('invalid_tags');
  return {ok: true, params: {tags: tags.join(', ')}};
}

// What one mass operation adds or removes at once: far past a product's 250.
const TAGS_PARAM_MAX = 65_535;

// The product's tags after the action, in the journal's form ("a, b" or
// null): a tag already there - in any case - is not added again; one removed
// goes in any case.
function applyTags(action, params, oldValue) {
  const given = tagList(params.tags);
  if (action === 'set') return tagsText(given);
  const old = tagList(oldValue);
  if (action === 'add') return tagsText(tagList([...old, ...given].join(',')));
  const gone = new Set(given.map((tag) => tag.toLowerCase()));
  return tagsText(old.filter((tag) => !gone.has(tag.toLowerCase())));
}

const PERCENT_ACTIONS = new Set(['increase_percent', 'decrease_percent']);
const FIXED_ACTIONS = new Set(['increase_fixed', 'decrease_fixed']);

const refuse = (reason) => ({ok: false, reason});
const characters = (text) => [...text].length;

function textParam(value, {min = 0} = {}) {
  return typeof value === 'string' && characters(value) >= min && characters(value) <= TEXT_MAX ? value : null;
}

function checkText(action, params) {
  if (action === 'clear') return {ok: true, params: {}};
  if (action === 'set') {
    const value = textParam(params.value);
    return value === null ? refuse('invalid_value') : {ok: true, params: {value}};
  }
  if (action === 'prepend' || action === 'append') {
    const text = textParam(params.text, {min: 1});
    return text === null ? refuse('invalid_text') : {ok: true, params: {text}};
  }
  const find = textParam(params.find, {min: 1});
  const replacement = textParam(params.with ?? '');
  if (find === null) return refuse('invalid_find');
  if (replacement === null) return refuse('invalid_with');
  return {ok: true, params: {find, with: replacement}};
}

// An amount of the shop's currency, > 0 where it is a step and >= 0 where it
// is the price itself; back in the currency's digits.
function amountParam(value, digits, {positive}) {
  const units = toMinor(value, digits);
  if (units === null || (positive && units === 0n)) return null;
  return fromMinor(units, digits);
}

function percentParam(value, max) {
  const parsed = parseDecimal(value);
  if (!parsed || parsed.scale > PERCENT_DIGITS || parsed.units === 0n) return null;
  // parsed <= max, in whole numbers: units <= max × 10^scale.
  if (parsed.units > BigInt(max) * 10n ** BigInt(parsed.scale)) return null;
  return String(value).trim();
}

function roundParam(value, digits) {
  return roundingsFor(digits).includes(value) ? value : null;
}

function checkMoney(action, params, digits) {
  if (action === 'clear') return {ok: true, params: {}};
  if (action === 'set') {
    const amount = amountParam(params.amount, digits, {positive: false});
    return amount === null ? refuse('invalid_amount') : {ok: true, params: {amount}};
  }
  if (action === 'round') {
    const round = roundParam(params.round, digits);
    return round === null ? refuse('invalid_round') : {ok: true, params: {round}};
  }
  const out = {};
  if (PERCENT_ACTIONS.has(action) || action === 'from_price') {
    out.percent = percentParam(params.percent, PERCENT_MAX);
    if (out.percent === null) return refuse('invalid_percent');
  } else {
    out.amount = amountParam(params.amount, digits, {positive: true});
    if (out.amount === null) return refuse('invalid_amount');
  }
  // A percent or a step may be rounded after it, as in BEAR (money.js).
  if (params.round !== undefined && params.round !== null && params.round !== '') {
    out.round = roundParam(params.round, digits);
    if (out.round === null) return refuse('invalid_round');
  }
  return {ok: true, params: out};
}

// {ok: true, params} or {ok: false, reason}. The field is one of the
// registry; the currency is the shop's (null until it is known - two digits).
export function checkAction(field, action, params, {currency = null} = {}) {
  if (!field || field.editable !== true || !ACTIONS[field.type]) return refuse('field_not_editable');
  if (!ACTIONS[field.type].includes(action) || !field.bulk_ops.includes(action)) return refuse('action_not_offered');
  const given = params !== null && typeof params === 'object' && !Array.isArray(params) ? params : {};
  if (field.type === 'enum') return field.options?.includes(given.value) ? {ok: true, params: {value: given.value}} : refuse('invalid_value');
  if (field.type === 'tags') return checkTagsParam(action, given);
  return field.type === 'string' ? checkText(action, given) : checkMoney(action, given, currencyDigits(currency));
}

function applyText(action, params, oldValue) {
  const old = typeof oldValue === 'string' ? oldValue : '';
  if (action === 'clear') return '';
  if (action === 'set') return params.value;
  if (action === 'prepend') return params.text + old;
  if (action === 'append') return old + params.text;
  return old.split(params.find).join(params.with);
}

// `price` - the variant's own, for `from_price` (stage 9, step 2b): what the
// preview read from the mirror with the value.
function applyMoney(action, params, oldValue, digits, price) {
  if (action === 'set') return {value: params.amount};
  if (action === 'clear') return {value: null};
  let units;
  if (action === 'from_price') {
    const base = toMinor(price, digits);
    if (base === null) return {invalid: 'no_price'};
    units = applyPercent(base, params.percent, 'increase');
    return finish(units, params, digits);
  }
  // Nothing to raise, lower or round: a compare-at price not set (stage 9).
  if (oldValue === null || oldValue === undefined || oldValue === '') return {invalid: 'empty'};
  const old = toMinor(oldValue, digits);
  if (old === null) return {invalid: 'old_value_not_money'};

  if (action === 'round') units = old;
  else if (PERCENT_ACTIONS.has(action)) units = applyPercent(old, params.percent, action === 'increase_percent' ? 'increase' : 'decrease');
  else if (FIXED_ACTIONS.has(action)) units = action === 'increase_fixed' ? old + toMinor(params.amount, digits) : old - toMinor(params.amount, digits);
  return finish(units, params, digits);
}

// An amount made: below zero refused, the rule of rounding applied when one
// was ticked, back in the currency's digits.
function finish(units, params, digits) {
  if (units === null || units === undefined) return {invalid: 'invalid_result'};
  if (units < 0n) return {invalid: 'negative'};
  const round = params.round ?? null;
  if (round) units = applyRounding(units, digits, round);
  if (units === null) return {invalid: 'invalid_result'};
  return {value: fromMinor(units, digits)};
}

// One new value: {value} - still to be checked like a typed one - or
// {invalid: reason}. `params` are what checkAction handed back. `price` - the
// variant's price, for a compare-at price set from it (stage 9, step 2b).
export function applyAction(field, action, params, oldValue, {currency = null, price = null} = {}) {
  if (field.type === 'enum') return {value: params.value};
  if (field.type === 'tags') return {value: applyTags(action, params, oldValue)};
  if (field.type === 'string') return {value: applyText(action, params, oldValue)};
  return applyMoney(action, params, oldValue, currencyDigits(currency), price);
}
