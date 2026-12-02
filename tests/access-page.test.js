// The page of Access (stage 6, step 4; public/app/access.js): what is in force
// (Q-057), the people with their rights, what the asker may give (Q-058), the
// search from three characters, the save, the journal of changes - and what
// comes from the shop as text, never markup (D-057). On the fake DOM; the
// server's answers are its routes' (tests/access-api.test.js).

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

const access = await import('../public/app/access.js');
const {initAccessPage, startingLevels, mayGive, matches, changeText, editable} = access;

const TOOLS = [
  {id: 'catalog.view', title: 'View the catalog', levels: ['read'], catalog: true, lab: false},
  {id: 'catalog.bulk.edit', title: 'Bulk edit', levels: ['read', 'read+write'], catalog: true, lab: false},
  {id: 'access.manage', title: 'Manage access', levels: ['read', 'read+write'], catalog: false, lab: false},
];

const person = (fields) => ({
  userId: '7',
  label: {kind: 'name', text: 'Grace Hopper'},
  emailVerified: true,
  owner: false,
  collaborator: false,
  me: false,
  firstSeenAt: '2026-10-01T08:00:00.000Z',
  lastSeenAt: '2026-10-06T09:30:00.000Z',
  // What Shopify told (D-121): access to products, and what the probes with
  // the person's own token said they may change.
  shopify: {products: 'read+write', titles: true, prices: true, probedAt: '2026-10-06T09:30:00.000Z'},
  settings: {allowAll: false, tools: {'catalog.view': 'none', 'catalog.bulk.edit': 'none', 'access.manage': 'none'}},
  effective: {'catalog.view': 'read', 'catalog.bulk.edit': 'read+write', 'access.manage': null},
  cappedByShopify: [],
  ...fields,
});

const OWNER = person({userId: '1', label: {kind: 'name', text: 'Ada Lovelace'}, owner: true, me: true, effective: {'catalog.view': 'read', 'catalog.bulk.edit': 'read+write', 'access.manage': 'read+write'}});
// A "View only" role (S-87, D-121): write_products, but the probes say no.
const READER = person({userId: '9', label: {kind: 'id', text: '9'}, emailVerified: false, shopify: {products: 'read+write', titles: false, prices: false, probedAt: '2026-10-06T09:30:00.000Z'}, effective: {'catalog.view': 'read', 'catalog.bulk.edit': 'read', 'access.manage': null}, cappedByShopify: ['catalog.bulk.edit']});

const beforeSave = () => ({
  configured: null,
  me: {userId: '1', owner: true, allowAll: true, levels: {'catalog.view': 'read', 'catalog.bulk.edit': 'read+write', 'access.manage': 'read+write'}},
  tools: TOOLS,
  people: [OWNER, person({}), READER],
});

function mount() {
  const root = document.createElement('div');
  root.id = 'sbe-access-test';
  document.body.appendChild(root);
  return root;
}

const rowOf = (root, userId) => root.querySelector(`tr[data-user-id="${userId}"]`);
const selectsOf = (row) => [...row.querySelectorAll('select')];

test('the words: a level, a change of the journal; what a row starts with before the owner\'s settings and after', () => {
  assert.deepEqual(changeText({what: 'tool', tool: {title: 'Bulk edit'}, before: 'none', after: 'read+write'}), {what: 'Bulk edit', change: 'None → Read and write'});
  assert.deepEqual(changeText({what: 'allow_all', before: '0', after: '1'}), {what: 'Everything', change: 'Off → On'});
  assert.deepEqual(changeText({what: 'configured'}), {what: 'Put the settings in force', change: ''});
  // Before: what the person may do now, from Shopify - kept by the first save (Q-057).
  assert.deepEqual(startingLevels(person({}), {configured: null, tools: TOOLS}), {allowAll: false, tools: {'catalog.view': 'read', 'catalog.bulk.edit': 'read+write', 'access.manage': 'none'}});
  // What Shopify lets them change (D-121), in words.
  // Stage 9, step 2: the probe of the SKU and the barcode said too.
  assert.equal(access.shopifyText({products: 'read+write', titles: true, prices: false}), 'Shopify lets them edit titles: yes; prices: no; SKUs and barcodes: not checked yet');
  assert.equal(access.shopifyText({products: 'read+write', titles: true, prices: false, inventory: true}), 'Shopify lets them edit titles: yes; prices: no; SKUs and barcodes: yes');
  assert.equal(access.shopifyText({products: 'read+write', titles: null, prices: null, inventory: false}), 'Shopify lets them edit titles: not checked yet; prices: not checked yet; SKUs and barcodes: no');
  assert.equal(access.shopifyText({products: null}), 'Products in Shopify: No access');
  // After: the settings.
  const saved = person({settings: {allowAll: true, tools: {'catalog.view': 'read', 'catalog.bulk.edit': 'none', 'access.manage': 'none'}}});
  assert.deepEqual(startingLevels(saved, {configured: {at: 'x'}, tools: TOOLS}).allowAll, true);
});

