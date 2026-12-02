// The worker's jobs of a shop's plan (stage 7, step 4c; workers/plan.js) and
// the feed of the Partner API (core/points/feed.js): a direct check of one
// shop - a removed one too, before the shop guards of the sync (R-118) - the
// daily round spread over the day, the schedules, and the feed read in the
// order of its events with an overlap, a freeze its only own decision (R-108).
// No database, no Redis, no Partner API: the parts are fakes held to the real
// ones' names.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createPlanJobs,
  registerPlanSchedules,
  enqueuePlanCheck,
  planCheckDeduplicationId,
  PLAN_JOB,
  FEED_SCHEDULER_ID,
  SWEEP_SCHEDULER_ID,
  SWEEP_EVERY_MS,
} from '../src/workers/plan.js';
import {createSyncProcessor} from '../src/workers/sync.js';
import {readFeed, OVERLAP_MS, PAGES_PER_READ} from '../src/core/points/feed.js';
import {createPartnerClient, PartnerError} from '../src/connectors/shopify/partner.js';
import {testConfig, silentLog, caughtAsync} from './helpers/env.js';
import {shopRow} from './helpers/shop.js';
import {asCoreRepo} from './helpers/fakes.js';
import {connectRedis, SKIP_MESSAGE} from './helpers/redis.js';

const config = testConfig();
const APP = 'gid://shopify/App/193172482';

// ─── The jobs ─────────────────────────────────────────────────────────────────

function planFakes({shop}) {
  const asked = [];
  const ensured = [];
  const queued = [];
  const jobs = createPlanJobs({
    config,
    log: silentLog(),
    planCheck: {check: async (ctx, options) => { asked.push({shopId: ctx.shop.id, ...options}); return {checked: false, failure: 'not_configured'}; }},
    partner: {configured: false},
    repo: asCoreRepo({
      findShopById: async () => shop,
      listActiveShops: async () => [shopRow({id: 1, shop_domain: 'a.myshopify.com'}), shopRow({id: 2, shop_domain: 'b.myshopify.com'}), shopRow({id: 3, shop_domain: 'c.myshopify.com'})],
    }),
    createContext: (_config, row) => ({shop: {id: row.id}, log: silentLog(), points: {ensure: async () => { ensured.push(row.id); }}}),
    enqueue: async (_config, job) => { queued.push(job); },
  });
  return {jobs, asked, ensured, queued};
}

test('a check of a removed shop runs - its time caught up with first, then asked; one gone or not installed is left alone (R-118, R-106 a)', async () => {
  const removed = planFakes({shop: shopRow({id: 7, status: 'uninstalled'})});
  const done = await removed.jobs({name: PLAN_JOB.CHECK, data: {shopId: 7, via: 'uninstall', priority: 'medium'}});
  assert.deepEqual(done, {outcome: 'checked', checked: false, failure: 'not_configured'});
  assert.deepEqual([removed.ensured, removed.asked], [[7], [{shopId: 7, via: 'uninstall', priority: 'medium'}]]);
  for (const shop of [null, shopRow({id: 7, status: 'redacted', db_name: null}), shopRow({id: 7, status: 'installing'})]) {
    const fakes = planFakes({shop});
    assert.deepEqual(await fakes.jobs({name: PLAN_JOB.CHECK, data: {shopId: 7, via: 'feed', priority: 'medium'}}), {outcome: 'ignored'});
    assert.deepEqual([fakes.ensured, fakes.asked], [[], []]);
  }
  await assert.rejects(removed.jobs({name: 'something_else', data: {}}), TypeError);
});

test('the daily round: every active shop asked at the lowest priority, spread over the day', async () => {
  const {jobs, queued} = planFakes({shop: null});
  assert.deepEqual(await jobs({name: PLAN_JOB.SWEEP, data: {}}), {outcome: 'queued', shops: 3});
  const gap = Math.floor(SWEEP_EVERY_MS / 3);
  assert.deepEqual(queued, [
    {shopId: 1, shopDomain: 'a.myshopify.com', via: 'daily', priority: 'low', delay: 0},
    {shopId: 2, shopDomain: 'b.myshopify.com', via: 'daily', priority: 'low', delay: gap},
    {shopId: 3, shopDomain: 'c.myshopify.com', via: 'daily', priority: 'low', delay: 2 * gap},
  ]);
});

