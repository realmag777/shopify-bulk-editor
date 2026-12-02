// public/app/changes.js - the edits of the product page (stage 3, step 4) -
// without a DOM: which edit a cell makes, what it shows, the words for what
// went wrong, the poll and how its answers land on the rows. And since step 5
// a price in the admin's language (D-068, D-069): read only as that language
// writes it - en, de, fr, currencies with 0 and 3 decimals - refused with an
// example otherwise, and shown in the editor so that it reads back the same.

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const lang = JSON.parse(readFileSync(new URL('../languages/en.json', import.meta.url), 'utf8'));
globalThis.SBE = {lang};

const {ApiError} = await import('../public/app/api.js');
const {
  productCellTarget,
  variantCellTarget,
  editState,
  shownValue,
  currentValue,
  waitingValue,
  parseMoneyInput,
  moneyEditorValue,
  moneyExamples,
  numberSeparators,
  currencyDigits,
  canonicalDecimal,
  sameMoney,
  stateText,
  saveErrorText,
  resolveErrorText,
  saveEdit,
  resolveEdit,
  actionText,
  keepsShopifyValue,
  createTracker,
  applyChanges,
  STATUS_IDS_MAX,
} = await import('../public/app/changes.js');

const change = (overrides = {}) => ({
  id: 7,
  status: 'pending',
  entity: 'product',
  entityId: 101,
  productId: 101,
  field: 'title',
  oldValue: 'Old',
  newValue: 'New',
  afterId: null,
  replacedBy: null,
  error: null,
  remoteValue: null,
  ...overrides,
});

// ─── Which edit a cell makes ──────────────────────────────────────────────────

test('a product row edits its title, and its price only through its one variant the mirror holds', () => {
  assert.deepEqual(productCellTarget('title', {id: 101}), {entity: 'product', entityId: 101, field: 'title'});
  assert.deepEqual(
    productCellTarget('price', {id: 101, variants_count: 1, variant_id: 10101}),
    {entity: 'variant', entityId: 10101, field: 'price'}
  );
  assert.equal(productCellTarget('price', {id: 102, variants_count: 3, variant_id: null}), null, 'a range belongs to several');
  assert.equal(productCellTarget('price', {id: 103, variants_count: 1, variant_id: null}), null, 'no variant in the mirror yet');
  // Stage 9, step 1b: the vendor too; the SKU (step 2) - not yet.
  assert.deepEqual(productCellTarget('vendor', {id: 101}), {entity: 'product', entityId: 101, field: 'vendor'});
  assert.equal(productCellTarget('sku', {id: 101}), null);

  assert.deepEqual(variantCellTarget('price', {id: 2001}), {entity: 'variant', entityId: 2001, field: 'price'});
  assert.equal(variantCellTarget('sku', {id: 2001}), null);
});

// ─── What a cell shows ────────────────────────────────────────────────────────

test('a cell shows an edit\'s value while it is on its way or through, and Shopify\'s after a conflict or a failure', () => {
  for (const status of ['pending', 'sending', 'applied']) {
    assert.equal(editState(change({status})), status);
    assert.equal(shownValue('Mirror', change({status})), 'New', status);
  }
  for (const status of ['failed', 'conflict']) {
    assert.equal(editState(change({status})), status);
    assert.equal(shownValue('Mirror', change({status})), 'Mirror', status);
  }
  assert.equal(editState(change({status: 'discarded'})), null);
  assert.equal(shownValue('Mirror', change({status: 'discarded'})), 'Mirror');
  assert.equal(editState(null), null);
  assert.equal(shownValue('Mirror', null), 'Mirror');

  // The staff member whose edit was replaced sees "replaced" and the newer value.
  const replaced = change({id: 9, status: 'applied', newValue: 'Newer', replacedMine: true});
  assert.equal(editState(replaced), 'replaced');
  assert.equal(shownValue('Mirror', replaced), 'Newer');

  assert.equal(stateText('conflict'), lang.changes.state.conflict);
  assert.equal(stateText(null), '');
});

