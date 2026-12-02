// A transaction run again when the server gave up on it for a lock (Q-037,
// D-072).
//
// Two answers mean exactly that. ER_LOCK_DEADLOCK (1213): two transactions
// waited for each other and the server rolled one back. ER_CHECKREAD (1020): on
// MariaDB from 11.6.2 a REPEATABLE READ transaction touched a row changed after
// its snapshot. Either way the server has already rolled the whole transaction
// back, so running it again from the start is safe - as long as it does
// nothing outside the database. Only such transactions are passed here.
//
// Everything else is thrown at once: a duplicate key, a lock wait timeout or a
// lost connection is not a race that a second run would win.

import {setTimeout as delay} from 'node:timers/promises';

export const RETRYABLE_ERRNOS = Object.freeze([1213, 1020]);

// Three runs in all. Past that the contention is not a moment's bad luck, and
// the caller - a queue job with its own attempts, or an HTTP request - is the
// right one to decide.
export const TRANSACTION_ATTEMPTS = 3;

export function isRetryableTransactionError(error) {
  return RETRYABLE_ERRNOS.includes(error?.errno);
}

// 20-59 ms before the second run, 60-99 ms before the third. The random part
// keeps the two losers of one deadlock from meeting again in step.
export function transactionPause(attempt, random = Math.random) {
  return (attempt === 1 ? 20 : 60) + Math.floor(random() * 40);
}

// `run` starts a whole transaction and returns its result. `onRetry` hears of
// each run that is repeated - {attempt, error} - so the caller can log it.
export async function withTransactionRetry(run, {
  attempts = TRANSACTION_ATTEMPTS,
  pause = transactionPause,
  sleep = delay,
  onRetry = null,
} = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run(attempt);
    } catch (error) {
      if (attempt >= attempts || !isRetryableTransactionError(error)) throw error;
      onRetry?.({attempt, error});
      await sleep(pause(attempt));
    }
  }
}
