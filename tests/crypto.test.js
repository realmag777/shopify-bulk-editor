import test from 'node:test';
import assert from 'node:assert/strict';

import {
  encrypt,
  decrypt,
  createTokenCrypto,
  generateKey,
  CryptoError,
  IV_LENGTH,
  TAG_LENGTH,
} from '../src/core/crypto.js';
import {caught} from './helpers/env.js';

const KEY = Buffer.alloc(32, 0xab);
// A made-up token of the real shape. Joined at run time, so that a scanner of
// secrets (GitHub push protection) does not take the test for a leak.
const TOKEN = ['shpat', '0123456789abcdef0123456789abcdef'].join('_');

test('encrypts and decrypts back to the original string', () => {
  const encrypted = encrypt(TOKEN, KEY);
  assert.equal(decrypt(encrypted, KEY), TOKEN);
});

test('the ciphertext does not contain the plaintext', () => {
  const encrypted = encrypt(TOKEN, KEY);
  assert.ok(!encrypted.toString('latin1').includes(TOKEN));
  assert.ok(!encrypted.toString('utf8').includes('shpat_'));
});

test('layout is iv + tag + ciphertext', () => {
  const encrypted = encrypt('x', KEY);
  assert.equal(encrypted.length, IV_LENGTH + TAG_LENGTH + 1);
});

// A fresh IV every time: two encryptions of one token must not look alike, or
// an observer of the database learns which shops share a value.
test('the same plaintext encrypts differently every time', () => {
  const a = encrypt(TOKEN, KEY);
  const b = encrypt(TOKEN, KEY);

  assert.notEqual(a.toString('base64'), b.toString('base64'));
  assert.equal(decrypt(a, KEY), decrypt(b, KEY));
});

// The point of GCM here: tampering is detected rather than producing garbage
// that some later code might treat as a token.
test('flipping one byte of the ciphertext makes decryption fail', () => {
  const encrypted = encrypt(TOKEN, KEY);
  const tampered = Buffer.from(encrypted);
  tampered[tampered.length - 1] ^= 0x01;

  const error = caught(() => decrypt(tampered, KEY));
  assert.ok(error instanceof CryptoError);
  assert.ok(error.message.includes('Authentication failed'));
});

test('flipping one byte of the iv makes decryption fail', () => {
  const encrypted = encrypt(TOKEN, KEY);
  const tampered = Buffer.from(encrypted);
  tampered[0] ^= 0x01;

  assert.throws(() => decrypt(tampered, KEY), CryptoError);
});

test('flipping one byte of the auth tag makes decryption fail', () => {
  const encrypted = encrypt(TOKEN, KEY);
  const tampered = Buffer.from(encrypted);
  tampered[IV_LENGTH] ^= 0x01;

  assert.throws(() => decrypt(tampered, KEY), CryptoError);
});

test('a different key cannot decrypt', () => {
  const encrypted = encrypt(TOKEN, KEY);
  assert.throws(() => decrypt(encrypted, Buffer.alloc(32, 0xcd)), CryptoError);
});

test('rejects a key of the wrong length', () => {
  assert.throws(() => encrypt(TOKEN, Buffer.alloc(16)), CryptoError);
  assert.throws(() => decrypt(encrypt(TOKEN, KEY), Buffer.alloc(31)), CryptoError);
});

test('rejects a payload too short to hold even the iv and tag', () => {
  assert.throws(() => decrypt(Buffer.alloc(IV_LENGTH + TAG_LENGTH - 1), KEY), CryptoError);
});

test('rejects non-string input and non-buffer payloads', () => {
  assert.throws(() => encrypt(12345, KEY), CryptoError);
  assert.throws(() => decrypt('not a buffer', KEY), CryptoError);
});

test('round-trips unicode and empty strings', () => {
  for (const value of ['', 'clé d’accès', '🔐 token', 'a'.repeat(900)]) {
    assert.equal(decrypt(encrypt(value, KEY), KEY), value);
  }
});

test('createTokenCrypto binds the key', () => {
  const tokenCrypto = createTokenCrypto(KEY);
  assert.equal(tokenCrypto.decrypt(tokenCrypto.encrypt(TOKEN)), TOKEN);
});

test('generateKey produces a usable 32-byte key', () => {
  const key = generateKey();
  assert.equal(key.length, 32);
  assert.equal(decrypt(encrypt(TOKEN, key), key), TOKEN);
});
