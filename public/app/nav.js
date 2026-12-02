// The menu hides what the person may not use (stage 6, step 4; plan of stage
// 6, step 4: "the panel hides what there is no right to"). Each entry names
// the tool its page needs - data-tool, views/partials/nav.html - and the one
// check of access answers through GET /api/tools. Both menus: the page's own
// and App Bridge's, which the admin draws on the left. The server refuses
// what is not allowed all the same; without an answer nothing is hidden.

import {api, toolAccess, may, formatNumber} from './api.js';

// `access` - toolAccess()'s answer; a test gives its own.
export async function hideNavItems(doc = document, {access = toolAccess()} = {}) {
  const allowed = await access;
  if (!allowed) return 0;
  let hidden = 0;
  for (const link of doc.querySelectorAll('a[data-tool]')) {
    if (may(allowed, link.dataset.tool, 'read')) continue;
    link.remove();
    hidden += 1;
  }
  return hidden;
}

// How many events are open, beside the inbox's entry of the page's own menu
// (stage 8, step 2) - not App Bridge's: Shopify draws that one from the
// link's words. Nothing when none is open, or when it could not be read.
export async function showInboxCount(doc = document) {
  if (!doc.querySelector('.sbe-nav a[href="/app/inbox"]')) return null;
  let open = 0;
  try {
    ({open} = await api.get('/api/events/count'));
  } catch {
    return null;
  }
  setInboxCount(open, doc);
  return open > 0 ? open : 0;
}

// The badge set to `open` - made, changed or taken away; the inbox's page
// says it after each reaction, so the menu agrees with the page.
export function setInboxCount(open, doc = document) {
  const link = doc.querySelector('.sbe-nav a[href="/app/inbox"]');
  if (!link) return;
  let badge = link.querySelector('.sbe-nav-count');
  if (!(open > 0)) {
    badge?.remove();
    return;
  }
  if (!badge) {
    badge = doc.createElement('span');
    badge.className = 'sbe-nav-count';
    link.appendChild(badge);
  }
  badge.textContent = formatNumber(open);
}

if (typeof document !== 'undefined' && document.querySelector('a[data-tool]')) {
  hideNavItems().then(() => showInboxCount());
}
