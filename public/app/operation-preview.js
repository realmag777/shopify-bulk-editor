// The preview of an operation and its confirmation (stage 5, steps 2 and 6):
// the totals, the estimate, the items a page at a time, and below them the
// number to type. One for both tools that write through an operation - the
// bulk edit (public/app/bulk-edit.js, its form) and the rollback of an
// operation (public/app/operations.js, from the bar and the history) - so the
// two read the same and a person learns them once.
//
// It talks to /api/operations only: the draft's items are paged from the
// server, never held here. Every value from the shop - a title, a price - goes
// into the page as text (textContent), never as markup (D-057); the nodes are
// built here, and Helper.create_element gets nothing.
//
// The helpers that turn an answer into words take and give plain values, so
// tests run them in Node (tests/bulk-edit-page.test.js, operations-page.test.js).

import {api, t, tn, formatNumber, refusalText, may, mayWriteField} from './api.js';
import {pointsState, renewalText, plansButton} from './points.js';

// The words in place of a confirmation, by why the person may not apply it.
const PREVIEW_ONLY = Object.freeze({
  shopify_products: 'bulk.preview_only_products',
  shopify_prices: 'bulk.preview_only_prices',
  shopify_inventory: 'bulk.preview_only_inventory',
  shopify_unprobed: 'bulk.preview_only_unprobed',
});

// Whether the person may apply a preview of `toolId` on `field`: true, or the
// words said in place of the confirmation - no right to apply it here (D-120),
// or Shopify does not let them change the field (D-121). Without an answer
// about the rights, true: the server decides.
export function applyWords(access, toolId, field) {
  if (!may(access, toolId, 'read+write')) return t('bulk.preview_only');
  if (field && !mayWriteField(access, field)) return t(PREVIEW_ONLY[access?.fields?.[field]?.why] ?? 'bulk.preview_only');
  return true;
}

export const ITEMS_PER_PAGE = 50;

// ─── Words: plain values in, strings out ─────────────────────────────────────

// Minutes as the preview says them: under an hour in minutes, then hours.
export function durationText(minutes) {
  if (minutes < 1) return t('bulk.duration.under_minute');
  if (minutes < 60) return t('bulk.duration.minutes', minutes);
  return t('bulk.duration.hours', Math.floor(minutes / 60), minutes % 60);
}

// The warning before an operation (D-071 item 6), line by line: always the
// advice about programs that sync prices or stock; and, when other programs
// changed values after our operations lately, how many and how soon after our
// write.
export function warningTexts(warning) {
  const lines = [t('bulk.warning.sync')];
  const after = warning?.afterWrite;
  if (after && after.values > 0) {
    lines.push(tn('bulk.warning.after_write', after.values, after.values, warning.days, after.minutes?.median ?? '?', after.minutes?.longest ?? '?'));
  }
  return lines;
}

export function estimateText(estimate) {
  if (!estimate) return '';
  const text = t('bulk.estimate', durationText(estimate.minutes), estimate.restoreRate);
  return estimate.restoreRateKnown ? text : `${text} ${t('bulk.estimate_assumed')}`;
}

// An item's outcome in words. A rollback's (step 6; D-127): it returns, is
// already as before, or is gone.
export function outcomeText(item, {kind = 'edit'} = {}) {
  if (kind === 'rollback') return t(`rollback.outcome.${item.outcome}`);
  // A change noted (stage 9, step 2b): a compare-at price not above the price.
  if (item.outcome === 'change' && item.reason) return `${t('bulk.outcome.change')} (${t(`bulk.note.${item.reason}`)})`;
  if (item.outcome !== 'invalid') return t(`bulk.outcome.${item.outcome}`);
  const reason = item.extension ? t('bulk.reason.refused_by', item.extension) : t(`bulk.reason.${item.reason}`);
  return `${t('bulk.outcome.invalid')}: ${reason}`;
}

