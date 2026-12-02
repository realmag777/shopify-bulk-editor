// The running operations of the shop (stage 5, step 3; D-097): the bar at the
// top of every page of the app, the details of one operation, the history.
//
// A person who confirmed an operation must see that it goes (D-097). The bar
// shows what was started, its state - queued with its place, running, stopping,
// stopped, finished, finished with discrepancies - how far it is, what is left,
// and the buttons: details, stop (confirmed first), close once it is over.
// Its state is the server's, asked again every few seconds, so it is the same
// on every page and after a reload; nothing of it lives in the browser.
//
// The API (src/http/routes/api-operations.js):
// - GET  /api/operations/active       - {currency, operations: [...], finished, held: [...]}
// - GET  /api/operations?page=        - the history, newest first
// - GET  /api/operations/:id          - {currency, operation}
// - GET  /api/operations/:id/items    - the operation's rows, by status, a page at a time
// - GET  /api/operations/:id/discrepancies - its discrepancies, a page at a time
// - POST /api/operations/:id/stop     - stop it, or take it out of the queue
// - POST /api/operations/:id/close    - the finished bar closed, for this person
// - POST /api/operations/queue/continue - {operationId}: that operation's hold
//   released, no other; the queue goes on once none is left (D-110)
//
// An operation that ends with discrepancies - values another program changed
// around it (stage 5, step 5; D-071 item 5) - holds the shop's queue: the bar
// says so to every staff member, with its report and "Continue the queue" -
// which releases that operation's hold only (D-110). One queued behind holds
// says which operations hold it, so the person sees where to press.
//
// An operation over that wrote something is rolled back from the bar ("Roll
// back what was written") and from the history ("Roll back") - stage 5, step 6
// (D-101 item 5): the preview of the rollback, shared with the bulk edit
// (operation-preview.js), and its confirmation. The rollback is an operation
// itself, on the bar like any; it is not rolled back in turn (D-102 item 1).
// - POST /api/operations/:id/rollback - its preview; the draft's items and the
//   confirmation under /api/operations/rollback/drafts/:id
//
// Everything from the shop - a title, a price, an old value - goes into the page
// as text (textContent); the markup is built as nodes here, and
// Helper.create_element gets nothing (D-057).

import {api, t, tn, formatNumber, personText, refusalText, toolAccess, may} from './api.js';
import Sidebar from '../ui/lib/sidebar.js';
import {message} from '../ui/lib/functions.js';
import {adminLocale, formatPrice} from './money-format.js';
import {showPreview, operationErrorText, applyWords, valueClass, awaitBuilt, buildingText} from './operation-preview.js';
import {pointsState, lastPoints} from './points.js';

// While something is queued or running the bar is asked every 2.5 s (D-097:
// every 2-3 s); otherwise every 15 s, so an operation started by someone else
// shows up without a reload.
export const POLL_ACTIVE_MS = 2_500;
export const POLL_IDLE_MS = 15_000;
export const ITEMS_PER_PAGE = 50;
export const HISTORY_PER_PAGE = 20;

const ACTIVE = new Set(['queued', 'running', 'stopping']);
// The tool of a rollback (src/core/tools/tools.json).
const ROLLBACK_TOOL = 'catalog.bulk.rollback';
// The fields whose values are money, written in the shop's currency.
const MONEY_FIELDS = new Set(['price', 'compare_at_price']);

export function pollDelay(state) {
  return (state?.operations ?? []).some((operation) => ACTIVE.has(operation.status)) ? POLL_ACTIVE_MS : POLL_IDLE_MS;
}

// Said on the document when operations the bar saw queued or running are over
// at its next ask (stage 5, step 4): a page that shows products asks for them
// again, so what the operation wrote is what the person sees under the bar.
// {detail: {ids}}.
export const OPERATION_OVER_EVENT = 'sbe:operation-over';

// The ids of the operations active in `previous` and not active in `next`.
export function operationsOver(previous, next) {
  const stillActive = new Set((next?.operations ?? []).filter((operation) => ACTIVE.has(operation.status)).map((operation) => operation.id));
  return (previous?.operations ?? [])
    .filter((operation) => ACTIVE.has(operation.status) && !stillActive.has(operation.id))
    .map((operation) => operation.id);
}

// A redraw that waits while a pointer is pressed inside `element` (29.09, N4).
// A button replaced between its press and its release gets no click at all:
// the browser fires none. The bar is redrawn by every poll, and a press that
// took one in - a slow click, a held button - was lost, "Stop" first among
// them. The returned function redraws at once, or right after the release -
// after the click it ends in, once. A pointer that leaves the element while
// pressed would end in no click anyway.
export function pressGuard(element, redraw) {
  let pressed = false;
  let pending = false;
  const release = () => {
    if (!pressed) return;
    pressed = false;
    if (!pending) return;
    pending = false;
    setTimeout(redraw, 0);
  };
  element.addEventListener('pointerdown', () => {
    pressed = true;
  });
  element.addEventListener('pointerleave', release);
  element.ownerDocument?.addEventListener('pointerup', release);
  element.ownerDocument?.addEventListener('pointercancel', release);
  return () => {
    if (!pressed) return redraw();
    pending = true;
    return undefined;
  };
}

// A count in words: the one rule for numbers (api.js, formatNumber; D-114).
function countText(n, locale) {
  return formatNumber(n, locale);
}

// ─── Words: plain values in, strings out ─────────────────────────────────────

// How a value of the operation's field is written: a price in the shop's
// currency, anything else as it is.
export function valueFormat(field, {currency = null, locale = undefined} = {}) {
  if (MONEY_FIELDS.has(field)) return (value) => formatPrice(value, currency, {locale});
  // A status as the table writes it: "Unlisted", not UNLISTED (stage 9).
  if (field === 'status') return (value) => t(`products.status.${String(value).toLowerCase()}`);
  return (value) => String(value);
}

