// POST /api/changes              - an inline edit (stage 3)
// GET  /api/changes/status?ids=  - where edits stand, for the page's poll
// POST /api/changes/:id/resolve  - the ways out of a conflict or a failure
//
// An edit goes the way ARCHITECTURE section 8 lays it out:
// 1. the field is checked against the registry: it exists, belongs to the
//    entity and is editable. At stage 3 only a core field: an extension's field
//    has no way to Shopify yet (no write block in the connector's map);
// 2. the value against the field's rules (core/fields/validate.js);
// 3. the `change.value` filter - an extension may change the value or refuse
//    it, before anything is saved, so the staff member sees the value that
//    will be written. What comes back is held to the field's rules again;
// 4. the journal records the edit (core/changes/journal.js);
// 5. its batch goes to the write queue. The answer does not wait for Shopify.
//
// The body is {entity, entityId, field, oldValue, newValue}. The product an
// edit belongs to is taken from the mirror, not from the page.
//
// Answers: 201 with the edit; 400 for a request outside the rules; 404 for
// something the mirror or the journal does not hold; 409 for a change that
// cannot be resolved that way; 422 when an extension refuses the value, with
// the extension's own text. No answer repeats the request (D-037).

import express from 'express';

import {buildFieldRegistry, ENTITIES} from '../../core/fields/registry.js';
import {validateFieldValue, isSeenValue} from '../../core/fields/validate.js';
import {HookError} from '../../core/hooks.js';
import {createInlineEdit, overwriteConflict, retryFailed} from '../../core/changes/journal.js';
import {NotInMirrorError, ChangeStateError} from '../../core/db/tenant.js';
import {NotEnoughPointsError} from '../../core/db/points.js';
import {CORE_TOOLS, forgetShopAvailability} from '../../core/tools/registry.js';
import {getBusinessConfig} from '../../core/points/business.js';
import {checkPlanQuietly} from '../../core/points/plan-check.js';
import {AccessDeniedError} from '../../core/access/check.js';
import {requireTool, checkRequest} from '../middleware/access.js';
import {enqueueWrite} from '../../workers/write.js';

// Edits one poll may ask about.
export const STATUS_IDS_MAX = 100;

// An edit the shop has not the points for (stage 7, step 3; D-124 item 5): the
// edit of a cell costs its tool's price, reserved with the edit - nothing was
// made. The way out of a rollback's conflict is free and never meets this.
const notEnough = (res, error) => res.status(409).json({error: 'not_enough_points', needed: error.needed, available: error.available});

// The ways out of an edit that ended without reaching Shopify, and the status
// each one is for (ARCHITECTURE, section 8; I-087, I-088).
export const RESOLVE_ACTIONS = Object.freeze({
  take_shopify: 'conflict',
  overwrite: 'conflict',
  dismiss: 'failed',
  retry: 'failed',
});

// A change as the page sees it - here and in the rows of the product list.
export function changeView(change) {
  return {
    id: change.id,
    status: change.status,
    entity: change.entity,
    entityId: change.entity_id,
    productId: change.product_id,
    field: change.field,
    oldValue: change.old_value,
    newValue: change.new_value,
    afterId: change.after_id,
    replacedBy: change.replaced_by,
    error: change.error ?? null,
    remoteValue: change.remote_value_at_conflict,
  };
}

