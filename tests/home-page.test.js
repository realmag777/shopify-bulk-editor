// Home: the owner's "Run full sync" (D-131) - shown only to whoever may use
// every tool, one press queues one sync, and the answer is said in words.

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
  requests.push({path, method: options.method ?? 'GET'});
  return answer(path, options);
};
const json = (body, status = 200) => new Response(JSON.stringify(body), {status});
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const {offerFullSync} = await import('../public/app/home.js');

function block() {
  const root = document.createElement('div');
  const sync = document.createElement('div');
  sync.className = 'sbe-sync';
  sync.hidden = true;
  const button = document.createElement('button');
  button.setAttribute('data-action', 'full-sync');
  const result = document.createElement('p');
  result.className = 'sbe-sync-result';
  result.hidden = true;
  sync.appendChild(button);
  sync.appendChild(result);
  root.appendChild(sync);
  return {root, sync, button, result};
}

const OWNER = async () => Object.assign(new Map(), {all: true});
const STAFF = async () => Object.assign(new Map([['catalog.view', {read: true}]]), {all: false});

test('the owner sees the button; a press queues a full sync and says so; pressing again while it waits says it is already there', async () => {
  const {root, sync, button, result} = block();
  await offerFullSync(root, {access: OWNER});
  assert.equal(sync.hidden, false);

  requests.length = 0;
  answer = () => json({queued: true, jobId: 'full_sync-1'}, 202);
  button.click();
  await settle();
  assert.deepEqual(requests.map((r) => `${r.method} ${r.path}`), ['POST /api/system/sync']);
  assert.equal(result.hidden, false);
  assert.equal(result.textContent, lang.home.sync_queued);
  assert.equal(button.disabled, true, 'one press, one sync');

  const again = block();
  await offerFullSync(again.root, {access: OWNER});
  answer = () => json({queued: false, alreadyQueued: true, state: 'active'});
  again.button.click();
  await settle();
  assert.equal(again.result.textContent, lang.home.sync_already);
});

test('a refused or failed press says it could not start, and the button can be pressed again', async () => {
  const {root, button, result} = block();
  await offerFullSync(root, {access: OWNER});
  answer = () => json({error: 'forbidden'}, 403);
  button.click();
  await settle();
  assert.equal(result.textContent, lang.home.sync_failed);
  assert.equal(button.disabled, false);
});

test('anyone but the owner, or no answer about rights, sees no button', async () => {
  for (const access of [STAFF, async () => null]) {
    const {root, sync} = block();
    await offerFullSync(root, {access});
    assert.equal(sync.hidden, true);
  }
});
