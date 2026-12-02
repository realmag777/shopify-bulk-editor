// The webhook worker: what each topic does, and the needs_reauth deferral
// required by D-033, requirement 6.
//
// The processor is called directly with a fake job, which is what BullMQ does
// anyway. That keeps these tests about the handlers rather than about queue
// plumbing, which the queue's own library already covers.

import test from 'node:test';
import assert from 'node:assert/strict';

import {createWebhookProcessor, reinstalledSinceUninstall, uninstallPredatesLastOpen} from '../src/workers/webhook.js';
import {
  requireUsableShop,
  topicNeedsShopify,
  TOPICS_NEEDING_SHOPIFY,
  DEFER_MS,
  shopAcceptsCatalogueEvents,
  recordIgnoredCatalogueWebhook,
  IGNORED_WEBHOOKS_KEY,
} from '../src/workers/shop-guard.js';
import {TOPIC} from '../src/connectors/shopify/webhooks.js';
import {registerPlanTriggers} from '../src/workers/plan.js';
import {Hooks} from '../src/core/hooks.js';
import {testConfig, silentLog, caughtAsync} from './helpers/env.js';
import {shopRow} from './helpers/shop.js';
import {asCoreRepo, asTenantRepo} from './helpers/fakes.js';

const config = testConfig();
const SHOP_DOMAIN = 'example.myshopify.com';

function fakeJob(topic, overrides = {}) {
  const moved = [];
  return {
    name: topic,
    data: {topic, shopDomain: SHOP_DOMAIN, webhookId: 'wh-1', eventId: 'ev-1', body: '{}', ...overrides},
    moved,
    moveToDelayed: async (at, token) => { moved.push({at, token}); },
  };
}

// In-memory core repo, recording what the handlers did.
// Models the journal closely enough that a row deleted by one call is really
// gone for the next - which is the whole point of the Q-017 tests.
function fakeCoreRepo({shop = null, journal = []} = {}) {
  const calls = {
    uninstalled: [], redacted: [], tokensDeleted: [], webhookLogDeleted: [],
    finished: [], compliance: [],
  };

  const rows = new Map(journal.map((r) => [r.webhook_id, {...r}]));

  return asCoreRepo({
    calls,
    rows,
    async findShopByDomain() { return shop; },
    async markShopUninstalled(_c, id) { calls.uninstalled.push(id); },
    async markShopRedacted(_c, id) { calls.redacted.push(id); },
    async deleteShopToken(_c, id) { calls.tokensDeleted.push(id); },

    async deleteWebhookLogForShop(_c, domain, {exceptWebhookId = null} = {}) {
      calls.webhookLogDeleted.push({domain, exceptWebhookId});
      let removed = 0;
      for (const [id, row] of rows) {
        if (row.shop_domain !== domain) continue;
        if (exceptWebhookId !== null && id === exceptWebhookId) continue;
        rows.delete(id);
        removed += 1;
      }
      return removed;
    },

    async finishWebhook(_c, webhookId, status, error = null) {
      calls.finished.push({webhookId, status, error});
      const row = rows.get(webhookId);
      if (!row) return 0;
      Object.assign(row, {status, error, processed_at: new Date()});
      return 1;
    },

    async markComplianceRecord(_c, webhookId, action) {
      calls.compliance.push({webhookId, action});
      const row = rows.get(webhookId);
      if (row) row.compliance_action = action;
      return row ? 1 : 0;
    },
  });
}

// A full sbe_core row (tests/helpers/shop.js), active unless overridden.
function activeShop(overrides = {}) {
  return shopRow({shop_domain: SHOP_DOMAIN, ...overrides});
}

// dropDatabase is faked, and so is the settlement of the points before it
// (stage 7, step 3). These tests are about which calls the handlers make, not
// about MariaDB, and a real DROP DATABASE here would both be pointless and
// leave a connection pool open behind the test run. `order` - the two, as
// they came.
function build(repo, {hooks = new Hooks({log: silentLog()})} = {}) {
  const dropped = [];
  const order = [];
  const processor = createWebhookProcessor({
    config,
    log: silentLog(),
    hooks,
    repo,
    dropDatabase: async (_config, shopId) => {
      dropped.push(shopId);
      order.push(`drop ${shopId}`);
    },
    settleRedacted: async (_config, shop) => { order.push(`points ${shop.id}`); },
  });
  processor.dropped = dropped;
  processor.order = order;
  return processor;
}