test('who gives what (Q-058): the owner anything; another not above their own; the owner\'s row and one\'s own are not edited here', () => {
  const owner = {me: {owner: true, levels: {}}};
  const manager = {me: {owner: false, levels: {'catalog.bulk.edit': 'read', 'access.manage': 'read+write'}}};
  assert.equal(mayGive(owner, 'catalog.bulk.edit', 'read+write'), true);
  assert.equal(mayGive(manager, 'catalog.bulk.edit', 'read'), true);
  assert.equal(mayGive(manager, 'catalog.bulk.edit', 'read+write'), false);
  assert.equal(mayGive(manager, 'catalog.view', 'read'), false);
  assert.equal(mayGive(manager, 'catalog.view', 'none'), true);
  assert.equal(editable(OWNER, owner), false, 'the owner\'s rights - nobody');
  assert.equal(editable(person({me: true}), manager), false, 'one\'s own - not here');
  assert.equal(editable(person({}), manager), true);
});

test('the search from three characters: by the name, the address, the id', () => {
  const grace = person({});
  assert.equal(matches(grace, 'gr'), true, 'under three - everyone');
  assert.equal(matches(grace, 'hop'), true);
  assert.equal(matches(grace, 'xyz'), false);
  assert.equal(matches(READER, 'User #9'.slice(0, 7)), true, 'the words they are shown by');
  assert.equal(matches(person({userId: '123456', label: {kind: 'email', text: 'Ada@Example.com'}}), 'ada@'), true);
  assert.equal(matches(person({userId: '123456'}), '345'), true, 'by the id');
});

