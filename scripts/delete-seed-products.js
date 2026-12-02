// Step 8 of stage 5: the test catalogue of stage 4 removed from the
// development store (D-093, D-104 item 5, D-112 item 3).
//
//   node scripts/delete-seed-products.js                                 - a dry run
//   node scripts/delete-seed-products.js --limit 5 --confirm 5 --keep 15 - 5 products, a probe
//   node scripts/delete-seed-products.js --confirm 9995 --keep 15        - all that carry the tag
//
// A dry run unless --confirm is given. It reads the whole catalogue from
// Shopify with a bulk query - not the mirror, not the search index - and
// prints how many products carry the tag sbe-seed, how many do not, and every
// product that does not: id, updatedAt, title. Those stay, and their list goes
// to the journal before anything is deleted (D-112 item 3).
//
// Deleting takes two numbers: --confirm, how many products go, and --keep,
// how many products without the tag the shop has. If either differs from what
// Shopify said a moment before, nothing is deleted.
//
// One bulk mutation, productDelete on every line (S-84). A product goes only if
// its tags, as Shopify gave them in this very run, hold sbe-seed exactly.
// Products not deleted by a run stay as they were; the run can be repeated.
//
// Refuses outside development and on a shop Shopify does not call a partner
// development store (D-078 item 1, D-112 item 3). Prints ids, counts and times;
// never a token, never the signed URLs of the upload and of the results.
// This is not a tool of the registry and not for merchants (D-093): deleting
// in Shopify cannot be rolled back.

import {pathToFileURL} from 'node:url';

export const SEED_TAG = 'sbe-seed';
const POLL_EVERY_MS = 5_000;

// The whole catalogue, one line per product: no nested connection, so every
// line of the file is a product node.
export const CATALOGUE_QUERY = '{ products { edges { node { id title tags updatedAt } } } }';

// The mutation every line of the file runs (S-84). Synchronous: a seed product
// has at most ten variants.
export const PRODUCT_DELETE_MUTATION = `mutation seedDelete($input: ProductDeleteInput!) {
  productDelete(input: $input, synchronous: true) {
    deletedProductId
    userErrors { field message }
  }
}`;

const STAGED_UPLOADS_CREATE = `mutation seedDeleteUpload($input: [StagedUploadInput!]!) {
  stagedUploadsCreate(input: $input) {
    stagedTargets { url resourceUrl parameters { name value } }
    userErrors { field message }
  }
}`;

const BULK_OPERATION_RUN_MUTATION = `mutation seedDeleteRun($mutation: String!, $stagedUploadPath: String!, $clientIdentifier: String) {
  bulkOperationRunMutation(mutation: $mutation, stagedUploadPath: $stagedUploadPath, clientIdentifier: $clientIdentifier) {
    bulkOperation { id status createdAt }
    userErrors { field message code }
  }
}`;

const SHOP_PLAN = 'query seedDeleteShopPlan { shop { plan { partnerDevelopment } } }';

// ─── Deciding, without Shopify ────────────────────────────────────────────────

const wholeNumber = (name, value) => {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || (name === '--limit' && number < 1)) {
    throw new Error(`${name} takes a whole number${name === '--limit' ? ' above zero' : ''}, got ${value}`);
  }
  return number;
};

// A dry run unless --confirm is given.
export function argsFrom(argv) {
  const args = {limit: null, confirm: null, keep: null};
  for (let i = 0; i < argv.length; i += 1) {
    const name = argv[i];
    if (name === '--limit' || name === '--confirm' || name === '--keep') {
      if (i + 1 >= argv.length) throw new Error(`${name} needs a number`);
      args[name.slice(2)] = wholeNumber(name, argv[++i]);
    } else {
      throw new Error(`Unknown argument ${name}`);
    }
  }
  return {...args, dryRun: args.confirm === null};
}

export function isDevelopmentStore(planAnswer) {
  return planAnswer?.shop?.plan?.partnerDevelopment === true;
}

const numericId = (gid) => BigInt(String(gid).split('/').pop());

