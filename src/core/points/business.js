// The settings of the service's owner (docs/AUTOPILOT.md §4): the plans and
// their points, the trial, leaving for Free, the warning threshold, how often a
// shop's plan is checked, the overdraft beyond the plan and the lab. One JSON
// file the owner edits himself - config/business.json - and what each key
// means beside it: config/business.README.md.
//
// A wrong value stops the process with a message naming the key: a service
// running on a mistyped number of points is worse than one that does not
// start. A key the file does not know is refused too - a typo would otherwise
// leave the default quietly in force. No secret ever goes in this file; those
// are in .env.

import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// SBE_TEST_BUSINESS_FILE: the tests' own copy, set by their global setup - the
// suite keeps testing plans and points with billing on, whatever the open
// edition's file says (D-129). Nothing else sets it.
export const BUSINESS_FILE = process.env.SBE_TEST_BUSINESS_FILE || path.resolve(HERE, '..', '..', '..', 'config', 'business.json');

// All tools of the plan's shop that are not in the lab (D-124 item 4: every
// tool on every plan for now). A lab tool is open on every plan anyway, once
// the shop switches it on (foundations §1.5).
export const ALL_PLAN_TOOLS = '*';

// A switch of this file offers only the safe default, the variant the
// engineer and the reviewer recommend, and what Rostislav has decided (the
// Director's C-3, approved by Rostislav 16.10): every other variant would be
// one more branch of the code that counts money. Where the default and the
// recommendation are one and nothing else is decided there is no switch at
// all - the rule is in the code and in DECISIONS (I-152).

// The app removed on a paid plan in the middle of its cycle (Q-068): cut the
// balance, or keep it to the end of the cycle that was paid for. A trial
// cancelled is always cut (no switch: Q-068 variant 2 is not built).
export const LEAVE_RULES = Object.freeze(['cut', 'keep_until_cycle_end']);

// A paid plan that ended on its own in the middle of a Free month (Q-069):
// the Free plan's points at once, or the cut of Q-068.
export const PAID_END_RULES = Object.freeze(['cut', 'fresh']);

// Keys that were switches and are not any more: the rule is in the code, the
// other variants are not built (C-3). Met in the file - refused with words.
const NOT_BUILT = Object.freeze({
  'trial.on_resume': 'a later piece of a trial gets what is left of it ("remaining"); "none" and "full" are not built - see Q-070',
  'leave_to_free.on_trial_cancel': 'a trial cancelled is cut; keeping its points to the end of the trial is not built - see Q-068',
  free_cycle: 'the Free month counts every spend since it began, on any plan; counting only the spends on Free is not built - see Q-068',
  'plan_check.direct_on_bulk_confirm': 'the plan is always asked of Shopify directly when a bulk operation is confirmed (D-124 item 3); not asking is not built - see Q-065',
});

const MAX_POINTS = 10_000_000;
// A plan's handle as Shopify gives it in activeSubscription.items[].handle.
// Its length is not documented: 64 is ours, and the columns that keep a
// handle are that wide (core/006, R-37) - to be checked against a real handle
// once the app can have a paid plan (Q-064).
export const PLAN_HANDLE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const HANDLE = PLAN_HANDLE;

export class BusinessConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BusinessConfigError';
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (key, words) => {
  throw new BusinessConfigError(`config/business.json: "${key}" ${words}`);
};

function wholeNumber(value, key, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) fail(key, `must be a whole number from ${min} to ${max}`);
  return value;
}

function yesNo(value, key) {
  if (typeof value !== 'boolean') fail(key, 'must be true or false');
  return value;
}

function oneOf(value, key, allowed) {
  if (!allowed.includes(value)) fail(key, `must be one of: ${allowed.join(', ')}`);
  return value;
}

