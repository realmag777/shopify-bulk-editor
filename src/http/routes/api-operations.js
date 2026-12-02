// /api/operations - the preview and the confirmation of a mass operation
// (stage 5, step 2; D-093, D-095). Every route is a use of the tool
// catalog.bulk.edit: the preview and reading a draft at read, the
// confirmation at read+write (tests/tool-routes.test.js).
//
// POST /preview                  - {field, action, params, selection}: freezes the
//                                  selection into the author's draft, answers its
//                                  totals, the time it would take and the warning
//                                  before an operation (D-071 item6)
// GET  /drafts/:id               - the draft's heading and totals
// GET  /drafts/:id/items         - one page of its items, of one outcome or all
// POST /drafts/:id/confirm       - {count}: the number of products that change must
//                                  match; the operation joins the queue (step 3)
//
// The operations themselves (stage 5, step 3; D-097, D-098) - for every staff
// member of the shop who may read a tool of the catalogue (Q-053), not their
// authors only; a stop and "Continue the queue" at the write level of the
// operation's own tool (stage 6, step 3):
// GET  /active                   - {currency, operations, finished, held}: queued
//                                  and running, the running one first, the latest
//                                  over that this person has not closed, and the
//                                  ones holding the queue with discrepancies
// POST /queue/continue           - "Continue the queue" on an operation's row,
//                                  {operationId}: that operation's hold released,
//                                  no other; the queue moves on once none is left
//                                  (D-071 item5, D-110); at read+write, as a stop
// GET  /                         - the history, newest first, a page at a time
// GET  /:id                      - one operation
// GET  /:id/items                - its rows by what they came to, a page at a time
// GET  /:id/discrepancies        - its discrepancies with changes made outside
//                                  Mintwort, a page at a time (stage 5, step 5)
// POST /:id/stop                 - stop it, or take it out of the queue; the
//                                  tool's write level, as the confirmation (from
//                                  stage 6 a right of its own, D-098 item3)
// POST /:id/close                - the finished one off this person's bar
//
// The rollback of an operation (stage 5, step 6; D-101 item5, D-102) - uses of
// the tool catalog.bulk.rollback, free: the preview and its draft at read, the
// confirmation at read+write. A rollback is an operation itself - the same
// queue, bar, stop, details and history (core/operations/rollback.js):
// POST /:id/rollback             - the preview of rolling back operation :id,
//                                  frozen into the person's rollback draft: what
//                                  returns - whatever changed after it (D-127) -
//                                  and what is already as it was
// GET  /rollback/drafts/:id      - the draft's heading and totals
// GET  /rollback/drafts/:id/items - one page of its items
// POST /rollback/drafts/:id/confirm - {count}: the number of products that
//                                  return must match; the rollback joins the
//                                  queue, and the queue the operation held with
//                                  its discrepancies is released for it
// An operation not over, one that wrote nothing, and a rollback - which is not
// rolled back in turn (D-102 item1) - are refused.
//
// A draft is its author's: another person's is answered as not found. The
// preview goes through the same checks as a typed value (preview.js) and
// writes the draft a portion at a time - no limit on the selection, and no
// selection held in memory (D-095). What a refusal says is a word, never a
// value from the request (D-037).
//
// An operation that starts here - confirmed with none running, or the next
// one after a stop - gets the shop's write job queued, which writes it a
// portion at a time (stage 5, step 4; workers/write.js). A job not queued is
// the write sweep's to queue within a minute.

import express from 'express';

import {buildFieldRegistry} from '../../core/fields/registry.js';
import {CORE_TOOLS} from '../../core/tools/registry.js';
import {checkAction} from '../../core/operations/bulk-ops.js';
import {openSelection} from '../../core/operations/selection.js';
import {estimateTime} from '../../core/operations/preview.js';
import {previewRows, draftSelection, buildBulkDraft, buildRollbackDraft, enqueuePreview, PREVIEW_STUCK_SECONDS} from '../../core/operations/build.js';
import {getQueue, QUEUE_PREVIEW} from '../../core/queue.js';
import {readBudget} from '../../core/operations/budget.js';
import {dispatch, stopOperation, operationView} from '../../core/operations/queue.js';
import {buildToolRegistry, forgetShopAvailability, toolPrice} from '../../core/tools/registry.js';
import {billingEnabled} from '../../core/points/business.js';
import {checkPlanQuietly} from '../../core/points/plan-check.js';
import {dbDateTime, OPERATION_KIND, OPERATION_OVER, JOURNAL_KEPT_DAYS} from '../../core/db/tenant.js';
import {spendable} from '../../core/db/points.js';
import {getProducerClient} from '../../core/redis.js';
import {enqueueWrite, writesPaused} from '../../workers/write.js';
import {AccessDeniedError} from '../../core/access/check.js';
import {isRefused} from '../../core/access/people.js';
import {requireTool, requireCatalogTool, requireOperationTool, checkRequest, rightsFor, refusal} from '../middleware/access.js';