// The catalogue split by the tag, exactly: "sbe-seed" and nothing like it.
// Both lists in the order of the products' ids.
export function splitCatalogue(nodes) {
  const seed = [];
  const other = [];
  for (const node of nodes) {
    const tags = Array.isArray(node.tags) ? node.tags : [];
    (tags.includes(SEED_TAG) ? seed : other).push(node);
  }
  const byId = (a, b) => (numericId(a.id) < numericId(b.id) ? -1 : numericId(a.id) > numericId(b.id) ? 1 : 0);
  return {seed: seed.sort(byId), other: other.sort(byId)};
}

// The products with the tag by the run of the generator that made them: its
// tag seed-<seed> (I-098). A product with the tag and no such tag counts as
// "none" - it was not made by the generator.
export function seedRuns(seed) {
  const runs = {};
  for (const node of seed) {
    const marks = (node.tags ?? []).filter((tag) => /^seed-\d+$/.test(tag));
    const key = marks.length === 0 ? 'none' : marks.sort().join('+');
    runs[key] = (runs[key] ?? 0) + 1;
  }
  return runs;
}

// Which products go, or why none. --confirm must be the number that would go,
// --keep the number of products without the tag: both are what the person
// running it read in the dry run, so a catalogue that changed since stops it.
export function planDeletion({seed, other}, {limit = null, confirm, keep}) {
  const ids = seed.slice(0, limit ?? seed.length).map((node) => node.id);
  if (ids.length === 0) return {ids: [], refusal: 'no product carries the tag; nothing to delete'};
  if (confirm !== ids.length) return {ids: [], refusal: `--confirm ${confirm}, but ${ids.length} products would be deleted`};
  if (keep !== other.length) return {ids: [], refusal: `--keep ${keep}, but the shop has ${other.length} products without the tag`};
  return {ids, refusal: null};
}

// The file of the bulk mutation: one line per product, its variables.
export function deleteJsonl(ids) {
  return ids.map((id) => JSON.stringify({input: {id}})).join('\n') + '\n';
}

// The result file: deleted products, and Shopify's own words for every line
// that was not deleted.
export function readResults(text) {
  let deleted = 0;
  const errors = [];
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    const answer = row?.data?.productDelete;
    if (answer?.deletedProductId) deleted += 1;
    for (const error of answer?.userErrors ?? []) errors.push({line: row.__lineNumber ?? null, field: error.field ?? null, message: error.message});
    if (row?.errors) errors.push({line: row.__lineNumber ?? null, field: null, message: JSON.stringify(row.errors)});
  }
  return {deleted, errors};
}

// ─── Running it on the store ──────────────────────────────────────────────────

