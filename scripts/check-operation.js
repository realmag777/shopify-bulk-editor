// Read-only: an operation on prices against Shopify (stage 5, steps 4 and on;
// S-73). Every row it wrote must hold its new value in Shopify and the mirror
// must match Shopify; every row a stop discarded must still hold its old one.
// The products it wrote, counted from its rows, against products_applied - the
// number the bar shows. The time by its own marks in the database (D-050).
//
// --undoes <id>: this operation put back what operation <id> wrote - its new
// value of every variant equals the other's old one (a number: the mirror
// keeps "516.2200", an edit "516.22").
//
// Shopify is read 250 nodes at a time through the app's own client. Development
// only; nothing from .env is printed.
//
//   node scripts/check-operation.js <operation id> [--undoes <operation id>]
import {getConfig} from '../src/config.js';
import {getLogger} from '../src/core/log.js';
import {Hooks} from '../src/core/hooks.js';
import {getPool, closePools} from '../src/core/db/pool.js';
import {closeRedis} from '../src/core/redis.js';
import {createTenantContext} from '../src/core/db/tenant.js';
import {getShopifyApi} from '../src/connectors/shopify/api.js';
import {createAuth} from '../src/connectors/shopify/auth.js';
import {createGraphqlClient} from '../src/connectors/shopify/graphql.js';

const id = Number(process.argv[2]);
if (!Number.isInteger(id) || id <= 0) throw new Error('node scripts/check-operation.js <operation id> [--undoes <operation id>]');
const undoesAt = process.argv.indexOf('--undoes');
const undoes = undoesAt > 0 ? Number(process.argv[undoesAt + 1]) : null;

const config = getConfig();
if (!config.isDevelopment) throw new Error('development only');
const quiet = {child: () => quiet, debug() {}, info() {}, warn: (m) => console.log('WARN', m), error: (m) => console.log('ERROR', m)};
const log = getLogger(config);
const auth = createAuth({config, log, shopify: getShopifyApi(config, log), hooks: new Hooks({log})});
const client = createGraphqlClient({config, log: quiet, auth});
const cents = (value) => (value === null || value === undefined ? null : Math.round(Number(value) * 100));

try {
  const shops = await getPool(config, 'default').withSchema(config.db.coreName).table('shops').where({status: 'active'}).select('*');
  if (shops.length !== 1) throw new Error(`Expected one active shop, found ${shops.length}`);
  const ctx = createTenantContext(config, shops[0], {log: quiet});
  const operation = await ctx.repo.operations.byId(id);
  if (!operation) throw new Error(`no operation ${id}`);
  const changes = (await ctx.repo.changes.byBatch(id)).filter((c) => c.entity === 'variant' && c.field === 'price');

  const shopify = new Map();
  for (let at = 0; at < changes.length; at += 250) {
    const part = changes.slice(at, at + 250);
    const data = await client.request(ctx.shop, 'query checkOperationPrices($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { id price } } }', {
      variables: {ids: part.map((c) => `gid://shopify/ProductVariant/${c.entity_id}`)},
      label: 'checkOperationPrices',
    });
    for (const node of data.nodes) if (node) shopify.set(Number(node.id.split('/').pop()), node.price);
  }
  const mirror = new Map();
  for (let at = 0; at < changes.length; at += 1000) {
    const part = changes.slice(at, at + 1000).map((c) => c.entity_id);
    for (const row of await ctx.repo.variants.table().whereIn('id', part).select('id', 'price')) mirror.set(Number(row.id), row.price);
  }

  const tally = {
    written: {rows: 0, shopifyHoldsNew: 0, shopifyDiffers: 0, mirrorMatchesShopify: 0, stampedWrittenByUs: 0},
    discarded: {rows: 0, shopifyHoldsOld: 0, shopifyDiffers: 0},
    otherStatus: {},
    goneFromShopify: 0,
  };
  const odd = [];
  for (const c of changes) {
    const held = shopify.get(c.entity_id);
    if (held === undefined) {
      tally.goneFromShopify += 1;
      continue;
    }
    if (c.status === 'applied') {
      tally.written.rows += 1;
      if (c.remote_applied_at !== null) tally.written.stampedWrittenByUs += 1;
      if (cents(mirror.get(c.entity_id)) === cents(held)) tally.written.mirrorMatchesShopify += 1;
      if (cents(held) === cents(c.new_value)) tally.written.shopifyHoldsNew += 1;
      else {
        tally.written.shopifyDiffers += 1;
        if (odd.length < 5) odd.push({variant: c.entity_id, status: c.status, was: c.old_value, becomes: c.new_value, shopify: held});
      }
    } else if (c.status === 'discarded') {
      tally.discarded.rows += 1;
      if (cents(held) === cents(c.old_value)) tally.discarded.shopifyHoldsOld += 1;
      else {
        tally.discarded.shopifyDiffers += 1;
        if (odd.length < 5) odd.push({variant: c.entity_id, status: c.status, was: c.old_value, becomes: c.new_value, shopify: held});
      }
    } else {
      tally.otherStatus[c.status] = (tally.otherStatus[c.status] ?? 0) + 1;
    }
  }
  const writtenProducts = new Set(changes.filter((c) => c.status === 'applied' && c.remote_applied_at !== null).map((c) => c.product_id)).size;
  const [[marks]] = await getPool(config, 'default').raw(
    'SELECT TIMESTAMPDIFF(MICROSECOND, `started_at`, `finished_at`) / 1e6 AS `seconds`,'
    + ' TIMESTAMPDIFF(MICROSECOND, `stop_requested_at`, `finished_at`) / 1e6 AS `stop_to_end` FROM ??.`batches` WHERE `id` = ?',
    [shops[0].db_name, id]);
  const seconds = marks.seconds === null ? null : Number(marks.seconds);

  console.log(`operation ${id}: ${operation.status}${operation.stopped_by ? `, stopped by ${operation.stopped_by}` : ''};`,
    `products ${operation.products_total}, products_applied ${operation.products_applied}, written by the rows ${writtenProducts}`);
  console.log('time by the database', JSON.stringify({
    seconds, productsPerSecond: seconds ? Number((writtenProducts / seconds).toFixed(2)) : null,
    stopToEndSeconds: marks.stop_to_end === null ? null : Number(marks.stop_to_end),
  }));
  console.log('rows', JSON.stringify(tally));
  if (odd.length > 0) console.log('odd', JSON.stringify(odd));

  if (undoes !== null) {
    const [pairs] = await getPool(config, 'default').raw(
      'SELECT `f`.`old_value` AS `was`, `b`.`new_value` AS `back` FROM ??.`changes` AS `f`'
      + ' LEFT JOIN ??.`changes` AS `b` ON `b`.`batch_id` = ? AND `b`.`entity` = `f`.`entity` AND `b`.`entity_id` = `f`.`entity_id` AND `b`.`field` = `f`.`field` AND `b`.`status` = ?'
      + ' WHERE `f`.`batch_id` = ? AND `f`.`status` = ?',
      [shops[0].db_name, shops[0].db_name, id, 'applied', undoes, 'applied']);
    const back = pairs.filter((p) => p.back !== null);
    const same = back.filter((p) => cents(JSON.parse(p.back)) === cents(JSON.parse(p.was))).length;
    console.log(`undoes ${undoes}`, JSON.stringify({writtenThere: pairs.length, putBack: same, putBackOtherwise: back.length - same, notPutBack: pairs.length - back.length}));
  }
} finally {
  await closePools();
  await closeRedis();
}
