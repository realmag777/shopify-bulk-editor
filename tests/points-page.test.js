// The shop's points and plan in the panel (stage 7, step 5b; D-124 item 5,
// R-63, R-138…R-141): the banner of every page - red when the points are low,
// a warning when Shopify paused the subscription - with the button to the page
// of plans, opened at the top of the admin; what comes next to the points in
// words; the card and the owner's history on Home; the return from the page of
// plans - a check, its plan_handle never read; the points of a preview and its
// three ways out; the refusals of the plan; the lab's switches on Access; and
// what comes from the server as text, never markup (D-057). On the fake DOM;
// the server's answers are its routes' (tests/points-view.test.js).

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {installFakeDom} from './helpers/fake-dom.js';

const document = installFakeDom();
const lang = JSON.parse(readFileSync(new URL('../languages/en.json', import.meta.url), 'utf8'));
globalThis.SBE = {lang};

const requests = [];
let answer = () => new Response('{"error":"not_found"}', {status: 404});
globalThis.fetch = async (path, options = {}) => {
  requests.push({path, method: options.method ?? 'GET', body: options.body === undefined ? undefined : JSON.parse(options.body)});
  return answer(path, options);
};
const json = (body, status = 200) => new Response(JSON.stringify(body), {status});
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const opened = [];
globalThis.open = (url, target) => opened.push([url, target]);

const points = await import('../public/app/points.js');
const {api, ApiError, refusalText, planRefusalText, planName, toolAccess} = await import('../public/app/api.js');
const preview = await import('../public/app/operation-preview.js');
const {saveErrorText, resolveErrorText} = await import('../public/app/changes.js');
const {statusText} = await import('../public/app/operations.js');
const {drawLab} = await import('../public/app/access.js');

const PLANS = 'https://admin.shopify.com/store/sbe-dev-store/charges/sbe-dev/pricing_plans';
const PAYLOAD = '<img src=x onerror=alert(1)>';
const OPTIONS = {locale: 'en-US', timeZone: 'UTC'};

const state = (fields = {}) => ({
  balance: 340, reserved: 0, available: 340,
  cycle: {kind: 'free', handle: null, allotted: 500},
  renewal: {kind: 'free_month', at: '2026-11-01T10:00:00.000Z', points: 500},
  low: false, lowPercent: 10, upgrade: true,
  plan: {handle: 'free', known: true, status: 'none', frozen: false, checkedAt: null, checkedVia: null, failure: null, failedAt: null},
  plansUrl: PLANS,
  ...fields,
});
const texts = (root, selector) => [...root.querySelectorAll(selector)].map((element) => element.textContent);
const say = (key, ...args) => args.reduce((text, arg, i) => text.replace(`{${i}}`, arg), key.split('.').reduce((acc, part) => acc[part], lang));

// ─── Words ────────────────────────────────────────────────────────────────────

test('what comes next, in words, by its kind (R-138): a date where there is one, the plan ending, the joined trial; nothing for a freeze or no date', () => {
  const at = '2026-11-01T10:00:00.000Z';
  assert.equal(points.renewalText({kind: 'free_month', at, points: 500}, OPTIONS), say('points.renewal.on', 'Nov 1', '500'));
  assert.equal(points.renewalText({kind: 'paid_cycle', at, points: 5000}, OPTIONS), say('points.renewal.on', 'Nov 1', '5,000'));
  assert.equal(points.renewalText({kind: 'paid_month', at, points: 5000}, OPTIONS), say('points.renewal.on', 'Nov 1', '5,000'));
  assert.equal(points.renewalText({kind: 'trial_end', at, points: 5000}, OPTIONS), say('points.renewal.trial_end', 'Nov 1', '5,000'));
  assert.equal(points.renewalText({kind: 'after_first_paid_cycle', at: null, points: null}, OPTIONS), lang.points.renewal.after_first_paid_cycle);
  assert.equal(points.renewalText({kind: 'ends', at, points: 500}, OPTIONS), say('points.renewal.ends', 'Nov 1', '500'));
  for (const renewal of [{kind: 'frozen', at: null, points: null}, {kind: 'paid_cycle', at: null, points: 5000}, null]) {
    assert.equal(points.renewalText(renewal, OPTIONS), '', JSON.stringify(renewal));
  }
});

