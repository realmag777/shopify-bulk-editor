// The inbox (stage 8, step 2; docs/mintwort-platform-foundations.md, §5): what
// the tools and the platform tell the shop's staff - open, snoozed, closed -
// and the reactions an event offers: dismiss, snooze for a day or a week.
//
// The API (src/http/routes/api-events.js):
// - GET  /api/events?view=&page=  - the events the person may see, newest first
// - GET  /api/events/count        - how many are open
// - POST /api/events/:id/dismiss, /api/events/:id/snooze {days}
//
// The words are the panel's, by the event's type; its data - a number, an
// operation's id, a product's title in a check - go into the page as text
// (textContent), never markup; the nodes are built here (D-057).

import {api, t, tn, refusalText, toolAccess, may, personText, exitDayText, planName} from './api.js';
import {adminLocale} from './money-format.js';
import {whenText, openOperationDetails, DISCREPANCIES_TAB} from './operations.js';
import {setInboxCount} from './nav.js';

export const VIEWS = Object.freeze(['open', 'snoozed', 'closed']);
export const PER_PAGE = 50;
const SNOOZES = Object.freeze([[1, 'inbox.snooze_day'], [7, 'inbox.snooze_week']]);

// ─── Words: plain values in, strings out ─────────────────────────────────────

// The catalogue's checks (stage 8, step 3): the event's type -> its words.
const CATALOG_TYPES = Object.freeze({
  'catalog.no_image': 'catalog_no_image',
  'catalog.zero_price': 'catalog_zero_price',
  'catalog.no_description': 'catalog_no_description',
});

// What an event says, by its type. A type the panel does not know yet - its
// source and type, rather than nothing. That the queue waits - only while the
// operation holds it now (`queueHeld`, R-156 a), not for every old event.
// Empty descriptions - also how many are known, while not all are. A check
// that found none any more - closed by itself - says so, not "0 products".
export function eventText(event, options = {}) {
  const data = event?.data ?? {};
  if (event?.type === 'operation.discrepancies') {
    const values = Number(data.values ?? 0);
    const text = tn('inbox.type.operation_discrepancies', values, values, String(data.batchId ?? '?'));
    return event.queueHeld === true ? `${text} ${t('inbox.type.queue_held')}` : text;
  }
  const catalog = CATALOG_TYPES[event?.type];
  if (catalog) {
    const count = Number(data.count ?? 0);
    if (count === 0) return t(`inbox.type.${catalog}_none`);
    const text = tn(`inbox.type.${catalog}`, count, count);
    const partly = event.type === 'catalog.no_description' && Number(data.checked) < Number(data.total);
    return partly ? `${text} ${t('inbox.type.catalog_described', Number(data.checked), Number(data.total))}` : text;
  }
  // A tool leaving the lab, or retiring (stage 8, step 4): which, the day,
  // the plans it goes to, then its own notice.
  if (event?.type === 'lab.exit' || event?.type === 'tool.retiring') {
    const title = event.sourceTitle ?? String(event.source ?? '?');
    const day = exitDayText(data.exitsAt, options.locale);
    const plans = Array.isArray(data.toPlans) ? data.toPlans.map(planName) : [];
    const parts = event.type === 'lab.exit'
      ? [t('inbox.type.lab_exit', title, day), ...(plans.length > 0 ? [t('inbox.type.lab_exit_plans', plans.join(', '))] : [])]
      : [t('inbox.type.tool_retiring', title, day)];
    if (data.notice) parts.push(String(data.notice));
    return parts.join(' ');
  }
  return t('inbox.type.unknown', sourceText(event), String(event?.type ?? '?'));
}

// The products a check names - their titles, one without a title by its id -
// and how many more it counted; null for another event or none named.
export function eventProducts(event) {
  if (!CATALOG_TYPES[event?.type]) return null;
  const products = Array.isArray(event.data?.products) ? event.data.products : [];
  if (products.length === 0) return null;
  const titles = products.map((product) => String(product?.title ?? '').trim() || t('inbox.product_untitled', String(product?.id ?? '?')));
  return {titles, more: Math.max(0, Number(event.data?.count ?? 0) - products.length)};
}

export function sourceText(event) {
  return event?.sourceTitle ?? (event?.source === 'platform' ? t('inbox.platform') : String(event?.source ?? '?'));
}

// What became of it, in the view it is shown in: in "open" nothing - a
// snoozed one whose time is up is open again, whatever its row says.
export function stateText(event, view, options = {}) {
  if (view === 'open') return '';
  if (view === 'snoozed') return t('inbox.snoozed_until', whenText(event.snoozedUntil, options));
  const when = whenText(event.resolvedAt, options);
  if (event.status === 'resolved' || event.resolvedBy?.kind === 'system') return t('inbox.resolved_itself', when);
  if (event.status === 'dismissed') return event.resolvedBy ? t('inbox.dismissed_by', personText(event.resolvedBy), when) : t('inbox.dismissed', when);
  return t(`inbox.status.${event.status}`, when);
}

export function errorText(error) {
  return refusalText(error) ?? (error?.code === 'not_open' ? t('inbox.error.not_open') : t('inbox.error.unknown'));
}

// ─── Nodes ───────────────────────────────────────────────────────────────────

function node(tag, {className = null, text = null, attributes = {}} = {}) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== null) element.textContent = text;
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

function button(className, text) {
  return node('button', {className: `botoscope-btn ${className}`, text, attributes: {type: 'button'}});
}

