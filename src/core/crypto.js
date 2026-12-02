// AES-256-GCM for shop access tokens.
//
// Deliberately NOT adapted from sbe-reference/botoscope-engine/lib/helper.js: what
// that file calls encrypt_data is base64 with a salt, which is encoding, not
// encryption (SOURCES, section 1). This is a new module on node:crypto.
//
// Stored layout, one buffer:
//
//   [ iv: 12 bytes ][ auth tag: 16 bytes ][ ciphertext: n bytes ]
//
// GCM authenticates as well as encrypts, so a single flipped byte anywhere in
// the buffer makes decryption throw rather than return plausible garbage. That
// is the property we want for a credential: a corrupted token must fail loudly.
//
// The key never comes from here. It is passed in, so the same functions serve
// the process key from configuration and a throwaway key in a test.

import {createCipheriv, createDecipheriv, randomBytes} from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;   // 96 bits, the size GCM is defined for
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;  // AES-256

export class CryptoError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CryptoError';
  }
}

function assertKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== KEY_LENGTH) {
    throw new CryptoError(
      `Encryption key must be a ${KEY_LENGTH}-byte Buffer, got ` +
      (Buffer.isBuffer(key) ? `${key.length} bytes` : typeof key)
    );
  }
}

// Returns iv + tag + ciphertext as one Buffer, ready for a VARBINARY column.
export function encrypt(plaintext, key) {
  assertKey(key);
  if (typeof plaintext !== 'string') {
    throw new CryptoError(`Can only encrypt a string, got ${typeof plaintext}`);
  }

  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);

  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

export function decrypt(payload, key) {
  assertKey(key);
  if (!Buffer.isBuffer(payload)) {
    throw new CryptoError(`Can only decrypt a Buffer, got ${typeof payload}`);
  }
  // An empty plaintext is legitimate and produces exactly iv + tag, so the
  // minimum is "shorter than the header", not "no longer than it".
  if (payload.length < IV_LENGTH + TAG_LENGTH) {
    throw new CryptoError('Encrypted payload is too short to contain iv and tag');
  }

  const iv = payload.subarray(0, IV_LENGTH);
  const tag = payload.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
  const ciphertext = payload.subarray(IV_LENGTH + TAG_LENGTH);

  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);

  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    // The underlying message is "Unsupported state or unable to authenticate
    // data", which tells an operator nothing. Say what actually happened.
    throw new CryptoError(
      'Authentication failed: the payload was modified, or it was encrypted with a different key'
    );
  }
}

// Binds a key once so call sites read as encrypt(token) / decrypt(buffer).
export function createTokenCrypto(key) {
  assertKey(key);
  return {
    encrypt: (plaintext) => encrypt(plaintext, key),
    decrypt: (payload) => decrypt(payload, key),
  };
}

export function generateKey() {
  return randomBytes(KEY_LENGTH);
}

export {KEY_LENGTH, IV_LENGTH, TAG_LENGTH};