// ─── app/uninstalled ──────────────────────────────────────────────────────────

test('app/uninstalled marks the shop and deletes the token', async () => {
  const repo = fakeCoreRepo({shop: activeShop()});
  const outcome = await build(repo)(fakeJob(TOPIC.APP_UNINSTALLED), 'tok');

  assert.equal(outcome, 'done');
  assert.deepEqual(repo.calls.uninstalled, [1]);
  assert.deepEqual(repo.calls.finished, [{webhookId: 'wh-1', status: 'done', error: null}]);
});

// Stage 7, step 4c (R-18 a, R-106 a; the Revizor's R-131 c): the uninstall
// itself decides nothing of the plan - it queues a direct check of the shop,
// as the worker wires it (workers/plan.js, registerPlanTriggers). A check that
// cannot be queued does not fail the uninstall.
test('app/uninstalled queues a direct check of the shop\'s plan - the leaving for Free is the answer\'s, not the webhook\'s', async () => {
  const hooks = new Hooks({log: silentLog()});
  const queued = [];
  registerPlanTriggers({config, hooks, log: silentLog(), enqueue: async (_config, job) => { queued.push(job); }});
  const repo = fakeCoreRepo({shop: activeShop({id: 7})});
  assert.equal(await build(repo, {hooks})(fakeJob(TOPIC.APP_UNINSTALLED), 'tok'), 'done');
  assert.deepEqual(queued, [{shopId: 7, shopDomain: SHOP_DOMAIN, via: 'uninstall', priority: 'medium'}]);
  assert.deepEqual(repo.calls.uninstalled, [7], 'only marked - nothing of its points here');

  const failing = new Hooks({log: silentLog()});
  const log = silentLog();
  registerPlanTriggers({config, hooks: failing, log, enqueue: async () => { throw new Error('Redis went away'); }});
  assert.equal(await build(fakeCoreRepo({shop: activeShop({id: 8})}), {hooks: failing})(fakeJob(TOPIC.APP_UNINSTALLED), 'tok'), 'done');
  assert.ok(log.entries.some((entry) => entry.level === 'warn' && /not queued/.test(entry.m)));
});

// Q-025, option 2 (D-086): the worker was down through an uninstall and a
// quick reinstall; the app was opened with a token issued after the uninstall
// was triggered. Both times are Shopify's (D-050).
test('a late app/uninstalled - triggered before the app was opened again - is not applied: ignored, with a note and a warning', async () => {
  const shop = activeShop({last_id_token_iat: new Date('2026-09-26T10:00:05.000Z')});
  const repo = fakeCoreRepo({shop, journal: [{webhook_id: 'wh-1', shop_domain: SHOP_DOMAIN, topic: 'app/uninstalled', status: 'queued'}]});
  const warned = [];
  const processor = createWebhookProcessor({
    config,
    log: {...silentLog(), warn: (m, d) => warned.push({m, d}), child() { return this; }},
    hooks: new Hooks({log: silentLog()}),
    repo,
    dropDatabase: async () => assert.fail('nothing is dropped'),
  });

  const outcome = await processor(fakeJob(TOPIC.APP_UNINSTALLED, {triggeredAt: '2026-09-26T10:00:00.123456789Z'}), 'tok');

  assert.equal(outcome, 'ignored');
  assert.deepEqual(repo.calls.uninstalled, [], 'the shop stays active');
  assert.deepEqual(repo.calls.tokensDeleted, [], 'and keeps its token');
  assert.deepEqual(repo.calls.finished, [{webhookId: 'wh-1', status: 'ignored', error: 'skipped: app opened again at 2026-09-26T10:00:05.000Z'}]);
  assert.equal(warned.length, 1);
  assert.equal(warned[0].m, 'App uninstall NOT applied: the app was opened again after it');
});

