// Money of a mass operation (stage 5, step 2; D-067 item 2): decimal arithmetic
// on BigInt, in the smallest unit of the shop's currency - no float on the
// way. "+10%" of 19.99 is 21.989; the merchant expects 21.99, and a float
// would give 21.990000000000002 before anything rounds it.
//
// An amount is a BigInt count of minor units at the currency's digits
// (currencyDigits in validate.js): cents for USD, yen for JPY. Values come
// from the mirror as DECIMAL text ("142.8800") and leave with the currency's
// digits ("157.17"), the form the journal keeps.
//
// Two roundings, and only two (D-095):
// - to the currency's digits, always, half up: 21.989 is 21.99. That is the
//   precision of a price - Shopify keeps no third digit - not a rule;
// - by a rule (applyRounding), only when the person ticked it and chose one,
//   and always up: never below the price the arithmetic gave.

const DECIMAL = /^(\d{1,20})(?:\.(\d{1,20}))?$/;

const pow10 = (n) => 10n ** BigInt(n);

// n / d rounded half up, for n >= 0 and d > 0.
function divHalfUp(n, d) {
  return (2n * n + d) / (2n * d);
}

// Non-negative decimal text -> {units, scale}, exact; null for anything else.
export function parseDecimal(text) {
  if (typeof text !== 'string' && typeof text !== 'number') return null;
  const match = DECIMAL.exec(String(text).trim());
  if (!match) return null;
  const fraction = match[2] ?? '';
  return {units: BigInt(match[1] + fraction), scale: fraction.length};
}

// Decimal text in minor units of a currency with `digits` digits. Digits past
// the currency's may only be zeros - "142.8800" is 14288 cents - since a
// price that needs them is not one this shop can hold. Null otherwise.
export function toMinor(text, digits) {
  const parsed = parseDecimal(text);
  if (!parsed) return null;
  if (parsed.scale <= digits) return parsed.units * pow10(digits - parsed.scale);
  const factor = pow10(parsed.scale - digits);
  return parsed.units % factor === 0n ? parsed.units / factor : null;
}

// Minor units as text with exactly the currency's digits. A negative amount
// is written as one: refusing it is the caller's business, with a reason.
export function fromMinor(units, digits) {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const whole = abs / pow10(digits);
  const fraction = abs % pow10(digits);
  const text = digits === 0 ? `${whole}` : `${whole}.${fraction.toString().padStart(digits, '0')}`;
  return negative ? `-${text}` : text;
}

// units × (100 ± percent) / 100, rounded half up; `percent` is decimal text.
// A decrease past 100% gives a negative amount - the caller calls that no
// price (D-096: "-200%" is a preview of invalid rows, not a refusal). Null
// when the percent is not a decimal.
export function applyPercent(units, percent, direction) {
  const p = parseDecimal(percent);
  if (!p) return null;
  const hundred = 100n * pow10(p.scale);
  const factor = direction === 'increase' ? hundred + p.units : hundred - p.units;
  if (factor < 0n) return -divHalfUp(units * -factor, hundred);
  return divHalfUp(units * factor, hundred);
}

// The rules - the choices of BEAR's bulk editor (woo-bulk-editor, helper.php,
// draw_rounding_drop_down) - all of them up, never below the price (D-095):
// - up_1: up to a whole unit, 12.01 -> 13.00;
// - up_0.05, up_0.10: up to the next 0.05 or 0.10;
// - .09 ... .99: the nearest price with these cents that is not below the
//   price - 12.34 -> 12.99 for .99, 12.99 -> 13.09 for .09.
// A price already on the rule stays as it is.
export const ENDINGS = Object.freeze(['.09', '.19', '.29', '.39', '.49', '.59', '.69', '.79', '.89', '.99']);
export const ROUNDINGS = Object.freeze(['up_1', 'up_0.05', 'up_0.10', ...ENDINGS]);

// The rules a currency with these digits has: none for JPY, whose prices are
// whole already; no endings and no 0.05 with a single digit.
export function roundingsFor(digits) {
  if (digits === 0) return [];
  if (digits === 1) return ['up_1', 'up_0.10'];
  return [...ROUNDINGS];
}

const ceilTo = (units, step) => ((units + step - 1n) / step) * step;

// Rounded units, or null for a rule the currency does not have.
export function applyRounding(units, digits, mode) {
  if (!roundingsFor(digits).includes(mode)) return null;
  const one = pow10(digits);
  if (mode === 'up_1') return ceilTo(units, one);
  if (mode === 'up_0.05') return ceilTo(units, 5n * pow10(digits - 2));
  if (mode === 'up_0.10') return ceilTo(units, pow10(digits - 1));
  const candidate = (units / one) * one + BigInt(mode.slice(1)) * pow10(digits - 2);
  return candidate >= units ? candidate : candidate + one;
}
