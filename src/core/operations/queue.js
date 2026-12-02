// The queue of a shop's mass operations (stage 5, step 3; D-071 item3 and 7,
// D-097, D-098).
//
// One operation runs in a shop at a time, for all its staff; the rest wait in
// the order the server took them. What moves the queue is `dispatch`: it takes
// the next operation when none runs (tenant.js, operations.claimNext - one
// decision at a time, under the queue's lock in the database) and makes its
// journal rows from the frozen selection, a portion of products at a time
// (operations.startPortion, by the rule of D-064). The rows are made at the
// start, not in the queue: a waiting operation would otherwise replace the
// running one's rows by D-064 (D-071 item7).
//
// Making rows is one process's work at a time: a lock in Redis per shop,
// lock:opstart:<shop_id>, kept alive while it lasts. A start cut off - the
// process gone mid-way - is taken up by the next dispatch: the draft is still
// there, and the rows go on after the last product made.
//
// dispatch runs after a confirmation and after a stop (the web), once a minute
// from the write sweep (the worker), which also takes up a start cut off, and
// from the writer when an operation ends (step 4). An operation started, the
// shop's write job writes it a portion at a time (workers/write.js): the web
// queues that job, the writer comes back for it, and the sweep queues it for
// a running operation left without one.
//
// A stop (stopOperation) takes a queued operation out of the queue, or marks
// a running one and discards its rows not sent yet; the one being sent
// finishes (D-048). A start in progress sees the mark before its next portion
// and stops making rows.

import {planEdit} from '../changes/journal.js';
import {acquireLock, releaseLock, startLockHeartbeat, buildKey} from '../redis.js';
import {subjectLabel} from '../access/people.js';
import {estimateTime} from './preview.js';
import {settleOverReserves} from '../points/settle.js';

// The lock of a start, and how long it lives without its heartbeat.
export const START_LOCK_TTL_MS = 30_000;
export const START_LOCK_HEARTBEAT_MS = 10_000;

export function startLockKey(config, shopId) {
  return buildKey(config, 'lock', 'opstart', shopId);
}

// Makes the rows of the claimed operation, portion after portion, until the
// selection is done or a stop is seen. 'started' | 'stopped'.
async function makeRows(ctx, {batchId, draftId}, log) {
  let after = await ctx.repo.operations.lastStartedProduct(batchId);
  let rows = 0;
  for (;;) {
    const operation = await ctx.repo.operations.byId(batchId);
    if (!operation || operation.stop_requested_at) {
      await ctx.repo.operations.discardPending(batchId);
      await ctx.repo.operations.finishStart(batchId);
      log.info('Operation start stopped', {batchId, rows});
      return 'stopped';
    }
    const portion = await ctx.repo.operations.startPortion({batchId, draftId, afterProductId: after, plan: planEdit});
    rows += portion.rows;
    if (portion.lastProductId === null) break;
    after = portion.lastProductId;
  }
  // A stop that came while the last portion was made: its rows go too.
  const operation = await ctx.repo.operations.byId(batchId);
  if (operation?.stop_requested_at) await ctx.repo.operations.discardPending(batchId);
  const settled = await ctx.repo.operations.finishStart(batchId);
  log.info('Operation started', {batchId, rows, finished: settled.finished});
  return operation?.stop_requested_at ? 'stopped' : 'started';
}