test('an app/uninstalled after the app was last opened is applied as before; so is one with either time missing', async () => {
  const opened = new Date('2026-09-26T10:00:05.000Z');
  for (const [what, shopOverrides, triggeredAt] of [
    ['triggered after the last open', {last_id_token_iat: opened}, '2026-09-26T10:00:05.500Z'],
    ['no open noted yet', {last_id_token_iat: null}, '2026-09-26T10:00:00Z'],
    ['no X-Shopify-Triggered-At', {last_id_token_iat: opened}, undefined],
    ['an unreadable X-Shopify-Triggered-At', {last_id_token_iat: opened}, 'yesterday'],
  ]) {
    const repo = fakeCoreRepo({shop: activeShop(shopOverrides)});
    const outcome = await build(repo)(fakeJob(TOPIC.APP_UNINSTALLED, triggeredAt === undefined ? {} : {triggeredAt}), 'tok');
    assert.equal(outcome, 'done', what);
    assert.deepEqual(repo.calls.uninstalled, [1], what);
  }
  assert.equal(uninstallPredatesLastOpen(activeShop({last_id_token_iat: opened}), '2026-09-26T10:00:04.999Z'), true);
  assert.equal(uninstallPredatesLastOpen(activeShop({last_id_token_iat: opened}), '2026-09-26T10:00:05.000Z'), false, 'the same moment is not earlier');
});

// The merchant may come back next week; their history should still be there.
// Shopify sends shop/redact separately when the data really must go.
test('app/uninstalled does NOT drop the shop database', async () => {
  const repo = fakeCoreRepo({shop: activeShop()});
  await build(repo)(fakeJob(TOPIC.APP_UNINSTALLED), 'tok');

  assert.deepEqual(repo.calls.redacted, []);
  assert.deepEqual(repo.calls.webhookLogDeleted, []);
});

test('app/uninstalled fires the shop.uninstalled action', async () => {
  const hooks = new Hooks({log: silentLog()});
  const seen = [];
  hooks.addAction('shop.uninstalled', (ctx) => { seen.push(ctx.shop.id); });

  await build(fakeCoreRepo({shop: activeShop()}), {hooks})(fakeJob(TOPIC.APP_UNINSTALLED), 'tok');

  assert.deepEqual(seen, [1]);
});

// ─── shop/redact ──────────────────────────────────────────────────────────────

// The tombstone rule from D-025: the row survives so the status has somewhere
// to live, everything else goes.
// A journal holding four earlier deliveries for this shop, one for a stranger,
// and the redact delivery itself.
function journalWithRedact() {
  return [
    {webhook_id: 'old-1', shop_domain: SHOP_DOMAIN, topic: 'app/uninstalled', status: 'done'},
    {webhook_id: 'old-2', shop_domain: SHOP_DOMAIN, topic: 'customers/redact', status: 'ignored'},
    {webhook_id: 'other-shop', shop_domain: 'someone-else.myshopify.com', topic: 'shop/redact', status: 'ignored'},
    {webhook_id: 'wh-1', shop_domain: SHOP_DOMAIN, topic: 'shop/redact', status: 'queued'},
  ];
}

test('shop/redact drops the database, removes the token and the log, leaves a tombstone', async () => {
  const repo = fakeCoreRepo({shop: activeShop(), journal: journalWithRedact()});
  const processor = build(repo);
  const outcome = await processor(fakeJob(TOPIC.SHOP_REDACT), 'tok');

  assert.equal(outcome, 'done');
  assert.deepEqual(processor.dropped, [1]);
  // The points first, while the database can still say what was written
  // (stage 7, step 3; R-78).
  assert.deepEqual(processor.order, ['points 1', 'drop 1']);
  assert.deepEqual(repo.calls.tokensDeleted, [1]);
  assert.deepEqual(repo.calls.redacted, [1]);
  assert.deepEqual(repo.calls.webhookLogDeleted, [{domain: SHOP_DOMAIN, exceptWebhookId: 'wh-1'}]);
});

