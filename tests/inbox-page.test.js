// The inbox page (stage 8, step 2; foundations §5; R-153): the three views,
// an event in words by its type, what became of it, the reactions it offers
// to one who may react, the count of open ones in the menu, and the note on
// Access for the tools only the owner has - and what comes from the server as
// text, never markup (D-057). On the fake DOM; the server's answers are its
// routes' (tests/events.test.js).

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
const say = (key, ...args) => args.reduce((text, arg, i) => text.replace(`{${i}}`, arg), key.split('.').reduce((acc, part) => acc[part], lang));

const inbox = await import('../public/app/inbox.js');
const {showInboxCount, setInboxCount} = await import('../public/app/nav.js');
const {unsharedTools, drawLab} = await import('../public/app/access.js');
const {labNotice} = await import('../public/app/api.js');

const PAYLOAD = '<img src=x onerror=alert(1)>';
const OPTIONS = {locale: 'en-US', timeZone: 'UTC'};
const event = (fields = {}) => ({
  id: '5', source: 'catalog.bulk.edit', sourceTitle: 'Bulk edit', type: 'operation.discrepancies', severity: 'warning',
  status: 'open', reactions: ['dismiss'], data: {batchId: 405, values: 2, before: 1, after: 1},
  createdAt: '2026-10-07T10:00:00.000Z', updatedAt: '2026-10-07T10:00:00.000Z', snoozedUntil: null, resolvedAt: null, resolvedBy: null,
  ...fields,
});
const access = (levels) => Object.assign(new Map([['inbox.events', levels]]), {all: false});

test('an event in words by its type: discrepancies with their number and operation; a type not known yet - its source and type', () => {
  assert.equal(inbox.eventText(event()), say('inbox.type.operation_discrepancies', '2', '405'));
  assert.equal(inbox.eventText(event({data: {batchId: 9, values: 1}})), say('inbox.type.operation_discrepancies_one', '1', '9'));
  assert.equal(inbox.eventText(event({type: 'platform.someday', sourceTitle: null, source: 'platform'})), say('inbox.type.unknown', lang.inbox.platform, 'platform.someday'));
});

test('that the queue waits - only while the operation holds it now (R-156 a)', () => {
  const plain = say('inbox.type.operation_discrepancies', '2', '405');
  assert.equal(inbox.eventText(event({queueHeld: true})), `${plain} ${say('inbox.type.queue_held')}`);
  assert.equal(inbox.eventText(event({queueHeld: false})), plain, 'continued, or rolled back');
  assert.equal(inbox.eventText(event({queueHeld: null})), plain, 'not said - not claimed');
});

test('the catalogue\'s checks in words: the count, one and many; empty descriptions - how many are known, while not all; the first products as text, one untitled by its id, and how many more (stage 8, step 3)', () => {
  const check = (type, data) => event({type, source: 'catalog.checks', sourceTitle: 'Catalog checks', severity: 'info', reactions: ['dismiss', 'snooze'], data});
  assert.equal(inbox.eventText(check('catalog.no_image', {count: 7})), say('inbox.type.catalog_no_image', '7'));
  assert.equal(inbox.eventText(check('catalog.zero_price', {count: 1})), say('inbox.type.catalog_zero_price_one', '1'));
  assert.equal(inbox.eventText(check('catalog.no_description', {count: 3, checked: 8, total: 9})),
    `${say('inbox.type.catalog_no_description', '3')} ${say('inbox.type.catalog_described', '8', '9')}`);
  assert.equal(inbox.eventText(check('catalog.no_description', {count: 3, checked: 9, total: 9})), say('inbox.type.catalog_no_description', '3'));
  // Closed by itself - none found any more: said so, not "0 products" (seen in the admin 27.10).
  for (const name of ['no_image', 'zero_price', 'no_description']) {
    const none = inbox.eventText(check(`catalog.${name}`, {count: 0, checked: 9, total: 9}));
    assert.equal(none, say(`inbox.type.catalog_${name}_none`));
    assert.doesNotMatch(none, /^0 /);
  }
  assert.deepEqual(inbox.eventProducts(check('catalog.no_image', {count: 7, products: [{id: '1', title: PAYLOAD}, {id: '2', title: '  '}]})),
    {titles: [PAYLOAD, say('inbox.product_untitled', '2')], more: 5});
  assert.deepEqual(inbox.eventProducts(check('catalog.zero_price', {count: 1, products: [{id: '1', title: 'Board'}]})), {titles: ['Board'], more: 0});
  assert.equal(inbox.eventProducts(check('catalog.no_image', {count: 0, products: []})), null);
  assert.equal(inbox.eventProducts(event()), null, 'discrepancies name no products');
});

