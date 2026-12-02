// The tool registry (D-089, docs/mintwort-platform-foundations.md, section 1).
//
// Every action of the product is a tool, described once. The panel, the check
// of access, the price in points and - later - the MCP server all read that
// one description; an action that works but is not described here cannot be
// made (§1.1). Stage 5, step 1 lays the registry down with the tool that
// already exists, the edit of a cell; each later tool comes with its own step.
//
// Same shape as the field registry (core/fields/registry.js): core tools in a
// JSON file of ours - a broken one stops the process, it is a bug to fix -
// and an extension's tools through the `tools.registry` filter, which the
// extension loader gates per shop: a tool of an extension the shop has not
// enabled is not in that shop's registry at all. A bad or duplicate extension
// tool is dropped with a warning, as a bad extension field is.
//
// Which plans a tool is open on is not in the description: plans and their
// tools are data keyed by Shopify's plan id (stage 7; Q-043, D-090) - in
// config/business.json; a shop's registry reads its plan and its lab once per
// context (shopAvailability) for the one check.

import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {getBusinessConfig, currentPlanOf, billingEnabled} from '../points/business.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const CORE_TOOLS_FILE = path.join(HERE, 'tools.json');

// Tools of the core that other modules name.
export const CORE_TOOLS = Object.freeze({
  VIEW: 'catalog.view',
  INLINE_EDIT: 'catalog.edit.inline',
  BULK_EDIT: 'catalog.bulk.edit',
  BULK_ROLLBACK: 'catalog.bulk.rollback',
  ACCESS: 'access.manage',
  // The inbox of events (stage 8, step 1; foundations §5).
  INBOX: 'inbox.events',
  // The source of the catalogue's checks (stage 8, step 3).
  CHECKS: 'catalog.checks',
});

// The levels of access (§2.1). `none` is the absence of both, not a level a
// tool offers. `read+write` includes reading.
export const ACCESS_LEVELS = Object.freeze(['read', 'read+write']);

// The life of a tool (§1.5): the lab, then a plan, then on its way out.
export const TOOL_STAGES = Object.freeze(['lab', 'tier', 'retiring', 'retired']);

// The stages whose tool may say when it leaves (stage 8, step 4; §1.5 item3,
// 5): `lab: {notice, exitsAt, toPlans}` - the yellow plate's words, the day
// it leaves (YYYY-MM-DD, UTC) and the plans it goes to. The stage itself
// moves by a hand edit of the registry on that day; the date only tells.
export const LAB_NOTICE_STAGES = Object.freeze(['lab', 'retiring']);
const DAY_MS = 24 * 3600_000;
const EXIT_DATE = /^\d{4}-\d{2}-\d{2}$/;
// How much earlier than exit_notice_days the shops' notices open: the look
// at them comes every so often (workers/sync.js, lab_notices) - a test holds
// the look's term and the tick's hour inside it (R-160).
export const LAB_NOTICE_MARGIN_MS = DAY_MS;

// The moment the tool leaves, ms - the start of its day in UTC - or null.
export function labExitAt(tool) {
  const date = tool?.lab?.exitsAt;
  if (typeof date !== 'string' || !EXIT_DATE.test(date)) return null;
  const at = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === date ? at : null;
}

// The problems of a tool's `lab`, empty when there is none or it is usable.
function labProblems(tool) {
  if (tool.lab === undefined) return [];
  const lab = tool.lab;
  const problems = [];
  if (!LAB_NOTICE_STAGES.includes(tool.stage)) problems.push(`lab is for a tool of the stages ${LAB_NOTICE_STAGES.join(', ')}`);
  if (!lab || typeof lab !== 'object' || Array.isArray(lab)) return [...problems, 'lab must be {notice, exitsAt, toPlans}'];
  if (typeof lab.notice !== 'string' || lab.notice.trim().length === 0) problems.push('lab.notice is required');
  if (labExitAt(tool) === null) problems.push('lab.exitsAt must be a day, YYYY-MM-DD');
  if (!Array.isArray(lab.toPlans) || lab.toPlans.some((plan) => typeof plan !== 'string' || plan.length === 0)) {
    problems.push('lab.toPlans must be a list of plan handles');
  }
  return problems;
}