// Q-017. The row recording that the erasure happened is the evidence that it
// happened; deleting it along with the rest left nothing in the database.
test('shop/redact keeps its own journal entry and tags it as compliance evidence', async () => {
  const repo = fakeCoreRepo({shop: activeShop(), journal: journalWithRedact()});

  await build(repo)(fakeJob(TOPIC.SHOP_REDACT), 'tok');

  const trace = repo.rows.get('wh-1');
  assert.ok(trace, 'the redact delivery deleted its own journal entry');
  assert.equal(trace.status, 'done');
  assert.equal(trace.compliance_action, 'shop_redact');

  // Topic, shop and time are what make the row usable as a trace.
  assert.equal(trace.topic, 'shop/redact');
  assert.equal(trace.shop_domain, SHOP_DOMAIN);
  assert.ok(trace.processed_at instanceof Date);
});

test("shop/redact still erases the shop's other deliveries, and only that shop's", async () => {
  const repo = fakeCoreRepo({shop: activeShop(), journal: journalWithRedact()});

  await build(repo)(fakeJob(TOPIC.SHOP_REDACT), 'tok');

  assert.equal(repo.rows.has('old-1'), false);
  assert.equal(repo.rows.has('old-2'), false);
  assert.equal(repo.rows.has('other-shop'), true, "another shop's row was removed");
  assert.deepEqual([...repo.rows.keys()].sort(), ['other-shop', 'wh-1']);
});

// The other half of Q-017: finishWebhook used to update zero rows here, which
// nothing noticed.
test('the outcome is written to a row that still exists', async () => {
  const repo = fakeCoreRepo({shop: activeShop(), journal: journalWithRedact()});
  const log = silentLog();

  const processor = createWebhookProcessor({
    config, log, hooks: new Hooks({log: silentLog()}), repo,
    dropDatabase: async () => {},
    settleRedacted: async () => {},
  });

  await processor(fakeJob(TOPIC.SHOP_REDACT), 'tok');

  assert.equal(repo.rows.get('wh-1').status, 'done');
  assert.equal(
    log.entries.filter((e) => e.m.includes('journal entry was gone')).length,
    0,
    'the journal entry was missing when the outcome was written'
  );
});

// Shopify redelivers on any non-2xx. With the row gone, the unique index no
// longer rejected the repeat and the whole erasure ran again.
test('a redelivered shop/redact is still deduplicated by its webhook id', async () => {
  const repo = fakeCoreRepo({shop: activeShop(), journal: journalWithRedact()});

  await build(repo)(fakeJob(TOPIC.SHOP_REDACT), 'tok');

  // The row that rejects a repeat at the HTTP layer is still there, with the
  // same key Shopify would resend.
  const trace = repo.rows.get('wh-1');
  assert.ok(trace);
  assert.equal(trace.webhook_id, 'wh-1');
});

// The points before the erasure fail - for a reason other than a database
// already gone (stage 7, step 3; R-100 a): the job fails and is run again, and
// nothing is erased meanwhile. Erasing would leave the reserves to the sweep,
// which lets them go: what an unfinished operation wrote would go unpaid.
test('shop/redact whose points cannot be settled fails, and erases nothing: no drop, no token removed, no tombstone', async () => {
  const repo = fakeCoreRepo({shop: activeShop(), journal: journalWithRedact()});
  const dropped = [];
  const processor = createWebhookProcessor({
    config, log: silentLog(), hooks: new Hooks({log: silentLog()}), repo,
    dropDatabase: async (_config, shopId) => { dropped.push(shopId); },
    settleRedacted: async () => { throw new Error('sbe_core down'); },
  });

  const failed = await processor(fakeJob(TOPIC.SHOP_REDACT), 'tok').then(() => null, (error) => error);
  assert.equal(failed?.message, 'sbe_core down', 'the job fails - BullMQ runs it again');
  assert.deepEqual(dropped, []);
  assert.deepEqual(repo.calls.tokensDeleted, []);
  assert.deepEqual(repo.calls.redacted, []);
  assert.deepEqual(repo.calls.finished.map((row) => row.status), ['failed']);
});

// ─── shop/redact after a reinstall (D-053) ────────────────────────────────────

