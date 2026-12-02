// A mass operation on the running web, the way the page runs it - POST
// /api/operations/preview, then /confirm with the number - followed to its end
// by GET /api/operations/active, as the bar polls it (stage 5, step 4; S-73).
// Every 5 s the shop's bucket is looked at from outside - `shop { id }`, one
// point - to see the floor held. At the end: the time by the operation's own
// marks in the database (started_at -> finished_at, its clock; D-050) and the
// worker's lines of its portions, summed.
//
// It also puts back what an operation wrote: --written-of <id> selects the
// products it wrote, and the opposite action undoes a fixed amount exactly -
// until the rollback of step 6 does it from the page. Check the result against
// Shopify with scripts/check-operation.js <new id> --undoes <id>.
//
// Price only. Development only, on a development store, as scripts/perf-edits.js
// (D-078): the session token is minted for the dev store, author perf-script,
// and never printed.
//
//   node scripts/perf-operation.js --base http://127.0.0.1:<port> --action increase_fixed --amount 0.01
//        (--first <n> | --search <text> | --except <product id> | --written-of <operation id> | --ids <id,id>)
//
// --first and --except take the seed products (SKU SEED-20260925-*): the first
// n by id, or all but one.
import {readFileSync} from 'node:fs';
import {getConfig} from '../src/config.js';
import {getLogger} from '../src/core/log.js';
import {Hooks} from '../src/core/hooks.js';
import {getPool, closePools} from '../src/core/db/pool.js';
import {closeRedis} from '../src/core/redis.js';
import {createTenantContext} from '../src/core/db/tenant.js';
import {getShopifyApi} from '../src/connectors/shopify/api.js';
import {createAuth} from '../src/connectors/shopify/auth.js';
import {createGraphqlClient} from '../src/connectors/shopify/graphql.js';
import {mintSessionToken} from './perf-edits.js';

const arg = (name, fallback = null) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const base = arg('base');
if (!base?.startsWith('http://127.0.0.1:')) throw new Error('--base http://127.0.0.1:<port>');
const action = arg('action', 'increase_fixed');
const amount = arg('amount', '0.01');
const first = arg('first') === null ? null : Number(arg('first'));
const search = arg('search');
const except = arg('except') === null ? null : String(arg('except'));
const writtenOf = arg('written-of') === null ? null : Number(arg('written-of'));
const idList = arg('ids') === null ? null : String(arg('ids')).split(',').filter(Boolean);
if ([first !== null, search !== null, except !== null, writtenOf !== null, idList !== null].filter(Boolean).length !== 1) {
  throw new Error('--first <n>, --search <text>, --except <product id>, --written-of <operation id> or --ids <id,id>');
}

const config = getConfig();
if (!config.isDevelopment) throw new Error('development only (D-078)');
const quiet = {child: () => quiet, debug() {}, info() {}, warn: (m) => console.log('WARN', m), error: (m) => console.log('ERROR', m)};
const log = getLogger(config);
const auth = createAuth({config, log, shopify: getShopifyApi(config, log), hooks: new Hooks({log})});
const client = createGraphqlClient({config, log: quiet, auth});
const stamp = () => new Date().toISOString().slice(11, 19);
const ACTIVE = ['queued', 'running', 'stopping'];