// The object at `key` with exactly these keys - none missing, none unknown.
// `key` 'the file' - the top level.
function section(value, key, names) {
  if (!isObject(value)) fail(key, 'must be an object');
  for (const name of Object.keys(value)) {
    const dotted = key === 'the file' ? name : `${key}.${name}`;
    if (NOT_BUILT[dotted]) fail(dotted, `is not a setting any more: ${NOT_BUILT[dotted]}`);
    if (!names.includes(name)) fail(`${key}.${name}`, `is not a known key (known: ${names.join(', ')})`);
  }
  for (const name of names) {
    if (!(name in value)) fail(`${key}.${name}`, 'is missing');
  }
  return value;
}

// `tools` - the core tools by id: their stage. A plan lists tools of the
// registry, never one of the lab: a lab tool is open on every plan anyway once
// the shop switches it on (§1.5), so naming it in a plan is a mistake.
function planTools(value, key, tools) {
  if (value === ALL_PLAN_TOOLS) return ALL_PLAN_TOOLS;
  if (!Array.isArray(value) || value.length === 0) fail(key, `must be "${ALL_PLAN_TOOLS}" or a list of tool ids`);
  for (const id of value) {
    if (typeof id !== 'string') fail(key, 'must list tool ids as text');
    if (tools && !tools.has(id)) fail(key, `names "${id}", which is not in the tool registry`);
    if (tools && tools.get(id) === 'lab') fail(key, `names "${id}", a tool of the lab: those are open on every plan once switched on`);
  }
  return Object.freeze([...new Set(value)]);
}

function plans(value, tools) {
  section(value, 'plans', ['default', 'handles']);
  if (!isObject(value.handles) || Object.keys(value.handles).length === 0) fail('plans.handles', 'must name at least one plan');
  const handles = {};
  for (const [handle, plan] of Object.entries(value.handles)) {
    const key = `plans.handles.${handle}`;
    if (!HANDLE.test(handle)) fail(key, 'is not a plan handle (lower-case letters, digits, "-" and "_")');
    section(plan, key, ['points', 'tools', 'price_note']);
    if (typeof plan.price_note !== 'string') fail(`${key}.price_note`, 'must be text');
    handles[handle] = Object.freeze({
      handle,
      points: wholeNumber(plan.points, `${key}.points`, 0, MAX_POINTS),
      tools: planTools(plan.tools, `${key}.tools`, tools),
      priceNote: plan.price_note,
    });
  }
  if (!(value.default in handles)) fail('plans.default', 'must be one of plans.handles');
  return Object.freeze({default: value.default, handles: Object.freeze(handles)});
}

