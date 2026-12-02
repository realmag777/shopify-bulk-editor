// Money of a mass operation (stage 5, step 2; operations/money.js): decimal
// arithmetic on BigInt in the units of the shop's currency, never a float.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseDecimal,
  toMinor,
  fromMinor,
  applyPercent,
  applyRounding,
  roundingsFor,
  ROUNDINGS,
} from '../src/core/operations/money.js';

test('decimal text in and out of minor units, exactly', () => {
  assert.deepEqual(parseDecimal('142.8800'), {units: 1428800n, scale: 4});
  assert.equal(parseDecimal('-1'), null);
  assert.equal(parseDecimal('1e3'), null);
  assert.equal(parseDecimal(''), null);
  assert.equal(parseDecimal(null), null);

  // The mirror's four digits, as the currency's two.
  assert.equal(toMinor('142.8800', 2), 14288n);
  assert.equal(toMinor('142.8850', 2), null, 'a price with digits the currency does not have');
  assert.equal(toMinor('12', 2), 1200n);
  assert.equal(toMinor('1500', 0), 1500n);
  assert.equal(toMinor('1500.50', 0), null);

  assert.equal(fromMinor(14288n, 2), '142.88');
  assert.equal(fromMinor(5n, 2), '0.05');
  assert.equal(fromMinor(1500n, 0), '1500');
  assert.equal(fromMinor(12345n, 3), '12.345');
  assert.equal(fromMinor(-5n, 2), '-0.05');
});

test('a percent is exact and rounded half up once, at the end', () => {
  // 19.99 + 10% = 21.989 -> 21.99; a float would carry 21.990000000000002.
  assert.equal(fromMinor(applyPercent(1999n, '10', 'increase'), 2), '21.99');
  // 0.01 - 50% = 0.005 -> 0.01, half up.
  assert.equal(fromMinor(applyPercent(1n, '50', 'decrease'), 2), '0.01');
  assert.equal(fromMinor(applyPercent(1n, '50.0001', 'decrease'), 2), '0.00');
  assert.equal(fromMinor(applyPercent(10000n, '100', 'decrease'), 2), '0.00');
  // Past 100% down the amount goes below zero - no price, said per row (D-096).
  assert.equal(applyPercent(10000n, '100.01', 'decrease'), -1n);
  assert.equal(fromMinor(applyPercent(1999n, '200', 'decrease'), 2), '-19.99');
  assert.equal(fromMinor(applyPercent(1999n, '12.5', 'increase'), 2), '22.49');
  assert.equal(fromMinor(applyPercent(1000n, '7.25', 'decrease'), 2), '9.28');
  assert.equal(applyPercent(1000n, 'ten', 'increase'), null);
});

// The rules of D-095: only when chosen, and always up - never below the
// price the arithmetic gave. A price already on the rule stays.
test('a rule rounds up, never below the price: each kind', () => {
  const round = (text, mode, digits = 2) => {
    const units = applyRounding(toMinor(text, digits), digits, mode);
    return units === null ? null : fromMinor(units, digits);
  };
  // Up to a whole unit.
  assert.equal(round('12.01', 'up_1'), '13.00');
  assert.equal(round('12.49', 'up_1'), '13.00');
  assert.equal(round('12.00', 'up_1'), '12.00');
  // Up to 0.05 and 0.10.
  assert.equal(round('12.31', 'up_0.05'), '12.35');
  assert.equal(round('12.35', 'up_0.05'), '12.35');
  assert.equal(round('12.36', 'up_0.05'), '12.40');
  assert.equal(round('12.31', 'up_0.10'), '12.40');
  assert.equal(round('12.40', 'up_0.10'), '12.40');
  // An ending: the nearest price with it that is not below.
  assert.equal(round('12.34', '.99'), '12.99');
  assert.equal(round('12.99', '.99'), '12.99');
  assert.equal(round('0.50', '.99'), '0.99');
  // An ending below the current cents goes to the next whole unit.
  assert.equal(round('12.99', '.09'), '13.09');
  assert.equal(round('12.50', '.49'), '13.49');
  assert.equal(round('12.05', '.09'), '12.09');
  assert.equal(round('12.09', '.09'), '12.09');

  // No rules for JPY: its prices are whole already.
  assert.deepEqual(roundingsFor(0), []);
  assert.equal(round('1500', '.99', 0), null);
  assert.equal(round('1500', 'up_1', 0), null);
  assert.deepEqual(roundingsFor(1), ['up_1', 'up_0.10']);
  // Three digits (KWD): the steps and the endings in fils.
  assert.equal(round('1.231', 'up_0.05', 3), '1.250');
  assert.equal(round('1.231', '.99', 3), '1.990');
  assert.equal(round('1.995', '.99', 3), '2.990');
  assert.deepEqual(roundingsFor(2), [...ROUNDINGS]);
  assert.equal(round('12.34', 'whole'), null, 'the old name of BEAR is gone');
  assert.equal(round('12.34', 'nearest'), null);
});