// Whether the tool leaves sooner than the notice the shops are owed (§1.5
// item5) - exit_notice_days and the margin of the window that opens it (R-161
// a): the days left, or null. A warning to the one who wrote the date, not a
// refusal: the stage is the registry's to change.
export function labExitTooSoon(tool, {now, exitNoticeDays}) {
  const at = labExitAt(tool);
  if (at === null || at <= now) return null;
  const left = at - now;
  return left < exitNoticeDays * DAY_MS + LAB_NOTICE_MARGIN_MS ? Math.floor(left / DAY_MS) : null;
}

// Whether the tool's day has come and gone with its stage the same - the hand
// edit of the registry not made (R-161 b).
export function labExitPassed(tool, {now}) {
  const at = labExitAt(tool);
  return at !== null && at <= now;
}

// What a tool changes. Writing to the catalogue requires a preview (§1.2).
export const TOOL_WRITES = Object.freeze(['catalog', 'none']);

// How the person sees what will be written before it is: a cell shows the
// value being typed; an operation shows a list of "was -> becomes".
export const TOOL_PREVIEWS = Object.freeze(['none', 'cell', 'diff']);

// false, or how it is undone: by the change journal's old values.
export const TOOL_REVERSIBLE = Object.freeze([false, 'journal']);

// Dotted machine names (§1.2): catalog.price.bulk, recon.target.watch. It
// fits batches.tool_id, VARCHAR(64).
const TOOL_ID = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

function isSchema(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && typeof value.type === 'string';
}

