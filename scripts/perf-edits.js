// Stage 4, step 2: "100 edits in a row" through the real HTTP API (PLAN,
// stage 4; D-078, point 1).
//
//   node scripts/perf-edits.js --base http://127.0.0.1:<web port> [--count 100] [--seed 20260925] [--field price|title]
//   node scripts/perf-edits.js --dry-run [--count 100]
//
// The path is the page's: POST /api/changes -> journal -> write queue -> the
// running worker -> Shopify -> the product's webhook back. The script stands
// where the browser stands, talking to the web process directly - the tunnel
// and the CLI's proxy are dev plumbing that production does not have.
//
// It refuses to run unless the app runs in development, Shopify itself calls
// the store a development store (shop.plan.partnerDevelopment, S-60) and
// exactly one shop is active - the same guards as the seed generator.
//
// The session token is minted here the way Shopify mints App Bridge's: HS256
// over the app's secret, 60 seconds, `dest` the shop. Its `sub` is
// 'perf-script', which the journal records as the author (batches.actor), so
// the measurement never mixes with a person's edits. In development that is
// the test subject, not a person (D-117 item 2): no online exchange, its own
// rows of rights. The token is never printed, and neither is anything else
// from .env.
//
// The edits: variant prices of seed products with one variant (SKU
// SEED-<seed>-..., the evening's catalogue by default - not seed 1, whose
// shift is watched on its own), none edited before, raised by 10% in integer
// cents. A price is a variant write, which starts no 12-hour series (S-61), so
// the morning's shift measurement of the seed catalogue is left alone.
// `--field title` edits product titles instead (productUpdate) - a product
// write, so its products are named in the output for the shift checks.
//
// It prints ids, counts and times; the per-step numbers come from the worker's
// own "Write job" lines (I-097) in its log file.

