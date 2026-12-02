// GET /api/tools - the shop's tool registry, with what the person of the
// session token may do with each tool.
//
// The panel's entry into the one check of access (D-089, §2.5): whether a
// button is shown working, shown with its plan, or not shown is decided by
// the same function the routes and the workers ask, not by the page. A tool
// the person may not use is still listed - §1.4: an unavailable tool is
// visible - with `access` saying so.
//
// Only what the panel needs of a description: the input and output schemas,
// `writes` and `mcp` stay the registry's business until MCP arrives. `access`
// has every level, false where the tool does not offer it or the person may
// not use it - by the person's rights from stage 6 (core/access/rights.js),
// read once for the whole list. The route needs no tool of its own: it says
// what the person may do, and to anyone what they may not.
//
// `fields` (D-121): each editable field of the registry - whether the person
// may write it, and why not: the cap by field, by what Shopify lets their own
// token change. The page opens a cell, offers a confirmation, by it; the
// routes and the worker check the same way.
//
// Stage 7, step 2 - the shop's plan and lab (§1.4, R-58). `access` keeps its
// meaning - the rights of people: true when the one check refuses nothing, or
// refuses only for the shop's plan or lab. The panel hides a tool by `access`,
// as before, so a tool off the plan stays in the menu. New:
//   - `refusal` - per level, the one check's code, or null;
//   - `lab` - for a tool of the lab, 'on' or 'off'; null for any other;
//   - `plans` - the plans of config/business.json the tool is open on (the
//     lab's tool and the rollback - every plan; whether the lab's is switched
//     on says `lab`);
//   - `plan` - the shop's: {handle, known}.
//
// PUT /api/tools/lab {toolId, enabled} (stage 7, step 5; foundations §1.5
// item 2): the shop switches a tool of the lab on or off - who and when go to
// lab_tool_changes. Whoever manages access does it (access.manage at
// read+write); only a tool of the lab, else 400.

import express from 'express';

import {buildToolRegistry, forgetShopAvailability, labExitPassed, ACCESS_LEVELS, CORE_TOOLS} from '../../core/tools/registry.js';
import {loadCoreFields} from '../../core/fields/registry.js';
import {checkAccess, subjectOf, AccessDeniedError, ALL_TOOLS, SHOP_REFUSALS, onPlan} from '../../core/access/check.js';
import {fieldRefusalOf} from '../../core/access/rights.js';
import {rightsFor, requireTool} from '../middleware/access.js';

// {key: {write, why}} for the editable core fields.
export function fieldsView(rights) {
  const fields = {};
  for (const field of loadCoreFields().filter((one) => one.editable)) {
    const why = rights ? fieldRefusalOf(rights, field.key) : null;
    fields[field.key] = {write: why === null, why};
  }
  return fields;
}

// The plans a tool is open on, by config/business.json and by the rule of the
// check (onPlan): a plan of '*' has every tool, a plan with a list - those it
// names; the rollback and a lab's tool - every plan (whether the lab's is
// switched on says `lab`).
export function plansOf(tool, availability) {
  if (!availability) return [];
  return Object.values(availability.plans)
    .filter((plan) => onPlan(plan, tool))
    .map((plan) => plan.handle);
}

// `now` - the process's clock against a day the registry's author wrote: no
// clock of another process is compared (D-050); a test gives its own.
export function toolView(tool, access, {refusal = null, availability = null, now = Date.now()} = {}) {
  return {
    id: tool.id,
    title: tool.title,
    description: tool.description,
    stage: tool.stage,
    cost: {points: tool.cost.points, unit: tool.cost.unit},
    preview: tool.preview,
    reversible: tool.reversible,
    access,
    refusal,
    lab: tool.stage === 'lab' ? (availability?.lab.has(tool.id) ? 'on' : 'off') : null,
    plans: plansOf(tool, availability),
    // When it leaves the lab, or retires, and its words (stage 8, step 4):
    // the panel's yellow plate (labNotice in public/app/api.js); null - none,
    // or its day gone: the plate does not tell of a day past, the log warns
    // the registry's author instead (R-161 b).
    labNotice: tool.lab && !labExitPassed(tool, {now}) ? {notice: tool.lab.notice, exitsAt: tool.lab.exitsAt, toPlans: [...tool.lab.toPlans]} : null,
  };
}

export function apiToolsRouter({config = null, hooks = null, log}) {
  const router = express.Router();

  router.get('/', async (req, res, next) => {
    try {
      const registry = await buildToolRegistry({hooks, ctx: req.ctx, log});
      const subject = subjectOf(req.ctx);
      const rights = await rightsFor(req, config);
      const availability = await registry.availability();
      const tools = [];
      for (const tool of registry.list()) {
        const access = {};
        const refusal = {};
        for (const level of ACCESS_LEVELS) {
          try {
            await checkAccess({registry, toolId: tool.id, level, subject, rights});
            refusal[level] = null;
          } catch (error) {
            if (!(error instanceof AccessDeniedError)) throw error;
            refusal[level] = error.code;
          }
          // The rights of people: the plan and the lab come after them in the
          // one check, so their refusal means the rights let the person in.
          access[level] = refusal[level] === null || SHOP_REFUSALS.includes(refusal[level]);
        }
        tools.push(toolView(tool, access, {refusal, availability}));
      }
      // Everything at once (ALL_TOOLS): the owner, or the main checkbox in
      // force. A menu entry that needs it ('*' - Diagnostics, development
      // only) shows only then (D-123 item 3).
      let all = true;
      try {
        await checkAccess({registry, toolId: ALL_TOOLS, level: 'read', subject, rights});
      } catch (error) {
        if (!(error instanceof AccessDeniedError)) throw error;
        all = false;
      }
      const plan = availability ? {handle: availability.plan.handle, known: availability.plan.known} : null;
      return res.json({tools, fields: fieldsView(rights), all, plan});
    } catch (error) {
      return next(error);
    }
  });

  const managing = requireTool(CORE_TOOLS.ACCESS, 'read+write', {config, hooks, log});
  router.put('/lab', managing, async (req, res, next) => {
    try {
      const {ctx} = req;
      const toolId = typeof req.body?.toolId === 'string' ? req.body.toolId : null;
      const enabled = req.body?.enabled;
      if (toolId === null || typeof enabled !== 'boolean') return res.status(400).json({error: 'invalid_request'});
      const tool = (await buildToolRegistry({hooks, ctx, log})).get(toolId);
      if (tool?.stage !== 'lab') return res.status(400).json({error: 'not_lab_tool'});
      await ctx.repo.lab.set(tool, enabled, ctx.userId ?? null);
      // The rest of this request reads the lab as it is now.
      forgetShopAvailability(ctx);
      log.info('Lab tool switched', {shopId: ctx.shop.id, toolId, enabled});
      return res.json({toolId, lab: enabled ? 'on' : 'off'});
    } catch (error) {
      return next(error);
    }
  });

  return router;
}
