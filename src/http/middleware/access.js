// Guards a route with the one check of access (core/access/check.js): the
// route is a use of a tool at a level, and the subject - the person of the
// session token - must be allowed it. Mounted after the session middleware,
// which puts the shop's context on req.ctx.
//
// Every route under /api goes through one of these guards, or is listed in
// tests/tool-routes.test.js with the reason it needs none (D-090, item 9;
// stage 6, step 3).
//
// The rights of the person (core/access/rights.js) are read once a request,
// whatever guards and checks it passes, and kept on req.rights.
//
// A core tool is resolved when the route is mounted: one that does not exist
// is a typo that must stop the process, not surface as a 403 later. A refusal
// answers 403 {error: 'forbidden', reason}; the reason is the check's code,
// never the request.

import {buildToolRegistry, loadCoreTools, ACCESS_LEVELS} from '../../core/tools/registry.js';
import {checkAccess, subjectOf, AccessDeniedError, ALL_TOOLS} from '../../core/access/check.js';
import {rightsOf, isCatalogTool} from '../../core/access/rights.js';

const OPERATION_ID = /^[1-9]\d{0,19}$/;

// The rights of the request's person. `fresh` - read again: the person was
// exchanged anew within this request (the confirmation of an operation).
// `req.personRefused` - Shopify refused the person's exchange in this request
// or within the minute (session.js; D-117 item 1): refused, whatever was saved.
export async function rightsFor(req, config, {fresh = false} = {}) {
  if (fresh || !req.rights) {
    const rights = await rightsOf(req.ctx, subjectOf(req.ctx), config);
    req.rights = req.personRefused && !rights.open ? Object.freeze({...rights, refused: true}) : rights;
  }
  return req.rights;
}

// The one check for the request's person: {tool, level, subject}, or
// AccessDeniedError. `field` - the field the request writes, when it writes
// one (D-121): capped by what Shopify lets the person change. `plan: false` -
// the rights of people only (checkAccess; R-69).
export async function checkRequest(req, toolId, level, {config = null, hooks = null, log = null, check = checkAccess, field = null, plan = true} = {}) {
  const registry = toolId === ALL_TOOLS ? null : await buildToolRegistry({hooks, ctx: req.ctx, log});
  return check({registry, toolId, level, subject: subjectOf(req.ctx), rights: await rightsFor(req, config), field, plan});
}

// Whether the request's person may use the tool at the level - for what a
// route shows over its own tool's: the table's edits are catalog.edit.inline
// at read (plan of stage 6, the table of tools).
export async function mayUse(req, toolId, level, options = {}) {
  try {
    await checkRequest(req, toolId, level, options);
    return true;
  } catch (error) {
    if (error instanceof AccessDeniedError) return false;
    throw error;
  }
}

export function refusal(res, error) {
  return res.status(403).json({error: 'forbidden', reason: error.code});
}

// The router of /api/system is mounted for a shop not installed yet as well;
// a guarded route needs one, and says so as the rest of /api does.
function noShop(req, res) {
  if (req.ctx) return false;
  res.status(409).json({error: 'shop_not_ready'});
  return true;
}

function assertLevel(level, who) {
  if (!ACCESS_LEVELS.includes(level)) {
    throw new Error(`${who}: "${level}" is not a level (${ACCESS_LEVELS.join(', ')})`);
  }
}