// Moves the shop's queue: starts the next operation when none runs, or goes on
// with a start cut off. Returns what it did - {started: [ids]}; a start held by
// another process is left to it.
export async function dispatch({ctx, redis, config, log}) {
  const started = [];
  // An operation whose every row ended at once - all gone from the mirror, or
  // stopped as it started - makes room for the next one: the loop goes on.
  for (let turn = 0; turn < 50; turn += 1) {
    const claim = await ctx.repo.operations.claimNext();
    if (!claim) break;
    if (claim.draftId === null) {
      // Running without a selection and without rows: nothing to do but end it.
      await ctx.repo.operations.settle(claim.batchId);
      continue;
    }
    const key = startLockKey(config, ctx.shop.id);
    const token = await acquireLock(redis, key, START_LOCK_TTL_MS);
    if (token === null) break;
    const heartbeat = startLockHeartbeat(redis, key, token, {ttlMs: START_LOCK_TTL_MS, everyMs: START_LOCK_HEARTBEAT_MS});
    try {
      await makeRows(ctx, claim, log);
      started.push(claim.batchId);
    } finally {
      heartbeat.stop();
      await releaseLock(redis, key, token).catch(() => {});
    }
    const operation = await ctx.repo.operations.byId(claim.batchId);
    if (operation && operation.status === 'running') break;
  }
  return {started};
}

// A stop asked by `actor`: {stopped: 'queued' | 'running', started: [ids]}, or
// null when there is nothing to stop. The queue then moves on - `started` the
// operations that started for it, whose write job the caller queues.
export async function stopOperation({ctx, redis, config, log, batchId, actor}) {
  const asked = await ctx.repo.operations.requestStop(batchId, actor);
  if (!asked) return null;
  if (asked.status === 'queued') {
    await ctx.repo.operations.removeDraftOf(batchId);
  } else {
    await ctx.repo.operations.discardPending(batchId);
    // A start in progress sees the mark and ends itself; one cut off is ended
    // here, its draft gone with it.
    const key = startLockKey(config, ctx.shop.id);
    const token = await acquireLock(redis, key, START_LOCK_TTL_MS);
    if (token !== null) {
      try {
        await ctx.repo.operations.removeDraftOf(batchId);
        await ctx.repo.operations.settle(batchId);
      } finally {
        await releaseLock(redis, key, token).catch(() => {});
      }
    }
  }
  log.info('Operation stopped', {batchId, was: asked.status});
  // Its points (stage 7, step 3): one stopped in the queue - cancelled now,
  // nothing written - has its reserve back at once; a running one when its
  // portion ends (the worker), the sweep after a minute otherwise.
  await settleOverReserves(ctx).catch((error) => {
    log.warn('Points of a stopped operation not settled now: the sweep settles them', {batchId, kind: error?.name ?? null});
  });
  const {started} = await dispatch({ctx, redis, config, log});
  return {stopped: asked.status, started};
}

// The time left, in seconds: the products left at the pace of the last minute
// or, before there is one, at the pace the preview assumed (estimateTime; plan
// of stage 5, step 3). `paceSeconds` - the seconds of that minute the operation
// has had. For the part of the minute before it started, the products the
// preview's pace would have written stand in: over the whole minute alone a
// young operation's pace is too slow (29.09, N1), over its own few seconds it
// leaps - the rows made first, then the bucket full at the start. Null when
// nothing is left to write.
export function remainingSeconds({productsLeft, productsLastMinute, paceSeconds = 60, restoreRate = null}) {
  if (productsLeft <= 0) return null;
  const assumed = estimateTime(productsLeft, {restoreRate}).productsPerSecond;
  const before = 60 - Math.min(60, Math.max(1, paceSeconds));
  const pace = productsLastMinute > 0 ? (productsLastMinute + before * assumed) / 60 : assumed;
  return pace > 0 ? Math.ceil(productsLeft / pace) : null;
}

const iso = (value) => (value instanceof Date ? value.toISOString() : value ?? null);

