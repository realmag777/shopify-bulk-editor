// The test catalogue of stage 4: N draft products on the development store,
// part of them with 2-10 variants (PLAN, stage 4, task 1).
//
//   node scripts/seed-products.js --count 10000 [--seed 20260925] [--dry-run]
//
// One bulk mutation, not N requests (S-60, D-079): the variables go to Shopify
// as one JSONL file, productSet runs once per line on Shopify's side, and the
// app's rate-limit bucket - shared with the running worker - is left alone:
// about 380 points for the whole run against about 110 000 for N requests.
//
// Every product is a DRAFT with the tags sbe-test and sbe-seed, so it is not on
// the storefront and is easy to find. The catalogue lives until the end of
// stage 5 and is removed by a mass operation there (D-078, item 2) - so there is
// no delete here.
//
// Refuses to run outside development and on a shop Shopify does not call a
// development store (D-078, item 1). Existing products are never touched: only
// new ones are created.
//
// What is printed is ids, counts and times. Never a token, never the signed
// URLs of the upload and the result.

import {pathToFileURL} from 'node:url';
import {writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

export const SEED_TAGS = Object.freeze(['sbe-test', 'sbe-seed']);
export const MAX_COUNT = 10_000;
export const DEFAULT_COUNT = 500;
export const DEFAULT_SEED = 20260925;
// About 30% of the products have 2-10 variants (PLAN, stage 4, task 1).
export const DEFAULT_VARIANT_SHARE = 0.3;
const POLL_EVERY_MS = 5_000;

// The mutation every line of the file runs. productSet makes the product with
// its options and all its variants in one call (S-60); inside a bulk operation
// it always runs synchronously.
export const PRODUCT_SET_MUTATION = `mutation seedProduct($input: ProductSetInput!) {
  productSet(input: $input) {
    product { id }
    userErrors { field message code }
  }
}`;

const STAGED_UPLOADS_CREATE = `mutation seedUpload($input: [StagedUploadInput!]!) {
  stagedUploadsCreate(input: $input) {
    stagedTargets { url resourceUrl parameters { name value } }
    userErrors { field message }
  }
}`;

const BULK_OPERATION_RUN_MUTATION = `mutation seedRun($mutation: String!, $stagedUploadPath: String!, $clientIdentifier: String) {
  bulkOperationRunMutation(mutation: $mutation, stagedUploadPath: $stagedUploadPath, clientIdentifier: $clientIdentifier) {
    bulkOperation { id status createdAt }
    userErrors { field message code }
  }
}`;

const SHOP_PLAN = `query seedShopPlan { shop { plan { partnerDevelopment } } }`;

// ─── The catalogue, from a seed ───────────────────────────────────────────────

// A small deterministic generator: the same seed, the same catalogue.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const VENDORS = ['Northpeak', 'Alder & Finch', 'Brightwater', 'Coastline Co', 'Duneworks', 'Evergrain',
  'Foxglove', 'Granite Lane', 'Harbor Gear', 'Ironbark', 'Juniper Studio', 'Kestrel Outdoor'];
const TYPES = ['Snowboard', 'Jacket', 'Backpack', 'Beanie', 'Gloves', 'Boots', 'Goggles', 'Hoodie',
  'Water Bottle', 'Wax'];
const ADJECTIVES = ['Alpine', 'Classic', 'Urban', 'Summit', 'Coastal', 'Midnight', 'Everyday', 'Trail',
  'Vintage', 'Arctic', 'Solar', 'Canyon', 'Harbor', 'Forest', 'Glacier', 'Prairie'];
const EXTRA_TAGS = ['winter', 'summer', 'new', 'sale', 'bestseller', 'eco', 'limited', 'gift', 'outdoor', 'kids'];
const SIZES = ['XS', 'S', 'M', 'L', 'XL', 'XXL'];
const COLORS = ['Black', 'White', 'Red', 'Blue', 'Green', 'Grey', 'Navy', 'Orange'];

const pick = (random, list) => list[Math.floor(random() * list.length)];
const between = (random, low, high) => low + Math.floor(random() * (high - low + 1));

// A price between 5 and 500, evenly spread on a log scale, two decimals: a
// catalogue has many cheap things and a few dear ones.
function price(random) {
  const value = Math.exp(Math.log(5) + random() * (Math.log(500) - Math.log(5)));
  return value.toFixed(2);
}