const say = (what, data = {}) => console.log(`${new Date().toISOString()} ${what} ${JSON.stringify(data)}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
  const {startProductsBulkQuery, waitForBulkOperation} = await import(new URL('connectors/shopify/bulk.js', src));
  const {PRODUCTS_COUNT} = await import(new URL('connectors/shopify/queries/products.js', src));

  const config = getConfig();
  if (!config.isDevelopment) throw new Error('Deleting the test catalogue runs in development only (D-078, D-112)');

  const log = getLogger(config);
  const shopify = getShopifyApi(config, log);
  const auth = createAuth({config, log, shopify, hooks: new Hooks({log})});
  const client = createGraphqlClient({config, log, auth});
  try {
    const rows = await getPool(config, 'default').withSchema(config.db.coreName).table('shops').where({status: 'active'}).select('*');
    if (rows.length !== 1) throw new Error(`Expected one active shop, found ${rows.length}`);
    const shop = createTenantContext(config, rows[0], {log}).shop;

    if (!isDevelopmentStore(await client.request(shop, SHOP_PLAN, {label: 'seedDeleteShopPlan'}))) {
      throw new Error(`${shop.domain} is not a partner development store; nothing is deleted there (D-112)`);
    }
    say('partner development store', {shop: shop.domain, mode: args.dryRun ? 'dry run' : 'delete'});

    // The catalogue as Shopify holds it now, and the count to check the file by.
    const counted = (await client.request(shop, PRODUCTS_COUNT, {label: 'productsCount'}))?.productsCount;
    const started = await startProductsBulkQuery({client, shop, query: CATALOGUE_QUERY});
    const exported = await waitForBulkOperation({client, shop, id: started.id, log, sleep});
    if (exported.status !== 'COMPLETED') throw new Error(`The export ended ${exported.status} (${exported.errorCode ?? 'no code'})`);
    const text = exported.url ? await (await fetch(exported.url)).text() : '';
    const nodes = text.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
    if (counted?.precision !== 'EXACT' || nodes.length !== Number(counted.count)) {
      throw new Error(`The export holds ${nodes.length} products, Shopify counts ${counted?.count} (${counted?.precision}); nothing is decided on that`);
    }
    const catalogue = splitCatalogue(nodes);
    say('catalogue', {products: nodes.length, withTag: catalogue.seed.length, withoutTag: catalogue.other.length, withTagByRun: seedRuns(catalogue.seed)});
    for (const node of catalogue.other) say('stays', {id: node.id, updatedAt: node.updatedAt, title: node.title});
    if (args.dryRun) return;

    const plan = planDeletion(catalogue, args);
    if (plan.refusal) throw new Error(`Nothing deleted: ${plan.refusal}`);
    const jsonl = deleteJsonl(plan.ids);
    say('to delete', {products: plan.ids.length, first: plan.ids[0], last: plan.ids.at(-1), bytes: Buffer.byteLength(jsonl)});

    const staged = await client.request(shop, STAGED_UPLOADS_CREATE, {
      label: 'seedDeleteUpload',
      idempotent: false,
      variables: {input: [{resource: 'BULK_MUTATION_VARIABLES', filename: 'delete.jsonl', mimeType: 'text/jsonl', httpMethod: 'POST'}]},
    });
    const target = staged.stagedUploadsCreate?.stagedTargets?.[0];
    const uploadErrors = staged.stagedUploadsCreate?.userErrors ?? [];
    if (!target || uploadErrors.length > 0) throw new Error(`No upload target: ${JSON.stringify(uploadErrors)}`);
    const key = target.parameters.find((p) => p.name === 'key')?.value;
    if (!key) throw new Error('The upload target has no key');

    // The file goes last: Shopify's storage refuses a form with fields after it.
    const form = new FormData();
    for (const {name, value} of target.parameters) form.append(name, value);
    form.append('file', new Blob([jsonl], {type: 'text/jsonl'}), 'delete.jsonl');
    const uploaded = await fetch(target.url, {method: 'POST', body: form});
    if (!uploaded.ok) throw new Error(`Upload refused: HTTP ${uploaded.status}`);

    const run = await client.request(shop, BULK_OPERATION_RUN_MUTATION, {
      label: 'seedDeleteRun',
      idempotent: false,
      variables: {mutation: PRODUCT_DELETE_MUTATION, stagedUploadPath: key, clientIdentifier: `sbe-seed-delete-${plan.ids.length}`},
    });
    const runErrors = run.bulkOperationRunMutation?.userErrors ?? [];
    const operation = run.bulkOperationRunMutation?.bulkOperation;
    // Shopify's answer as it is: what to do instead is decided by a person.
    if (!operation || runErrors.length > 0) throw new Error(`Bulk mutation not started, Shopify said: ${JSON.stringify(runErrors)}`);
    const runStarted = Date.now();
    say('bulk mutation started', {id: operation.id, status: operation.status});

    const finished = await waitForBulkOperation({client, shop, id: operation.id, log, sleep, pollMs: POLL_EVERY_MS});
    const result = finished.url ? readResults(await (await fetch(finished.url)).text()) : {deleted: 0, errors: []};
    say('done', {
      status: finished.status,
      errorCode: finished.errorCode ?? null,
      objectCount: Number(finished.objectCount ?? 0),
      deleted: result.deleted,
      notDeleted: plan.ids.length - result.deleted,
      partialData: Boolean(finished.partialDataUrl),
      runMs: Date.now() - runStarted,
    });
    for (const error of result.errors.slice(0, 20)) say('shopify error', error);
    if (result.errors.length > 20) say('more errors', {count: result.errors.length - 20});
  } finally {
    await closeRedis();
    await closePools();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error(`delete-seed failed: ${error.message}`);
    process.exitCode = 1;
  });
}