// An operation as the bar, the details and the history see it
// (public/app/operations.js). `counts` - operations.counts, for one with rows;
// `position` - its place in the queue, the running one first; `discrepancies` -
// discrepancies.countsOf's, {values, before, after} (D-071 item5); `reversible` -
// whether it may be rolled back now, `rolledBack` - its latest rollback, {id,
// status} (stage 5, step 6); `heldBy` - the ids of the operations holding the
// queue, said by a queued one (D-110); `people` - people.byIds of who started
// it and who continued the queue it held, so the bar and the details say who
// (D-116 item1).
// `writesPaused` - the pause of writing of development is on (Diagnostics;
// D-069): a running operation waits for it, and says so rather than when it
// ends (the message of 07.10, 12:57).
export function operationView(row, {
  userId = null, toolTitle = null, counts = null, position = null, restoreRate = null, discrepancies = null,
  reversible = false, rolledBack = null, heldBy = [], people = null, writesPaused = false,
} = {}) {
  // The test subject of development is not a person: said so (D-117 item2).
  const labelOf = (id) => subjectLabel(id, people);
  const productsTotal = Number(row.products_total ?? 0);
  const openProducts = counts ? counts.openProducts : (row.status === 'queued' || row.status === 'running' ? productsTotal : 0);
  const active = row.status === 'queued' || row.status === 'running';
  // Settled: the products with no row open. Before the rows are made - queued,
  // or still starting - none are.
  const settled = active && !counts?.values.total ? 0 : Math.max(0, productsTotal - openProducts);
  const status = row.status === 'running' && row.stop_requested_at ? 'stopping' : row.status;
  return {
    id: String(row.id),
    toolId: row.tool_id,
    toolTitle,
    kind: row.kind ?? null,
    // A rollback: the operation it rolls back.
    rollbackOf: row.rollback_of === null || row.rollback_of === undefined ? null : String(row.rollback_of),
    reversible,
    rolledBack: rolledBack ? {id: String(rolledBack.id), status: rolledBack.status} : null,
    actor: row.actor ?? null,
    // Who started it, as the person is shown (D-115 item1): {kind: 'name' |
    // 'email' | 'id' | 'test', text}; the page writes an id "User #id", the
    // test subject "Test subject: perf-script".
    actorLabel: labelOf(row.actor),
    mine: userId !== null && row.actor === String(userId),
    status,
    position,
    description: row.description ?? null,
    products: {total: productsTotal, written: Number(row.products_applied ?? 0), settled},
    values: counts?.values ?? {total: 0, waiting: 0, applied: 0, conflict: Number(row.conflicts ?? 0), failed: Number(row.failed ?? 0), cancelled: 0, replaced: 0, later: 0},
    // Waiting for the pause of writing: no time to say when it ends.
    writesPaused: status === 'running' && Boolean(writesPaused),
    remainingSeconds: status === 'running' && counts && !writesPaused
      ? remainingSeconds({productsLeft: openProducts, productsLastMinute: counts.productsLastMinute, paceSeconds: counts.paceSeconds, restoreRate})
      : null,
    stoppedBy: row.stopped_by ?? null,
    // Why the worker stopped it with no person asking: the code of the check
    // of access that refused its author (stage 6, step 3) - null for a Stop.
    stopReason: row.stop_reason ?? null,
    // Values another program changed around it: before the write, skipped; after
    // it, inside its window (D-071 item5).
    discrepancies: discrepancies ?? {values: 0, before: 0, after: 0},
    // It holds the shop's queue until someone continues it.
    holdsQueue: Boolean(row.queue_held_at) && !row.queue_released_at,
    // A queued one: the operations whose holds it waits behind - each continued
    // on its own row (D-110). Empty when the queue is free.
    heldBy: row.status === 'queued' ? heldBy.map(String) : [],
    // Who continued the queue it held, and why: "Continue the queue", or the
    // rollback of it whose confirmation did (D-101 item5).
    // Its rows left the journal after the term (D-107): the history and the
    // details say it cannot be rolled back.
    purgedAt: iso(row.purged_at),
    queueReleased: row.queue_released_at ? {
      by: row.queue_released_by ?? null,
      byLabel: labelOf(row.queue_released_by),
      mine: userId !== null && row.queue_released_by === String(userId),
      forRollback: row.queue_released_for === null || row.queue_released_for === undefined ? null : String(row.queue_released_for),
      at: iso(row.queue_released_at),
    } : null,
    createdAt: iso(row.created_at),
    startedAt: iso(row.started_at),
    finishedAt: iso(row.finished_at),
  };
}
