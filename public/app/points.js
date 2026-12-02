// The shop's points and plan in the panel (stage 7, step 5b; D-124 item5,
// foundations §3.6): GET /api/points once a page, for every module of it; the
// banner on every page when the points are low or Shopify paused the
// subscription; what comes next to the points, in words; the button to the
// page of plans of managed pricing, opened at the top of the admin; the card
// and the history on Home; and the return from the page of plans - a check of
// the plan (POST /api/system/plan/check). Its plan_handle is never read: the
// plan is what Shopify answers (D-125).
//
// What comes from the server - a name, a note - goes into the page as text
// (textContent); the nodes are built here, and Helper.create_element gets
// nothing (D-057).

import {api, t, tn, formatNumber, planName, personText} from './api.js';
import {adminLocale} from './money-format.js';

export const HISTORY_PER_PAGE = 50;

// ─── The answer, once a page ─────────────────────────────────────────────────

let answer = null;
let last = null;
let loaded = false;
let readings = 0;
const listeners = new Set();

// GET /api/points, asked once a page - again with `fresh`. null when it could
// not be read: the page then says nothing about points, and the server
// refuses what is not affordable all the same. Only the latest reading is
// said: an earlier one that comes back after it - the first reading of a
// page back from the page of plans, say - is not drawn over it.
export function pointsState({fresh = false} = {}) {
  if (fresh || answer === null) {
    const reading = ++readings;
    answer = api.get('/api/points')
      .catch(() => null)
      // BILLING - off in the open edition (D-129): {billing: false} - nothing
      // to say about points, the same as an answer not read.
      .then((state) => (state?.billing === false ? null : state))
      .then((state) => {
        if (reading !== readings) return state;
        last = state;
        loaded = true;
        for (const listener of listeners) listener(state);
        return state;
      });
  }
  return answer;
}

// The last answer read: undefined before the first, null when it failed.
export function lastPoints() {
  return loaded ? last : undefined;
}

// `listener(state)` - now, if the answer is in, and after every reading.
export function onPoints(listener) {
  listeners.add(listener);
  if (loaded) listener(last);
  else pointsState();
}

// ─── Words: plain values in, strings out ─────────────────────────────────────

export function dateText(value, {locale = adminLocale(), timeZone = undefined} = {}) {
  if (!value) return '';
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return '';
  return new Intl.DateTimeFormat(locale, {day: 'numeric', month: 'short', timeZone}).format(at);
}

export function dateTimeText(value, {locale = adminLocale(), timeZone = undefined} = {}) {
  if (!value) return '';
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return '';
  return new Intl.DateTimeFormat(locale, {year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZone}).format(at);
}

// What comes next to the points (R-138), in words; '' when there is nothing
// to say - frozen (the banner says it), or no date known.
export function renewalText(renewal, options = {}) {
  switch (renewal?.kind) {
    case 'free_month':
    case 'paid_cycle':
    case 'paid_month':
      return renewal.at ? t('points.renewal.on', dateText(renewal.at, options), renewal.points) : '';
    case 'trial_end':
      return renewal.at ? t('points.renewal.trial_end', dateText(renewal.at, options), renewal.points) : '';
    case 'after_first_paid_cycle':
      return t('points.renewal.after_first_paid_cycle');
    case 'ends':
      return t('points.renewal.ends', dateText(renewal.at, options), renewal.points);
    default:
      return '';
  }
}

// The button's words (R-140): a plan with more points exists - "Upgrade
// plan"; on the plan with the most - "Change plan".
export function plansLabel(state) {
  return state?.upgrade ? t('points.upgrade') : t('points.change_plan');
}

// What the banner says, or null: Shopify paused the subscription; or the
// points are low (low_points_warning_percent, D-124 item5).
export function bannerWords(state, options = {}) {
  if (!state) return null;
  if (state.plan?.frozen) return {kind: 'frozen', text: t('points.frozen')};
  if (state.low) {
    const left = tn('points.low', state.available, state.available);
    const next = renewalText(state.renewal, options);
    return {kind: 'low', text: next ? `${left} ${next}` : left};
  }
  return null;
}