// The option values of a product with `count` variants: one option (Size or
// Color) up to six variants, Size by Color past that. Never more than three
// options (S-60).
function optionsFor(random, count) {
  if (count === 1) return {names: ['Title'], combos: [['Default Title']]};
  if (count <= SIZES.length) {
    const [name, values] = random() < 0.5 ? ['Size', SIZES] : ['Color', COLORS];
    return {names: [name], combos: values.slice(0, count).map((v) => [v])};
  }
  const combos = [];
  for (const size of SIZES) for (const color of COLORS) combos.push([size, color]);
  return {names: ['Size', 'Color'], combos: combos.slice(0, count)};
}

// One product as ProductSetInput (2026-07, S-60): a draft, its options, and
// every variant with its option values, price and SKU.
function productInput(random, index, seed) {
  const multi = random() < DEFAULT_VARIANT_SHARE;
  const variantCount = multi ? between(random, 2, 10) : 1;
  const {names, combos} = optionsFor(random, variantCount);
  const type = pick(random, TYPES);
  const tags = [...SEED_TAGS, `seed-${seed}`];
  for (let i = between(random, 1, 3); i > 0; i -= 1) {
    const tag = pick(random, EXTRA_TAGS);
    if (!tags.includes(tag)) tags.push(tag);
  }
  const base = price(random);

  return {
    title: `${pick(random, ADJECTIVES)} ${type} ${String(index + 1).padStart(5, '0')}`,
    status: 'DRAFT',
    vendor: pick(random, VENDORS),
    productType: type,
    tags,
    productOptions: names.map((name, position) => ({
      name,
      position: position + 1,
      values: [...new Set(combos.map((combo) => combo[position]))].map((value) => ({name: value})),
    })),
    variants: combos.map((combo, v) => ({
      optionValues: combo.map((value, position) => ({optionName: names[position], name: value})),
      price: multi && random() < 0.5 ? price(random) : base,
      sku: `SEED-${seed}-${String(index + 1).padStart(5, '0')}-${v + 1}`,
      ...(random() < 0.2 ? {compareAtPrice: (Number(base) * (1.1 + random() * 0.4)).toFixed(2)} : {}),
    })),
  };
}

export function generateCatalogue({count = DEFAULT_COUNT, seed = DEFAULT_SEED} = {}) {
  if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) {
    throw new RangeError(`count is 1..${MAX_COUNT}, got ${count}`);
  }
  const random = mulberry32(seed);
  return Array.from({length: count}, (_, index) => productInput(random, index, seed));
}

// The file of a bulk mutation: one line per run of the mutation, each line its
// variables.
export function toJsonl(products) {
  return products.map((input) => JSON.stringify({input})).join('\n') + '\n';
}

export function catalogueStats(products, jsonl) {
  const variants = products.reduce((sum, p) => sum + p.variants.length, 0);
  return {
    products: products.length,
    variants,
    multiVariant: products.filter((p) => p.variants.length > 1).length,
    bytes: Buffer.byteLength(jsonl),
  };
}

// ─── Running it on the store ──────────────────────────────────────────────────

function argsFrom(argv) {
  const args = {count: DEFAULT_COUNT, seed: DEFAULT_SEED, dryRun: false};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--count') args.count = Number(argv[++i]);
    else if (argv[i] === '--seed') args.seed = Number(argv[++i]);
    else if (argv[i] === '--dry-run') args.dryRun = true;
    else throw new Error(`Unknown argument ${argv[i]}`);
  }
  return args;
}

const say = (what, data = {}) => console.log(`${new Date().toISOString()} ${what} ${JSON.stringify(data)}`);

