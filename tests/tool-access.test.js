// What a page asks once about the person's rights (public/app/api.js,
// toolAccess; stage 6, step 4; D-121): GET /api/tools - each tool's levels,
// and the fields: whether the person may write each, and why not. A process
// of its own: the answer is asked once a page and kept, so the pages' tests,
// which ask it their own way, cannot show what it keeps.

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const lang = JSON.parse(readFileSync(new URL('../languages/en.json', import.meta.url), 'utf8'));
globalThis.SBE = {lang};

// GET /api/tools as the server answers a person Shopify lets edit titles, not
// prices; anything else - not found.
const FIELDS = {title: {write: true, why: null}, price: {write: false, why: 'shopify_prices'}};
let asked = 0;
globalThis.fetch = async (path) => {
  if (path !== '/api/tools') return new Response('{"error":"not_found"}', {status: 404});
  asked += 1;
  return new Response(JSON.stringify({tools: [{id: 'catalog.edit.inline', access: {read: true, 'read+write': true}}], fields: FIELDS, all: true}), {status: 200});
};

const {toolAccess, may, mayWriteField, fieldRefusalText} = await import('../public/app/api.js');

test('toolAccess: each tool\'s levels and, with them, the fields - a title may be written, a price may not, and why; asked once a page', async () => {
  const access = await toolAccess();
  assert.equal(may(access, 'catalog.edit.inline', 'read+write'), true);
  assert.deepEqual(access.fields, FIELDS);
  assert.deepEqual([mayWriteField(access, 'title'), mayWriteField(access, 'price')], [true, false]);
  assert.equal(fieldRefusalText(access, 'price'), lang.errors.shopify_prices);
  assert.equal(fieldRefusalText(access, 'title'), null);
  // The probe of inventory (R-227 d): its own words, not "forbidden".
  assert.equal(fieldRefusalText({fields: {sku: {write: false, why: 'shopify_inventory'}}}, 'sku'), lang.errors.shopify_inventory);
  assert.equal(fieldRefusalText({fields: {sku: {write: false, why: 'shopify_unprobed'}}}, 'sku'), lang.errors.shopify_unprobed);
  // Everything at once (D-123 item 3): what Diagnostics' menu entry needs.
  assert.deepEqual([access.all, may(access, '*')], [true, true]);
  assert.equal(await toolAccess(), access, 'kept');
  assert.equal(asked, 1, 'asked once');
  // No answer about the rights: the page hides nothing - the server decides.
  assert.deepEqual([mayWriteField(null, 'price'), fieldRefusalText(null, 'price')], [true, null]);
});
