import test from 'node:test';
import assert from 'node:assert/strict';

import {buildConfig, ConfigError} from '../src/config.js';
import {caught, testConfig} from './helpers/env.js';

// A complete, valid environment. Individual tests copy it and break one thing,
// so a failure names exactly what was broken.
function validEnv(overrides = {}) {
  return {
    NODE_ENV: 'development',
    PORT: '8150',
    LOG_LEVEL: 'debug',
    SHOPIFY_API_KEY: 'test-client-id',
    SHOPIFY_API_SECRET: 'test-client-secret',
    APP_URL: 'https://example.trycloudflare.com/',
    SHOPIFY_API_VERSION: '2026-07',
    SHOPIFY_SCOPES: 'read_products,write_products',
    DB_HOST: '127.0.0.1',
    DB_PORT: '3320',
    DB_USER: 'sbe_app',
    DB_PASSWORD: 'secret',
    DB_CORE_NAME: 'sbe_core',
    DB_POOL_MIN: '2',
    DB_POOL_MAX: '20',
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: '6380',
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    ...overrides,
  };
}

test('builds a frozen config from a valid environment', () => {
  const config = buildConfig(validEnv());

  assert.equal(config.env, 'development');
  assert.equal(config.isDevelopment, true);
  assert.equal(config.isProduction, false);
  assert.equal(config.port, 8150);
  assert.deepEqual([...config.shopify.scopes], ['read_products', 'write_products']);
  assert.equal(config.db.tenantPrefix, 'sbe_t_');
  assert.equal(config.redis.keyPrefix, 'sbe:');
  assert.equal(config.encryptionKey.length, 32);
  assert.ok(Object.isFrozen(config));
});

// Keys and queues live under one prefix (D-064, Q-034): the app's own sbe: by
// default, anything else from REDIS_PREFIX; the queues always under it, so one
// setting cannot leave the other behind.
test('the Redis prefix: sbe: by default with the queues under it, another one from REDIS_PREFIX', () => {
  const live = buildConfig(validEnv());
  assert.equal(live.redis.keyPrefix, 'sbe:');
  assert.equal(live.redis.queuePrefix, 'sbe:bull');

  const other = buildConfig(validEnv({REDIS_PREFIX: 'sbe-test:'}));
  assert.equal(other.redis.keyPrefix, 'sbe-test:');
  assert.equal(other.redis.queuePrefix, 'sbe-test:bull');

  for (const bad of ['sbe', 'sbe test:', 'sbe:*:', ':', 'sbe::', 'a:b']) {
    const error = caught(() => buildConfig(validEnv({REDIS_PREFIX: bad})));
    assert.ok(error instanceof ConfigError, JSON.stringify(bad));
    assert.match(error.message, /REDIS_PREFIX/);
  }
});

// How many jobs of a queue the worker runs at once (D-087): write 8 and sync 1
// unless the environment says otherwise. A value that is set must be a whole
// number in range - a typo has to stop the start, not quietly become a default.
test('queue concurrency: write 8, sync 1, preview 2 by default, and the rows of a preview built in the request 20 000 (D-128); whole numbers in range from the environment', () => {
  const defaults = buildConfig(validEnv());
  const fallback = {writeConcurrency: 8, syncConcurrency: 1, previewConcurrency: 2, previewInlineMaxRows: 20_000};
  assert.deepEqual({...defaults.queues}, fallback);
  assert.ok(Object.isFrozen(defaults.queues));
  assert.deepEqual({...buildConfig(validEnv({WRITE_CONCURRENCY: '', SYNC_CONCURRENCY: ' ', PREVIEW_CONCURRENCY: '', PREVIEW_INLINE_MAX_ROWS: ''})).queues}, fallback);

  const set = buildConfig(validEnv({WRITE_CONCURRENCY: '4', SYNC_CONCURRENCY: '2', PREVIEW_CONCURRENCY: '3', PREVIEW_INLINE_MAX_ROWS: '0'}));
  assert.deepEqual({...set.queues}, {writeConcurrency: 4, syncConcurrency: 2, previewConcurrency: 3, previewInlineMaxRows: 0});

  for (const [name, bad, from] of [
    ['WRITE_CONCURRENCY', '0', 1], ['WRITE_CONCURRENCY', '65', 1], ['WRITE_CONCURRENCY', '2.5', 1], ['WRITE_CONCURRENCY', 'eight', 1],
    ['SYNC_CONCURRENCY', '0', 1], ['SYNC_CONCURRENCY', '17', 1],
    ['PREVIEW_CONCURRENCY', '0', 1], ['PREVIEW_CONCURRENCY', '17', 1],
    ['PREVIEW_INLINE_MAX_ROWS', '-1', 0], ['PREVIEW_INLINE_MAX_ROWS', 'many', 0],
  ]) {
    const error = caught(() => buildConfig(validEnv({[name]: bad})));
    assert.ok(error instanceof ConfigError, `${name}=${bad}`);
    assert.match(error.message, new RegExp(`${name} must be a whole number from ${from} to`));
  }
});

