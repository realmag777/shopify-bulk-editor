#!/usr/bin/env node
// Writes .env for an install on your own computer or a server: copies
// .env.example on the first run, sets the values given as KEY=value, and
// generates the database passwords and the encryption key on this machine.
// Secrets are never printed, and a secret already set is never changed - a new
// ENCRYPTION_KEY would make every stored shop token unreadable.
//
// Runs anywhere Docker runs, without Node on the computer:
//
//   docker run --rm -v "${PWD}:/app" -w /app node:26-slim node scripts/make-env.mjs APP_URL=https://... SHOPIFY_API_KEY=...
//
// (cmd.exe: use %cd% instead of ${PWD}.)

import fs from 'node:fs';
import {randomBytes} from 'node:crypto';

const FILE = '.env';
const base = fs.existsSync(FILE) ? fs.readFileSync(FILE, 'utf8') : fs.readFileSync('.env.example', 'utf8');
const lines = base.split(/\r?\n/);

function set(key, value, {keep = false} = {}) {
  const i = lines.findIndex((line) => line.startsWith(`${key}=`));
  if (i === -1) {
    lines.push(`${key}=${value}`);
    return;
  }
  if (keep && lines[i].length > key.length + 1) return;
  lines[i] = `${key}=${value}`;
}

// The defaults of an install in Docker; any of them can be given otherwise.
const DEFAULTS = {
  NODE_ENV: 'production', PORT: '8150', LOG_LEVEL: 'info', LOG_DIR: 'off',
  SHOPIFY_API_VERSION: '2026-07', SHOPIFY_SCOPES: 'read_products,write_products',
  DB_HOST: 'mariadb', DB_PORT: '3306', DB_USER: 'sbe_app', DB_CORE_NAME: 'sbe_core', DB_POOL_MIN: '2', DB_POOL_MAX: '20',
  REDIS_HOST: 'redis', REDIS_PORT: '6379',
};
for (const [key, value] of Object.entries(DEFAULTS)) set(key, value, {keep: true});

for (const pair of process.argv.slice(2)) {
  const at = pair.indexOf('=');
  if (at < 1) {
    console.error(`Not KEY=value: ${pair}`);
    process.exit(1);
  }
  set(pair.slice(0, at), pair.slice(at + 1));
}

set('DB_PASSWORD', randomBytes(24).toString('hex'), {keep: true});
set('MARIADB_ROOT_PASSWORD', randomBytes(24).toString('hex'), {keep: true});
set('ENCRYPTION_KEY', randomBytes(32).toString('base64'), {keep: true});

fs.writeFileSync(FILE, lines.join('\n'));
const empty = ['APP_URL', 'SHOPIFY_API_KEY', 'SHOPIFY_API_SECRET']
  .filter((key) => !lines.some((line) => line.startsWith(`${key}=`) && line.length > key.length + 1));
console.log(`.env written. Secrets generated and kept.${empty.length ? ` Still empty: ${empty.join(', ')}.` : ''}`);