try {
  const rows = await getPool(config, 'default').withSchema(config.db.coreName).table('shops').where({status: 'active'}).select('*');
  if (rows.length !== 1) throw new Error(`Expected one active shop, found ${rows.length}`);
  const db = rows[0].db_name;
  const ctx = createTenantContext(config, rows[0], {log: quiet});
  const plan = await client.request(ctx.shop, 'query perfOperationPlan { shop { plan { partnerDevelopment } } }', {label: 'perfOperationPlan'});
  if (plan.shop?.plan?.partnerDevelopment !== true) throw new Error('not a development store (D-078)');

  const token = () => mintSessionToken({apiKey: config.shopify.apiKey, apiSecret: config.shopify.apiSecret, shopDomain: ctx.shop.domain});
  const call = async (path, init = {}) => {
    const response = await fetch(`${base}${path}`, {...init, headers: {...(init.headers ?? {}), Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json'}});
    return {status: response.status, json: await response.json()};
  };
  const idsOf = async (sql, params) => (await getPool(config, 'default').raw(sql, params))[0].map((row) => String(row.id));
  const SEED = "SELECT DISTINCT `v`.`product_id` AS `id` FROM ??.`variants` AS `v` WHERE `v`.`sku` LIKE 'SEED-20260925-%' ORDER BY `v`.`product_id`";

  let selection;
  if (idList !== null) {
    selection = {kind: 'ids', ids: idList};
  } else if (writtenOf !== null) {
    selection = {kind: 'ids', ids: await idsOf(
      'SELECT DISTINCT `product_id` AS `id` FROM ??.`changes` WHERE `batch_id` = ? AND `status` = ? AND `remote_applied_at` IS NOT NULL ORDER BY `product_id`',
      [db, writtenOf, 'applied'])};
    console.log(stamp(), `selection: the ${selection.ids.length} products operation ${writtenOf} wrote`);
  } else if (except !== null) {
    selection = {kind: 'ids', ids: (await idsOf(SEED, [db])).filter((id) => id !== except)};
    console.log(stamp(), `selection: ${selection.ids.length} seed products, ${except} left out`);
  } else if (first !== null) {
    selection = {kind: 'ids', ids: await idsOf(`${SEED} LIMIT ?`, [db, first])};
  } else {
    selection = {kind: 'search', search};
  }
  if (selection.kind === 'ids' && selection.ids.length === 0) throw new Error('nothing selected');

  const previewAt = Date.now();
  const preview = await call('/api/operations/preview', {method: 'POST', body: JSON.stringify({field: 'price', action, params: {amount}, selection})});
  if (preview.status !== 200) throw new Error(`preview ${preview.status} ${JSON.stringify(preview.json)}`);
  const {draft, estimate} = preview.json;
  console.log(stamp(), 'preview', `${Date.now() - previewAt} ms`, JSON.stringify({totals: draft.totals, estimate}));

  const confirm = await call(`/api/operations/drafts/${draft.id}/confirm`, {method: 'POST', body: JSON.stringify({count: draft.totals.productsChanging})});
  if (confirm.status !== 200) throw new Error(`confirm ${confirm.status} ${JSON.stringify(confirm.json)}`);
  const confirmedAt = Date.now();
  const id = confirm.json.operation.id;
  console.log(stamp(), 'confirmed', id, confirm.json.operation.status);

  let lowest = Infinity;
  let lastLine = 0;
  let over = null;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    await client.request(ctx.shop, 'query perfOperationBucket { shop { id } }', {label: 'perfOperationBucket'});
    const bucket = client.throttleStateFor(ctx.shop.id);
    if (bucket?.currentlyAvailable !== null && bucket?.currentlyAvailable !== undefined) lowest = Math.min(lowest, bucket.currentlyAvailable);
    const active = await call('/api/operations/active');
    const mine = active.json.operations?.find((o) => o.id === id) ?? (active.json.finished?.id === id ? active.json.finished : null);
    if (!mine) continue;
    if (Date.now() - lastLine >= 30_000 || !ACTIVE.includes(mine.status)) {
      lastLine = Date.now();
      console.log(stamp(), `${Math.round((Date.now() - confirmedAt) / 1000)} s`, mine.status, `written ${mine.products.written}/${mine.products.total}`,
        `settled ${mine.products.settled}`, `left ~${mine.remainingSeconds ?? '-'} s`, `bucket ${Math.round(bucket?.currentlyAvailable ?? NaN)}/${bucket?.maximumAvailable}`);
    }
    if (!ACTIVE.includes(mine.status)) {
      over = mine;
      break;
    }
  }
  console.log(stamp(), 'over', JSON.stringify({status: over.status, products: over.products, values: over.values}));

  // The time by the operation's own marks - the database's clock (D-050).
  const [[marks]] = await getPool(config, 'default').raw(
    'SELECT `started_at`, `finished_at`, TIMESTAMPDIFF(MICROSECOND, `started_at`, `finished_at`) / 1e6 AS `seconds` FROM ??.`batches` WHERE `id` = ?',
    [db, Number(id)]);
  const seconds = Number(marks.seconds);
  console.log(`time by the database: ${seconds.toFixed(1)} s = ${(seconds / 60).toFixed(1)} min; ${(over.products.written / seconds).toFixed(2)} products/s;`,
    `lowest bucket seen ${lowest === Infinity ? '-' : Math.round(lowest)}`);

  // The worker's lines of this operation's portions (logs/worker-<UTC day>.log).
  const day = new Date(confirmedAt).toISOString().slice(0, 10);
  const lines = readFileSync(`logs/worker-${day}.log`, 'utf8').split('\n').filter((line) => /Operation portion (done|slow)/.test(line));
  const portions = lines.map((line) => JSON.parse(line.slice(line.indexOf('{')))).filter((p) => String(p.batchId) === String(id));
  const sum = (key) => portions.reduce((total, p) => total + (Number(p[key]) || 0), 0);
  const median = (values) => { const s = [...values].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };
  console.log('portions', JSON.stringify({
    portions: portions.length,
    products: sum('products'),
    applied: sum('applied'),
    failed: sum('failed'),
    conflicts: sum('conflicts'),
    unknown: sum('unknown'),
    requests: sum('requests'),
    requested: sum('requested'),
    actual: sum('actual'),
    actualPerProduct: Number((sum('actual') / Math.max(1, sum('products'))).toFixed(2)),
    peakInFlight: Math.max(0, ...portions.map((p) => p.peakInFlight ?? 0)),
    waitedMs: sum('waitedMs'),
    medianProducts: median(portions.map((p) => p.products)),
    medianMs: median(portions.map((p) => p.ms)),
    slow: lines.filter((line) => /Operation portion slow/.test(line) && line.includes(`"batchId":${id},`)).length,
  }));
} finally {
  await closePools();
  await closeRedis();
}
