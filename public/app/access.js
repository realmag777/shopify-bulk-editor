// The page of Access (stage 6, step 4; foundations §2.2, §2.3; D-114, D-117
// item 7): who in the shop may use which tool - the tool access.manage.
//
// - What is in force, said first (Q-057, D-119): until the store owner saves
//   the settings, nobody but the owner edits - a person Shopify gives access
//   to products may look - and the list shows the people who opened Mintwort
//   with what each may do now, which the owner's first save keeps as the
//   settings; after it, whose settings and since when.
// - What Shopify tells about a person's products is general access, never the
//   role (S-87): the page says so, and never calls it "can edit".
// - A row a person: the name, else the verified address, else "User #id";
//   Owner, Collaborator, "Email not verified in Shopify"; when last here; what
//   Shopify lets them do with products; the main checkbox and a level of each
//   tool. Where Shopify's permissions stop a person short of the settings, the
//   row says so (Q-056, Q-061).
// - Nobody gives more than they may use (Q-058): such levels are not offered.
//   The owner's row and the asker's own are not edited here.
// - The journal of changes under it.
//
// What comes from the shop - names, addresses - goes in as text, never as
// markup (D-057).

import {api, t, ApiError, refusalText, personText, toolAccess, may, labNotice} from './api.js';
import {adminLocale} from './money-format.js';
import {whenText} from './operations.js';

// Search from this many characters (foundations §2.3).
export const SEARCH_FROM = 3;
const RANK = Object.freeze({none: 0, read: 1, 'read+write': 2});

function node(tag, {className = null, text = null, attributes = {}} = {}) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== null) element.textContent = text;
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

const topLevel = (tool) => (tool.levels.includes('read+write') ? 'read+write' : 'read');

// The settings a row starts with: the saved ones once the owner's settings
// are in force; before, what the person may do now - from Shopify - which is
// what the owner's first save keeps (Q-057).
export function startingLevels(person, state) {
  if (state.configured) return {allowAll: person.settings.allowAll, tools: {...person.settings.tools}};
  return {allowAll: false, tools: Object.fromEntries(state.tools.map((tool) => [tool.id, person.effective[tool.id] ?? 'none']))};
}

// Whether the row is the asker's to change: not the owner's, not their own.
export function editable(person, state) {
  if (person.owner) return false;
  return !(person.me && !state.me.owner);
}

// Whether the asker may give `level` of `toolId` (Q-058): the owner any, else
// not above their own.
export function mayGive(state, toolId, level) {
  if (state.me.owner || level === 'none') return true;
  return RANK[level] <= RANK[state.me.levels?.[toolId] ?? 'none'];
}

// Whether a person matches the search: the words they are shown by, their id.
export function matches(person, query) {
  const q = String(query ?? '').trim().toLowerCase();
  if (q.length < SEARCH_FROM) return true;
  return [personText(person.label, person.userId), person.userId].some((text) => String(text).toLowerCase().includes(q));
}

// A level in words.
export const levelText = (level) => t(`access.level.${level ?? 'none'}`);

// What Shopify lets a person change, in words (D-121): no products at all, or
// titles and prices - by the probes with the person's own token: yes, no, or
// not checked yet.
export function shopifyText(shopify) {
  if (!shopify?.products) return `${t('access.column.shopify')}: ${t('access.shopify.none')}`;
  const answer = (value) => t(`access.shopify_answer.${value === true ? 'yes' : (value === false ? 'no' : 'unknown')}`);
  return t('access.shopify_edits', answer(shopify.titles), answer(shopify.prices), answer(shopify.inventory));
}

// The day a person was last here (D-114: the date of the last visit). The
// mark is their last exchange with Shopify, made at most once an hour - a
// time of day would claim more than it knows.
export function dayText(value, {locale = undefined, timeZone = undefined} = {}) {
  if (!value) return '';
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return '';
  return new Intl.DateTimeFormat(locale, {year: 'numeric', month: '2-digit', day: '2-digit', timeZone}).format(at);
}