// The plan as the card names it: its name, a trial or paused said beside it.
export function planText(plan) {
  const name = planName(plan?.handle);
  if (plan?.frozen) return t('points.plan_frozen', name);
  if (plan?.status === 'trial') return t('points.plan_trial', name);
  return t('points.plan', name);
}

// When the plan was last asked of Shopify (D-090 item2), or that it never was
// (the feed's empty copy of 1970 too - the Revizor, 06:13); a failure since.
export function checkedText(plan, options = {}) {
  const lines = [plan?.checkedAt ? t('points.checked', dateTimeText(plan.checkedAt, options)) : t('points.not_checked')];
  if (plan?.failure && plan?.failedAt) lines.push(t('points.check_failed', dateTimeText(plan.failedAt, options)));
  return lines.join(' ');
}

// Who moved the points (the history): a person by personText, an agent, or
// Mintwort itself.
export function whoText(who) {
  if (!who) return t('points.history.system');
  if (who.kind === 'agent') return t('points.history.agent', String(who.text ?? ''));
  return personText(who);
}

// What a movement was: its kind, and the operation or the edit that made it.
export function movementText(row) {
  const parts = [t(`points.kind.${row.kind}`)];
  if (row.batchId !== null && row.batchId !== undefined) parts.push(t('points.history.operation', String(row.batchId)));
  if (row.changeId !== null && row.changeId !== undefined) parts.push(t('points.history.edit', String(row.changeId)));
  return parts.join(' · ');
}

export function signedText(value) {
  const n = Number(value ?? 0);
  return n > 0 ? `+${formatNumber(n)}` : formatNumber(n);
}

// ─── Nodes ───────────────────────────────────────────────────────────────────

function node(tag, {className = null, text = null, attributes = {}} = {}) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== null) element.textContent = text;
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

// The page of plans of managed pricing opens at the top of the admin, not in
// the app's frame (R-141; shopify.dev, redirect to the plan selection page).
export function openPlans(url) {
  globalThis.open?.(url, '_top');
}

// The button to the page of plans; null without its address - no button
// rather than a wrong page.
export function plansButton(state, {className = 'botoscope-btn sbe-primary sbe-points-plans'} = {}) {
  if (!state?.plansUrl) return null;
  const button = node('button', {className, text: plansLabel(state), attributes: {type: 'button'}});
  button.addEventListener('click', () => openPlans(state.plansUrl));
  return button;
}

// The banner at the top of every page (D-124 item5): red when the points are
// low, a warning when Shopify paused the subscription; hidden otherwise.
export function drawBanner(element, state, options = {}) {
  element.textContent = '';
  const words = bannerWords(state, options);
  element.hidden = words === null;
  if (!words) return;
  element.className = `sbe-points-banner sbe-points-banner--${words.kind}`;
  element.setAttribute('role', 'alert');
  element.appendChild(node('span', {className: 'sbe-points-banner-text', text: words.text}));
  const button = plansButton(state, {className: 'botoscope-btn sbe-secondary sbe-points-plans'});
  if (button) element.appendChild(button);
}

// The card of Home: the plan, the points, what comes next, the button, and
// when the plan was checked.
export function drawCard(card, state, options = {}) {
  card.textContent = '';
  card.hidden = false;
  card.appendChild(node('h2', {className: 'sbe-points-title', text: t('points.title')}));
  if (!state) {
    card.appendChild(node('p', {className: 'sbe-points-error', text: t('points.load_failed')}));
    return;
  }
  card.appendChild(node('p', {className: 'sbe-points-plan', text: planText(state.plan)}));
  card.appendChild(node('p', {className: 'sbe-points-available', text: tn('points.available', state.available, state.available)}));
  const kind = ['free', 'trial', 'paid'].includes(state.cycle?.kind) ? state.cycle.kind : 'paid';
  card.appendChild(node('p', {className: 'sbe-points-allotted', text: t(`points.allotted.${kind}`, state.cycle?.allotted ?? 0)}));
  if (state.reserved > 0) card.appendChild(node('p', {className: 'sbe-points-reserved', text: tn('points.reserved', state.reserved, state.reserved)}));
  const next = renewalText(state.renewal, options);
  if (next) card.appendChild(node('p', {className: 'sbe-points-renewal', text: next}));
  const button = plansButton(state);
  if (button) card.appendChild(button);
  card.appendChild(node('p', {className: 'sbe-points-checked', text: checkedText(state.plan, options)}));
}

