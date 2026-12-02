// What the database server must be for this code to be right, checked when a
// process starts - the web process and the worker both (DECISIONS D-072).
//
// The binary log. Transactions in READ COMMITTED - the edit's (I-092), and the
// mirror's once stage 4 starts (D-072, item 1) - cannot be written to a binary
// log in the STATEMENT format: InnoDB refuses every INSERT, UPDATE and DELETE
// of such a transaction with ERROR 1665 (S-58). ROW and MIXED take them. With
// the binary log off the format does not matter. A server that would refuse
// every edit is found here, at start, and the process does not start - rather
// than at the first edit a staff member makes.
//
// A server that does not answer is waited for (D-073): the check is tried
// again every ten seconds, each time said in the log, and the process starts
// no work until it passes. A process under nodemon that exited here would not
// come back by itself - a worker started before MariaDB in the morning would
// sit dead and miss what it was started for. Only a server that answers with
// a setting that is plainly wrong stops the start.

import {setTimeout as delay} from 'node:timers/promises';

import {getPool} from './pool.js';

export const ALLOWED_BINLOG_FORMATS = Object.freeze(['ROW', 'MIXED']);

// How long one try waits for the server, and how often a server that does not
// answer is tried again - and said so in the log.
export const CHECK_TIMEOUT_MS = 10_000;
export const RETRY_EVERY_MS = 10_000;

export class DatabaseServerError extends Error {
  constructor(hostKey, reason, message) {
    super(message);
    this.name = 'DatabaseServerError';
    this.hostKey = hostKey;
    this.reason = reason;
  }
}

// The binary log as a connection of the pool sees it. A new connection takes
// the server's global values, and this app sets neither for its sessions.
export async function readBinlogSettings(knexInstance) {
  const [rows] = await knexInstance.raw('SELECT @@log_bin AS log_bin, @@binlog_format AS binlog_format');
  return {
    logBin: Number(rows[0]?.log_bin) === 1,
    format: String(rows[0]?.binlog_format ?? '').toUpperCase(),
  };
}

// What is wrong with these settings, in words, or null when nothing is.
export function binlogProblem({logBin, format}) {
  if (!logBin) return null;
  if (ALLOWED_BINLOG_FORMATS.includes(String(format ?? '').toUpperCase())) return null;
  return `the binary log is on with binlog_format=${format || 'unknown'}. `
    + 'Transactions in READ COMMITTED cannot be written to it: InnoDB refuses them with ERROR 1665. '
    + `Set binlog_format to ${ALLOWED_BINLOG_FORMATS.join(' or ')} in the server's configuration and restart it`;
}

function withTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// The server's settings, once it answers. Until then a try every
// `retryEveryMs` - a try that took the whole interval is followed at once -
// and a warn for each one missed.
async function readWhenItAnswers(target, hostKey, {log, read, timeoutMs, retryEveryMs, sleep, now}) {
  const since = now();
  for (let attempt = 1; ; attempt += 1) {
    const started = now();
    try {
      const settings = await withTimeout(read(target), timeoutMs);
      if (attempt > 1) {
        log.info(`Database server "${hostKey}" answers; the start goes on`, {hostKey, attempts: attempt, waitedMs: now() - since});
      }
      return settings;
    } catch (error) {
      const wait = Math.max(0, retryEveryMs - (now() - started));
      log.warn(
        `Database server "${hostKey}" does not answer (${error.message}). `
          + `Nothing starts until it does; trying again in ${Math.round(wait / 1000)} s`,
        {hostKey, attempt, waitedMs: now() - since}
      );
      await sleep(wait);
    }
  }
}

// Checks every database server this process will use. Waits for one that
// does not answer (above); throws DatabaseServerError - after saying so at
// error level - for the first one whose settings must not be used. Only the
// default server exists today (pool.js).
export async function assertDatabaseServers(config, {
  log,
  hostKeys = ['default'],
  read = readBinlogSettings,
  pool = getPool,
  timeoutMs = CHECK_TIMEOUT_MS,
  retryEveryMs = RETRY_EVERY_MS,
  sleep = (ms) => delay(ms),
  now = () => Date.now(),
} = {}) {
  for (const hostKey of hostKeys) {
    const settings = await readWhenItAnswers(pool(config, hostKey), hostKey, {log, read, timeoutMs, retryEveryMs, sleep, now});

    const problem = binlogProblem(settings);
    if (problem) {
      const message = `Database server "${hostKey}" must not be used: ${problem} `
        + '(DECISIONS D-072, TROUBLESHOOTING item 30)';
      log.error(message, {hostKey, logBin: settings.logBin, binlogFormat: settings.format});
      throw new DatabaseServerError(hostKey, 'binlog_format', message);
    }
  }
}