test('the jobs of the plan go before the shop guards of the sync: a removed shop has no token and is not active (R-118); a worker without them leaves them alone', async () => {
  const seen = [];
  const processor = createSyncProcessor({config, log: silentLog(), client: {}, redis: {}, planJobs: async (job) => { seen.push(job.name); return 'planned'; }});
  for (const name of Object.values(PLAN_JOB)) assert.equal(await processor({name, data: {shopId: 7, shopDomain: 'gone.myshopify.com'}}, 'tok'), 'planned');
  assert.deepEqual(seen, Object.values(PLAN_JOB));
  const bare = createSyncProcessor({config, log: silentLog(), client: {}, redis: {}});
  assert.equal(await bare({name: PLAN_JOB.CHECK, data: {shopId: 7}}, 'tok'), 'ignored');
});

// R-134: the round's check is delayed up to a day ahead; BullMQ ignores a job
// whose deduplication id belongs to one not yet over, a delayed one too. On a
// real queue, a name of its own (a dev worker next door must not take them).
test('a delayed check of the round does not swallow an urgent one: the round\'s and the urgent have their own deduplication; two urgent - one (R-134)', async (t) => {
  const redis = await connectRedis(config);
  if (!redis) return t.skip(SKIP_MESSAGE);
  const {Queue} = await import('bullmq');
  const queue = new Queue('plan-dedup-test', {connection: redis, prefix: config.redis.queuePrefix});
  await queue.obliterate({force: true}).catch(() => {});
  try {
    assert.equal(planCheckDeduplicationId(7, 'daily'), 'plan_check-7-daily');
    assert.equal(planCheckDeduplicationId(7, 'uninstall'), planCheckDeduplicationId(7, 'feed'));
    await enqueuePlanCheck(config, {shopId: 7, shopDomain: 'x.myshopify.com', via: 'daily', priority: 'low', delay: 3_600_000}, queue);
    await enqueuePlanCheck(config, {shopId: 7, shopDomain: 'x.myshopify.com', via: 'uninstall', priority: 'medium'}, queue);
    await enqueuePlanCheck(config, {shopId: 7, shopDomain: 'x.myshopify.com', via: 'feed', priority: 'medium'}, queue);
    const counts = await queue.getJobCounts('delayed', 'waiting');
    assert.deepEqual(counts, {delayed: 1, waiting: 1}, 'the uninstall\'s check is queued beside the round\'s; the feed\'s - one with it');
    const waiting = await queue.getJobs(['waiting']);
    assert.equal(waiting[0].data.via, 'uninstall');
  } finally {
    await queue.obliterate({force: true}).catch(() => {});
    await queue.close();
    redis.disconnect();
  }
});

test('the schedules: the daily round always; the feed every plan_check.feed_interval_seconds while the Partner API is configured, and none otherwise', async () => {
  const calls = [];
  const queue = {
    upsertJobScheduler: async (id, every, job) => { calls.push(['upsert', id, every.every, job.name]); },
    removeJobScheduler: async (id) => { calls.push(['remove', id]); },
  };
  await registerPlanSchedules(config, {configured: true}, queue);
  await registerPlanSchedules(config, {configured: false}, queue);
  assert.deepEqual(calls, [
    ['upsert', SWEEP_SCHEDULER_ID, SWEEP_EVERY_MS, PLAN_JOB.SWEEP],
    ['upsert', FEED_SCHEDULER_ID, 60_000, PLAN_JOB.FEED],
    ['upsert', SWEEP_SCHEDULER_ID, SWEEP_EVERY_MS, PLAN_JOB.SWEEP],
    ['remove', FEED_SCHEDULER_ID],
  ]);
});

// ─── The feed ─────────────────────────────────────────────────────────────────