// A value in the details and the report: an empty one - none, or a type
// emptied to "" - is a dash, as the preview writes it (R-225).
export function emptyOr(value, format) {
  return value === null || value === undefined || value === '' ? '—' : format(value);
}

function roundText(rule) {
  if (rule === 'up_1') return t('operations.round.up_1');
  if (rule === 'up_0.05') return t('operations.round.up_005');
  if (rule === 'up_0.10') return t('operations.round.up_010');
  return t('operations.round.ending', rule);
}

// What was started: "Price +100%, rounded up to the ending .89 - 100 products";
// a rollback: "Rollback of operation #12 (Price) - 2 products".
export function operationText(operation, {currency = null, locale = undefined} = {}) {
  const {field, action, params = {}} = operation.description ?? {};
  const money = valueFormat(field, {currency, locale});
  const fieldWords = t(`bulk.field.${field}`);
  const total = operation.products?.total ?? 0;
  if (action === 'rollback') {
    return tn('operations.what', total, t('operations.action.rollback', String(params.operationId ?? '?'), fieldWords), countText(total, locale));
  }
  let what;
  switch (action) {
    case 'increase_percent': what = t('operations.action.increase_percent', params.percent); break;
    case 'decrease_percent': what = t('operations.action.decrease_percent', params.percent); break;
    case 'increase_fixed': what = t('operations.action.increase_fixed', money(params.amount)); break;
    case 'decrease_fixed': what = t('operations.action.decrease_fixed', money(params.amount)); break;
    case 'round': what = t('operations.action.round'); break;
    // Stage 9, step 2b: a compare-at price from the price.
    case 'from_price': what = t('operations.action.from_price', params.percent); break;
    // Money by its amount; a text or a status by its value (stage 9).
    case 'set':
      if (field === 'tags') what = params.tags ? t('operations.action.set_tags', params.tags) : t('operations.action.clear');
      else what = t('operations.action.set', MONEY_FIELDS.has(field) ? money(params.amount) : money(params.value));
      break;
    case 'clear': what = t('operations.action.clear'); break;
    // Tags (step 3): "Tags “sale, new” added".
    case 'add': what = t('operations.action.add_tags', params.tags ?? ''); break;
    case 'remove': what = t('operations.action.remove_tags', params.tags ?? ''); break;
    case 'prepend': what = t('operations.action.prepend', params.text); break;
    case 'append': what = t('operations.action.append', params.text); break;
    case 'replace': what = t('operations.action.replace', params.find, params.with ?? ''); break;
    default: what = String(action ?? '');
  }
  const rounding = params.round ? `, ${roundText(params.round)}` : '';
  return tn('operations.what', total, `${fieldWords} ${what}${rounding}`, countText(total, locale));
}

// Whether the person may start rolling it back: the server says it may be
// (over, wrote something, not a rollback itself) and no rollback of it is
// queued or running already - that one is on the bar. A rollback over, even
// "done", leaves the button (D-127, R-188): a rollback always puts back the
// operation's "before", and the values may have changed again since - in the
// admin, by another app; one left alone before D-127 may wait too. Nothing to
// return - the preview says so.
export function canRollBack(operation) {
  return Boolean(operation?.reversible) && !(operation.rolledBack && ['queued', 'running'].includes(operation.rolledBack.status));
}

// Who continued the queue this operation held, and why - "Continue the queue"
// or the rollback of it (D-101 item 5). '' when nobody did.
export function releasedText(operation) {
  const released = operation?.queueReleased;
  if (!released) return '';
  const who = released.mine ? t('operations.who_you') : personText(released.byLabel, released.by);
  return released.forRollback ? t('operations.released.rollback', who, released.forRollback) : t('operations.released.continue', who);
}

// Its discrepancies with changes made outside Mintwort (D-071 item 5): values
// skipped because Shopify held something else before the write, and values
// another program changed after it. An operation from before step 5 has its
// skipped values only.
export function discrepancyCount(operation) {
  return Math.max(Number(operation.discrepancies?.values ?? 0), Number(operation.values?.conflict ?? 0));
}

// Why the worker stopped an operation no person stopped (stage 6, step 3):
// the code of the check of access that refused its author, in words.
const STOP_REASONS = Object.freeze({
  no_right: 'stopped_no_access',
  not_registered: 'stopped_no_access',
  no_rights: 'stopped_no_access',
  shopify_scope: 'stopped_shopify_scope',
  // The cap by field (D-121): what Shopify lets the author change.
  shopify_products: 'stopped_shopify_scope',
  shopify_prices: 'stopped_shopify_prices',
  shopify_inventory: 'stopped_shopify_inventory',
  shopify_unprobed: 'stopped_no_access',
  shopify_refused: 'stopped_no_access',
  unknown_tool: 'stopped_tool_gone',
  tool_retired: 'stopped_tool_gone',
  level_not_offered: 'stopped_tool_gone',
  // The shop's plan and lab (stage 7, step 2): not the author's rights.
  not_in_plan: 'stopped_not_in_plan',
  lab_off: 'stopped_lab_off',
  no_plan: 'stopped_no_plan',
  // A mass operation that holds no reserve of points (stage 7, step 3).
  no_reserve: 'stopped_no_reserve',
});

