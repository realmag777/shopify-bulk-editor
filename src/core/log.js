// Origin: sbe-reference/botoscope-engine/lib/global_functions.js -> display_log,
// display_error (ADAPT).
//
// The donor put display_log and display_error on `global`. Here they are a
// module with levels and a bound context, because nothing in server code is
// allowed to be global (CLAUDE.md).
//
// Development prints coloured lines for a human; production prints one JSON
// object per line for a log collector (ARCHITECTURE, section 11).
//
// Access tokens must never reach the log, not even partially. That is not left
// to the caller's discipline: every value passed through here is walked and
// anything that looks like a credential is replaced before it is formatted.

import chalk from 'chalk';

import {createDailyLogFile} from './log-file.js';

const LEVELS = {debug: 10, info: 20, warn: 30, error: 40};

const LEVEL_COLOUR = {
  debug: chalk.gray,
  info: chalk.cyan,
  warn: chalk.yellow,
  error: chalk.red.bold,
};

// Keys whose value is replaced wholesale. Matched case-insensitively against
// the key name, as a substring, so accessToken, access_token_enc,
// refreshToken and X-Shopify-Access-Token are all covered.
const SECRET_KEY_PATTERN =
  /(token|secret|password|passwd|authorization|api[-_]?key|hmac|signature|cookie)/i;

const REDACTED = '[redacted]';
const MAX_DEPTH = 6;

// Credentials do not only arrive as object keys. A URL, a Location header or a
// library's error message can carry them inline - an embedded app is opened
// with ?id_token=... in the query string, and logging that URL would put a live
// token in the log however careful the call site was about its object keys.
//
// The list is deliberately narrow, naming parameters that are always secret, so
// that ordinary text with an "=" in it is left alone.
const SECRET_PARAM_PATTERN =
  /\b(id_token|session_token|access_token|refresh_token|subject_token|token|hmac|signature|client_secret|api_secret|password|passwd)=[^&\s"'#]+/gi;

// A bare JWT, with no parameter name in front of it.
//
// This is not hypothetical. @shopify/shopify-api builds its rejection message
// as `Failed to parse session token '<the entire token>': <reason>`, so any
// code that logs that error message logs a live credential - which is how a
// token ends up in a log written by someone who was careful about key names.
// Three base64url segments beginning with the standard `{"alg"` header.
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g;

export function scrubString(value) {
  return value
    .replace(JWT_PATTERN, '[jwt redacted]')
    .replace(SECRET_PARAM_PATTERN, (match) => {
      const name = match.slice(0, match.indexOf('='));
      return `${name}=${REDACTED}`;
    });
}

// An error the database gave: mysql2 marks it with the SQL state, the server's
// message or the statement.
function isDatabaseError(error) {
  return error.sqlState !== undefined || error.sqlMessage !== undefined || error.sql !== undefined;
}

// Only its code and number go to the log (D-078: of the merchant's data, the
// shop's domain and ids and nothing else). The text is where the data is:
// knex puts the whole statement with its values in the message - titles,
// prices - and MariaDB names the duplicate value itself. The stack keeps its
// frames, without the message line on top.
function databaseErrorForLog(error) {
  const said = `${error.code ?? 'database error'} (${error.errno ?? 'no errno'})`;
  const frames = typeof error.stack === 'string'
    ? error.stack.split('\n').filter((line) => /^\s+at /.test(line)).join('\n')
    : '';
  return {
    name: error.name,
    message: said,
    code: error.code ?? undefined,
    errno: error.errno ?? undefined,
    sqlState: error.sqlState ?? undefined,
    stack: frames ? `${error.name}: ${said}\n${frames}` : undefined,
  };
}

// Walks a value and replaces anything credential-shaped. Buffers are reduced to
// a length marker: an encrypted token is still a token, and printing it raw
// would defeat the point of encrypting it at rest.
function redact(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (depth > MAX_DEPTH) return '[too deep]';

  if (typeof value === 'string') return scrubString(value);
  if (Buffer.isBuffer(value)) return `[buffer ${value.length}b]`;
  if (value instanceof Error && isDatabaseError(value)) {
    const shown = databaseErrorForLog(value);
    if (value.cause !== undefined) shown.cause = redact(value.cause, depth + 1);
    return shown;
  }
  if (value instanceof Error) {
    // `code` and `cause` are where Node puts the reason a network call failed:
    // fetch reports everything as TypeError("fetch failed") and hides ENOTFOUND
    // or a TLS error one level down. Dropping them made a failed sync
    // undiagnosable from the log. The cause goes through redact() like
    // everything else, so it is scrubbed and depth-limited.
    return {
      name: value.name,
      message: scrubString(value.message),
      code: value.code ?? undefined,
      cause: value.cause !== undefined ? redact(value.cause, depth + 1) : undefined,
      stack: value.stack ? scrubString(value.stack) : undefined,
    };
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));

  if (typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = SECRET_KEY_PATTERN.test(key) ? REDACTED : redact(val, depth + 1);
    }
    return out;
  }

  return value;
}

