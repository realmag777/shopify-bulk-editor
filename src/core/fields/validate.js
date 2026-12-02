// A value for a field, checked against the registry before it becomes an edit
// (ARCHITECTURE, section 8, step 2; PLAN, stage 3, task 2).
//
// The registry says what a field is - its type and its `validation` - and this
// is the one place that reads `validation` for a value. What comes back is
// either the value as the journal keeps it or a reason: a word, never the
// value itself, because an answer does not reflect the request (D-037).
//
// Stage 9 adds `enum` (the status): one of the field's values as Shopify
// spells them. Stage 3 edits two types:
// - `string` (title): one line of text. Surrounding whitespace is dropped, the
//   way a typed title is meant - and the way Shopify stores it (S-53); a
//   control character - a line break, a tab, a NUL - is refused, since no
//   single-line field holds one. `max_length` counts characters, as Shopify's
//   255 for a title does (S-53), not bytes or UTF-16 units.
// - `money` (price): a decimal string from here to Shopify, no float on the
//   way, with no more digits after the point than the shop's currency has
//   (D-060): two for USD, none for JPY. A shop whose currency is not known yet
//   gets two. Digits past the currency's are taken when they are zeros -
//   "499.3600" is 499.36 - and the value comes back in the currency's digits,
//   "5" as "5.00": the one form money has once it leaves the mirror or the
//   journal (D-109, moneyInDigits), so a value handed out may be handed back.

const MONEY_FORM = /^-?\d+(\.\d+)?$/;

// DECIMAL(18,4) in the mirror: fourteen digits before the point, four after.
const MONEY_WHOLE_DIGITS = 14;
const MONEY_MIRROR_DIGITS = 4;

const DEFAULT_MONEY_DIGITS = 2;

// C0 controls and DEL.
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

// What the staff member saw may be long, but not without end.
const SEEN_TEXT_MAX = 10_000;
const SEEN_TAGS_MAX = 1_000_000;

export function currencyDigits(currency) {
  if (!currency) return DEFAULT_MONEY_DIGITS;
  try {
    return new Intl.NumberFormat('en', {style: 'currency', currency}).resolvedOptions().maximumFractionDigits;
  } catch {
    return DEFAULT_MONEY_DIGITS;
  }
}

// Money text in exactly the currency's digits (D-109): "499.3600" - the
// mirror's DECIMAL(18,4) - is "499.36", "5" is "5.00", "1200.00" in yen is
// "1200". Null when a digit past the currency's is not a zero - "12.345" is no
// price a dollar shop holds, and it is refused, never rounded - or when the
// text is not a plain decimal.
export function moneyInDigits(value, currency) {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : null;
  if (text === null || !MONEY_FORM.test(text)) return null;
  const digits = currencyDigits(currency);
  const negative = text.startsWith('-');
  const [whole, fraction = ''] = (negative ? text.slice(1) : text).split('.');
  if (/[^0]/.test(fraction.slice(digits))) return null;
  const units = whole.replace(/^0+(?=\d)/, '');
  const amount = digits === 0 ? units : `${units}.${fraction.slice(0, digits).padEnd(digits, '0')}`;
  // "-0.00" is zero, as canonicalDecimal has it.
  return negative && /[1-9]/.test(amount) ? `-${amount}` : amount;
}

// A value of a field as it leaves the mirror and the journal (D-109): money in
// the currency's digits, whatever form it is kept in - the one rule for the
// API, a preview, a report, «Use», a rollback and the write to Shopify, applied
// where values leave the database (core/db/tenant.js). A price with digits
// past the currency's that are not zeros - Shopify sends none - goes as it is:
// nothing is rounded on the way out. Anything else as it is.
export function outgoingValue(field, value, {currency = null} = {}) {
  if (field?.type !== 'money' || value === null || value === undefined) return value;
  return moneyInDigits(value, currency) ?? value;
}

// Characters, not UTF-16 units: an emoji is one character to Shopify's limit
// and to the mirror's VARCHAR.
const characters = (text) => [...text].length;

function checkString(value, rules) {
  if (typeof value !== 'string') return {ok: false, reason: 'type'};
  const text = value.trim();
  if (CONTROL_CHARACTER.test(text)) return {ok: false, reason: 'control_characters'};
  if (text === '') return rules.required ? {ok: false, reason: 'required'} : {ok: true, value: null};
  if (rules.max_length !== undefined && characters(text) > rules.max_length) return {ok: false, reason: 'max_length'};
  return {ok: true, value: text};
}

function checkMoney(value, rules, {currency}) {
  if (typeof value !== 'string') return {ok: false, reason: 'type'};
  const text = value.trim();
  if (text === '') return rules.required ? {ok: false, reason: 'required'} : {ok: true, value: null};
  if (!MONEY_FORM.test(text)) return {ok: false, reason: 'type'};

  const negative = text.startsWith('-');
  const [whole, fraction = ''] = (negative ? text.slice(1) : text).split('.');
  const digits = whole.replace(/^0+(?=\d)/, '');
  const normalised = `${negative ? '-' : ''}${digits}${fraction === '' ? '' : `.${fraction}`}`;

  // The sign first: "-5" is below the minimum, not a malformed number. So is
  // "-0" where nothing below zero is allowed: a minus is not typed by accident.
  if (rules.min !== undefined && (Number(normalised) < rules.min || (negative && rules.min >= 0))) {
    return {ok: false, reason: 'min'};
  }
  if (rules.max !== undefined && Number(normalised) > rules.max) return {ok: false, reason: 'max'};
  if (digits.length > MONEY_WHOLE_DIGITS) return {ok: false, reason: 'max'};
  // Digits past the currency's are taken when they are zeros (D-109): a value
  // the mirror or the journal handed out may come back as it was handed.
  const inDigits = moneyInDigits(normalised, currency);
  return inDigits === null ? {ok: false, reason: 'decimals'} : {ok: true, value: inDigits};
}

