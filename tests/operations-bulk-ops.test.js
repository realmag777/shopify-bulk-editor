// The actions of a mass operation on one value (stage 5, step 2;
// operations/bulk-ops.js): which ones a field offers, their parameters, and
// what each makes of an old value.

import test from 'node:test';
import assert from 'node:assert/strict';

import {buildFieldRegistry} from '../src/core/fields/registry.js';
import {checkAction, applyAction, TEXT_MAX} from '../src/core/operations/bulk-ops.js';

const registry = await buildFieldRegistry();
const title = registry.get('title');
const price = registry.get('price');
const sku = registry.get('sku');
const status = registry.get('status');
const vendor = registry.get('vendor');
const productType = registry.get('product_type');

// Stage 9: the status - "Set" to one of its values; the type - "Clear" too;
// the vendor has no "Clear" (Shopify puts the store's name instead, S-95).
// Stage 9, step 3: tags added, removed, replaced - as Shopify keeps them
// (S-95): trimmed, no repeats regardless of case (the first spelling), sorted.
test('tags: added without repeats in any case, removed in any case, replaced; sorted as Shopify sorts them', () => {
  const tags = registry.get('tags');
  assert.deepEqual(checkAction(tags, 'add', {tags: ' Sale, new ,sale'}), {ok: true, params: {tags: 'new, Sale'}});
  assert.deepEqual(checkAction(tags, 'add', {tags: ' , '}), {ok: false, reason: 'invalid_tags'});
  assert.deepEqual(checkAction(tags, 'remove', {}), {ok: false, reason: 'invalid_tags'});
  assert.deepEqual(checkAction(tags, 'set', {tags: ''}), {ok: true, params: {tags: ''}}, 'replace with nothing - empties');
  assert.deepEqual(checkAction(tags, 'clear', {}), {ok: false, reason: 'action_not_offered'});
  assert.deepEqual(applyAction(tags, 'add', {tags: 'SALE, zeta'}, 'alpha, sale, sbe-seed'), {value: 'alpha, sale, sbe-seed, zeta'}, 'sale in another case is there already');
  assert.deepEqual(applyAction(tags, 'add', {tags: 'Sale'}, 'alpha, sale'), {value: 'alpha, sale'}, 'nothing new - the same list');
  assert.deepEqual(applyAction(tags, 'remove', {tags: 'SALE'}, 'alpha, sale, sbe-seed'), {value: 'alpha, sbe-seed'});
  assert.deepEqual(applyAction(tags, 'remove', {tags: 'sale'}, 'alpha, Sale, sbe-seed'), {value: 'alpha, sbe-seed'}, 'the product\'s tag in another case goes too (R-219, G2)');
  assert.deepEqual(applyAction(tags, 'remove', {tags: 'alpha'}, 'alpha'), {value: null}, 'the last one - no tags');
  assert.deepEqual(applyAction(tags, 'set', {tags: 'b, A'}, 'alpha'), {value: 'A, b'});
  assert.deepEqual(applyAction(tags, 'add', {tags: 'x'}, null), {value: 'x'}, 'a product without tags');
});

// Stage 9, step 2b: the compare-at price - emptied; set from the variant's
// price raised by a percent; raised, lowered or rounded only where it is set.
test('the compare-at price: cleared, set from the price +%, and nothing to change where it is empty; the price has neither', () => {
  const compareAt = registry.get('compare_at_price');
  assert.deepEqual(checkAction(compareAt, 'clear', {}), {ok: true, params: {}});
  assert.deepEqual(applyAction(compareAt, 'clear', {}, '20.00'), {value: null});
  assert.deepEqual(checkAction(compareAt, 'from_price', {percent: '20'}, {currency: 'USD'}), {ok: true, params: {percent: '20'}});
  assert.deepEqual(checkAction(compareAt, 'from_price', {percent: '0'}, {currency: 'USD'}), {ok: false, reason: 'invalid_percent'});
  assert.deepEqual(applyAction(compareAt, 'from_price', {percent: '20'}, null, {currency: 'USD', price: '10.00'}), {value: '12.00'});
  assert.deepEqual(applyAction(compareAt, 'from_price', {percent: '20', round: '.99'}, null, {currency: 'USD', price: '10.00'}), {value: '12.99'});
  assert.deepEqual(applyAction(compareAt, 'from_price', {percent: '20'}, null, {currency: 'USD', price: null}), {invalid: 'no_price'});
  assert.deepEqual(applyAction(compareAt, 'increase_percent', {percent: '10'}, null, {currency: 'USD'}), {invalid: 'empty'});
  assert.deepEqual(applyAction(compareAt, 'round', {round: '.99'}, '', {currency: 'USD'}), {invalid: 'empty'});
  assert.deepEqual(applyAction(compareAt, 'increase_percent', {percent: '10'}, '20.00', {currency: 'USD'}), {value: '22.00'});
  assert.deepEqual(checkAction(price, 'clear', {}), {ok: false, reason: 'action_not_offered'});
  assert.deepEqual(checkAction(price, 'from_price', {percent: '20'}), {ok: false, reason: 'action_not_offered'});
});