// The history of the points, the owner's (foundations §3.5): a page at a
// time, newest first, from GET /api/points/history.
export async function drawHistory(section, {page = 1, ...options} = {}) {
  section.hidden = false;
  section.textContent = '';
  section.appendChild(node('h2', {className: 'sbe-points-title', text: t('points.history.title')}));
  const body = node('div', {className: 'sbe-points-history-body', text: t('common.loading')});
  section.appendChild(body);
  let found;
  try {
    found = await api.get(`/api/points/history?page=${encodeURIComponent(String(page))}`);
  } catch {
    body.textContent = t('points.history.load_failed');
    return;
  }
  body.textContent = '';
  if (!Array.isArray(found?.rows) || found.rows.length === 0) {
    body.appendChild(node('p', {text: t('points.history.empty')}));
    return;
  }
  const table = node('table', {className: 'sbe-points-history'});
  const head = node('tr');
  for (const key of ['when', 'change', 'balance', 'held', 'what', 'who', 'note']) head.appendChild(node('th', {text: t(`points.history.column.${key}`)}));
  table.appendChild(head);
  for (const row of found.rows) {
    const line = node('tr', {className: `sbe-points-${row.kind}`});
    for (const text of [
      dateTimeText(row.at, options),
      signedText(row.balanceDelta),
      formatNumber(row.balanceAfter ?? 0),
      formatNumber(row.reservedAfter ?? 0),
      movementText(row),
      whoText(row.who),
      row.note ?? '',
    ]) line.appendChild(node('td', {text: String(text)}));
    table.appendChild(line);
  }
  body.appendChild(table);
  const pages = Math.max(1, Math.ceil(Number(found.total ?? 0) / HISTORY_PER_PAGE));
  if (pages > 1) {
    const pager = node('div', {className: 'sbe-points-pager'});
    const back = node('button', {className: 'botoscope-btn sbe-secondary', text: '‹', attributes: {type: 'button'}});
    const next = node('button', {className: 'botoscope-btn sbe-secondary', text: '›', attributes: {type: 'button'}});
    back.disabled = page <= 1;
    next.disabled = page >= pages;
    back.addEventListener('click', () => drawHistory(section, {...options, page: page - 1}));
    next.addEventListener('click', () => drawHistory(section, {...options, page: page + 1}));
    pager.append(back, node('span', {text: t('points.history.page', page, pages)}), next);
    body.appendChild(pager);
  }
}

// ─── The page ────────────────────────────────────────────────────────────────

// Back from the page of plans: Shopify adds plan_handle to the app's address
// (managed pricing). Only that it is there is read - never its value (D-125).
export function returnedFromPlans(search = globalThis.location?.search ?? '') {
  try {
    return new URLSearchParams(search).has('plan_handle');
  } catch {
    return false;
  }
}

// The plan asked of Shopify now, then the points read again. A failure
// leaves the last copy: the page reads what there is.
export async function checkAfterReturn() {
  try {
    await api.post('/api/system/plan/check');
  } catch {
    // The check is the server's to note; the page goes on with the last copy.
  }
  return pointsState({fresh: true});
}

// Every page: the banner, and the return from the page of plans.
export function initPoints({banner = globalThis.document?.getElementById?.('sbe-points-banner') ?? null, search = globalThis.location?.search ?? ''} = {}) {
  if (!banner) return null;
  onPoints((state) => drawBanner(banner, state));
  return returnedFromPlans(search) ? checkAfterReturn() : pointsState();
}

initPoints();
