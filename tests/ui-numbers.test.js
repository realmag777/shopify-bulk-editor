// Numbers in the interface, one rule (D-114): every count goes out with the
// thousands separator of the admin's language - "10,000", "10.000" - because
// t() and tn() write every numeric argument through formatNumber
// (public/app/api.js). What is not a count - an id - goes in as a string and
// stays as it is. The guards below keep both: no page formats a count its own
// way, and no text gets an id as a number.

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, existsSync} from 'node:fs';
import path from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const lang = JSON.parse(readFileSync(path.join(ROOT, 'languages/en.json'), 'utf8'));
globalThis.SBE = {lang};
// The admin's language, as App Bridge gives it (S-50), so the test does not
// depend on the machine's.
globalThis.shopify = {config: {locale: 'en-US'}};

const {t, tn, formatNumber} = await import('../public/app/api.js');

test('a number in a text gets the separator of the admin\'s language; a string stays as it is', () => {
  assert.equal(t('rollback.totals.same', 24831), 'Already as before the operation: 24,831 values');
  // Values, one and many (R-195).
  assert.equal(tn('rollback.totals.same', 1, 1), 'Already as before the operation: 1 value');
  assert.equal(tn('bulk.totals.same', 14, 14), 'Already so: 14 values');
  assert.equal(tn('rollback.totals.gone', 10000, 10000, 24831), 'Gone from the shop: 10,000 products (24,831 values)');
  assert.equal(tn('rollback.totals.gone', 1, 1, 3), 'Gone from the shop: 1 product (3 values)');
  assert.equal(tn('rollback.totals.gone_values', 24831, 24831), 'Gone from the shop: 24,831 values');
  assert.equal(t('operations.held.operation', '1234'), 'Operation #1234', 'an id as a string keeps its digits');
  assert.equal(t('bulk.page', 1, 497), 'Page 1 of 497');
  assert.equal(t('rollback.totals.same', 999), 'Already as before the operation: 999 values');
  assert.equal(t('rollback.totals.same'), 'Already as before the operation: {0} values', 'a missing argument is left as the placeholder');
});

test('formatNumber: the admin\'s language by default, another when asked, a bad tag falls back', () => {
  assert.equal(formatNumber(10035), '10,035');
  assert.equal(formatNumber(10035, 'de-DE'), '10.035');
  assert.equal(formatNumber(10035, 'not a tag!'), new Intl.NumberFormat().format(10035));
  globalThis.shopify = {config: {locale: 'de-DE'}};
  try {
    assert.equal(t('rollback.totals.same', 24831), 'Already as before the operation: 24.831 values');
  } finally {
    globalThis.shopify = {config: {locale: 'en-US'}};
  }
});

// ─── Guards over the client code ──────────────────────────────────────────────

function clientFiles() {
  const files = [];
  const app = path.join(ROOT, 'public/app');
  for (const name of readdirSync(app)) if (name.endsWith('.js')) files.push(path.join(app, name));
  const ext = path.join(ROOT, 'ext');
  for (const slug of readdirSync(ext)) {
    const ui = path.join(ext, slug, 'ui');
    if (!existsSync(ui)) continue;
    for (const name of readdirSync(ui)) if (name.endsWith('.js')) files.push(path.join(ui, name));
  }
  return files;
}

test('no page formats a count its own way: Intl.NumberFormat without a currency lives in api.js only', () => {
  // A count formatter is NumberFormat with no options, or none but the locale,
  // and .format right after it. Money - style: currency - is its own rule.
  const own = /new Intl\.NumberFormat\(\s*[\w.$]*\s*\)\s*\.format\(/;
  const offenders = [];
  for (const file of clientFiles()) {
    if (file.endsWith(path.join('public', 'app', 'api.js'))) continue;
    readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
      if (own.test(line)) offenders.push(`${path.relative(ROOT, file)}:${index + 1}`);
    });
  }
  assert.deepEqual(offenders, [], 'use formatNumber from public/app/api.js');
});

test('no text gets an id as a number: an id goes into t() and tn() as a string', () => {
  // On one line: t('…', …) or tn('…', …) with an argument named like an id -
  // `id`, `x.id`, `operationId` - that is not inside String(…).
  const call = /\bt[n]?\(\s*['`][^'`]*['`]\s*,(.*)$/;
  // Whole names only: `totals.invalid` ends in "id" and is not one.
  const idLike = /(?<![\w$])(?:[\w$]+\??\.)*(?:id|[a-z]\w*Id)\b/g;
  const offenders = [];
  for (const file of clientFiles()) {
    readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
      const found = call.exec(line);
      if (!found) return;
      const args = found[1];
      for (const match of args.matchAll(idLike)) {
        const before = args.slice(Math.max(0, match.index - 7), match.index);
        const quoted = /['"`]/.test(args.slice(Math.max(0, match.index - 1), match.index));
        if (!before.endsWith('String(') && !quoted) offenders.push(`${path.relative(ROOT, file)}:${index + 1} ${match[0]}`);
      }
    });
  }
  assert.deepEqual(offenders, [], 'wrap the id: String(id)');
});