// What an answer of /api/operations means to the person. `kind` - a rollback's
// preview says its own words where they differ.
export function operationErrorText(error, {kind = 'edit'} = {}) {
  // The one check of access refused (stage 6, step 3): why, in its words.
  const refused = refusalText(error);
  if (refused) return refused;
  const code = error?.code ?? 'unknown';
  if (code === 'count_mismatch') {
    const key = kind === 'rollback' ? 'rollback.error.count_mismatch' : 'bulk.error.count_mismatch';
    return tn(key, error.body?.products, error.body?.products ?? '?');
  }
  // Products of the selection an operation queued or running already changes
  // on the same field: its "was" would be stale after that one (D-098 item 4).
  if (code === 'overlap') {
    const field = error.body?.field;
    return t('bulk.error.overlap', error.body?.products ?? '?', error.body?.position ?? '?', field ? t(`bulk.field.${field}`) : '?');
  }
  // Why an operation is not rolled back (step 6; D-102 item 1).
  if (['not_reversible', 'not_over', 'nothing_written'].includes(code)) return t(`rollback.error.${code}`);
  // Older than the journal's term: its rows are gone (D-107).
  if (code === 'purged') return t('rollback.error.purged', error.body?.keptDays ?? '?');
  // The shop has not the points for it (stage 7; D-124 item 5): how many it
  // needs and has - the ways out are the preview's.
  if (code === 'not_enough_points') return pointsShortText(error.body ?? {});
  const known = ['invalid_field', 'invalid_action', 'invalid_selection', 'empty_selection', 'expired', 'not_ready', 'replaced', 'nothing_to_change', 'not_found', 'already_confirmed', 'preview_not_queued', 'preview_failed'];
  return known.includes(code) ? t(`bulk.error.${code}`) : t('bulk.error.unknown');
}

// ─── A preview built in the background (D-128) ───────────────────────────────

// How often the page asks a building draft how far it has got.
export const BUILD_POLL_MS = 1_500;

// The line under the form while the job builds: N of M products, or - not
// moved for a minute by the server's clock - that it waits for the background
// work (R-258); before the job has counted, without M.
export function buildingText(progress) {
  if (progress?.stuck) return t('bulk.building.stuck');
  if (progress?.total === null || progress?.total === undefined) return t('bulk.building.starting');
  return t('bulk.building.progress', formatNumber(Math.min(progress.done, progress.total)), formatNumber(progress.total));
}

// The answer of a preview, waited for while its draft builds: `poll(id)` asks
// the draft again every `interval`, `onProgress(progress)` says how far it has
// got. `current()` false - the form changed, the panel closed: the wait stops,
// null. A draft that failed - an error the words of operationErrorText say.
export async function awaitBuilt(first, {poll, onProgress = () => {}, current = () => true, interval = BUILD_POLL_MS, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))}) {
  let answer = first;
  while (answer?.draft?.status === 'building') {
    // The form may have moved on while the first answer was on its way: then
    // nothing of this preview is drawn (R-266).
    if (!current()) return null;
    onProgress(answer.draft.progress);
    await wait(interval);
    if (!current()) return null;
    answer = await poll(answer.draft.id);
    if (!current()) return null;
  }
  if (answer?.draft?.status === 'failed') throw Object.assign(new Error('preview_failed'), {code: 'preview_failed'});
  return answer;
}

// What an operation comes to in points (stage 7, step 5; D-124 item 5), from the
// preview's `points: {needed, available, enough}`: free; what it takes and
// what is left; or what is short.
export function pointsText(points) {
  if (!points) return '';
  if (points.needed === 0) return t('points.preview.free');
  if (points.enough) return t('points.preview.uses', points.needed, points.available - points.needed);
  return pointsShortText(points);
}

export function pointsShortText({needed, available}) {
  return t('points.preview.short', needed ?? '?', available ?? '?');
}

// ─── Nodes ───────────────────────────────────────────────────────────────────

export function node(tag, {className = null, text = null, attributes = {}} = {}) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== null) element.textContent = text;
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

