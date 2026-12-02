// The one check of access (D-089, docs/mintwort-platform-foundations.md, §2.5):
// may this subject use this tool, at this level, in this shop. The panel,
// the API, MCP and the workers all ask here; nowhere is it done another way.
//
// Stage 5 (D-090, item9): the tool must be in the shop's registry, offer the
// level asked for, and not be retired. Stage 6 (step 3; D-114) adds the
// rights of people: the callers read them - rightsOf, core/access/rights.js -
// and hand them in; what they decide is there. Stage 7 (step 2) adds the
// shop's plan and the lab's per-shop switch, after the rights and for every
// subject, the system too: the registry the callers already hand in reads
// them (core/tools/registry.js, shopAvailability); the callers do not change.
// The order tells whose the refusal is: a right of people (the panel hides
// the tool), or the plan or the lab (the panel shows it, with why - §1.4).

import {refusalOf, refusalOfAll, fieldRefusalOf} from './rights.js';
import {TEST_SUBJECT_ID} from './people.js';
import {CORE_TOOLS} from '../tools/registry.js';
import {ALL_PLAN_TOOLS} from '../points/business.js';

export const SUBJECT_KINDS = Object.freeze(['person', 'agent', 'test', 'system']);

// The test subject (D-117 item2; people.js): in development only. In production
// a request with its `sub` is nobody Shopify registered, and is refused as such.
export {TEST_SUBJECT_ID};

// Not a tool: everything at once - the owner, or the main checkbox in force.
// What the actions of Diagnostics ask in development (plan of stage 6).
export const ALL_TOOLS = '*';

const LEVELS = Object.freeze(['read', 'read+write']);

// Why a subject may not use a tool. The codes are part of the API's answer;
// `plan` - the shop's plan, for the log (the answer says only the code; the
// plan and where a tool is open are /api/tools's).
export class AccessDeniedError extends Error {
  constructor(code, message, {toolId = null, level = null, plan = null} = {}) {
    super(message);
    this.name = 'AccessDeniedError';
    this.code = code;
    this.toolId = toolId;
    this.level = level;
    this.plan = plan;
    this.status = 403;
  }
}

// The refusals of the shop rather than of people: the panel does not hide a
// tool for these (§1.4; api-tools.js).
export const SHOP_REFUSALS = Object.freeze(['not_in_plan', 'lab_off', 'no_plan']);

// Who asks. A person is a Shopify staff member - the session token's `sub`,
// ctx.userId; a job the worker runs on its own is the system. Agents come
// with MCP (§2.4).
export function personSubject(userId) {
  return userId === null || userId === undefined || userId === ''
    ? {kind: 'system', id: null}
    : {kind: 'person', id: String(userId)};
}

// The subject of a request: its person - or, in development, the test subject
// (the session middleware marks ctx.testSubject). A request with no person - a
// session token without `sub` - is nobody, never the system: rightsOf finds no
// one and the check refuses it as never registered (stage 6, step 3).
export function subjectOf(ctx) {
  const userId = ctx?.userId ?? null;
  if (userId === null || userId === '') return {kind: 'person', id: null};
  return ctx?.testSubject ? {kind: 'test', id: String(userId)} : {kind: 'person', id: String(userId)};
}

// The subject of what an author left in the journal - the worker's view of
// batches.actor: the test subject in development, else a person, or the
// system when there is no author.
export function actorSubject(actor, config) {
  if (config?.isDevelopment && String(actor ?? '') === TEST_SUBJECT_ID) return {kind: 'test', id: TEST_SUBJECT_ID};
  return personSubject(actor);
}

const REFUSALS = Object.freeze({
  shopify_refused: () => 'Shopify refused the online exchange of the person',
  not_registered: () => 'The person was never registered by an online exchange',
  no_right: (toolId, level) => `No right to "${toolId}" at "${level}"`,
  shopify_scope: (toolId, level) => `The person's Shopify permissions do not allow "${toolId}" at "${level}"`,
  // The cap by field (D-121): what the probe of the field answered.
  shopify_products: () => 'The person\'s Shopify permissions do not allow changing products',
  shopify_prices: () => 'The person\'s Shopify permissions do not allow changing prices',
  shopify_inventory: () => 'The person\'s Shopify permissions do not allow changing SKUs and barcodes',
  shopify_unprobed: () => 'No probe of Shopify\'s permissions covers this field: only the owner writes it',
  no_rights: () => 'The rights of the subject were not read',
  // The shop's plan and lab (stage 7, step 2).
  not_in_plan: (toolId) => `"${toolId}" is not on the shop's plan`,
  lab_off: (toolId) => `"${toolId}" is a tool of the lab the shop has not switched on`,
  no_plan: () => 'The shop\'s plan was not read',
});