test('the button says "Upgrade plan" while a plan with more points exists, "Change plan" on the plan with the most (R-140)', () => {
  assert.equal(points.plansLabel(state()), lang.points.upgrade);
  assert.equal(points.plansLabel(state({upgrade: false})), lang.points.change_plan);
});

test('the plan in words; when it was checked - "not checked yet" for none or the feed\'s empty copy, and a failed check since', () => {
  assert.equal(points.planText({handle: 'free', status: 'none'}), say('points.plan', 'Free'));
  assert.equal(points.planText({handle: 'paid', status: 'trial'}), say('points.plan_trial', 'Paid'));
  assert.equal(points.planText({handle: 'free', status: 'active', frozen: true}), say('points.plan_frozen', 'Free'));
  assert.equal(points.checkedText({checkedAt: null}, OPTIONS), lang.points.not_checked);
  assert.equal(points.checkedText({checkedAt: '2026-10-17T04:00:00.000Z'}, OPTIONS), say('points.checked', '10/17/2026, 04:00 AM'));
  assert.equal(points.checkedText({checkedAt: '2026-10-17T04:00:00.000Z', failure: 'rate_limited', failedAt: '2026-10-17T05:00:00.000Z'}, OPTIONS),
    `${say('points.checked', '10/17/2026, 04:00 AM')} ${say('points.check_failed', '10/17/2026, 05:00 AM')}`);
  assert.equal(planName('paid'), 'Paid');
});

// ─── The banner ───────────────────────────────────────────────────────────────

test('the banner: hidden while there are points enough; red when low, with what comes next and the button; a warning when Shopify paused the subscription', () => {
  const banner = document.createElement('div');
  points.drawBanner(banner, state(), OPTIONS);
  assert.equal(banner.hidden, true);

  points.drawBanner(banner, state({low: true, available: 40}), OPTIONS);
  assert.equal(banner.hidden, false);
  assert.ok(banner.className.includes('sbe-points-banner--low'));
  assert.equal(banner.querySelector('.sbe-points-banner-text').textContent, `${say('points.low', '40')} ${say('points.renewal.on', 'Nov 1', '500')}`);
  const button = banner.querySelector('.sbe-points-plans');
  assert.equal(button.textContent, lang.points.upgrade);
  opened.length = 0;
  button.click();
  assert.deepEqual(opened, [[PLANS, '_top']], 'the page of plans at the top of the admin (R-141)');

  points.drawBanner(banner, state({low: true, available: 1}), OPTIONS);
  assert.ok(banner.textContent.startsWith(say('points.low_one', '1')));

  points.drawBanner(banner, state({plan: {...state().plan, frozen: true}}), OPTIONS);
  assert.ok(banner.className.includes('sbe-points-banner--frozen'));
  assert.equal(banner.querySelector('.sbe-points-banner-text').textContent, lang.points.frozen);

  // No address of the page of plans: no button rather than a guess.
  points.drawBanner(banner, state({low: true, plansUrl: null}), OPTIONS);
  assert.equal(banner.querySelector('.sbe-points-plans'), null);
  points.drawBanner(banner, null, OPTIONS);
  assert.equal(banner.hidden, true, 'no answer - nothing said');
});

// ─── Home ─────────────────────────────────────────────────────────────────────

