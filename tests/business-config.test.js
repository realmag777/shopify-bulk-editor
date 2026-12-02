// The settings of the service's owner, config/business.json (AUTOPILOT §4;
// stage 7, step 1): the file in the repository is valid and says what D-124
// decided, with the safest defaults for the open questions; every wrong value
// is refused with a message naming its key; a missing or an unknown key is
// refused; the plans' tool lists are checked against the tool registry and
// may not name a tool of the lab; the overdraft cannot be switched on before
// it is built (D-124 item 7).

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {
  BUSINESS_FILE,
  BusinessConfigError,
  loadBusinessConfig,
  parseBusinessConfig,
  planOf,
} from '../src/core/points/business.js';
import {loadCoreTools} from '../src/core/tools/registry.js';
import {caught} from './helpers/env.js';

const raw = () => JSON.parse(readFileSync(BUSINESS_FILE, 'utf8'));
const tools = () => loadCoreTools();
const parse = (content) => parseBusinessConfig(content, {tools: tools()});

// A copy of the real file with one change at `dotted`: set to `value`, or
// removed with {remove: true}.
function edited(dotted, value, {remove = false} = {}) {
  const copy = raw();
  const keys = dotted.split('.');
  const last = keys.pop();
  const parent = keys.reduce((node, key) => node[key], copy);
  if (remove) delete parent[last];
  else parent[last] = value;
  return copy;
}

function refusal(content, options = {tools: tools()}) {
  const error = caught(() => parseBusinessConfig(content, options));
  assert.ok(error instanceof BusinessConfigError, `refused, got ${error}`);
  return error.message;
}

test('the file in the repository is valid and says what D-124 decided; the open questions stand at their safest', () => {
  const business = loadBusinessConfig({tools: tools()});
  assert.equal(business.plans.default, 'free');
  assert.equal(business.plans.handles.free.points, 500, 'D-124 item 1');
  assert.equal(business.plans.handles.paid.points, 5000);
  assert.equal(business.plans.handles.free.tools, '*', 'D-124 item 4: every tool on every plan');
  assert.equal(business.plans.handles.paid.tools, '*');
  assert.equal(business.lowPointsWarningPercent, 10, 'D-124 item 5');
  assert.equal(business.planCheck.copyMaxAgeMinutes, 60, 'D-124 item 3');
  assert.deepEqual(Object.keys(business.planCheck).sort(), ['copyMaxAgeMinutes', 'directOnCellEdit', 'feedIntervalSeconds'], 'the bulk confirm always asks directly (R-52)');
  assert.equal(business.planCheck.directOnCellEdit, false, 'Q-065');
  assert.equal(business.overdraft.enabled, false, 'D-124 item 7');
  assert.equal(business.overdraft.defaultMonthlyCap, 0);
  // The defaults of the open questions: the fewer points, the safer (AUTOPILOT §4).
  assert.equal(business.trial.ownCycle, false, 'Q-066');
  assert.equal(business.trial.points, null);
  assert.equal(business.leaveToFree.onPaidEndEarly, 'cut', 'Q-068');
  assert.equal(business.leaveToFree.onPaidCycleEnd, 'cut', 'Q-069');
  // Not switches any more (C-3): the one variant built is in the code.
  assert.deepEqual(Object.keys(business.trial).sort(), ['ownCycle', 'points']);
  assert.deepEqual(Object.keys(business.leaveToFree).sort(), ['onPaidCycleEnd', 'onPaidEndEarly']);
  assert.equal(business.freeCycle, undefined);
  assert.equal(business.lab.exitNoticeDays, 10);
  assert.ok(Object.isFrozen(business) && Object.isFrozen(business.plans.handles.free) && Object.isFrozen(business.leaveToFree));
});

test('a wrong value is refused, naming its key', () => {
  const cases = [
    ['plans.handles.free.points', -1],
    ['plans.handles.free.points', 1.5],
    ['plans.handles.free.points', '500'],
    ['plans.handles.free.price_note', 0],
    ['plans.default', 'gold'],
    ['trial.own_cycle', 'no'],
    ['trial.points', -5],
    ['leave_to_free.on_paid_end_early', null],
    ['leave_to_free.on_paid_end_early', 'fresh'],
    ['leave_to_free.on_paid_cycle_end', 'keep_until_cycle_end'],
    ['low_points_warning_percent', 101],
    ['plan_check.copy_max_age_minutes', 0],
    ['plan_check.feed_interval_seconds', 5],
    ['plan_check.direct_on_cell_edit', 'yes'],
    ['overdraft.default_monthly_cap', -1],
    ['lab.exit_notice_days', 9],
  ];
  for (const [dotted, value] of cases) {
    const message = refusal(edited(dotted, value));
    assert.ok(message.includes(`"${dotted}"`), `${dotted} = ${JSON.stringify(value)}: ${message}`);
  }
});

