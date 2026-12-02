// A transaction run again after a lock conflict (Q-037, D-072): only on
// ER_LOCK_DEADLOCK (1213) and ER_CHECKREAD (1020), at most three runs in all,
// with a short pause between them. Everything else is thrown at once.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  withTransactionRetry,
  transactionPause,
  isRetryableTransactionError,
  RETRYABLE_ERRNOS,
  TRANSACTION_ATTEMPTS,
} from '../src/core/db/retry.js';

// The shape mysql2 gives a server error: a code and a number.
const serverError = (errno, code) => Object.assign(new Error(`server said ${code}`), {errno, code});
const DEADLOCK = () => serverError(1213, 'ER_LOCK_DEADLOCK');
const CHECKREAD = () => serverError(1020, 'ER_CHECKREAD');

// A run that fails with the given errors in turn, then returns 'done'.
function scripted(...failures) {
  const calls = [];
  const run = async (attempt) => {
    calls.push(attempt);
    const failure = failures[calls.length - 1];
    if (failure) throw failure();
    return 'done';
  };
  return {run, calls};
}

const noWait = () => {
  const pauses = [];
  return {pauses, sleep: async (ms) => { pauses.push(ms); }};
};

test('the numbers: 1213 and 1020 are retried, three runs in all', () => {
  assert.deepEqual([...RETRYABLE_ERRNOS], [1213, 1020]);
  assert.equal(TRANSACTION_ATTEMPTS, 3);
  assert.equal(isRetryableTransactionError(DEADLOCK()), true);
  assert.equal(isRetryableTransactionError(CHECKREAD()), true);
  assert.equal(isRetryableTransactionError(serverError(1062, 'ER_DUP_ENTRY')), false);
  assert.equal(isRetryableTransactionError(null), false);
});

test('a transaction that succeeds runs once and says nothing', async () => {
  const {run, calls} = scripted();
  const retries = [];
  const {sleep, pauses} = noWait();
  assert.equal(await withTransactionRetry(run, {sleep, onRetry: (r) => retries.push(r)}), 'done');
  assert.deepEqual(calls, [1]);
  assert.deepEqual(retries, []);
  assert.deepEqual(pauses, []);
});

test('a deadlock and a changed-since-read are run again after a pause', async () => {
  for (const failure of [DEADLOCK, CHECKREAD]) {
    const {run, calls} = scripted(failure);
    const retries = [];
    const {sleep, pauses} = noWait();
    const result = await withTransactionRetry(run, {sleep, pause: (attempt) => attempt * 100, onRetry: (r) => retries.push(r)});
    assert.equal(result, 'done');
    assert.deepEqual(calls, [1, 2]);
    assert.equal(retries.length, 1);
    assert.equal(retries[0].attempt, 1);
    assert.equal(retries[0].error.errno, failure().errno);
    assert.deepEqual(pauses, [100]);
  }
});

test('after three runs the last error is thrown', async () => {
  const {run, calls} = scripted(DEADLOCK, CHECKREAD, DEADLOCK, DEADLOCK);
  const retries = [];
  const {sleep, pauses} = noWait();
  await assert.rejects(
    withTransactionRetry(run, {sleep, pause: () => 1, onRetry: (r) => retries.push(r)}),
    (error) => error.errno === 1213
  );
  assert.deepEqual(calls, [1, 2, 3]);
  assert.deepEqual(retries.map((r) => r.attempt), [1, 2]);
  assert.deepEqual(pauses, [1, 1]);
});

test('anything else is thrown at once: duplicate key, lock wait timeout, a bug', async () => {
  const others = [
    () => serverError(1062, 'ER_DUP_ENTRY'),
    () => serverError(1205, 'ER_LOCK_WAIT_TIMEOUT'),
    () => new TypeError('a bug'),
  ];
  for (const failure of others) {
    const {run, calls} = scripted(failure);
    const {sleep, pauses} = noWait();
    await assert.rejects(withTransactionRetry(run, {sleep}), (error) => error.message === failure().message);
    assert.deepEqual(calls, [1]);
    assert.deepEqual(pauses, []);
  }
});

test('the pause: 20-59 ms before the second run, 60-99 ms before the third', () => {
  assert.equal(transactionPause(1, () => 0), 20);
  assert.equal(transactionPause(1, () => 0.999), 59);
  assert.equal(transactionPause(2, () => 0), 60);
  assert.equal(transactionPause(2, () => 0.999), 99);
});