export const ITEMS_PER_PAGE_DEFAULT = 50;
export const ITEMS_PER_PAGE_MAX = 100;
export const HISTORY_PER_PAGE_DEFAULT = 20;
export const HISTORY_PER_PAGE_MAX = 100;
// A rollback's preview has the same outcomes (D-127; core/operations/rollback.js).
const OUTCOMES = new Set(['change', 'same', 'invalid']);
const ITEM_STATUSES = new Set(['applied', 'waiting', 'conflict', 'failed', 'cancelled', 'replaced']);
const ID = /^[1-9]\d{0,19}$/;
// When the last operation a person closed on their bar ended - DATETIME text
// of the database's clock: every one that ended by then is closed for them
// (D-097 item7). By the end, not by the number (29.09, N3): closing one taken
// out of the queue would have closed, by its higher number, the running one
// ahead of it that ended later. The earlier `operations.closed_through` held
// a number and is no longer read.
export const CLOSED_PREF = 'operations.closed_until';
const DATETIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?$/;
const closedUntilOf = async (ctx, user) => {
  const value = await ctx.repo.prefs.get(user, CLOSED_PREF, null);
  return typeof value === 'string' && DATETIME.test(value) ? value : null;
};
// A finished operation stays on the bar this long, unless closed before.
export const FINISHED_ON_BAR_HOURS = 24;
// How far back the warning before an operation looks for discrepancies after
// the write (D-071 item6).
export const WARNING_DAYS = 30;

function pageNumber(value, fallback, max) {
  if (value === undefined || value === '') return fallback;
  if (typeof value !== 'string' || !/^\d{1,9}$/.test(value)) return null;
  const number = Number(value);
  return number >= 1 && number <= max ? number : null;
}

const iso = (value) => (value instanceof Date ? value.toISOString() : value ?? null);

export function draftView(draft) {
  // The checked rows' ids stay in the draft for its job (D-128): not sent
  // back, on every poll, to the page that sent them.
  const {ids, ...selection} = draft.selection ?? {};
  return {
    id: String(draft.id),
    tool: draft.tool_id,
    field: draft.field,
    action: draft.action,
    params: draft.params,
    selection,
    status: draft.status,
    createdAt: iso(draft.created_at),
    expiresAt: iso(draft.expires_at),
    expired: draft.expired,
    // A build in the background (D-128): products done of the job's own
    // count; `stuck` - it has not moved for PREVIEW_STUCK_SECONDS by the
    // database's clock (R-258); `failure` - why a failed one gave up.
    progress: draft.status === 'ready' ? null : {
      done: Number(draft.progress_products ?? 0),
      total: draft.progress_total === null || draft.progress_total === undefined ? null : Number(draft.progress_total),
      stuck: draft.status === 'building' && Number(draft.idle_seconds ?? 0) >= PREVIEW_STUCK_SECONDS,
    },
    failure: draft.failure ?? null,
    totals: {
      products: Number(draft.products),
      productsChanging: Number(draft.products_changing),
      productsUnchanged: Number(draft.products) - Number(draft.products_changing),
      // Of the products, those gone from the shop (D-114; tenant.js, drafts.byId).
      productsGone: Number(draft.products_gone ?? 0),
      items: Number(draft.items),
      change: Number(draft.items_change),
      same: Number(draft.items_same),
      invalid: Number(draft.items_invalid),
      reasons: draft.reasons ?? {},
      // Stage 9, step 2b: values written but noted - a compare-at price not
      // above the price (`at_or_below_price`).
      notes: draft.notes ?? {},
    },
  };
}

// A discrepancy as the report shows it (D-071 item5): the product by its title,
// SKU and id, the field, ours and theirs, and when theirs came. After our write
// that is Shopify's moment of the change, and the minutes since our write -
// Shopify's clock on both sides (D-050); before it, the moment it was found.
// `source` - 'before' or 'after' (tenant.js, DISCREPANCY_COUNT_OF: one rule).
const DISCREPANCY_SOURCES = Object.freeze({before_write: 'before', after_write: 'after'});
export function discrepancyView(row) {
  const after = row.source === 'after_write';
  const minutesAfter = after && row.written_at && row.shopify_updated_at
    ? Math.max(0, Math.round((row.shopify_updated_at.getTime() - row.written_at.getTime()) / 60_000))
    : null;
  return {
    id: String(row.id),
    productId: String(row.product_id),
    variantId: row.variant_id === null ? null : String(row.variant_id),
    productTitle: row.product_title ?? null,
    variantTitle: row.variant_title ?? null,
    sku: row.variant_sku ?? null,
    field: row.field,
    ours: row.our_value,
    theirs: row.their_value,
    source: DISCREPANCY_SOURCES[row.source] ?? 'after',
    changedAt: iso(after ? row.shopify_updated_at : row.detected_at),
    minutesAfter,
  };
}