// Not enough points (D-124 item 5): what is short, and the three ways out -
// select fewer products, wait for new points (when, if it is known), or a
// plan with more. In place of the confirmation: the server would refuse it.
// Waiting is offered only when what comes next could be enough (R-146): a
// renewal of fewer points than the operation needs is said so, and the two
// other ways stay.
export function shortBlock(points) {
  const box = node('div', {className: 'sbe-points-short', attributes: {role: 'alert'}});
  box.appendChild(node('p', {text: pointsShortText(points)}));
  const ways = node('ul');
  const wait = node('li', {className: 'sbe-points-wait', text: t('points.preview.wait')});
  const plans = node('li', {className: 'sbe-points-upgrade', text: t('points.preview.upgrade')});
  ways.append(node('li', {text: t('points.preview.narrow')}), wait, plans);
  box.appendChild(ways);
  pointsState().then((state) => {
    const renewal = state?.renewal ?? null;
    if (renewal?.kind === 'frozen') {
      // While Shopify has the subscription paused no new points come (the
      // banner says why): waiting is no way out.
      wait.remove();
    } else if (typeof renewal?.points === 'number' && renewal.points < points.needed) {
      wait.remove();
      box.insertBefore(node('p', {className: 'sbe-points-renewal-short', text: t('points.preview.renewal_short', renewal.points)}), ways);
    } else {
      const next = renewalText(renewal);
      if (next) wait.textContent = `${t('points.preview.wait')} ${next}`;
    }
    const button = plansButton(state, {className: 'botoscope-btn sbe-secondary sbe-points-plans'});
    if (button) plans.append(' ', button);
  });
  return box;
}

// A line under a button of the panel that says what the button just did: a
// notification of the page is drawn over the panel's own rows (D-097).
export function statusLine() {
  const line = node('p', {className: 'sbe-bulk-status', attributes: {role: 'status'}});
  line.hidden = true;
  return {
    line,
    say(text, kind = 'error') {
      line.className = `sbe-bulk-status sbe-bulk-status-${kind}`;
      line.textContent = text;
      line.hidden = false;
    },
    clear() {
      line.textContent = '';
      line.hidden = true;
    },
  };
}

// "N products (M values)": "1 product" by tn(), and "1 product (1 value)" by
// the key's `_one_value` (R-195). Two products are at least two values.
function productsAndValues(key, products, values) {
  if (Number(products) === 1 && Number(values) === 1) {
    const one = t(`${key}_one_value`, products, values);
    if (one !== `${key}_one_value`) return one;
  }
  return tn(key, products, products, values);
}

// What differs between the two previews: where the draft lives, which outcomes
// it has, the headings of the values, the words of the totals and of the
// confirmation.
const KINDS = {
  edit: {
    drafts: '/api/operations/drafts',
    outcomes: ['change', 'same', 'invalid'],
    tab: (outcome) => t(`bulk.outcome.${outcome}`),
    columns: () => [t('bulk.column.was'), t('bulk.column.becomes')],
    totals(totals) {
      const lines = [
        ['sbe-bulk-change', productsAndValues('bulk.totals.change', totals.productsChanging, totals.change)],
        // Values, not products: "Already so: 14 values" (R-195).
        ['', tn('bulk.totals.same', totals.same, totals.same)],
        [totals.invalid > 0 ? 'sbe-bulk-invalid' : '', t('bulk.totals.invalid', totals.invalid)],
      ];
      for (const [reason, count] of Object.entries(totals.reasons ?? {})) lines.push(['sbe-bulk-reason', `${t(`bulk.reason.${reason}`)}: ${formatNumber(count)}`]);
      // Written, but noted (stage 9, step 2b; R-212 e).
      for (const [note, count] of Object.entries(totals.notes ?? {})) if (count > 0) lines.push(['sbe-bulk-note-line', tn(`bulk.notes.${note}`, count, count)]);
      return lines;
    },
    prompt: (n) => tn('bulk.confirm_prompt', n, n),
    nothing: () => t('bulk.nothing_to_change'),
    confirmed: (n) => tn('bulk.confirmed', n, n),
  },
  // The rollback of an operation (step 6): "returns N" - every value the
  // operation wrote, whatever was changed since (D-127).
  rollback: {
    drafts: '/api/operations/rollback/drafts',
    outcomes: ['change', 'same', 'invalid'],
    tab: (outcome) => t(`rollback.outcome.${outcome}`),
    columns: () => [t('rollback.column.now'), t('rollback.column.returns')],
    totals(totals) {
      const lines = [
        ['sbe-bulk-change', productsAndValues('rollback.totals.change', totals.productsChanging, totals.change)],
        ['', tn('rollback.totals.same', totals.same, totals.same)],
      ];
      // Products and their values: "Gone from the shop: 10,000 products (24,831
      // values)" (D-114). A draft from before productsGone counts values only.
      if (totals.invalid > 0) {
        const products = Number(totals.productsGone ?? 0);
        lines.push(['', products > 0 ? productsAndValues('rollback.totals.gone', products, totals.invalid) : tn('rollback.totals.gone_values', totals.invalid, totals.invalid)]);
      }
      return lines;
    },
    prompt: (n) => tn('rollback.confirm_prompt', n, n),
    nothing: () => t('rollback.nothing_to_return'),
    confirmed: (n) => tn('rollback.confirmed', n, n),
  },
};