// The message of 07.10, 12:57: before an edit is written the cell shows what
// Shopify holds, and the value on its way under it, marked as waiting.
test('the value a cell shows is Shopify\'s until an edit is written; what waits - pending or being sent - is said beside it', () => {
  for (const status of ['pending', 'sending']) {
    assert.equal(currentValue('Mirror', change({status})), 'Mirror', status);
    assert.equal(waitingValue(change({status})), 'New', status);
  }
  assert.deepEqual([currentValue('Mirror', change({status: 'applied'})), waitingValue(change({status: 'applied'}))], ['New', null]);
  for (const status of ['failed', 'conflict', 'discarded']) {
    assert.deepEqual([currentValue('Mirror', change({status})), waitingValue(change({status}))], ['Mirror', null], status);
  }
  assert.deepEqual([currentValue('Mirror', null), waitingValue(null)], ['Mirror', null]);
  // Marked replaced: by the newer edit's own status.
  assert.deepEqual([currentValue('Mirror', change({id: 9, status: 'pending', newValue: 'Newer', replacedMine: true})), waitingValue(change({id: 9, status: 'pending', newValue: 'Newer', replacedMine: true}))], ['Mirror', 'Newer']);
  assert.deepEqual([currentValue('Mirror', change({id: 9, status: 'applied', newValue: 'Newer', replacedMine: true})), waitingValue(change({id: 9, status: 'applied', newValue: 'Newer', replacedMine: true}))], ['Newer', null]);
});

// ─── A price in the admin's language (D-068, item 1; D-069) ───────────────────

const NBSP = '\u00A0';
const NNBSP = '\u202F';

test('the separators are the admin\'s language\'s, from Intl: en, de, fr', () => {
  assert.deepEqual(numberSeparators('en-US'), {group: ',', decimal: '.'});
  assert.deepEqual(numberSeparators('de-DE'), {group: '.', decimal: ','});
  assert.deepEqual(numberSeparators('fr-FR'), {group: NNBSP, decimal: ','}, 'fr groups with a narrow no-break space');
});

// [the admin's language, what was typed, the decimal taken - null: refused]
const READS = [
  // en writes 1,234.56
  ['en-US', '12.50', '12.50'],
  ['en-US', ' 1,234.56 ', '1234.56'],
  ['en-US', '1234.56', '1234.56'],
  ['en-US', '1,234', '1234'],
  ['en-US', '1,234,567.8', '1234567.8'],
  ['en-US', '12,50', null],
  ['en-US', '1.234,50', null],
  ['en-US', '1,2345', null],
  ['en-US', '12,34.5', null],
  ['en-US', '1 234.56', null],
  // de writes 1.234,56
  ['de-DE', '12,50', '12.50'],
  ['de-DE', '1.234,56', '1234.56'],
  ['de-DE', '1234,56', '1234.56'],
  ['de-DE', '1.234', '1234'],
  ['de-DE', '12.50', null],
  ['de-DE', '1,234.56', null],
  ['de-DE', '1.23,5', null],
  // fr writes 1 234,56 with a narrow no-break space; any space typed for it will do
  ['fr-FR', `1${NNBSP}234,56`, '1234.56'],
  ['fr-FR', `1${NBSP}234,56`, '1234.56'],
  ['fr-FR', '1 234,56', '1234.56'],
  ['fr-FR', '1234,5', '1234.5'],
  ['fr-FR', '12.50', null],
  ['fr-FR', '1 23,5', null],
  // in any language
  ['en-US', '$12.50', null],
  ['de-DE', '12,50 €', null],
  ['en-US', 'abc', null],
  ['en-US', '12..5', null],
  ['en-US', '.5', null],
  ['en-US', '12.', null],
];

test('a price is taken only as the admin\'s language writes it; anything else is refused, never guessed (D-068)', () => {
  for (const [locale, typed, expected] of READS) {
    const read = parseMoneyInput(typed, {locale, currency: 'EUR'});
    if (expected === null) assert.equal(read.ok, false, `${locale} ${JSON.stringify(typed)} is refused`);
    else assert.deepEqual(read, {ok: true, value: expected}, `${locale} ${JSON.stringify(typed)}`);
  }
});