test('before the owner\'s settings (Q-057, D-121): the words say each may do what their Shopify role lets them; what Shopify said, in words; the rows start at what each may do now; one save puts them in force', async () => {
  requests.length = 0;
  let saved = null;
  answer = (path, options) => {
    if (path === '/api/access' && (options.method ?? 'GET') === 'GET') return json(beforeSave());
    if (path === '/api/access' && options.method === 'PUT') {
      saved = JSON.parse(options.body);
      return json({...beforeSave(), configured: {at: '2026-10-06T10:00:00.000Z', by: '1', byLabel: {kind: 'name', text: 'Ada Lovelace'}}});
    }
    if (path.startsWith('/api/access/changes')) return json({total: 0, page: 1, perPage: 50, rows: []});
    return json({error: 'not_found'}, 404);
  };
  const root = mount();
  await initAccessPage(root, {locale: 'en-US'});
  assert.equal(root.dataset.state, 'ready');
  assert.match(root.querySelector('.sbe-access-mode').textContent, /^Until you save, each person may do here what their role in Shopify lets them: edit titles, edit prices, or only view\./);
  // How Mintwort knows (D-121): said once.
  assert.match(root.querySelector('.sbe-access-shopify-note').textContent, /^Mintwort asks Shopify, with each person's own sign-in, whether their role lets them edit titles, prices, SKUs and barcodes\./);
  assert.equal(root.textContent.includes('Can edit'), false, 'never "can edit" from Shopify\'s scope');

  // The owner: everything, not editable, said so.
  const ownerRow = rowOf(root, '1');
  assert.equal(selectsOf(ownerRow).length, 0);
  assert.equal(ownerRow.querySelector('.sbe-access-all').checked, true);
  assert.equal(ownerRow.querySelector('.sbe-access-all').disabled, true);
  assert.match(ownerRow.textContent, /Owner.*You.*The store owner may do everything, always\./);

  // A person: what Shopify lets them do now.
  const graceRow = rowOf(root, '7');
  assert.deepEqual(selectsOf(graceRow).map((select) => select.value), ['read', 'read+write', 'none']);
  assert.equal(graceRow.querySelector('.sbe-access-shopify').textContent, 'Shopify lets them edit titles: yes; prices: yes; SKUs and barcodes: not checked yet');
  assert.equal(rowOf(root, '9').querySelector('.sbe-access-shopify').textContent, 'Shopify lets them edit titles: no; prices: no; SKUs and barcodes: not checked yet', 'a "View only" role');
  // The day only: the mark is the last exchange, at most hourly.
  assert.equal(graceRow.querySelector('.sbe-access-seen').textContent, access.dayText('2026-10-06T09:30:00.000Z', {locale: 'en-US'}));
  assert.equal(access.dayText('2026-10-06T09:30:00.000Z', {locale: 'en-US', timeZone: 'UTC'}), '10/06/2026');
  // Without a verified address: said so, shown by the id.
  const readerRow = rowOf(root, '9');
  assert.match(readerRow.querySelector('.sbe-access-name').textContent, /^User #9$/);
  assert.equal(readerRow.querySelector('.sbe-access-unverified').textContent, 'Email not verified in Shopify');
  assert.equal(readerRow.querySelector('.sbe-access-capped'), null, 'before the settings Shopify is the source, not a limit');

  // One save, as it stands: everyone but the owner.
  const save = root.querySelector('.sbe-access-save');
  assert.equal(save.textContent, 'Save and put these settings in force');
  assert.equal(save.disabled, false);
  save.click();
  await settle();
  assert.deepEqual(saved, {people: [
    {userId: '7', allowAll: false, tools: {'catalog.view': 'read', 'catalog.bulk.edit': 'read+write', 'access.manage': 'none'}},
    {userId: '9', allowAll: false, tools: {'catalog.view': 'read', 'catalog.bulk.edit': 'read', 'access.manage': 'none'}},
  ]});
  assert.match(root.querySelector('.sbe-access-mode').textContent, /^These settings are in force since .+, saved by Ada Lovelace\./);
  assert.equal(root.querySelector('.sbe-access-save-status').textContent, 'Saved.');
  root.remove();
});

test('after the owner\'s settings: a change is saved; Shopify\'s cap is said under the level; levels above one\'s own are not offered', async () => {
  const state = {
    configured: {at: '2026-10-06T10:00:00.000Z', by: '1', byLabel: {kind: 'name', text: 'Ada Lovelace'}},
    me: {userId: '5', owner: false, allowAll: false, levels: {'catalog.view': 'read', 'catalog.bulk.edit': 'read', 'access.manage': 'read+write'}},
    tools: TOOLS,
    people: [
      OWNER,
      person({userId: '5', label: {kind: 'name', text: 'Me Manager'}, me: true}),
      person({settings: {allowAll: false, tools: {'catalog.view': 'read', 'catalog.bulk.edit': 'read', 'access.manage': 'none'}}}),
      {...READER, settings: {allowAll: false, tools: {'catalog.view': 'read', 'catalog.bulk.edit': 'read+write', 'access.manage': 'none'}}},
    ],
  };
  let saved = null;
  answer = (path, options) => {
    if (path === '/api/access' && (options.method ?? 'GET') === 'GET') return json(state);
    if (path === '/api/access' && options.method === 'PUT') {
      saved = JSON.parse(options.body);
      return json(state);
    }
    if (path.startsWith('/api/access/changes')) return json({total: 0, page: 1, perPage: 50, rows: []});
    return json({error: 'not_found'}, 404);
  };
  const root = mount();
  await initAccessPage(root, {locale: 'en-US'});
  const save = root.querySelector('.sbe-access-save');
  assert.equal(save.disabled, true, 'nothing changed yet');

  // One's own row: not here.
  assert.equal(selectsOf(rowOf(root, '5')).every((select) => select.disabled), true);
  assert.match(rowOf(root, '5').textContent, /Your own rights are changed by the store owner\./);
  // Above one's own: not offered; the main checkbox - not one's to give.
  const grace = rowOf(root, '7');
  const bulk = selectsOf(grace)[1];
  assert.deepEqual([...bulk.querySelectorAll('option')].map((option) => [option.value, Boolean(option.disabled)]), [['none', false], ['read', false], ['read+write', true]]);
  assert.equal(grace.querySelector('.sbe-access-all').disabled, true);
  // Shopify's cap, said under the level it limits.
  assert.equal(rowOf(root, '9').querySelector('.sbe-access-capped').textContent, 'Limited by Shopify to: Read');

  bulk.value = 'none';
  bulk.dispatchEvent(new Event('change'));
  assert.equal(save.disabled, false);
  save.click();
  await settle();
  assert.deepEqual(saved.people.find((one) => one.userId === '7').tools['catalog.bulk.edit'], 'none');
  assert.equal(saved.people.some((one) => one.userId === '1' || one.userId === '5'), false, 'the owner\'s and one\'s own are never sent');
  root.remove();
});

test('the search hides who does not match; a refused save says why; the journal is text; a refused page says why', async () => {
  const refusedSave = json({error: 'forbidden', reason: 'above_own_level'}, 403);
  answer = (path, options) => {
    if (path === '/api/access' && (options.method ?? 'GET') === 'GET') {
      return json({...beforeSave(), people: [OWNER, person({label: {kind: 'name', text: '<img src=x onerror=alert(1)>'}})]});
    }
    if (path === '/api/access' && options.method === 'PUT') return refusedSave;
    if (path.startsWith('/api/access/changes')) {
      return json({total: 1, page: 1, perPage: 50, rows: [
        {id: '1', at: '2026-10-06T10:00:00.000Z', by: {kind: 'name', text: 'Ada Lovelace'}, subject: {kind: 'name', text: '<b>Grace</b>'}, what: 'tool', tool: {id: 'catalog.bulk.edit', title: 'Bulk edit'}, before: 'none', after: 'read'},
      ]});
    }
    return json({error: 'not_found'}, 404);
  };
  const root = mount();
  await initAccessPage(root, {locale: 'en-US'});
  // A name from Shopify is text.
  assert.equal(root.querySelectorAll('img').length, 0);
  assert.equal(rowOf(root, '7').querySelector('.sbe-access-name').textContent, '<img src=x onerror=alert(1)>');
  const journal = root.querySelector('.sbe-access-changes-table');
  assert.equal(root.querySelectorAll('b').length, 0);
  assert.match(journal.textContent, /Ada Lovelace<b>Grace<\/b>Bulk editNone → Read/);

  const search = root.querySelector('.sbe-access-search-input');
  search.value = 'zz';
  search.dispatchEvent(new Event('input'));
  assert.equal(rowOf(root, '7').hidden, false, 'two characters search nothing');
  search.value = 'zzz';
  search.dispatchEvent(new Event('input'));
  assert.equal(rowOf(root, '7').hidden, true);
  assert.equal(root.querySelector('.sbe-access-empty').textContent, 'No one matches the search.');

  root.querySelector('.sbe-access-save').click();
  await settle();
  assert.equal(root.querySelector('.sbe-access-save-status').textContent, 'You can\'t give more than you may use yourself.');
  root.remove();

  answer = () => json({error: 'forbidden', reason: 'no_right'}, 403);
  const refused = mount();
  await initAccessPage(refused, {locale: 'en-US'});
  assert.equal(refused.textContent, 'You don\'t have access to this tool. Ask the store owner.');
  refused.remove();
});

// The menu (public/app/nav.js): an entry names the tool its page needs
// (views/partials/nav.html); the entries of tools the person may not use go.
test('the menu takes away the entries the person may not use - Operations with any tool of the catalogue; without an answer, none', async () => {
  const {hideNavItems} = await import('../public/app/nav.js');
  const {may} = await import('../public/app/api.js');
  const ENTRIES = [['/app', null], ['/app/products', 'catalog.view'], ['/app/operations', 'catalog.*'], ['/app/access', 'access.manage'], ['/app/ext/diagnostics', '*']];
  const left = async (levels, {all = false} = {}) => {
    const nav = document.createElement('nav');
    for (const [path, tool] of ENTRIES) {
      const link = document.createElement('a');
      link.setAttribute('href', path);
      if (tool) link.setAttribute('data-tool', tool);
      nav.appendChild(link);
    }
    document.body.appendChild(nav);
    const access = levels === null ? null : new Map(Object.entries(levels).map(([id, level]) => [id, {read: true, 'read+write': level === 'read+write'}]));
    if (access) access.all = all;
    const hidden = await hideNavItems(document, {access});
    const paths = [...nav.querySelectorAll('a')].map((link) => link.getAttribute('href'));
    nav.remove();
    assert.equal(hidden, ENTRIES.length - paths.length);
    return paths;
  };
  assert.deepEqual(await left({'catalog.view': 'read'}), ['/app', '/app/products', '/app/operations']);
  assert.deepEqual(await left({'catalog.bulk.edit': 'read'}), ['/app', '/app/operations'], 'the history with any tool of the catalogue');
  assert.deepEqual(await left({'access.manage': 'read'}), ['/app', '/app/access']);
  assert.deepEqual(await left({}), ['/app'], 'no rights - the home page only');
  // Diagnostics ('*', development only) - for everything at once: the owner,
  // or the main checkbox in force (D-123 item 3).
  assert.deepEqual(await left({'catalog.view': 'read', 'access.manage': 'read+write'}, {all: true}), ['/app', '/app/products', '/app/operations', '/app/access', '/app/ext/diagnostics']);
  assert.deepEqual(await left(null), ENTRIES.map(([path]) => path), 'no answer about the rights: nothing taken away - the server decides');
  assert.equal(may(new Map([['catalog.view', {read: true}]]), 'catalog.*', 'read+write'), false, '"any tool" at the level asked');
});

// GET /api/tools is asked once a page; nothing else in this file asks it.
test('an answer of /api/tools that is not a list of tools is no answer: nothing is hidden', async () => {
  const {toolAccess, may} = await import('../public/app/api.js');
  answer = (path) => (path === '/api/tools' ? json({rows: []}) : json({error: 'not_found'}, 404));
  const access = await toolAccess();
  assert.equal(access, null);
  assert.equal(may(access, 'catalog.bulk.edit', 'read+write'), true);
  assert.equal(await toolAccess(), access, 'asked once');
  assert.equal(requests.filter((r) => r.path === '/api/tools').length, 1);
});