// Returns a list of problems, empty when the description is usable.
export function validateTool(tool) {
  const problems = [];
  if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return ['not an object'];

  if (typeof tool.id !== 'string' || tool.id.length > 64 || !TOOL_ID.test(tool.id)) {
    problems.push('id must be dotted lower-case words, like catalog.edit.inline, at most 64 characters');
  }
  if (typeof tool.title !== 'string' || tool.title.length === 0) problems.push('title is required');
  // Not cosmetic: the agent reads this as the tool's documentation (§1.2).
  if (typeof tool.description !== 'string' || tool.description.length === 0) problems.push('description is required');
  if (!TOOL_STAGES.includes(tool.stage)) problems.push(`stage must be one of ${TOOL_STAGES.join(', ')}`);

  const levels = Array.isArray(tool.levels) ? tool.levels : null;
  if (!levels || levels.length === 0 || levels.some((level) => !ACCESS_LEVELS.includes(level)) ||
    new Set(levels).size !== levels.length || !levels.includes('read')) {
    problems.push(`levels must be read, or read and read+write (${ACCESS_LEVELS.join(', ')})`);
  }

  const cost = tool.cost;
  if (!cost || typeof cost !== 'object' || !Number.isInteger(cost.points) || cost.points < 0 ||
    typeof cost.unit !== 'string' || cost.unit.length === 0) {
    problems.push('cost must be {points: a whole number from 0, unit: what is counted}');
  }

  if (!TOOL_WRITES.includes(tool.writes)) problems.push(`writes must be one of ${TOOL_WRITES.join(', ')}`);
  if (!TOOL_PREVIEWS.includes(tool.preview)) problems.push(`preview must be one of ${TOOL_PREVIEWS.join(', ')}`);
  // §1.2: for everything that writes to the catalogue, a preview is required.
  if (tool.writes === 'catalog' && tool.preview === 'none') problems.push('a tool that writes to the catalogue needs a preview');
  if (tool.writes === 'catalog' && Array.isArray(levels) && !levels.includes('read+write')) {
    problems.push('a tool that writes to the catalogue needs the read+write level');
  }

  if (!TOOL_REVERSIBLE.includes(tool.reversible)) problems.push('reversible must be false or "journal"');
  if (typeof tool.mcp !== 'boolean') problems.push('mcp must be true or false');
  if (!isSchema(tool.input)) problems.push('input must be a schema with a type');
  if (!isSchema(tool.output)) problems.push('output must be a schema with a type');
  problems.push(...labProblems(tool));

  return problems;
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

function normaliseTool(tool) {
  return deepFreeze({
    ...structuredClone({...tool, ext: undefined}),
    // Set by the extension loader on tools an extension contributed; core
    // tools have null.
    ext: tool.ext ?? null,
  });
}

let coreToolsCache = null;
// Tests only: the core's tools from another file (resetCoreToolsCache).
let coreToolsFile = CORE_TOOLS_FILE;

export function loadCoreTools(file = coreToolsFile) {
  if (file === coreToolsFile && coreToolsCache) return coreToolsCache;

  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  const tools = parsed.tools ?? [];
  const seen = new Set();

  for (const tool of tools) {
    const problems = validateTool(tool);
    if (seen.has(tool?.id)) problems.push('id is used twice');
    if (problems.length > 0) {
      // Our own file: a broken one is a bug to fix before the process runs.
      throw new Error(`Core tool "${tool?.id ?? '?'}" is invalid: ${problems.join('; ')}`);
    }
    seen.add(tool.id);
  }

  const result = Object.freeze(tools.map(normaliseTool));
  if (file === coreToolsFile) coreToolsCache = result;
  return result;
}

// The points a core tool costs a unit of its work (stage 7, step 3; R-85;
// foundations §1.2, §3.2): data of tools.json, not code - an edit of a cell
// and a mass operation a product each today, the rollback nothing. A tool of
// the core: no extension may redefine one (buildToolRegistry).
export function coreToolCost(toolId) {
  const tool = loadCoreTools().find((one) => one.id === toolId);
  if (!tool) throw new Error(`Not a tool of the core: ${toolId}`);
  // BILLING - off in the open edition (D-129): nothing costs points, nothing
  // is reserved or spent. The price stays in tools.json for billing on.
  if (!billingEnabled()) return 0;
  return tool.cost.points;
}

// The points a tool of the registry costs a unit of its work, as charged now:
// its price, or 0 while billing is off (D-129).
export function toolPrice(tool) {
  return billingEnabled() ? (tool?.cost.points ?? 0) : 0;
}

export class ToolRegistry {
  #byId;
  #ordered;
  #availability;

  // `availability` - a function that reads what the shop may use beyond the
  // rights of people (shopAvailability); none - a registry of no shop, whose
  // every check is refused (check.js, no_plan).
  constructor(tools, {availability = null} = {}) {
    this.#byId = new Map(tools.map((tool) => [tool.id, tool]));
    this.#ordered = Object.freeze([...tools]);
    this.#availability = availability;
  }

  get size() {
    return this.#ordered.length;
  }

  has(id) {
    return this.#byId.has(id);
  }

  get(id) {
    return this.#byId.get(id) ?? null;
  }

  list() {
    return this.#ordered;
  }

  // The shop's plan and its tools of the lab switched on, or null.
  async availability() {
    return this.#availability ? this.#availability() : null;
  }
}

// What a shop may use beyond the rights of people (stage 7, step 2;
// foundations §1.5, §3.2): its plan - the tools config/business.json gives it
// - and the tools of the lab it switched on.
//   - The plan is the copy of the subscription (D-125): `trial` or `active` -
//     the plan of its handle; `none`, frozen (the feed's mark, step 4c) or no
//     copy - the default plan (I-154). A handle the file does not know - the default plan, and a
//     warning once a process for that handle: a plan made in the Partner
//     Dashboard and not written in the file.
//   - Read once per context of the shop - a request in web, a turn of a job in
//     the write worker (up to ten edits and one portion) - and kept with that
//     object: every registry built in it sees the same (R-60 a, R-62 a). A new
//     context reads afresh.
//   - A read that fails is thrown - a 500 in web, the job run again in the
//     worker - never taken for the default plan or an empty lab: a moment's
//     trouble with the database must not refuse, nor stop an operation for
//     good (R-62 c).
const availabilityOfContext = new WeakMap();
const unknownHandlesWarned = new Set();

export function shopAvailability(ctx, {log = null} = {}) {
  if (!availabilityOfContext.has(ctx)) {
    const reading = readShopAvailability(ctx, log);
    availabilityOfContext.set(ctx, reading);
    // A failed read is not kept: the next ask in the same context reads again.
    reading.catch(() => availabilityOfContext.delete(ctx));
  }
  return availabilityOfContext.get(ctx);
}

// Forgotten for this context (stage 7, step 4b; R-62 d, R-88): after a direct
// check of the plan before a confirmation, so that the second check of access
// in the same request sees the plan just written, not the one read by the
// guard before it.
export function forgetShopAvailability(ctx) {
  availabilityOfContext.delete(ctx);
}

async function readShopAvailability(ctx, log) {
  const business = getBusinessConfig();
  const [copy, lab] = await Promise.all([ctx.points.plan(), ctx.repo.lab.enabled()]);
  // Frozen by Shopify - the feed's mark of its own (step 4c; R-108): the
  // default plan, as I-154 has it for a frozen subscription.
  const plan = currentPlanOf(business, copy);
  const handle = plan.known ? plan.handle : copy.handle;
  if (!plan.known && !unknownHandlesWarned.has(handle)) {
    unknownHandlesWarned.add(handle);
    (log ?? ctx.log)?.warn('Plan not in config/business.json: the shop is on the default plan', {handle, default: plan.handle});
  }
  return makeAvailability({handle: plan.handle, known: plan.known, tools: plan.tools, lab, plans: business.plans.handles});
}

// The shape the one check reads; tests make one of their own.
export function makeAvailability({handle, known = true, tools, lab = [], plans = {}}) {
  return Object.freeze({
    plan: Object.freeze({handle, known, tools}),
    lab: lab instanceof Set ? lab : new Set(lab),
    plans,
  });
}

// The registry for a shop context. Not cached per process, as the field
// registry is not: an extension's tools depend on what that shop has enabled.
// A caller that needs it many times in one request keeps it on its own; the
// shop's plan and lab it reads only when a check asks, once per context.
export async function buildToolRegistry({hooks = null, ctx = null, log = null} = {}) {
  const tools = [...loadCoreTools()];
  const seen = new Set(tools.map((tool) => tool.id));

  let candidates = [];
  if (hooks) {
    const filtered = await hooks.applyFilters('tools.registry', [], ctx);
    candidates = Array.isArray(filtered) ? filtered : [];
  }

  for (const candidate of candidates) {
    // A tool of the core, or one contributed twice. Overwriting would let an
    // extension redefine catalog.edit.inline for everyone.
    if (seen.has(candidate?.id)) {
      log?.warn('Tool ignored: id already in the registry', {tool: candidate?.id ?? null, ext: candidate?.ext ?? null});
      continue;
    }
    const problems = validateTool(candidate);
    if (problems.length > 0) {
      log?.warn('Tool ignored: invalid description', {tool: candidate?.id ?? null, ext: candidate?.ext ?? null, problems});
      continue;
    }
    seen.add(candidate.id);
    tools.push(normaliseTool(candidate));
  }
  warnExitsTooSoon(tools, log);

  return new ToolRegistry(tools, {availability: ctx ? () => shopAvailability(ctx, {log}) : null});
}

// A tool that leaves sooner than the notice of config/business.json: a
// warning once a process for the tool and its day (§1.5 item5; R-154). The
// process's clock: a word to the one who wrote the date, nothing is compared
// with another process's time.
// Its day gone with the stage the same: a warning of its own, once too.
const exitsWarned = new Set();
function warnExitsTooSoon(tools, log) {
  if (!log) return;
  const now = Date.now();
  for (const tool of tools) {
    if (!tool.lab) continue;
    if (labExitPassed(tool, {now})) {
      const key = `${tool.id}:${tool.lab.exitsAt}:passed`;
      if (exitsWarned.has(key)) continue;
      exitsWarned.add(key);
      log.warn('A tool\'s day to leave has passed, its stage is the same: change it in the registry', {tool: tool.id, stage: tool.stage, exitsAt: tool.lab.exitsAt});
      continue;
    }
    const key = `${tool.id}:${tool.lab.exitsAt}`;
    if (exitsWarned.has(key)) continue;
    const exitNoticeDays = getBusinessConfig().lab.exitNoticeDays;
    const days = labExitTooSoon(tool, {now, exitNoticeDays});
    if (days === null) continue;
    exitsWarned.add(key);
    log.warn('A tool leaves sooner than the notice owed to the shops', {tool: tool.id, exitsAt: tool.lab.exitsAt, daysLeft: days, exitNoticeDays});
  }
}

// Tests only. `file` - the core's tools read from there until the next reset
// (a price changed for a test of points, R-85).
export function resetCoreToolsCache(file = CORE_TOOLS_FILE) {
  coreToolsCache = null;
  coreToolsFile = file;
}