import {createHmac, randomBytes, randomUUID} from 'node:crypto';
import {readFileSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

import {TEST_SUBJECT_ID} from '../src/core/access/check.js';

export const DEFAULT_COUNT = 100;
export const MAX_COUNT = 200;
export const PERF_ACTOR = TEST_SUBJECT_ID;
export const TOKEN_SECONDS = 60;
export const DEFAULT_SEED = 20260925;
export const seedSkuPrefix = (seed) => `SEED-${seed}-`;
export const FIELDS = Object.freeze(['price', 'title']);
export const TITLE_MARK = ' (perf)';
const POLL_EVERY_MS = 1_000;
const POLL_FOR_MS = 15 * 60_000;
const FINAL = new Set(['applied', 'failed', 'conflict', 'discarded']);

const b64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

// An ID token as Shopify mints it (tests/session-token.test.js mints them the
// same way): the library checks the signature, aud, exp and nbf.
export function mintSessionToken({apiKey, apiSecret, shopDomain, sub = PERF_ACTOR, now = Date.now()}) {
  const seconds = Math.floor(now / 1000);
  const payload = {
    iss: `https://${shopDomain}/admin`,
    dest: `https://${shopDomain}`,
    aud: apiKey,
    sub,
    exp: seconds + TOKEN_SECONDS,
    nbf: seconds,
    iat: seconds,
    jti: randomUUID(),
    sid: randomBytes(32).toString('hex'),
  };
  const head = b64url({alg: 'HS256', typ: 'JWT'});
  const body = b64url(payload);
  const signature = createHmac('sha256', apiSecret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${signature}`;
}

// Prices as integer cents - a float would get 1.1 x 19.99 wrong somewhere. The
// mirror keeps four places ("395.1200", MONEY_MIRROR_DIGITS); anything finer
// than a cent is not a price this measurement expects.
export function toCents(price) {
  const match = /^(\d+)(?:\.(\d{1,2})(00)?)?$/.exec(String(price));
  if (!match) throw new RangeError(`Not a price: ${price}`);
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}

export const fromCents = (cents) => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;

// A title that is still one line and within 255 characters (S-53).
export function nextTitle(title) {
  const next = `${String(title).trim()}${TITLE_MARK}`;
  if (/[\u0000-\u001f\u007f]/.test(next) || [...next].length > 255) throw new RangeError('The title cannot take the mark');
  return next;
}

// Up 10%, half up to the cent.
export function nextPrice(price) {
  const cents = toCents(price);
  const raised = Math.floor((cents * 11 + 5) / 10);
  return fromCents(raised === cents ? cents + 1 : raised);
}

export function argsFrom(argv) {
  const args = {count: DEFAULT_COUNT, base: null, dryRun: false, seed: DEFAULT_SEED, field: 'price'};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--count') args.count = Number(argv[++i]);
    else if (argv[i] === '--base') args.base = argv[++i];
    else if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--seed') args.seed = Number(argv[++i]);
    else if (argv[i] === '--field') args.field = argv[++i];
    else throw new Error(`Unknown argument ${argv[i]}`);
  }
  if (!Number.isInteger(args.count) || args.count < 1 || args.count > MAX_COUNT) {
    throw new RangeError(`--count must be a whole number from 1 to ${MAX_COUNT}`);
  }
  if (!Number.isSafeInteger(args.seed) || args.seed < 1) throw new RangeError('--seed must be a positive whole number');
  if (!FIELDS.includes(args.field)) throw new RangeError(`--field must be one of ${FIELDS.join(', ')}`);
  if (!args.dryRun && !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(args.base ?? '')) {
    throw new Error('--base must be the web process on this machine, http://127.0.0.1:<port>');
  }
  return args;
}

export function summary(values) {
  if (values.length === 0) return {n: 0};
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return {n: sorted.length, median: at(0.5), p95: at(0.95), max: sorted.at(-1)};
}

// The worker's lines in a window of its log file: the "Write job" summaries
// with their steps and the Admin API answers with their cost. The window is
// wall-clock time of this machine, where both processes run.
export function workerLines(text, fromHms, toHms) {
  const jobs = [];
  const answers = [];
  for (const line of text.split('\n')) {
    const hms = line.slice(0, 12);
    if (!/^\d{2}:\d{2}:\d{2}\.\d{3}$/.test(hms) || hms < fromHms || hms > toHms) continue;
    const json = line.indexOf('{');
    if (json < 0) continue;
    let data;
    try { data = JSON.parse(line.slice(json)); } catch { continue; }
    if (/Write job (done|slow)/.test(line)) jobs.push(data);
    else if (/Admin API answered/.test(line)) answers.push(data);
  }
  return {jobs, answers};
}

const say = (what, data = {}) => console.log(`${new Date().toISOString()} ${what} ${JSON.stringify(data)}`);
const hmsOf = (date) => date.toISOString().slice(11, 23);

async function main() {
  const args = argsFrom(process.argv.slice(2));

  const src = new URL('../src/', import.meta.url);
  const {getConfig} = await import(new URL('config.js', src));
  const {getLogger} = await import(new URL('core/log.js', src));
  const {Hooks} = await import(new URL('core/hooks.js', src));
  const {getPool, closePools} = await import(new URL('core/db/pool.js', src));
  const {closeRedis} = await import(new URL('core/redis.js', src));
  const {createTenantContext} = await import(new URL('core/db/tenant.js', src));
  const {getShopifyApi} = await import(new URL('connectors/shopify/api.js', src));
  const {createAuth} = await import(new URL('connectors/shopify/auth.js', src));
  const {createGraphqlClient} = await import(new URL('connectors/shopify/graphql.js', src));

  const config = getConfig();
  if (!config.isDevelopment) throw new Error('The measurement runs in development only (D-078)');

  const log = getLogger(config);
  const shopify = getShopifyApi(config, log);
  const auth = createAuth({config, log, shopify, hooks: new Hooks({log})});
  const client = createGraphqlClient({config, log, auth});
  try {
    const rows = await getPool(config, 'default').withSchema(config.db.coreName).table('shops').where({status: 'active'}).select('*');
    if (rows.length !== 1) throw new Error(`Expected one active shop, found ${rows.length}`);
    const ctx = createTenantContext(config, rows[0], {log});
    const shop = ctx.shop;

    const plan = await client.request(shop, 'query perfShopPlan { shop { plan { partnerDevelopment } } }', {label: 'perfShopPlan'});
    if (plan.shop?.plan?.partnerDevelopment !== true) {
      throw new Error(`${shop.domain} is not a development store; the measurement does not run there (D-078)`);
    }

    const targets = await ctx.repo.raw('variants as v')
      .join('products as p', 'p.id', 'v.product_id')
      .where('v.sku', 'like', `${seedSkuPrefix(args.seed)}%`)
      .andWhere('p.variants_count', 1)
      .whereNotExists(function edited() { this.select(1).withSchema(rows[0].db_name).from('changes as c').whereRaw('c.product_id = p.id'); })
      .orderBy('p.id')
      .limit(args.count)
      .select('v.id as variantId', 'p.id as productId', 'v.price as price', 'p.title as title');
    if (targets.length < args.count) throw new Error(`Only ${targets.length} seed products fit, ${args.count} asked for`);
    const edits = targets.map((t) => (args.field === 'title'
      ? {entity: 'product', entityId: String(t.productId), productId: String(t.productId), oldValue: t.title, newValue: nextTitle(t.title)}
      : {entity: 'variant', entityId: String(t.variantId), productId: String(t.productId), oldValue: String(t.price), newValue: nextPrice(t.price)}));
    say('targets', {shop: shop.domain, seed: args.seed, field: args.field, count: edits.length, firstProduct: edits[0].productId, lastProduct: edits.at(-1).productId});
    if (args.dryRun) {
      for (const edit of edits.slice(0, 5)) say('would edit', edit);
      return;
    }

    const token = () => mintSessionToken({apiKey: config.shopify.apiKey, apiSecret: config.shopify.apiSecret, shopDomain: shop.domain});
    const call = (path, init = {}) => fetch(`${args.base}${path}`, {
      ...init,
      headers: {Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json', ...(init.headers ?? {})},
    });

    // One after another, as fast as the answers come - the page's pace when a
    // person types quickly, with nothing between.
    const started = new Date();
    const postMs = [];
    const ids = [];
    for (const edit of edits) {
      const at = performance.now();
      const response = await call('/api/changes', {method: 'POST', body: JSON.stringify({
        entity: edit.entity, entityId: edit.entityId, field: args.field, oldValue: edit.oldValue, newValue: edit.newValue,
      })});
      postMs.push(performance.now() - at);
      const body = await response.json();
      if (response.status !== 201) throw new Error(`POST /api/changes answered ${response.status} ${JSON.stringify(body)} for ${edit.entity} ${edit.entityId}`);
      ids.push(body.change?.id ?? body.id);
    }
    say('posted', {count: ids.length, firstChange: ids[0], lastChange: ids.at(-1), postMs: summary(postMs)});
    if (args.field === 'title') say('title edits on products', {ids: edits.map((e) => e.productId)});

    // The page's poll, until nothing is pending or sending.
    const statuses = new Map();
    const pollUntil = Date.now() + POLL_FOR_MS;
    while (Date.now() < pollUntil) {
      for (let i = 0; i < ids.length; i += 100) {
        const response = await call(`/api/changes/status?ids=${ids.slice(i, i + 100).join(',')}`);
        const body = await response.json();
        for (const change of body.changes ?? []) statuses.set(change.id, change.status);
      }
      const open = ids.filter((id) => !FINAL.has(statuses.get(id)));
      if (open.length === 0) break;
      await new Promise((resolve) => setTimeout(resolve, POLL_EVERY_MS));
    }
    const finished = new Date();
    const counts = {};
    for (const id of ids) counts[statuses.get(id) ?? 'unknown'] = (counts[statuses.get(id) ?? 'unknown'] ?? 0) + 1;
    say('settled', {counts, seconds: (finished - started) / 1000});

    // The journal's own times - the database's clock on both ends (D-050).
    const journal = await ctx.repo.raw('changes as c')
      .join('batches as b', 'b.id', 'c.batch_id')
      .whereIn('c.id', ids)
      .select('c.id', 'c.status', 'c.created_at', 'c.applied_at', 'b.started_at', 'b.finished_at', 'b.actor');
    const ms = (a, b) => (a && b ? new Date(b) - new Date(a) : null);
    const applied = journal.filter((c) => c.status === 'applied');
    const first = Math.min(...journal.map((c) => new Date(c.created_at)));
    const last = Math.max(...applied.map((c) => new Date(c.applied_at)));
    say('journal', {
      actors: [...new Set(journal.map((c) => c.actor))],
      createdToApplied: summary(applied.map((c) => ms(c.created_at, c.applied_at))),
      createdToBatchStart: summary(journal.map((c) => ms(c.created_at, c.started_at)).filter((v) => v !== null)),
      firstCreatedToLastApplied: applied.length ? (last - first) / 1000 : null,
      editsPerSecond: applied.length ? Number((applied.length / ((last - first) / 1000)).toFixed(2)) : null,
    });

    // The worker's own lines for the same window, from its log file.
    const file = join(config.logFiles?.dir ?? 'logs', `worker-${started.toISOString().slice(0, 10)}.log`);
    if (existsSync(file)) {
      const {jobs, answers} = workerLines(readFileSync(file, 'utf8'), hmsOf(new Date(started - 1000)), hmsOf(new Date(Date.now() + 1000)));
      const steps = {};
      for (const job of jobs) for (const [step, value] of Object.entries(job.steps ?? {})) (steps[step] ??= []).push(value);
      say('worker', {
        writeJobs: jobs.length,
        slow: jobs.filter((j) => j.ms > 3000).length,
        jobMs: summary(jobs.map((j) => j.ms)),
        steps: Object.fromEntries(Object.entries(steps).map(([step, values]) => [step, summary(values)])),
        adminApi: {answers: answers.length, requested: answers.reduce((s, a) => s + (a.requested ?? 0), 0),
          actual: answers.reduce((s, a) => s + (a.actual ?? 0), 0), ms: summary(answers.map((a) => a.ms))},
      });
    }
  } finally {
    await closeRedis();
    await closePools();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error(`perf-edits failed: ${error.message}`);
    process.exitCode = 1;
  });
}
