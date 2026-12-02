// Catalogue sync: the full sync, the one-product re-fetch (D-043) and the
// hourly reconciliation (D-051), all jobs of the `sync` queue.
//
// The full sync is one job, one shop, one bulk export, from start to written
// mirror (ARCHITECTURE, section 7). Four things about it are not obvious and
// are the reason this file is as long as it is:
//
//   1. WAITING is two mechanisms, not one. The bulk_operations/finish webhook
//      is the signal that arrives first, and it only says "done" - it carries
//      no download URL (S-23), so the job still asks the API for the operation.
//      The 5-second poll behind it is insurance for a webhook that never
//      comes. It is a flat interval, not a growing one: one point every five
//      seconds is 0,2 points/s against a restore rate of 100/s, which is 0,2%
//      of the budget (S-30). There is nothing here worth optimising.
//
//   2. The LOCK outlives its own TTL. A large catalogue takes minutes; a TTL
//      that long would also be how long a crashed worker keeps a shop blocked.
//      So the TTL is 30 seconds and a heartbeat renews it while the process
//      lives. The run checks it holds the lock before every write and before
//      any deletion - two runs deleting each other's products is exactly what
//      the lock is for.
//
//   3. It RESUMES. The operation id is in sync_state, so a worker that died
//      mid-run rejoins the export it already started instead of paying for a
//      second one. The run's start timestamp is resumed with it, because that
//      timestamp is what decides which products count as missing.
//
//   4. NOTHING IS DELETED unless the run can prove it saw the whole catalogue
//      (D-044): the operation COMPLETED, no orphan lines, and the number of
//      products parsed agrees with Shopify's own rootObjectCount and with
//      productsCount.
//
//      Failing those two checks means two different things, and D-046 splits
//      them. If the FILE does not add up, the export or the download is at
//      fault: the run fails and says so with both numbers. If the file adds up
//      but the shop's product COUNT does not, a merchant was working during
//      the export: the mirror is correct, so the run succeeds and only the
//      deletion waits for a quieter one. Treating that as a failure would mean
//      a busy shop never completes a run, never deletes anything, and reports
//      failure so often that the report stops meaning anything.

import {monitorEventLoopDelay} from 'node:perf_hooks';

import {
  withLock,
  startLockHeartbeat,
  LockBusyError,
  LockLostError,
  keys,
} from '../core/redis.js';
import {getQueue, QUEUE_SYNC} from '../core/queue.js';
import {createTenantContext, dbDateTime} from '../core/db/tenant.js';
import {findAfterWrite, findAfterWriteOnPage} from '../core/operations/discrepancies.js';
import {cleanJournal} from '../core/changes/retention.js';
import {CORE_TOOLS, buildToolRegistry, labExitAt, LAB_NOTICE_STAGES, LAB_NOTICE_MARGIN_MS} from '../core/tools/registry.js';
import {onPlan} from '../core/access/check.js';
import {getBusinessConfig} from '../core/points/business.js';
import {createCostMeter} from '../connectors/shopify/graphql.js';
import {TokenRefreshUnavailableError} from '../connectors/shopify/auth.js';
import {pruneFailedJobs} from './maintenance.js';
import * as coreRepo from '../core/db/core-repo.js';
import {shopNumberOf} from '../core/db/core-repo.js';
import {PLAN_JOBS} from './plan.js';
import {
  requireUsableShop,
  shopAcceptsCatalogueEvents,
  DelayedError,
  IGNORED_WEBHOOKS_KEY,
  REFRESH_RETRY_MS,
} from './shop-guard.js';
import {
  startProductsBulkQuery,
  getBulkOperation,
  consumeBulkResult,
  BULK_STATUS,
  BULK_TERMINAL_STATUSES,
} from '../connectors/shopify/bulk.js';
import {
  PRODUCTS_COUNT,
  PRODUCTS_COUNT_MATCHING,
  MAX_CONNECTION_PAGE,
  productWithVariantsQuery,
  productsPageQuery,
  updatedSinceFilter,
} from '../connectors/shopify/queries/products.js';
import {SHOP_CURRENCY} from '../connectors/shopify/queries/shop.js';
import {
  productRowFromNode,
  variantRowFromNode,
  applyVariantAggregates,
  gidFor,
  numericIdFromGid,
} from '../connectors/shopify/mapper.js';

export const SYNC_JOB = Object.freeze({
  FULL: 'full_sync',
  // One product, read in full from the Admin API and written as the truth.
  // Queued when a webhook body cannot be trusted to be complete (D-043).
  REFETCH: 'product_refetch',
  // What changed since the last authoritative read, for one shop (D-051).
  RECONCILE: 'reconcile',
  // Belongs to no shop: queues a reconciliation for every active one.
  RECONCILE_TICK: 'reconcile_tick',
  // The cleanup of a shop's journal after its term (D-106 item1), queued by
  // the same tick.
  JOURNAL_CLEANUP: 'journal_cleanup',
  // The catalogue's checks of one shop (stage 8, step 3): the mirror only,
  // queued after a full sync and a reconciliation, at most once in
  // CATALOG_CHECKS_EVERY_MS.
  CATALOG_CHECKS: 'catalog_checks',
  // The notices of tools leaving the lab or retiring to one shop (stage 8,
  // step 4): queued by the hourly tick, at most once in LAB_NOTICES_EVERY_MS.
  LAB_NOTICES: 'lab_notices',
});

// The lab's notices of a shop at most this often (stage 8, step 4): an event
// is raised once whatever the runs, so a run is only a look - the term keeps
// the queue from a job a shop each hour.
export const LAB_NOTICES_EVERY_MS = 6 * 3_600_000;
const DAY_MS = 24 * 3_600_000;

// At most one run of a shop's checks in this long (R-151). Half an hour, not
// an hour: the hourly reconciliation queues them, and the ttl counts from the
// add - the reconciliation of a shop comes minutes earlier or later from hour
// to hour, the more so the more shops wait in `sync` before it, and with an
// hour's term the key of the hour before would drop this hour's checks
// (R-157 a). Two runs in an hour cost 14 SELECTs of the mirror.
export const CATALOG_CHECKS_EVERY_MS = 30 * 60_000;

// The full sync that teaches the mirror its descriptions (stage 8, step 3):
// the products read before has_description existed know nothing of theirs.
// Queued by the checks while any product not archived is unknown, at most
// once in DESCRIPTION_BACKFILL_RETRY_MS a shop; {queuedAt, unknown, times}.
export const DESCRIPTION_BACKFILL_KEY = 'description_backfill';
export const DESCRIPTION_BACKFILL_RETRY_MS = 24 * 3_600_000;
// Below every job queued without one: BullMQ takes the plain wait list first
// and a prioritized job only when it is empty (moveToActive), so the
// backfills of many shops go one after another between the queue's own work.
export const DESCRIPTION_BACKFILL_PRIORITY = 100;

// The three checks: the event's type and key by the check's name, and which
// figure of ctx.repo.checks.catalog() it reports.
export const CATALOG_CHECKS = Object.freeze([
  Object.freeze({name: 'no_image', figure: 'noImage'}),
  Object.freeze({name: 'zero_price', figure: 'zeroPrice'}),
  Object.freeze({name: 'no_description', figure: 'noDescription'}),
]);
export const catalogCheckType = (name) => `catalog.${name}`;
export const catalogCheckKey = (name) => `catalog.checks:${name}`;

// The sync_state key. One row, rewritten as the run progresses, so the
// diagnostics page and the next job read the same record.
export const FULL_SYNC_KEY = 'full_sync';

// Deletion bookkeeping, kept in its own key because the full_sync record is
// overwritten by every run and this has to outlive them (D-046).
export const DELETION_WATCH_KEY = 'deletion_watch';

// How long without a run that actually deleted anything before the diagnostics
// page mentions it, and how many drifts in a row do the same. Both are notices,
// not alarms: a catalogue that changes constantly is a healthy catalogue.
export const DELETION_STALE_DAYS = 7;
export const DRIFT_STREAK_LIMIT = 3;

export const LOCK_TTL_MS = 30_000;
export const LOCK_HEARTBEAT_MS = 10_000;

// Flat, and deliberately so - see the header.
export const POLL_MS = 5_000;

// How finely the event loop is sampled during a full sync. 20 ms: a pause
// that matters here is measured in seconds.
const EVENT_LOOP_RESOLUTION_MS = 20;

// A monitorEventLoopDelay histogram in milliseconds - its own figures are in
// nanoseconds. A run too short for a sample says 0.
export function eventLoopDelay(histogram) {
  const ms = (ns) => (Number.isFinite(ns) ? Math.round(ns / 1e6) : 0);
  return {maxMs: ms(histogram.max), p99Ms: ms(histogram.percentile(99)), meanMs: ms(histogram.mean)};
}

// How often the waiting job looks at the finish signal. Short, because it is a
// local Redis GET and it is the difference between collecting the file now and
// collecting it up to five seconds from now.
export const SIGNAL_TICK_MS = 250;

// The signal is a hint, not a fact: if no job is waiting when it arrives it
// simply expires rather than sitting in Redis until something trips over it.
export const SIGNAL_TTL_MS = 15 * 60 * 1000;

