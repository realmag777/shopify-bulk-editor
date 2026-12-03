// Fills the stage 0 home page from /api/system/status; from stage 7 (step 5)
// the card of the shop's points and plan and, for the owner, their history.
//
// That request is also what triggers installation on a first open: the endpoint
// sits behind the session middleware, so by the time it runs the shop has been
// identified from a verified ID token (see views/pages/home.html for why the
// page is not rendered with this data server-side).

import {api, t, ApiError, toolAccess, may} from './api.js';
import {onPoints, drawCard, drawHistory} from './points.js';

const root = document.getElementById('sbe-status');

// The shop's points and plan (stage 7, step 5): the card for whoever opens
// Home - the server answers only to one who may read the catalogue; the
// history of the points for the owner, or the main checkbox in force
// (foundations §3.5).
const card = document.getElementById('sbe-points');
const history = document.getElementById('sbe-points-history');
if (card) onPoints((state) => drawCard(card, state));
if (history) {
  toolAccess().then((access) => {
    if (access && may(access, '*')) drawHistory(history);
  });
}

function show(element, visible = true) {
  if (element) element.hidden = !visible;
}

function setFact(name, value) {
  const node = root.querySelector(`[data-fact="${name}"]`);
  if (node) node.textContent = value ?? '—';
}

function fail(message) {
  root.dataset.state = 'error';
  show(root.querySelector('.sbe-loading'), false);
  setFact('error', message);
  show(root.querySelector('.sbe-error-slot'));
}

async function load() {
  let status;

  try {
    status = await api.get('/api/system/status');
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      fail(t('errors.session_expired'));
    } else if (error instanceof ApiError && error.status === 409) {
      fail(t('errors.shop_not_ready'));
    } else {
      fail(error instanceof ApiError ? `${t('common.error')} (${error.code})` : t('common.error'));
    }
    return;
  }

  root.dataset.state = 'ready';
  show(root.querySelector('.sbe-loading'), false);

  setFact('domain', status.shop.domain);
  setFact('id', status.shop.id);
  setFact('status', status.shop.status);
  setFact('authState', status.shop.authState);
  setFact('dbName', status.shop.dbName);
  setFact('installedAt', status.shop.installedAt
    ? new Date(status.shop.installedAt).toLocaleString()
    : '—');

  show(root.querySelector('.sbe-facts'));

  if (status.shop.authState === 'needs_reauth') {
    show(root.querySelector('.sbe-warn-slot'));
  } else if (status.shop.status === 'active') {
    show(root.querySelector('.sbe-ok'));
    offerFullSync();
  }
}

// The owner's full sync (D-131): for whoever may use every tool - the server
// checks the same. One press queues one sync; pressing while one is queued or
// running changes nothing, and the answer says so.
export async function offerFullSync(where = root, {access = toolAccess} = {}) {
  const block = where.querySelector('.sbe-sync');
  if (!block) return;
  const rights = await access();
  if (!rights || !may(rights, '*')) return;
  show(block);
  const button = block.querySelector('[data-action="full-sync"]');
  const result = block.querySelector('.sbe-sync-result');
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      const answer = await api.post('/api/system/sync', {});
      result.textContent = answer.queued ? t('home.sync_queued') : t('home.sync_already');
    } catch {
      result.textContent = t('home.sync_failed');
      button.disabled = false;
    }
    show(result);
  });
}

if (root) load();
