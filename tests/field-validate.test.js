// A value for a field, checked against the registry before it becomes an edit
// (stage 3, step 2; core/fields/validate.js).
//
// The fields are the registry's own, from fields.json: what is checked is that
// the rules written there - required, max_length, min - are the rules applied,
// and that money stays a decimal string with no more digits after the point
// than the shop's currency has (D-060), taken with zeros past them and given
// back in exactly its digits (D-109).

import test from 'node:test';
import assert from 'node:assert/strict';

import {buildFieldRegistry} from '../src/core/fields/registry.js';
import {validateFieldValue, isSeenValue, currencyDigits, sameFieldValue, moneyInDigits, outgoingValue} from '../src/core/fields/validate.js';

const registry = await buildFieldRegistry();
const title = registry.get('title');
const price = registry.get('price');
const compareAt = registry.get('compare_at_price');

const refused = (reason) => ({ok: false, reason});
const accepted = (value) => ({ok: true, value});

// A title's 255 is Shopify's own limit, counted in characters (S-53).
test('the registry fields under test are what the checks assume', () => {
  assert.deepEqual({type: title.type, validation: title.validation}, {type: 'string', validation: {required: true, max_length: 255}});
  assert.deepEqual({type: price.type, validation: price.validation}, {type: 'money', validation: {required: true, min: 0}});
  assert.deepEqual({type: compareAt.type, required: compareAt.validation.required}, {type: 'money', required: undefined});
});

// ─── Titles ───────────────────────────────────────────────────────────────────

test('a title: one line of text up to 255 characters, surrounding whitespace dropped', () => {
  assert.deepEqual(validateFieldValue(title, 'Classic snowboard'), accepted('Classic snowboard'));
  assert.deepEqual(validateFieldValue(title, '  Classic snowboard \n'), accepted('Classic snowboard'));
  assert.deepEqual(validateFieldValue(title, 'x'.repeat(255)), accepted('x'.repeat(255)));
  assert.deepEqual(validateFieldValue(title, 'x'.repeat(256)), refused('max_length'));
  // Characters, not UTF-16 units: 255 emoji are 510 units and one title.
  assert.deepEqual(validateFieldValue(title, '🏂'.repeat(255)), accepted('🏂'.repeat(255)));
  assert.deepEqual(validateFieldValue(title, '🏂'.repeat(256)), refused('max_length'));
  // Merchant text is data: markup is kept as typed, the page shows it as text.
  assert.deepEqual(validateFieldValue(title, '<img src=x onerror=alert(1)>'), accepted('<img src=x onerror=alert(1)>'));
});

test('a title is required, is text, and holds no control character', () => {
  for (const empty of ['', '   ', '\n\t', null, undefined]) {
    assert.deepEqual(validateFieldValue(title, empty), refused('required'), JSON.stringify(empty));
  }
  for (const other of [12, true, ['a'], {text: 'a'}]) {
    assert.deepEqual(validateFieldValue(title, other), refused('type'), JSON.stringify(other));
  }
  for (const text of ['two\nlines', 'tab\there', 'nul\u0000', 'del\u007f', 'bell\u0007']) {
    assert.deepEqual(validateFieldValue(title, text), refused('control_characters'), JSON.stringify(text));
  }
});

// ─── Prices ───────────────────────────────────────────────────────────────────

test("a price: a decimal string, kept a string, leading zeros dropped, in the currency's digits (D-109)", () => {
  assert.deepEqual(validateFieldValue(price, '12.50', {currency: 'USD'}), accepted('12.50'));
  assert.deepEqual(validateFieldValue(price, '12', {currency: 'USD'}), accepted('12.00'));
  assert.deepEqual(validateFieldValue(price, ' 007.5 ', {currency: 'USD'}), accepted('7.50'));
  assert.deepEqual(validateFieldValue(price, '0', {currency: 'USD'}), accepted('0.00'));
  assert.deepEqual(validateFieldValue(price, '0.00', {currency: 'USD'}), accepted('0.00'));
  assert.deepEqual(validateFieldValue(price, '00.10', {currency: 'USD'}), accepted('0.10'));
  // Past what a float holds exactly - and still exact, because it is never one.
  assert.deepEqual(validateFieldValue(price, '99999999999999.99', {currency: 'USD'}), accepted('99999999999999.99'));
});