// A row of the journal of changes: what changed and how, in words.
export function changeText(row) {
  if (row.what === 'configured') return {what: t('access.changes.configured'), change: ''};
  if (row.what === 'allow_all') {
    const word = (value) => (value === '1' ? t('access.changes.on') : t('access.changes.off'));
    return {what: t('access.changes.all'), change: `${word(row.before)} → ${word(row.after)}`};
  }
  return {what: row.tool?.title ?? '', change: `${levelText(row.before)} → ${levelText(row.after)}`};
}

// Why a save was refused, in words.
export function saveErrorText(error) {
  const refused = refusalText(error);
  if (refused && error.body?.reason !== 'owner_first' && error.body?.reason !== 'above_own_level') return refused;
  const code = error instanceof ApiError ? (error.body?.reason ?? error.code) : null;
  const known = ['owner_first', 'owner_rights', 'own_rights', 'above_own_level', 'invalid_person', 'invalid_level'];
  return known.includes(code) ? t(`access.error.${code}`) : t('access.error.save_failed');
}

// The tools only the owner uses once the settings are in force (stage 8,
// step 2; R-153): a tool added after the owner saved - the inbox - is none
// for everyone else until given, and the owner should know. Access itself is
// the owner's by design and not said. Nobody but the owner on the list -
// nothing to say. By what the owner gave in the settings - the main checkbox
// gives all - not by what a person may use in the end: a tool given and
// capped by Shopify is not the owner's to give again (seen in the admin,
// 17.10).
export function unsharedTools(state) {
  if (!state?.configured || !state.me?.owner) return [];
  const others = (state.people ?? []).filter((person) => !person.owner);
  if (others.length === 0) return [];
  const given = (person, toolId) => person.settings?.allowAll === true || (person.settings?.tools?.[toolId] ?? 'none') !== 'none';
  return (state.tools ?? []).filter((tool) => tool.id !== 'access.manage'
    && others.every((person) => !given(person, tool.id)));
}

// The lab (stage 7, step 5; foundations §1.5 item 2): the shop's tools of the
// lab, each switched on or off here - off until switched on, for the owner
// too. `access` - toolAccess()'s answer; whoever manages access at read+write
// switches them (PUT /api/tools/lab). The core has none: extensions bring them.
export function drawLab(section, access) {
  section.textContent = '';
  section.appendChild(node('h2', {className: 'sbe-access-lab-title', text: t('access.lab.title')}));
  section.appendChild(node('p', {className: 'sbe-access-lab-note', text: t('access.lab.note')}));
  const tools = (access?.tools ?? []).filter((tool) => tool.lab === 'on' || tool.lab === 'off');
  if (tools.length === 0) {
    section.appendChild(node('p', {className: 'sbe-access-lab-empty', text: t('access.lab.empty')}));
    return;
  }
  const manage = may(access, 'access.manage', 'read+write');
  const list = node('ul', {className: 'sbe-access-lab-list'});
  for (const tool of tools) {
    const item = node('li', {className: 'sbe-access-lab-tool'});
    const label = node('label');
    const box = node('input', {attributes: {type: 'checkbox'}});
    box.checked = tool.lab === 'on';
    box.disabled = !manage;
    const status = node('span', {className: 'sbe-access-lab-status', attributes: {role: 'status'}});
    box.addEventListener('change', async () => {
      box.disabled = true;
      status.textContent = '';
      try {
        const answer = await api.put('/api/tools/lab', {toolId: tool.id, enabled: box.checked});
        box.checked = answer?.lab === 'on';
      } catch (error) {
        box.checked = !box.checked;
        status.textContent = refusalText(error) ?? t('access.lab.failed');
      } finally {
        box.disabled = !manage;
      }
    });
    label.append(box, node('span', {className: 'sbe-access-lab-name', text: String(tool.title ?? tool.id)}));
    item.append(label, node('span', {className: 'sbe-access-lab-desc', text: String(tool.description ?? '')}), status);
    // When it leaves the lab (stage 8, step 4): the yellow plate.
    const plate = labNotice(tool);
    if (plate) item.appendChild(plate);
    list.appendChild(item);
  }
  section.appendChild(list);
}

