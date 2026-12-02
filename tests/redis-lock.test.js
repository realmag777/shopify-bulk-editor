// Lock primitives, against the real Redis from docker-compose.
//
// Everything that serialises work per shop rests on these: the install lock,
// the token lock, and later the write lock that keeps one writer per shop. A
// fake would only prove the fake works, so these skip rather than pretend when
// Redis is not up.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  acquireLock,
  releaseLock,
  extendLock,
  waitForRelease,
  withLock,
  LockBusyError,
  keys,
  buildKey,
} from '../src/core/redis.js';
import {testConfig, caughtAsync} from './helpers/env.js';
import {connectRedis, clearKeys, SKIP_MESSAGE} from './helpers/redis.js';

const config = testConfig();

let redis = null;
let counter = 0;

function freshKey() {
  counter += 1;
  return buildKey(config, 'test', 'lock', `${process.pid}-${counter}`);
}

test.before(async () => {
  redis = await connectRedis(config);
  if (redis) await clearKeys(redis, `${config.redis.keyPrefix}test:*`);
});

test.after(async () => {
  if (redis) {
    await clearKeys(redis, `${config.redis.keyPrefix}test:*`);
    await redis.quit();
  }
});

// The app's own names, as DATA_MODEL gives them: a config without the tests'
// prefix (D-064). Everything else here runs under sbe-test:.
test('key namespaces follow DATA_MODEL', () => {
  const live = testConfig({REDIS_PREFIX: undefined});
  assert.equal(keys.lockInstall(live, 'a.myshopify.com'), 'sbe:lock:install:a.myshopify.com');
  assert.equal(keys.lockToken(live, 7), 'sbe:lock:token:7');
  assert.equal(keys.lockWrite(live, 7), 'sbe:lock:write:7');
  assert.equal(keys.lockSync(live, 7), 'sbe:lock:sync:7');
  assert.equal(keys.cache(live, 7, 'products'), 'sbe:cache:7:products');
  assert.equal(keys.lockToken(config, 7), 'sbe-test:lock:token:7', 'the tests\' own');
});

test('a lock can be taken once and not twice', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);
  const key = freshKey();

  const first = await acquireLock(redis, key, 5_000);
  assert.ok(first);

  assert.equal(await acquireLock(redis, key, 5_000), null);

  assert.equal(await releaseLock(redis, key, first), true);
  assert.ok(await acquireLock(redis, key, 5_000));
});

// Releasing by key alone would let a process whose lock had already expired
// delete a lock that by then belongs to somebody else.
test('only the owner can release a lock', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);
  const key = freshKey();

  const token = await acquireLock(redis, key, 5_000);

  assert.equal(await releaseLock(redis, key, 'someone-elses-token'), false);
  assert.equal(await redis.exists(key), 1, 'the lock was released by a stranger');

  assert.equal(await releaseLock(redis, key, token), true);
});

// No lock outlives its TTL. A crashed process must not block a shop forever.
test('a lock expires on its own', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);
  const key = freshKey();

  await acquireLock(redis, key, 120);
  assert.equal(await acquireLock(redis, key, 120), null);

  await new Promise((r) => setTimeout(r, 200));

  assert.ok(await acquireLock(redis, key, 1_000), 'the lock did not expire');
});

test('extending works only while the lock is still ours', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);
  const key = freshKey();

  const token = await acquireLock(redis, key, 300);
  assert.equal(await extendLock(redis, key, token, 5_000), true);

  const ttl = await redis.pttl(key);
  assert.ok(ttl > 1_000, `ttl was not extended: ${ttl}`);

  assert.equal(await extendLock(redis, key, 'not-our-token', 9_000), false);
});

test('waitForRelease returns once the holder lets go', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);
  const key = freshKey();

  const token = await acquireLock(redis, key, 5_000);
  setTimeout(() => { releaseLock(redis, key, token); }, 150);

  const started = Date.now();
  assert.equal(await waitForRelease(redis, key, {timeoutMs: 3_000, pollMs: 20}), true);
  assert.ok(Date.now() - started >= 100, 'returned before the lock was released');
});

test('waitForRelease gives up rather than hanging', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);
  const key = freshKey();

  await acquireLock(redis, key, 5_000);
  assert.equal(await waitForRelease(redis, key, {timeoutMs: 120, pollMs: 20}), false);
});