// The totals, the estimate, the items a page at a time, and below them the
// confirmation: the rows are seen before the number is typed. `format` writes
// a value of the field previewed (a price in the shop's currency);
// `onOperation` - what follows a confirmation that started an operation;
// `kind` - 'edit' or 'rollback'; `notes` - lines said above the totals;
// `canApply` - true, or what applyWords says when the person may only preview
// (D-120, D-121): words in place of the confirmation; false - the plain ones.
// The server refuses it all the same.
// The class of a cell with a value: an amount stays on one line, to the
// right; a text - tags, a title, a vendor - wraps, to the left (stage 9:
// a list of tags squeezed the product's name into letters).
const AMOUNT_FIELDS = new Set(['price', 'compare_at_price']);
export const valueClass = (field, base) => (AMOUNT_FIELDS.has(field) ? base : `${base} sbe-value-text`);

export function showPreview(result, {draft, estimate, warning = null, points = null}, {format = (value) => value, onOperation = () => {}, kind = 'edit', notes = [], canApply = true} = {}) {
  const words = KINDS[kind];
  result.textContent = '';
  for (const text of notes) result.appendChild(node('p', {className: 'sbe-bulk-note', text}));
  const {totals} = draft;
  const summary = node('ul', {className: 'sbe-bulk-totals'});
  for (const [className, text] of words.totals(totals)) summary.appendChild(node('li', {className: className || null, text}));
  result.appendChild(summary);
  // Nothing to write, nothing to wait for.
  if (totals.productsChanging > 0) result.appendChild(node('p', {className: 'sbe-bulk-estimate', text: estimateText(estimate)}));
  // What it comes to in points (stage 7, step 5): what it takes and leaves -
  // or, when it is more than the shop has, what is short and the ways out, in
  // place of the confirmation.
  const short = totals.productsChanging > 0 && points !== null && points.enough === false;
  if (totals.productsChanging > 0 && points !== null && !short) result.appendChild(node('p', {className: 'sbe-bulk-points', text: pointsText(points)}));

  // The items, one outcome or all, page by page from the draft.
  const tabs = node('div', {className: 'sbe-bulk-tabs'});
  const list = node('div', {className: 'sbe-bulk-items'});
  let outcome = '';
  let page = 1;
  const tabButtons = [];
  // The tab shown is marked, so the person sees which rows these are.
  const markTab = () => {
    for (const [key, tab] of tabButtons) {
      tab.classList.toggle('sbe-active', key === outcome);
      tab.setAttribute('aria-pressed', String(key === outcome));
    }
  };
  for (const [key, text] of [['', t('bulk.tab.all')], ...words.outcomes.map((key) => [key, words.tab(key)])]) {
    const tab = node('button', {className: 'botoscope-btn sbe-secondary sbe-bulk-tab', text, attributes: {type: 'button'}});
    tab.addEventListener('click', () => {
      outcome = key;
      page = 1;
      markTab();
      drawItems();
    });
    tabButtons.push([key, tab]);
    tabs.appendChild(tab);
  }
  markTab();

  async function drawItems() {
    list.textContent = t('common.loading');
    try {
      const query = new URLSearchParams({page: String(page), perPage: String(ITEMS_PER_PAGE)});
      if (outcome) query.set('outcome', outcome);
      const answer = await api.get(`${words.drafts}/${encodeURIComponent(draft.id)}/items?${query}`);
      list.textContent = '';
      const table = node('table', {className: 'sbe-bulk-table'});
      const head = node('tr');
      const [before, after] = words.columns();
      const valueHead = valueClass(draft?.field, 'sbe-bulk-value');
      for (const [text, className] of [[t('bulk.column.product')], [t('bulk.column.variant')], [before, valueHead], [after, valueHead], [t('bulk.column.outcome')]]) {
        head.appendChild(node('th', {className, text}));
      }
      table.appendChild(head);
      for (const item of answer.rows) {
        const row = node('tr', {className: `sbe-bulk-${item.outcome}`});
        for (const text of [item.productTitle ?? item.productId, item.variantTitle ?? '']) {
          row.appendChild(node('td', {text: String(text)}));
        }
        for (const value of [item.oldValue, item.newValue]) {
          const shown = value === null || value === undefined || value === '' ? '—' : format(value);
          row.appendChild(node('td', {className: valueClass(draft?.field, 'sbe-bulk-value'), text: String(shown)}));
        }
        row.appendChild(node('td', {text: outcomeText(item, {kind})}));
        table.appendChild(row);
      }
      list.appendChild(table);
      const pages = Math.max(1, Math.ceil(answer.total / ITEMS_PER_PAGE));
      const pager = node('div', {className: 'sbe-bulk-pager'});
      const back = node('button', {className: 'botoscope-btn sbe-secondary', text: '‹', attributes: {type: 'button'}});
      const next = node('button', {className: 'botoscope-btn sbe-secondary', text: '›', attributes: {type: 'button'}});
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
    } catch (error) {
      list.textContent = '';
      list.appendChild(node('p', {className: 'sbe-bulk-status sbe-bulk-status-error', text: operationErrorText(error, {kind})}));
    }
  }

  // The confirmation: the number of products that change, typed (D-093).
  const confirm = node('div', {className: 'sbe-bulk-confirm'});
  if (short) {
    confirm.appendChild(shortBlock(points));
  } else if (totals.productsChanging > 0 && canApply !== true) {
    // The preview is the person's; applying it needs a right they have not
    // (D-120, D-121): said where the confirmation would be.
    const words = typeof canApply === 'string' ? canApply : t('bulk.preview_only');
    confirm.appendChild(node('p', {className: 'sbe-bulk-preview-only', text: words}));
  } else if (totals.productsChanging > 0) {
    const count = node('input', {attributes: {type: 'text', inputmode: 'numeric', size: '8'}});
    const button = node('button', {className: 'botoscope-btn sbe-primary', text: t('bulk.confirm'), attributes: {type: 'button'}});
    const confirmStatus = statusLine();
    // Said before the number is typed (D-071 item 6).
    const caution = node('div', {className: 'sbe-bulk-warning', attributes: {role: 'note'}});
    for (const line of warningTexts(warning)) caution.appendChild(node('p', {text: line}));
    confirm.append(caution, node('p', {text: words.prompt(totals.productsChanging)}), count, button, confirmStatus.line);
    button.addEventListener('click', async () => {
      confirmStatus.clear();
      const typed = count.value.trim();
      const number = /^\d{1,9}$/.test(typed) ? Number(typed) : null;
      if (number === null) {
        confirmStatus.say(operationErrorText({code: 'count_mismatch', body: {products: totals.productsChanging}}, {kind}));
        return;
      }
      button.disabled = true;
      let done = false;
      try {
        const answer = await api.post(`${words.drafts}/${encodeURIComponent(draft.id)}/confirm`, {count: number});
        done = true;
        if (answer?.operation) {
          onOperation(answer.operation);
          return;
        }
        confirmStatus.say(words.confirmed(totals.productsChanging), 'ok');
      } catch (error) {
        // The points ran short between the preview and the confirmation
        // (D-124 item 5; R-150): the same words and ways out as a preview short
        // of them, in place of the number and the button.
        if (error?.code === 'not_enough_points') {
          confirm.textContent = '';
          confirm.appendChild(shortBlock({needed: error.body?.needed, available: error.body?.available}));
          return;
        }
        confirmStatus.say(operationErrorText(error, {kind}));
      } finally {
        // Confirmed once: the same draft is not confirmed again.
        button.disabled = done;
        count.disabled = done;
      }
    });
  } else {
    confirm.appendChild(node('p', {text: words.nothing()}));
  }

  result.append(tabs, list, confirm);
  drawItems();
}