test('a tool leaving the lab: the yellow plate - its notice, the day, the plans, as text; retiring - its day; none without; on Access under the tool; in the inbox in words (stage 8, step 4)', () => {
  const leaving = {id: 'diagnostics.lab.sample', title: 'Lab sample', description: 'A sample.', stage: 'lab', lab: 'on', access: {read: true},
    labNotice: {notice: PAYLOAD, exitsAt: '2026-11-20', toPlans: ['paid']}};
  const plate = labNotice(leaving, {locale: 'en-US', doc: document});
  assert.deepEqual([...plate.querySelectorAll('p')].map((p) => p.textContent), [PAYLOAD, say('lab.leaves_on_plans', 'November 20, 2026', 'Paid')]);
  assert.equal(plate.querySelectorAll('img').length, 0, 'the notice stays text');
  const when = (one) => labNotice(one, {locale: 'en-US', doc: document}).querySelector('.sbe-lab-notice-when').textContent;
  assert.equal(when({...leaving, labNotice: {...leaving.labNotice, toPlans: []}}), say('lab.leaves_on', 'November 20, 2026'));
  assert.equal(when({...leaving, stage: 'retiring'}), say('lab.retires_on', 'November 20, 2026'));
  assert.equal(labNotice({...leaving, labNotice: null}, {doc: document}), null);

  const section = document.createElement('section');
  drawLab(section, Object.assign(new Map([['access.manage', {read: true, 'read+write': true}]]), {all: false, tools: [leaving, {...leaving, id: 'x.lab.quiet', labNotice: null}]}));
  const items = section.querySelectorAll('.sbe-access-lab-tool');
  assert.equal(items.length, 2);
  assert.ok(items[0].querySelector('.sbe-lab-notice'), 'under the tool that leaves');
  assert.equal(items[1].querySelector('.sbe-lab-notice'), null);

  const exit = event({type: 'lab.exit', source: leaving.id, sourceTitle: 'Lab sample', severity: 'warning', reactions: ['dismiss', 'snooze'],
    data: {count: 1, notice: 'It joins the paid plan.', exitsAt: '2026-11-20', toPlans: ['paid']}});
  assert.equal(inbox.eventText(exit, OPTIONS),
    `${say('inbox.type.lab_exit', 'Lab sample', 'November 20, 2026')} ${say('inbox.type.lab_exit_plans', 'Paid')} It joins the paid plan.`);
  assert.equal(inbox.eventText({...exit, type: 'tool.retiring', data: {...exit.data, notice: ''}}, OPTIONS), say('inbox.type.tool_retiring', 'Lab sample', 'November 20, 2026'));
});

test('what became of it, by the view: open - nothing; snoozed - until when; closed - by whom, or by itself', () => {
  const when = '10/07/2026, 10:00 AM';
  assert.equal(inbox.stateText(event({status: 'snoozed', snoozedUntil: '2026-10-01T00:00:00.000Z'}), 'open', OPTIONS), '', 'back in open - its row says snoozed, the view says open');
  assert.equal(inbox.stateText(event({status: 'snoozed', snoozedUntil: '2026-10-07T10:00:00.000Z'}), 'snoozed', OPTIONS), say('inbox.snoozed_until', when));
  assert.equal(inbox.stateText(event({status: 'resolved', resolvedAt: '2026-10-07T10:00:00.000Z', resolvedBy: {kind: 'system'}}), 'closed', OPTIONS), say('inbox.resolved_itself', when));
  assert.equal(inbox.stateText(event({status: 'dismissed', resolvedAt: '2026-10-07T10:00:00.000Z', resolvedBy: {kind: 'name', text: PAYLOAD}}), 'closed', OPTIONS), say('inbox.dismissed_by', PAYLOAD, when));
});