test('the refusal says how to type a price here: with thousands and without, with the currency\'s decimals', () => {
  assert.deepEqual(parseMoneyInput('12,50', {locale: 'en-US', currency: 'USD'}).examples, {grouped: '1,234.56', plain: '1234.56'});
  assert.deepEqual(parseMoneyInput('12.50', {locale: 'de-DE', currency: 'EUR'}).examples, {grouped: '1.234,56', plain: '1234,56'});
  assert.deepEqual(moneyExamples({locale: 'fr-FR', currency: 'EUR'}), {grouped: `1${NNBSP}234,56`, plain: '1234,56'});
  assert.deepEqual(moneyExamples({locale: 'en-US', currency: 'JPY'}), {grouped: '1,234', plain: '1234'});
  assert.deepEqual(moneyExamples({locale: 'de-DE', currency: 'KWD'}), {grouped: '1.234,567', plain: '1234,567'});

  // And each example is taken as it is shown.
  for (const [locale, currency] of [['en-US', 'USD'], ['de-DE', 'EUR'], ['fr-FR', 'EUR'], ['en-US', 'JPY'], ['de-DE', 'KWD']]) {
    const {grouped, plain} = moneyExamples({locale, currency});
    assert.equal(parseMoneyInput(grouped, {locale, currency}).ok, true, `${locale} ${currency} ${grouped}`);
    assert.equal(parseMoneyInput(plain, {locale, currency}).ok, true, `${locale} ${currency} ${plain}`);
  }
});

test('currencies with 0 and 3 decimals: "1,234" is a thousand and more in en and one and a bit in de; too many decimals is the API\'s to refuse', () => {
  assert.deepEqual([currencyDigits('JPY'), currencyDigits('KWD'), currencyDigits('USD')], [0, 3, 2]);
  assert.deepEqual([currencyDigits(null), currencyDigits('NOT_A_CODE')], [2, 2], 'no currency: two, as formatMoney');

  assert.deepEqual(parseMoneyInput('1,234', {locale: 'en-US', currency: 'KWD'}), {ok: true, value: '1234'});
  assert.deepEqual(parseMoneyInput('1,234', {locale: 'de-DE', currency: 'KWD'}), {ok: true, value: '1.234'});
  assert.deepEqual(parseMoneyInput('1.234,567', {locale: 'de-DE', currency: 'KWD'}), {ok: true, value: '1234.567'});
  assert.deepEqual(parseMoneyInput('1,234.567', {locale: 'en-US', currency: 'KWD'}), {ok: true, value: '1234.567'});
  assert.deepEqual(parseMoneyInput('1,234', {locale: 'en-US', currency: 'JPY'}), {ok: true, value: '1234'});
  // The edit API refuses a JPY price with decimals, with its reason (I-087).
  assert.deepEqual(parseMoneyInput('12.5', {locale: 'en-US', currency: 'JPY'}), {ok: true, value: '12.5'});

  // An empty field and a minus go to the API too, which says what is wrong.
  assert.deepEqual(parseMoneyInput('  ', {locale: 'en-US'}), {ok: true, value: ''});
  assert.deepEqual(parseMoneyInput('-5', {locale: 'en-US'}), {ok: true, value: '-5'});
  assert.deepEqual(parseMoneyInput('\u22125,5', {locale: 'sv-SE'}), {ok: true, value: '-5.5'}, 'sv writes its minus as U+2212');
});

test('thousands where the language puts them: Indian grouping in hi, an apostrophe in de-CH, a grouped number in es', () => {
  assert.deepEqual(parseMoneyInput('12,34,567.50', {locale: 'hi-IN'}), {ok: true, value: '1234567.50'});
  assert.equal(parseMoneyInput('1,234,567.50', {locale: 'hi-IN'}).ok, false);
  assert.deepEqual(parseMoneyInput('1\'234.50', {locale: 'de-CH'}), {ok: true, value: '1234.50'});
  assert.deepEqual(parseMoneyInput('1\u2019234.50', {locale: 'de-CH'}), {ok: true, value: '1234.50'});
  // es writes 1234 without a separator but 12.345 with one: both are its own.
  assert.deepEqual(parseMoneyInput('1.234,50', {locale: 'es-ES'}), {ok: true, value: '1234.50'});
});

