// The database server checked at start (DECISIONS D-072, S-58): a binary log
// in the STATEMENT format refuses every write of a READ COMMITTED transaction
// (ERROR 1665), so a server with one must stop the web process and the worker
// from starting - loudly. ROW and MIXED are fine, and so is no binary log. A
// server that does not answer is waited for, not given up on (D-073): tried
// again every ten seconds, said in the log each time, and nothing starts
// until it answers.
//
// The verdict on made-up settings; the check itself on a stand-in server and
// on the real one of the tests; and a guard that both entry points run it
// before they serve a request or take a job.

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {
  ALLOWED_BINLOG_FORMATS,
  RETRY_EVERY_MS,
  DatabaseServerError,
  assertDatabaseServers,
  binlogProblem,
  readBinlogSettings,
} from '../src/core/db/server-checks.js';
import {getPool, closePools} from '../src/core/db/pool.js';
import {testConfig, silentLog, caughtAsync} from './helpers/env.js';

const config = testConfig();

test.after(async () => {
  await closePools();
});

// A server as the check sees it: the settings it answers with, or a failure.
const server = (answer) => ({
  pool: () => 'pool',
  read: async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  },
});

test('the binary log: off, or on as ROW or MIXED, is fine; on as STATEMENT is not', () => {
  assert.deepEqual(ALLOWED_BINLOG_FORMATS, ['ROW', 'MIXED']);
  for (const format of ['STATEMENT', 'ROW', 'MIXED', '']) {
    assert.equal(binlogProblem({logBin: false, format}), null, `log off, ${format || 'no format'}`);
  }
  assert.equal(binlogProblem({logBin: true, format: 'ROW'}), null);
  assert.equal(binlogProblem({logBin: true, format: 'MIXED'}), null);
  assert.equal(binlogProblem({logBin: true, format: 'mixed'}), null, 'the case of the name does not matter');

  const problem = binlogProblem({logBin: true, format: 'STATEMENT'});
  assert.match(problem, /binlog_format=STATEMENT/);
  assert.match(problem, /ERROR 1665/);
  assert.match(problem, /ROW or MIXED/);
  assert.match(binlogProblem({logBin: true, format: 'statement'}), /binlog_format=statement/);
  assert.match(binlogProblem({logBin: true, format: ''}), /binlog_format=unknown/, 'a format it cannot name is not taken');
});

test('a server with a STATEMENT binary log stops the start, and says why at error level', async () => {
  const log = silentLog();
  const error = await caughtAsync(() => assertDatabaseServers(config, {log, ...server({logBin: true, format: 'STATEMENT'})}));

  assert.ok(error instanceof DatabaseServerError);
  assert.deepEqual([error.hostKey, error.reason], ['default', 'binlog_format']);
  assert.match(error.message, /Database server "default" must not be used/);
  assert.match(error.message, /TROUBLESHOOTING item 30/);
  const errors = log.entries.filter((entry) => entry.level === 'error');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].m, error.message);
  assert.deepEqual(errors[0].d, {hostKey: 'default', logBin: true, binlogFormat: 'STATEMENT'});
});

test('ROW, MIXED or no binary log: the start goes on, and nothing is said', async () => {
  for (const settings of [{logBin: true, format: 'ROW'}, {logBin: true, format: 'MIXED'}, {logBin: false, format: 'STATEMENT'}]) {
    const log = silentLog();
    await assertDatabaseServers(config, {log, ...server(settings)});
    assert.deepEqual(log.entries, [], JSON.stringify(settings));
  }
});

// A server that is down: the time is a clock of the test's own, moved by the
// check's waits and by how long each try takes.
function downFor(tries, {tryTakesMs = 5, then = {logBin: false, format: 'MIXED'}} = {}) {
  let clock = 0;
  const waits = [];
  let asked = 0;
  return {
    waits,
    asked: () => asked,
    options: {
      pool: () => 'pool',
      now: () => clock,
      sleep: async (ms) => {
        waits.push(ms);
        clock += ms;
      },
      read: async () => {
        asked += 1;
        clock += tryTakesMs;
        if (asked <= tries) throw new Error('connect ECONNREFUSED 127.0.0.1:3320');
        return then;
      },
    },
  };
}

