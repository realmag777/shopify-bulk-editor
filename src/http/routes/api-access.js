// /api/access - the tool access.manage (stage 6, step 4; foundations §2.2,
// §2.3; D-114, D-117 item 7): who in the shop may use which tool.
//
// GET  /          - at read: the page's state -
//                   - whether the owner's settings are in force (Q-057), by
//                     whom and since when; till then the rights come from
//                     each person's permissions in Shopify;
//                   - the tools of the shop;
//                   - the people who opened the app (`people`), each with
//                     their settings, what they may do now - the one check's
//                     own answer - and where Shopify's permissions cap it;
//                   - what the asker may give.
// PUT  /          - at read+write: {people: [{userId, allowAll, tools:
//                   {toolId: 'none' | 'read' | 'read+write'}}]} - saved in one
//                   transaction, each change a row of access_changes; the
//                   state after it.
// GET  /changes   - at read: the journal of changes, newest first.
//
// The rules of a save:
// - the first one, which puts the owner's settings in force, is the owner's
//   alone (Q-057) - it keeps everyone's current rights as the settings;
// - nobody changes the owner's rights (Q-058), and nobody but the owner their
//   own;
// - nobody gives more than they may use themselves (Q-058): a level of a tool
//   above their own, or the main checkbox unless they have it in force.
// A refusal is a word, never a value from the request (D-037).

import express from 'express';

import {buildToolRegistry, CORE_TOOLS} from '../../core/tools/registry.js';
import {personSubject} from '../../core/access/check.js';
import {rightsFromRows, effectiveLevel, whyNotMore, isCatalogTool} from '../../core/access/rights.js';
import {personLabel, subjectLabel} from '../../core/access/people.js';
import {requireTool, rightsFor} from '../middleware/access.js';

export const LEVELS = Object.freeze(['none', 'read', 'read+write']);
const RANK = Object.freeze({none: 0, read: 1, 'read+write': 2});
export const CHANGES_PER_PAGE = 50;
const MAX_PEOPLE = 500;

const iso = (value) => (value instanceof Date ? value.toISOString() : value ?? null);

// Whether `rights` may give the main checkbox: the owner, an emergency
// rollback, or one who has it in force.
function mayGiveAll(rights, owner) {
  if (owner || rights.open || rights.system) return true;
  const inForce = rights.configured || rights.subject?.kind === 'test';
  return Boolean(inForce && rights.allowAll);
}