// The state in words. A finished operation with discrepancies says so; one
// the worker stopped says why; a running one the pause of writing holds says
// that it waits (development; 07.10, 12:57).
export function statusText(operation) {
  switch (operation.status) {
    case 'queued': return t('operations.status.queued', operation.position ?? '?');
    case 'running': return operation.writesPaused ? t('operations.status.waiting_paused') : t('operations.status.running');
    case 'stopping': return t('operations.status.stopping');
    case 'cancelled': {
      const reason = STOP_REASONS[operation.stopReason];
      return reason ? t(`operations.status.${reason}`) : t('operations.status.cancelled');
    }
    case 'done':
    case 'done_with_errors':
      if (discrepancyCount(operation) > 0) return t('operations.status.done_discrepancies');
      if ((operation.values?.failed ?? 0) > 0) return t('operations.status.done_errors');
      return t('operations.status.done');
    default: return String(operation.status ?? '');
  }
}

// How far it is: products whose values are all settled - written, skipped,
// failed or cancelled - out of the operation's products. The number written is
// what the person paid for (points arrive at stage 7; D-097 item 8).
export function progressOf(operation) {
  const total = Number(operation.products?.total ?? 0);
  const settled = Math.min(total, Number(operation.products?.settled ?? 0));
  const written = Number(operation.products?.written ?? 0);
  const percent = total > 0 ? Math.floor((settled / total) * 100) : 0;
  return {total, settled, written, percent};
}

export function durationText(seconds) {
  if (seconds === null || seconds === undefined) return '';
  const minutes = Math.ceil(Number(seconds) / 60);
  if (minutes < 1) return t('bulk.duration.under_minute');
  if (minutes < 60) return t('bulk.duration.minutes', minutes);
  return t('bulk.duration.hours', Math.floor(minutes / 60), minutes % 60);
}

// Which operations hold the queue, in words: "operation #447", "operations
// #447 and #450" (D-110).
export function heldByText(ids) {
  const numbers = ids.map((id) => t('operations.held.number', String(id)));
  const list = numbers.length > 1 ? t('operations.held.list_and', numbers.slice(0, -1).join(', '), numbers.at(-1)) : numbers[0];
  return tn('operations.held.by', numbers.length, list);
}

// The line under the bar's stripe. `held` - an operation with discrepancies
// holds the queue: a queued one waits for it (D-071 item 5). Which ones hold it
// the server says (`heldBy`, D-110), and the line names them.
export function progressText(operation, {locale = undefined, held = false, heldBy = operation.heldBy ?? []} = {}) {
  const {total, settled, written, percent} = progressOf(operation);
  const n = (value) => countText(value, locale);
  switch (operation.status) {
    case 'queued':
      if (heldBy.length > 0) return tn('operations.progress.queued_held_by', total, n(total), heldByText(heldBy));
      return tn(held ? 'operations.progress.queued_held' : 'operations.progress.queued', total, n(total));
    case 'cancelled':
      return t('operations.progress.cancelled', n(written), n(total));
    case 'done':
    case 'done_with_errors': {
      // Older than the journal's term: its report went with its rows, and a
      // count of none would say there were none (D-107).
      if (operation.purgedAt) return t('operations.progress.done_purged', n(written), n(total));
      const line = t('operations.progress.done', n(written), n(total), n(discrepancyCount(operation)));
      // With discrepancies and not holding the queue - someone continued it,
      // or a rollback released it - it says so: the bar tells whether the
      // queue stands (D-104 item 3). One that holds it is on the bar as "Queue
      // paused".
      return discrepancyCount(operation) > 0 && !operation.holdsQueue ? `${line} · ${t('operations.progress.queue_goes_on')}` : line;
    }
    default: {
      const line = t('operations.progress.running', n(settled), n(total), percent);
      // Held by the pause of writing: no time to say.
      const left = operation.writesPaused ? '' : durationText(operation.remainingSeconds);
      return left ? `${line} · ${t('operations.progress.left', left)}` : line;
    }
  }
}

// A row of the operation: written, waiting, skipped because Shopify held
// something else, failed, cancelled by the stop, or replaced by a later edit.
// A rollback's rows the same, never skipped (D-127).
export const ITEM_STATUSES = Object.freeze(['applied', 'waiting', 'conflict', 'failed', 'cancelled', 'replaced']);

// The details' tab with the report of the discrepancies (D-071 item 5).
export const DISCREPANCIES_TAB = 'discrepancies';

// Why a row failed, in words when it is one of ours: a product or variant
// gone from the shop since the preview (tenant.js, GONE); Shopify's own
// message as it came.
export function itemStatusText(item) {
  const words = t(`operations.item.${item.status}`);
  if (item.status !== 'failed' || !item.error) return words;
  return `${words}: ${item.error === 'gone' ? t('operations.error.gone') : item.error}`;
}

// Who started it (D-116 item 1): the person themselves, or another as the
// online exchange told us of them (D-115 item 1) - the name, else the verified
// address, else "User #id" - so the owner knows whom a stop concerns.
export function startedByText(operation) {
  return operation.mine ? t('operations.started_by_you') : t('operations.started_by', personText(operation.actorLabel, operation.actor));
}

export function whenText(value, {locale = undefined, timeZone = undefined} = {}) {
  if (!value) return '';
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return '';
  return new Intl.DateTimeFormat(locale, {year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZone}).format(at);
}

// ─── Nodes ───────────────────────────────────────────────────────────────────

function node(tag, {className = null, text = null, attributes = {}} = {}) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== null) element.textContent = text;
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

function button(className, words) {
  return node('button', {className: `botoscope-btn ${className}`, text: words, attributes: {type: 'button'}});
}

// The stripe that fills: its width is the share of products settled.
function stripe(percent) {
  const outer = node('div', {className: 'sbe-opbar-stripe', attributes: {role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(percent)}});
  const fill = node('div', {className: 'sbe-opbar-fill'});
  fill.style.width = `${percent}%`;
  outer.appendChild(fill);
  return outer;
}