test('the card of Home: the plan, what may be spent, the cycle, what running operations hold, what comes next, the button, when the plan was checked', () => {
  const card = document.createElement('section');
  points.drawCard(card, state({reserved: 160, available: 180, upgrade: false}), OPTIONS);
  assert.equal(card.hidden, false);
  assert.deepEqual(texts(card, 'p'), [
    say('points.plan', 'Free'),
    say('points.available', '180'),
    say('points.allotted.free', '500'),
    say('points.reserved', '160'),
    say('points.renewal.on', 'Nov 1', '500'),
    lang.points.not_checked,
  ]);
  assert.equal(card.querySelector('.sbe-points-plans').textContent, lang.points.change_plan);
  // Nothing held - no line of it; a paid cycle says its points.
  points.drawCard(card, state({cycle: {kind: 'paid', handle: 'paid', allotted: 5000}}), OPTIONS);
  assert.equal(card.querySelector('.sbe-points-reserved'), null);
  assert.equal(card.querySelector('.sbe-points-allotted').textContent, say('points.allotted.paid', '5,000'));
  points.drawCard(card, null, OPTIONS);
  assert.equal(card.querySelector('.sbe-points-error').textContent, lang.points.load_failed);
});

test('the history of the points (the owner\'s): newest first, who moved them - a person, an agent, Mintwort - and what came from the server as text (D-057)', async () => {
  const section = document.createElement('section');
  const rows = [
    {id: '3', at: '2026-10-17T04:10:00.000Z', kind: 'spend', balanceDelta: 40, reservedDelta: -50, balanceAfter: 340, reservedAfter: 0, cycleKey: 'free:0', toolId: 'catalog.bulk.edit', batchId: 12, changeId: null, who: {kind: 'name', text: PAYLOAD}, note: null},
    {id: '2', at: '2026-10-17T04:00:00.000Z', kind: 'reserve', balanceDelta: -50, reservedDelta: 50, balanceAfter: 300, reservedAfter: 50, cycleKey: 'free:0', toolId: 'catalog.edit.inline', batchId: null, changeId: 7, who: {kind: 'agent', text: 'key-1'}, note: PAYLOAD},
    {id: '1', at: '2026-10-01T10:00:00.000Z', kind: 'accrual', balanceDelta: 500, reservedDelta: 0, balanceAfter: 500, reservedAfter: 0, cycleKey: 'free:0', toolId: null, batchId: null, changeId: null, who: null, note: 'free:0'},
  ];
  answer = (path) => (path === '/api/points/history?page=1' ? json({total: 3, page: 1, perPage: 50, rows}) : json({error: 'not_found'}, 404));
  await points.drawHistory(section, OPTIONS);
  const lines = [...section.querySelectorAll('tr')].slice(1).map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent));
  assert.deepEqual(lines, [
    ['10/17/2026, 04:10 AM', '+40', '340', '0', `${lang.points.kind.spend} · ${say('points.history.operation', '12')}`, PAYLOAD, ''],
    ['10/17/2026, 04:00 AM', '-50', '300', '50', `${lang.points.kind.reserve} · ${say('points.history.edit', '7')}`, say('points.history.agent', 'key-1'), PAYLOAD],
    ['10/01/2026, 10:00 AM', '+500', '500', '0', lang.points.kind.accrual, lang.points.history.system, 'free:0'],
  ]);
  assert.equal(section.querySelectorAll('img').length, 0, 'a name and a note stay text');
  assert.equal(section.querySelector('.sbe-points-pager'), null, 'one page - no pager');

  answer = () => json({total: 0, page: 1, perPage: 50, rows: []});
  await points.drawHistory(section, OPTIONS);
  assert.ok(section.textContent.includes(lang.points.history.empty));
  answer = () => json({error: 'forbidden', reason: 'no_right'}, 403);
  await points.drawHistory(section, OPTIONS);
  assert.ok(section.textContent.includes(lang.points.history.load_failed));
});

// ─── The page ─────────────────────────────────────────────────────────────────