test('withLock runs the work and releases afterwards', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);
  const key = freshKey();

  const {acquired, result} = await withLock(redis, key, 5_000, async () => 'done');

  assert.equal(acquired, true);
  assert.equal(result, 'done');
  assert.equal(await redis.exists(key), 0);
});

// A lock that survives a thrown error is a shop that never gets written to
// again until the TTL runs out.
test('withLock releases even when the work throws', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);
  const key = freshKey();

  await assert.rejects(
    () => withLock(redis, key, 5_000, async () => { throw new Error('boom'); }),
    /boom/
  );

  assert.equal(await redis.exists(key), 0);
});

test('withLock throws LockBusyError when the lock is held', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);
  const key = freshKey();

  await acquireLock(redis, key, 5_000);

  const error = await caughtAsync(() => withLock(redis, key, 5_000, async () => 'never'));
  assert.ok(error instanceof LockBusyError);
  assert.equal(error.key, key);
});

// The mode the token lifecycle depends on: a caller that loses the race waits
// for the holder to finish and then reads what it wrote, instead of repeating
// the work (D-033, requirement 2).
test('waitForRelease runs the work after the holder releases', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);
  const key = freshKey();

  const held = await acquireLock(redis, key, 5_000);
  setTimeout(() => { releaseLock(redis, key, held); }, 150);

  let sawAcquired = null;
  const {acquired, result} = await withLock(
    redis,
    key,
    5_000,
    async (state) => { sawAcquired = state.acquired; return 're-read'; },
    {onBusy: 'waitForRelease', waitMs: 3_000}
  );

  assert.equal(acquired, false);
  assert.equal(sawAcquired, false, 'the waiter was told it held the lock');
  assert.equal(result, 're-read');
});

// What waitForRelease actually guarantees, stated plainly because it is easy to
// assume more: exactly one caller holds the lock, and no waiter starts before
// the holder has finished. Waiters are NOT serialised against each other - they
// all proceed together once the lock is free, which is why the mode is named
// for waiting rather than for excluding. See the note on withLock.
test('waitForRelease lets exactly one caller hold the lock, waiters start after it', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);
  const key = freshKey();

  let holders = 0;
  let holderFinishedAt = null;
  const waiterStarts = [];

  async function contend() {
    return withLock(redis, key, 5_000, async ({acquired}) => {
      if (acquired) {
        holders += 1;
        await new Promise((r) => setTimeout(r, 80));
        holderFinishedAt = Date.now();
      } else {
        waiterStarts.push(Date.now());
      }
    }, {onBusy: 'waitForRelease', waitMs: 5_000});
  }

  const results = await Promise.all([contend(), contend(), contend()]);

  assert.equal(holders, 1, `${holders} callers held the lock`);
  assert.equal(results.filter((r) => r.acquired).length, 1);
  assert.equal(waiterStarts.length, 2);

  for (const start of waiterStarts) {
    assert.ok(start >= holderFinishedAt, 'a waiter ran before the holder finished');
  }
});

// A typo in the mode name must not silently fall back to 'throw' and turn a
// deliberate wait into a lost job.
test('an unknown onBusy mode is refused', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);

  const error = await caughtAsync(
    () => withLock(redis, freshKey(), 5_000, async () => 'x', {onBusy: 'wait'})
  );

  assert.ok(error instanceof TypeError);
  assert.ok(error.message.includes('waitForRelease'));
});

// The mode to use when the waiters must not run either: the caller re-queues
// instead of proceeding. This is what the per-shop write lock will do.
test('in throw mode only one of several contenders runs at all', async (t) => {
  if (!redis) return t.skip(SKIP_MESSAGE);
  const key = freshKey();

  let ran = 0;
  let busy = 0;

  async function contend() {
    try {
      await withLock(redis, key, 5_000, async () => {
        ran += 1;
        await new Promise((r) => setTimeout(r, 60));
      });
    } catch (error) {
      if (error instanceof LockBusyError) busy += 1;
      else throw error;
    }
  }

  await Promise.all([contend(), contend(), contend()]);

  assert.equal(ran, 1);
  assert.equal(busy, 2);
});
