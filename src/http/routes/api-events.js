// The inbox (stage 8, step 1; docs/mintwort-platform-foundations.md, §5):
// what the tools and the platform tell the shop's staff.
//
// GET  /api/events?view=open|snoozed|closed&page= - newest notice first, by 50
// GET  /api/events/count                          - how many are open
// POST /api/events/:id/dismiss                    - closed by the person
// POST /api/events/:id/snooze {days: 1|7}         - back when the time is up
//
// The tool inbox.events: read to see, read+write to react. An event is seen
// only by one who may also read its source - the tool that raised it - by the
// rights of people (the plan does not hide what a tool already said); the
// platform's by anyone with the inbox. The owner, or the main checkbox in
// force, sees all. The filter is in the query, so the pages and the count are
// the person's own (R-153). An event the person may not see is not found - 404,
// never 403: whether it exists is not theirs to learn.
//
// The words of an event are the panel's, by its type (languages/en.json);
// the server sends its data. What comes from the shop - a product's title in
// a check - goes to the page as text (D-057). An operation's discrepancies
// carry `queueHeld`: whether the operation holds the queue now - not when the
// event was raised (R-156 a).

import express from 'express';

import {ALL_TOOLS} from '../../core/access/check.js';
import {subjectLabel} from '../../core/access/people.js';
import {buildToolRegistry, CORE_TOOLS} from '../../core/tools/registry.js';
import {EVENT_VIEWS, EVENT_SNOOZE_DAYS, DISCREPANCY_EVENT} from '../../core/db/tenant.js';
import {requireTool, mayUse} from '../middleware/access.js';

export const EVENTS_PER_PAGE = 50;
// The source of what no tool raised.
export const PLATFORM_SOURCE = 'platform';

const iso = (value) => (value instanceof Date ? value.toISOString() : value ?? null);

// The sources whose events the request's person may see: null - all (the
// owner, the main checkbox); otherwise the platform and every tool of the
// shop's registry the person may read, by the rights of people only.
export async function visibleSources(req, {config = null, hooks = null, log = null} = {}) {
  if (await mayUse(req, ALL_TOOLS, 'read', {config})) return null;
  const registry = await buildToolRegistry({hooks, ctx: req.ctx, log});
  const sources = [PLATFORM_SOURCE];
  for (const tool of registry.list()) {
    if (await mayUse(req, tool.id, 'read', {config, hooks, log, plan: false})) sources.push(tool.id);
  }
  return sources;
}

export function apiEventsRouter({config = null, hooks = null, log}) {
  const router = express.Router();
  const guard = {config, hooks, log};
  const reading = requireTool(CORE_TOOLS.INBOX, 'read', guard);
  const reacting = requireTool(CORE_TOOLS.INBOX, 'read+write', guard);

  // The ids of the operations holding the queue now, as strings - read only
  // when one of the rows is an operation's discrepancies.
  async function holdingOperations(ctx, rows) {
    if (!rows.some((row) => row.type === DISCREPANCY_EVENT)) return new Set();
    return new Set((await ctx.repo.operations.held()).map((operation) => String(operation.id)));
  }

  // `registry` - the shop's, built once a request; `holding` - of
  // holdingOperations.
  function eventView(registry, row, people, holding) {
    return {
      id: String(row.id),
      source: row.source,
      sourceTitle: row.source === PLATFORM_SOURCE ? null : (registry.get(row.source)?.title ?? row.source),
      type: row.type,
      severity: row.severity,
      status: row.status,
      reactions: row.reactions,
      data: row.data,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      snoozedUntil: iso(row.snoozed_until),
      resolvedAt: iso(row.resolved_at),
      // Closed by itself - its producer found nothing more (R-152 b).
      resolvedBy: row.resolved_by === 'system' ? {kind: 'system'} : subjectLabel(row.resolved_by, people),
      queueHeld: row.type === DISCREPANCY_EVENT ? holding.has(String(row.data?.batchId ?? '')) : null,
    };
  }

  router.get('/', reading, async (req, res, next) => {
    try {
      const {ctx} = req;
      const view = req.query.view === undefined ? 'open' : String(req.query.view);
      if (!EVENT_VIEWS.includes(view)) return res.status(400).json({error: 'invalid_view'});
      const raw = req.query.page;
      const page = raw === undefined || raw === '' ? 1 : (/^\d{1,6}$/.test(String(raw)) ? Number(raw) : 0);
      if (page < 1) return res.status(400).json({error: 'invalid_page'});
      const sources = await visibleSources(req, guard);
      const found = await ctx.repo.events.list({view, sources, page, perPage: EVENTS_PER_PAGE});
      const closers = found.rows.map((row) => row.resolved_by).filter((by) => by && by !== 'system');
      const people = closers.length > 0 ? await ctx.repo.people.byIds(closers) : new Map();
      const registry = await buildToolRegistry({hooks, ctx, log});
      const holding = await holdingOperations(ctx, found.rows);
      const rows = found.rows.map((row) => eventView(registry, row, people, holding));
      return res.json({view, total: found.total, page, perPage: EVENTS_PER_PAGE, rows});
    } catch (error) {
      return next(error);
    }
  });

  router.get('/count', reading, async (req, res, next) => {
    try {
      return res.json({open: await req.ctx.repo.events.count({sources: await visibleSources(req, guard)})});
    } catch (error) {
      return next(error);
    }
  });

  // A reaction to an event the person may see; the repository decides the
  // rest under the event's lock.
  async function react(req, res, reaction, days = null) {
    const {ctx} = req;
    const id = /^[1-9]\d{0,19}$/.test(String(req.params.id ?? '')) ? req.params.id : null;
    if (id === null) return res.status(404).json({error: 'not_found'});
    const event = await ctx.repo.events.byId(id);
    const sources = await visibleSources(req, guard);
    if (!event || (sources !== null && !sources.includes(event.source))) return res.status(404).json({error: 'not_found'});
    const result = await ctx.repo.events.react(id, {reaction, by: ctx.userId ?? null, days});
    if (result.error === 'not_found') return res.status(404).json({error: 'not_found'});
    if (result.error === 'not_open') return res.status(409).json({error: 'not_open'});
    if (result.error) return res.status(400).json({error: result.error});
    log.info('Event reacted to', {shopId: ctx.shop.id, eventId: Number(id), reaction, days});
    const closers = result.event.resolved_by && result.event.resolved_by !== 'system' ? [result.event.resolved_by] : [];
    const people = closers.length > 0 ? await ctx.repo.people.byIds(closers) : new Map();
    const holding = await holdingOperations(ctx, [result.event]);
    return res.json({event: eventView(await buildToolRegistry({hooks, ctx, log}), result.event, people, holding)});
  }

  router.post('/:id/dismiss', reacting, async (req, res, next) => {
    try {
      return await react(req, res, 'dismiss');
    } catch (error) {
      return next(error);
    }
  });

  router.post('/:id/snooze', reacting, async (req, res, next) => {
    try {
      const days = req.body?.days;
      if (!EVENT_SNOOZE_DAYS.includes(days)) return res.status(400).json({error: 'invalid_days'});
      return await react(req, res, 'snooze', days);
    } catch (error) {
      return next(error);
    }
  });

  return router;
}