function refused(code, toolId, level, plan = null) {
  return new AccessDeniedError(code, (REFUSALS[code] ?? REFUSALS.no_right)(toolId, level), {toolId, level, plan});
}

// Whether `plan` of config/business.json opens `tool` - the one rule for the
// check below and for the plans GET /api/tools names (R-70). The rollback of
// what was written works on any plan (§1.5 item6, §3.3); so does a lab's tool -
// every plan, Free too (§1.5 item1, §1.2; R-75) - though only once the shop
// switched it on, which the check asks before this.
export function onPlan(plan, tool) {
  if (tool.stage === 'lab' || tool.id === CORE_TOOLS.BULK_ROLLBACK) return true;
  return plan.tools === ALL_PLAN_TOOLS || plan.tools.includes(tool.id);
}

// What the shop's plan and lab say about `tool` (§1.5, §3.2): null - open.
// The lab's tool only once the shop switched it on - for the owner and the
// main checkbox too (§1.5 item2); another tool only on a plan that has it.
function shopRefusalOf(availability, tool) {
  if (!availability) return 'no_plan';
  if (tool.stage === 'lab') return availability.lab.has(tool.id) ? null : 'lab_off';
  return onPlan(availability.plan, tool) ? null : 'not_in_plan';
}

// {tool, level, subject} when allowed; AccessDeniedError when not. `rights` -
// rightsOf's, for the subject; a person or an agent without them is refused:
// a caller that forgot to read them must not let everyone through. `field` -
// the field being written, when the caller knows it (D-121): writing it is
// capped by what Shopify lets the person change (fieldRefusalOf). Then the
// shop's plan and lab, for every subject: a registry of no shop refuses
// (no_plan), as missing rights do; a failed read of them is thrown, not a
// refusal (registry.js). `plan: false` - the rights of people only (step 5;
// R-69): a stop and "Continue the queue" neither write nor spend, so a tool
// gone from the shop's plan does not keep its operation holding the queue -
// each portion it runs is checked against the plan in the worker (I-154).
export async function checkAccess({registry, toolId, level, subject = {kind: 'system', id: null}, rights = null, field = null, plan = true}) {
  if (toolId === ALL_TOOLS) {
    if (!LEVELS.includes(level)) {
      throw new AccessDeniedError('level_not_offered', `"${level}" is not a level`, {toolId, level});
    }
    if (subject.kind === 'system') return {tool: null, level, subject};
    const code = rights ? refusalOfAll(rights) : 'no_rights';
    if (code) throw refused(code, toolId, level);
    return {tool: null, level, subject};
  }

  const tool = registry.get(toolId);
  if (!tool) {
    throw new AccessDeniedError('unknown_tool', `Tool "${toolId}" is not in this shop's registry`, {toolId, level});
  }
  if (!tool.levels.includes(level)) {
    throw new AccessDeniedError('level_not_offered', `Tool "${toolId}" has no "${level}" level`, {toolId, level});
  }
  if (tool.stage === 'retired') {
    throw new AccessDeniedError('tool_retired', `Tool "${toolId}" is retired`, {toolId, level});
  }
  if (subject.kind !== 'system') {
    const code = rights ? refusalOf(rights, tool, level) : 'no_rights';
    if (code) throw refused(code, toolId, level);
    if (field !== null && level === 'read+write') {
      const fieldCode = fieldRefusalOf(rights, field);
      if (fieldCode) throw refused(fieldCode, toolId, level);
    }
  }
  if (!plan) return {tool, level, subject};

  const availability = await registry.availability();
  const shopCode = shopRefusalOf(availability, tool);
  if (shopCode) throw refused(shopCode, toolId, level, availability?.plan.handle ?? null);
  return {tool, level, subject};
}