test('the editor opens with the price in the admin\'s language, without thousands, and it reads back to the same value', () => {
  assert.equal(moneyEditorValue('1234.5000', {locale: 'en-US', currency: 'USD'}), '1234.50');
  assert.equal(moneyEditorValue('1234.5000', {locale: 'de-DE', currency: 'EUR'}), '1234,50');
  assert.equal(moneyEditorValue('1234.5000', {locale: 'fr-FR', currency: 'EUR'}), '1234,50');
  assert.equal(moneyEditorValue('1500.0000', {locale: 'en-US', currency: 'JPY'}), '1500');
  assert.equal(moneyEditorValue('1.2340', {locale: 'de-DE', currency: 'KWD'}), '1,234');
  assert.equal(moneyEditorValue('1.2000', {locale: 'en-US', currency: 'KWD'}), '1.200');
  assert.equal(moneyEditorValue('12.3456', {locale: 'en-US', currency: 'USD'}), '12.3456', 'decimals the price has are kept');
  assert.equal(moneyEditorValue('80.0000', {}), '80.00', 'no currency: two decimals, as formatMoney');
  assert.equal(moneyEditorValue(null, {locale: 'de-DE'}), '');

  for (const locale of ['en-US', 'de-DE', 'fr-FR', 'de-CH', 'hi-IN', 'sv-SE']) {
    for (const currency of ['USD', 'JPY', 'KWD', null]) {
      for (const value of ['0.0000', '10.0000', '12.5000', '1234.5670', '9876543.2100', '11']) {
        const shown = moneyEditorValue(value, {locale, currency});
        const read = parseMoneyInput(shown, {locale, currency});
        assert.equal(read.ok, true, `${locale} ${currency} ${value} opens as ${shown}`);
        assert.ok(sameMoney(read.value, value), `${locale} ${currency} ${value}: ${shown} reads back as ${read.value}`);
      }
    }
  }
});

test('two prices are the same when they are one number: 12.5 is the 12.50 the editor showed', () => {
  assert.equal(canonicalDecimal('012.500'), '12.5');
  assert.equal(canonicalDecimal('-0.00'), '0');
  assert.equal(canonicalDecimal('10'), '10');
  assert.equal(canonicalDecimal('1,234'), null);
  assert.equal(sameMoney('12.5', '12.50'), true);
  assert.equal(sameMoney('12.5', '12.05'), false);
  assert.equal(sameMoney('', '0'), false);
  assert.equal(sameMoney('abc', 'abc'), false, 'what is not a number is never the same price');
});

// ─── Words ────────────────────────────────────────────────────────────────────

test('the ways out: a conflict\'s named by the value each leaves, a failure\'s by their words; Shopify\'s is the main one (D-074)', () => {
  const conflict = change({status: 'conflict', field: 'price', oldValue: '133.00', newValue: '144', remoteValue: '155.00'});
  const usd = (value) => `$${value}`;
  assert.equal(actionText('take_shopify', conflict, usd), 'Keep $155.00');
  assert.equal(actionText('overwrite', conflict, usd), 'Use $144');
  assert.equal(actionText('take_shopify', change({remoteValue: 'A & $& B'})), 'Keep A & $& B', 'a value is never read as a pattern');
  assert.equal(actionText('retry', conflict), lang.changes.retry);
  assert.equal(actionText('dismiss', conflict), lang.changes.dismiss);
  assert.deepEqual(['take_shopify', 'overwrite', 'retry', 'dismiss'].map(keepsShopifyValue), [true, false, false, true]);

  // The words are the strings' - languages/en.json - and nothing built in:
  // other strings, other words. The generic ones are gone (I-095).
  const saved = {keep: lang.changes.keep_value, use: lang.changes.use_value};
  lang.changes.keep_value = 'Behalten: {0}';
  lang.changes.use_value = 'Nehmen: {0}';
  try {
    assert.equal(actionText('take_shopify', conflict, usd), 'Behalten: $155.00');
    assert.equal(actionText('overwrite', conflict, usd), 'Nehmen: $144');
  } finally {
    lang.changes.keep_value = saved.keep;
    lang.changes.use_value = saved.use;
  }
  assert.equal(lang.changes.take_shopify, undefined);
  assert.equal(lang.changes.overwrite, undefined);
});

