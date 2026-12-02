// Logs in a file a day beside the console (D-076, D-078): the file, its day,
// how long it is kept, and what may be in a line - the shop's domain and ids,
// never the merchant's data, never a secret.

import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {createDailyLogFile, logFileName} from '../src/core/log-file.js';
import {createLogger, getLogger, resetLogger} from '../src/core/log.js';
import {buildConfig, ConfigError} from '../src/config.js';
import {testEnv} from './helpers/env.js';

const freshDir = () => mkdtempSync(join(tmpdir(), 'sbe-log-test-'));
const at = (iso) => () => new Date(iso);
const lines = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean);

test('a line goes to <name>-<UTC day>.log, and the file changes at UTC midnight', () => {
  const dir = freshDir();
  try {
    let now = new Date('2026-09-25T23:59:59.500Z');
    const file = createDailyLogFile({dir, name: 'worker', retentionDays: 14, now: () => now});
    file.write('first');
    now = new Date('2026-09-26T00:00:00.100Z');
    file.write('second');
    file.close();

    assert.deepEqual(readdirSync(dir).sort(), ['worker-2026-09-25.log', 'worker-2026-09-26.log']);
    assert.deepEqual(lines(join(dir, 'worker-2026-09-25.log')), ['first']);
    assert.deepEqual(lines(join(dir, 'worker-2026-09-26.log')), ['second']);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('a day starts by removing this process\'s files older than the days kept - by the day in the name', () => {
  const dir = freshDir();
  try {
    const own = ['2026-09-10', '2026-09-11', '2026-09-12', '2026-09-24'].map((day) => logFileName('worker', day));
    const others = [logFileName('web', '2026-09-01'), 'worker-notes.txt', 'worker-2026-09-01.log.bak'];
    for (const name of [...own, ...others]) writeFileSync(join(dir, name), 'old\n');

    // 14 days kept, today included: 2026-09-12 is the oldest kept.
    const file = createDailyLogFile({dir, name: 'worker', retentionDays: 14, now: at('2026-09-25T10:00:00Z')});
    file.write('today');
    file.close();

    assert.deepEqual(readdirSync(dir).sort(), [
      'web-2026-09-01.log',
      'worker-2026-09-01.log.bak',
      'worker-2026-09-12.log',
      'worker-2026-09-24.log',
      'worker-2026-09-25.log',
      'worker-notes.txt',
    ]);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('a file that cannot be written is said once, and the process goes on without it', () => {
  const said = [];
  const broken = {
    mkdirSync() {},
    openSync: () => 7,
    readdirSync: () => [],
    unlinkSync() {},
    closeSync() {},
    writeSync() {
      throw Object.assign(new Error('no space left'), {code: 'ENOSPC'});
    },
  };
  const file = createDailyLogFile({dir: 'anywhere', name: 'web', retentionDays: 1, fs: broken, onError: (error) => said.push(error.code)});
  assert.doesNotThrow(() => file.write('one'));
  assert.doesNotThrow(() => file.write('two'));
  assert.deepEqual(said, ['ENOSPC']);
});

test('only a plain name and a whole number of days', () => {
  assert.throws(() => createDailyLogFile({dir: '.', name: '../etc', retentionDays: 14}), TypeError);
  assert.throws(() => createDailyLogFile({dir: '.', name: 'worker', retentionDays: 0}), TypeError);
});

test('the file gets the console\'s line: plain words in development, JSON in production, the same threshold', () => {
  const written = [];
  const file = {write: (line) => written.push(line)};

  const dev = createLogger({level: 'info', pretty: true, write: () => {}, file}).child({shopId: 1});
  dev.debug('not at info');
  dev.info('Write job done', {ms: 1200});
  assert.equal(written.length, 1);
  assert.doesNotMatch(written[0], /\u001b\[/, 'no terminal colour codes in a file');
  assert.match(written[0], /INFO {2}shop:1 Write job done \{"ms":1200\}$/);

  written.length = 0;
  const prod = createLogger({level: 'info', pretty: false, write: () => {}, file});
  prod.warn('Write job slow', {ms: 8400});
  assert.deepEqual(JSON.parse(written[0]).data, {ms: 8400});
});

// A knex error as it reaches a catch: the statement with its values in the
// message, MariaDB's own text beside it.
function databaseError() {
  return Object.assign(
    new Error("insert into `sbe_t_1`.`products` (`title`, `price_min`) values ('Secret Snowboard', 885.95) - Duplicate entry 'Secret Snowboard' for key 'handle'"),
    {code: 'ER_DUP_ENTRY', errno: 1062, sqlState: '23000', sqlMessage: "Duplicate entry 'Secret Snowboard' for key 'handle'", sql: 'insert into ...'}
  );
}

test('a database error goes to the log by code and number, without its text: the text carries the merchant\'s data', () => {
  const console = [];
  const written = [];
  const log = createLogger({level: 'debug', pretty: true, write: (line) => console.push(line), file: {write: (line) => written.push(line)}});
  log.error('Mirror not written from a mutation answer', {productId: 42, error: databaseError()});

  for (const line of [...console, ...written]) {
    assert.match(line, /ER_DUP_ENTRY \(1062\)/);
    assert.match(line, /"productId":42/);
    assert.doesNotMatch(line, /Secret Snowboard/);
    assert.doesNotMatch(line, /885\.95/);
    assert.doesNotMatch(line, /insert into/);
    assert.match(line, / at /, 'the stack keeps its frames');
  }
});

test('an error that is not the database\'s keeps its message; a token in it is still scrubbed', () => {
  const written = [];
  const log = createLogger({level: 'debug', pretty: false, write: () => {}, file: {write: (line) => written.push(line)}});
  log.warn('Admin API request got no response', {error: new Error('fetch failed ?id_token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl')});
  const {data} = JSON.parse(written[0]);
  assert.match(data.error.message, /fetch failed/);
  assert.doesNotMatch(written[0], /eyJhbGci/);
});

test('settings: logs/ by default, off in tests and on request, 14 days kept - 30 in production', () => {
  const dev = buildConfig(testEnv({NODE_ENV: 'development'}));
  assert.deepEqual({...dev.logFiles}, {dir: 'logs', retentionDays: 14});
  const prod = buildConfig(testEnv({NODE_ENV: 'production'}));
  assert.deepEqual({...prod.logFiles}, {dir: 'logs', retentionDays: 30});
  assert.equal(buildConfig(testEnv()).logFiles.dir, null, 'tests write no file');
  assert.equal(buildConfig(testEnv({NODE_ENV: 'development', LOG_DIR: 'OFF'})).logFiles.dir, null);
  assert.deepEqual({...buildConfig(testEnv({NODE_ENV: 'production', LOG_DIR: '/var/log/sbe', LOG_RETENTION_DAYS: '7'})).logFiles}, {dir: '/var/log/sbe', retentionDays: 7});
  for (const days of ['0', '-3', '1.5', 'week']) {
    assert.throws(() => buildConfig(testEnv({LOG_RETENTION_DAYS: days})), (error) => error instanceof ConfigError && /LOG_RETENTION_DAYS/.test(error.message), days);
  }
});

test('the process logger writes its file only when the entry point names the process', () => {
  const dir = freshDir();
  const config = buildConfig(testEnv({NODE_ENV: 'development', LOG_DIR: dir, LOG_LEVEL: 'error'}));
  try {
    resetLogger();
    getLogger(config).error('unnamed: console only');
    assert.deepEqual(readdirSync(dir), []);

    resetLogger();
    getLogger(config, {processName: 'worker'}).error('named: console and file');
    const [name] = readdirSync(dir);
    assert.match(name, /^worker-\d{4}-\d{2}-\d{2}\.log$/);
    assert.match(readFileSync(join(dir, name), 'utf8'), /named: console and file/);
  } finally {
    resetLogger();
    if (existsSync(dir)) rmSync(dir, {recursive: true, force: true});
  }
});