test('a price is refused as a number, in any other form, below zero or past the mirror', () => {
  for (const other of [12.5, 12, true, ['1'], {amount: '1'}]) {
    assert.deepEqual(validateFieldValue(price, other, {currency: 'USD'}), refused('type'), JSON.stringify(other));
  }
  for (const text of ['12,50', '1e3', '12.', '.5', '+5', '$5', '5 USD', 'Infinity', 'NaN', '0x10', '1.2.3', '١٢']) {
    assert.deepEqual(validateFieldValue(price, text, {currency: 'USD'}), refused('type'), text);
  }
  for (const empty of ['', '  ', null, undefined]) {
    assert.deepEqual(validateFieldValue(price, empty, {currency: 'USD'}), refused('required'), JSON.stringify(empty));
  }
  assert.deepEqual(validateFieldValue(price, '-1', {currency: 'USD'}), refused('min'));
  assert.deepEqual(validateFieldValue(price, '-0.01', {currency: 'USD'}), refused('min'));
  assert.deepEqual(validateFieldValue(price, '-0', {currency: 'USD'}), refused('min'));
  // DECIMAL(18,4): fourteen digits before the point.
  assert.deepEqual(validateFieldValue(price, '100000000000000', {currency: 'USD'}), refused('max'));
  assert.deepEqual(validateFieldValue(price, '00099999999999999', {currency: 'USD'}), accepted('99999999999999.00'));
});

test('digits after the point: no more than the shop\'s currency has, two while it is unknown (D-060)', () => {
  assert.deepEqual(validateFieldValue(price, '12.34', {currency: 'USD'}), accepted('12.34'));
  assert.deepEqual(validateFieldValue(price, '12.345', {currency: 'USD'}), refused('decimals'));
  assert.deepEqual(validateFieldValue(price, '1200', {currency: 'JPY'}), accepted('1200'));
  assert.deepEqual(validateFieldValue(price, '1200.5', {currency: 'JPY'}), refused('decimals'));
  assert.deepEqual(validateFieldValue(price, '1.234', {currency: 'KWD'}), accepted('1.234'));
  assert.deepEqual(validateFieldValue(price, '1.2345', {currency: 'KWD'}), refused('decimals'));
  assert.deepEqual(validateFieldValue(price, '12.34', {currency: null}), accepted('12.34'));
  assert.deepEqual(validateFieldValue(price, '12.345'), refused('decimals'));

  // Digits past the currency's are taken when they are zeros (D-109): the
  // mirror's "499.3600", handed back, is 499.36. Others are refused, never
  // rounded.
  assert.deepEqual(validateFieldValue(price, '499.3600', {currency: 'USD'}), accepted('499.36'));
  assert.deepEqual(validateFieldValue(price, '499.360000', {currency: 'USD'}), accepted('499.36'));
  assert.deepEqual(validateFieldValue(price, '499.3612', {currency: 'USD'}), refused('decimals'));
  assert.deepEqual(validateFieldValue(price, '499.3650', {currency: 'USD'}), refused('decimals'));
  assert.deepEqual(validateFieldValue(price, '1200.0000', {currency: 'JPY'}), accepted('1200'));
  assert.deepEqual(validateFieldValue(price, '1200.5000', {currency: 'JPY'}), refused('decimals'));
  assert.deepEqual(validateFieldValue(price, '1.2340', {currency: 'KWD'}), accepted('1.234'));
  assert.deepEqual(validateFieldValue(price, '12.3400'), accepted('12.34'));

  assert.deepEqual([currencyDigits('USD'), currencyDigits('JPY'), currencyDigits('KWD'), currencyDigits('EUR')], [2, 0, 3, 2]);
  assert.equal(currencyDigits(null), 2);
  assert.equal(currencyDigits('not a currency'), 2);
});

test('a money field that is not required may be emptied', () => {
  assert.deepEqual(validateFieldValue(compareAt, '', {currency: 'USD'}), accepted(null));
  assert.deepEqual(validateFieldValue(compareAt, null, {currency: 'USD'}), accepted(null));
  assert.deepEqual(validateFieldValue(compareAt, '-1', {currency: 'USD'}), refused('min'));
});