const at = (text) => new Date(`2026-10-17T${text}Z`);
const event = (id, eventType, occurredAt, shop = {}) => ({id, eventType, occurredAt: at(occurredAt), shopGid: shop.gid ?? null, shopDomain: shop.domain ?? null});
const SHOP_A = shopRow({id: 11, shop_domain: 'a.myshopify.com', shopify_shop_id: 548380009});
const SHOP_B = shopRow({id: 12, shop_domain: 'b.myshopify.com'});

function feedFakes({cursorAt = null, polledAt = null, seenIds = [], pages = [[]], fail = null}) {
  const log = silentLog();
  const asked = [];
  const queued = [];
  const frozen = [];
  const saved = [];
  const failed = [];
  const partner = {
    configured: true,
    async events(options) {
      asked.push(options);
      if (fail) throw fail;
      const index = options.after === null || options.after === undefined ? 0 : Number(options.after);
      return {events: pages[index] ?? [], next: index + 1 < pages.length ? String(index + 1) : null};
    },
  };
  const repo = asCoreRepo({
    findShopByShopifyId: async (_config, number) => (number === '548380009' ? SHOP_A : null),
    findShopByDomain: async (_config, domain) => (domain === SHOP_B.shop_domain ? SHOP_B : null),
  });
  const read = () => readFeed({
    config, log, partner, repo,
    planCheck: {knownAppId: async () => APP},
    enqueue: async (shop) => { queued.push(shop.id); },
    freeze: async (_config, shopId, change) => { frozen.push({shopId, ...change}); return true; },
    cursor: {
      read: async () => ({cursorAt, polledAt, seenIds}),
      save: async (_config, value) => { saved.push(value); },
      fail: async (_config, code) => { failed.push(code); },
    },
  });
  return {read, log, asked, queued, frozen, saved, failed};
}

test('the feed: no cursor yet - the newest event becomes it, nothing older is followed; not configured or no app id - not read', async () => {
  const fresh = feedFakes({pages: [[event('e9', 'SUBSCRIPTION_UPDATED', '03:00:00.000', {gid: 'gid://shopify/Shop/548380009'})]]});
  assert.deepEqual(await fresh.read(), {outcome: 'started', events: 0});
  assert.deepEqual(fresh.asked.map((options) => [options.first, options.orderBy]), [[1, 'OCCURRED_AT_DESC']]);
  assert.deepEqual([fresh.saved, fresh.queued], [[{cursorAt: at('03:00:00.000'), seenIds: ['e9']}], []]);
  const notConfigured = await readFeed({config, log: silentLog(), partner: {configured: false}, planCheck: {}, repo: {}, enqueue: async () => {}});
  assert.deepEqual(notConfigured, {outcome: 'not_configured'});
  const noApp = await readFeed({config, log: silentLog(), partner: {configured: true}, planCheck: {knownAppId: async () => null}, repo: {}, enqueue: async () => {}});
  assert.deepEqual(noApp, {outcome: 'no_app_id'});
});