// `check` is the one check of access; tests hand in one that refuses.
// `onPlanRefusal` (stage 7, step 4b; R-62 d) - for a route that asks the
// shop's plan of Shopify anyway (the confirmation of a mass operation): when
// the copy's plan does not have the tool (`not_in_plan`), it is asked once,
// here, and the check made again - a shop that has just moved up is not
// refused by a copy older than its new plan. A refusal by people's rights asks
// nothing: their rights are not the plan's.
export function requireTool(toolId, level, {config = null, hooks = null, log = null, check = checkAccess, onPlanRefusal = null} = {}) {
  if (toolId !== ALL_TOOLS && !loadCoreTools().some((tool) => tool.id === toolId)) {
    throw new Error(`requireTool: "${toolId}" is not a core tool`);
  }
  assertLevel(level, 'requireTool');

  async function toolAccess(req, res, next) {
    try {
      if (noShop(req, res)) return undefined;
      try {
        req.access = await checkRequest(req, toolId, level, {config, hooks, log, check});
      } catch (error) {
        if (!(error instanceof AccessDeniedError) || error.code !== 'not_in_plan' || !onPlanRefusal) throw error;
        await onPlanRefusal(req);
        req.access = await checkRequest(req, toolId, level, {config, hooks, log, check});
      }
      return next();
    } catch (error) {
      if (error instanceof AccessDeniedError) return refusal(res, error);
      return next(error);
    }
  }
  toolAccess.requiresTool = Object.freeze({toolId, level});
  return toolAccess;
}

// Any tool of the catalogue at `level` (Q-053): the bar and the history are
// for whoever may read one of them. The refusal is the first tool's - the
// same for every tool when the person was never registered.
export function requireCatalogTool(level, {config = null, hooks = null, log = null, check = checkAccess} = {}) {
  assertLevel(level, 'requireCatalogTool');

  async function catalogAccess(req, res, next) {
    try {
      if (noShop(req, res)) return undefined;
      const registry = await buildToolRegistry({hooks, ctx: req.ctx, log});
      const rights = await rightsFor(req, config);
      const subject = subjectOf(req.ctx);
      let first = null;
      for (const tool of registry.list().filter(isCatalogTool)) {
        try {
          req.access = await check({registry, toolId: tool.id, level, subject, rights});
          return next();
        } catch (error) {
          if (!(error instanceof AccessDeniedError)) throw error;
          first ??= error;
        }
      }
      return refusal(res, first ?? new AccessDeniedError('no_right', 'No tool of the catalogue', {level}));
    } catch (error) {
      return next(error);
    }
  }
  catalogAccess.requiresTool = Object.freeze({toolId: 'catalog.*', level});
  return catalogAccess;
}

// The tool of the operation the request names, at `level` (plan of stage 6,
// the table of tools): Stop and "Continue the queue" are the write level of
// the operation's own tool - an edit's catalog.bulk.edit, a rollback's
// catalog.bulk.rollback. `from` - where the id is: 'params' (:id - not one of
// ours is 404, as before) or 'body' (operationId - one that is not a number
// is 400 invalid_request, as before). The operation is left on req.operation.
// `plan: false` - by the rights of people only (stage 7, step 5; R-69): a stop
// and "Continue the queue" write nothing and spend nothing.
export function requireOperationTool(level, {from = 'params', config = null, hooks = null, log = null, check = checkAccess, plan = true} = {}) {
  assertLevel(level, 'requireOperationTool');

  async function operationAccess(req, res, next) {
    try {
      if (noShop(req, res)) return undefined;
      const given = from === 'body' ? req.body?.operationId : req.params?.id;
      const id = typeof given === 'number' ? String(given) : given;
      if (typeof id !== 'string' || !OPERATION_ID.test(id)) {
        return from === 'body'
          ? res.status(400).json({error: 'invalid_request'})
          : res.status(404).json({error: 'not_found'});
      }
      const operation = await req.ctx.repo.operations.byId(id);
      if (!operation) return res.status(404).json({error: 'not_found'});
      req.operation = operation;
      req.access = await checkRequest(req, operation.tool_id, level, {config, hooks, log, check, plan});
      return next();
    } catch (error) {
      if (error instanceof AccessDeniedError) return refusal(res, error);
      return next(error);
    }
  }
  operationAccess.requiresTool = Object.freeze(plan ? {toolId: '(operation)', level} : {toolId: '(operation)', level, plan: false});
  return operationAccess;
}