// Stage 9, step 3: tags in the journal's form "a, b", as Shopify keeps them;
// the same tags in another case or order are the same value.
test('tags: as Shopify keeps them; a tag over 255 characters or with a line break refused; the same set is the same value', () => {
  const tags = registry.get('tags');
  assert.deepEqual(validateFieldValue(tags, ' b ,A, a,, c'), {ok: true, value: 'A, b, c'});
  assert.deepEqual(validateFieldValue(tags, ' , '), {ok: true, value: null});
  assert.deepEqual(validateFieldValue(tags, `${'x'.repeat(256)}, y`), refused('max_length'));
  assert.deepEqual(validateFieldValue(tags, 'a\tb'), refused('control_characters'));
  assert.deepEqual(validateFieldValue(tags, ['a']), refused('type'));
  assert.deepEqual(validateFieldValue(tags, Array.from({length: 300}, (_, i) => `t${i}`).join(', ')).ok, true, 'no cap on how many (Plus)');
  assert.equal(sameFieldValue(tags, 'Sale, new', 'new, sale'), true);
  assert.equal(sameFieldValue(tags, 'sale', 'sale, new'), false);
  assert.equal(sameFieldValue(tags, '', null), true);
  assert.equal(isSeenValue(tags, 'a, b'), true);
});

// Stage 9: the status - one of four, as Shopify spells them (S-94, S-95);
// the vendor may not be emptied (Shopify puts the store's name instead), the
// type may - and an emptied type ("" in Shopify) is the same as none.
test('the status is one of four; the vendor is required; the type may be empty and "" is none', () => {
  const status = registry.get('status');
  for (const value of ['ACTIVE', 'UNLISTED', 'DRAFT', 'ARCHIVED']) assert.deepEqual(validateFieldValue(status, value), {ok: true, value});
  assert.deepEqual(validateFieldValue(status, 'active'), refused('one_of'), 'spelled as Shopify spells it');
  assert.deepEqual(validateFieldValue(status, 'HIDDEN'), refused('one_of'));
  assert.deepEqual(validateFieldValue(status, null), refused('required'));
  assert.deepEqual(validateFieldValue(status, 1), refused('type'));
  assert.deepEqual(validateFieldValue(registry.get('vendor'), '  '), refused('required'));
  assert.deepEqual(validateFieldValue(registry.get('vendor'), ' Acme '), {ok: true, value: 'Acme'});
  assert.deepEqual(validateFieldValue(registry.get('product_type'), ''), {ok: true, value: null});
  assert.equal(sameFieldValue(registry.get('product_type'), '', null), true);
  assert.equal(sameFieldValue(registry.get('product_type'), '', 'Boots'), false);
  assert.equal(sameFieldValue(registry.get('price'), null, null), true);
  assert.equal(isSeenValue(status, 'DRAFT'), true);
});

// ─── Money as it leaves the mirror and the journal (D-109) ────────────────────

test("money in the currency's digits: zeros past them dropped, missing ones added; anything else is no such amount", () => {
  assert.equal(moneyInDigits('499.3600', 'USD'), '499.36');
  assert.equal(moneyInDigits('5', 'USD'), '5.00');
  assert.equal(moneyInDigits('499.5', 'USD'), '499.50');
  assert.equal(moneyInDigits('0012.300', null), '12.30');
  assert.equal(moneyInDigits(' 7.5 ', 'EUR'), '7.50');
  assert.equal(moneyInDigits('1200.0000', 'JPY'), '1200');
  assert.equal(moneyInDigits('1.2340', 'KWD'), '1.234');
  assert.equal(moneyInDigits('-5.10', null), '-5.10');
  assert.equal(moneyInDigits('-0.0000', 'USD'), '0.00');
  // The mirror's number from a webhook's body (mapper.js, money_to_number).
  assert.equal(moneyInDigits(78.5, 'USD'), '78.50');
  for (const [value, currency] of [['499.3612', 'USD'], ['1200.5', 'JPY'], ['1.23456', 'KWD'], ['12.', 'USD'], ['abc', 'USD'], ['', 'USD'], [null, 'USD'], [true, 'USD']]) {
    assert.equal(moneyInDigits(value, currency), null, JSON.stringify([value, currency]));
  }
});