test('the status is set to one of its values; the type may be cleared, the vendor may not; the title has no "Clear"', () => {
  assert.deepEqual(checkAction(status, 'set', {value: 'UNLISTED'}), {ok: true, params: {value: 'UNLISTED'}});
  assert.deepEqual(applyAction(status, 'set', {value: 'UNLISTED'}, 'DRAFT'), {value: 'UNLISTED'});
  assert.deepEqual(checkAction(status, 'set', {value: 'active'}), {ok: false, reason: 'invalid_value'});
  assert.deepEqual(checkAction(status, 'set', {}), {ok: false, reason: 'invalid_value'});
  assert.deepEqual(checkAction(status, 'clear', {}), {ok: false, reason: 'action_not_offered'});
  assert.deepEqual(checkAction(productType, 'clear', {}), {ok: true, params: {}});
  assert.deepEqual(applyAction(productType, 'clear', {}, 'Boots'), {value: ''});
  assert.deepEqual(checkAction(vendor, 'clear', {}), {ok: false, reason: 'action_not_offered'});
  assert.deepEqual(checkAction(title, 'clear', {}), {ok: false, reason: 'action_not_offered'});
  assert.deepEqual(checkAction(vendor, 'replace', {find: 'Acme', with: 'Acme Co'}), {ok: true, params: {find: 'Acme', with: 'Acme Co'}});
});

const made = (field, action, params, oldValue, currency = 'USD') => {
  const checked = checkAction(field, action, params, {currency});
  assert.equal(checked.ok, true, `${action} ${JSON.stringify(params)}: ${checked.reason}`);
  return applyAction(field, action, checked.params, oldValue, {currency});
};

test('only an editable field, and only the actions its bulk_ops offer', () => {
  // A field not editable is refused; the SKU is editable since stage 9,
  // step 2.
  assert.deepEqual(checkAction({...sku, editable: false}, 'set', {value: 'X'}), {ok: false, reason: 'field_not_editable'});
  assert.deepEqual(checkAction(sku, 'set', {value: 'X'}), {ok: true, params: {value: 'X'}});
  assert.deepEqual(checkAction(sku, 'clear', {}), {ok: true, params: {}});
  assert.deepEqual(checkAction(title, 'increase_percent', {percent: '5'}), {ok: false, reason: 'action_not_offered'});
  assert.deepEqual(checkAction(price, 'append', {text: '9'}), {ok: false, reason: 'action_not_offered'});
  assert.deepEqual(checkAction(null, 'set', {}), {ok: false, reason: 'field_not_editable'});
});

test('a title: set, prepend, append, replace every occurrence', () => {
  assert.deepEqual(made(title, 'set', {value: 'New'}, 'Old'), {value: 'New'});
  assert.deepEqual(made(title, 'prepend', {text: 'Sale: '}, 'Hat'), {value: 'Sale: Hat'});
  assert.deepEqual(made(title, 'append', {text: ' (2026)'}, 'Hat'), {value: 'Hat (2026)'});
  assert.deepEqual(made(title, 'replace', {find: 'a', with: 'o'}, 'a hat and a bag'), {value: 'o hot ond o bog'});
  assert.deepEqual(made(title, 'replace', {find: 'A', with: 'o'}, 'a hat'), {value: 'a hat'}, 'case counts');
  assert.deepEqual(made(title, 'replace', {find: 'hat'}, 'a hat'), {value: 'a '}, 'no `with` removes');

  assert.equal(checkAction(title, 'prepend', {text: ''}).reason, 'invalid_text');
  assert.equal(checkAction(title, 'replace', {find: '', with: 'x'}).reason, 'invalid_find');
  assert.equal(checkAction(title, 'set', {value: 'x'.repeat(TEXT_MAX + 1)}).reason, 'invalid_value');
  assert.equal(checkAction(title, 'set', {value: 5}).reason, 'invalid_value');
});