// Why an operation may not be rolled back, or null (stage 5, step 6): it has
// to be a bulk_edit of a tool the registry says the journal undoes - never a
// rollback, whose tool is not reversible (D-102 item1) - over, and to have
// written something.
export function rollbackRefusal(registry, row) {
  if (row.kind !== OPERATION_KIND || registry.get(row.tool_id)?.reversible !== 'journal') return 'not_reversible';
  // Older than the journal's term: its rows are gone, and with them what a
  // rollback goes by (D-107).
  if (row.purged_at) return 'purged';
  if (!OPERATION_OVER.includes(row.status)) return 'not_over';
  if (Number(row.products_applied ?? 0) === 0) return 'nothing_written';
  return null;
}

function itemView(row) {
  return {
    seq: Number(row.seq),
    productId: String(row.product_id),
    variantId: row.variant_id === null ? null : String(row.variant_id),
    productTitle: row.product_title ?? null,
    variantTitle: row.variant_title ?? null,
    outcome: row.outcome,
    oldValue: row.old_value,
    newValue: row.new_value,
    reason: row.reason ?? null,
    extension: row.extension ?? null,
  };
}

// `registerPerson` (stage 6, step 2) - the person of a confirmation exchanged
// for anew before the operation starts (core/access/people.js,
// personRegistrar); server.js hands it in. Without it - in tests - nobody is.
// `planCheck` (stage 7, step 4b) - the direct check of the shop's plan before
// the confirmation of an operation; without it - the last copy.
export function apiOperationsRouter({config, hooks = null, log, redis = null, locks = null, enqueue = enqueueWrite, registerPerson = null, planCheck = null, previewQueue = null}) {
  const router = express.Router();
  // A large preview goes to the queue `preview` (D-128): over this many rows.
  const inlineMaxRows = config.queues?.previewInlineMaxRows ?? 20_000;
  // The draft queued for its job; the job not queued in time - the draft
  // fails, and the answer says so (503), not a page waiting for nothing.
  async function queueBuild(ctx, draftId) {
    try {
      await enqueuePreview(previewQueue ?? getQueue(config, QUEUE_PREVIEW), {shopId: ctx.shop.id, draftId});
      return true;
    } catch (error) {
      log.error('Preview could not be queued', {shopId: ctx.shop.id, draftId, error});
      await ctx.repo.drafts.fail(draftId, 'not_queued').catch(() => {});
      return false;
    }
  }
  // The answer of a draft being built: the draft alone - no estimate, no
  // points, on every poll (R-260).
  const buildingAnswer = async (ctx, draftId) => ({draft: draftView(await ctx.repo.drafts.byId(draftId))});
  const guard = {config, hooks, log};
  const reading = requireTool(CORE_TOOLS.BULK_EDIT, 'read', guard);
  // The plan asked of Shopify before a mass operation (stage 7, step 4b): by
  // the guard when the copy refuses it - a shop just moved up - otherwise in
  // the confirmation, before its second check of access (confirmDraft).
  const askPlan = async (req) => {
    await checkPlanQuietly(planCheck, req.ctx, {via: 'confirm', priority: 'high'});
    forgetShopAvailability(req.ctx);
    req.planChecked = true;
  };
  const confirming = requireTool(CORE_TOOLS.BULK_EDIT, 'read+write', {...guard, onPlanRefusal: planCheck ? askPlan : null});
  const rollbackReading = requireTool(CORE_TOOLS.BULK_ROLLBACK, 'read', guard);
  const rollbackConfirming = requireTool(CORE_TOOLS.BULK_ROLLBACK, 'read+write', guard);
  // The bar, the details and the history: whoever may read a tool of the
  // catalogue (Q-053). A stop and "Continue the queue": the operation's own
  // tool at read+write (plan of stage 6, the table of tools), by the rights of
  // people only (stage 7, step 5; R-69): neither writes nor spends, and an
  // operation of a tool gone from the plan must not hold the shop's queue.
  const watching = requireCatalogTool('read', guard);
  const stopping = requireOperationTool('read+write', {from: 'params', plan: false, ...guard});
  const continuing = requireOperationTool('read+write', {from: 'body', plan: false, ...guard});
  const budgetStore = () => redis ?? getProducerClient(config);
  // The lock of an operation's start (core/operations/queue.js): the shared client
  // unless a test hands its own.
  const lockStore = () => locks ?? getProducerClient(config);

  async function estimateFor(ctx, products) {
    let budget = null;
    try {
      budget = await readBudget(budgetStore(), config, ctx.shop.id);
    } catch (error) {
      // No Redis, no budget: the estimate says it counted Standard's.
      log.warn('Budget not read for the estimate', {shopId: ctx.shop.id, error: error?.message ?? String(error)});
    }
    return estimateTime(products, {restoreRate: budget?.restoreRate ?? null});
  }

  // What an operation comes to in points (stage 7, step 3; foundations §3.3):
  // the tool's price a product (the registry's cost - data, R-85) times the
  // products that change - nothing for a rollback - against what the shop may
  // spend now. Reading is free; the shop's figures are opened if it has none.
  async function pointsFor(ctx, toolId, products) {
    // BILLING - off in the open edition (D-129): the preview says nothing of
    // points, and nothing is short.
    if (!billingEnabled()) return null;
    const tool = (await buildToolRegistry({hooks, ctx, log})).get(toolId);
    const needed = (tool?.cost.points ?? 0) * products;
    const {points} = await ctx.points.ensure();
    const available = spendable(points);
    return {needed, available, enough: available >= needed};
  }

  async function restoreRateOf(ctx) {
    try {
      return (await readBudget(budgetStore(), config, ctx.shop.id))?.restoreRate ?? null;
    } catch {
      return null;
    }
  }

  // Operations as the page sees them: the tool's title from the registry, the
  // counts of the rows for one queued or running, its place in the queue, its
  // discrepancies (one query for all of them), whether it may be rolled back
  // and its latest rollback (stage 5, step 6).
  async function viewsOf(ctx, rows, {positions = false, live = false} = {}) {
    const registry = await buildToolRegistry({hooks, ctx, log});
    const restoreRate = live && rows.length > 0 ? await restoreRateOf(ctx) : null;
    const discrepancies = await ctx.repo.discrepancies.countsOf(rows.map((row) => row.id));
    const rollbacks = await ctx.repo.operations.rollbacksOf(rows.map((row) => row.id));
    // Who started each, and who continued a queue one held (D-116 item1).
    const people = rows.length > 0 ? await ctx.repo.people.byIds(rows.flatMap((row) => [row.actor, row.queue_released_by])) : new Map();
    // A queued one says which operations hold the queue it waits in (D-110).
    const heldBy = rows.some((row) => row.status === 'queued') ? (await ctx.repo.operations.held()).map((operation) => operation.id) : [];
    // A running one held by the pause of writing (development) says so.
    const paused = rows.some((row) => row.status === 'running') ? await writesPaused(config, ctx) : false;
    const views = [];
    for (const [index, row] of rows.entries()) {
      const counts = live || row.status === 'running' ? await ctx.repo.operations.counts(row.id) : null;
      views.push(operationView(row, {
        userId: ctx.userId,
        toolTitle: registry.get(row.tool_id)?.title ?? null,
        counts,
        position: positions ? index + 1 : null,
        restoreRate,
        discrepancies: discrepancies.get(row.id) ?? null,
        reversible: rollbackRefusal(registry, row) === null,
        rolledBack: rollbacks.get(row.id) ?? null,
        heldBy,
        people,
        writesPaused: paused,
      }));
    }
    return views;
  }

  // The warning before an operation (D-071 item6): the page always says that
  // programs syncing prices or stock are better off for its time; `afterWrite`
  // - what other programs did after our operations of the last WARNING_DAYS,
  // or null.
  async function warningFor(ctx) {
    return {days: WARNING_DAYS, afterWrite: await ctx.repo.discrepancies.recent({days: WARNING_DAYS})};
  }

  // The write job of the shop, for an operation that just started. Its failure
  // is logged, not answered: the operation is started all the same.
  async function writeStarted(ctx, started) {
    if (started.length === 0) return;
    try {
      await enqueue(config, {shopId: ctx.shop.id, shopDomain: ctx.shop.domain, batchId: started.at(-1)});
    } catch (error) {
      log.error('Write job not queued for an operation', {shopId: ctx.shop.id, batchId: started.at(-1), error});
    }
  }

  async function moveQueue(ctx) {
    const moved = await dispatch({ctx, redis: lockStore(), config, log: ctx.log ?? log});
    await writeStarted(ctx, moved.started);
    return moved;
  }

  // The author's draft of the tool, or null for any other - not found either
  // way.
  async function ownDraft(ctx, id, toolId = CORE_TOOLS.BULK_EDIT) {
    if (typeof id !== 'string' || !ID.test(id)) return null;
    const draft = await ctx.repo.drafts.byId(id);
    return draft && draft.actor === String(ctx.userId) && draft.tool_id === toolId ? draft : null;
  }

  // The items of a draft, a page at a time, of one outcome or all.
  async function draftItems(req, res, draft, outcomes) {
    const outcome = req.query.outcome === undefined || req.query.outcome === '' ? null : req.query.outcome;
    if (outcome !== null && !outcomes.has(outcome)) return res.status(400).json({error: 'invalid_outcome'});
    const page = pageNumber(req.query.page, 1, 1_000_000);
    const perPage = pageNumber(req.query.perPage, ITEMS_PER_PAGE_DEFAULT, ITEMS_PER_PAGE_MAX);
    if (page === null || perPage === null) return res.status(400).json({error: 'invalid_page'});
    const found = await req.ctx.repo.drafts.items(draft.id, {outcome, page, perPage});
    return res.json({total: found.total, page, perPage, outcome, rows: found.rows.map(itemView)});
  }

  router.post('/preview', reading, async (req, res, next) => {
    try {
      const {ctx} = req;
      const body = req.body !== null && typeof req.body === 'object' ? req.body : {};
      if (!ctx.userId) return res.status(403).json({error: 'forbidden', reason: 'no_person'});

      const registry = await buildFieldRegistry({hooks, ctx, log});
      const field = typeof body.field === 'string' ? registry.get(body.field) : null;
      if (!field || field.ext !== null) return res.status(400).json({error: 'invalid_field'});
      const checked = checkAction(field, body.action, body.params, {currency: ctx.shop.currency ?? null});
      if (!checked.ok) return res.status(400).json({error: 'invalid_action', reason: checked.reason});

      const selection = await openSelection(ctx, body.selection);
      if (selection.error) return res.status(400).json({error: selection.error});

      // Large - in the background (D-128): by the rows it reads (R-256).
      const background = (await previewRows(ctx, field, selection, {cap: inlineMaxRows})) > inlineMaxRows;
      const draftId = await ctx.repo.drafts.start({
        toolId: CORE_TOOLS.BULK_EDIT,
        actor: String(ctx.userId),
        field: field.key,
        action: body.action,
        params: checked.params,
        // The filters with it when there are any (stage 9, step 4); the ids
        // of checked rows for a job to open them again (D-128).
        selection: draftSelection(selection, {withIds: background}),
      });
      if (background) {
        if (!(await queueBuild(ctx, draftId))) return res.status(503).json({error: 'preview_not_queued'});
        return res.status(202).json(await buildingAnswer(ctx, draftId));
      }

      const {finished, totals} = await buildBulkDraft({ctx, hooks, draftId, field, action: body.action, params: checked.params, selection});
      // A newer preview of the same person replaced this draft meanwhile.
      if (!finished) return res.status(409).json({error: 'replaced'});
      const draft = await ctx.repo.drafts.byId(draftId);
      return res.json({
        draft: draftView(draft),
        estimate: await estimateFor(ctx, totals.productsChanging),
        warning: await warningFor(ctx),
        points: await pointsFor(ctx, CORE_TOOLS.BULK_EDIT, totals.productsChanging),
      });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/drafts/:id', reading, async (req, res, next) => {
    try {
      const draft = await ownDraft(req.ctx, req.params.id);
      if (!draft) return res.status(404).json({error: 'not_found'});
      // Still building, or failed (D-128): the draft alone.
      if (draft.status !== 'ready') return res.json({draft: draftView(draft)});
      return res.json({
        draft: draftView(draft),
        estimate: await estimateFor(req.ctx, Number(draft.products_changing)),
        warning: await warningFor(req.ctx),
        points: await pointsFor(req.ctx, CORE_TOOLS.BULK_EDIT, Number(draft.products_changing)),
      });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/drafts/:id/items', reading, async (req, res, next) => {
    try {
      const draft = await ownDraft(req.ctx, req.params.id);
      if (!draft) return res.status(404).json({error: 'not_found'});
      return await draftItems(req, res, draft, OUTCOMES);
    } catch (error) {
      return next(error);
    }
  });

  // A draft confirmed by the number of its products that change: the
  // operation joins the shop's queue (step 3) - one runs at a time, for all
  // its staff (D-098 item2) - unless its products meet those of one queued or
  // running on the same field (D-098 item4). `rollbackOf` - the draft is the
  // rollback of that operation (step 6).
  async function confirmDraft(req, res, draft, {toolId, rollbackOf = null}) {
    if (draft.status !== 'ready') return res.status(409).json({error: 'not_ready'});
    if (draft.expired) return res.status(410).json({error: 'expired'});

    const count = req.body?.count;
    const products = Number(draft.products_changing);
    if (products === 0) return res.status(409).json({error: 'nothing_to_change'});
    if (!Number.isSafeInteger(count) || count !== products) {
      return res.status(422).json({error: 'count_mismatch', products});
    }

    const {ctx} = req;
    // Before every start of a mass operation the person is exchanged for anew
    // (D-115 item3): rights Shopify took away must not start one here. So the
    // check of the guard is asked again with the rights this exchange left.
    // Shopify not available - the rights last saved; Shopify refused - refused,
    // not a failure (D-117 item1).
    // The exchange asks Shopify again what the person may change (D-121), and
    // the check gets the field the operation writes: a person Shopify does not
    // let change prices starts no operation on prices.
    if (registerPerson) {
      try {
        if (isRefused(await registerPerson(req, {force: true}))) req.personRefused = true;
      } catch (error) {
        log.warn('Could not register the person before the operation', {shopId: ctx.shop.id, kind: error?.name ?? null});
      }
    }
    // The shop's plan asked of Shopify before every mass operation (D-124
    // item3; stage 7, step 4b) - here, before the check of access and outside
    // the transaction that queues it, which holds the queue's lock and the
    // shop's points (R-88). Then the plan read for this request is forgotten,
    // so the check below sees the one just written (R-62 d). Once a request:
    // the guard has asked when the old copy refused. A rollback is never
    // asked about: it costs nothing and a plan never refuses it (I-154;
    // R-110). Not answered - the last copy (D-090 item2).
    if (rollbackOf === null && planCheck && !req.planChecked) await askPlan(req);
    try {
      await rightsFor(req, config, {fresh: true});
      await checkRequest(req, toolId, 'read+write', {...guard, field: draft.field});
    } catch (error) {
      if (error instanceof AccessDeniedError) return refusal(res, error);
      throw error;
    }
    // Its points (stage 7, step 3): the registry's price, reserved with the
    // batch in one transaction - not enough, and nothing is made (I-155).
    // BILLING - 0 while off (D-129): nothing reserved, nothing spent.
    const cost = toolPrice((await buildToolRegistry({hooks, ctx, log})).get(toolId));
    const queued = await ctx.repo.operations.enqueue({draftId: draft.id, actor: String(ctx.userId), toolId, rollbackOf, cost});
    if (queued.refused === 'not_found') return res.status(404).json({error: 'not_found'});
    if (queued.refused === 'expired') return res.status(410).json({error: 'expired'});
    if (queued.refused === 'not_enough_points') {
      return res.status(409).json({error: 'not_enough_points', needed: queued.needed, available: queued.available});
    }
    if (queued.refused) return res.status(409).json({error: queued.refused});
    if (queued.overlap) {
      const active = await ctx.repo.operations.active();
      const position = active.findIndex((row) => row.id === queued.overlap.batchId) + 1;
      return res.status(409).json({error: 'overlap', products: queued.overlap.products, position: position || null, field: draft.field});
    }
    // The rollback of an operation that held the queue: released for it, by
    // this person (D-101 item5) - the queue moves on at once.
    if (queued.released) log.info('Operations queue released by a rollback', {batchId: rollbackOf, rollbackId: queued.batchId});

    await moveQueue(ctx);
    const [operation] = await viewsOf(ctx, [await ctx.repo.operations.byId(queued.batchId)], {live: true});
    const active = await ctx.repo.operations.active();
    operation.position = active.findIndex((row) => row.id === queued.batchId) + 1 || null;
    log.info(rollbackOf === null ? 'Operation confirmed' : 'Rollback confirmed', {batchId: queued.batchId, rollbackOf, products, status: operation.status});
    return res.json({confirmed: true, operation, ...(rollbackOf === null ? {} : {released: queued.released})});
  }

  router.post('/drafts/:id/confirm', confirming, async (req, res, next) => {
    try {
      const draft = await ownDraft(req.ctx, req.params.id);
      if (!draft) return res.status(404).json({error: 'not_found'});
      return await confirmDraft(req, res, draft, {toolId: CORE_TOOLS.BULK_EDIT});
    } catch (error) {
      return next(error);
    }
  });

  // ─── The rollback (step 6) ───────────────────────────────────────────────────

  router.post('/:id/rollback', rollbackReading, async (req, res, next) => {
    try {
      const {ctx} = req;
      if (!ctx.userId) return res.status(403).json({error: 'forbidden', reason: 'no_person'});
      const row = await operationOf(ctx, req.params.id);
      if (!row) return res.status(404).json({error: 'not_found'});
      const refusal = rollbackRefusal(await buildToolRegistry({hooks, ctx, log}), row);
      if (refusal) return res.status(409).json({error: refusal, keptDays: JOURNAL_KEPT_DAYS});
      const field = (await buildFieldRegistry({hooks, ctx, log})).get(row.description?.field);
      if (!field) return res.status(409).json({error: 'invalid_field'});

      const draftId = await ctx.repo.drafts.start({
        toolId: CORE_TOOLS.BULK_ROLLBACK,
        actor: String(ctx.userId),
        field: field.key,
        action: 'rollback',
        params: {operationId: String(row.id)},
        selection: {kind: 'operation', operationId: String(row.id)},
      });
      // A large rollback - in the background too (D-128, R-257): by the rows
      // the operation wrote.
      const [operation] = await viewsOf(ctx, [row]);
      if ((await ctx.repo.operations.writtenCount(row.id)).rows > inlineMaxRows) {
        if (!(await queueBuild(ctx, draftId))) return res.status(503).json({error: 'preview_not_queued'});
        return res.status(202).json({...(await buildingAnswer(ctx, draftId)), operation});
      }
      const {finished, totals} = await buildRollbackDraft({ctx, draftId, operation: row, field});
      if (!finished) return res.status(409).json({error: 'replaced'});

      const draft = await ctx.repo.drafts.byId(draftId);
      return res.json({
        draft: draftView(draft),
        operation,
        estimate: await estimateFor(ctx, totals.productsChanging),
        warning: await warningFor(ctx),
        points: await pointsFor(ctx, CORE_TOOLS.BULK_ROLLBACK, totals.productsChanging),
      });
    } catch (error) {
      return next(error);
    }
  });

  // The rollback's draft and the operation it rolls back - gone, the draft is
  // not found either.
  async function ownRollback(ctx, id) {
    const draft = await ownDraft(ctx, id, CORE_TOOLS.BULK_ROLLBACK);
    const row = draft ? await operationOf(ctx, String(draft.params?.operationId ?? '')) : null;
    return draft && row ? {draft, row} : null;
  }

  router.get('/rollback/drafts/:id', rollbackReading, async (req, res, next) => {
    try {
      const found = await ownRollback(req.ctx, req.params.id);
      if (!found) return res.status(404).json({error: 'not_found'});
      const [operation] = await viewsOf(req.ctx, [found.row]);
      // Still building, or failed (D-128): the draft and its operation.
      if (found.draft.status !== 'ready') return res.json({draft: draftView(found.draft), operation});
      return res.json({
        draft: draftView(found.draft),
        operation,
        estimate: await estimateFor(req.ctx, Number(found.draft.products_changing)),
        warning: await warningFor(req.ctx),
        points: await pointsFor(req.ctx, CORE_TOOLS.BULK_ROLLBACK, Number(found.draft.products_changing)),
      });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/rollback/drafts/:id/items', rollbackReading, async (req, res, next) => {
    try {
      const draft = await ownDraft(req.ctx, req.params.id, CORE_TOOLS.BULK_ROLLBACK);
      if (!draft) return res.status(404).json({error: 'not_found'});
      return await draftItems(req, res, draft, OUTCOMES);
    } catch (error) {
      return next(error);
    }
  });

  router.post('/rollback/drafts/:id/confirm', rollbackConfirming, async (req, res, next) => {
    try {
      const {ctx} = req;
      const found = await ownRollback(ctx, req.params.id);
      if (!found) return res.status(404).json({error: 'not_found'});
      const refusal = rollbackRefusal(await buildToolRegistry({hooks, ctx, log}), found.row);
      if (refusal) return res.status(409).json({error: refusal, keptDays: JOURNAL_KEPT_DAYS});
      return await confirmDraft(req, res, found.draft, {toolId: CORE_TOOLS.BULK_ROLLBACK, rollbackOf: found.row.id});
    } catch (error) {
      return next(error);
    }
  });

  // ─── The operations (step 3) ─────────────────────────────────────────────────

  router.get('/active', watching, async (req, res, next) => {
    try {
      const {ctx} = req;
      const operations = await viewsOf(ctx, await ctx.repo.operations.active(), {positions: true, live: true});
      const closedUntil = await closedUntilOf(ctx, String(ctx.userId ?? ''));
      const over = await ctx.repo.operations.latestOver({closedUntil, withinHours: FINISHED_ON_BAR_HOURS});
      const [finished = null] = over ? await viewsOf(ctx, [over], {live: true}) : [];
      // Every staff member sees who holds the queue until someone continues it,
      // whatever they closed on their bar (D-071 item5).
      const held = await viewsOf(ctx, await ctx.repo.operations.held());
      return res.json({currency: ctx.shop.currency ?? null, operations, finished, held});
    } catch (error) {
      return next(error);
    }
  });

  // "Continue the queue" on an operation's row: its hold, and no other
  // (D-110). The queue goes on once no hold is left; the answer says which
  // still hold it.
  router.post('/queue/continue', continuing, async (req, res, next) => {
    try {
      const {ctx} = req;
      if (!ctx.userId) return res.status(403).json({error: 'forbidden', reason: 'no_person'});
      // The guard found it: the operation of operationId (requireOperationTool).
      const row = req.operation;
      const released = await ctx.repo.operations.releaseHold(row.id, String(ctx.userId));
      if (released === 0) return res.status(409).json({error: 'not_held'});
      const moved = await moveQueue(ctx);
      const held = (await ctx.repo.operations.held()).map((operation) => String(operation.id));
      log.info('Operations queue continued', {batchId: row.id, held, started: moved.started});
      return res.json({released, held, started: moved.started.map(String)});
    } catch (error) {
      return next(error);
    }
  });

  router.get('/', watching, async (req, res, next) => {
    try {
      const page = pageNumber(req.query.page, 1, 1_000_000);
      const perPage = pageNumber(req.query.perPage, HISTORY_PER_PAGE_DEFAULT, HISTORY_PER_PAGE_MAX);
      if (page === null || perPage === null) return res.status(400).json({error: 'invalid_page'});
      const found = await req.ctx.repo.operations.history({page, perPage});
      return res.json({total: found.total, page, perPage, currency: req.ctx.shop.currency ?? null, keptDays: JOURNAL_KEPT_DAYS, rows: await viewsOf(req.ctx, found.rows)});
    } catch (error) {
      return next(error);
    }
  });

  async function operationOf(ctx, id) {
    if (typeof id !== 'string' || !ID.test(id)) return null;
    return ctx.repo.operations.byId(id);
  }

  router.get('/:id', watching, async (req, res, next) => {
    try {
      const row = await operationOf(req.ctx, req.params.id);
      if (!row) return res.status(404).json({error: 'not_found'});
      const [operation] = await viewsOf(req.ctx, [row], {live: true});
      return res.json({currency: req.ctx.shop.currency ?? null, keptDays: JOURNAL_KEPT_DAYS, operation});
    } catch (error) {
      return next(error);
    }
  });

  router.get('/:id/items', watching, async (req, res, next) => {
    try {
      const row = await operationOf(req.ctx, req.params.id);
      if (!row) return res.status(404).json({error: 'not_found'});
      const status = req.query.status === undefined || req.query.status === '' ? null : req.query.status;
      if (status !== null && !ITEM_STATUSES.has(status)) return res.status(400).json({error: 'invalid_status'});
      const page = pageNumber(req.query.page, 1, 1_000_000);
      const perPage = pageNumber(req.query.perPage, ITEMS_PER_PAGE_DEFAULT, ITEMS_PER_PAGE_MAX);
      if (page === null || perPage === null) return res.status(400).json({error: 'invalid_page'});
      const found = await req.ctx.repo.operations.items(row.id, {status, page, perPage});
      return res.json({
        total: found.total,
        page,
        perPage,
        status,
        rows: found.rows.map((item) => ({
          id: String(item.id),
          productId: String(item.product_id),
          variantId: item.entity === 'variant' ? String(item.entity_id) : null,
          productTitle: item.product_title ?? null,
          variantTitle: item.variant_title ?? null,
          oldValue: item.old_value,
          newValue: item.new_value,
          status: item.item_status,
          remoteValue: item.remote_value_at_conflict ?? null,
          error: item.item_status === 'failed' ? item.error ?? null : null,
        })),
      });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/:id/discrepancies', watching, async (req, res, next) => {
    try {
      const row = await operationOf(req.ctx, req.params.id);
      if (!row) return res.status(404).json({error: 'not_found'});
      const page = pageNumber(req.query.page, 1, 1_000_000);
      const perPage = pageNumber(req.query.perPage, ITEMS_PER_PAGE_DEFAULT, ITEMS_PER_PAGE_MAX);
      if (page === null || perPage === null) return res.status(400).json({error: 'invalid_page'});
      const found = await req.ctx.repo.discrepancies.ofOperation(row.id, {page, perPage});
      return res.json({total: found.total, page, perPage, rows: found.rows.map(discrepancyView)});
    } catch (error) {
      return next(error);
    }
  });

  router.post('/:id/stop', stopping, async (req, res, next) => {
    try {
      const {ctx} = req;
      if (!ctx.userId) return res.status(403).json({error: 'forbidden', reason: 'no_person'});
      // The guard found it (requireOperationTool).
      const row = req.operation;
      const stopped = await stopOperation({ctx, redis: lockStore(), config, log: ctx.log ?? log, batchId: row.id, actor: String(ctx.userId ?? '')});
      if (!stopped) return res.status(409).json({error: 'not_active'});
      await writeStarted(ctx, stopped.started);
      const [operation] = await viewsOf(ctx, [await ctx.repo.operations.byId(row.id)], {live: true});
      return res.json({stopped: stopped.stopped, operation});
    } catch (error) {
      return next(error);
    }
  });

  router.post('/:id/close', watching, async (req, res, next) => {
    try {
      const {ctx} = req;
      if (!ctx.userId) return res.status(403).json({error: 'forbidden', reason: 'no_person'});
      const row = await operationOf(ctx, req.params.id);
      if (!row) return res.status(404).json({error: 'not_found'});
      if (!['done', 'done_with_errors', 'cancelled'].includes(row.status)) return res.status(409).json({error: 'not_over'});
      const user = String(ctx.userId ?? '');
      const closed = await closedUntilOf(ctx, user);
      const ended = dbDateTime(new Date(row.finished_at));
      if (closed === null || ended > closed) await ctx.repo.prefs.set(user, CLOSED_PREF, ended);
      return res.json({closed: true});
    } catch (error) {
      return next(error);
    }
  });

  return router;
}
