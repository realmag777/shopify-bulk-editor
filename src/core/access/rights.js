// The rights of a subject in a shop (stage 6, step 3; docs/mintwort-platform-
// foundations.md, §2; D-114, D-115, D-116) - what the one check of access
// (check.js) decides by. Read once a request in web and once a portion in the
// worker, never kept longer: a right taken away on Access, or cut in Shopify
// and brought by the person's next exchange, reaches the next portion.
//
// What a person may do comes from four places:
// - the person (`people`, core/access/people.js): whether an online exchange
//   ever registered them, whether they own the shop, and the scope their
//   Shopify permissions allow - as the last exchange that worked saved it, so
//   a Shopify that does not answer leaves the person their last rights (D-115
//   item 3);
// - whether the owner has saved the settings on Access (Q-057): before, what
//   Shopify lets the person do, by the probes with their own token (D-121) -
//   write the fields it lets them change, else look; after, the owner's
//   settings, which the probes only narrow;
// - the subject's main checkbox "allow everything" (`access_subjects`);
// - the subject's rows by tool (`access_rights`); no row is `none`.
//
// The test subject of development (perf-script, D-117 item 2) is not a person:
// no Shopify behind it, so neither the owner's switch of Q-057 nor Shopify's
// cap - its rows alone, whenever they are.
//
// A person whose exchange Shopify refused within this request, or within the
// last minute, is refused whatever was saved (D-117 item 1): the caller says so
// with `refused` (src/http/middleware/access.js, rightsFor).

import {shopifyLevels} from './people.js';
import {ACCESS_CONFIGURED} from '../db/tenant.js';
import {probeOfField} from '../fields/registry.js';

// The tools of the catalogue (plan of stage 6): catalog.view, the edit of a
// cell, the mass operation, its rollback - and an extension's tool in the same
// namespace. Before the owner's settings a person Shopify gives access to
// products may read them, and write what the probes allow (Q-057, D-121); the
// bar and the history are for whoever may read one of them (Q-053).
export const CATALOG_NAMESPACE = 'catalog.';
export const isCatalogTool = (tool) => typeof tool?.id === 'string' && tool.id.startsWith(CATALOG_NAMESPACE);

// "The owner saved the settings on Access" (Q-057; tenant/012): an option,
// {by}, set by the page of stage 6, step 4 (tenant.js, access.save).
export const ACCESS_CONFIGURED_OPTION = ACCESS_CONFIGURED;

// The rights of `subject` in the shop of `ctx`. In the mode `open` nothing is
// read: everything is allowed - an emergency rollback (D-114 item 4). A job
// without an author is the system, which needs no rights.
export async function rightsOf(ctx, subject, config) {
  if ((config?.access?.mode ?? 'enforce') === 'open') return Object.freeze({subject, open: true});
  if (!subject || subject.kind === 'system') return Object.freeze({subject, system: true});

  // Nobody - a request without a person - has no rows to read.
  const known = subject.id !== null && subject.id !== undefined && subject.id !== '';
  const [person, configured, held] = await Promise.all([
    subject.kind === 'person' && known ? ctx.repo.people.byId(subject.id) : null,
    ctx.repo.options.get(ACCESS_CONFIGURED_OPTION, null),
    known ? ctx.repo.access.of(subject.kind, subject.id) : NO_ROWS,
  ]);
  return rightsFromRows({subject, person, configured: configured !== null, held});
}

const NO_ROWS = Object.freeze({allowAll: false, tools: new Map()});

// The rights as rightsOf makes them, from rows already read - the page of
// Access reads everyone's at once (src/http/routes/api-access.js).
export function rightsFromRows({subject, person = null, configured = false, held = NO_ROWS}) {
  return Object.freeze({
    subject,
    person,
    owner: person?.account_owner === true,
    configured: Boolean(configured),
    allowAll: Boolean(held?.allowAll),
    tools: held?.tools ?? new Map(),
    shopify: person ? shopifyLevels(person.shopify_scope) : {},
    // What the probes with the person's own token answered (D-121): true,
    // false, or null - not probed yet, which writes nothing.
    probes: person ? {
      products: probeValue(person.shopify_edits_products),
      prices: probeValue(person.shopify_edits_prices),
      // Stage 9, step 2 (tenant/020).
      inventory: probeValue(person.shopify_edits_inventory),
    } : {},
  });
}

const probeValue = (value) => (value === null || value === undefined ? null : Boolean(Number(value)));

// Whether Shopify lets the person change at least one field we write.
const mayWriteSomething = (rights) => rights.probes?.products === true || rights.probes?.prices === true || rights.probes?.inventory === true;

// What the rights let the subject do with `tool` now: 'read+write', 'read' or
// null - by the one check's own rules, Shopify's cap and Q-057 included.
export function effectiveLevel(rights, tool) {
  for (const level of ['read+write', 'read']) {
    if (tool.levels.includes(level) && refusalOf(rights, tool, level) === null) return level;
  }
  return null;
}