// ─── The bar ─────────────────────────────────────────────────────────────────

let barController = null;

// Asks the bar again at once - after a confirmation, a stop, a close - and
// the points: a confirmation holds them.
export function refreshOperations() {
  pointsState({fresh: true});
  return barController?.refresh() ?? Promise.resolve();
}

// `access` - toolAccess()'s answer; a test gives its own.
export function initOperationsBar(container, {locale = adminLocale(), access: accessGiven = toolAccess()} = {}) {
  let timer = null;
  let state = {currency: null, operations: [], finished: null, held: []};
  // The operation whose "stop?" is open: kept across redraws, so a poll does
  // not close the question under the person's cursor.
  let asking = null;
  let busy = false;

  // A bar stopped asks no more on its own: a refresh after the stop - a
  // confirmation's, say - does not start its polling again.
  let stopped = false;
  function schedule() {
    clearTimeout(timer);
    if (stopped) return;
    timer = setTimeout(() => refresh(), pollDelay(state));
  }

  // What the person may do on the bar (stage 6, step 4): a stop and "Continue
  // the queue" at the write level of the operation's own tool, a rollback at
  // the read level of the rollback's - the buttons of the rest are not shown.
  let access = null;
  const accessRead = Promise.resolve(accessGiven).then((answer) => {
    access = answer;
  });

  async function refresh() {
    if (busy) return;
    busy = true;
    try {
      await accessRead;
      const previous = state;
      state = await api.get('/api/operations/active');
      // Not under a pressed button: its click would be lost (pressGuard).
      drawSoon();
      const over = operationsOver(previous, state);
      if (over.length > 0) {
        container.ownerDocument?.dispatchEvent(new CustomEvent(OPERATION_OVER_EVENT, {detail: {ids: over}}));
        // Settled: what it spent is off the points, what it held is back.
        pointsState({fresh: true}).then(() => drawSoon());
      }
    } catch (error) {
      // Not one to see the operations (Q-053; stage 6, step 3): no bar, and
      // no asking every few seconds for the same refusal. Any other failure
      // leaves the bar as it was; the next poll tries again.
      if (refusalText(error)) {
        stopped = true;
        state = {currency: null, operations: [], finished: null, held: []};
        drawSoon();
      }
    } finally {
      busy = false;
      schedule();
    }
  }

  // A refusal of the check of access, said once (stage 6, step 3); any other
  // failure is said by the next state.
  function sayRefusal(error) {
    const refused = refusalText(error);
    if (refused) message(refused, 'error', 5000);
  }

  async function stop(operation) {
    asking = null;
    try {
      await api.post(`/api/operations/${encodeURIComponent(operation.id)}/stop`, {});
    } catch (error) {
      // Said by the next state: the operation is still there, not stopped.
      sayRefusal(error);
    }
    await refresh();
  }

  async function close(operation) {
    try {
      await api.post(`/api/operations/${encodeURIComponent(operation.id)}/close`, {});
    } catch {
      // The bar stays; the person can close it again.
    }
    await refresh();
  }

  // The hold of this operation, and no other (D-110).
  async function continueQueue(operation) {
    try {
      await api.post('/api/operations/queue/continue', {operationId: String(operation.id)});
    } catch (error) {
      // Said by the next state: the queue still held - or continued by someone
      // else meanwhile.
      sayRefusal(error);
    }
    await refresh();
  }

  // "Roll back what was written": the preview of the rollback, in a panel.
  function rollbackButton(operation) {
    const rollback = button('sbe-secondary sbe-opbar-rollback', t('operations.rollback'));
    // What it does, on hover (stage 9, step 5).
    rollback.setAttribute('title', t('operations.rollback_hint'));
    rollback.addEventListener('click', () => openRollback(operation, {currency: state.currency, locale, access}));
    return rollback;
  }

  // An operation with discrepancies that holds the queue (D-071 item 5): every
  // staff member sees it until someone continues the queue. Its report, its
  // rollback, and the button that continues.
  function heldItem(operation) {
    const box = node('div', {className: 'sbe-opbar-item sbe-opbar-held'});
    box.dataset.id = String(operation.id);
    const head = node('div', {className: 'sbe-opbar-head'});
    head.append(
      node('span', {className: 'sbe-opbar-status', text: t('operations.held.status')}),
      // Its number: the one a waiting operation names, so the person sees which
      // row to continue (D-110).
      node('span', {className: 'sbe-opbar-number', text: t('operations.held.operation', String(operation.id))}),
      node('span', {className: 'sbe-opbar-what', text: operationText(operation, {currency: state.currency, locale})}),
      node('span', {className: 'sbe-opbar-who', text: startedByText(operation)}),
    );
    box.appendChild(head);
    const foot = node('div', {className: 'sbe-opbar-foot'});
    const count = discrepancyCount(operation);
    foot.appendChild(node('span', {className: 'sbe-opbar-progress', text: tn('operations.held.text', count, countText(count, locale))}));
    const actions = node('span', {className: 'sbe-opbar-actions'});
    const report = button('sbe-secondary sbe-opbar-report', t('operations.held.report'));
    report.addEventListener('click', () => openOperationDetails(operation.id, {locale, tab: DISCREPANCIES_TAB}));
    actions.appendChild(report);
    // Rolling it back continues the queue too, for the rollback (D-101 item 5).
    if (canRollBack(operation) && may(access, ROLLBACK_TOOL, 'read')) actions.appendChild(rollbackButton(operation));
    if (may(access, operation.toolId, 'read+write')) {
      const go = button('sbe-primary sbe-opbar-continue', t('operations.held.continue'));
      go.addEventListener('click', () => continueQueue(operation));
      actions.appendChild(go);
    }
    foot.appendChild(actions);
    box.appendChild(foot);
    return box;
  }

  function item(operation, {finished = false, held = false} = {}) {
    const box = node('div', {className: `sbe-opbar-item sbe-opbar-${operation.status}`});
    box.dataset.id = String(operation.id);
    const head = node('div', {className: 'sbe-opbar-head'});
    head.append(
      node('span', {className: 'sbe-opbar-status', text: statusText(operation)}),
      node('span', {className: 'sbe-opbar-what', text: operationText(operation, {currency: state.currency, locale})}),
      // Every staff member sees the bar; who started it is on it (D-098 item 3).
      node('span', {className: 'sbe-opbar-who', text: startedByText(operation)}),
    );
    box.appendChild(head);
    if (!finished && operation.status !== 'queued') box.appendChild(stripe(progressOf(operation).percent));

    const foot = node('div', {className: 'sbe-opbar-foot'});
    foot.appendChild(node('span', {className: 'sbe-opbar-progress', text: progressText(operation, {locale, held})}));
    const actions = node('span', {className: 'sbe-opbar-actions'});
    const details = button('sbe-secondary sbe-opbar-details', t('operations.details'));
    details.addEventListener('click', () => openOperationDetails(operation.id, {locale}));
    actions.appendChild(details);
    if (ACTIVE.has(operation.status) && operation.status !== 'stopping' && may(access, operation.toolId, 'read+write')) {
      const stopButton = button('sbe-secondary sbe-opbar-stop', t('operations.stop'));
      stopButton.addEventListener('click', () => {
        asking = operation.id;
        draw();
      });
      actions.appendChild(stopButton);
    }
    // Rolling back what was written (D-097 item 4, step 6): a stopped one's rows
    // written before the stop, a finished one's all.
    if ((operation.status === 'cancelled' || finished) && canRollBack(operation) && may(access, ROLLBACK_TOOL, 'read')) actions.appendChild(rollbackButton(operation));
    if (finished) {
      const closeButton = button('sbe-secondary sbe-opbar-close', t('operations.close'));
      closeButton.addEventListener('click', () => close(operation));
      actions.appendChild(closeButton);
    }
    foot.appendChild(actions);
    box.appendChild(foot);

    if (asking === operation.id) {
      const question = node('div', {className: 'sbe-opbar-ask', attributes: {role: 'alertdialog'}});
      question.appendChild(node('span', {text: operation.status === 'queued' ? t('operations.stop_queued_confirm') : t('operations.stop_confirm')}));
      const yes = button('sbe-primary sbe-opbar-stop-yes', t('operations.stop_yes'));
      const no = button('sbe-secondary sbe-opbar-stop-no', t('operations.stop_no'));
      yes.addEventListener('click', () => stop(operation));
      no.addEventListener('click', () => {
        asking = null;
        draw();
      });
      question.append(yes, no);
      box.appendChild(question);
    }
    return box;
  }

  function draw() {
    container.textContent = '';
    const operations = state.operations ?? [];
    const held = state.held ?? [];
    for (const operation of operations) container.appendChild(item(operation, {held: held.length > 0}));
    for (const operation of held) container.appendChild(heldItem(operation));
    // The finished one that holds the queue is on the bar already, as holding it.
    if (state.finished && !held.some((operation) => operation.id === state.finished.id)) {
      container.appendChild(item(state.finished, {finished: true}));
    }
    if (asking && !operations.some((operation) => operation.id === asking)) asking = null;
    // What the shop may still spend (stage 7, step 5), while the bar shows
    // something: read once, again when an operation is over or confirmed.
    if (container.children.length > 0) {
      const points = lastPoints();
      if (points === undefined) pointsState().then(() => drawSoon());
      else if (points) container.appendChild(node('div', {className: 'sbe-opbar-points', text: tn('points.bar', points.available, points.available)}));
    }
    container.hidden = container.children.length === 0;
  }
  const drawSoon = pressGuard(container, draw);

  // `polling` - whether it still asks on its own: not after stop(), and not
  // after a refusal of the check of access.
  barController = {refresh, get state() { return state; }, get polling() { return !stopped; }, stop: () => {
    stopped = true;
    clearTimeout(timer);
  }};
  refresh();
  return barController;
}