export function apiAccessRouter({config, hooks = null, log}) {
  const router = express.Router();
  const guard = {config, hooks, log};
  const reading = requireTool(CORE_TOOLS.ACCESS, 'read', guard);
  const managing = requireTool(CORE_TOOLS.ACCESS, 'read+write', guard);

  async function readAll(ctx) {
    const [registry, people, held, configured] = await Promise.all([
      buildToolRegistry({hooks, ctx, log}),
      ctx.repo.people.all(),
      ctx.repo.access.all('person'),
      ctx.repo.access.configured(),
    ]);
    const tools = registry.list().filter((tool) => tool.stage !== 'retired');
    const rightsOfPerson = (person) => rightsFromRows({
      subject: personSubject(person.user_id),
      person,
      configured: configured !== null,
      held: held.get(String(person.user_id)),
    });
    return {tools, people, held, configured, rightsOfPerson};
  }

  function personView(person, rights, held, tools, askerId) {
    return {
      userId: String(person.user_id),
      label: personLabel(person),
      // Kept only when Shopify called it verified (D-090 item 7).
      emailVerified: Boolean(person.email),
      owner: person.account_owner === true,
      collaborator: person.collaborator === true,
      me: String(person.user_id) === String(askerId ?? ''),
      firstSeenAt: iso(person.first_seen_at),
      lastSeenAt: iso(person.last_seen_at),
      // What Shopify told: access to products by the scope, and what the
      // person may change by the probes with their own token (D-121) - true,
      // false, or null when not probed yet.
      shopify: {
        products: rights.shopify?.products ?? null,
        titles: rights.probes?.products ?? null,
        prices: rights.probes?.prices ?? null,
        // Stage 9, step 2: the SKU and the barcode.
        inventory: rights.probes?.inventory ?? null,
        probedAt: iso(person.shopify_probed_at ?? null),
      },
      settings: {
        allowAll: Boolean(held?.allowAll),
        tools: Object.fromEntries(tools.map((tool) => [tool.id, held?.tools?.get(tool.id) ?? 'none'])),
      },
      // What the one check lets the person do now, and the tools where
      // Shopify's permissions stop them short (Q-056, Q-061).
      effective: Object.fromEntries(tools.map((tool) => [tool.id, effectiveLevel(rights, tool)])),
      cappedByShopify: tools.filter((tool) => whyNotMore(rights, tool) === 'shopify_scope').map((tool) => tool.id),
    };
  }

  async function stateOf(req) {
    const {ctx} = req;
    const all = await readAll(ctx);
    const asker = await rightsFor(req, config, {fresh: true});
    const askerOwner = all.people.some((person) => String(person.user_id) === String(ctx.userId) && person.account_owner);
    const by = all.configured?.by ?? null;
    const labels = by ? await ctx.repo.people.byIds([by]) : new Map();
    return {
      configured: all.configured ? {at: iso(all.configured.at), by, byLabel: subjectLabel(by, labels)} : null,
      me: {
        userId: ctx.userId,
        owner: askerOwner,
        allowAll: mayGiveAll(asker, askerOwner),
        levels: Object.fromEntries(all.tools.map((tool) => [tool.id, effectiveLevel(asker, tool)])),
      },
      tools: all.tools.map((tool) => ({id: tool.id, title: tool.title, levels: [...tool.levels], catalog: isCatalogTool(tool), lab: tool.stage === 'lab'})),
      people: all.people.map((person) => personView(person, all.rightsOfPerson(person), all.held.get(String(person.user_id)), all.tools, ctx.userId)),
    };
  }

  router.get('/', reading, async (req, res, next) => {
    try {
      return res.json(await stateOf(req));
    } catch (error) {
      return next(error);
    }
  });

  router.put('/', managing, async (req, res, next) => {
    try {
      const {ctx} = req;
      const given = Array.isArray(req.body?.people) ? req.body.people : null;
      if (!given || given.length === 0 || given.length > MAX_PEOPLE) return res.status(400).json({error: 'invalid_request'});

      const all = await readAll(ctx);
      const asker = await rightsFor(req, config);
      const peopleById = new Map(all.people.map((person) => [String(person.user_id), person]));
      const askerOwner = peopleById.get(String(ctx.userId ?? ''))?.account_owner === true;
      // The first save puts the owner's settings in force (Q-057): theirs alone.
      if (all.configured === null && !askerOwner) return res.status(403).json({error: 'forbidden', reason: 'owner_first'});

      const toolsById = new Map(all.tools.map((tool) => [tool.id, tool]));
      const entries = [];
      const seen = new Set();
      for (const item of given) {
        const userId = typeof item?.userId === 'string' ? item.userId : null;
        const person = userId === null ? null : peopleById.get(userId);
        if (!person || seen.has(userId)) return res.status(400).json({error: 'invalid_person'});
        seen.add(userId);
        if (person.account_owner) return res.status(409).json({error: 'owner_rights'});
        if (userId === String(ctx.userId ?? '') && !askerOwner) return res.status(409).json({error: 'own_rights'});
        if (typeof item.allowAll !== 'boolean' || item.tools === null || typeof item.tools !== 'object' || Array.isArray(item.tools)) {
          return res.status(400).json({error: 'invalid_request'});
        }
        const current = all.held.get(userId);
        // Not above one's own (Q-058): the main checkbox only from one who has it in force.
        if (item.allowAll && !current?.allowAll && !mayGiveAll(asker, askerOwner)) {
          return res.status(403).json({error: 'forbidden', reason: 'above_own_level'});
        }
        const tools = {};
        for (const [toolId, level] of Object.entries(item.tools)) {
          const tool = toolsById.get(toolId);
          if (!tool || !LEVELS.includes(level) || (level !== 'none' && !tool.levels.includes(level))) {
            return res.status(400).json({error: 'invalid_level'});
          }
          const was = current?.tools?.get(toolId) ?? 'none';
          if (RANK[level] > RANK[was] && !askerOwner && RANK[level] > RANK[effectiveLevel(asker, tool) ?? 'none']) {
            return res.status(403).json({error: 'forbidden', reason: 'above_own_level'});
          }
          tools[toolId] = level;
        }
        entries.push({kind: 'person', id: userId, allowAll: item.allowAll, tools});
      }

      const configure = all.configured === null;
      const changes = await ctx.repo.access.save({changedBy: ctx.userId, entries, configure});
      log.info('Access saved', {shopId: ctx.shop.id, people: entries.length, changes, configured: configure});
      return res.json(await stateOf(req));
    } catch (error) {
      return next(error);
    }
  });

  router.get('/changes', reading, async (req, res, next) => {
    try {
      const {ctx} = req;
      const raw = req.query.page;
      const page = raw === undefined || raw === '' ? 1 : (/^\d{1,6}$/.test(String(raw)) ? Number(raw) : 0);
      if (page < 1) return res.status(400).json({error: 'invalid_page'});
      const found = await ctx.repo.access.changes({page, perPage: CHANGES_PER_PAGE});
      const people = await ctx.repo.people.byIds(found.rows.flatMap((row) => [row.changed_by, row.subject_id]));
      const registry = await buildToolRegistry({hooks, ctx, log});
      return res.json({
        total: found.total,
        page,
        perPage: CHANGES_PER_PAGE,
        rows: found.rows.map((row) => ({
          id: String(row.id),
          at: iso(row.changed_at),
          by: subjectLabel(row.changed_by, people),
          subject: subjectLabel(row.subject_id, people),
          what: row.what,
          tool: row.tool_id ? {id: row.tool_id, title: registry.get(row.tool_id)?.title ?? row.tool_id} : null,
          before: row.level_before,
          after: row.level_after,
        })),
      });
    } catch (error) {
      return next(error);
    }
  });

  return router;
}