async function main() {
  const args = argsFrom(process.argv.slice(2));
  const products = generateCatalogue(args);
  const jsonl = toJsonl(products);
  const stats = catalogueStats(products, jsonl);
  const file = join(tmpdir(), `sbe-seed-${args.seed}-${args.count}.jsonl`);
  writeFileSync(file, jsonl);
  say('catalogue ready', {...stats, seed: args.seed, file});
  if (args.dryRun) return;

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
  const {getBulkOperation} = await import(new URL('connectors/shopify/bulk.js', src));

  const config = getConfig();
  if (!config.isDevelopment) throw new Error('The seed runs in development only (D-078)');

  const log = getLogger(config);
  const shopify = getShopifyApi(config, log);
  const auth = createAuth({config, log, shopify, hooks: new Hooks({log})});
  const client = createGraphqlClient({config, log, auth});
  try {
    const rows = await getPool(config, 'default').withSchema(config.db.coreName).table('shops').where({status: 'active'}).select('*');
    if (rows.length !== 1) throw new Error(`Expected one active shop, found ${rows.length}`);
    const shop = createTenantContext(config, rows[0], {log}).shop;

    const plan = await client.request(shop, SHOP_PLAN, {label: 'seedShopPlan'});
    if (plan.shop?.plan?.partnerDevelopment !== true) {
      throw new Error(`${shop.domain} is not a development store; the seed does not run there (D-078)`);
    }
    say('development store', {shop: shop.domain});

    const staged = await client.request(shop, STAGED_UPLOADS_CREATE, {
      label: 'seedUpload',
      idempotent: false,
      variables: {input: [{resource: 'BULK_MUTATION_VARIABLES', filename: 'seed.jsonl', mimeType: 'text/jsonl', httpMethod: 'POST'}]},
    });
    const target = staged.stagedUploadsCreate?.stagedTargets?.[0];
    const uploadErrors = staged.stagedUploadsCreate?.userErrors ?? [];
    if (!target || uploadErrors.length > 0) throw new Error(`No upload target: ${JSON.stringify(uploadErrors)}`);
    const key = target.parameters.find((p) => p.name === 'key')?.value;
    if (!key) throw new Error('The upload target has no key');

    // The file goes last: Shopify's storage refuses a form with fields after it.
    const form = new FormData();
    for (const {name, value} of target.parameters) form.append(name, value);
    form.append('file', new Blob([jsonl], {type: 'text/jsonl'}), 'seed.jsonl');
    const uploadStarted = Date.now();
    const uploaded = await fetch(target.url, {method: 'POST', body: form});
    if (!uploaded.ok) throw new Error(`Upload refused: HTTP ${uploaded.status}`);
    say('uploaded', {bytes: stats.bytes, ms: Date.now() - uploadStarted});

    const started = await client.request(shop, BULK_OPERATION_RUN_MUTATION, {
      label: 'seedRun',
      idempotent: false,
      variables: {mutation: PRODUCT_SET_MUTATION, stagedUploadPath: key, clientIdentifier: `sbe-seed-${args.seed}`},
    });
    const runErrors = started.bulkOperationRunMutation?.userErrors ?? [];
    const operation = started.bulkOperationRunMutation?.bulkOperation;
    if (!operation || runErrors.length > 0) throw new Error(`Bulk mutation not started: ${JSON.stringify(runErrors)}`);
    const runStarted = Date.now();
    say('bulk mutation started', {id: operation.id, status: operation.status});

    let current = operation;
    while (!['COMPLETED', 'FAILED', 'CANCELED', 'EXPIRED'].includes(current.status)) {
      await new Promise((resolve) => setTimeout(resolve, POLL_EVERY_MS));
      current = await getBulkOperation({client, shop, id: operation.id});
      const seconds = (Date.now() - runStarted) / 1000;
      say('progress', {status: current.status, objectCount: Number(current.objectCount ?? 0), seconds: Math.round(seconds),
        perSecond: Number((Number(current.objectCount ?? 0) / Math.max(seconds, 1)).toFixed(1))});
    }
    const runMs = Date.now() - runStarted;

    let created = 0;
    const errorCodes = {};
    if (current.url) {
      const result = await fetch(current.url);
      for (const line of (await result.text()).split('\n').filter(Boolean)) {
        const answer = JSON.parse(line)?.data?.productSet;
        if (answer?.product?.id) created += 1;
        for (const error of answer?.userErrors ?? []) errorCodes[error.code ?? 'no_code'] = (errorCodes[error.code ?? 'no_code'] ?? 0) + 1;
      }
    }
    say('done', {status: current.status, errorCode: current.errorCode ?? null, objectCount: Number(current.objectCount ?? 0),
      created, errorCodes, runMs, productsPerSecond: Number((created / (runMs / 1000)).toFixed(1)), ...stats});
  } finally {
    await closeRedis();
    await closePools();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error(`seed failed: ${error.message}`);
    process.exitCode = 1;
  });
}