// `access` - toolAccess()'s answer; a test gives its own.
export async function initInboxPage(root, {locale = adminLocale(), timeZone = undefined, access: accessGiven = toolAccess()} = {}) {
  const access = await accessGiven;
  const canReact = may(access, 'inbox.events', 'read+write');
  const options = {locale, timeZone};
  let view = 'open';
  let page = 1;

  const tabs = node('div', {className: 'sbe-inbox-tabs', attributes: {role: 'tablist'}});
  const list = node('div', {className: 'sbe-inbox-list'});
  const status = node('p', {className: 'sbe-inbox-status', attributes: {role: 'status'}});
  status.hidden = true;
  root.textContent = '';
  root.append(tabs, status, list);

  const tabButtons = new Map();
  for (const key of VIEWS) {
    const tab = button('sbe-secondary sbe-inbox-tab', t(`inbox.view.${key}`));
    tab.dataset.view = key;
    tab.addEventListener('click', () => {
      view = key;
      page = 1;
      draw();
    });
    tabButtons.set(key, tab);
    tabs.appendChild(tab);
  }

  function say(text) {
    status.textContent = text;
    status.hidden = !text;
  }

  async function drawCount() {
    try {
      const {open} = await api.get('/api/events/count');
      tabButtons.get('open').textContent = open > 0 ? t('inbox.view.open_count', open) : t('inbox.view.open');
      // The menu's badge agrees with the page.
      setInboxCount(open);
    } catch {
      // The tab keeps its plain name.
    }
  }

  async function react(event, reaction, days = null) {
    say('');
    try {
      await api.post(`/api/events/${encodeURIComponent(event.id)}/${reaction}`, days === null ? {} : {days});
    } catch (error) {
      say(errorText(error));
    }
    await draw();
  }

  function eventNode(event) {
    const box = node('div', {className: `sbe-inbox-event sbe-inbox-${event.severity}`});
    const head = node('div', {className: 'sbe-inbox-head'});
    head.append(
      node('span', {className: 'sbe-inbox-severity', text: t(`inbox.severity.${event.severity}`)}),
      node('span', {className: 'sbe-inbox-source', text: sourceText(event)}),
      node('span', {className: 'sbe-inbox-when', text: whenText(event.updatedAt, options)}),
    );
    box.append(head, node('p', {className: 'sbe-inbox-text', text: eventText(event, options)}));
    // A check's first products, each as text.
    const named = eventProducts(event);
    if (named) {
      const products = node('ul', {className: 'sbe-inbox-products'});
      for (const title of named.titles) products.appendChild(node('li', {text: title}));
      if (named.more > 0) products.appendChild(node('li', {className: 'sbe-inbox-more', text: t('inbox.products_more', named.more)}));
      box.appendChild(products);
    }
    const state = stateText(event, view, options);
    if (state) box.appendChild(node('p', {className: 'sbe-inbox-state', text: state}));
    const actions = node('div', {className: 'sbe-inbox-actions'});
    // An operation's discrepancies: its report, on the tab of them.
    if (event.type === 'operation.discrepancies' && event.data?.batchId) {
      const details = button('sbe-secondary sbe-inbox-details', t('inbox.details'));
      details.addEventListener('click', () => openOperationDetails(event.data.batchId, {locale, tab: DISCREPANCIES_TAB}));
      actions.appendChild(details);
    }
    if (canReact && view !== 'closed') {
      if (event.reactions?.includes('snooze')) {
        for (const [days, key] of SNOOZES) {
          const snooze = button('sbe-secondary sbe-inbox-snooze', t(key));
          snooze.addEventListener('click', () => react(event, 'snooze', days));
          actions.appendChild(snooze);
        }
      }
      if (event.reactions?.includes('dismiss')) {
        const dismiss = button('sbe-primary sbe-inbox-dismiss', t('inbox.dismiss'));
        dismiss.addEventListener('click', () => react(event, 'dismiss'));
        actions.appendChild(dismiss);
      }
    }
    if (actions.children.length > 0) box.appendChild(actions);
    return box;
  }

  async function draw() {
    for (const [key, tab] of tabButtons) {
      tab.classList.toggle('sbe-active', key === view);
      tab.setAttribute('aria-selected', String(key === view));
    }
    list.textContent = t('common.loading');
    drawCount();
    let found;
    try {
      found = await api.get(`/api/events?view=${encodeURIComponent(view)}&page=${encodeURIComponent(String(page))}`);
    } catch (error) {
      list.textContent = '';
      say(errorText(error));
      root.dataset.state = 'error';
      return;
    }
    list.textContent = '';
    if (found.rows.length === 0) {
      list.appendChild(node('p', {className: 'sbe-inbox-empty', text: t(`inbox.empty.${view}`)}));
    }
    for (const event of found.rows) list.appendChild(eventNode(event));
    const pages = Math.max(1, Math.ceil(Number(found.total ?? 0) / PER_PAGE));
    if (pages > 1) {
      const pager = node('div', {className: 'sbe-inbox-pager'});
      const back = button('sbe-secondary', '‹');
      const next = button('sbe-secondary', '›');
      back.disabled = page <= 1;
      next.disabled = page >= pages;
      back.addEventListener('click', () => { page -= 1; draw(); });
      next.addEventListener('click', () => { page += 1; draw(); });
      pager.append(back, node('span', {text: t('inbox.page', page, pages)}), next);
      list.appendChild(pager);
    }
    root.dataset.state = 'ready';
  }

  await draw();
  return {draw, get view() { return view; }};
}

const inboxRoot = typeof document !== 'undefined' ? document.getElementById('sbe-inbox') : null;
if (inboxRoot) initInboxPage(inboxRoot);