test('the feed: from the cursor less the overlap, oldest first; an event read before is not followed twice; each a reason to ask its shop - by its number, else by its domain; a freeze set by the feed itself; others left alone (R-108, R-119 a)', async () => {
  const fakes = feedFakes({
    cursorAt: at('02:00:00.000'),
    seenIds: ['e1'],
    pages: [[
      event('e1', 'SUBSCRIPTION_UPDATED', '01:58:00.000', {gid: 'gid://shopify/Shop/548380009'}),
      event('e2', 'SUBSCRIPTION_UPDATED', '01:59:00.000', {gid: 'gid://shopify/Shop/548380009'}),
      event('e3', 'RELATIONSHIP_UNINSTALLED', '02:01:00.000', {gid: 'gid://shopify/Shop/1', domain: 'b.myshopify.com'}),
      event('e4', 'SUBSCRIPTION_FROZEN', '02:02:00.000', {gid: 'gid://shopify/Shop/548380009'}),
    ], [
      event('e5', 'CHARGE_ONE_TIME', '02:03:00.000', {gid: 'gid://shopify/Shop/548380009'}),
      event('e6', 'SOMETHING_NEW', '02:04:00.000', {gid: 'gid://shopify/Shop/548380009'}),
      event('e7', 'SUBSCRIPTION_CANCELED', '02:05:00.000', {gid: 'gid://shopify/Shop/999', domain: 'unknown.myshopify.com'}),
    ]],
  });
  const tally = await fakes.read();
  assert.deepEqual(tally, {outcome: 'read', events: 6, asked: 3, frozen: 1, unknown: 1});
  assert.deepEqual(fakes.asked.map((options) => [options.appId, options.since.toISOString(), options.after ?? null]),
    [[APP, new Date(at('02:00:00.000').getTime() - OVERLAP_MS).toISOString(), null], [APP, new Date(at('02:00:00.000').getTime() - OVERLAP_MS).toISOString(), '1']],
    'from the cursor less the overlap, page after page');
  assert.deepEqual(fakes.queued, [SHOP_A.id, SHOP_B.id, SHOP_A.id], 'e2 by its number, e3 by its domain, e4 frozen - and asked; e1 read before');
  assert.deepEqual(fakes.frozen, [{shopId: SHOP_A.id, frozen: true, occurredAt: at('02:02:00.000')}]);
  assert.ok(fakes.log.entries.some((entry) => entry.d?.eventType === 'SOMETHING_NEW'), 'an unknown type is logged');
  assert.deepEqual(fakes.saved, [{cursorAt: at('02:05:00.000'), seenIds: ['e3', 'e4', 'e5', 'e6', 'e7']}], 'the newest moment, and the ids of the overlap before it');
});

test('the feed empty at its first read: the next read is from its start, and the app\'s very first event is followed, not taken for the cursor (R-136 a)', async () => {
  const empty = feedFakes({pages: [[]]});
  assert.deepEqual(await empty.read(), {outcome: 'started', events: 0});
  assert.deepEqual(empty.saved, [{cursorAt: null, seenIds: []}], 'remembered as read (polled_at), no cursor');
  const first = feedFakes({cursorAt: null, polledAt: at('02:00:00.000'), pages: [[event('e1', 'SUBSCRIPTION_CREATED', '02:30:00.000', {gid: 'gid://shopify/Shop/548380009'})]]});
  assert.deepEqual(await first.read(), {outcome: 'read', events: 1, asked: 1, frozen: 0, unknown: 0});
  assert.deepEqual([first.asked[0].since, first.asked[0].orderBy], [null, undefined], 'from the start, oldest first by default');
  assert.deepEqual([first.queued, first.saved], [[SHOP_A.id], [{cursorAt: at('02:30:00.000'), seenIds: ['e1']}]]);
  const stillEmpty = feedFakes({cursorAt: null, polledAt: at('02:00:00.000'), pages: [[]]});
  await stillEmpty.read();
  assert.deepEqual(stillEmpty.saved, [{cursorAt: null, seenIds: []}], 'still from the start next time');
});

test('the feed: at most so many pages a read; a failure is noted as its code and the cursor holds', async () => {
  const many = feedFakes({cursorAt: at('02:00:00.000'), pages: Array.from({length: PAGES_PER_READ + 2}, (_, page) => [event(`p${page}`, 'CHARGE_USAGE', '02:01:00.000')])});
  await many.read();
  assert.equal(many.asked.length, PAGES_PER_READ);
  const failing = feedFakes({cursorAt: at('02:00:00.000'), fail: new PartnerError('rate_limited')});
  assert.deepEqual(await failing.read(), {outcome: 'failed', failure: 'rate_limited'});
  assert.deepEqual([failing.failed, failing.saved], [['rate_limited'], []]);
});