test("a value as it leaves: money in the currency's digits, a price past them as it is, anything else untouched", () => {
  assert.equal(outgoingValue(price, '499.3600', {currency: 'USD'}), '499.36');
  assert.equal(outgoingValue(price, '1200.0000', {currency: 'JPY'}), '1200');
  assert.equal(outgoingValue(compareAt, '80.0000'), '80.00');
  // Nothing is rounded on the way out: a price no shop of this currency holds
  // stays what it is - and the edit API refuses it if it comes back.
  assert.equal(outgoingValue(price, '12.3456', {currency: 'USD'}), '12.3456');
  assert.equal(outgoingValue(price, null, {currency: 'USD'}), null);
  assert.equal(outgoingValue(price, undefined, {currency: 'USD'}), undefined);
  // A title of digits is a title.
  assert.equal(outgoingValue(title, '499.3600', {currency: 'USD'}), '499.3600');
  assert.equal(outgoingValue(null, '499.3600', {currency: 'USD'}), '499.3600');
});

// ─── The value the staff member saw ───────────────────────────────────────────

test('the value the staff member saw is checked for shape, not held to the rules', () => {
  // A title the rules would refuse now can still be what the page showed.
  assert.equal(isSeenValue(title, 'x'.repeat(300)), true);
  assert.equal(isSeenValue(title, 'tab\there'), true);
  assert.equal(isSeenValue(title, ''), true);
  assert.equal(isSeenValue(title, null), true);
  assert.equal(isSeenValue(title, 'x'.repeat(10_001)), false);
  assert.equal(isSeenValue(title, 12), false);

  // A price in the currency's digits, or as the mirror holds it - four
  // digits after the point - from a page loaded before D-109.
  assert.equal(isSeenValue(price, '100.0000'), true);
  assert.equal(isSeenValue(price, '12.5'), true);
  assert.equal(isSeenValue(price, null), true);
  assert.equal(isSeenValue(price, '12.34567'), false);
  assert.equal(isSeenValue(price, '100000000000000'), false);
  assert.equal(isSeenValue(price, 12.5), false);
  assert.equal(isSeenValue(price, '12,5'), false);

  // Tags are seen as a text since stage 9, step 3; a type with no seen form
  // is still refused.
  assert.equal(isSeenValue(registry.get('tags'), 'a'), true);
  assert.equal(isSeenValue({type: 'colour'}, 'a'), false);
});

// ─── The same value (compare-and-set, stage 3, step 3) ───────────────────────

test('the same value: money by what it is worth, never through a float', () => {
  // The mirror's form, Shopify's and a typed one are one price.
  assert.equal(sameFieldValue(price, '100.0000', '100.00'), true);
  assert.equal(sameFieldValue(price, '100', '100.00'), true);
  assert.equal(sameFieldValue(price, '007.50', '7.5'), true);
  assert.equal(sameFieldValue(price, '0', '0.00'), true);
  assert.equal(sameFieldValue(price, '-0', '0'), true);
  assert.equal(sameFieldValue(price, '10.00', '10.01'), false);
  assert.equal(sameFieldValue(price, '10', '100'), false);
  // Two prices a float cannot tell apart are two prices.
  assert.equal(sameFieldValue(price, '99999999999999.99', '99999999999999.98'), false);
  assert.equal(sameFieldValue(price, '99999999999999.99', '99999999999999.990'), true);
  // Nothing and something are not the same; nothing and nothing are.
  assert.equal(sameFieldValue(compareAt, null, null), true);
  assert.equal(sameFieldValue(compareAt, null, '0.00'), false);
  assert.equal(sameFieldValue(price, 'not money', 'not money'), false);
});

test('the same value: text as text, in one Unicode form', () => {
  assert.equal(sameFieldValue(title, 'Café', 'Café'), true);
  // é as one character and as e with a combining accent.
  assert.equal(sameFieldValue(title, 'Café', 'Café'), true);
  assert.equal(sameFieldValue(title, 'Cafe', 'Café'), false);
  assert.equal(sameFieldValue(title, 'Snowboard', 'snowboard'), false, 'case matters');
  assert.equal(sameFieldValue(title, 'Snowboard', 'Snowboard '), false, 'the journal holds trimmed text, so does Shopify');
  assert.equal(sameFieldValue(title, 'x', null), false);
});