const plain = (text) => text;

// `coloured: false` is the same line for a file, with no terminal colour codes.
function formatDev(level, message, context, data, coloured = true) {
  const paint = coloured
    ? {level: LEVEL_COLOUR[level], gray: chalk.gray, magenta: chalk.magenta, blue: chalk.blue}
    : {level: plain, gray: plain, magenta: plain, blue: plain};
  const time = new Date().toISOString().slice(11, 23);
  const shop = context.shopId !== undefined ? paint.magenta(` shop:${context.shopId}`) : '';
  const ext = context.ext !== undefined ? paint.blue(` ext:${context.ext}`) : '';
  const tail = data === undefined ? '' : ' ' + JSON.stringify(redact(data));
  // The message is scrubbed too: it is a string a caller built, and a caller
  // that interpolated a URL into it should not be able to leak a token.
  return `${paint.gray(time)} ${paint.level(level.toUpperCase().padEnd(5))}${shop}${ext} ${scrubString(String(message))}${tail}`;
}

function formatProd(level, message, context, data) {
  const line = {
    ts: new Date().toISOString(),
    level,
    msg: scrubString(String(message)),
    ...redact(context),
  };
  if (data !== undefined) line.data = redact(data);
  return JSON.stringify(line);
}

// `write` is injectable so tests can capture output without touching stdout.
// `file` - a log file (log-file.js) that gets every line as well: the same
// words, without colours in development, one JSON object in production.
export function createLogger({level = 'info', pretty = true, context = {}, write, file = null} = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const format = pretty ? formatDev : formatProd;
  const out = write ?? ((line, lvl) => {
    if (lvl === 'error' || lvl === 'warn') process.stderr.write(line + '\n');
    else process.stdout.write(line + '\n');
  });

  function emit(lvl, message, data) {
    if (LEVELS[lvl] < threshold) return;
    out(format(lvl, message, context, data), lvl);
    if (file) file.write(pretty ? formatDev(lvl, message, context, data, false) : formatProd(lvl, message, context, data));
  }

  return {
    level,
    context,
    debug: (message, data) => emit('debug', message, data),
    info: (message, data) => emit('info', message, data),
    warn: (message, data) => emit('warn', message, data),
    error: (message, data) => emit('error', message, data),

    // A logger bound to more context. This is how a shop context gets its
    // logger (ARCHITECTURE, section 6) and how an extension gets api.log.
    child(extra) {
      return createLogger({
        level,
        pretty,
        write: out,
        file,
        context: {...context, ...extra},
      });
    },
  };
}

// Process-wide logger, built from configuration on first use, and its file.
let rootLogger = null;
let rootFile = null;

// The first call builds it. `processName` - web or worker - is given by the
// entry points, which call this first; it names the process's log file
// (config.logFiles, D-076). A process that gives no name - the migration CLI,
// a one-off script - logs to the console only.
export function getLogger(config, {processName = null} = {}) {
  if (rootLogger === null) {
    const files = config.logFiles ?? null;
    rootFile = processName && files?.dir
      ? createDailyLogFile({dir: files.dir, name: processName, retentionDays: files.retentionDays})
      : null;
    rootLogger = createLogger({
      level: config.logLevel,
      pretty: !config.isProduction,
      file: rootFile,
    });
  }
  return rootLogger;
}

// Tests only.
export function resetLogger() {
  rootFile?.close();
  rootFile = null;
  rootLogger = null;
}

export {redact};