test('a server that does not answer is waited for: a try every 10 s, each said in the log, and the start goes on once it answers', async () => {
  const log = silentLog();
  const down = downFor(3);

  await assertDatabaseServers(config, {log, ...down.options});

  assert.equal(RETRY_EVERY_MS, 10_000);
  assert.equal(down.asked(), 4, 'three tries missed, the fourth answered');
  assert.deepEqual(down.waits, [9995, 9995, 9995], 'every 10 s from the start of each try');
  const warns = log.entries.filter((entry) => entry.level === 'warn');
  assert.equal(warns.length, 3, 'each missed try is said');
  assert.match(warns[0].m, /Database server "default" does not answer \(connect ECONNREFUSED 127\.0\.0\.1:3320\)\. Nothing starts until it does; trying again in 10 s/);
  assert.deepEqual(warns.map((entry) => entry.d.attempt), [1, 2, 3]);
  const answered = log.entries.find((entry) => entry.level === 'info');
  assert.match(answered.m, /answers; the start goes on/);
  assert.equal(answered.d.attempts, 4);
  assert.equal(log.entries.filter((entry) => entry.level === 'error').length, 0, 'waiting is not an error');
});

test('a try that took the whole interval is followed at once, not ten seconds later', async () => {
  const down = downFor(2, {tryTakesMs: 10_000});
  await assertDatabaseServers(config, {log: silentLog(), ...down.options});
  assert.deepEqual(down.waits, [0, 0]);
});

test('a server that never answers keeps the start waiting: the check neither passes nor throws', async () => {
  let settled = false;
  let tries = 0;
  let stop = null;
  const stopped = new Promise((resolve) => {
    stop = resolve;
  });
  const waiting = assertDatabaseServers(config, {
    log: silentLog(),
    pool: () => 'pool',
    read: async () => {
      tries += 1;
      throw new Error('connect ECONNREFUSED 127.0.0.1:3320');
    },
    // Fifty tries, then the test stops the clock: the check is left waiting.
    sleep: (ms) => (tries < 50 ? Promise.resolve(ms) : (stop(), new Promise(() => {}))),
  }).finally(() => {
    settled = true;
  });

  await stopped;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(tries, 50);
  assert.equal(settled, false, 'still waiting: no exit, no start');
  waiting.catch(() => {});
});

test('a server that answers slower than a try allows is cut at the timeout and tried again', async () => {
  const log = silentLog();
  let asked = 0;
  await assertDatabaseServers(config, {
    log,
    pool: () => 'pool',
    timeoutMs: 30,
    sleep: async () => {},
    read: () => {
      asked += 1;
      return asked === 1 ? new Promise(() => {}) : Promise.resolve({logBin: true, format: 'ROW'});
    },
  });
  assert.equal(asked, 2);
  assert.match(log.entries.find((entry) => entry.level === 'warn').m, /does not answer \(no answer in 30 ms\)/);
});

test('once it answers, a STATEMENT binary log still stops the start: waiting for it changes nothing', async () => {
  const log = silentLog();
  const down = downFor(2, {then: {logBin: true, format: 'STATEMENT'}});
  const error = await caughtAsync(() => assertDatabaseServers(config, {log, ...down.options}));

  assert.ok(error instanceof DatabaseServerError);
  assert.equal(error.reason, 'binlog_format');
  assert.deepEqual(log.entries.map((entry) => entry.level), ['warn', 'warn', 'info', 'error']);
});

test('every server the process will use is checked, and the first bad one is named', async () => {
  const asked = [];
  const error = await caughtAsync(() => assertDatabaseServers(config, {
    log: silentLog(),
    hostKeys: ['default', 'db2'],
    pool: (_config, hostKey) => hostKey,
    read: async (hostKey) => {
      asked.push(hostKey);
      return hostKey === 'db2' ? {logBin: true, format: 'STATEMENT'} : {logBin: true, format: 'ROW'};
    },
  }));
  assert.deepEqual(asked, ['default', 'db2']);
  assert.equal(error.hostKey, 'db2');
});

test('the tests\' own server passes: it is read the way the check reads it', async (t) => {
  let settings;
  try {
    settings = await readBinlogSettings(getPool(config, 'default'));
  } catch {
    return t.skip('MariaDB is not reachable - start it with "docker compose up -d"');
  }
  assert.equal(typeof settings.logBin, 'boolean');
  assert.match(settings.format, /^(ROW|MIXED|STATEMENT)$/);
  await assertDatabaseServers(config, {log: silentLog()});
});

// The check is worth nothing if a process starts without it. Read from the
// entry points themselves: each awaits it in main(), after the logger and
// before the first thing that serves or works.
test('the web process and the worker check the server before they serve a request or take a job', () => {
  for (const [file, firstWork] of [['src/server.js', 'app.listen('], ['src/worker.js', 'createWebhookWorker({']]) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    const main = source.slice(source.indexOf('async function main()'));
    assert.match(source, /import \{assertDatabaseServers\} from '\.\/core\/db\/server-checks\.js';/, file);
    const check = main.indexOf('await assertDatabaseServers(config, {log});');
    assert.ok(check > main.indexOf('const log = getLogger(config);'), `${file}: the check runs, with the logger`);
    assert.ok(check < main.indexOf(firstWork), `${file}: the check runs before ${firstWork}`);
  }
});