test('what the staff member reads when an edit is refused: the reason in words, an extension in its own', () => {
  const refused = (status, body) => new ApiError(status, body.error, body);
  assert.equal(saveErrorText(refused(400, {error: 'invalid_value', reason: 'max_length'})), lang.changes.reasons.max_length);
  assert.equal(saveErrorText(refused(400, {error: 'invalid_value', reason: 'decimals'})), lang.changes.reasons.decimals);
  assert.equal(saveErrorText(refused(400, {error: 'invalid_value', reason: 'no_such_reason'})), lang.changes.errors.save_failed);
  assert.equal(saveErrorText(refused(400, {error: 'invalid_field'})), lang.changes.errors.save_failed);
  assert.equal(saveErrorText(refused(404, {error: 'not_found'})), lang.changes.errors.not_found);
  assert.equal(saveErrorText(refused(422, {error: 'refused', extension: 'diagnostics', message: 'A price of 0 is not allowed'})), 'A price of 0 is not allowed');
  assert.equal(saveErrorText(refused(422, {error: 'refused', extension: null, reason: 'type'})), lang.changes.reasons.type);
  assert.equal(saveErrorText(refused(422, {error: 'refused', extension: 'x', message: ''})), lang.changes.errors.refused);
  assert.equal(saveErrorText(refused(401, {error: 'invalid_session_token'})), lang.errors.session_expired);
  assert.equal(saveErrorText(new TypeError('fetch failed')), lang.changes.errors.save_failed);

  assert.equal(resolveErrorText(refused(409, {error: 'superseded'})), lang.changes.errors.superseded);
  assert.equal(resolveErrorText(refused(409, {error: 'not_resolvable'})), lang.changes.errors.not_resolvable);
  assert.equal(resolveErrorText(refused(422, {error: 'refused', extension: 'd', message: 'Frozen'})), 'Frozen');
  assert.equal(resolveErrorText(refused(404, {error: 'not_found'})), lang.changes.errors.not_found);
  assert.equal(resolveErrorText(new TypeError('fetch failed')), lang.changes.errors.resolve_failed);
});

// ─── Talking to the edit API ──────────────────────────────────────────────────

test('an edit and a way out go to the edit API as it takes them', async () => {
  const calls = [];
  const client = {post: async (path, body) => calls.push({path, body})};
  await saveEdit({entity: 'variant', entityId: 10101, field: 'price', oldValue: '100.00', newValue: '12.50'}, client);
  await resolveEdit(42, 'take_shopify', client);
  assert.deepEqual(calls, [
    {path: '/api/changes', body: {entity: 'variant', entityId: 10101, field: 'price', oldValue: '100.00', newValue: '12.50'}},
    {path: '/api/changes/42/resolve', body: {action: 'take_shopify'}},
  ]);
});

// ─── The poll ─────────────────────────────────────────────────────────────────

// A clock of our own: schedule() queues the tick, run() fires it.
function manualTimer() {
  const pending = [];
  return {
    schedule: (fn, ms) => {
      pending.push({fn, ms});
      return pending.length;
    },
    cancel: () => {
      pending.length = 0;
    },
    async run() {
      const next = pending.shift();
      if (next) await next.fn();
      return next ?? null;
    },
    get count() {
      return pending.length;
    },
  };
}

function statusClient(respond) {
  const asked = [];
  return {
    asked,
    get: async (path) => {
      const ids = new URL(path, 'http://x').searchParams.get('ids').split(',').map(Number);
      asked.push(ids);
      return {changes: respond(ids)};
    },
  };
}

test('the poll asks every two seconds while an edit is pending or sending, and stops when none is', async () => {
  const timer = manualTimer();
  const statuses = new Map([[7, 'sending']]);
  const client = statusClient((ids) => ids.map((id) => change({id, status: statuses.get(id)})));
  const heard = [];
  const tracker = createTracker({onChanges: (changes) => heard.push(changes.map((c) => [c.id, c.status])), client, schedule: timer.schedule, cancel: timer.cancel});

  tracker.track(change({id: 7, status: 'pending'}));
  tracker.track(change({id: 8, status: 'conflict'}));
  assert.equal(timer.count, 1, 'one tick planned');
  assert.equal(tracker.polling, true);

  await timer.run();
  assert.deepEqual(client.asked, [[7]], 'only what is on its way is asked about');
  assert.deepEqual(heard, [[[7, 'sending']]]);
  assert.equal(timer.count, 1, 'still on its way: the next tick');

  statuses.set(7, 'applied');
  await timer.run();
  assert.deepEqual(heard.at(-1), [[7, 'applied']]);
  assert.equal(timer.count, 0, 'nothing on its way: no more ticks');
  assert.equal(tracker.polling, false);
});

test('the poll follows an edit that replaced one it follows; many edits go a hundred ids a request', async () => {
  const timer = manualTimer();
  const client = statusClient((ids) => ids.map((id) => (id === 7
    ? change({id: 7, status: 'discarded', replacedBy: 9})
    : change({id, status: id === 9 ? 'pending' : 'sending', newValue: `v${id}`}))));
  const tracker = createTracker({onChanges: () => {}, client, schedule: timer.schedule, cancel: timer.cancel});

  tracker.track(change({id: 7, status: 'pending'}));
  await timer.run();
  await timer.run();
  assert.deepEqual(client.asked, [[7], [9]], 'the newer edit is followed');

  client.asked.length = 0;
  for (let id = 1000; id < 1000 + STATUS_IDS_MAX + 5; id += 1) tracker.track(change({id, status: 'pending'}));
  await timer.run();
  assert.deepEqual(client.asked.map((ids) => ids.length), [STATUS_IDS_MAX, 6], '105 edits and number 9: two requests');
});