test('a missing key and an unknown key are refused - a typo does not leave a default in force', () => {
  assert.match(refusal(edited('low_points_warning_percent', undefined, {remove: true})), /"the file\.low_points_warning_percent" is missing/);
  assert.match(refusal(edited('leave_to_free.on_paid_cycle_end', undefined, {remove: true})), /"leave_to_free\.on_paid_cycle_end" is missing/);
  assert.match(refusal(edited('low_point_warning_percent', 10)), /"the file\.low_point_warning_percent" is not a known key/);
  assert.match(refusal(edited('trial.own_cycles', true)), /"trial\.own_cycles" is not a known key/);
  assert.match(refusal(edited('plans.handles.free.point', 5)), /"plans\.handles\.free\.point" is not a known key/);
  assert.match(refusal(edited('billing', undefined, {remove: true})), /"the file\.billing" is missing/);
  assert.match(refusal(edited('billing.enabled', undefined, {remove: true})), /"billing\.enabled" is missing/);
  assert.match(refusal(edited('billing.on', true)), /"billing\.on" is not a known key/);
});

// The switch of D-129: the repository's file has it off (the open edition);
// on or off is what the code reads, nothing else is accepted.
test('billing.enabled - off in the file of the repository, a yes or a no only (D-129)', () => {
  const source = JSON.parse(readFileSync(path.resolve('config/business.json'), 'utf8'));
  assert.equal(source.billing.enabled, false);
  assert.equal(parse(edited('billing.enabled', true)).billing.enabled, true);
  assert.equal(parse(edited('billing.enabled', false)).billing.enabled, false);
  assert.match(refusal(edited('billing.enabled', 'no')), /"billing\.enabled"/);
});

// The Director's C-3: a switch offers only the default, the recommended and
// the decided variant; a key that was a switch and is not any more stops the
// start with words that say what is built and which question to answer.
test('a variant that is not built stops the start with words naming its question (C-3)', () => {
  for (const [dotted, value, question] of [
    ['trial.on_resume', 'remaining', 'Q-070'],
    ['trial.on_resume', 'full', 'Q-070'],
    ['leave_to_free.on_trial_cancel', 'keep_until_cycle_end', 'Q-068'],
    ['free_cycle', {spent_counts: 'free_only'}, 'Q-068'],
    ['plan_check.direct_on_bulk_confirm', false, 'Q-065'],
    ['plan_check.direct_on_bulk_confirm', true, 'Q-065'],
  ]) {
    const message = refusal(edited(dotted, value));
    assert.match(message, new RegExp(`"${dotted.replace('.', '\\.')}" is not a setting any more: .*not built - see ${question}`), `${dotted} = ${JSON.stringify(value)}: ${message}`);
  }
});

test('a plan names only tools the registry has, never a tool of the lab', () => {
  assert.match(refusal(edited('plans.handles.paid.tools', ['catalog.view', 'catalog.price.magic'])), /"plans\.handles\.paid\.tools" names "catalog\.price\.magic"/);
  const listed = parse(edited('plans.handles.free.tools', ['catalog.view', 'catalog.edit.inline']));
  assert.deepEqual([...listed.plans.handles.free.tools], ['catalog.view', 'catalog.edit.inline']);
  assert.match(refusal(edited('plans.handles.free.tools', [])), /"plans\.handles\.free\.tools" must be/);
  assert.match(refusal(edited('plans.handles.Free_Plan', {points: 1, tools: '*', price_note: ''})), /"plans\.handles\.Free_Plan" is not a plan handle/);
  // The core has no lab tool today; a registry that has one.
  const withLab = new Map(tools().map((tool) => [tool.id, tool.stage]));
  withLab.set('recon.target.watch', 'lab');
  assert.match(
    refusal(edited('plans.handles.paid.tools', ['catalog.view', 'recon.target.watch']), {tools: withLab}),
    /"plans\.handles\.paid\.tools" names "recon\.target\.watch", a tool of the lab/
  );
});