// The stage 1 reinstall: uninstalled at 13:45:36.823, installed again later.
const UNINSTALLED_AT = new Date('2026-09-23T13:45:36.823Z');
const REINSTALLED_AT = new Date('2026-09-23T14:00:00.000Z');

test('shop/redact is NOT carried out for a shop reinstalled after the uninstall', async () => {
  const shop = activeShop({installed_at: REINSTALLED_AT, uninstalled_at: UNINSTALLED_AT});
  const repo = fakeCoreRepo({shop, journal: journalWithRedact()});
  const log = silentLog();
  const processor = createWebhookProcessor({
    config, log, hooks: new Hooks({log: silentLog()}), repo,
    dropDatabase: async () => { throw new Error('the database of a reinstalled shop was dropped'); },
    settleRedacted: async () => { throw new Error('the points of a reinstalled shop were settled for a redact'); },
  });

  const outcome = await processor(fakeJob(TOPIC.SHOP_REDACT), 'tok');

  assert.equal(outcome, 'ignored');
  assert.deepEqual(repo.calls.tokensDeleted, []);
  assert.deepEqual(repo.calls.redacted, []);
  assert.deepEqual(repo.calls.webhookLogDeleted, []);
  assert.deepEqual(repo.calls.compliance, [{webhookId: 'wh-1', action: 'shop_redact_skipped'}]);
  assert.deepEqual(repo.calls.finished, [
    {webhookId: 'wh-1', status: 'ignored', error: 'skipped: shop reinstalled at 2026-09-23T14:00:00.000Z'},
  ]);

  // The trace of the decision: the delivery's own row, tagged and explained,
  // and the shop's other deliveries untouched.
  const trace = repo.rows.get('wh-1');
  assert.equal(trace.compliance_action, 'shop_redact_skipped');
  assert.equal(trace.status, 'ignored');
  assert.equal(repo.rows.has('old-1'), true);
  assert.equal(repo.rows.has('old-2'), true);

  const warned = log.entries.filter((e) => e.level === 'warn' && e.m.includes('redact NOT carried out'));
  assert.equal(warned.length, 1);
  assert.equal(warned[0].d.installedAt, '2026-09-23T14:00:00.000Z');
  assert.equal(warned[0].d.uninstalledAt, '2026-09-23T13:45:36.823Z');
});

test('shop/redact for a shop still uninstalled is carried out', async () => {
  const shop = activeShop({
    status: 'uninstalled',
    installed_at: new Date('2026-09-22T17:16:20.346Z'),
    uninstalled_at: UNINSTALLED_AT,
  });
  const repo = fakeCoreRepo({shop, journal: journalWithRedact()});
  const processor = build(repo);

  const outcome = await processor(fakeJob(TOPIC.SHOP_REDACT), 'tok');

  assert.equal(outcome, 'done');
  assert.deepEqual(processor.dropped, [1]);
  assert.deepEqual(repo.calls.redacted, [1]);
  assert.deepEqual(repo.calls.compliance, [{webhookId: 'wh-1', action: 'shop_redact'}]);
});

// Active, but its current installation is OLDER than the uninstall the redact
// refers to - nothing says the data became live again, so the redact stands.
test('shop/redact is carried out when the installation predates the uninstall', async () => {
  const shop = activeShop({installed_at: new Date('2026-09-23T13:00:00.000Z'), uninstalled_at: UNINSTALLED_AT});
  const repo = fakeCoreRepo({shop, journal: journalWithRedact()});
  const processor = build(repo);

  const outcome = await processor(fakeJob(TOPIC.SHOP_REDACT), 'tok');

  assert.equal(outcome, 'done');
  assert.deepEqual(processor.dropped, [1]);
  assert.deepEqual(repo.calls.compliance, [{webhookId: 'wh-1', action: 'shop_redact'}]);
});