// Products written per statement batch. Each row carries a whole product node
// in `raw`, so this is a size compromise, not a count preference.
export const WRITE_BATCH = 100;

// How long a job waits before trying again when another run holds the shop.
export const DEFER_MS = 60_000;

// The longest a single job will sit waiting for an export.
export const WAIT_TIMEOUT_MS = 60 * 60 * 1000;

// The reconciliation record: the mark the next run counts changes from, and
// when this run and the daily count happened. A key of its own, because the
// full sync writes the mark too and must not overwrite the rest (D-051).
export const RECONCILE_KEY = 'reconcile';

// How far back from the mark the next run looks. The mark is what an
// authoritative read saw; the margin covers a search index that has not caught
// up with the latest writes yet. That lag is not documented, so this is a
// margin, not a guarantee (D-051).
export const RECONCILE_MARGIN_MS = 15 * 60 * 1000;

// More changes than one page holds and the full sync does the job instead. One
// page asks for at most 442 points (S-37) - 22% of a 2000-point bucket the
// merchant's own writes draw on - while an export is 10 points at any size
// (D-051).
export const RECONCILE_MAX_CHANGES = MAX_CONNECTION_PAGE;

// How often each shop is reconciled, and how old the last run may be before
// opening the app asks for another (ARCHITECTURE, section 7).
export const RECONCILE_EVERY_MS = 60 * 60 * 1000;

// The daily comparison of the catalogue's size with the mirror's.
export const COUNT_CHECK_EVERY_MS = 24 * 60 * 60 * 1000;

// The hourly tick comes at the same second every hour, and a run's start is
// stamped a few milliseconds either side of it. "Strictly more than 24 hours"
// then missed the count by 19 ms on 2026-09-25 and moved it an hour later
// (STATUS). Five minutes absorbs that and cannot let a count run twice a day:
// the next tick is an hour away.
export const COUNT_CHECK_SLACK_MS = 5 * 60 * 1000;

// The one job scheduler behind the hourly tick. Upserted by every worker start,
// so restarts never stack up schedules.
export const RECONCILE_SCHEDULER_ID = 'reconcile-tick';

// The last runs of both kinds, newest first, with what each cost - measured,
// from the answers themselves, not estimated. Read by the diagnostics page and
// kept for stage 4's numbers.
export const SYNC_RUNS_KEY = 'sync_runs';
export const SYNC_RUNS_KEPT = 20;

export class SyncIncompleteError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'SyncIncompleteError';
    this.details = details;
  }
}

// Called by the webhook worker when bulk_operations/finish arrives.
export async function signalBulkFinished(config, redis, shopId, payload = {}) {
  await redis.set(
    keys.syncSignal(config, shopId),
    JSON.stringify({at: Date.now(), ...payload}),
    'PX',
    SIGNAL_TTL_MS
  );
}

export function fullSyncDeduplicationId(shopId) {
  return `${SYNC_JOB.FULL}-${shopId}`;
}

// Queues a full sync, at most one per shop at a time.
//
// Deduplication in simple mode does the whole job: "as long as the job remains
// in an incomplete state (neither succeeded nor failed), any subsequent job
// with the same deduplication ID will be ignored", and the key is released the
// moment the run completes or fails, so the next request queues normally.
//
// No custom job id. The obvious-looking alternative - one job id per shop,
// removed before each add - has a race between the remove and the add, and
// leans on `remove` refusing to touch an active job. Deduplication is one
// atomic operation and is the mechanism BullMQ provides for exactly this.
//
// `priority` - only the backfill of descriptions gives one: below the rest.
// A request without one that meets such a backfill still waiting is
// deduplicated into it, and would wait below the rest too - so the waiting
// job is lifted to the plain list: the run is the same, the urgency is the
// new request's (R-157 b; changePriority 0 moves it from `prioritized` to
// `wait`, BullMQ 6.3.8).
export async function enqueueFullSync(config, {shopId, shopDomain, reason}, queue = null, {priority = null} = {}) {
  const target = queue ?? getQueue(config, QUEUE_SYNC);

  const job = await target.add(
    SYNC_JOB.FULL,
    {shopId, shopDomain, reason},
    {deduplication: {id: fullSyncDeduplicationId(shopId)}, ...(priority ? {priority} : {})}
  );
  if (!priority) await liftWaiting(await target.getJob(job.id));
  return job;
}

// A job waiting below the rest moved to the plain list; whether it was.
async function liftWaiting(job) {
  if (!job || !(Number(job.priority) > 0) || (await job.getState()) !== 'prioritized') return false;
  await job.changePriority({priority: 0});
  return true;
}

export function refetchDeduplicationId(shopId, productId) {
  return `refetch-${shopId}-${productId}`;
}

// Queues a full read of one product (D-043).
//
// "If an unexecuted re-fetch is already queued for this product, no second one
// is created" - that is deduplication, and the mode is keepLastIfActive rather
// than the simple one used for full syncs. The difference is the job that is
// already RUNNING: it may have read the product a moment before the change
// that triggered this request, and simple mode would drop the request and
// leave the mirror one change behind until the next reconcile. With
// keepLastIfActive a request during a running re-fetch becomes exactly one
// follow-up, and a request while one is merely waiting is dropped - so there
// are never more than two per product, one running and one waiting.
export async function enqueueProductRefetch(
  config,
  {shopId, shopDomain, productId, reason},
  queue = null
) {
  const target = queue ?? getQueue(config, QUEUE_SYNC);

  return target.add(
    SYNC_JOB.REFETCH,
    {shopId, shopDomain, productId, reason},
    {deduplication: {id: refetchDeduplicationId(shopId, productId), keepLastIfActive: true}}
  );
}

export function reconcileDeduplicationId(shopId) {
  return `${SYNC_JOB.RECONCILE}-${shopId}`;
}

// Queues a reconciliation, at most one per shop at a time - the same simple
// deduplication as the full sync. A request while one is queued or running
// adds nothing: that run will see the same changes.
export async function enqueueReconcile(config, {shopId, shopDomain, reason}, queue = null) {
  const target = queue ?? getQueue(config, QUEUE_SYNC);

  return target.add(
    SYNC_JOB.RECONCILE,
    {shopId, shopDomain, reason},
    {deduplication: {id: reconcileDeduplicationId(shopId)}}
  );
}

export function journalCleanupDeduplicationId(shopId) {
  return `${SYNC_JOB.JOURNAL_CLEANUP}-${shopId}`;
}

// Queues the cleanup of a shop's journal (D-106 item1), at most one per shop at
// a time: a run that has not finished takes the rest next hour anyway.
export async function enqueueJournalCleanup(config, {shopId, shopDomain}, queue = null) {
  const target = queue ?? getQueue(config, QUEUE_SYNC);

  return target.add(
    SYNC_JOB.JOURNAL_CLEANUP,
    {shopId, shopDomain},
    {deduplication: {id: journalCleanupDeduplicationId(shopId)}}
  );
}

export function catalogChecksDeduplicationId(shopId) {
  return `${SYNC_JOB.CATALOG_CHECKS}-${shopId}`;
}

// Queues the checks of a shop's catalogue, at most one in
// CATALOG_CHECKS_EVERY_MS (R-151). With a ttl the deduplication keeps its id
// that long from the add, finished run or not - the throttle mode; without
// one - the simple mode of the full sync - the id goes the moment the run
// ends (BullMQ 6.3.8: setDeduplicationKey sets it PX ttl,
// removeDeduplicationKeyIfNeededOnFinalization deletes only a key with no
// ttl; S-92).
export async function enqueueCatalogChecks(config, {shopId, shopDomain, reason}, queue = null) {
  const target = queue ?? getQueue(config, QUEUE_SYNC);

  return target.add(
    SYNC_JOB.CATALOG_CHECKS,
    {shopId, shopDomain, reason},
    {deduplication: {id: catalogChecksDeduplicationId(shopId), ttl: CATALOG_CHECKS_EVERY_MS}}
  );
}

// The catalogue's checks of one shop (stage 8, step 3): three events of the
// source catalog.checks, raised "when more" - one dismissed comes back only
// above the count it was dismissed at, one down to 0 closes by itself (R-152).
// Each says its count and the first products; the descriptions' also how many
// of all are known. {name: {count, event}} - the event: raised, kept,
// resolved or none.
export async function runCatalogChecks({ctx}) {
  const found = await ctx.repo.checks.catalog();
  const outcome = {};
  for (const check of CATALOG_CHECKS) {
    const data = found[check.figure];
    const event = await ctx.repo.events.raise({
      source: CORE_TOOLS.CHECKS,
      type: catalogCheckType(check.name),
      severity: 'info',
      key: catalogCheckKey(check.name),
      reactions: ['dismiss', 'snooze'],
      reopen: 'when_more',
      data,
    });
    outcome[check.name] = {count: data.count, event};
  }
  return {outcome, described: found.noDescription};
}

export function labNoticesDeduplicationId(shopId) {
  return `${SYNC_JOB.LAB_NOTICES}-${shopId}`;
}