// R-244: a Partner API that keeps EventFilterInput's documented defaults -
// occurredAtMin alone ends the window at "the earlier of this date + 30 days
// or now", and no window is wider than 365 days. After 30 days without an
// event, the next one is still read from the cursor.
test('the feed after 30 days without an event: the next one is read - the window is given its upper bound', async () => {
  const DAY = 24 * 60 * 60_000;
  const cursorAt = new Date('2026-01-01T00:00:00.000Z');
  const now = new Date('2026-10-17T02:00:00.000Z');
  const stored = [{id: 'gid://partners/Event/9', eventType: 'SUBSCRIPTION_UPDATED', occurredAt: new Date(cursorAt.getTime() + 40 * DAY), shop: {id: 'gid://shopify/Shop/548380009', myshopifyDomain: 'a.myshopify.com'}}];
  const fetchImpl = async (url, init) => {
    const {filter} = JSON.parse(init.body).variables;
    const min = filter.occurredAtMin ? new Date(filter.occurredAtMin) : new Date(now.getTime() - 30 * DAY);
    const max = filter.occurredAtMax ? new Date(filter.occurredAtMax) : new Date(Math.min(min.getTime() + 30 * DAY, now.getTime()));
    if (max.getTime() - min.getTime() > 365 * DAY) return {ok: true, status: 200, json: async () => ({errors: [{message: 'Maximum range between occurred_at_min and occurred_at_max is 365 days'}]})};
    const edges = stored.filter((e) => e.occurredAt >= min && e.occurredAt <= max && e.occurredAt <= now)
      .map((e) => ({cursor: e.id, node: {...e, occurredAt: e.occurredAt.toISOString()}}));
    return {ok: true, status: 200, json: async () => ({data: {events: {edges, pageInfo: {hasNextPage: false, endCursor: null}}}})};
  };
  const partner = createPartnerClient({config: testConfig({PARTNER_API_TOKEN: 'prtapi_test', PARTNER_ORG_ID: '1'}), fetchImpl, moment: async () => now});
  const page = await partner.events({appId: APP, since: new Date(cursorAt.getTime() - OVERLAP_MS)});
  assert.deepEqual(page.events.map((e) => e.id), ['gid://partners/Event/9'], 'forty days after the cursor, still read');
});

test('the connector\'s page of the feed: filtered by the app, from a moment, oldest first; an event without its id, type or moment is no answer', async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return {ok: true, status: 200, json: async () => ({data: {events: {
      edges: [{cursor: 'c1', node: {id: 'gid://partners/Event/1', eventType: 'SUBSCRIPTION_UPDATED', occurredAt: '2026-10-17T02:00:00Z', shop: {id: 'gid://shopify/Shop/548380009', myshopifyDomain: 'a.myshopify.com'}}}],
      pageInfo: {hasNextPage: true, endCursor: 'c1'},
    }}})};
  };
  const partner = createPartnerClient({config: testConfig({PARTNER_API_TOKEN: 'prtapi_test', PARTNER_ORG_ID: '1'}), fetchImpl, moment: async () => new Date()});
  const page = await partner.events({appId: APP, since: at('01:55:00.000')});
  assert.deepEqual(page, {events: [{id: 'gid://partners/Event/1', eventType: 'SUBSCRIPTION_UPDATED', occurredAt: at('02:00:00.000'), shopGid: 'gid://shopify/Shop/548380009', shopDomain: 'a.myshopify.com'}], next: 'c1'});
  // The window's upper bound is given, the widest allowed - 365 days (R-244).
  assert.deepEqual(sent[0].variables, {first: 100, after: null, filter: {subjectId: APP, subjectType: 'APP', occurredAtMin: '2026-10-17T01:55:00.000Z', occurredAtMax: '2027-10-17T01:55:00.000Z'}, orderBy: 'OCCURRED_AT_ASC'});
  assert.match(sent[0].query, /events\(first: \$first, after: \$after, filter: \$filter, orderBy: \$orderBy\)/);
  const broken = createPartnerClient({config: testConfig({PARTNER_API_TOKEN: 'prtapi_test', PARTNER_ORG_ID: '1'}), moment: async () => new Date(),
    fetchImpl: async () => ({ok: true, status: 200, json: async () => ({data: {events: {edges: [{node: {id: 'x'}}], pageInfo: {}}}})})});
  assert.equal((await caughtAsync(() => broken.events({appId: APP})))?.code, 'bad_answer');
});
