// The shop's request budget kept for the preview's time estimate (stage 5,
// step 2; operations/budget.js), on the real Redis under the tests' prefix.

import test from 'node:test';
import assert from 'node:assert/strict';

import {keys} from '../src/core/redis.js';
import {rememberBudget, readBudget, BUDGET_TTL_SECONDS} from '../src/core/operations/budget.js';
import {testConfig} from './helpers/env.js';
import {connectRedis, SKIP_MESSAGE} from './helpers/redis.js';

const config = testConfig();
const SHOPS = [979, 978, 977];
let redis = null;

test.before(async () => {
  redis = await connectRedis(config);
});

test.after(async () => {
  if (redis) {
    await redis.del(...SHOPS.map((id) => keys.budget(config, id)));
    redis.disconnect();
  }
});

test('the budget is kept a day and read back; anything unusable reads as nothing', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  await rememberBudget(redis, config, 979, {maximumAvailable: 2000, restoreRate: 100, currentlyAvailable: 1500});
  const kept = await readBudget(redis, config, 979);
  assert.deepEqual([kept.maximumAvailable, kept.restoreRate], [2000, 100]);
  const ttl = await redis.ttl(keys.budget(config, 979));
  assert.ok(ttl > BUDGET_TTL_SECONDS - 60 && ttl <= BUDGET_TTL_SECONDS, `ttl ${ttl}`);
  assert.ok(keys.budget(config, 979).startsWith('sbe-test:'), 'the tests\' prefix, never the live one');

  // Nothing is kept from an answer without a restore rate.
  await rememberBudget(redis, config, 978, {maximumAvailable: 2000, restoreRate: 0});
  assert.equal(await readBudget(redis, config, 978), null);

  await redis.set(keys.budget(config, 977), 'not json');
  assert.equal(await readBudget(redis, config, 977), null);
  assert.equal(await readBudget(redis, config, 976), null);
});
