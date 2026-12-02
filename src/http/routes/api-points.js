// GET /api/points - the shop's points and plan, for the panel (stage 7, step
// 5; D-124 item 5, foundations §3.6): what may be spent, what running
// operations hold, what comes next (renewal, R-138), whether that is low,
// the plan and its copy, and the address of the page of plans. Whoever may
// read a tool of the catalogue sees them, as the bar of operations (Q-053):
// what may be spent decides what they can do. Reading is free; the shop's
// figures are opened if it has none, and caught up with time.
//
// GET /api/points/history - the movements of the points, newest first, a
// page at a time: the owner, or the main checkbox in force (foundations
// §3.5: "the history is the owner's"; the names of people are in it, so not
// access.manage - the Revizor, 17.10 06:21).

import express from 'express';

import {ALL_TOOLS} from '../../core/access/check.js';
import {subjectLabel} from '../../core/access/people.js';
import {spendable} from '../../core/db/points.js';
import {getBusinessConfig, currentPlanOf, billingEnabled} from '../../core/points/business.js';
import {pointsLow, planAbove, planView, plansUrlOf} from '../../core/points/view.js';
import {requireTool, requireCatalogTool} from '../middleware/access.js';

export const HISTORY_PER_PAGE = 50;

const iso = (value) => (value instanceof Date ? value.toISOString() : value ?? null);
const count = (value) => (value === null || value === undefined ? null : Number(value));

// Who moved the points: a person or the test subject by subjectLabel, an
// agent by its id; the system - null, the page says so.
function whoMoved(row, people) {
  if (row.subject_kind === 'person') return subjectLabel(row.subject_id, people);
  if (row.subject_kind === 'agent') return {kind: 'agent', text: String(row.subject_id ?? '')};
  return null;
}

// `planCheck` - for the app's handle (plansUrl); without it, no address.
export function apiPointsRouter({config = null, hooks = null, log, planCheck = null}) {
  const router = express.Router();
  const guard = {config, hooks, log};
  const reading = requireCatalogTool('read', guard);
  const owning = requireTool(ALL_TOOLS, 'read+write', guard);

  async function appHandleOf(ctx) {
    if (!planCheck) return null;
    try {
      return await planCheck.appHandle(ctx);
    } catch (error) {
      ctx.log.warn('App handle not read: no address of the page of plans', {error: error?.message ?? String(error)});
      return null;
    }
  }

  router.get('/', reading, async (req, res, next) => {
    try {
      // BILLING - off in the open edition (D-129): no points, no plan - the
      // pages say nothing of them (public/app/points.js).
      if (!billingEnabled()) return res.json({billing: false});
      const {ctx} = req;
      const business = getBusinessConfig();
      const {points} = await ctx.points.ensure();
      const copy = await ctx.points.plan();
      const plan = currentPlanOf(business, copy);
      const available = spendable(points);
      const renewal = await ctx.points.renewal({points, copy});
      return res.json({
        balance: points.balance,
        reserved: points.reserved,
        available,
        cycle: {kind: points.cycle_kind, handle: points.cycle_handle, allotted: points.cycle_allotted},
        renewal: renewal === null ? null : {kind: renewal.kind, at: iso(renewal.at), points: renewal.points},
        low: pointsLow(points, available, business),
        lowPercent: business.lowPointsWarningPercent,
        upgrade: planAbove(business, plan),
        plan: planView(copy, plan),
        plansUrl: plansUrlOf(ctx.shop.domain, await appHandleOf(ctx)),
      });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/history', owning, async (req, res, next) => {
    try {
      const {ctx} = req;
      const raw = req.query.page;
      const page = raw === undefined || raw === '' ? 1 : (/^\d{1,6}$/.test(String(raw)) ? Number(raw) : 0);
      if (page < 1) return res.status(400).json({error: 'invalid_page'});
      const found = await ctx.repo.ledger.page({page, perPage: HISTORY_PER_PAGE});
      const persons = found.rows.filter((row) => row.subject_kind === 'person').map((row) => row.subject_id);
      const people = persons.length > 0 ? await ctx.repo.people.byIds(persons) : new Map();
      return res.json({
        total: found.total,
        page,
        perPage: HISTORY_PER_PAGE,
        rows: found.rows.map((row) => ({
          id: String(row.id),
          at: iso(row.created_at),
          kind: row.kind,
          balanceDelta: row.balance_delta,
          reservedDelta: row.reserved_delta,
          balanceAfter: row.balance_after,
          reservedAfter: row.reserved_after,
          cycleKey: row.cycle_key,
          toolId: row.tool_id ?? null,
          batchId: count(row.batch_id),
          changeId: count(row.change_id),
          who: whoMoved(row, people),
          note: row.note ?? null,
        })),
      });
    } catch (error) {
      return next(error);
    }
  });

  return router;
}