// No uninstall on record: nothing to compare with, and the rule only ever
// skips on positive evidence of a reinstall.
test('shop/redact is carried out for an active shop with no uninstall on record', async () => {
  const shop = activeShop({installed_at: REINSTALLED_AT, uninstalled_at: null});
  const repo = fakeCoreRepo({shop, journal: journalWithRedact()});
  const processor = build(repo);

  const outcome = await processor(fakeJob(TOPIC.SHOP_REDACT), 'tok');

  assert.equal(outcome, 'done');
  assert.deepEqual(processor.dropped, [1]);
  assert.deepEqual(repo.calls.compliance, [{webhookId: 'wh-1', action: 'shop_redact'}]);
});

test('the reinstall rule needs an active shop and an installation strictly after the uninstall', () => {
  const later = {installed_at: REINSTALLED_AT, uninstalled_at: UNINSTALLED_AT};

  assert.equal(reinstalledSinceUninstall(activeShop(later)), true);
  assert.equal(reinstalledSinceUninstall(activeShop({...later, status: 'installing'})), false);
  assert.equal(reinstalledSinceUninstall(activeShop({...later, status: 'redacted'})), false);
  assert.equal(
    reinstalledSinceUninstall(activeShop({installed_at: UNINSTALLED_AT, uninstalled_at: UNINSTALLED_AT})),
    false,
    'the same moment is not "after"'
  );
  assert.equal(reinstalledSinceUninstall(activeShop({...later, installed_at: null})), false);
  assert.equal(reinstalledSinceUninstall(null), false);
});

// ─── customers/* ──────────────────────────────────────────────────────────────

// We hold no customer data, so there is nothing to erase or hand over. The
// subscriptions are still mandatory, so the deliveries are recorded rather than
// dropped.
test('customer compliance topics are recorded as ignored', async () => {
  for (const topic of [TOPIC.CUSTOMERS_REDACT, TOPIC.CUSTOMERS_DATA_REQUEST]) {
    const repo = fakeCoreRepo({shop: activeShop()});
    const outcome = await build(repo)(fakeJob(topic), 'tok');

    assert.equal(outcome, 'ignored');
    assert.equal(repo.calls.finished[0].status, 'ignored');
  }
});

// This one happens on every fresh `shopify app dev`: Shopify delivers
// app/uninstalled for the previous install before the shop exists in our
// database. It has to be a quiet skip, not an error - a failure here would
// retry five times and then sit in the failed set looking like a real problem.
test('app/uninstalled for a shop we have never seen is skipped quietly', async () => {
  const repo = fakeCoreRepo({shop: null});
  const log = silentLog();
  const processor = createWebhookProcessor({
    config,
    log,
    hooks: new Hooks({log: silentLog()}),
    repo,
    dropDatabase: async () => { throw new Error('must not be called'); },
  });

  const outcome = await processor(fakeJob(TOPIC.APP_UNINSTALLED), 'tok');

  assert.equal(outcome, 'ignored');
  assert.deepEqual(repo.calls.uninstalled, []);
  assert.deepEqual(repo.calls.finished, [{webhookId: 'wh-1', status: 'ignored', error: null}]);
  assert.equal(log.entries.filter((e) => e.level === 'error').length, 0);
});

test('shop/redact for an unknown shop drops nothing and does not fail', async () => {
  const repo = fakeCoreRepo({shop: null});
  const processor = build(repo);

  const outcome = await processor(fakeJob(TOPIC.SHOP_REDACT), 'tok');

  assert.equal(outcome, 'ignored');
  assert.deepEqual(processor.dropped, []);
  assert.deepEqual(repo.calls.redacted, []);
});

test('customer compliance works even for a shop we do not know', async () => {
  const repo = fakeCoreRepo({shop: null});
  const outcome = await build(repo)(fakeJob(TOPIC.CUSTOMERS_REDACT), 'tok');

  assert.equal(outcome, 'ignored');
});

// ─── unknown and failing ──────────────────────────────────────────────────────

test('an unhandled topic is recorded as ignored, not retried', async () => {
  const repo = fakeCoreRepo({shop: activeShop()});
  // A topic we do not subscribe to and have no handler for. (This used to be
  // products/update, until stage 1 gave that one a handler.)
  const outcome = await build(repo)(fakeJob('collections/update'), 'tok');

  assert.equal(outcome, 'ignored');
});