function positiveId(value) {
  const number = typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

const refuse = (status, body) => ({refused: {status, body}});

// `planCheck` (stage 7, step 4b) - the direct check of the shop's plan, before
// an edit only while plan_check.direct_on_cell_edit is true.
export function apiChangesRouter({config, hooks = null, log, enqueue = enqueueWrite, planCheck = null}) {
  const router = express.Router();

  // Every route here is a use of the tool catalog.edit.inline (D-090, item 9):
  // making or resolving an edit at read+write, reading where edits stand at
  // read. The one check of access decides (core/access/check.js).
  const editing = requireTool(CORE_TOOLS.INLINE_EDIT, 'read+write', {config, hooks, log});
  const reading = requireTool(CORE_TOOLS.INLINE_EDIT, 'read', {config, hooks, log});

  // Steps 1-3 for one value: {field, value} or {refused: {status, body}}.
  async function checkedValue(ctx, {entity, entityId, fieldKey, oldValue, newValue}) {
    const registry = await buildFieldRegistry({hooks, ctx, log});
    const field = registry.get(fieldKey);
    if (!field || field.entity !== entity || field.editable !== true || field.ext !== null) {
      return refuse(400, {error: 'invalid_field'});
    }
    if (!isSeenValue(field, oldValue)) return refuse(400, {error: 'invalid_request'});

    const currency = ctx.shop.currency ?? null;
    const checked = validateFieldValue(field, newValue, {currency});
    if (!checked.ok) return refuse(400, {error: 'invalid_value', reason: checked.reason});

    let value = checked.value;
    if (hooks) {
      try {
        value = await hooks.applyFilters('change.value', value, ctx, {entity, entityId, field: fieldKey, oldValue});
      } catch (error) {
        if (!(error instanceof HookError)) throw error;
        const message = error.cause instanceof Error ? error.cause.message : String(error.cause ?? '');
        return refuse(422, {error: 'refused', extension: error.owner, message});
      }
    }

    // What an extension hands back is held to the same rules as the input.
    const rechecked = validateFieldValue(field, value, {currency});
    if (!rechecked.ok) {
      log.warn('change.value returned a value outside the field rules', {field: fieldKey, reason: rechecked.reason});
      return refuse(422, {error: 'refused', extension: null, reason: rechecked.reason});
    }
    return {field, value: rechecked.value};
  }

  // The cap by field (D-121): the guard checked the tool; this is the field the
  // request writes - what the probe of that field answered for the person.
  // The code of the refusal, or null.
  async function fieldDenied(req, fieldKey) {
    try {
      await checkRequest(req, CORE_TOOLS.INLINE_EDIT, 'read+write', {config, hooks, log, field: fieldKey});
      return null;
    } catch (error) {
      if (error instanceof AccessDeniedError) return error.code;
      throw error;
    }
  }

  // Step 5. The edit is in the journal either way; a batch left without its
  // job is found and queued by the write worker (stage 3, step 3), so a queue
  // that is down is logged and said in the answer, not answered as a failure.
  async function queue(ctx, batchId) {
    try {
      await enqueue(config, {shopId: ctx.shop.id, shopDomain: ctx.shop.domain, batchId});
      return true;
    } catch (error) {
      log.error('Write job not queued', {shopId: ctx.shop.id, batchId, error});
      return false;
    }
  }

  async function created(ctx, res, edit) {
    const queued = await queue(ctx, Number(edit.batch.id));
    res.status(201).json({change: changeView(edit.change), replaced: edit.replaced, queued});
  }

  router.post('/', editing, async (req, res, next) => {
    try {
      const {ctx} = req;
      const body = req.body;
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return res.status(400).json({error: 'invalid_request'});
      }

      const {entity, field: fieldKey, oldValue, newValue} = body;
      const entityId = positiveId(body.entityId);
      if (!ENTITIES.includes(entity) || entityId === null || typeof fieldKey !== 'string' ||
        oldValue === undefined || newValue === undefined) {
        return res.status(400).json({error: 'invalid_request'});
      }
      // The shop's plan asked of Shopify before the edit only when the owner
      // of the service says so (plan_check.direct_on_cell_edit, Q-065; stage
      // 7, step 4b), at the lowest priority: no slot of the limiter - the last
      // copy. Then the plan read by the guard is forgotten, so the check by
      // field below sees the one just written (R-62 d).
      if (planCheck && getBusinessConfig().planCheck.directOnCellEdit) {
        await checkPlanQuietly(planCheck, ctx, {via: 'edit', priority: 'low'});
        forgetShopAvailability(ctx);
      }
      const denied = await fieldDenied(req, fieldKey);
      if (denied) return res.status(403).json({error: 'forbidden', reason: denied});

      // Before the filter, so an extension is never asked about a row that
      // is not there. The journal checks again, under the product's lock.
      const productId = entity === 'product'
        ? ((await ctx.repo.products.exists(entityId)) ? entityId : null)
        : await ctx.repo.variants.productIdOf(entityId);
      if (productId === null) return res.status(404).json({error: 'not_found'});

      const checked = await checkedValue(ctx, {entity, entityId, fieldKey, oldValue, newValue});
      if (checked.refused) return res.status(checked.refused.status).json(checked.refused.body);

      const edit = await createInlineEdit(ctx, {entity, entityId, productId, field: fieldKey, oldValue, newValue: checked.value});
      return await created(ctx, res, edit);
    } catch (error) {
      if (error instanceof NotInMirrorError) return res.status(404).json({error: 'not_found'});
      if (error instanceof NotEnoughPointsError) return notEnough(res, error);
      return next(error);
    }
  });

  router.get('/status', reading, async (req, res, next) => {
    try {
      const raw = typeof req.query.ids === 'string' ? req.query.ids : '';
      const parts = raw.split(',');
      const ids = [...new Set(parts.map(positiveId))];
      if (raw === '' || ids.includes(null) || ids.length > STATUS_IDS_MAX) {
        return res.status(400).json({error: 'invalid_ids'});
      }
      // Ids this shop's journal does not hold are simply not in the answer.
      const changes = await req.ctx.repo.changes.byIds(ids);
      return res.json({changes: changes.map(changeView)});
    } catch (error) {
      return next(error);
    }
  });

  // Two ways out of a conflict (ARCHITECTURE, section 8) and two out of a
  // failure (I-088), each for its own status - anything else is 409:
  // - take_shopify (conflict), dismiss (failed): the change closes as
  //   discarded and Shopify's value stays;
  // - overwrite (conflict), retry (failed): a new edit with the value the
  //   staff member wanted, through the same checks as any edit, and the change
  //   closes, replaced by it. Only while the change is its field's latest. An
  //   overwrite expects what Shopify held at the conflict (journal.js,
  //   overwriteConflict), a retry what the mirror holds now (retryFailed).
  router.post('/:id/resolve', editing, async (req, res, next) => {
    try {
      const {ctx} = req;
      const id = positiveId(req.params.id);
      const action = req.body?.action;
      if (id === null || typeof action !== 'string' || !Object.hasOwn(RESOLVE_ACTIONS, action)) {
        return res.status(400).json({error: 'invalid_request'});
      }

      const change = await ctx.repo.changes.byId(id);
      if (!change) return res.status(404).json({error: 'not_found'});
      if (change.status !== RESOLVE_ACTIONS[action]) return res.status(409).json({error: 'not_resolvable'});

      if (action === 'take_shopify' || action === 'dismiss') {
        if (!(await ctx.repo.changes.discard(id, change.status))) return res.status(409).json({error: 'not_resolvable'});
        return res.json({change: changeView(await ctx.repo.changes.byId(id))});
      }

      const {entity, entity_id: entityId, field: fieldKey} = change;
      // Writing it again: the person must still be let change the field.
      const denied = await fieldDenied(req, fieldKey);
      if (denied) return res.status(403).json({error: 'forbidden', reason: denied});
      let oldValue = change.remote_value_at_conflict;
      if (action === 'retry') {
        // A field's key is its mirror column (core/fields/registry.js).
        const current = await ctx.repo.mirror.fieldValue(entity, entityId, fieldKey);
        if (current === null) return res.status(404).json({error: 'not_found'});
        oldValue = current.value;
      }

      const checked = await checkedValue(ctx, {entity, entityId, fieldKey, oldValue, newValue: change.new_value});
      if (checked.refused) return res.status(checked.refused.status).json(checked.refused.body);

      const edit = action === 'overwrite'
        ? await overwriteConflict(ctx, change, checked.value)
        : await retryFailed(ctx, change, {oldValue, newValue: checked.value});
      return await created(ctx, res, edit);
    } catch (error) {
      if (error instanceof NotInMirrorError) return res.status(404).json({error: 'not_found'});
      if (error instanceof ChangeStateError) return res.status(409).json({error: error.code});
      if (error instanceof NotEnoughPointsError) return notEnough(res, error);
      return next(error);
    }
  });

  return router;
}