// ─── The details ─────────────────────────────────────────────────────────────

// The operation and its rows, with their status, a filter, a page at a time;
// the last tab, its discrepancies (D-071 item 5). While the operation runs, the
// summary and the page shown follow it. `tab` - the tab to open on: a status,
// DISCREPANCIES_TAB, or '' for all.
export function openOperationDetails(id, {locale = adminLocale(), tab = ''} = {}) {
  const sidebar = new Sidebar('operation-details', String(id), t('operations.details_title'), globalThis.matchMedia?.('(max-width: 768px)')?.matches ? '100%' : '60%');
  sidebar.clear();
  const root = node('div', {className: 'sbe-opdetails'});
  sidebar.content_container.appendChild(root);
  const summary = node('div', {className: 'sbe-opdetails-summary'});
  const tabs = node('div', {className: 'sbe-opdetails-tabs'});
  const list = node('div', {className: 'sbe-opdetails-items'});
  const status = node('p', {className: 'sbe-opdetails-status', attributes: {role: 'status'}});
  root.append(summary, tabs, list, status);

  let filter = tab;
  let page = 1;
  let operation = null;
  let currency = null;
  // The journal's term, for the words of an operation older than it (D-107).
  let keptDays = null;
  let timer = null;

  const tabButtons = [];
  const tabsOf = [
    ['', t('operations.tab.all')],
    ...ITEM_STATUSES.map((key) => [key, t(`operations.item.${key}`)]),
    [DISCREPANCIES_TAB, t('operations.tab.discrepancies', '…')],
  ];
  for (const [key, words] of tabsOf) {
    const tab = button('sbe-secondary sbe-opdetails-tab', words);
    tab.addEventListener('click', () => {
      filter = key;
      page = 1;
      markTab();
      drawItems();
    });
    tabButtons.push([key, tab]);
    tabs.appendChild(tab);
  }
  function markTab() {
    for (const [key, tab] of tabButtons) {
      tab.classList.toggle('sbe-active', key === filter);
      tab.setAttribute('aria-pressed', String(key === filter));
    }
  }
  markTab();

  function drawSummary() {
    summary.textContent = '';
    summary.append(
      node('p', {className: 'sbe-opdetails-what', text: operationText(operation, {currency, locale})}),
      node('p', {className: 'sbe-opdetails-state', text: `${statusText(operation)} · ${progressText(operation, {locale})}`}),
      // Who started it, as on the bar (D-116 item 1).
      node('p', {className: 'sbe-opdetails-who', text: startedByText(operation)}),
    );
    // A stripe while it goes, as on the bar. Over, it would be full whatever
    // was written: a stopped one has every product settled.
    if (ACTIVE.has(operation.status) && operation.status !== 'queued') summary.appendChild(stripe(progressOf(operation).percent));
    summary.appendChild(node('p', {className: 'sbe-opdetails-written', text: t('operations.written_products', countText(progressOf(operation).written, locale))}));
    // A rollback opens the operation it rolls back; an operation says who
    // continued the queue it held, and why (step 6).
    if (operation.rollbackOf) {
      const source = button('sbe-secondary sbe-opdetails-source', t('operations.open_source', operation.rollbackOf));
      source.addEventListener('click', () => openOperationDetails(operation.rollbackOf, {locale}));
      summary.appendChild(source);
    }
    const released = releasedText(operation);
    if (released) summary.appendChild(node('p', {className: 'sbe-opdetails-released', text: released}));
    if (operation.rolledBack) summary.appendChild(node('p', {className: 'sbe-opdetails-rolled-back', text: t('operations.rolled_back', String(operation.rolledBack.id))}));
    // Older than the journal's term: its rows are gone, said in words, not in
    // silence (D-107) - and no tabs to filter a list that is not there.
    tabs.hidden = Boolean(operation.purgedAt);
    if (operation.purgedAt) {
      summary.appendChild(node('p', {className: 'sbe-opdetails-purged', text: t('operations.purged_details', keptDays ?? '?', whenText(operation.purgedAt, {locale}))}));
    }
    const reportTab = tabButtons.find(([key]) => key === DISCREPANCIES_TAB)?.[1];
    if (reportTab) reportTab.textContent = t('operations.tab.discrepancies', countText(discrepancyCount(operation), locale));
  }

  // The pager under a list of `total` rows; a page turned draws it again.
  function appendPager(total) {
    const pages = Math.max(1, Math.ceil(total / ITEMS_PER_PAGE));
    const pager = node('div', {className: 'sbe-opdetails-pager'});
    const back = button('sbe-secondary', '‹');
    const next = button('sbe-secondary', '›');
    back.disabled = page <= 1;
    next.disabled = page >= pages;
    back.addEventListener('click', () => {
      page -= 1;
      drawItems();
    });
    next.addEventListener('click', () => {
      page += 1;
      drawItems();
    });
    pager.append(back, node('span', {text: t('bulk.page', page, pages)}), next);
    list.appendChild(pager);
  }

  // The report of the discrepancies (D-071 item 5): the product by its title,
  // variant and SKU, the field, ours and theirs, when theirs came, and whether
  // before our write - not written - or how long after it. Shopify does not
  // say who changed a product: "outside Mintwort".
  async function drawReport() {
    try {
      const query = new URLSearchParams({page: String(page), perPage: String(ITEMS_PER_PAGE)});
      const answer = await api.get(`/api/operations/${encodeURIComponent(id)}/discrepancies?${query}`);
      list.textContent = '';
      list.appendChild(node('p', {className: 'sbe-opdetails-note', text: t('operations.report.intro')}));
      const table = node('table', {className: 'sbe-opdetails-table sbe-opdetails-report'});
      const head = node('tr');
      const columns = [
        [t('bulk.column.product')], [t('bulk.column.variant')], [t('operations.report.sku')], [t('operations.report.field')],
        [t('operations.report.ours'), valueClass(operation?.description?.field, 'sbe-op-value')], [t('operations.report.theirs'), valueClass(operation?.description?.field, 'sbe-op-value')],
        [t('operations.report.when')], [t('operations.report.what')],
      ];
      for (const [words, className] of columns) head.appendChild(node('th', {className, text: words}));
      table.appendChild(head);
      for (const row of answer.rows) {
        const format = valueFormat(row.field, {currency, locale});
        const shown = (value) => emptyOr(value, format);
        // Seconds after our write are no "0 min" (29.09, the check in the admin).
        let what;
        if (row.source === 'before') what = t('operations.report.before');
        else if ((row.minutesAfter ?? 0) < 1) what = t('operations.report.after_under_minute');
        else what = tn('operations.report.after', row.minutesAfter, countText(row.minutesAfter, locale));
        const tr = node('tr', {className: `sbe-op-discrepancy-${row.source}`});
        tr.append(
          node('td', {text: String(row.productTitle ?? row.productId)}),
          node('td', {text: String(row.variantTitle ?? '')}),
          node('td', {text: String(row.sku ?? '')}),
          node('td', {text: t(`bulk.field.${row.field}`)}),
          node('td', {className: valueClass(row.field, 'sbe-op-value'), text: shown(row.ours)}),
          node('td', {className: valueClass(row.field, 'sbe-op-value'), text: shown(row.theirs)}),
          node('td', {text: whenText(row.changedAt, {locale})}),
          node('td', {text: what}),
        );
        table.appendChild(tr);
      }
      list.appendChild(table);
      if (answer.rows.length === 0) list.appendChild(node('p', {className: 'sbe-opdetails-empty', text: t('operations.no_discrepancies')}));
      appendPager(answer.total);
      status.textContent = '';
    } catch (error) {
      status.textContent = refusalText(error) ?? t('operations.load_failed');
    }
  }

  async function drawItems() {
    if (operation?.purgedAt) {
      list.textContent = '';
      list.appendChild(node('p', {className: 'sbe-opdetails-empty', text: t('operations.purged_items', keptDays ?? '?')}));
      status.textContent = '';
      return undefined;
    }
    if (filter === DISCREPANCIES_TAB) return drawReport();
    try {
      const query = new URLSearchParams({page: String(page), perPage: String(ITEMS_PER_PAGE)});
      if (filter) query.set('status', filter);
      const answer = await api.get(`/api/operations/${encodeURIComponent(id)}/items?${query}`);
      const format = valueFormat(operation?.description?.field, {currency, locale});
      list.textContent = '';
      const table = node('table', {className: 'sbe-opdetails-table'});
      const head = node('tr');
      const valueHead = valueClass(operation?.description?.field, 'sbe-op-value');
      for (const [words, className] of [[t('bulk.column.product')], [t('bulk.column.variant')], [t('bulk.column.was'), valueHead], [t('bulk.column.becomes'), valueHead], [t('operations.column.status')]]) {
        head.appendChild(node('th', {className, text: words}));
      }
      table.appendChild(head);
      for (const row of answer.rows) {
        const tr = node('tr', {className: `sbe-op-item-${row.status}`});
        tr.append(
          node('td', {text: String(row.productTitle ?? row.productId)}),
          node('td', {text: String(row.variantTitle ?? '')}),
          node('td', {className: valueClass(operation?.description?.field, 'sbe-op-value'), text: emptyOr(row.oldValue, format)}),
          node('td', {className: valueClass(operation?.description?.field, 'sbe-op-value'), text: emptyOr(row.newValue, format)}),
          node('td', {text: itemStatusText(row)}),
        );
        table.appendChild(tr);
      }
      list.appendChild(table);
      if (answer.rows.length === 0) list.appendChild(node('p', {className: 'sbe-opdetails-empty', text: t('operations.no_items')}));
      appendPager(answer.total);
      status.textContent = '';
    } catch (error) {
      status.textContent = refusalText(error) ?? t('operations.load_failed');
    }
  }

  // Not under a pressed button - a tab, the pager (pressGuard).
  const drawSoon = pressGuard(root, () => {
    drawSummary();
    return drawItems();
  });

  async function load() {
    try {
      const answer = await api.get(`/api/operations/${encodeURIComponent(id)}`);
      operation = answer.operation;
      currency = answer.currency ?? null;
      keptDays = answer.keptDays ?? null;
      await drawSoon();
    } catch (error) {
      status.textContent = refusalText(error) ?? t('operations.load_failed');
    }
    // Follows a running operation while the panel is open.
    if (operation && ACTIVE.has(operation.status) && sidebar.element?.isConnected !== false) {
      timer = setTimeout(load, POLL_ACTIVE_MS);
    }
  }
  const close = sidebar.close.bind(sidebar);
  sidebar.close = () => {
    clearTimeout(timer);
    close();
  };

  load();
  return sidebar;
}

