// The worker's jobs of a shop's plan (stage 7, step 4c), in the queue `sync`:
//   plan_check   - a direct check of one shop's plan: after app/uninstalled
//                  (by its number in Shopify, no token needed - R-106 a), after
//                  an event of the feed, in the daily round;
//   partner_feed - one read of the Partner API's feed for the whole app,
//                  every plan_check.feed_interval_seconds (core/points/feed.js);
//   plan_sweep   - the daily round: every active shop's check, spread over the
//                  day at the lowest priority (R-110).
// None of them goes through the shop guards of the sync processor (R-118):
// a removed shop has no token and is not active, and is asked about all the
// same; the feed and the round belong to no shop.
//
// A check catches the shop's time up first (ensure: the Free month, a leaving
// whose moment has come), whatever Shopify answers: a shop the Partner API
// cannot be asked about - not configured, not known yet - still gets its
// month and its leaving on time. A redacted shop, or one being installed, is
// left alone.

import {getQueue, QUEUE_SYNC} from '../core/queue.js';
import * as coreRepo from '../core/db/core-repo.js';
import {createTenantContext} from '../core/db/tenant.js';
import {checkPlanQuietly} from '../core/points/plan-check.js';
import {getBusinessConfig} from '../core/points/business.js';
import {readFeed} from '../core/points/feed.js';

export const PLAN_JOB = Object.freeze({
  CHECK: 'plan_check',
  FEED: 'partner_feed',
  SWEEP: 'plan_sweep',
});
export const PLAN_JOBS = new Set(Object.values(PLAN_JOB));

export const FEED_SCHEDULER_ID = 'partner-feed';
export const SWEEP_SCHEDULER_ID = 'plan-sweep';
export const SWEEP_EVERY_MS = 24 * 3600_000;

const CHECKED_STATES = new Set(['active', 'uninstalled']);

// Two of a shop at most (R-134): the daily round's - delayed up to a day ahead
// - and one to run now (after app/uninstalled, an event of the feed). One id
// for both let the round's delayed check swallow the urgent ones until its
// time: BullMQ ignores a job whose deduplication id belongs to a job not yet
// over, a delayed one too (https://docs.bullmq.io/guide/jobs/deduplication).
export const planCheckDeduplicationId = (shopId, via) => `${PLAN_JOB.CHECK}-${shopId}-${via === 'daily' ? 'daily' : 'now'}`;

// A direct check of a shop: one already waiting by the same kind will see the
// same plan. The gap between attempts (plan-check.js) keeps two kinds from
// asking twice in a row.
export async function enqueuePlanCheck(config, {shopId, shopDomain, via, priority, delay = 0}, queue = null) {
  const target = queue ?? getQueue(config, QUEUE_SYNC);
  return target.add(PLAN_JOB.CHECK, {shopId, shopDomain, via, priority}, {deduplication: {id: planCheckDeduplicationId(shopId, via)}, delay});
}

// The daily round always; the feed only while the Partner API is configured
// - an upsert, safe on every start, and the feed's scheduler gone otherwise.
export async function registerPlanSchedules(config, {configured, billing = true}, queue = null) {
  const target = queue ?? getQueue(config, QUEUE_SYNC);
  // BILLING - off in the open edition (D-129): no daily round, no feed -
  // schedules a billing-on run left in Redis are taken off too.
  if (!billing) {
    await target.removeJobScheduler(SWEEP_SCHEDULER_ID);
    await target.removeJobScheduler(FEED_SCHEDULER_ID);
    return;
  }
  await target.upsertJobScheduler(SWEEP_SCHEDULER_ID, {every: SWEEP_EVERY_MS}, {name: PLAN_JOB.SWEEP, data: {}});
  if (configured) {
    await target.upsertJobScheduler(FEED_SCHEDULER_ID, {every: getBusinessConfig().planCheck.feedIntervalSeconds * 1000}, {name: PLAN_JOB.FEED, data: {}});
  } else {
    await target.removeJobScheduler(FEED_SCHEDULER_ID);
  }
}

// app/uninstalled (workers/webhook.js says `shop.uninstalled`): the shop's
// plan asked at once - the decision to leave for Free is a direct answer's
// (R-18 a), and a removed shop can be asked by its number. Failing to queue is
// logged, not thrown: the uninstall itself is done.
export function registerPlanTriggers({config, hooks, log, enqueue = enqueuePlanCheck}) {
  hooks.addAction('shop.uninstalled', async ({shop}) => {
    try {
      await enqueue(config, {shopId: shop.id, shopDomain: shop.domain, via: 'uninstall', priority: 'medium'});
    } catch (error) {
      log.warn('Plan check after the uninstall not queued', {shopId: shop.id, error});
    }
  });
}

// `planCheck`, `partner` - built by the worker (core/points/plan-check.js,
// connectors/shopify/partner.js).
export function createPlanJobs({config, log, planCheck, partner, repo = coreRepo, createContext = createTenantContext, enqueue = enqueuePlanCheck}) {
  async function check(job) {
    const {shopId, via, priority} = job.data;
    const jobLog = log.child({shopId, job: job.name});
    const shop = await repo.findShopById(config, shopId);
    if (!shop || !shop.db_name || !CHECKED_STATES.has(shop.status)) {
      jobLog.info('Plan check for a shop that is gone or not installed: left alone', {status: shop?.status ?? null});
      return {outcome: 'ignored'};
    }
    const ctx = createContext(config, shop, {log: jobLog});
    await ctx.points.ensure();
    return {outcome: 'checked', ...(await checkPlanQuietly(planCheck, ctx, {via, priority}))};
  }

  async function sweep() {
    const shops = await repo.listActiveShops(config);
    const gap = shops.length > 0 ? Math.floor(SWEEP_EVERY_MS / shops.length) : 0;
    for (const [index, shop] of shops.entries()) {
      await enqueue(config, {shopId: shop.id, shopDomain: shop.shop_domain, via: 'daily', priority: 'low', delay: index * gap});
    }
    log.info('Daily round of plans queued', {shops: shops.length});
    return {outcome: 'queued', shops: shops.length};
  }

  async function feed() {
    return readFeed({
      config, log, partner, planCheck, repo,
      enqueue: (shop) => enqueue(config, {shopId: shop.id, shopDomain: shop.shop_domain, via: 'feed', priority: 'medium'}),
    });
  }

  return async function runPlanJob(job) {
    if (job.name === PLAN_JOB.CHECK) return check(job);
    if (job.name === PLAN_JOB.SWEEP) return sweep();
    if (job.name === PLAN_JOB.FEED) return feed();
    throw new TypeError(`Not a job of the plan: ${job.name}`);
  };
}