// The rights of people (stage 6, step 3; D-114 item 4): enforced unless
// ACCESS_RIGHTS says open, an emergency rollback. Nothing set is enforce - a
// .env that does not know the variable must not open the app to everyone.
test('the rights: enforce when nothing is set, open only when said; anything else stops the start', () => {
  assert.equal(buildConfig(validEnv()).access.mode, 'enforce');
  assert.equal(buildConfig(validEnv({ACCESS_RIGHTS: ''})).access.mode, 'enforce');
  assert.equal(buildConfig(validEnv({ACCESS_RIGHTS: 'enforce'})).access.mode, 'enforce');
  assert.equal(buildConfig(validEnv({ACCESS_RIGHTS: 'open'})).access.mode, 'open');
  assert.equal(buildConfig(validEnv({NODE_ENV: 'production'})).access.mode, 'enforce');
  for (const bad of ['Open', 'off', 'yes', '1']) {
    const error = caught(() => buildConfig(validEnv({ACCESS_RIGHTS: bad})));
    assert.ok(error instanceof ConfigError, bad);
    assert.match(error.message, /ACCESS_RIGHTS must be enforce or open/);
  }
  // The tests run open - what most of them check is not rights - and the
  // tests of rights ask for enforce themselves.
  assert.equal(testConfig().access.mode, 'open');
});

// The tests share the running app's Redis; their prefix is their own.
test('the tests never use the app\'s Redis prefix', () => {
  const tests = testConfig();
  assert.equal(tests.redis.keyPrefix, 'sbe-test:');
  assert.ok(tests.redis.queuePrefix.startsWith(tests.redis.keyPrefix));
  assert.notEqual(tests.redis.keyPrefix, buildConfig(validEnv()).redis.keyPrefix);
});

test('strips the trailing slash from APP_URL', () => {
  const config = buildConfig(validEnv({APP_URL: 'https://example.com/'}));
  assert.equal(config.shopify.appUrl, 'https://example.com');
});

// Shopify CLI injects PORT, and only SERVER_PORT in some process layouts
// (DECISIONS S-11). Both spellings have to work.
test('accepts SERVER_PORT when PORT is absent', () => {
  const env = validEnv();
  delete env.PORT;
  env.SERVER_PORT = '9999';

  assert.equal(buildConfig(env).port, 9999);
});

test('accepts HOST as an alias for APP_URL', () => {
  const env = validEnv();
  delete env.APP_URL;
  env.HOST = 'https://tunnel.example.com';

  assert.equal(buildConfig(env).shopify.appUrl, 'https://tunnel.example.com');
});

test('accepts SCOPES as an alias for SHOPIFY_SCOPES', () => {
  const env = validEnv();
  delete env.SHOPIFY_SCOPES;
  env.SCOPES = 'read_products';

  assert.deepEqual([...buildConfig(env).shopify.scopes], ['read_products']);
});

test('reports every missing variable at once, not just the first', () => {
  const env = validEnv();
  delete env.DB_HOST;
  delete env.DB_PASSWORD;
  delete env.SHOPIFY_API_SECRET;

  const error = caught(() => buildConfig(env));
  assert.ok(error instanceof ConfigError);

  assert.equal(error.problems.length, 3);
  assert.ok(error.message.includes('DB_HOST'));
  assert.ok(error.message.includes('DB_PASSWORD'));
  assert.ok(error.message.includes('SHOPIFY_API_SECRET'));
});

test('treats an empty string as missing', () => {
  const error = caught(() => buildConfig(validEnv({DB_USER: '   '})));
  assert.ok(error instanceof ConfigError);
  assert.ok(error.message.includes('DB_USER'));
});

// A wrong-length key produces tokens that cannot be decrypted later, so the
// check has to happen at startup rather than at the first refresh.
test('rejects an encryption key that is not 32 bytes', () => {
  const error = caught(() => buildConfig(validEnv({
    ENCRYPTION_KEY: Buffer.alloc(16).toString('base64'),
  })));
  assert.ok(error instanceof ConfigError);
  assert.ok(error.message.includes('32 bytes'));
});

test('rejects an API version that is not a pinned date', () => {
  const error = caught(() => buildConfig(validEnv({SHOPIFY_API_VERSION: 'latest'})));
  assert.ok(error instanceof ConfigError);
  assert.ok(error.message.includes('2026-07'));
});

test('rejects a pool minimum larger than the maximum', () => {
  const error = caught(() => buildConfig(validEnv({DB_POOL_MIN: '50', DB_POOL_MAX: '10'})));
  assert.ok(error instanceof ConfigError);
  assert.ok(error.message.includes('DB_POOL_MIN'));
});

test('rejects a non-integer port', () => {
  const error = caught(() => buildConfig(validEnv({PORT: 'eight'})));
  assert.ok(error instanceof ConfigError);
  assert.ok(error.message.includes('PORT'));
});

test('defaults the core database name when it is not set', () => {
  const env = validEnv();
  delete env.DB_CORE_NAME;
  assert.equal(buildConfig(env).db.coreName, 'sbe_core');
});

export {validEnv};
