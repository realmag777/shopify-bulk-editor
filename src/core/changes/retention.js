// The cleanup of the journal after its term (D-073; D-071 item1; D-106 item1;
// D-107) - a job of the hourly tick, one a shop (workers/sync.js). The
// statements are in core/db/tenant.js (retention); this module holds the order
// and the pace.
//
// - A batch over longer ago than the term, by the database's clock, leaves the
//   journal. An edit of a cell goes whole, its batch and its rows. A mass
//   operation and a rollback keep their batch row, marked purged_at before
//   the first of their rows goes: the history and the details show them and
//   say they cannot be rolled back, and the API of the rollback refuses them
//   (D-107). Without their rows a rollback would have nothing to go by.
// - Not a batch that holds the last edit of a field in conflict or failed,
//   unresolved: the table shows it over the mirror (I-087). Not an operation
//   that holds the queue: its report is still to be read.
// - Discrepancies and events after the same term. An open event goes too: it
//   points to a report that left with the journal (D-107) - except the event
//   of an operation holding the queue. How many open ones went is logged.
// - A portion at a time, each its own short statement, and a pause between
//   portions: a webhook or a write that meets one of the rows waits for one
//   portion at most (D-106 item1). At most `budgetMs` a run; what is left waits
//   for the next hour. A run cut off - a process gone, the budget spent -
//   leaves nothing half-said: an operation marked purged with rows left is
//   still due, and the next run takes the rest.

import {JOURNAL_KEPT_DAYS, OPERATION_KINDS} from '../db/tenant.js';

// Rows a statement takes.
export const CLEANUP_PORTION = 1000;
// The pause between two statements.
export const CLEANUP_PAUSE_MS = 20;
// The longest run.
export const CLEANUP_BUDGET_MS = 20_000;
// Batches looked at a query.
const DUE_PAGE = 50;

// What the run did: {batches, purged, deleted, kept, rows, reserves,
// discrepancies, events, openEvents, done, ms} - `done` when nothing due was
// left; `reserves` - the settled reserves of points of the edits that went.
export async function cleanJournal({
  ctx,
  keptDays = JOURNAL_KEPT_DAYS,
  portion = CLEANUP_PORTION,
  pauseMs = CLEANUP_PAUSE_MS,
  budgetMs = CLEANUP_BUDGET_MS,
  clock = () => performance.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = ctx.log,
}) {
  const repo = ctx.repo.retention;
  const started = clock();
  const spent = () => clock() - started >= budgetMs;
  const tally = {batches: 0, purged: 0, deleted: 0, kept: 0, rows: 0, reserves: 0, discrepancies: 0, events: 0, openEvents: 0, done: false};

  // Batches, oldest first; the cursor steps over the ones kept.
  let afterId = 0;
  let out = false;
  batches: for (;;) {
    const due = await repo.due({keptDays, afterId, limit: DUE_PAGE});
    if (due.length === 0) break;
    for (const batch of due) {
      if (spent()) {
        out = true;
        break batches;
      }
      afterId = batch.id;
      if (await repo.unresolved(batch.id)) {
        tally.kept += 1;
        continue;
      }
      const operation = OPERATION_KINDS.includes(batch.kind);
      if (operation && !batch.purged && await repo.markPurged(batch.id)) tally.purged += 1;
      // An edit of a cell's own reserve of points goes with it (stage 7, step
      // 3; R-96) - its id, read before its rows go.
      const edits = operation ? [] : (await ctx.repo.changes.byBatch(batch.id)).map((change) => Number(change.id));
      for (;;) {
        const removed = await repo.deleteRows(batch.id, {limit: portion});
        tally.rows += removed;
        if (removed < portion) break;
        await sleep(pauseMs);
        if (spent()) {
          out = true;
          break batches;
        }
      }
      if (!operation && await repo.deleteBatch(batch.id)) {
        tally.deleted += 1;
        tally.reserves += await ctx.points.forgetSettled({kind: 'edit', ids: edits});
      }
      tally.batches += 1;
      await sleep(pauseMs);
    }
  }

  // Then the reports and their notices, after the same term.
  while (!out) {
    const removed = await repo.deleteDiscrepancies({keptDays, limit: portion});
    tally.discrepancies += removed;
    if (removed < portion) break;
    await sleep(pauseMs);
    if (spent()) out = true;
  }
  while (!out) {
    const {removed, open} = await repo.deleteEvents({keptDays, limit: portion});
    tally.events += removed;
    tally.openEvents += open;
    if (removed < portion) break;
    await sleep(pauseMs);
    if (spent()) out = true;
  }

  tally.done = !out;
  tally.ms = Math.round(clock() - started);
  if (tally.batches + tally.discrepancies + tally.events > 0) log?.info('Journal cleaned', tally);
  if (tally.openEvents > 0) log?.warn('Open events older than the journal removed with it', {openEvents: tally.openEvents});
  if (!tally.done) log?.info('Journal cleanup goes on next hour', {keptDays, budgetMs});
  return tally;
}