test('every page: the banner from GET /api/points; back from the page of plans - the plan checked first, then the points read again; plan_handle never sent (D-125)', async () => {
  const banner = document.createElement('div');
  answer = (path) => (path === '/api/points' ? json(state({low: true, available: 30})) : json({checked: false, failure: 'not_configured', plan: null}));
  requests.length = 0;
  await points.initPoints({banner, search: '?shop=x.myshopify.com&host=abc'});
  await settle();
  assert.deepEqual(requests.map((request) => `${request.method} ${request.path}`), ['GET /api/points']);
  assert.equal(banner.hidden, false);

  requests.length = 0;
  assert.equal(points.returnedFromPlans('?plan_handle=paid&shop=x'), true);
  assert.equal(points.returnedFromPlans('?shop=x'), false);
  const other = document.createElement('div');
  await points.initPoints({banner: other, search: '?plan_handle=paid-plan'});
  await settle();
  assert.deepEqual(requests.map((request) => `${request.method} ${request.path}`), ['POST /api/system/plan/check', 'GET /api/points']);
  assert.ok(!JSON.stringify(requests).includes('paid-plan'), 'the handle of the address goes nowhere');
  assert.equal(points.initPoints({banner: null}), null, 'a page without the banner asks nothing');
});

test('billing off (D-129): {billing: false} is nothing to say about points - the state is null, no banner', async () => {
  answer = (path) => (path === '/api/points' ? json({billing: false}) : json({error: 'not_found'}, 404));
  const banner = document.createElement('div');
  assert.equal(await points.pointsState({fresh: true}), null);
  assert.equal(points.lastPoints(), null);
  points.drawBanner(banner, points.lastPoints());
  assert.equal(banner.hidden, true);
  assert.equal(banner.textContent, '');
});

test('only the latest reading of the points is said: an earlier one that comes back after it is not drawn over it', async () => {
  const pending = [];
  answer = (path) => (path === '/api/points' ? new Promise((resolve) => pending.push(resolve)) : json({error: 'not_found'}, 404));
  const seen = [];
  points.onPoints((state) => seen.push(state?.available ?? null));
  seen.length = 0;
  const first = points.pointsState({fresh: true});
  const second = points.pointsState({fresh: true});
  await settle();
  assert.equal(pending.length, 2);
  pending[1](json(state({available: 200})));
  await second;
  pending[0](json(state({available: 340})));
  await first;
  assert.deepEqual(seen, [200], 'the stale 340 is not said after the fresh 200');
  assert.equal(points.lastPoints().available, 200);
});

// ─── A preview ────────────────────────────────────────────────────────────────

const draft = (totals) => ({id: 'd1', totals: {change: 3, same: 0, invalid: 0, productsChanging: 3, reasons: {}, ...totals}});