// Queues a look at the lab's notices of a shop, at most one in
// LAB_NOTICES_EVERY_MS - the throttle, as the catalogue's checks.
export async function enqueueLabNotices(config, {shopId, shopDomain}, queue = null) {
  const target = queue ?? getQueue(config, QUEUE_SYNC);

  return target.add(
    SYNC_JOB.LAB_NOTICES,
    {shopId, shopDomain},
    {deduplication: {id: labNoticesDeduplicationId(shopId), ttl: LAB_NOTICES_EVERY_MS}}
  );
}

// The notices of the shop's tools that leave the lab or retire (stage 8, step
// 4; foundations §1.5 item3, 5): a tool with `lab.exitsAt` tells a shop that
// has it - a lab's tool switched on, a retiring one its plan opens - one
// event, from exit_notice_days and a day before the day it leaves until that
// day (a look every LAB_NOTICES_EVERY_MS: never later than the notice owed).
//   - type `lab.exit` (a lab's tool) or `tool.retiring`; the source - the tool
//     itself, so the one who may read it sees it; warning; dismiss, snooze;
//   - the key carries the day: a new day is a new notice;
//   - raised "when more" with the count 1: once - dismissed, it stays so;
//     the day gone, or the tool switched off, 0 - it closes by itself.
// A notice whose tool left the set - its day moved, its stage changed by hand
// (`lab` taken off), its extension switched off - closes by itself on the
// next look, open or snoozed; a person's close stays theirs (R-158).
// `registry` and `now` - for tests; the clock is the database's (D-050).
// {notices: {toolId: raised | kept | resolved | none}, closed: how many
// notices of tools gone were closed}.
export const LAB_NOTICE_TYPES = Object.freeze(['lab.exit', 'tool.retiring']);
export async function runLabNotices({ctx, hooks = null, log = null, registry = null, now = null}) {
  const tools = registry ?? await buildToolRegistry({hooks, ctx, log});
  const leaving = tools.list().filter((tool) => LAB_NOTICE_STAGES.includes(tool.stage) && labExitAt(tool) !== null);
  const keyOf = (tool) => (tool.stage === 'lab' ? `lab:${tool.id}:exit:${tool.lab.exitsAt}` : `tool:${tool.id}:retiring:${tool.lab.exitsAt}`);
  const notices = {};
  if (leaving.length > 0) {
    const availability = await tools.availability();
    const at = now ?? (await ctx.repo.clock.now()).getTime();
    const noticeMs = getBusinessConfig().lab.exitNoticeDays * DAY_MS + LAB_NOTICE_MARGIN_MS;
    for (const tool of leaving) {
      const exits = labExitAt(tool);
      const lab = tool.stage === 'lab';
      const has = Boolean(availability) && (lab ? availability.lab.has(tool.id) : onPlan(availability.plan, tool));
      notices[tool.id] = await ctx.repo.events.raise({
        source: tool.id,
        type: lab ? 'lab.exit' : 'tool.retiring',
        severity: 'warning',
        key: keyOf(tool),
        reactions: ['dismiss', 'snooze'],
        reopen: 'when_more',
        data: {count: has && at >= exits - noticeMs && at < exits ? 1 : 0, notice: tool.lab.notice, exitsAt: tool.lab.exitsAt, toPlans: [...tool.lab.toPlans]},
      });
    }
  }
  const closed = Number(await ctx.repo.events.resolveStale({types: LAB_NOTICE_TYPES, keep: leaving.map(keyOf)}));
  return {notices, closed};
}

// The hourly tick. A job scheduler keeps exactly one delayed tick in the queue
// and is an upsert, so calling this on every worker start is safe.
export async function registerReconcileSchedule(config, queue = null) {
  const target = queue ?? getQueue(config, QUEUE_SYNC);

  return target.upsertJobScheduler(
    RECONCILE_SCHEDULER_ID,
    {every: RECONCILE_EVERY_MS},
    {name: SYNC_JOB.RECONCILE_TICK, data: {}}
  );
}

// The moment a comparison is made, on the database's clock (D-050). Every "is
// it time yet" below compares a timestamp one process wrote with the moment
// another process asks, so both come from the database. A caller's own `now`
// is for tests.
async function databaseNow(ctx, now) {
  return now ?? (await ctx.repo.clock.now()).getTime();
}

// No default for `now` in the three checks below: a default would be this
// process's clock, which is exactly the one they must not use.
function requireTime(now) {
  if (!Number.isFinite(now)) throw new TypeError('A time on the database clock is required (D-050)');
  return now;
}

// Whether a reconciliation is due. lastRunAt is written by the worker and read
// here by the web on app open, both on the database's clock (D-050).
export function reconcileDue(state, now) {
  requireTime(now);
  const last = state?.lastRunAt ? Date.parse(state.lastRunAt) : Number.NaN;
  return !Number.isFinite(last) || now - last > RECONCILE_EVERY_MS;
}

// Opening the app is the second trigger (ARCHITECTURE, section 7): if the last
// run is more than an hour old, queue one.
export async function queueReconcileIfDue(
  config,
  ctx,
  {now = null, enqueue = enqueueReconcile} = {}
) {
  const state = await ctx.repo.syncState.get(RECONCILE_KEY);
  if (!reconcileDue(state, await databaseNow(ctx, now))) return false;

  await enqueue(config, {shopId: ctx.shop.id, shopDomain: ctx.shop.domain, reason: 'app_open'});
  return true;
}