test('the page: the open view with the count; an event as text; Details for discrepancies; Dismiss and the snoozes only where offered and for one who may react; a reaction asks and draws again', async () => {
  const root = document.createElement('div');
  // The page's own menu, as the layout draws it: its badge follows the page.
  const nav = document.createElement('nav');
  nav.className = 'sbe-nav';
  const link = document.createElement('a');
  link.setAttribute('href', '/app/inbox');
  nav.appendChild(link);
  document.body.appendChild(nav);
  const closed = [event({id: '9', status: 'dismissed', reactions: ['dismiss', 'snooze'], resolvedAt: '2026-10-07T11:00:00.000Z', resolvedBy: {kind: 'name', text: 'Ada'}})];
  let open = [event({data: {batchId: 405, values: 2}, sourceTitle: PAYLOAD}), event({id: '6', type: 'catalog.no_image', source: 'catalog.checks', sourceTitle: 'Catalogue checks', severity: 'info', reactions: ['dismiss', 'snooze'], data: {count: 3, products: [{id: '11', title: PAYLOAD}]}})];
  answer = (path, options) => {
    if (path === '/api/events/count') return json({open: open.length});
    if (path.startsWith('/api/events?view=open')) return json({view: 'open', total: open.length, page: 1, perPage: 50, rows: open});
    if (path.startsWith('/api/events?view=closed')) return json({view: 'closed', total: closed.length, page: 1, perPage: 50, rows: closed});
    if (path.startsWith('/api/events?view=snoozed')) return json({view: 'snoozed', total: 0, page: 1, perPage: 50, rows: []});
    if (path === '/api/events/6/snooze' && options.method === 'POST') {
      open = open.filter((one) => one.id !== '6');
      return json({event: {}});
    }
    return json({error: 'not_found'}, 404);
  };
  requests.length = 0;
  await inbox.initInboxPage(root, {...OPTIONS, access: Promise.resolve(access({read: true, 'read+write': true}))});
  await settle();
  assert.equal(root.dataset.state, 'ready');
  assert.equal(root.querySelector('.sbe-inbox-tab').textContent, say('inbox.view.open_count', '2'));
  const events = root.querySelectorAll('.sbe-inbox-event');
  assert.equal(events.length, 2);
  assert.equal(events[0].querySelector('.sbe-inbox-source').textContent, PAYLOAD);
  assert.equal(root.querySelectorAll('img').length, 0, 'what the server sent stays text');
  // A check: its first products, each as text, and how many more.
  assert.equal(events[1].querySelector('.sbe-inbox-text').textContent, say('inbox.type.catalog_no_image', '3'));
  assert.deepEqual([...events[1].querySelectorAll('.sbe-inbox-products li')].map((li) => li.textContent), [PAYLOAD, say('inbox.products_more', '2')]);
  assert.equal(events[0].querySelector('.sbe-inbox-products'), null);
  assert.ok(events[0].querySelector('.sbe-inbox-details'), 'discrepancies - their report');
  assert.deepEqual([...events[0].querySelectorAll('button')].map((one) => one.textContent), [lang.inbox.details, lang.inbox.dismiss]);
  assert.deepEqual([...events[1].querySelectorAll('button')].map((one) => one.textContent), [lang.inbox.snooze_day, lang.inbox.snooze_week, lang.inbox.dismiss]);
  requests.length = 0;
  events[1].querySelector('.sbe-inbox-snooze').click();
  await settle();
  assert.deepEqual(requests.filter((one) => one.method === 'POST').map((one) => [one.path, one.body]), [['/api/events/6/snooze', {days: 1}]]);
  assert.equal(root.querySelectorAll('.sbe-inbox-event').length, 1, 'drawn again');
  assert.equal(root.querySelector('.sbe-inbox-tab').textContent, say('inbox.view.open_count', '1'));
  assert.equal(link.querySelector('.sbe-nav-count').textContent, '1', 'the menu agrees with the page');

  // Closed: nothing to react to - only the report.
  [...root.querySelectorAll('.sbe-inbox-tab')].find((tab) => tab.dataset.view === 'closed').click();
  await settle();
  assert.deepEqual([...root.querySelectorAll('.sbe-inbox-event button')].map((one) => one.textContent), [lang.inbox.details]);
  assert.equal(root.querySelector('.sbe-inbox-state').textContent, say('inbox.dismissed_by', 'Ada', '10/07/2026, 11:00 AM'));
  // Snoozed, empty: said so.
  [...root.querySelectorAll('.sbe-inbox-tab')].find((tab) => tab.dataset.view === 'snoozed').click();
  await settle();
  assert.equal(root.querySelector('.sbe-inbox-empty').textContent, lang.inbox.empty.snoozed);
  nav.remove();
});