test('a preview says what it takes and leaves; a rollback - that it costs nothing; more than the shop has - what is short and the three ways out, in place of the confirmation (D-124 item 5)', async () => {
  answer = (path) => (path.includes('/items') ? json({total: 0, rows: []}) : (path === '/api/points' ? json(state({renewal: {kind: 'free_month', at: '2026-11-01T10:00:00.000Z', points: 500}})) : json({error: 'not_found'}, 404)));
  await points.pointsState({fresh: true});

  const result = document.createElement('div');
  preview.showPreview(result, {draft: draft(), estimate: null, points: {needed: 3, available: 340, enough: true}});
  assert.equal(result.querySelector('.sbe-bulk-points').textContent, say('points.preview.uses', '3', '337'));
  assert.ok(result.querySelector('.sbe-bulk-confirm input'), 'the number to type');

  // The rollback: free, at zero points too (D-124 item 5; R-140).
  preview.showPreview(result, {draft: draft(), estimate: null, points: {needed: 0, available: 0, enough: true}}, {kind: 'rollback'});
  assert.equal(result.querySelector('.sbe-bulk-points').textContent, lang.points.preview.free);
  assert.ok(result.querySelector('.sbe-bulk-confirm input'), 'a rollback is confirmed at zero points');

  preview.showPreview(result, {draft: draft({productsChanging: 110}), estimate: null, points: {needed: 450, available: 340, enough: false}});
  await settle();
  const short = result.querySelector('.sbe-points-short');
  assert.equal(short.querySelector('p').textContent, say('points.preview.short', '450', '340'));
  assert.deepEqual(texts(short, 'li').map((text) => text.replace(lang.points.upgrade, '').trim()), [
    lang.points.preview.narrow,
    `${lang.points.preview.wait} ${say('points.renewal.on', 'Nov 1', '500')}`,
    lang.points.preview.upgrade,
  ]);
  assert.equal(short.querySelector('.sbe-points-plans').textContent, lang.points.upgrade);
  assert.equal(result.querySelector('.sbe-bulk-confirm input'), null, 'no number to type');
  assert.equal(result.querySelector('.sbe-bulk-points'), null);

  // More than a whole renewal brings (R-146): waiting is not offered - said
  // why, and the two other ways stay.
  preview.showPreview(result, {draft: draft({productsChanging: 110}), estimate: null, points: {needed: 550, available: 340, enough: false}});
  await settle();
  const beyond = result.querySelector('.sbe-points-short');
  assert.equal(beyond.querySelector('.sbe-points-renewal-short').textContent, say('points.preview.renewal_short', '500'));
  assert.deepEqual(texts(beyond, 'li').map((text) => text.replace(lang.points.upgrade, '').trim()), [lang.points.preview.narrow, lang.points.preview.upgrade]);
  assert.equal(beyond.querySelector('.sbe-points-wait'), null);

  // Frozen: no new points while it lasts - waiting is not offered (the Revizor, 07:55).
  answer = (path) => (path.includes('/items') ? json({total: 0, rows: []}) : (path === '/api/points' ? json(state({renewal: {kind: 'frozen', at: null, points: null}})) : json({error: 'not_found'}, 404)));
  await points.pointsState({fresh: true});
  preview.showPreview(result, {draft: draft({productsChanging: 110}), estimate: null, points: {needed: 450, available: 340, enough: false}});
  await settle();
  const frozen = result.querySelector('.sbe-points-short');
  assert.equal(frozen.querySelector('.sbe-points-wait'), null);
  assert.equal(frozen.querySelectorAll('li').length, 2);

  // A confirmation refused for points after all (another spent them meanwhile).
  const refused = new ApiError(409, 'not_enough_points', {error: 'not_enough_points', needed: 550, available: 20});
  assert.equal(preview.operationErrorText(refused), say('points.preview.short', '550', '20'));

  // The same by the button (R-150): the ways out replace the number and the button.
  answer = (path) => {
    if (path.includes('/items')) return json({total: 0, rows: []});
    if (path.endsWith('/confirm')) return json({error: 'not_enough_points', needed: 110, available: 20}, 409);
    if (path === '/api/points') return json(state({renewal: {kind: 'free_month', at: '2026-11-01T10:00:00.000Z', points: 500}}));
    return json({error: 'not_found'}, 404);
  };
  await points.pointsState({fresh: true});
  preview.showPreview(result, {draft: draft({productsChanging: 110}), estimate: null, points: {needed: 110, available: 340, enough: true}});
  result.querySelector('.sbe-bulk-confirm input').value = '110';
  result.querySelector('.sbe-bulk-confirm button').click();
  await settle();
  const late = result.querySelector('.sbe-bulk-confirm');
  assert.equal(late.querySelector('input'), null, 'no number to type again');
  assert.equal(late.querySelector('.sbe-points-short p').textContent, say('points.preview.short', '110', '20'));
  assert.equal(late.querySelectorAll('.sbe-points-short li').length, 3);
});

// ─── Refusals ─────────────────────────────────────────────────────────────────