test('the overdraft cannot be switched on before it is built, nor priced by the file alone (D-124 item 7)', () => {
  assert.match(refusal(edited('overdraft.enabled', true)), /"overdraft\.enabled" cannot be true yet/);
  assert.match(refusal(edited('overdraft.price_per_1000_points', 5)), /"overdraft\.price_per_1000_points" must be null/);
});

test('the file that cannot be read or is not JSON stops the start with words, not a stack', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sbe-business-'));
  try {
    const missing = caught(() => loadBusinessConfig({file: path.join(dir, 'none.json')}));
    assert.ok(missing instanceof BusinessConfigError);
    assert.match(missing.message, /cannot be read/);
    const broken = path.join(dir, 'broken.json');
    writeFileSync(broken, '{"plans": ');
    const notJson = caught(() => loadBusinessConfig({file: broken}));
    assert.ok(notJson instanceof BusinessConfigError);
    assert.match(notJson.message, /is not valid JSON/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('a plan by its handle; no subscription - the default; an unknown handle - the default, marked unknown', () => {
  const business = parse(raw());
  assert.equal(planOf(business, 'paid').points, 5000);
  assert.equal(planOf(business, 'paid').known, true);
  assert.equal(planOf(business, null).handle, 'free');
  assert.equal(planOf(business, null).known, true);
  const stranger = planOf(business, 'pro-2027');
  assert.equal(stranger.handle, 'free');
  assert.equal(stranger.known, false);
});

test('a value in the file changes what the code reads - no number of points is in the code', () => {
  assert.equal(planOf(parse(edited('plans.handles.free.points', 750)), null).points, 750);
  assert.equal(parse(edited('low_points_warning_percent', 25)).lowPointsWarningPercent, 25);
  assert.equal(parse(edited('leave_to_free.on_paid_cycle_end', 'fresh')).leaveToFree.onPaidCycleEnd, 'fresh');
});

// The web process and the worker read the file when they start, before any
// work, and a wrong file stops them with its words (R-40): the start itself
// cannot run in a test - it needs .env, the database and Redis - so its
// source is held to it instead.
const START_FILES = ['src/server.js', 'src/worker.js'];
const READING = 'getBusinessConfig({tools: loadCoreTools()})';
const WORDS = "error.name === 'BusinessConfigError' ? error.message : (error.stack ?? error.message)";

function startReadsTheFile(file, source) {
  const main = source.slice(source.indexOf('async function main()'));
  assert.match(source, /import \{getBusinessConfig(, billingEnabled)?\} from '\.\/core\/points\/business\.js';/, `${file}: imports the reading`);
  const read = main.indexOf(READING);
  assert.ok(read > 0, `${file}: main() reads the file with the tool registry`);
  const database = main.indexOf('assertDatabaseServers(');
  assert.ok(database > 0 && read < database, `${file}: before the database`);
  const stop = main.slice(main.indexOf('main().catch('));
  assert.ok(stop.includes(WORDS), `${file}: the file's words, not a stack`);
  assert.match(stop, /process\.exit\(1\)/, `${file}: and the process stops`);
}

test('web and the worker read the file at start, before the database, and stop on a wrong one with its words, not a stack', () => {
  for (const file of START_FILES) startReadsTheFile(file, readFileSync(path.resolve(file), 'utf8'));
});

// The reverse experiment of the check above, kept with it: each way of
// breaking the start is caught.
test('the check of the start catches a start that does not read the file, reads it late, or stops with a stack', () => {
  for (const file of START_FILES) {
    const source = readFileSync(path.resolve(file), 'utf8');
    const broken = {
      'not read': source.replace(READING, '{plans: {handles: {}, default: null}}'),
      'read after the database': source.replace(`const business = ${READING};`, 'const business = {plans: {handles: {}}};')
        .replace('await assertDatabaseServers(config, {log});', `await assertDatabaseServers(config, {log});\n  ${READING};`),
      'a stack': source.replace(WORDS, '(error.stack ?? error.message)'),
      'goes on': source.replace(/(main\(\)\.catch\([\s\S]*?)process\.exit\(1\);/, '$1'),
    };
    for (const [how, text] of Object.entries(broken)) {
      assert.notEqual(text, source, `${file}, ${how}: the break applies`);
      assert.throws(() => startReadsTheFile(file, text), assert.AssertionError, `${file}, ${how}: caught`);
    }
  }
});