export async function initAccessPage(root, {locale = adminLocale()} = {}) {
  let state;
  try {
    state = await api.get('/api/access');
  } catch (error) {
    root.dataset.state = 'error';
    root.textContent = refusalText(error) ?? t('common.error');
    return null;
  }

  const edits = new Map();
  let dirty = false;
  let query = '';

  const mode = node('p', {className: 'sbe-access-mode'});
  // The tools nobody but the owner has yet (R-153), said under what is in force.
  const unsharedNote = node('p', {className: 'sbe-access-unshared', attributes: {role: 'note'}});
  unsharedNote.hidden = true;
  // What Shopify tells about a person's products is general access, not the
  // role (S-87, D-119): said once, over the table.
  const shopifyNote = node('p', {className: 'sbe-access-shopify-note', text: t('access.shopify_note')});
  const search = node('input', {className: 'sbe-access-search-input', attributes: {type: 'search', maxlength: '120', placeholder: t('access.search'), 'aria-label': t('access.search')}});
  const searchHint = node('span', {className: 'sbe-access-search-hint', text: t('access.search_hint')});
  const searchBox = node('div', {className: 'sbe-access-search'});
  searchBox.append(search, searchHint);
  const scroll = node('div', {className: 'sbe-access-scroll'});
  const empty = node('p', {className: 'sbe-access-empty'});
  const saveButton = node('button', {className: 'botoscope-btn sbe-primary sbe-access-save', attributes: {type: 'button'}});
  const saveStatus = node('span', {className: 'sbe-access-save-status', attributes: {role: 'status'}});
  const actions = node('div', {className: 'sbe-access-actions'});
  actions.append(saveButton, saveStatus);
  const changes = node('section', {className: 'sbe-access-changes'});
  const lab = node('section', {className: 'sbe-access-lab'});
  root.textContent = '';
  root.append(mode, unsharedNote, shopifyNote, searchBox, scroll, empty, actions, lab, changes);

  function drawMode() {
    if (state.configured) {
      mode.textContent = t('access.mode.owner', whenText(state.configured.at, {locale}), personText(state.configured.byLabel, state.configured.by));
    } else {
      mode.textContent = state.me.owner ? t('access.mode.shopify') : t('access.mode.shopify_not_owner');
    }
    mode.classList.toggle('sbe-access-mode-shopify', !state.configured);
    const unshared = unsharedTools(state);
    unsharedNote.textContent = unshared.length > 0 ? t('access.unshared', unshared.map((tool) => tool.title).join(', ')) : '';
    unsharedNote.hidden = unshared.length === 0;
  }

  function drawSave() {
    saveButton.textContent = state.configured ? t('access.save') : t('access.save_first');
    // The first save is the owner's (Q-057): it puts the settings in force as
    // they stand, nothing changed or not.
    saveButton.disabled = state.configured ? !dirty : !state.me.owner;
    saveButton.hidden = !state.me.owner && !state.configured;
  }

  function levelCell(person, tool, levels, enabled) {
    const cell = node('td', {className: 'sbe-access-tool'});
    if (levels.allowAll || person.owner) {
      cell.appendChild(node('span', {className: 'sbe-access-level-all', text: levelText(topLevel(tool))}));
    } else {
      const select = node('select', {className: 'sbe-access-level', attributes: {'aria-label': `${tool.title}: ${personText(person.label, person.userId)}`}});
      for (const level of ['none', ...tool.levels]) {
        const option = node('option', {text: levelText(level), attributes: {value: level}});
        if (!mayGive(state, tool.id, level) && level !== levels.tools[tool.id]) option.disabled = true;
        select.appendChild(option);
      }
      select.value = levels.tools[tool.id] ?? 'none';
      select.disabled = !enabled;
      select.addEventListener('change', () => {
        edits.get(person.userId).tools[tool.id] = select.value;
        dirty = true;
        drawSave();
      });
      cell.appendChild(select);
    }
    // Shopify's permissions stop the person short of what the settings give
    // (Q-056, Q-061): said, with what they may do in fact.
    if (state.configured && person.cappedByShopify.includes(tool.id) && !person.owner) {
      const inFact = levelText(person.effective[tool.id]);
      cell.appendChild(node('span', {className: 'sbe-access-capped', text: t('access.capped', inFact)}));
    }
    return cell;
  }

  function personCell(person) {
    const cell = node('td', {className: 'sbe-access-person'});
    cell.appendChild(node('span', {className: 'sbe-access-name', text: personText(person.label, person.userId)}));
    const badges = node('span', {className: 'sbe-access-badges'});
    if (person.owner) badges.appendChild(node('span', {className: 'sbe-access-badge', text: t('access.badge.owner')}));
    if (person.collaborator) badges.appendChild(node('span', {className: 'sbe-access-badge', text: t('access.badge.collaborator')}));
    if (person.me) badges.appendChild(node('span', {className: 'sbe-access-badge', text: t('access.badge.you')}));
    if (badges.children.length > 0) cell.appendChild(badges);
    // When last here and what Shopify lets them change: under the name, so the
    // tools fit the admin's frame at 1333 px.
    const facts = node('span', {className: 'sbe-access-facts'});
    facts.append(
      node('span', {text: `${t('access.column.last_seen')}: `}),
      node('span', {className: 'sbe-access-seen', text: dayText(person.lastSeenAt, {locale})}),
    );
    cell.appendChild(facts);
    cell.appendChild(node('span', {className: 'sbe-access-shopify', text: shopifyText(person.shopify)}));
    if (!person.emailVerified) cell.appendChild(node('span', {className: 'sbe-access-unverified', text: t('access.badge.unverified')}));
    if (person.owner) cell.appendChild(node('span', {className: 'sbe-access-note', text: t('access.owner_row')}));
    else if (person.me && !state.me.owner) cell.appendChild(node('span', {className: 'sbe-access-note', text: t('access.own_row')}));
    return cell;
  }

  function drawTable() {
    edits.clear();
    dirty = false;
    scroll.textContent = '';
    const table = node('table', {className: 'sbe-access-table'});
    const head = node('tr');
    for (const words of [t('access.column.person'), t('access.column.all'), ...state.tools.map((tool) => tool.title)]) {
      head.appendChild(node('th', {text: words}));
    }
    table.appendChild(head);
    for (const person of state.people) {
      const levels = startingLevels(person, state);
      edits.set(person.userId, levels);
      const enabled = editable(person, state);
      const tr = node('tr', {className: 'sbe-access-row'});
      tr.dataset.userId = person.userId;
      const all = node('input', {className: 'sbe-access-all', attributes: {type: 'checkbox', 'aria-label': `${t('access.column.all')}: ${personText(person.label, person.userId)}`}});
      all.checked = person.owner || levels.allowAll;
      all.disabled = !enabled || (!state.me.allowAll && !levels.allowAll);
      all.addEventListener('change', () => {
        edits.get(person.userId).allowAll = all.checked;
        dirty = true;
        redrawRow(tr, person);
      });
      const allCell = node('td', {className: 'sbe-access-all-cell'});
      allCell.appendChild(all);
      tr.append(
        personCell(person),
        allCell,
        ...state.tools.map((tool) => levelCell(person, tool, levels, enabled)),
      );
      table.appendChild(tr);
    }
    scroll.appendChild(table);
    drawSave();
    filter();
  }

  // The checkbox changed: the row's tools drawn again, the levels kept.
  function redrawRow(tr, person) {
    const levels = edits.get(person.userId);
    const enabled = editable(person, state);
    const cells = [...tr.querySelectorAll('td.sbe-access-tool')];
    state.tools.forEach((tool, index) => cells[index].replaceWith(levelCell(person, tool, levels, enabled)));
    drawSave();
  }

  function filter() {
    let shown = 0;
    for (const tr of scroll.querySelectorAll('tr.sbe-access-row')) {
      const person = state.people.find((one) => one.userId === tr.dataset.userId);
      tr.hidden = !matches(person, query);
      if (!tr.hidden) shown += 1;
    }
    empty.textContent = state.people.length === 0 ? t('access.nobody') : (shown === 0 ? t('access.nothing_found') : '');
    empty.hidden = empty.textContent === '';
  }

  search.addEventListener('input', () => {
    query = search.value;
    filter();
  });

  saveButton.addEventListener('click', async () => {
    const people = state.people
      .filter((person) => editable(person, state))
      .map((person) => ({userId: person.userId, allowAll: edits.get(person.userId).allowAll, tools: {...edits.get(person.userId).tools}}));
    if (people.length === 0 && state.configured) return;
    saveButton.disabled = true;
    saveStatus.textContent = '';
    try {
      state = await api.put('/api/access', {people});
      drawMode();
      drawTable();
      saveStatus.textContent = t('access.saved');
      await loadChanges(1);
    } catch (error) {
      saveStatus.textContent = saveErrorText(error);
      drawSave();
    }
  });

  async function loadChanges(page) {
    changes.textContent = '';
    changes.appendChild(node('h2', {className: 'sbe-access-changes-title', text: t('access.changes.title')}));
    let answer;
    try {
      answer = await api.get(`/api/access/changes?${new URLSearchParams({page: String(page)})}`);
    } catch (error) {
      changes.appendChild(node('p', {className: 'sbe-access-empty', text: refusalText(error) ?? t('access.changes.load_failed')}));
      return;
    }
    if (answer.rows.length === 0) {
      changes.appendChild(node('p', {className: 'sbe-access-empty', text: t('access.changes.empty')}));
      return;
    }
    const table = node('table', {className: 'sbe-access-changes-table'});
    const head = node('tr');
    for (const words of [t('access.changes.when'), t('access.changes.who'), t('access.changes.whom'), t('access.changes.what'), t('access.changes.change')]) {
      head.appendChild(node('th', {text: words}));
    }
    table.appendChild(head);
    for (const row of answer.rows) {
      const {what, change} = changeText(row);
      const tr = node('tr');
      tr.append(
        node('td', {text: whenText(row.at, {locale})}),
        node('td', {text: personText(row.by)}),
        node('td', {text: row.what === 'configured' ? '' : personText(row.subject)}),
        node('td', {text: what}),
        node('td', {text: change}),
      );
      table.appendChild(tr);
    }
    changes.appendChild(table);
    const pages = Math.max(1, Math.ceil(answer.total / answer.perPage));
    if (pages > 1) {
      const pager = node('div', {className: 'sbe-access-pager'});
      const back = node('button', {className: 'botoscope-btn sbe-secondary', text: '‹', attributes: {type: 'button'}});
      const next = node('button', {className: 'botoscope-btn sbe-secondary', text: '›', attributes: {type: 'button'}});
      back.disabled = page <= 1;
      next.disabled = page >= pages;
      back.addEventListener('click', () => loadChanges(page - 1));
      next.addEventListener('click', () => loadChanges(page + 1));
      pager.append(back, node('span', {text: t('bulk.page', page, pages)}), next);
      changes.appendChild(pager);
    }
  }

  drawMode();
  drawTable();
  drawLab(lab, await toolAccess());
  await loadChanges(1);
  root.dataset.state = 'ready';
  return {get state() { return state; }};
}

const accessRoot = typeof document !== 'undefined' ? document.getElementById('sbe-access') : null;
if (accessRoot) initAccessPage(accessRoot);