test('the refusals of the shop\'s plan and lab say whose they are - never "ask the store owner" (R-63); off the plan - on which plans the tool is', async () => {
  const refusal = (reason) => new ApiError(403, 'forbidden', {error: 'forbidden', reason});
  assert.equal(refusalText(refusal('not_in_plan')), lang.errors.not_in_plan);
  assert.equal(refusalText(refusal('lab_off')), lang.errors.lab_off);
  assert.equal(refusalText(refusal('no_plan')), lang.errors.no_plan);
  assert.equal(refusalText(refusal('no_right')), lang.errors.forbidden);

  answer = (path) => (path === '/api/tools' ? json({tools: [
    {id: 'catalog.bulk.edit', access: {read: true, 'read+write': true}, refusal: {read: 'not_in_plan', 'read+write': 'not_in_plan'}, plans: ['paid', 'pro'], lab: null},
    {id: 'catalog.demo.lab', title: 'Lab', access: {read: true}, refusal: {read: 'lab_off'}, plans: ['free', 'paid'], lab: 'off'},
    {id: 'catalog.view', access: {read: true}, refusal: {read: null}, plans: ['free', 'paid'], lab: null},
    {id: 'access.manage', access: {read: false, 'read+write': false}, refusal: {read: 'no_right', 'read+write': 'no_right'}, plans: ['free', 'paid'], lab: null},
  ], fields: {}, all: true, plan: {handle: 'free', known: true}}) : json({error: 'not_found'}, 404));
  const access = await toolAccess();
  assert.equal(planRefusalText(access, 'catalog.bulk.edit', 'read'), say('errors.not_in_plan_on', 'Paid, Pro'));
  assert.equal(planRefusalText(access, 'catalog.demo.lab', 'read'), lang.errors.lab_off);
  assert.equal(planRefusalText(access, 'catalog.view', 'read'), null);
  // A refusal by the rights of people is not the plan's: the panel hides by
  // those, it does not grey them.
  assert.equal(planRefusalText(access, 'access.manage', 'read+write'), null);
  assert.equal(planRefusalText(null, 'catalog.view', 'read'), null, 'no answer - nothing said');

  // An edit of a cell, "Use" and "Retry" short of points (R-63).
  const short = new ApiError(409, 'not_enough_points', {error: 'not_enough_points', needed: 1, available: 0});
  assert.equal(saveErrorText(short), say('changes.errors.not_enough_points', '1', '0'));
  assert.equal(resolveErrorText(short), say('changes.errors.not_enough_points', '1', '0'));

  // An operation the worker stopped for the plan, or without its reserve.
  for (const [reason, key] of [['not_in_plan', 'stopped_not_in_plan'], ['lab_off', 'stopped_lab_off'], ['no_plan', 'stopped_no_plan'], ['no_reserve', 'stopped_no_reserve']]) {
    assert.equal(statusText({status: 'cancelled', stopReason: reason}), lang.operations.status[key], reason);
  }
});

// ─── The lab on Access ────────────────────────────────────────────────────────

test('the lab on Access: none yet - said so; each tool of the lab switched on and off by who manages access, a failure turned back; no switching for one who may only look', async () => {
  const section = document.createElement('section');
  const accessOf = (tools, manage = true) => Object.assign(new Map([['access.manage', {read: true, 'read+write': manage}]]), {tools});
  drawLab(section, accessOf([{id: 'catalog.view', lab: null}]));
  assert.equal(section.querySelector('.sbe-access-lab-empty').textContent, lang.access.lab.empty);

  const lab = {id: 'catalog.demo.lab', title: PAYLOAD, description: 'Tries a thing.', lab: 'off'};
  drawLab(section, accessOf([lab]));
  assert.equal(section.querySelector('.sbe-access-lab-name').textContent, PAYLOAD);
  assert.equal(section.querySelectorAll('img').length, 0, 'a tool\'s title stays text');
  const box = section.querySelector('input');
  assert.deepEqual([box.checked, box.disabled], [false, false]);

  requests.length = 0;
  answer = () => json({toolId: 'catalog.demo.lab', lab: 'on'});
  box.checked = true;
  box.dispatchEvent(new Event('change'));
  await settle();
  assert.deepEqual(requests.map((request) => [request.method, request.path, request.body]), [['PUT', '/api/tools/lab', {toolId: 'catalog.demo.lab', enabled: true}]]);
  assert.equal(box.checked, true);

  answer = () => json({error: 'forbidden', reason: 'no_right'}, 403);
  box.checked = false;
  box.dispatchEvent(new Event('change'));
  await settle();
  assert.equal(box.checked, true, 'turned back');
  assert.equal(section.querySelector('.sbe-access-lab-status').textContent, lang.errors.forbidden);

  drawLab(section, accessOf([lab], false));
  assert.equal(section.querySelector('input').disabled, true);
});

test('api.put is the one the lab uses', () => {
  assert.equal(typeof api.put, 'function');
});