test('a handler failure is recorded and rethrown so BullMQ retries', async () => {
  const repo = fakeCoreRepo({shop: activeShop()});
  repo.markShopUninstalled = async () => { throw new Error('database is down'); };

  const error = await caughtAsync(() => build(repo)(fakeJob(TOPIC.APP_UNINSTALLED), 'tok'));

  assert.ok(error);
  assert.equal(error.message, 'database is down');
  assert.equal(repo.calls.finished[0].status, 'failed');
  assert.equal(repo.calls.finished[0].error, 'database is down');
});

// ─── needs_reauth deferral (D-033, requirement 6) ─────────────────────────────

test('the guard defers a job for a shop flagged needs_reauth', async () => {
  const repo = fakeCoreRepo({shop: activeShop({auth_state: 'needs_reauth'})});
  const job = fakeJob('products/update');
  const before = Date.now();

  const error = await caughtAsync(
    () => requireUsableShop(config, {shopDomain: SHOP_DOMAIN, job, token: 'tok', log: silentLog(), repo})
  );

  // DelayedError is how BullMQ is told this was rescheduled, not failed.
  assert.equal(error.name, 'DelayedError');
  assert.equal(job.moved.length, 1);
  assert.equal(job.moved[0].token, 'tok');
  assert.ok(job.moved[0].at >= before + DEFER_MS);
});

test('the guard lets a healthy shop through', async () => {
  const repo = fakeCoreRepo({shop: activeShop()});
  const job = fakeJob('products/update');

  const shop = await requireUsableShop(
    config, {shopDomain: SHOP_DOMAIN, job, token: 'tok', log: silentLog(), repo}
  );

  assert.equal(shop.id, 1);
  assert.equal(job.moved.length, 0);
});

// A deferral must not be written to webhook_log as a failure: the retry still
// has to be able to complete the row.
test('a deferral is not recorded as a failed delivery', async () => {
  const repo = fakeCoreRepo({shop: activeShop({auth_state: 'needs_reauth'})});
  // Pretend this topic needs Shopify, the way stage 1 product topics will.
  TOPICS_NEEDING_SHOPIFY.add('products/update');

  try {
    const job = fakeJob('products/update');
    const error = await caughtAsync(() => build(repo)(job, 'tok'));

    assert.equal(error.name, 'DelayedError');
    assert.equal(job.moved.length, 1);
    assert.deepEqual(repo.calls.finished, [], 'the delivery was marked before the retry ran');
  } finally {
    TOPICS_NEEDING_SHOPIFY.delete('products/update');
  }
});

// Compliance is a legal obligation and touches only our own database. It must
// run whatever state the credential is in.
test('compliance topics are never deferred, even with needs_reauth', async () => {
  for (const topic of [TOPIC.SHOP_REDACT, TOPIC.CUSTOMERS_REDACT, TOPIC.APP_UNINSTALLED]) {
    assert.equal(topicNeedsShopify(topic), false, `${topic} would be deferred`);

    const repo = fakeCoreRepo({shop: activeShop({auth_state: 'needs_reauth'})});
    const job = fakeJob(topic);

    await build(repo)(job, 'tok');
    assert.equal(job.moved.length, 0, `${topic} was deferred`);
  }
});

// ─── bulk_operations/finish ───────────────────────────────────────────────────
//
// The body says "done" and carries no download URL (S-23), so the handler's
// entire job is to wake the sync job that is already waiting. It writes
// nothing and calls nothing in Shopify.

test('bulk_operations/finish leaves a signal for the waiting sync job', async () => {
  const repo = fakeCoreRepo({shop: activeShop()});
  const signals = [];

  const processor = createWebhookProcessor({
    config,
    log: silentLog(),
    hooks: new Hooks({log: silentLog()}),
    repo,
    redis: {},
    signal: async (_config, _redis, shopId, payload) => signals.push({shopId, payload}),
  });

  const outcome = await processor(
    fakeJob(TOPIC.BULK_OPERATIONS_FINISH, {
      body: JSON.stringify({
        admin_graphql_api_id: 'gid://shopify/BulkOperation/1',
        status: 'completed',
        completed_at: '2026-09-22T19:20:03Z',
      }),
    }),
    'tok'
  );

  assert.equal(outcome, 'done');
  assert.equal(signals.length, 1);
  assert.equal(signals[0].shopId, 1);
  assert.equal(signals[0].payload.operationId, 'gid://shopify/BulkOperation/1');
});

