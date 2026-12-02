// The client's version (stage 9, step 6; R-208 e; src/http/client-version.js,
// noteClientVersion in public/app/api.js):
// - a hash of the client's files by their paths and contents: a change of a
//   file is a new version, a restart without one is not, the same files in
//   another folder are the same version;
// - development looks at the files again, production once;
// - every /api answer carries it; the page has it in window.SBE;
// - a page with another version is told once to reload, with a button; the
//   same version, or none, - nothing.

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, utimesSync} from 'node:fs';
import {tmpdir} from 'node:os';
import express from 'express';

import {installFakeDom} from './helpers/fake-dom.js';
import {clientDirs, clientVersionKeeper, clientVersionHeader, VERSION_HEADER} from '../src/http/client-version.js';

const document = installFakeDom();
const lang = JSON.parse(readFileSync(new URL('../languages/en.json', import.meta.url), 'utf8'));
globalThis.SBE = {lang};
const {noteClientVersion, VERSION_HEADER: CLIENT_HEADER} = await import('../public/app/api.js');

function project() {
  const root = mkdtempSync(path.join(tmpdir(), 'sbe-client-version-'));
  mkdirSync(path.join(root, 'public', 'app'), {recursive: true});
  mkdirSync(path.join(root, 'languages'));
  mkdirSync(path.join(root, 'ext', 'demo', 'ui'), {recursive: true});
  writeFileSync(path.join(root, 'public', 'app', 'api.js'), 'export const a = 1;\n');
  writeFileSync(path.join(root, 'languages', 'en.json'), '{"a": "A"}\n');
  writeFileSync(path.join(root, 'ext', 'demo', 'ui', 'demo.js'), 'export {};\n');
  return root;
}

const keeperOf = (root, options = {}) => clientVersionKeeper({root, dirs: clientDirs(root, [path.join(root, 'ext', 'demo')]), ...options});

test('the version is the files\' contents: a change is a new version, a restart is not, another folder with the same files is the same', (t) => {
  const root = project();
  const other = project();
  t.after(() => {
    rmSync(root, {recursive: true, force: true});
    rmSync(other, {recursive: true, force: true});
  });
  const first = keeperOf(root)();
  assert.match(first, /^[0-9a-f]{16}$/);
  assert.equal(keeperOf(root)(), first, 'a restart of the web with the same files');
  assert.equal(keeperOf(other)(), first, 'the same files elsewhere');
  const touched = new Date(Date.now() + 5_000);
  utimesSync(path.join(root, 'public', 'app', 'api.js'), touched, touched);
  assert.equal(keeperOf(root)(), first, 'only a new time - the same contents');
  writeFileSync(path.join(root, 'ext', 'demo', 'ui', 'demo.js'), 'export const b = 2;\n');
  assert.notEqual(keeperOf(root)(), first, 'an extension\'s ui changed');
  writeFileSync(path.join(other, 'languages', 'en.json'), '{"a": "B"}\n');
  assert.notEqual(keeperOf(other)(), first, 'a language changed');
});

test('development looks at the files again, not more often than its interval; production once', (t) => {
  const root = project();
  t.after(() => rmSync(root, {recursive: true, force: true}));
  let clock = 0;
  const dev = keeperOf(root, {everyMs: 2_000, now: () => clock});
  const prod = keeperOf(root, {production: true, now: () => clock});
  const before = dev();
  assert.equal(prod(), before);
  writeFileSync(path.join(root, 'public', 'app', 'api.js'), 'export const a = 2;\n');
  clock = 1_000;
  assert.equal(dev(), before, 'within the interval');
  clock = 2_500;
  const after = dev();
  assert.notEqual(after, before, 'past it - the new file');
  assert.equal(prod(), before, 'production keeps what it started with');
});

test('every /api answer carries the version', async (t) => {
  const app = express();
  app.use('/api', clientVersionHeader(() => 'abc123'));
  app.get('/api/x', (req, res) => res.json({ok: true}));
  const server = app.listen(0);
  t.after(() => server.close());
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/x`);
  assert.equal(response.headers.get(VERSION_HEADER), 'abc123');
  assert.equal(CLIENT_HEADER, VERSION_HEADER, 'the client reads the header the server writes');
});

test('the page carries its version in window.SBE', async () => {
  const {pagesRouter} = await import('../src/http/routes/pages.js');
  let rendered = null;
  const {router} = pagesRouter({
    config: {shopify: {apiVersion: '2026-07', apiKey: 'k'}},
    hooks: {applyFilters: async (name, value) => value},
    log: {debug() {}},
    clientVersion: () => 'v-page',
  });
  const app = express();
  app.use((req, res, next) => {
    res.render = (template, locals) => {
      rendered = locals;
      res.end();
    };
    next();
  });
  app.use('/app', router);
  const server = app.listen(0);
  try {
    await fetch(`http://127.0.0.1:${server.address().port}/app`);
  } finally {
    server.close();
  }
  assert.equal(rendered.clientState.clientVersion, 'v-page');
});

test('the answers of api.get: a page without a version, or with the same, is not told; another - one plate with the words and a Reload button', async () => {
  const {api} = await import('../public/app/api.js');
  let served = null;
  globalThis.fetch = async () => new Response('{"ok":true}', {status: 200, headers: served ? {[VERSION_HEADER]: served} : {}});
  const plates = () => document.querySelectorAll('.sbe-update-plate');

  // A page from before this step has no version of its own: never told.
  globalThis.SBE = {lang};
  served = 'new';
  await api.get('/api/x');
  assert.equal(plates().length, 0, 'a page without a version');

  globalThis.SBE = {lang, clientVersion: 'old'};
  served = 'old';
  await api.get('/api/x');
  served = null;
  await api.get('/api/x');
  assert.equal(plates().length, 0, 'the same version, or an answer without one');

  let reloaded = 0;
  globalThis.location = {reload: () => { reloaded += 1; }};
  served = 'new';
  await api.get('/api/x');
  assert.equal(plates().length, 1, 'another version - the plate');
  served = 'newer';
  await api.get('/api/x');
  assert.equal(noteClientVersion('newest'), false);
  assert.equal(plates().length, 1, 'once');
  assert.equal(plates()[0].querySelector('span').textContent, 'Mintwort has been updated. Reload the page to use the new version.');
  const button = plates()[0].querySelector('button');
  assert.equal(button.textContent, 'Reload');
  button.click();
  assert.equal(reloaded, 1);
});
