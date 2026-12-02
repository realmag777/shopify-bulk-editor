// The "100 edits in a row" measurement of stage 4 (scripts/perf-edits.js),
// without Shopify or the web: the token it mints passes the app's own
// verification with 'perf-script' as the author (D-078, point 1), prices rise
// by 10% in integer cents, and the worker's log lines are read back as written.

import test from 'node:test';
import assert from 'node:assert/strict';

import {createShopifyApi, resetShopifyApi} from '../src/connectors/shopify/api.js';
import {createAuth} from '../src/connectors/shopify/auth.js';
import {
  mintSessionToken,
  nextPrice,
  toCents,
  fromCents,
  argsFrom,
  summary,
  workerLines,
  PERF_ACTOR,
  TOKEN_SECONDS,
  MAX_COUNT,
  seedSkuPrefix,
  nextTitle,
  TITLE_MARK,
} from '../scripts/perf-edits.js';
import {testConfig, silentLog, fakeRepo, caughtAsync} from './helpers/env.js';

const SHOP = 'bulk-editor-rwtej8o7.myshopify.com';
const config = testConfig();
const shopify = createShopifyApi(config, silentLog());
test.after(() => resetShopifyApi());

const auth = () => createAuth({config, log: silentLog(), shopify, redis: {}, repo: fakeRepo()});
const mint = (extra = {}) => mintSessionToken({apiKey: config.shopify.apiKey, apiSecret: config.shopify.apiSecret, shopDomain: SHOP, ...extra});

test('the token passes the app\'s own check; the author is perf-script, the shop comes from dest, it lives a minute', async () => {
  const payload = await auth().verifySessionToken(mint());
  assert.equal(payload.sub, PERF_ACTOR);
  assert.equal(auth().shopDomainFromPayload(payload), SHOP);
  assert.equal(payload.exp - payload.iat, TOKEN_SECONDS);
  assert.notEqual((await auth().verifySessionToken(mint())).jti, payload.jti);
});

test('a token signed with anything but the app\'s secret, or for another app, is refused', async () => {
  const wrongSecret = mintSessionToken({apiKey: config.shopify.apiKey, apiSecret: 'not-the-secret', shopDomain: SHOP});
  assert.equal((await caughtAsync(() => auth().verifySessionToken(wrongSecret))).reason, 'bad_signature');
  const wrongApp = mintSessionToken({apiKey: 'another-app', apiSecret: config.shopify.apiSecret, shopDomain: SHOP});
  assert.equal((await caughtAsync(() => auth().verifySessionToken(wrongApp))).reason, 'wrong_api_key');
  const old = mint({now: Date.now() - 5 * 60_000});
  assert.equal((await caughtAsync(() => auth().verifySessionToken(old))).reason, 'expired');
});

test('prices rise by 10%, half up to the cent, with no float in between', () => {
  assert.equal(nextPrice('10.00'), '11.00');
  assert.equal(nextPrice('19.99'), '21.99');
  assert.equal(nextPrice('5.05'), '5.56');
  assert.equal(nextPrice('0.15'), '0.17');
  assert.equal(nextPrice('500'), '550.00');
  assert.equal(nextPrice('0.01'), '0.02');
  assert.equal(nextPrice('0.00'), '0.01');
  for (let cents = 0; cents < 5000; cents += 7) {
    const next = toCents(nextPrice(fromCents(cents)));
    assert.ok(next > cents && next <= Math.ceil(cents * 1.1) + 1, `${cents} -> ${next}`);
  }
  // The mirror's own form, four places - the value the page sends as oldValue.
  assert.equal(toCents('395.1200'), 39512);
  assert.equal(nextPrice('395.1200'), '434.63');
  for (const bad of ['1.234', '1.2345', '-1.00', 'abc', '1,00', '']) assert.throws(() => toCents(bad), RangeError, bad);
});

test('arguments: the web on this machine is required unless it is a dry run; the count stays within bounds', () => {
  assert.deepEqual(argsFrom(['--base', 'http://127.0.0.1:62342', '--count', '10']), {count: 10, base: 'http://127.0.0.1:62342', dryRun: false, seed: 20260925, field: 'price'});
  assert.equal(argsFrom(['--dry-run', '--seed', '1']).seed, 1);
  assert.equal(seedSkuPrefix(20260925), 'SEED-20260925-');
  assert.throws(() => argsFrom(['--dry-run', '--seed', 'x']), RangeError);
  assert.equal(argsFrom(['--dry-run', '--field', 'title']).field, 'title');
  assert.throws(() => argsFrom(['--dry-run', '--field', 'vendor']), RangeError);
  assert.equal(argsFrom(['--dry-run']).count, 100);
  assert.throws(() => argsFrom([]), /--base/);
  assert.throws(() => argsFrom(['--base', 'https://example.com']), /--base/);
  for (const count of ['0', String(MAX_COUNT + 1), '1.5', 'x']) assert.throws(() => argsFrom(['--dry-run', '--count', count]), RangeError, count);
  assert.throws(() => argsFrom(['--dry-run', '--force']), /Unknown argument/);
});

test('the worker\'s lines are read back from its log: write summaries with steps, Admin API answers with cost, only inside the window', () => {
  const text = [
    '19:24:34.086 DEBUG shop:1 Admin API answered {"attempt":1,"status":200,"ms":1526,"requested":1,"actual":1}',
    '19:24:35.207 DEBUG shop:1 Admin API answered {"attempt":1,"status":200,"ms":617,"requested":49,"actual":15}',
    '19:24:41.861 WARN  Write job slow {"outcome":"written","applied":1,"ms":11387,"steps":{"mirror":5726}}',
    '19:24:42.453 DEBUG Product written from webhook {"productId":8304280764485,"variants":1}',
    '19:30:00.000 INFO  Write job done {"outcome":"written","applied":1,"ms":900,"steps":{"mirror":80}}',
    'not a line at all',
  ].join('\n');
  const {jobs, answers} = workerLines(text, '19:24:30.000', '19:25:00.000');
  assert.deepEqual(jobs.map((j) => j.ms), [11387]);
  assert.deepEqual(answers.map((a) => a.requested), [1, 49]);
  assert.deepEqual(summary([3, 1, 2]), {n: 3, median: 2, p95: 3, max: 3});
  assert.deepEqual(summary([]), {n: 0});
});

test('a title takes the mark and stays one line within 255 characters', () => {
  // An edit that writes the same title back would measure nothing.
  assert.notEqual(nextTitle('Trail Beanie 00001'), 'Trail Beanie 00001');
  assert.equal(nextTitle('Trail Beanie 00001'), 'Trail Beanie 00001 (perf)');
  assert.equal(nextTitle('Trail Beanie 00001'), `Trail Beanie 00001${TITLE_MARK}`);
  assert.equal(nextTitle('  Trail Beanie  '), `Trail Beanie${TITLE_MARK}`);
  assert.equal([...nextTitle('é'.repeat(255 - TITLE_MARK.length))].length, 255);
  assert.throws(() => nextTitle('x'.repeat(256 - TITLE_MARK.length)), RangeError);
});
