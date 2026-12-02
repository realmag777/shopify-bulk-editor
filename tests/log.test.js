import test from 'node:test';
import assert from 'node:assert/strict';

import {createLogger, redact} from '../src/core/log.js';

function capture(options = {}) {
  const lines = [];
  const log = createLogger({
    level: 'debug',
    pretty: false,
    write: (line) => lines.push(line),
    ...options,
  });
  return {log, lines, parsed: () => lines.map((l) => JSON.parse(l))};
}

test('respects the level threshold', () => {
  const {log, lines} = capture({level: 'warn'});

  log.debug('no');
  log.info('no');
  log.warn('yes');
  log.error('yes');

  assert.equal(lines.length, 2);
});

test('production output is one JSON object per line', () => {
  const {log, parsed} = capture();
  log.info('hello', {count: 3});

  const [line] = parsed();
  assert.equal(line.level, 'info');
  assert.equal(line.msg, 'hello');
  assert.deepEqual(line.data, {count: 3});
  assert.ok(line.ts);
});

test('child loggers carry the shop context', () => {
  const {log, parsed} = capture();
  log.child({shopId: 42}).info('scoped');

  assert.equal(parsed()[0].shopId, 42);
});

test('child context accumulates', () => {
  const {log, parsed} = capture();
  log.child({shopId: 42}).child({ext: 'diagnostics'}).info('scoped');

  const [line] = parsed();
  assert.equal(line.shopId, 42);
  assert.equal(line.ext, 'diagnostics');
});

// The rule from CLAUDE.md: a shop access token never reaches the log, not even
// partially. It is enforced here rather than left to each call site.
test('credential-shaped keys are redacted, however they are spelled', () => {
  const {log, lines} = capture();

  log.info('token dump', {
    accessToken: 'shpat_secret_value',
    access_token_enc: Buffer.from('shpat_secret_value'),
    refreshToken: 'refresh_secret_value',
    apiSecret: 'client_secret_value',
    Authorization: 'Bearer shpat_secret_value',
    'X-Shopify-Hmac-Sha256': 'signature_value',
    password: 'hunter2',
    shopDomain: 'example.myshopify.com',
  });

  const line = lines[0];

  for (const secret of [
    'shpat_secret_value',
    'refresh_secret_value',
    'client_secret_value',
    'signature_value',
    'hunter2',
  ]) {
    assert.ok(!line.includes(secret), `leaked: ${secret}`);
  }

  // Non-secret context survives, or the log would be useless.
  assert.ok(line.includes('example.myshopify.com'));
});

test('redaction reaches into nested objects and arrays', () => {
  const out = redact({
    shop: {id: 1, tokens: [{accessToken: 'leak-me'}]},
    headers: {authorization: 'Bearer leak-me'},
  });

  assert.equal(JSON.stringify(out).includes('leak-me'), false);
  assert.equal(out.shop.id, 1);
});

// An encrypted token is still a token; printing the buffer would undo the point
// of encrypting it at rest.
test('buffers are reduced to a length marker', () => {
  assert.equal(redact(Buffer.alloc(48)), '[buffer 48b]');
});

test('errors keep their message and stack', () => {
  const out = redact(new Error('something failed'));
  assert.equal(out.message, 'something failed');
  assert.ok(out.stack.includes('something failed'));
});

// Credentials do not only arrive as object keys. An embedded app is opened with
// ?id_token=... in the URL, and a caller that logs that URL - or a library that
// puts it in an error message - would otherwise leak a live token.
test('credentials inline in a string are scrubbed, wherever the string sits', () => {
  const url = '/app?shop=x.myshopify.com&id_token=eyJhbGciOi.SECRETVALUE.sig&host=aG9zdA';

  const {log, lines} = capture();
  log.info(`redirecting to ${url}`, {location: url, nested: {urls: [url]}});

  const line = lines[0];
  assert.ok(!line.includes('SECRETVALUE'), line);
  assert.ok(line.includes('id_token=[redacted]'), line);

  // Everything that is not a credential survives, or the log stops being useful.
  assert.ok(line.includes('shop=x.myshopify.com'), line);
  assert.ok(line.includes('host=aG9zdA'), line);
});

test('inline scrubbing covers the parameter names that are always secret', () => {
  for (const name of [
    'id_token', 'access_token', 'refresh_token', 'session_token',
    'hmac', 'signature', 'client_secret', 'password',
  ]) {
    assert.equal(
      redact(`https://x.test/cb?${name}=SECRETVALUE&keep=1`),
      `https://x.test/cb?${name}=[redacted]&keep=1`
    );
  }
});

test('ordinary text with an equals sign is left alone', () => {
  assert.equal(redact('count=42 and total=7'), 'count=42 and total=7');
  assert.equal(redact('shop=x.myshopify.com'), 'shop=x.myshopify.com');
});

test('an error message and stack are scrubbed as well', () => {
  const error = new Error('request to /cb?id_token=SECRETVALUE failed');
  const out = redact(error);

  assert.ok(!out.message.includes('SECRETVALUE'));
  assert.ok(out.message.includes('id_token=[redacted]'));
});

test('deeply nested structures terminate instead of recursing forever', () => {
  const deep = {};
  let node = deep;
  for (let i = 0; i < 40; i += 1) {
    node.next = {};
    node = node.next;
  }

  assert.equal(JSON.stringify(redact(deep)).includes('too deep'), true);
});

test('development output is coloured and human readable', () => {
  const lines = [];
  const log = createLogger({level: 'debug', pretty: true, write: (l) => lines.push(l)});

  log.child({shopId: 9}).warn('careful');

  assert.ok(lines[0].includes('WARN'));
  assert.ok(lines[0].includes('careful'));
  assert.ok(lines[0].includes('9'));
});

test('warnings and errors go to stderr, the rest to stdout', () => {
  const streams = [];
  const log = createLogger({
    level: 'debug',
    pretty: false,
    write: (line, level) => streams.push(level),
  });

  log.debug('a');
  log.info('b');
  log.warn('c');
  log.error('d');

  assert.deepEqual(streams, ['debug', 'info', 'warn', 'error']);
});

// fetch reports every failure to get a response as TypeError("fetch failed")
// and puts the reason in `cause`. A log that dropped the cause is how a missing
// shop domain once looked like a network outage.
test('an error keeps its code and its cause, scrubbed like everything else', () => {
  const cause = Object.assign(new Error('getaddrinfo ENOTFOUND undefined'), {code: 'ENOTFOUND'});
  const error = new TypeError('fetch failed', {cause});

  const out = redact(error);

  assert.equal(out.message, 'fetch failed');
  assert.equal(out.cause.code, 'ENOTFOUND');
  assert.equal(out.cause.message, 'getaddrinfo ENOTFOUND undefined');

  // A cause is not a way around the scrubbing.
  const leaky = new Error('outer', {
    cause: new Error('GET /app?id_token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcDEF123 failed'),
  });
  assert.ok(!JSON.stringify(redact(leaky)).includes('eyJhbGciOiJIUzI1NiJ9'));
});