// The mark minus the margin, in the form the search filter was verified with
// (S-37: seconds, UTC). Shopify's clock on both sides - the mark is one of its
// own timestamps, and Shopify compares the filter with its own updated_at
// (D-050). Subtracting a duration is arithmetic, not a comparison of clocks.
export function reconcileSince(highWater) {
  const ms = Date.parse(highWater);
  if (!Number.isFinite(ms)) {
    throw new Error(`The reconciliation mark is not a timestamp: ${highWater}`);
  }
  return new Date(ms - RECONCILE_MARGIN_MS).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// The later of two Shopify timestamps; null loses to anything. Both sides are
// Shopify's clock, which is the only kind of comparison D-050 allows here.
export function laterMark(a, b) {
  if (!a) return b ?? null;
  if (!b) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

// The full sync already queued or running for this shop, if there is one.
// Deduplication keeps the key only while the job is unfinished (I-036), so a
// key that is present names the job that a new request would be dropped for.
async function pendingFullSync(queue, shopId) {
  const jobId = await queue.getDeduplicationJobId(fullSyncDeduplicationId(shopId));
  if (!jobId) return null;

  const job = await queue.getJob(jobId);
  const state = job ? await job.getState() : null;
  if (!state || state === 'completed' || state === 'failed') return null;

  return {jobId, state, reason: job.data?.reason ?? null};
}

// Everything the interface shows about syncing (step 9), in one read: the last
// full sync with its progress, a queued one if any, the reconciliation, the
// two notices (D-046, D-047) and the measured cost of the recent runs.
export async function readSyncStatus(config, ctx, {queue = null, now = null} = {}) {
  const target = queue ?? getQueue(config, QUEUE_SYNC);

  const [fullSync, reconcile, watch, ignored, runs, mirror, queued, at] = await Promise.all([
    ctx.repo.syncState.get(FULL_SYNC_KEY),
    ctx.repo.syncState.get(RECONCILE_KEY),
    ctx.repo.syncState.get(DELETION_WATCH_KEY),
    ctx.repo.syncState.get(IGNORED_WEBHOOKS_KEY),
    ctx.repo.syncState.get(SYNC_RUNS_KEY),
    ctx.repo.mirror.counts(),
    pendingFullSync(target, ctx.shop.id),
    // lastDeletionAt was written by the worker; it is judged here by the web.
    databaseNow(ctx, now),
  ]);

  return {
    fullSync: fullSync ?? null,
    fullSyncQueued: queued,
    reconcile: reconcile ?? null,
    deletionNotice: deletionNotice(watch, at),
    webhooksIgnored: ignored ?? null,
    runs: Array.isArray(runs) ? runs : [],
    mirror,
  };
}

// The button on the diagnostics page (PLAN, stage 1, task 4). Deduplication
// already drops a second request while one is unfinished; this only says so,
// so the page can tell "queued" from "already queued".
export async function requestFullSync(config, ctx, {queue = null, reason = 'manual'} = {}) {
  const target = queue ?? getQueue(config, QUEUE_SYNC);

  const pending = await pendingFullSync(target, ctx.shop.id);
  if (pending) {
    // The backfill of descriptions waiting below the rest: the button's
    // request lifts it (R-157 b).
    const lifted = pending.state === 'prioritized' && await liftWaiting(await target.getJob(pending.jobId));
    return {queued: false, alreadyQueued: true, ...pending, ...(lifted ? {state: 'waiting'} : {})};
  }

  const job = await enqueueFullSync(
    config,
    {shopId: ctx.shop.id, shopDomain: ctx.shop.domain, reason},
    target
  );
  return {queued: true, alreadyQueued: false, jobId: job?.id ?? null};
}

// Whether the daily size comparison is due - the database's clock on both
// sides: the worker that recorded the last count may not be this one (D-050).
export function countCheckDue(state, now) {
  requireTime(now);
  const last = state?.countCheckedAt ? Date.parse(state.countCheckedAt) : Number.NaN;
  return !Number.isFinite(last) || now - last > COUNT_CHECK_EVERY_MS - COUNT_CHECK_SLACK_MS;
}

// Registers the one thing that starts a sync on its own: a shop becoming
// active.
//
// Shopify has no "app installed" webhook (S-31), so the first moment we can
// know a shop is back is the first authenticated request from it. Every
// transition into `active` queues a full sync, including a reinstall after an
// uninstall that kept the database: the mirror in that database is as old as
// the gap, and no webhook arrived during it (D-047).
//
// With a client - the web process passes one - installation also asks for the
// shop's currency (D-060). The web has just exchanged the token, and the page
// the merchant is about to open shows prices; the full sync queued here asks
// again at its start.
export function registerSyncTriggers({config, hooks, log, enqueue = enqueueFullSync, client = null, repo = coreRepo}) {
  hooks.addAction(
    'shop.installed',
    async ({shop}, meta = {}) => {
      await enqueue(config, {
        shopId: shop.id,
        shopDomain: shop.shop_domain,
        reason: meta.previousStatus ? `became_active_from_${meta.previousStatus}` : 'installed',
      });

      log.info('Full sync queued: the shop became active', {
        shopId: shop.id,
        shop: shop.shop_domain,
        previousStatus: meta.previousStatus ?? null,
      });

      if (client) {
        // The Admin API is addressed with ctx.shop, built by the one function
        // that builds it from an sbe_core row - not with the row (I-051).
        const apiShop = createTenantContext(config, shop, {log}).shop;
        await refreshShopCurrency({config, api: client, shop: apiShop, repo, log});
      }
    },
    10,
    'core'
  );
}

// The shop's currency (D-060, S-46): read from Shopify, kept in
// sbe_core.shops.currency, shown with every price of the product table.
// Asked on installation, at the start of every full sync and once a day with
// the reconciliation's count. One point. The same answer carries the shop's
// own id (stage 7, step 4b): its number is kept too - shops.shopify_shop_id,
// by which the Partner API is asked about the shop, after app/uninstalled as
// well (R-106 a). Each is written on its own: one that fails does not keep
// the other.
//
// It never fails its caller. A shop whose currency could not be read shows
// plain numbers, as it did before - that is no reason to fail a sync or an
// installation. Returns the code, or null.
export async function refreshShopCurrency({config, api, shop, repo = coreRepo, log}) {
  let data;
  try {
    data = await api.request(shop, SHOP_CURRENCY, {label: 'shopCurrency'});
  } catch (error) {
    log?.warn('Shop currency could not be refreshed', {shopId: shop.id, error});
    return null;
  }
  const number = shopNumberOf(data?.shop?.id);
  if (number === null) {
    log?.warn('Shop id: the answer carried no gid://shopify/Shop/N', {shopId: shop.id});
  } else if ((shop.shopifyShopId ?? null) !== number) {
    try {
      await repo.setShopifyShopId(config, shop.id, number);
    } catch (error) {
      log?.warn('Shop id could not be kept', {shopId: shop.id, error});
    }
  }
  try {
    const code = data?.shop?.currencyCode;
    if (typeof code !== 'string' || !/^[A-Z]{3}$/.test(code)) {
      log?.warn('Shop currency: the answer carried no usable code', {shopId: shop.id});
      return null;
    }
    await repo.setShopCurrency(config, shop.id, code);
    return code;
  } catch (error) {
    log?.warn('Shop currency could not be refreshed', {shopId: shop.id, error});
    return null;
  }
}

// Whether the diagnostics page should mention that deletion has not run.
//
// Deliberately undramatic: on a shop that changes all day this is the normal
// state of affairs, and the honest message is "the mirror is up to date,
// removals are waiting for a quiet moment" (D-046).
export function deletionNotice(watch, now) {
  requireTime(now);
  if (!watch) return null;

  const drifts = Number(watch.consecutiveDrifts ?? 0);
  const lastAt = watch.lastDeletionAt ? Date.parse(watch.lastDeletionAt) : null;
  const staleMs = DELETION_STALE_DAYS * 24 * 60 * 60 * 1000;
  const overdue = lastAt !== null && now - lastAt > staleMs;

  if (!overdue && drifts < DRIFT_STREAK_LIMIT) return null;

  return {
    reason: overdue ? 'no_deletion_recently' : 'drift_streak',
    lastDeletionAt: watch.lastDeletionAt ?? null,
    consecutiveDrifts: drifts,
    daysSinceDeletion: lastAt === null ? null : Math.floor((now - lastAt) / 86_400_000),
  };
}

function mapGroup(group) {
  const product = productRowFromNode(group.product);
  const variants = group.variants.map((node) => variantRowFromNode(node, product.id));
  applyVariantAggregates(product, variants);
  return {product, variants};
}

// Adds a run to the short history. Newest first, capped: this is a diagnostic
// record, not a journal, and a lost entry between two workers writing at once
// costs nothing but a line on a page.
async function recordRun(ctx, entry) {
  const previous = await ctx.repo.syncState.get(SYNC_RUNS_KEY);
  const runs = Array.isArray(previous) ? previous : [];
  await ctx.repo.syncState.set(SYNC_RUNS_KEY, [entry, ...runs].slice(0, SYNC_RUNS_KEPT));
}

export function createSyncProcessor({
  config,
  log,
  hooks = null,
  client,
  redis,
  repo = coreRepo,
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  // Injected for the same reason auth.js injects provision: what this worker
  // does with a context is worth testing without standing up a tenant database
  // for it.
  createContext = createTenantContext,
  // What the reconciliation queues. Injected so its tests can see the
  // decision without a queue behind it.
  enqueueFull = enqueueFullSync,
  enqueueRefetch = enqueueProductRefetch,
  enqueueShopReconcile = enqueueReconcile,
  // The cleanup of a shop's journal: what the tick queues and what the job
  // runs (D-106 item1).
  enqueueShopCleanup = enqueueJournalCleanup,
  cleanShopJournal = cleanJournal,
  // The checks of a shop's catalogue (stage 8, step 3): queued after a read
  // of the mirror.
  enqueueShopChecks = enqueueCatalogChecks,
  // The lab's notices of a shop (stage 8, step 4): queued by the tick.
  enqueueShopLabNotices = enqueueLabNotices,
  // The hourly housekeeping (D-052), injected for the tick's tests: the real
  // ones would clean the dev queues and the dev journal.
  pruneFailed = pruneFailedJobs,
  pruneJournal = coreRepo.pruneWebhookLog,
  // The jobs of a shop's plan (stage 7, step 4c; workers/plan.js,
  // createPlanJobs): a check, the feed, the daily round. Without them - in
  // the tests of the sync - such a job is left alone.
  planJobs = null,
}) {
  // Waits for the export to reach a terminal status.
  //
  // Two clocks in one loop: the signal is checked every tick, the API every
  // POLL_MS. The signal only shortens the wait; it is never trusted on its own,
  // because it does not carry the download URL or the object counts.
  async function waitForExport({shop, ctx, operationId, heartbeat, api}) {
    const signalKey = keys.syncSignal(config, shop.id);
    const startedAt = now();
    let nextPollAt = 0;
    let lastObjectCount = null;

    for (;;) {
      heartbeat.assertHeld();

      const signalled = await redis.get(signalKey);
      if (signalled) {
        await redis.del(signalKey);
        nextPollAt = 0;
        ctx.log.debug('Bulk finish signal received, checking the operation');
      }

      if (now() >= nextPollAt) {
        const operation = await getBulkOperation({client: api, shop, id: operationId});

        if (BULK_TERMINAL_STATUSES.includes(operation.status)) return operation;

        if (operation.objectCount !== lastObjectCount) {
          lastObjectCount = operation.objectCount;
          await ctx.repo.syncState.set(FULL_SYNC_KEY, {
            ...(await ctx.repo.syncState.get(FULL_SYNC_KEY)),
            objectCount: Number(operation.objectCount ?? 0),
          });
        }

        nextPollAt = now() + POLL_MS;
      }

      if (now() - startedAt > WAIT_TIMEOUT_MS) {
        throw new SyncIncompleteError('The bulk export did not finish in time', {
          operationId,
          waitedMs: now() - startedAt,
        });
      }

      await sleep(SIGNAL_TICK_MS);
    }
  }

  // Reads the file and writes it to the mirror, in batches, never holding more
  // than WRITE_BATCH products in memory.
  //
  // `snapshotAt` is the run's start. A product deleted after that moment is in
  // the file with data older than its own deletion, and the mirror layer skips
  // it on the strength of its tombstone (D-049) instead of bringing it back.
  //
  // The rule of discrepancies after the write runs on every batch written, as
  // on a page of the reconciliation (D-104 item4): an operation over 250
  // products moves the updatedAt of as many, and the next reconciliation hands
  // the hour to a full sync - another program's change in its window whose
  // webhook was lost comes back here or nowhere. The operations watched are
  // read once a run: outside every window the rule asks nothing more. What it
  // took - `discrepancies`, {operations, found, ms}.
  async function collect({ctx, url, syncedAt, snapshotAt, heartbeat}) {
    let batch = [];
    let written = 0;
    const watched = await ctx.repo.discrepancies.watched();
    const windowEnds = new Map();
    const discrepancies = {operations: watched.length, found: 0, ms: 0};

    const flush = async () => {
      if (batch.length === 0) return;
      // Checked here rather than once at the top: the run may take minutes, and
      // this is the last moment before rows go in.
      heartbeat.assertHeld();
      const result = await ctx.repo.mirror.writeProducts(batch, {
        complete: true,
        syncedAt,
        snapshotAt,
      });
      written += result.products;
      if (watched.length > 0) {
        const started = performance.now();
        discrepancies.found += await findAfterWriteOnPage({
          repo: ctx.repo, groups: batch, tombstoned: result.tombstoned ?? [], watched, windowEnds, log: ctx.log,
        });
        discrepancies.ms += performance.now() - started;
      }
      batch = [];

      // An explicit turn of the event loop between batches.
      //
      // Reading the stream and writing to MariaDB are both real I/O, so timers
      // already get their chance - but the lock renewals that keep this job
      // from being declared stalled, and the heartbeat that keeps the shop
      // lock alive, are both timers, and neither should depend on that being
      // true by accident (BullMQ: a worker must "return the control to NodeJS
      // event loop often enough").
      await new Promise((resolve) => setImmediate(resolve));
    };

    const tally = await consumeBulkResult({
      url,
      fetchImpl,
      log: ctx.log,
      onProduct: async (group) => {
        batch.push(mapGroup(group));
        if (batch.length >= WRITE_BATCH) await flush();
      },
    });

    await flush();

    return {...tally, written, discrepancies: {...discrepancies, ms: Math.round(discrepancies.ms)}};
  }

  async function expectedProductCount(shop, api) {
    const data = await api.request(shop, PRODUCTS_COUNT, {label: 'productsCount'});
    const count = data?.productsCount;
    return {
      count: Number(count?.count ?? -1),
      precision: count?.precision ?? 'UNKNOWN',
    };
  }

  // How the event loop fared while the export was parsed and written (I-030;
  // PLAN, stage 4): how late a timer ran, at worst and usually. The monitor
  // watches the whole process, a webhook job running meanwhile included - which
  // is the point: a loop held up past a job's lock duration is what makes
  // BullMQ give the job to somebody else.
  async function runFullSync(args) {
    const loop = monitorEventLoopDelay({resolution: EVENT_LOOP_RESOLUTION_MS});
    loop.enable();
    try {
      return await runFullSyncMeasured({...args, loop});
    } finally {
      loop.disable();
    }
  }

  // `api` is the client wrapped by this run's cost meter; every request of the
  // run goes through it, so the totals in sync_state are the run's own.
  async function runFullSyncMeasured({job, shop, ctx, heartbeat, api, meter, loop}) {
    // This run's start by OUR clock, taken before anything else happens.
    // startedAt, finishedAt and durationMs are all this clock and nothing
    // else; the export's own createdAt is Shopify's and is kept apart as
    // operationCreatedAt (D-050).
    const startedMs = now();
    const previous = (await ctx.repo.syncState.get(FULL_SYNC_KEY)) ?? {};

    // The shop's currency, at the start of every full sync (D-060). Through
    // `api`, so its point is in the run's cost; never the run's failure.
    await refreshShopCurrency({config, api, shop, repo, log: ctx.log});

    let operationId = null;
    let operationCreatedAt = null;
    let runStartedAt = null;
    let resumed = false;

    // Resume before starting. A second export for a shop that already has one
    // running is allowed by Shopify (five at a time, S-22) and is exactly the
    // mistake this check exists to avoid.
    if (previous.status === 'running' && previous.operationId) {
      const existing = await getBulkOperation({
        client: api,
        shop,
        id: previous.operationId,
      }).catch((error) => {
        ctx.log.warn('The recorded bulk operation could not be read; starting a new one', {
          operationId: previous.operationId,
          error,
        });
        return null;
      });

      if (existing && existing.status !== BULK_STATUS.FAILED && existing.status !== BULK_STATUS.CANCELED) {
        operationId = existing.id;
        operationCreatedAt = existing.createdAt ?? null;
        // The boundary that decides which products are missing belongs to the
        // run, not to the attempt. Resuming with a fresh one would make every
        // product written before the crash look stale.
        runStartedAt = previous.runStartedAt ?? dbDateTime(await ctx.repo.clock.now());
        resumed = true;
        ctx.log.info('Resuming the bulk export this shop already had running', {
          operationId,
          status: existing.status,
        });
      }
    }

    if (!operationId) {
      // The boundary for "missing from Shopify": compared at the end of the run
      // with synced_at, which other processes write too - the database's clock
      // (D-050).
      runStartedAt = dbDateTime(await ctx.repo.clock.now());
      const operation = await startProductsBulkQuery({client: api, shop});
      operationId = operation.id;
      operationCreatedAt = operation.createdAt ?? null;
    }

    await ctx.repo.syncState.set(FULL_SYNC_KEY, {
      status: 'running',
      operationId,
      operationCreatedAt,
      runStartedAt,
      resumed,
      startedAt: new Date(startedMs).toISOString(),
      jobId: job?.id ?? null,
    });

    const operation = await waitForExport({shop, ctx, operationId, heartbeat, api});

    if (operation.status !== BULK_STATUS.COMPLETED) {
      // A partial file may exist. We do not apply it (D-044), but the fact that
      // it exists and how much it holds is worth keeping: it is the difference
      // between "Shopify produced nothing" and "Shopify produced most of it and
      // then timed out".
      const details = {
        operationId,
        status: operation.status,
        errorCode: operation.errorCode ?? null,
        partialDataAvailable: Boolean(operation.partialDataUrl),
        objectCount: Number(operation.objectCount ?? 0),
        fileSize: Number(operation.fileSize ?? 0),
      };

      const failedAt = now();
      await ctx.repo.syncState.set(FULL_SYNC_KEY, {
        ...details,
        status: 'failed',
        operationCreatedAt,
        runStartedAt,
        startedAt: new Date(startedMs).toISOString(),
        finishedAt: new Date(failedAt).toISOString(),
        durationMs: failedAt - startedMs,
        reason: 'bulk_operation_not_completed',
        cost: meter.totals(),
      });
      await recordRun(ctx, {
        kind: SYNC_JOB.FULL,
        startedAt: new Date(startedMs).toISOString(),
        durationMs: failedAt - startedMs,
        outcome: 'failed',
        reason: 'bulk_operation_not_completed',
        cost: meter.totals(),
        jobReason: job?.data?.reason ?? null,
      });

      ctx.log.error('Bulk export did not complete', details);

      throw new SyncIncompleteError(
        `Bulk export ended as ${operation.status}`,
        details
      );
    }

    // The count is asked for HERE, immediately after COMPLETED and before the
    // file is read, not at the start of the run. The window in which the
    // catalogue can change under us shrinks from "the length of the export" -
    // minutes on a large shop - to the second between these two calls (D-046).
    const expected = await expectedProductCount(shop, api);

    const syncedAt = dbDateTime(await ctx.repo.clock.now());
    const collected = await collect({
      ctx,
      url: operation.url,
      syncedAt,
      snapshotAt: runStartedAt,
      heartbeat,
    });

    const rootObjectCount = Number(operation.rootObjectCount ?? -1);

    // D-044 as refined by D-046. Two different questions, two different
    // answers:
    //
    //   fileAgrees  - did we read everything Shopify put in the file? A no here
    //                 is a DEFECT: the download was cut short or the lines did
    //                 not line up. The run failed.
    //   countAgrees - is the catalogue the size Shopify says it is right now? A
    //                 no here is usually just a merchant at work during the
    //                 export. The mirror is still correct; only the deletion
    //                 has to wait for a quieter run.
    const fileAgrees = collected.products === rootObjectCount && collected.orphans === 0;
    const countAgrees = expected.precision === 'EXACT' && collected.products === expected.count;
    const complete = fileAgrees && countAgrees;

    const numbers = {
      parsedProducts: collected.products,
      parsedVariants: collected.variants,
      orphanLines: collected.orphans,
      rootObjectCount,
      productsCount: expected.count,
      productsCountPrecision: expected.precision,
    };

    let deleted = {products: 0, variants: 0};
    const watch = (await ctx.repo.syncState.get(DELETION_WATCH_KEY)) ?? {};
    // When the run decided about removals - the deletion bookkeeping's date.
    // The web judges it later (deletionNotice), so the database's clock.
    const decidedAt = (await ctx.repo.clock.now()).toISOString();

    if (complete) {
      heartbeat.assertHeld();

      const staleIds = await ctx.repo.mirror.staleProductIds(runStartedAt);
      if (staleIds.length > 0) {
        ctx.log.info('Removing products that are no longer in Shopify', {
          count: staleIds.length,
        });
        deleted = await ctx.repo.mirror.deleteProducts(staleIds);
      }

      // The run was allowed to delete, which is what this timestamp records -
      // not whether there happened to be anything to remove.
      await ctx.repo.syncState.set(DELETION_WATCH_KEY, {
        lastDeletionAt: decidedAt,
        lastDeletedProducts: deleted.products,
        consecutiveDrifts: 0,
      });
    } else if (fileAgrees) {
      // Drift: the catalogue changed while we were reading it. The mirror is
      // correct - everything in the file was written - so the run is a success
      // that skipped its deletion, not a failure (D-046).
      const consecutiveDrifts = Number(watch.consecutiveDrifts ?? 0) + 1;

      await ctx.repo.syncState.set(DELETION_WATCH_KEY, {
        ...watch,
        consecutiveDrifts,
        lastDriftAt: decidedAt,
      });

      ctx.log.info('Full sync finished; removals skipped, the catalogue changed during the export', {
        ...numbers,
        consecutiveDrifts,
      });
    } else {
      // Both numbers, in one line, because the first question anybody asks is
      // "how far off was it".
      ctx.log.warn('Full sync incomplete: nothing was deleted', {
        ...numbers,
        reason: 'file_short',
      });
    }

    // The reconciliation mark (D-051). Whenever the file agreed with itself the
    // mirror holds everything Shopify had when the export was CREATED - that
    // moment, Shopify's own timestamp, is the mark. Not the newest updatedAt in
    // the file: a long export can carry a product edited late in the run while
    // an earlier edit to another product was read before it happened, and a
    // mark past that earlier edit would hide it from every reconciliation
    // after (I-059).
    if (fileAgrees && operation.createdAt) {
      const reconcile = (await ctx.repo.syncState.get(RECONCILE_KEY)) ?? {};
      const highWater = laterMark(reconcile.highWater, operation.createdAt);
      await ctx.repo.syncState.set(RECONCILE_KEY, {
        ...reconcile,
        highWater,
        highWaterFrom: highWater === operation.createdAt ? 'full_sync' : reconcile.highWaterFrom,
      });
    }

    const eventLoop = eventLoopDelay(loop);

    // One reading for both, so Finished minus Started is exactly Duration.
    const finishedMs = now();
    const durationMs = finishedMs - startedMs;
    const outcome = fileAgrees ? (complete ? 'done' : 'done_no_deletion') : 'failed';

    await ctx.repo.syncState.set(FULL_SYNC_KEY, {
      status: outcome,
      operationId,
      operationCreatedAt,
      runStartedAt,
      resumed,
      startedAt: new Date(startedMs).toISOString(),
      finishedAt: new Date(finishedMs).toISOString(),
      durationMs,
      complete,
      // The mirror is trustworthy whenever the file agreed with itself, even
      // when deletion was skipped. The diagnostics page shows this, not
      // `complete`.
      mirrorCurrent: fileAgrees,
      reason: complete ? null : fileAgrees ? 'count_drift' : 'file_short',
      deletedProducts: deleted.products,
      deletedVariants: deleted.variants,
      ...numbers,
      // Measured: the sum over every answer this run received. The export
      // itself runs on Shopify's side and is charged once, to the mutation
      // that starts it (S-30).
      cost: meter.totals(),
      eventLoop,
      // The rule of discrepancies on the batches written: the operations
      // watched, the discrepancies new, the milliseconds it took (D-104 item4).
      discrepancies: collected.discrepancies,
    });

    await recordRun(ctx, {
      kind: SYNC_JOB.FULL,
      startedAt: new Date(startedMs).toISOString(),
      durationMs,
      outcome,
      reason: complete ? null : fileAgrees ? 'count_drift' : 'file_short',
      products: collected.products,
      cost: meter.totals(),
      jobReason: job?.data?.reason ?? null,
    });

    if (!fileAgrees) {
      throw new SyncIncompleteError(
        `Full sync incomplete: parsed ${collected.products} products, ` +
        `Shopify reported ${rootObjectCount} in the export and ${expected.count} in the shop`,
        numbers
      );
    }

    if (complete) {
      ctx.log.info('Full sync finished', {...numbers, durationMs, ...deleted, eventLoop, discrepancies: collected.discrepancies});
    }

    await hooks?.doAction('sync.completed', ctx, {
      products: collected.products,
      variants: collected.variants,
      durationMs,
    });

    return {...numbers, durationMs, deleted, eventLoop};
  }

  // Reads one product in full - every variant, page by page - and hands back
  // the GraphQL node with its variants flattened, or null when Shopify has no
  // such product any more.
  async function fetchProductInFull(shop, productId) {
    const query = productWithVariantsQuery();
    const variables = {
      id: gidFor('Product', productId),
      variantsFirst: MAX_CONNECTION_PAGE,
      after: null,
    };

    let node = null;
    const variantNodes = [];

    for (;;) {
      const data = await client.request(shop, query, {variables, label: 'productWithVariants'});
      const page = data?.product;

      if (!page) return null;

      if (!node) {
        const {variants: _connection, ...rest} = page;
        node = rest;
      }

      for (const edge of page.variants?.edges ?? []) variantNodes.push(edge.node);

      if (!page.variants?.pageInfo?.hasNextPage) break;
      variables.after = page.variants.pageInfo.endCursor;
    }

    return {node, variantNodes};
  }

  // The re-fetch job (D-043): the product as the Admin API has it now, written
  // as the complete truth.
  async function runRefetch({job, shop, ctx}) {
    const productId = Number(job.data.productId);

    // Taken BEFORE the read: anything that happened to the product after this
    // moment, a deletion in particular, outranks what the read returns
    // (tombstoneVerdicts in core/db/tenant.js). The database's clock: the
    // tombstone it is compared with may be another worker's (D-050).
    const snapshotAt = dbDateTime(await ctx.repo.clock.now());
    const fetched = await fetchProductInFull(shop, productId);

    if (!fetched) {
      // Gone from Shopify, and deletion there is irreversible (S-33). Either
      // its products/delete is still on the way or it was missed; either way
      // the product goes, and leaves a tombstone for whatever arrives late.
      const removed = await ctx.repo.mirror.deleteProducts([productId]);
      ctx.log.info('Re-fetched product no longer exists in Shopify; removed', {
        productId,
        reason: job.data.reason ?? null,
      });
      return {outcome: 'deleted', productId, ...removed};
    }

    const product = productRowFromNode(fetched.node);
    const variants = fetched.variantNodes.map((v) => variantRowFromNode(v, product.id));
    applyVariantAggregates(product, variants);

    const result = await ctx.repo.mirror.writeProduct({
      product,
      variants,
      complete: true,
      snapshotAt,
    });

    // The rule of discrepancies after the write, as for a webhook (D-071 item5;
    // core/operations/discrepancies.js): a re-fetch is what a product gets
    // when its webhook's body was cut short - more than 100 variants (S-34) -
    // and its rows carry the values now and Shopify's updatedAt. Also for a
    // product the mirror held already: a job run again after a failure here.
    // Not for a deleted one.
    if (result.skipped !== 'tombstoned') await findAfterWrite({repo: ctx.repo, product, variants, log: ctx.log});

    if (result.skipped) {
      ctx.log.debug('Re-fetched product not written', {productId, skipped: result.skipped});
      return {outcome: `skipped_${result.skipped}`, productId};
    }

    ctx.log.info('Product re-fetched and written in full', {
      productId,
      variants: variants.length,
      variantsRemoved: result.variantsRemoved,
      reason: job.data.reason ?? null,
    });

    return {outcome: 'written', productId, variants: variants.length, variantsRemoved: result.variantsRemoved};
  }

  // One page of changed products, with their variants, written as the truth.
  //
  // `first` is the count the run just took, so a small change asks for a small
  // page: the requested cost - what has to be free in the bucket before
  // Shopify runs the query - shrinks with it (S-37). Oldest change first; what
  // did not fit is newer than all of it and waits for the next run.
  async function readChangedPage({shop, ctx, query, first, snapshotAt, api, heartbeat}) {
    const data = await api.request(shop, productsPageQuery(), {
      variables: {
        first: Math.min(Math.max(first, 1), MAX_CONNECTION_PAGE),
        after: null,
        query,
        variantsFirst: MAX_CONNECTION_PAGE,
      },
      label: 'productsPage',
    });

    const edges = data?.products?.edges ?? [];
    const groups = [];
    const overflow = [];
    let lastUpdatedAt = null;

    for (const {node} of edges) {
      lastUpdatedAt = laterMark(lastUpdatedAt, node.updatedAt);
      const {variants: connection, ...productNode} = node;

      if (connection?.pageInfo?.hasNextPage) {
        // More variants than the page carries. Written from here, complete,
        // the ones that did not fit would be deleted from the mirror. The
        // re-fetch reads the product whole instead (D-043).
        overflow.push(productNode);
        continue;
      }

      groups.push(mapGroup({
        product: productNode,
        variants: (connection?.edges ?? []).map((edge) => edge.node),
      }));
    }

    // The page may have waited for the bucket; the lock must still be ours.
    heartbeat.assertHeld();
    // synced_at is left to the mirror layer: the database's clock (D-050).
    const written = await ctx.repo.mirror.writeProducts(groups, {complete: true, snapshotAt});

    // The rule of discrepancies after the write, on the page (D-102 item2):
    // another program's change inside an operation's window whose webhook was
    // lost is found here. Not for a deleted product; the products the page
    // could not hold go to the re-fetch, which runs the rule itself.
    await findAfterWriteOnPage({repo: ctx.repo, groups, tombstoned: written.tombstoned ?? [], log: ctx.log});

    for (const productNode of overflow) {
      await enqueueRefetch(config, {
        shopId: shop.id,
        shopDomain: shop.domain,
        productId: numericIdFromGid(productNode.id, 'Product'),
        reason: 'reconcile_variants_overflow',
      });
    }

    return {
      read: edges.length,
      written: written.products,
      skippedOlder: written.skippedOlder,
      skippedTombstoned: written.skippedTombstoned,
      refetched: overflow.length,
      morePending: Boolean(data?.products?.pageInfo?.hasNextPage),
      lastUpdatedAt,
    };
  }

  // The reconciliation (D-051): count what changed since the mark, read it in
  // one page if it fits, hand it to a full sync if it does not.
  //
  // Runs under the shop lock, the same one as the full sync, so the two never
  // run together (I-068). Being safe alongside a full sync was argued once
  // (I-058); it is now simply excluded. processSync skips this run when the
  // lock is taken.
  async function runReconcile({job, shop, ctx, api, meter, heartbeat}) {
    const state = (await ctx.repo.syncState.get(RECONCILE_KEY)) ?? {};
    // Two clocks, each for its own job. The database's for everything recorded
    // and compared by others - the snapshot, lastRunAt, countCheckedAt (D-050);
    // this process's only for how long the run took.
    const startedAt = await ctx.repo.clock.now();
    const startedMs = now();
    // Taken BEFORE the read, as in the re-fetch: a deletion after this moment
    // outranks what the page returns (tombstoneVerdicts).
    const snapshotAt = dbDateTime(startedAt);
    const fullSync = (reason) =>
      enqueueFull(config, {shopId: shop.id, shopDomain: shop.domain, reason});

    let result;
    let highWater = state.highWater ?? null;

    if (!highWater) {
      // Nothing to count changes from. Only a completed full sync gives the
      // first mark, so that is what this run asks for.
      await fullSync('reconcile_no_mark');
      result = {outcome: 'full_sync_queued', reason: 'no_mark'};
    } else {
      const since = reconcileSince(highWater);
      const query = updatedSinceFilter(since);
      const counted = await api.request(shop, PRODUCTS_COUNT_MATCHING, {
        variables: {query},
        label: 'productsCountMatching',
      });
      const changed = Number(counted?.productsCount?.count ?? -1);
      const precision = counted?.productsCount?.precision ?? 'UNKNOWN';

      if (precision !== 'EXACT' || changed < 0) {
        // Not a number to decide on. The safe reading of "unknown" is "many".
        await fullSync('reconcile_count_not_exact');
        result = {outcome: 'full_sync_queued', reason: 'count_not_exact', changed, precision, since};
      } else if (changed > RECONCILE_MAX_CHANGES) {
        await fullSync('reconcile_many_changes');
        ctx.log.info('Reconciliation: more changes than one page, full sync queued', {
          changed,
          since,
        });
        result = {outcome: 'full_sync_queued', reason: 'many_changes', changed, since};
      } else if (changed === 0) {
        result = {outcome: 'no_changes', changed, since};
      } else {
        const page = await readChangedPage({shop, ctx, query, first: changed, snapshotAt, api, heartbeat});
        highWater = laterMark(highWater, page.lastUpdatedAt);
        result = {outcome: 'applied', changed, since, ...page};

        ctx.log.info('Reconciliation applied', {
          changed,
          written: page.written,
          refetched: page.refetched,
          morePending: page.morePending,
        });
      }
    }

    // The daily size comparison (ARCHITECTURE, section 7). It exists for what
    // no updated_at can show: a product deleted in Shopify whose
    // products/delete never arrived. Skipped when this run already asked for a
    // full sync - that sync compares the sizes itself.
    let countCheckedAt = state.countCheckedAt ?? null;
    let lastCount = state.lastCount ?? null;

    if (result.outcome !== 'full_sync_queued' && countCheckDue(state, startedAt.getTime())) {
      const expected = await expectedProductCount(shop, api);
      // Once a day, with the count: the shop's currency (D-060).
      await refreshShopCurrency({config, api, shop, repo, log: ctx.log});
      const mirror = await ctx.repo.mirror.counts();
      countCheckedAt = startedAt.toISOString();
      lastCount = {shopify: expected.count, mirror: mirror.products, precision: expected.precision};

      if (expected.precision === 'EXACT' && expected.count !== mirror.products) {
        ctx.log.warn('Daily count: the mirror and Shopify disagree, full sync queued', lastCount);
        await fullSync('daily_count_mismatch');
        result = {...result, countMismatch: true};
      }
    }

    // Re-read before writing, and keep the later mark. Under the lock no full
    // sync moves it meanwhile; this stays as the cheap second guard.
    heartbeat.assertHeld();
    const latest = (await ctx.repo.syncState.get(RECONCILE_KEY)) ?? {};
    const mark = laterMark(latest.highWater, highWater);
    const durationMs = now() - startedMs;
    const cost = meter.totals();

    await ctx.repo.syncState.set(RECONCILE_KEY, {
      ...latest,
      highWater: mark,
      highWaterFrom: mark === latest.highWater ? latest.highWaterFrom ?? null : 'reconcile',
      lastRunAt: startedAt.toISOString(),
      lastDurationMs: durationMs,
      // Measured over every answer of this run, the daily count included.
      lastCost: cost,
      lastOutcome: result.outcome,
      lastReason: result.reason ?? (result.countMismatch ? 'daily_count_mismatch' : null),
      lastChanged: result.changed ?? null,
      lastWritten: result.written ?? null,
      lastRefetched: result.refetched ?? null,
      morePending: result.morePending ?? false,
      countCheckedAt,
      lastCount,
      jobReason: job?.data?.reason ?? null,
    });

    await recordRun(ctx, {
      kind: SYNC_JOB.RECONCILE,
      startedAt: startedAt.toISOString(),
      durationMs,
      outcome: result.outcome,
      reason: result.reason ?? (result.countMismatch ? 'daily_count_mismatch' : null),
      changed: result.changed ?? null,
      cost,
      jobReason: job?.data?.reason ?? null,
    });

    // Drafts of mass operations past their hour ride on the shop's hourly
    // reconciliation (D-095): a preview nobody confirmed. Logged, not thrown -
    // the reconciliation above matters more than the tidying.
    try {
      const drafts = await ctx.repo.drafts.removeExpired();
      if (drafts.drafts > 0 || drafts.items > 0) ctx.log.info('Expired operation drafts removed', drafts);
    } catch (error) {
      ctx.log.warn('Operation draft cleanup did not run', {error});
    }

    return {...result, cost};
  }

  // The descriptions the mirror does not know yet (stage 8, step 3): a full
  // sync reads every product with has_description. Queued below every other
  // job, at most once a day a shop while any product not archived is unknown;
  // the mark and the clock are the database's (D-050). The answer: what was
  // queued, or null.
  async function backfillDescriptions({ctx, shop, described}) {
    if (described.checked >= described.total) return null;
    const state = await ctx.repo.syncState.get(DESCRIPTION_BACKFILL_KEY);
    const at = (await ctx.repo.clock.now()).getTime();
    const last = state?.queuedAt ? Date.parse(state.queuedAt) : null;
    if (last !== null && at - last < DESCRIPTION_BACKFILL_RETRY_MS) return null;
    await enqueueFull(config, {shopId: shop.id, shopDomain: shop.domain, reason: 'description_backfill'}, null,
      {priority: DESCRIPTION_BACKFILL_PRIORITY});
    const queued = {queuedAt: new Date(at).toISOString(), unknown: described.total - described.checked, times: (state?.times ?? 0) + 1};
    await ctx.repo.syncState.set(DESCRIPTION_BACKFILL_KEY, queued);
    ctx.log.info('Descriptions not known yet: a full sync queued', {unknown: queued.unknown, times: queued.times});
    return queued;
  }

  // The hourly tick: a reconciliation for every active shop. Each of those
  // goes through the same checks as any other job - needs_reauth defers it,
  // an inactive shop skips it.
  async function runReconcileTick() {
    const shops = await repo.listActiveShops(config);

    for (const row of shops) {
      await enqueueShopReconcile(config, {
        shopId: row.id,
        shopDomain: row.shop_domain,
        reason: 'hourly',
      });
      // And the cleanup of its journal after the term (D-106 item1): a job of
      // its own, so a long first cleanup holds no reconciliation back.
      await enqueueShopCleanup(config, {shopId: row.id, shopDomain: row.shop_domain});
      // And a look at the lab's notices (stage 8, step 4), at most once in
      // LAB_NOTICES_EVERY_MS.
      await enqueueShopLabNotices(config, {shopId: row.id, shopDomain: row.shop_domain});
    }

    // Housekeeping rides on the same tick: failed jobs older than a week go,
    // the mandatory privacy webhooks stay (D-052). A failure here is logged,
    // not thrown - the reconciliations above matter more than the tidying.
    let pruned = null;
    try {
      pruned = await pruneFailed(config, {now: now()});
      const removed = Object.values(pruned).reduce((sum, r) => sum + (r?.removed ?? 0), 0);
      if (removed > 0) log.info('Old failed jobs removed', {pruned});
    } catch (error) {
      log.warn('Failed-job cleanup did not run', {error});
    }

    // And the webhook journal: deliveries older than 30 days go. Compliance
    // records and failed deliveries of the mandatory privacy topics stay
    // (D-041, D-052) - the query itself decides that (webhookLogPruneQuery).
    // Its own try, so either cleanup failing leaves the other one running;
    // logged, not thrown, for the same reason as above.
    let webhookLog = null;
    try {
      // No time of ours: the cutoff is NOW(3) on the server that holds
      // received_at (D-050).
      const removed = await pruneJournal(config);
      webhookLog = {removed};
      if (removed > 0) log.info('Old webhook journal rows removed', {removed});
    } catch (error) {
      log.warn('Webhook journal cleanup did not run', {error});
    }

    log.debug('Reconciliation tick', {shops: shops.length});
    return {outcome: 'ticked', shops: shops.length, pruned, webhookLog};
  }

  return async function processSync(job, token) {
    // The tick belongs to no shop, so it cannot go through the shop checks
    // below; the per-shop jobs it queues do.
    if (job.name === SYNC_JOB.RECONCILE_TICK) {
      return runReconcileTick();
    }
    // The plan's jobs neither: a removed shop is asked about without a token,
    // the feed and the round belong to no shop (R-118).
    if (PLAN_JOBS.has(job.name)) {
      if (!planJobs) {
        log.warn('A job of the plan with no plan jobs in this worker: left alone', {job: job.name});
        return 'ignored';
      }
      return planJobs(job);
    }

    try {
      return await processShopJob(job, token);
    } catch (error) {
      // The token could not be renewed just now - the network, a 429, a 5xx -
      // and the shop is not flagged (D-062). Any job of the shop can meet it,
      // a re-fetch as much as a full sync, so it is caught here, once. Back to
      // the queue for a minute: a reschedule, not a failed attempt, as with
      // the shop guard.
      if (error instanceof TokenRefreshUnavailableError) {
        log.warn('Sync deferred: the token could not be refreshed now', {
          shop: job.data?.shopDomain,
          job: job.name,
          reason: error.reason,
          retryInMs: REFRESH_RETRY_MS,
        });
        await job.moveToDelayed(Date.now() + REFRESH_RETRY_MS, token);
        throw new DelayedError();
      }
      throw error;
    }
  };

  // The lab's notices ask Shopify nothing - the shop's registry and its
  // events - so no token and no guard of one (R-159): a shop that needs its
  // sign-in again is looked at all the same, and a job deferred for it could
  // only pile up behind its throttle. A shop gone or not active - nothing.
  async function runShopLabNotices(job) {
    const {shopDomain} = job.data;
    const jobLog = log.child({shop: shopDomain, job: job.name});
    const shop = await repo.findShopByDomain(config, shopDomain);
    if (!shop || !shopAcceptsCatalogueEvents(shop)) return 'ignored';
    const ctx = createContext(config, shop, {log: jobLog});
    const {notices, closed} = await runLabNotices({ctx, hooks, log: jobLog});
    const told = Object.entries(notices).filter(([, event]) => event === 'raised' || event === 'resolved');
    if (told.length > 0 || closed > 0) jobLog.info('Lab notices', {...Object.fromEntries(told), closed});
    return {outcome: 'looked', notices, closed};
  }

  async function processShopJob(job, token) {
    if (job.name === SYNC_JOB.LAB_NOTICES) return runShopLabNotices(job);
    const {shopDomain} = job.data;
    const jobLog = log.child({shop: shopDomain, job: job.name});

    // A sync is nothing but Admin API calls, so a shop without usable
    // credentials gets its job deferred rather than failed (D-033).
    const shop = await requireUsableShop(config, {shopDomain, job, token, log: jobLog, repo});

    if (!shop) {
      jobLog.warn('Sync job for a shop that is not in sbe_core, skipping');
      return 'ignored';
    }

    // A job queued while the shop was active can run after it was uninstalled.
    // Its token is gone by then, and asking for one would flag the shop
    // needs_reauth - an uninstalled shop, flagged as broken. So the job ends
    // here instead; the next activation queues a full sync anyway (D-047).
    if (!shopAcceptsCatalogueEvents(shop)) {
      jobLog.info('Sync job for a shop that is not active, skipping', {status: shop.status});
      return 'ignored';
    }

    const ctx = createContext(config, shop, {log: jobLog});

    // From here on the shop is ctx.shop - {id, domain, ...} - and never the
    // sbe_core row. The row calls the domain `shop_domain`; the API client
    // reads `domain`. Handing it the row built https://undefined/admin/... and
    // every job failed with a bare "fetch failed" on the first live run.
    const apiShop = ctx.shop;

    // The cleanup of the journal asks Shopify nothing and touches only
    // batches over long ago, which no sync writes: no shop lock either.
    if (job.name === SYNC_JOB.JOURNAL_CLEANUP) {
      return {outcome: 'cleaned', ...(await cleanShopJournal({ctx, log: jobLog}))};
    }

    // The checks read the mirror only: no lock, no Shopify. A notice is
    // logged when an event changed; the rest is the job's return value.
    if (job.name === SYNC_JOB.CATALOG_CHECKS) {
      const {outcome, described} = await runCatalogChecks({ctx});
      const counts = Object.fromEntries(Object.entries(outcome).map(([name, {count}]) => [name, count]));
      const events = Object.fromEntries(Object.entries(outcome).map(([name, {event}]) => [name, event]));
      if (Object.values(events).some((event) => event === 'raised' || event === 'resolved')) jobLog.info('Catalog checked', {...counts, events});
      const backfill = await backfillDescriptions({ctx, shop: apiShop, described});
      return {outcome: 'checked', counts, events, backfill};
    }


    // A re-fetch touches one product, takes seconds, and is safe alongside a
    // running full sync: the mirror layer decides per row which version wins.
    // So it does not take the shop lock, and does not wait for one.
    if (job.name === SYNC_JOB.REFETCH) {
      return runRefetch({job, shop: apiShop, ctx});
    }

    // One cost meter per run: every request the run makes goes through `api`,
    // and the totals end up in sync_state with the run.
    const meter = createCostMeter();
    const api = meter.wrap(client);

    // The full sync and the reconciliation share the shop lock, so the two
    // never run together (I-068). They differ in what a taken lock means: a
    // full sync waits its turn; a reconciliation is skipped, because what holds
    // the lock is a full sync, and it reads everything the reconciliation would.
    const reconciling = job.name === SYNC_JOB.RECONCILE;
    const lockKey = keys.lockSync(config, shop.id);

    try {
      const {result} = await withLock(
        redis,
        lockKey,
        LOCK_TTL_MS,
        async ({token: lockToken}) => {
          const heartbeat = startLockHeartbeat(redis, lockKey, lockToken, {
            ttlMs: LOCK_TTL_MS,
            everyMs: LOCK_HEARTBEAT_MS,
            log: jobLog,
          });

          try {
            return reconciling
              ? await runReconcile({job, shop: apiShop, ctx, api, meter, heartbeat})
              : await runFullSync({job, shop: apiShop, ctx, heartbeat, api, meter});
          } finally {
            heartbeat.stop();
          }
        },
        {onBusy: 'throw'}
      );

      // The mirror has just been read: its checks follow, at most once an
      // hour. Not when the reconciliation only asked for a full sync - that
      // sync queues them. A queue that refuses is logged: the read is done.
      if (result?.outcome !== 'full_sync_queued') {
        try {
          await enqueueShopChecks(config, {shopId: shop.id, shopDomain, reason: job.name});
        } catch (error) {
          jobLog.warn('Catalog checks not queued', {error});
        }
      }

      return result;
    } catch (error) {
      if (error instanceof LockBusyError && reconciling) {
        // Besides a reconciliation only a full sync takes this lock, and two
        // reconciliations of one shop are never queued at once (deduplication,
        // I-060). Nothing was read or written; the next tick comes in an hour.
        jobLog.info('Reconciliation skipped: a full sync is running for this shop', {
          reason: 'full_sync_running',
        });
        return {outcome: 'skipped', reason: 'full_sync_running'};
      }

      if (error instanceof LockBusyError) {
        // Another run owns this shop. Waiting in place would hold a worker slot
        // for minutes, so the job goes back to the queue with a delay - and,
        // as with the shop guard, that is a reschedule and not a failed
        // attempt.
        jobLog.info('Sync deferred: another run holds this shop', {retryInMs: DEFER_MS});
        await job.moveToDelayed(Date.now() + DEFER_MS, token);
        throw new DelayedError();
      }

      if (error instanceof LockLostError) {
        jobLog.error('Sync abandoned: the shop lock was taken by another run', {
          key: error.key,
        });
      }

      throw error;
    }
  }
}
