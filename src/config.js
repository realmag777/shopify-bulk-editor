// Configuration: read the environment once, validate it, freeze it.
//
// Two sources feed this module, and the order matters. In development Shopify
// CLI injects SHOPIFY_API_KEY, SHOPIFY_API_SECRET, APP_URL/HOST, PORT and SCOPES
// straight into the process environment (DECISIONS S-11); .env supplies the
// database, Redis and the encryption key. dotenv never overwrites a variable
// that is already set, so the CLI always wins without any extra logic here.
//
// Anything missing is a startup failure, not a runtime surprise: we collect
// every problem and throw once, so a fresh checkout is fixed in a single pass
// instead of one variable per restart.

import dotenv from 'dotenv';

dotenv.config({quiet: true});

const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];

class ConfigError extends Error {
  constructor(problems) {
    super(
      'Invalid environment. Fix the following and start again:\n' +
      problems.map((p) => `  - ${p}`).join('\n') +
      '\n\nSee .env.example for what each variable expects.'
    );
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

// Returns the first variable of `names` that carries a non-empty value.
// Shopify CLI and .env disagree on names (APP_URL vs HOST, PORT vs SERVER_PORT),
// so every lookup goes through here rather than hardcoding one spelling.
function pick(env, names) {
  for (const name of names) {
    const value = env[name];
    if (value !== undefined && String(value).trim() !== '') {
      return String(value).trim();
    }
  }
  return undefined;
}

function requireValue(problems, env, names, hint) {
  const value = pick(env, names);
  if (value === undefined) {
    problems.push(`${names.join(' or ')} is not set - ${hint}`);
  }
  return value;
}

function requireInt(problems, env, names, hint) {
  const raw = pick(env, names);
  if (raw === undefined) {
    problems.push(`${names.join(' or ')} is not set - ${hint}`);
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    problems.push(`${names[0]} must be an integer, got "${raw}"`);
    return undefined;
  }
  return value;
}

// An integer the environment may leave out: `fallback` then. Set, it must be a
// whole number within [min, max].
function optionalInt(problems, env, name, {fallback, min, max}) {
  const raw = pick(env, [name]);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    problems.push(`${name} must be a whole number from ${min} to ${max}, got "${raw}"`);
    return undefined;
  }
  return value;
}

// The AES-256-GCM key for shop access tokens. A wrong length here means every
// stored token silently fails to decrypt later, so the check belongs at startup.
function readEncryptionKey(problems, env) {
  const raw = pick(env, ['ENCRYPTION_KEY']);
  if (raw === undefined) {
    problems.push('ENCRYPTION_KEY is not set - 32 random bytes, base64 encoded');
    return undefined;
  }

  let key;
  try {
    key = Buffer.from(raw, 'base64');
  } catch {
    problems.push('ENCRYPTION_KEY is not valid base64');
    return undefined;
  }

  if (key.length !== 32) {
    problems.push(
      `ENCRYPTION_KEY must decode to exactly 32 bytes for AES-256-GCM, got ${key.length}`
    );
    return undefined;
  }

  return key;
}

// The pinned Admin GraphQL API version is a decision, not a setting
// (DECISIONS D-034), so we also check that it looks like a version at all.
function readApiVersion(problems, env) {
  const value = pick(env, ['SHOPIFY_API_VERSION']);
  if (value === undefined) {
    problems.push('SHOPIFY_API_VERSION is not set - the pinned Admin API version, e.g. 2026-07');
    return undefined;
  }
  if (!/^\d{4}-\d{2}$/.test(value) && value !== 'unstable') {
    problems.push(`SHOPIFY_API_VERSION must look like 2026-07, got "${value}"`);
    return undefined;
  }
  return value;
}

// The prefix of every Redis key and queue this process uses (D-064, Q-034):
// words separated by colons, ending in one - sbe: unless REDIS_PREFIX says
// otherwise. The queues live under it, so one setting moves both. The tests
// set their own: the Redis is the running app's, and a job a test queues for
// real must never reach the live worker.
const REDIS_PREFIX_FORM = /^[a-z0-9][a-z0-9_-]*(?::[a-z0-9][a-z0-9_-]*)*:$/i;

function readRedisPrefix(problems, env) {
  const value = pick(env, ['REDIS_PREFIX']) ?? 'sbe:';
  if (!REDIS_PREFIX_FORM.test(value)) {
    problems.push(`REDIS_PREFIX must be words separated by colons and end with a colon, e.g. sbe:, got "${value}"`);
    return undefined;
  }
  return value;
}

// Log files (D-076, D-078): the lines the console prints, also in a file a day
// per process, kept LOG_RETENTION_DAYS days - 14 by default, 30 in production.
// LOG_DIR is where; a relative one is taken from the directory the process
// starts in, as .env is. LOG_DIR=off writes no file, and neither do tests
// unless they ask.
function readLogFiles(problems, env, nodeEnv) {
  const rawDir = pick(env, ['LOG_DIR']) ?? (nodeEnv === 'test' ? 'off' : 'logs');
  const dir = rawDir.toLowerCase() === 'off' ? null : rawDir;

  let retentionDays = nodeEnv === 'production' ? 30 : 14;
  const rawDays = pick(env, ['LOG_RETENTION_DAYS']);
  if (rawDays !== undefined) {
    const value = Number(rawDays);
    if (Number.isInteger(value) && value >= 1) {
      retentionDays = value;
    } else {
      problems.push(`LOG_RETENTION_DAYS must be a whole number of days, 1 or more, got "${rawDays}"`);
    }
  }
  return Object.freeze({dir, retentionDays});
}

// Whether the rights of people are enforced (stage 6, step 3; D-114 item 4):
// `enforce` unless ACCESS_RIGHTS says `open`. Open lets every staff member use
// every tool, as before stage 6 - an emergency rollback only, never a mode to
// run in (core/access/check.js).
export const ACCESS_MODES = Object.freeze(['enforce', 'open']);

function readAccessMode(problems, env) {
  const value = pick(env, ['ACCESS_RIGHTS']) ?? 'enforce';
  if (!ACCESS_MODES.includes(value)) {
    problems.push(`ACCESS_RIGHTS must be ${ACCESS_MODES.join(' or ')}, got "${value}"`);
    return undefined;
  }
  return value;
}

// `requireShopify: false` is for processes that legitimately have no Shopify
// credentials: `npm run migrate` touches only MariaDB, and in development the
// client id and secret arrive from Shopify CLI, which is not running for a
// migration. The database and crypto settings stay mandatory either way, so
// nothing important becomes optional by accident.
export function buildConfig(env = process.env, {requireShopify = true} = {}) {
  const problems = [];
  const shopifyProblems = requireShopify ? problems : [];

  const nodeEnv = pick(env, ['NODE_ENV']) ?? 'development';
  if (!['development', 'production', 'test'].includes(nodeEnv)) {
    problems.push(`NODE_ENV must be development, production or test, got "${nodeEnv}"`);
  }

  const logLevel = pick(env, ['LOG_LEVEL']) ?? 'info';
  if (!LOG_LEVELS.includes(logLevel)) {
    problems.push(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}, got "${logLevel}"`);
  }
  const logFiles = readLogFiles(problems, env, nodeEnv);

  const port = requireInt(problems, env, ['PORT', 'SERVER_PORT', 'BACKEND_PORT'],
    'the port the web process listens on');

  // Shopify. In dev these arrive from the CLI; in production they come from .env.
  const apiKey = requireValue(shopifyProblems, env, ['SHOPIFY_API_KEY'],
    'the app client ID (Shopify CLI provides it in dev)');
  const apiSecret = requireValue(shopifyProblems, env, ['SHOPIFY_API_SECRET'],
    'the app client secret, used for the Admin API and for webhook HMAC');
  const appUrl = requireValue(shopifyProblems, env, ['APP_URL', 'HOST'],
    'the public HTTPS URL of the app (Shopify CLI provides it in dev)');
  const apiVersion = readApiVersion(shopifyProblems, env);

  const scopesRaw = requireValue(shopifyProblems, env, ['SCOPES', 'SHOPIFY_SCOPES'],
    'comma-separated access scopes, must match shopify.app.toml');
  const scopes = scopesRaw
    ? scopesRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  // Database. This is the 'default' host: it lives in the environment and not in
  // the db_hosts table, because reading that table already needs a connection
  // (DECISIONS D-023).
  const dbHost = requireValue(problems, env, ['DB_HOST'], 'MariaDB host as seen from this process');
  const dbPort = requireInt(problems, env, ['DB_PORT'], 'MariaDB port');
  const dbUser = requireValue(problems, env, ['DB_USER'], 'application database user, normally sbe_app');
  const dbPassword = requireValue(problems, env, ['DB_PASSWORD'], 'password for DB_USER');
  const dbCoreName = pick(env, ['DB_CORE_NAME']) ?? 'sbe_core';
  const dbPoolMin = requireInt(problems, env, ['DB_POOL_MIN'], 'minimum knex pool size');
  const dbPoolMax = requireInt(problems, env, ['DB_POOL_MAX'], 'maximum knex pool size');

  if (dbPoolMin !== undefined && dbPoolMax !== undefined && dbPoolMin > dbPoolMax) {
    problems.push(`DB_POOL_MIN (${dbPoolMin}) must not exceed DB_POOL_MAX (${dbPoolMax})`);
  }

  const redisHost = requireValue(problems, env, ['REDIS_HOST'], 'Redis host as seen from this process');
  const redisPort = requireInt(problems, env, ['REDIS_PORT'], 'Redis port');
  const redisPassword = pick(env, ['REDIS_PASSWORD']);
  const redisPrefix = readRedisPrefix(problems, env);

  const encryptionKey = readEncryptionKey(problems, env);

  // The Partner API (stage 7, step 4b; S-90): what plan a shop is on. Both or
  // neither - without them the client is not configured, every check of a
  // plan fails as `not_configured`, the last copy holds and paid points wait
  // (R-7). The token is never logged: its key is scrubbed by name (log.js).
  const partnerToken = pick(env, ['PARTNER_API_TOKEN']) ?? '';
  const partnerOrgId = pick(env, ['PARTNER_ORG_ID']) ?? '';
  if ((partnerToken === '') !== (partnerOrgId === '')) {
    problems.push('PARTNER_API_TOKEN and PARTNER_ORG_ID go together: set both, or neither');
  }
  if (partnerOrgId !== '' && !/^\d+$/.test(partnerOrgId)) {
    problems.push('PARTNER_ORG_ID must be the number of the organisation, as in the address of the Partners Dashboard');
  }

  // How many jobs of a queue this process runs at once (D-087, stage 4: S-64,
  // PERF.md 9.7). write: one job per shop, so this is how many shops write at
  // once. sync: one full sync holds a slot for ~40 s. The webhook queue is not
  // here: it stays 1 until raising it is decided (Q-039).
  const writeConcurrency = optionalInt(problems, env, 'WRITE_CONCURRENCY', {fallback: 8, min: 1, max: 64});
  const syncConcurrency = optionalInt(problems, env, 'SYNC_CONCURRENCY', {fallback: 1, min: 1, max: 16});
  // preview: large previews built in the background (D-128) - reading only,
  // a slot a preview; its own queue, so a long sync never holds one up.
  const previewConcurrency = optionalInt(problems, env, 'PREVIEW_CONCURRENCY', {fallback: 2, min: 1, max: 16});
  // Rows of a preview built inside the request; more go to the queue preview
  // (D-128, R-256). 20 000 rows ≈ 1.2 s at 16 200 rows a second (S-96). 0 -
  // every preview in the background: the live check in development (R-259).
  const previewInlineMaxRows = optionalInt(problems, env, 'PREVIEW_INLINE_MAX_ROWS', {fallback: 20_000, min: 0, max: 10_000_000});

  const accessMode = readAccessMode(problems, env);

  if (problems.length > 0) {
    throw new ConfigError(problems);
  }

  return Object.freeze({
    env: nodeEnv,
    isProduction: nodeEnv === 'production',
    isDevelopment: nodeEnv === 'development',
    isTest: nodeEnv === 'test',
    port,
    logLevel,
    logFiles,

    shopify: Object.freeze({
      apiKey,
      apiSecret,
      appUrl: appUrl ? appUrl.replace(/\/+$/, '') : null,
      apiVersion,
      scopes: Object.freeze(scopes),
    }),

    db: Object.freeze({
      host: dbHost,
      port: dbPort,
      user: dbUser,
      password: dbPassword,
      coreName: dbCoreName,
      // Per-shop database names are built from the numeric shops.id and never
      // from anything that came in with a request (ARCHITECTURE, section 5).
      tenantPrefix: 'sbe_t_',
      pool: Object.freeze({min: dbPoolMin, max: dbPoolMax}),
    }),

    redis: Object.freeze({
      host: redisHost,
      port: redisPort,
      password: redisPassword,
      keyPrefix: redisPrefix,
      queuePrefix: `${redisPrefix}bull`,
    }),

    queues: Object.freeze({
      writeConcurrency,
      syncConcurrency,
      previewConcurrency,
      previewInlineMaxRows,
    }),

    access: Object.freeze({
      mode: accessMode,
    }),

    partner: Object.freeze({
      token: partnerToken,
      orgId: partnerOrgId,
    }),

    encryptionKey,
  });
}

export {ConfigError};

// Memoised access to the process configuration.
//
// Building is deliberately lazy: importing a module must not read the
// environment, or a unit test could never import core/crypto.js without a full
// production environment in place. The "fail at startup" rule is kept by
// server.js and worker.js, which call getConfig() as their first statement.
//
// Passing `env` explicitly always builds a fresh object and never touches the
// cache - that is the form tests use.
let cached = null;

export function getConfig(env, options = {}) {
  if (env !== undefined) {
    return buildConfig(env, options);
  }
  if (cached === null) {
    cached = buildConfig(process.env, options);
  }
  return cached;
}

// Drops the memoised configuration. Tests only.
export function resetConfig() {
  cached = null;
}

export default getConfig;