test('an unreadable bulk_operations/finish body still wakes the sync job', async () => {
  const repo = fakeCoreRepo({shop: activeShop()});
  const signals = [];

  const processor = createWebhookProcessor({
    config,
    log: silentLog(),
    hooks: new Hooks({log: silentLog()}),
    repo,
    redis: {},
    signal: async (_config, _redis, shopId) => signals.push(shopId),
  });

  // The signal does not depend on the body: the waiting job asks the API for
  // everything that matters anyway.
  const outcome = await processor(
    fakeJob(TOPIC.BULK_OPERATIONS_FINISH, {body: 'not json at all'}),
    'tok'
  );

  assert.equal(outcome, 'done');
  assert.deepEqual(signals, [1]);
});

test('bulk_operations/finish for an unknown shop is ignored, not signalled', async () => {
  const repo = fakeCoreRepo({shop: null});
  const signals = [];

  const processor = createWebhookProcessor({
    config,
    log: silentLog(),
    hooks: new Hooks({log: silentLog()}),
    repo,
    redis: {},
    signal: async () => signals.push(1),
  });

  const outcome = await processor(fakeJob(TOPIC.BULK_OPERATIONS_FINISH), 'tok');

  assert.equal(outcome, 'ignored');
  assert.deepEqual(signals, []);
});

// ─── D-047: the window between a reinstall and the first app open ─────────────
//
// Shopify has no "app installed" webhook (S-31), so a reinstalled shop is live
// in Shopify while still `uninstalled` here. Product events that arrive in that
// window are dropped rather than written: the mirror in a kept database is as
// old as the gap, and half-updating it is worse than leaving it plainly old.

test('catalogue events are accepted only for an active shop with a database', () => {
  assert.equal(shopAcceptsCatalogueEvents(activeShop()), true);

  assert.equal(shopAcceptsCatalogueEvents(null), false);
  assert.equal(shopAcceptsCatalogueEvents(activeShop({status: 'uninstalled'})), false);
  assert.equal(shopAcceptsCatalogueEvents(activeShop({status: 'redacted'})), false);
  assert.equal(shopAcceptsCatalogueEvents(activeShop({status: 'installing'})), false);
  // Active but not provisioned yet: there is nowhere to write.
  assert.equal(shopAcceptsCatalogueEvents(activeShop({db_name: null})), false);
});

test('a dropped catalogue event is counted where the diagnostics page can see it', async () => {
  const state = new Map();
  const ctx = {
    repo: asTenantRepo({
      syncState: {
        get: async (key) => state.get(key) ?? null,
        set: async (key, value) => state.set(key, value),
      },
    }),
  };

  await recordIgnoredCatalogueWebhook({ctx, topic: 'products/update', status: 'uninstalled'});
  await recordIgnoredCatalogueWebhook({ctx, topic: 'products/delete', status: 'uninstalled'});

  const counter = state.get(IGNORED_WEBHOOKS_KEY);
  assert.equal(counter.count, 2);
  assert.equal(counter.lastTopic, 'products/delete');
  assert.equal(counter.shopStatus, 'uninstalled');
  assert.ok(counter.lastAt);
});

test('counting a dropped event never fails the webhook', async () => {
  // A redacted shop has no database at all, and a counter is not worth a
  // failed delivery.
  const ctx = {
    repo: asTenantRepo({
      syncState: {
        get: async () => { throw new Error('no such database'); },
        set: async () => {},
      },
    }),
  };

  assert.equal(await recordIgnoredCatalogueWebhook({ctx, topic: 'products/create', log: silentLog()}), null);
  assert.equal(await recordIgnoredCatalogueWebhook({ctx: null, topic: 'products/create'}), null);
});