// Why the rights give no more than they do on `tool`: the refusal of its top
// level - 'shopify_scope' when Shopify's permissions cap it - or null.
export function whyNotMore(rights, tool) {
  return refusalOf(rights, tool, topLevel(tool));
}

const covers = (granted, level) => granted === 'read+write' || (granted === 'read' && level === 'read');
const topLevel = (tool) => (tool.levels.includes('read+write') ? 'read+write' : 'read');
const allowsEverything = (rights) => Boolean(rights.open || rights.system || rights.subject?.kind === 'system');

// The level the rights give on `tool` before the cap: 'read+write', 'read',
// or null - none.
export function grantedLevel(rights, tool) {
  if (rights.owner) return topLevel(tool);
  const kind = rights.subject?.kind;
  if (!rights.configured && kind !== 'test') {
    // Until the owner's settings (Q-057, as D-121 put it back): what the owner
    // gave the person in Shopify - a tool that writes the catalogue at
    // read+write, any other tool of the catalogue at read. Not by the scope,
    // which cannot tell viewing from editing (S-87): Shopify's cap (refusalOf)
    // narrows it by the probes with the person's own token - not one field
    // Shopify lets them change, no writing, only looking and previewing; which
    // field, fieldRefusalOf says when it is written. No products in Shopify -
    // nothing (the cap says so first). Every other tool - access.manage first
    // of all - is the owner's alone. An agent has no Shopify behind it:
    // nothing.
    if (kind !== 'person' || !isCatalogTool(tool) || !rights.shopify?.products) return null;
    return tool.writes === 'catalog' && tool.levels.includes('read+write') ? 'read+write' : 'read';
  }
  // The main checkbox covers every tool, the lab's too: whether the shop has
  // switched a tool of the lab on is not a right of people - the one check
  // decides it after the rights (check.js; §1.5 item 2, R-61), so a person with
  // the main checkbox reaches a lab tool once it is on, and not before.
  if (rights.allowAll) return topLevel(tool);
  return rights.tools?.get(tool.id) ?? null;
}

// Why the rights do not let the subject use `tool` at `level`, or null. The
// codes are part of the API's answer (check.js).
export function refusalOf(rights, tool, level) {
  if (allowsEverything(rights)) return null;
  if (rights.refused) return 'shopify_refused';
  const person = rights.subject?.kind === 'person';
  if (person && !rights.person) return 'not_registered';
  if (rights.owner) return null;
  if (person) {
    // The cap (Q-056, D-117 item 6): we read and write with the shop's own
    // token, so what Shopify does not let the person see or change must not
    // be seen or changed through us, whatever the settings here say - before
    // the owner's save and after it. No products at all - no tool of the
    // catalogue; read_products only - no writing to it. write_products does
    // not mean the person may edit (S-87): the probes with their own token
    // tell (D-121) - not one field Shopify lets them change, no writing at
    // all; which field, fieldRefusalOf says when it is written.
    if (isCatalogTool(tool) && !rights.shopify?.products) return 'shopify_scope';
    if (level === 'read+write' && tool.writes === 'catalog' && rights.shopify?.products !== 'read+write') return 'shopify_scope';
    if (level === 'read+write' && tool.writes === 'catalog' && !mayWriteSomething(rights)) return 'shopify_scope';
  }
  return covers(grantedLevel(rights, tool), level) ? null : 'no_right';
}

// Why the rights do not let the subject write `field`, or null - the cap by
// field (D-121). A person writes a field only if the probe the field registry
// gives it answered yes: Shopify lets the person's own token change it. A
// field without a probe - none checked in an experiment - no person but the
// owner writes. The tool's own check comes first (refusalOf); this is the
// part it cannot tell. Not a person - the test subject, an agent (later),
// the system - nothing to cap.
export function fieldRefusalOf(rights, field) {
  if (allowsEverything(rights)) return null;
  if (rights.refused) return 'shopify_refused';
  if (rights.subject?.kind !== 'person') return null;
  if (!rights.person) return 'not_registered';
  if (rights.owner) return null;
  const probe = probeOfField(field);
  if (!probe) return 'shopify_unprobed';
  return rights.probes?.[probe] === true ? null : `shopify_${probe}`;
}

// Why the rights do not give everything, or null: the owner, or the main
// checkbox once the owner's settings are in force - the test subject's
// whenever it is set. What the actions of Diagnostics ask in development
// (plan of stage 6, the table of tools).
export function refusalOfAll(rights) {
  if (allowsEverything(rights)) return null;
  if (rights.refused) return 'shopify_refused';
  if (rights.subject?.kind === 'person' && !rights.person) return 'not_registered';
  if (rights.owner) return null;
  const inForce = rights.configured || rights.subject?.kind === 'test';
  return inForce && rights.allowAll ? null : 'no_right';
}