test('one who may only read sees the events and no reactions; a refusal or an event dealt with meanwhile is said', async () => {
  const root = document.createElement('div');
  answer = (path) => {
    if (path === '/api/events/count') return json({open: 1});
    if (path.startsWith('/api/events?')) return json({view: 'open', total: 1, page: 1, perPage: 50, rows: [event()]});
    return json({error: 'not_found'}, 404);
  };
  await inbox.initInboxPage(root, {...OPTIONS, access: Promise.resolve(access({read: true, 'read+write': false}))});
  await settle();
  assert.deepEqual([...root.querySelectorAll('.sbe-inbox-event button')].map((one) => one.textContent), [lang.inbox.details], 'only the report');
  assert.equal(inbox.errorText({code: 'not_open'}), lang.inbox.error.not_open);

  const refused = document.createElement('div');
  answer = (path) => (path.startsWith('/api/events?') ? json({error: 'forbidden', reason: 'no_right'}, 403) : json({open: 0}));
  await inbox.initInboxPage(refused, {...OPTIONS, access: Promise.resolve(access({read: false}))});
  await settle();
  assert.equal(refused.dataset.state, 'error');
  assert.equal(refused.querySelector('.sbe-inbox-status').textContent, lang.errors.forbidden);
});

test('the menu: the count of open events beside the inbox\'s entry of the page\'s own menu; none open - no count; no entry - nothing asked', async () => {
  const doc = document;
  const nav = doc.createElement('nav');
  nav.className = 'sbe-nav';
  const link = doc.createElement('a');
  link.setAttribute('href', '/app/inbox');
  link.textContent = lang.nav.inbox;
  nav.appendChild(link);
  doc.body.appendChild(nav);
  answer = () => json({open: 1234});
  assert.equal(await showInboxCount(doc), 1234);
  assert.equal(link.querySelector('.sbe-nav-count').textContent, '1,234');
  link.querySelector('.sbe-nav-count').remove();
  answer = () => json({open: 0});
  assert.equal(await showInboxCount(doc), 0);
  assert.equal(link.querySelector('.sbe-nav-count'), null);
  // The page says the count again after a reaction: one badge, its number.
  setInboxCount(3, doc);
  setInboxCount(2, doc);
  assert.deepEqual([...link.querySelectorAll('.sbe-nav-count')].map((one) => one.textContent), ['2']);
  setInboxCount(0, doc);
  assert.equal(link.querySelector('.sbe-nav-count'), null, 'none open - taken away');
  nav.remove();
  requests.length = 0;
  assert.equal(await showInboxCount(doc), null);
  assert.deepEqual(requests, []);
});

test('Access: the tools nobody but the owner has yet, said to the owner once the settings are in force (R-153); not access.manage, not before the settings, not to another', () => {
  const tools = [{id: 'catalog.view', title: 'View the catalog'}, {id: 'access.manage', title: 'Manage access'}, {id: 'inbox.events', title: 'Inbox'}];
  const person = (userId, tools, {owner = false, allowAll = false, effective = {}} = {}) => ({userId, owner, settings: {allowAll, tools}, effective});
  const people = [
    person('1', {}, {owner: true}),
    // Given the catalog, capped by Shopify to nothing: given all the same.
    person('7', {'catalog.view': 'read', 'access.manage': 'none', 'inbox.events': 'none'}, {effective: {'catalog.view': null}}),
  ];
  const state = {configured: {at: '2026-10-07T00:00:00.000Z'}, me: {owner: true}, tools, people};
  assert.deepEqual(unsharedTools(state).map((tool) => tool.id), ['inbox.events'], 'by what the owner gave, not by what Shopify lets');
  assert.deepEqual(unsharedTools({...state, configured: null}), [], 'before the settings: Shopify decides');
  assert.deepEqual(unsharedTools({...state, me: {owner: false}}), [], 'the owner\'s to know');
  assert.deepEqual(unsharedTools({...state, people: [people[0]]}), [], 'nobody else on the list');
  const given = [people[0], person('7', {'catalog.view': 'read', 'inbox.events': 'read'})];
  assert.deepEqual(unsharedTools({...state, people: given}), [], 'given to someone');
  const third = person('8', {});
  assert.deepEqual(unsharedTools({...state, people: [...given, third]}), [], 'given to one of two - not only the owner\'s');
  assert.deepEqual(unsharedTools({...state, people: [people[0], person('9', {}, {allowAll: true})]}), [], 'the main checkbox gives all');
});