// ─── The rollback ────────────────────────────────────────────────────────────

// The preview of rolling `operation` back, in a panel (stage 5, step 6; D-101
// item 5; D-127): what returns - whatever changed after it - and what is already
// as it was; the number to type. Confirmed, the rollback is an operation on
// the bar: the panel steps aside, the bar is asked at once, and `onStarted`
// follows.
// `access` - toolAccess()'s answer: who may only preview the rollback gets no
// confirmation (D-120).
export function openRollback(operation, {currency = null, locale = adminLocale(), onStarted = null, access = toolAccess()} = {}) {
  const sidebar = new Sidebar('operation-rollback', String(operation.id), t('rollback.title', String(operation.id)), globalThis.matchMedia?.('(max-width: 768px)')?.matches ? '100%' : '60%');
  sidebar.clear();
  const root = node('div', {className: 'sbe-bulk sbe-rollback'});
  sidebar.content_container.appendChild(root);
  root.appendChild(node('p', {className: 'sbe-rollback-what', text: operationText(operation, {currency, locale})}));
  const result = node('div', {className: 'sbe-bulk-result', text: t('common.loading')});
  root.appendChild(result);

  const notes = [t('rollback.intro')];
  // Confirming it continues the queue this operation holds (D-101 item 5).
  if (operation.holdsQueue) notes.push(t('rollback.releases_queue'));
  // A large rollback is built in the background (D-128, R-257): the line says
  // how far it has got; the panel closed stops the wait.
  const built = api.post(`/api/operations/${encodeURIComponent(operation.id)}/rollback`, {}).then((first) => awaitBuilt(first, {
    poll: (id) => api.get(`/api/operations/rollback/drafts/${encodeURIComponent(id)}`),
    onProgress: (progress) => {
      result.textContent = '';
      result.appendChild(node('p', {className: 'sbe-bulk-building', text: buildingText(progress)}));
    },
    current: () => root.isConnected !== false,
  }));
  Promise.all([built, access])
    .then(([answer, allowed]) => answer && showPreview(result, answer, {
      kind: 'rollback',
      format: valueFormat(answer.draft?.field ?? operation.description?.field, {currency, locale}),
      notes,
      canApply: applyWords(allowed, ROLLBACK_TOOL, answer.draft?.field ?? operation.description?.field ?? null),
      onOperation: (started) => {
        sidebar.close();
        refreshOperations();
        onStarted?.(started);
      },
    }))
    .catch((error) => {
      result.textContent = '';
      result.appendChild(node('p', {className: 'sbe-bulk-status sbe-bulk-status-error', text: operationErrorText(error, {kind: 'rollback'})}));
    });
  return sidebar;
}