// The file's content, checked; a frozen object of the shape the code reads.
// `tools` - the core tools (loadCoreTools()), to check the plans' tool lists:
// a list of tool objects, or a Map of id -> stage. Without it the lists are
// checked for shape only.
export function parseBusinessConfig(raw, {tools = null} = {}) {
  const stages = tools === null ? null : (tools instanceof Map ? tools : new Map(tools.map((tool) => [tool.id, tool.stage])));
  const top = ['billing', 'plans', 'trial', 'leave_to_free', 'low_points_warning_percent', 'plan_check', 'overdraft', 'lab'];
  if (!isObject(raw)) throw new BusinessConfigError('config/business.json: must be a JSON object');
  section(raw, 'the file', top);
  // BILLING - off in the open edition (D-129): one switch. Off - no plan is
  // asked of Shopify, nothing costs points, every tool is open; the code of
  // plans and points stays whole and is not called. On - as it was built
  // (stage 7), with a Partner API client and plans in the Partner Dashboard.
  const billing = section(raw.billing, 'billing', ['enabled']);

  const trial = section(raw.trial, 'trial', ['own_cycle', 'points']);
  const leave = section(raw.leave_to_free, 'leave_to_free', ['on_paid_end_early', 'on_paid_cycle_end']);
  const check = section(raw.plan_check, 'plan_check', ['copy_max_age_minutes', 'feed_interval_seconds', 'direct_on_cell_edit']);
  const overdraft = section(raw.overdraft, 'overdraft', ['enabled', 'price_per_1000_points', 'default_monthly_cap']);
  const lab = section(raw.lab, 'lab', ['exit_notice_days']);

  // The overdraft is not built in stage 7 (D-124 item 7): switching it on in the
  // file must not look like it works.
  if (yesNo(overdraft.enabled, 'overdraft.enabled')) fail('overdraft.enabled', 'cannot be true yet: the overdraft beyond the plan is not built (D-124 item 7)');
  if (overdraft.price_per_1000_points !== null) fail('overdraft.price_per_1000_points', 'must be null until Rostislav sets the price');

  return Object.freeze({
    billing: Object.freeze({enabled: yesNo(billing.enabled, 'billing.enabled')}),
    plans: plans(raw.plans, stages),
    trial: Object.freeze({
      ownCycle: yesNo(trial.own_cycle, 'trial.own_cycle'),
      points: trial.points === null ? null : wholeNumber(trial.points, 'trial.points', 0, MAX_POINTS),
    }),
    leaveToFree: Object.freeze({
      onPaidEndEarly: oneOf(leave.on_paid_end_early, 'leave_to_free.on_paid_end_early', LEAVE_RULES),
      onPaidCycleEnd: oneOf(leave.on_paid_cycle_end, 'leave_to_free.on_paid_cycle_end', PAID_END_RULES),
    }),
    lowPointsWarningPercent: wholeNumber(raw.low_points_warning_percent, 'low_points_warning_percent', 0, 100),
    planCheck: Object.freeze({
      copyMaxAgeMinutes: wholeNumber(check.copy_max_age_minutes, 'plan_check.copy_max_age_minutes', 1, 24 * 60),
      feedIntervalSeconds: wholeNumber(check.feed_interval_seconds, 'plan_check.feed_interval_seconds', 15, 3600),
      directOnCellEdit: yesNo(check.direct_on_cell_edit, 'plan_check.direct_on_cell_edit'),
    }),
    overdraft: Object.freeze({
      enabled: false,
      pricePer1000Points: null,
      defaultMonthlyCap: wholeNumber(overdraft.default_monthly_cap, 'overdraft.default_monthly_cap', 0, MAX_POINTS),
    }),
    lab: Object.freeze({
      // At least ten days' notice before a lab tool leaves for a plan (§1.5 item 5).
      exitNoticeDays: wholeNumber(lab.exit_notice_days, 'lab.exit_notice_days', 10, 365),
    }),
  });
}

// The file read and checked. Unreadable or not JSON - the same refusal.
export function loadBusinessConfig({file = BUSINESS_FILE, tools = null} = {}) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new BusinessConfigError(`config/business.json: cannot be read (${error.code ?? error.message})`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new BusinessConfigError(`config/business.json: is not valid JSON (${error.message})`);
  }
  return parseBusinessConfig(raw, {tools});
}

let cached = null;

// The file read and checked once a process, at its start (src/server.js,
// src/worker.js): a wrong file stops the start, and a change to it needs a
// restart (config/business.README.md).
export function getBusinessConfig(options = {}) {
  if (cached === null) cached = loadBusinessConfig(options);
  return cached;
}

export function resetBusinessConfigCache() {
  cached = null;
}

// BILLING (D-129): whether plans and points are in force. Off in the open
// edition - every caller that charges, reserves or asks Shopify for a plan
// asks this first and steps aside.
export function billingEnabled(business = getBusinessConfig()) {
  return business.billing.enabled;
}

// The plan a handle names; a handle the file does not know - the default
// plan, marked unknown, so the caller can warn (a plan made in the Partner
// Dashboard and not yet written here). null - no subscription.
export function planOf(business, handle) {
  if (handle !== null && handle !== undefined && business.plans.handles[handle]) {
    return {...business.plans.handles[handle], known: true};
  }
  return {...business.plans.handles[business.plans.default], known: handle === null || handle === undefined};
}

// The plan the shop is on by its copy of the subscription (`copy` -
// shop_plans' row, or null): a trial or an active subscription's, unless
// Shopify froze it - then, as with none, the default (I-154; R-108). The one
// rule for the check of access (registry.js) and for what the panel shows.
export function currentPlanOf(business, copy) {
  const live = copy !== null && copy !== undefined && (copy.status === 'trial' || copy.status === 'active') && !copy.frozen;
  return planOf(business, live ? copy.handle : null);
}