test('three failed polls in a row stop the poll and say so once', async () => {
  const timer = manualTimer();
  let lost = 0;
  const client = {get: async () => {
    throw new TypeError('fetch failed');
  }};
  const tracker = createTracker({onChanges: () => {}, onLost: () => {
    lost += 1;
  }, client, schedule: timer.schedule, cancel: timer.cancel});

  tracker.track(change({status: 'pending'}));
  await timer.run();
  await timer.run();
  assert.equal(lost, 0);
  await timer.run();
  assert.equal(lost, 1);
  assert.equal(timer.count, 0, 'stopped');
});

// ─── The rows ─────────────────────────────────────────────────────────────────

test('what the poll brings lands on the row and field it edits, and never an older state over a newer one', () => {
  const fieldsOf = (row) => ({
    title: {entity: 'product', entityId: row.id},
    ...(row.variant_id ? {price: {entity: 'variant', entityId: row.variant_id}} : {}),
  });
  const rows = [
    {id: 101, variant_id: 10101, edits: {title: change({id: 7}), price: change({id: 8, entity: 'variant', entityId: 10101, field: 'price'})}},
    {id: 102, variant_id: null, edits: {}},
  ];

  assert.equal(applyChanges(rows, [change({id: 7, status: 'applied'})], fieldsOf), true);
  assert.equal(rows[0].edits.title.status, 'applied');
  assert.equal(applyChanges(rows, [change({id: 5, status: 'failed'})], fieldsOf), false, 'an older edit of the field is not shown over the newer');
  assert.equal(rows[0].edits.title.id, 7);

  applyChanges(rows, [change({id: 8, entity: 'variant', entityId: 10101, field: 'price', status: 'sending'})], fieldsOf);
  assert.equal(rows[0].edits.price.status, 'sending');
  assert.deepEqual(rows[1].edits, {}, 'another row is not touched');
  assert.equal(applyChanges(rows, [change({id: 99, entityId: 555})], fieldsOf), false, 'a row this table does not show');
});

test('an edit replaced by a newer one is marked and shows the newer value; one let go leaves the row', () => {
  const fieldsOf = (row) => ({title: {entity: 'product', entityId: row.id}});
  const rows = [{id: 101, edits: {title: change({id: 7, newValue: 'Mine'})}}];

  applyChanges(rows, [change({id: 7, status: 'discarded', replacedBy: 9})], fieldsOf);
  assert.equal(editState(rows[0].edits.title), 'replaced');
  assert.equal(shownValue('Mirror', rows[0].edits.title), 'Mine', 'until the newer one is known');

  applyChanges(rows, [change({id: 9, status: 'pending', newValue: 'Theirs'})], fieldsOf);
  assert.equal(editState(rows[0].edits.title), 'replaced', 'still replaced, for whoever made the first');
  assert.equal(shownValue('Mirror', rows[0].edits.title), 'Theirs');
  applyChanges(rows, [change({id: 9, status: 'applied', newValue: 'Theirs'})], fieldsOf);
  assert.equal(editState(rows[0].edits.title), 'replaced', 'and after the newer one went through');
  assert.equal(rows[0].edits.title.status, 'applied');

  const other = [{id: 101, title: 'Mirror', edits: {title: change({id: 7, status: 'failed'})}}];
  applyChanges(other, [change({id: 7, status: 'discarded'})], fieldsOf);
  assert.deepEqual(other[0].edits, {}, 'let go without a newer one: the mirror\'s value again');
  assert.equal(other[0].title, 'Mirror');

  // Somebody took Shopify's value for a conflict: that value, before the
  // mirror has it.
  const taken = [{id: 101, title: 'Mirror', edits: {title: change({id: 7, status: 'conflict', remoteValue: 'Theirs'})}}];
  applyChanges(taken, [change({id: 7, status: 'discarded', remoteValue: 'Theirs'})], fieldsOf);
  assert.deepEqual([taken[0].edits, taken[0].title], [{}, 'Theirs']);
});