// ─── The history ─────────────────────────────────────────────────────────────

// Every operation of the shop, newest first: when, who, which tool, what, how
// many products, its state. A row opens the same details.
// `access` - toolAccess()'s answer; a test gives its own.
export function initOperationsHistory(root, {locale = adminLocale(), access: accessGiven = toolAccess()} = {}) {
  let page = 1;
  const list = node('div', {className: 'sbe-ophistory'});
  const status = node('p', {className: 'sbe-opdetails-status', attributes: {role: 'status'}});
  root.textContent = '';
  root.append(list, status);

  async function load() {
    try {
      // "Roll back" for one who may roll back (stage 6, step 4).
      const access = await accessGiven;
      const answer = await api.get(`/api/operations?${new URLSearchParams({page: String(page), perPage: String(HISTORY_PER_PAGE)})}`);
      list.textContent = '';
      if (answer.rows.length === 0) {
        list.appendChild(node('p', {className: 'sbe-opdetails-empty', text: t('operations.history_empty')}));
      } else {
        const table = node('table', {className: 'sbe-ophistory-table'});
        const head = node('tr');
        for (const words of [t('operations.column.when'), t('operations.column.author'), t('operations.column.tool'), t('operations.column.what'), t('operations.column.products'), t('operations.column.status'), '']) {
          head.appendChild(node('th', {text: words}));
        }
        table.appendChild(head);
        for (const operation of answer.rows) {
          const tr = node('tr', {className: `sbe-ophistory-${operation.status}`});
          tr.dataset.id = String(operation.id);
          const {written, total} = progressOf(operation);
          const open = button('sbe-secondary sbe-ophistory-open', t('operations.open'));
          open.addEventListener('click', () => openOperationDetails(operation.id, {locale}));
          const openCell = node('td', {className: 'sbe-ophistory-actions'});
          openCell.appendChild(open);
          // "Roll back" (step 6): an operation over that wrote something, not a
          // rollback, with no rollback of it under way.
          if (canRollBack(operation) && may(access, ROLLBACK_TOOL, 'read')) {
            const rollback = button('sbe-secondary sbe-ophistory-rollback', t('operations.history_rollback'));
            rollback.setAttribute('title', t('operations.rollback_hint'));
            rollback.addEventListener('click', () => openRollback(operation, {currency: answer.currency, locale, onStarted: () => load(), access}));
            openCell.appendChild(rollback);
          }
          // Older than the journal's term: no rollback, and the words why (D-107).
          if (operation.purgedAt) openCell.appendChild(node('span', {className: 'sbe-ophistory-purged', text: t('operations.purged', answer.keptDays ?? '?')}));
          const stateText = operation.rolledBack ? `${statusText(operation)} · ${t('operations.rolled_back', String(operation.rolledBack.id))}` : statusText(operation);
          tr.append(
            node('td', {text: whenText(operation.createdAt, {locale})}),
            node('td', {text: operation.mine ? t('operations.author_you') : personText(operation.actorLabel, operation.actor)}),
            node('td', {text: operation.toolTitle ?? operation.toolId ?? ''}),
            node('td', {text: operationText(operation, {currency: answer.currency, locale})}),
            node('td', {className: 'sbe-op-value', text: t('operations.products_written', countText(written, locale), countText(total, locale))}),
            node('td', {text: stateText}),
            openCell,
          );
          table.appendChild(tr);
        }
        list.appendChild(table);
      }
      const pages = Math.max(1, Math.ceil(answer.total / HISTORY_PER_PAGE));
      if (pages > 1) {
        const pager = node('div', {className: 'sbe-opdetails-pager'});
        const back = button('sbe-secondary', '‹');
        const next = button('sbe-secondary', '›');
        back.disabled = page <= 1;
        next.disabled = page >= pages;
        back.addEventListener('click', () => {
          page -= 1;
          load();
        });
        next.addEventListener('click', () => {
          page += 1;
          load();
        });
        pager.append(back, node('span', {text: t('bulk.page', page, pages)}), next);
        list.appendChild(pager);
      }
      status.textContent = '';
      root.dataset.state = 'ready';
    } catch (error) {
      status.textContent = refusalText(error) ?? t('operations.load_failed');
    }
  }

  // An operation over while the page is open: its row says so (29.09, N7) -
  // the bar says it on the document; not under a pressed button (pressGuard).
  const loadSoon = pressGuard(root, load);
  root.ownerDocument?.addEventListener(OPERATION_OVER_EVENT, () => {
    if (root.ownerDocument.body?.contains(root)) loadSoon();
  });

  load();
  return {load};
}

const barContainer = globalThis.document?.getElementById?.('sbe-operations-bar');
if (barContainer) initOperationsBar(barContainer);
const historyRoot = globalThis.document?.getElementById?.('sbe-operations');
if (historyRoot) initOperationsHistory(historyRoot);