test('a price: set, a percent, an amount, rounded after as in BEAR', () => {
  assert.deepEqual(made(price, 'set', {amount: '12.5'}, '10.0000'), {value: '12.50'});
  assert.deepEqual(made(price, 'increase_percent', {percent: '10'}, '19.9900'), {value: '21.99'});
  assert.deepEqual(made(price, 'decrease_percent', {percent: '12.5'}, '80.0000'), {value: '70.00'});
  assert.deepEqual(made(price, 'increase_percent', {percent: '10', round: '.99'}, '19.9900'), {value: '21.99'});
  assert.deepEqual(made(price, 'increase_percent', {percent: '10', round: 'up_1'}, '19.9900'), {value: '22.00'});
  assert.deepEqual(made(price, 'increase_fixed', {amount: '1.5'}, '10.0000'), {value: '11.50'});
  assert.deepEqual(made(price, 'decrease_fixed', {amount: '2'}, '10.0000'), {value: '8.00'});
  assert.deepEqual(made(price, 'round', {round: 'up_0.05'}, '12.3100'), {value: '12.35'});

  // Below zero is not a price.
  assert.deepEqual(made(price, 'decrease_fixed', {amount: '11'}, '10.0000'), {invalid: 'negative'});
  // An old value the currency cannot hold is not guessed at.
  assert.deepEqual(made(price, 'increase_fixed', {amount: '1'}, '10.0050'), {invalid: 'old_value_not_money'});

  // -200% is taken, and each price it would push below zero is invalid (D-096).
  assert.deepEqual(made(price, 'decrease_percent', {percent: '200'}, '19.9900'), {invalid: 'negative'});
  assert.deepEqual(made(price, 'decrease_percent', {percent: '100'}, '19.9900'), {value: '0.00'});
  assert.equal(checkAction(price, 'decrease_percent', {percent: '1001'}).reason, 'invalid_percent');
  assert.equal(checkAction(price, 'increase_percent', {percent: '1001'}).reason, 'invalid_percent');
  assert.equal(checkAction(price, 'increase_percent', {percent: '0'}).reason, 'invalid_percent');
  assert.equal(checkAction(price, 'increase_percent', {percent: '1.00001'}).reason, 'invalid_percent');
  assert.equal(checkAction(price, 'increase_fixed', {amount: '0'}).reason, 'invalid_amount');
  assert.equal(checkAction(price, 'increase_fixed', {amount: '0.001'}).reason, 'invalid_amount', 'a cent is the least');
  assert.equal(checkAction(price, 'round', {round: 'nearest'}).reason, 'invalid_round');
  assert.equal(checkAction(price, 'increase_fixed', {amount: '1', round: '.99'}).ok, true);
});

// D-095: without a ticked rule nothing rounds but the currency's own digits,
// half up; a rule rounds up from there.
test('no rule ticked - only the cents; a rule ticked - up from the cents', () => {
  // 12.34 + 10% = 13.574.
  assert.deepEqual(made(price, 'increase_percent', {percent: '10'}, '12.3400'), {value: '13.57'});
  assert.deepEqual(made(price, 'increase_percent', {percent: '10', round: ''}, '12.3400'), {value: '13.57'}, 'an empty rule is no rule');
  assert.deepEqual(made(price, 'increase_percent', {percent: '10', round: null}, '12.3400'), {value: '13.57'});
  assert.deepEqual(made(price, 'increase_percent', {percent: '10', round: 'up_1'}, '12.3400'), {value: '14.00'});
  assert.deepEqual(made(price, 'increase_percent', {percent: '10', round: 'up_0.05'}, '12.3400'), {value: '13.60'});
  assert.deepEqual(made(price, 'increase_percent', {percent: '10', round: 'up_0.10'}, '12.3400'), {value: '13.60'});
  assert.deepEqual(made(price, 'increase_percent', {percent: '10', round: '.99'}, '12.3400'), {value: '13.99'});
  assert.deepEqual(made(price, 'increase_percent', {percent: '10', round: '.09'}, '12.3400'), {value: '14.09'}, 'below the cents: the next whole unit');
  // A step down, then up by the rule - never below what the step gave.
  assert.deepEqual(made(price, 'decrease_fixed', {amount: '0.50', round: '.49'}, '13.0000'), {value: '13.49'});
  // The rule alone.
  assert.deepEqual(made(price, 'round', {round: 'up_1'}, '12.0100'), {value: '13.00'});
  assert.deepEqual(made(price, 'round', {round: '.99'}, '12.9900'), {value: '12.99'});
});

test('the currency decides the digits: JPY has no cents and no rules', () => {
  assert.deepEqual(made(price, 'increase_percent', {percent: '10'}, '1499.0000', 'JPY'), {value: '1649'});
  assert.equal(checkAction(price, 'increase_percent', {percent: '10', round: '.99'}, {currency: 'JPY'}).reason, 'invalid_round');
  assert.equal(checkAction(price, 'round', {round: 'up_1'}, {currency: 'JPY'}).reason, 'invalid_round');
  assert.equal(checkAction(price, 'set', {amount: '100.5'}, {currency: 'JPY'}).reason, 'invalid_amount');
});