// {ok: true, value} or {ok: false, reason}.
export function validateFieldValue(field, value, {currency = null} = {}) {
  const rules = field.validation ?? {};
  if (value === null || value === undefined) {
    return rules.required ? {ok: false, reason: 'required'} : {ok: true, value: null};
  }
  switch (field.type) {
    case 'string':
      return checkString(value, rules);
    case 'money':
      return checkMoney(value, rules, {currency});
    case 'enum':
      return checkEnum(value, field, rules);
    case 'tags':
      return checkTags(value, rules);
    default:
      // No other type is editable yet; a field that becomes editable later
      // gets its check here first.
      return {ok: false, reason: 'type'};
  }
}

// Tags as Shopify keeps them (stage 9, S-95): each trimmed, the empty ones
// dropped, repeats regardless of case dropped - the first spelling stays -
// sorted regardless of case. [] for none.
export function tagList(value) {
  const seen = new Set();
  const tags = [];
  for (const raw of String(value ?? '').split(',')) {
    const tag = raw.trim();
    const key = tag.toLowerCase();
    if (tag === '' || seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  return tags.sort((a, b) => {
    const x = a.toLowerCase();
    const y = b.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

// The journal's form of tags: "a, b" as the mirror has it, null for none.
export const tagsText = (tags) => (tags.length > 0 ? tags.join(', ') : null);

// A list of tags in the journal's form (stage 9, step 3): each one line, up to
// `item_max_length` characters; how many is not capped here (Shopify Plus has
// no cap; R-208 d).
function checkTags(value, rules) {
  if (typeof value !== 'string') return {ok: false, reason: 'type'};
  const tags = tagList(value);
  if (tags.some((tag) => CONTROL_CHARACTER.test(tag))) return {ok: false, reason: 'control_characters'};
  if (rules.item_max_length !== undefined && tags.some((tag) => characters(tag) > rules.item_max_length)) return {ok: false, reason: 'max_length'};
  return {ok: true, value: tagsText(tags)};
}

// One of the field's values, exactly as Shopify spells it (stage 9: the
// status - ACTIVE, UNLISTED, DRAFT, ARCHIVED).
function checkEnum(value, field, rules) {
  if (typeof value !== 'string') return {ok: false, reason: 'type'};
  const allowed = rules.one_of ?? field.options ?? [];
  return allowed.includes(value) ? {ok: true, value} : {ok: false, reason: 'one_of'};
}

// A money value by what it is worth: "100.0000" as the mirror holds it,
// "100.00" as Shopify sends it and "100" as typed are one value. Null for
// anything that is not a plain decimal.
export function canonicalDecimal(value) {
  const text = typeof value === 'number' ? String(value) : String(value).trim();
  if (!MONEY_FORM.test(text)) return null;
  let negative = text.startsWith('-');
  const [whole, fraction = ''] = (negative ? text.slice(1) : text).split('.');
  const digits = whole.replace(/^0+(?=\d)/, '');
  const decimals = fraction.replace(/0+$/, '');
  if (digits === '0' && decimals === '') negative = false;
  return `${negative ? '-' : ''}${digits}${decimals === '' ? '' : `.${decimals}`}`;
}

// Whether two values of a field are the same value - the question
// compare-and-set asks (ARCHITECTURE, section 8, step 7). Money by its decimal
// value, never through a float; text as text, in one Unicode normalization
// form, so an é typed as one character and one written as e and an accent are
// not a conflict.
export function sameFieldValue(field, a, b) {
  // An empty text is no text: Shopify keeps an emptied type as "", the
  // journal and a typed value as null (stage 9, S-95).
  const empty = (value) => value === undefined || value === null || ((field.type === 'string' || field.type === 'tags') && value === '');
  const left = empty(a) ? null : a;
  const right = empty(b) ? null : b;
  // Tags as a set, regardless of case and order (stage 9; tags are not
  // case-sensitive in Shopify).
  if (field.type === 'tags') {
    const set = (value) => (value === null ? '' : tagList(value).map((tag) => tag.toLowerCase()).join('\n'));
    return set(left) === set(right);
  }
  if (left === null || right === null) return left === right;
  if (field.type === 'money') {
    const x = canonicalDecimal(left);
    return x !== null && x === canonicalDecimal(right);
  }
  if (typeof left === 'string' && typeof right === 'string') return left.normalize('NFC') === right.normalize('NFC');
  return left === right;
}

// The value the staff member saw before editing - what compare-and-set will
// hold Shopify to (ARCHITECTURE, section 8, step 1). It came from our own
// answer, so it is checked for shape, not for the field's rules: a title may
// be one the rules would refuse now; a price comes in the currency's digits
// (D-109), and up to the mirror's four are taken.
export function isSeenValue(field, value) {
  if (value === null) return true;
  switch (field.type) {
    case 'string':
    case 'enum':
      return typeof value === 'string' && characters(value) <= SEEN_TEXT_MAX;
    // 250 tags of 255 characters and their ", " - and Plus has more.
    case 'tags':
      return typeof value === 'string' && characters(value) <= SEEN_TAGS_MAX;
    case 'money': {
      if (typeof value !== 'string' || !MONEY_FORM.test(value)) return false;
      const [whole, fraction = ''] = value.replace(/^-/, '').split('.');
      return whole.replace(/^0+(?=\d)/, '').length <= MONEY_WHOLE_DIGITS && fraction.length <= MONEY_MIRROR_DIGITS;
    }
    default:
      return false;
  }
}
