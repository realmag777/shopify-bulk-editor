// The single path from the browser to /api/*.
//
// Everything client-side calls api.get/post/put/del. That is what replaces the
// plugin's Helper.ajax(), which posted to admin-ajax.php with a WordPress nonce
// (SOURCES 2.1); when the UI library arrives at stage 2, its Helper.ajax is
// rewired to call through here.
//
// Authentication: App Bridge issues a short-lived ID token, and it is fetched
// fresh for every request. ID tokens expire after about a minute, and App
// Bridge may hand back a cached one with less than that left, so caching it
// here would produce 401s that look random (DECISIONS S-02).
//
// App Bridge also installs a fetch interceptor that attaches the token to
// same-origin requests by itself. The header is still set explicitly below: it
// costs one line, and it keeps this module working the same way whether or not
// that interceptor is active.

import {adminLocale} from './money-format.js';

export {adminLocale};

const state = globalThis.SBE ?? {};

export const lang = state.lang ?? {};

// A number as the interface shows every number: with the thousands separator
// of the admin's language (adminLocale, S-50) - "10,000", "10.000" (D-114).
// The one rule; a page does not format a count its own way.
export function formatNumber(value, locale = adminLocale()) {
  try {
    return new Intl.NumberFormat(locale).format(value);
  } catch {
    return new Intl.NumberFormat().format(value);
  }
}

// Translate by dotted key, mirroring the server-side t(). A missing key returns
// the key, which is a visible prompt to add it rather than a blank space.
//
// Every argument that is a number is written by formatNumber, so no text can
// forget the separator. What is not a count - an id, "operation #1234" - goes
// in as a string and stays as it is (tests/ui-numbers.test.js keeps both).
export function t(key, ...args) {
  const value = key.split('.').reduce((acc, part) => acc?.[part], lang);
  if (typeof value !== 'string') return key;
  return value.replace(/\{(\d+)\}/g, (match, i) => {
    const arg = args[Number(i)];
    if (arg === undefined || arg === null) return match;
    return typeof arg === 'number' && Number.isFinite(arg) ? formatNumber(arg) : arg;
  });
}

// A string that counts: "1 product", not "1 products". For `n` of one the
// language's `${key}_one`, when it has one; `key` otherwise. The args as t()'s.
export function tn(key, n, ...args) {
  if (Number(n) === 1) {
    const one = t(`${key}_one`, ...args);
    if (one !== `${key}_one`) return one;
  }
  return t(key, ...args);
}

export class ApiError extends Error {
  constructor(status, code, body) {
    super(`API ${status}: ${code}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

// What a refusal of the one check of access - 403 forbidden - says to the
// person (stage 6, step 3): never registered by Shopify yet (D-115 item3),
// Shopify refused the person (D-117 item1), Shopify's own permissions, or no
// right here. null for any other answer.
export function refusalText(error) {
  if (!(error instanceof ApiError) || error.status !== 403 || error.code !== 'forbidden') return null;
  const reason = error.body?.reason;
  if (reason === 'not_registered') return t('errors.not_registered');
  if (reason === 'shopify_refused') return t('errors.shopify_refused');
  if (reason === 'shopify_scope') return t('errors.shopify_scope');
  // The cap by field (D-121): what Shopify lets the person's own token change.
  if (reason === 'shopify_products') return t('errors.shopify_products');
  if (reason === 'shopify_prices') return t('errors.shopify_prices');
  if (reason === 'shopify_inventory') return t('errors.shopify_inventory');
  if (reason === 'shopify_unprobed') return t('errors.shopify_unprobed');
  // The shop's plan and lab (stage 7, step 5; R-63): not the person's rights,
  // so not "ask the store owner" - the owner is refused the same.
  if (reason === 'not_in_plan') return t('errors.not_in_plan');
  if (reason === 'lab_off') return t('errors.lab_off');
  if (reason === 'no_plan') return t('errors.no_plan');
  return t('errors.forbidden');
}

// The refusals of the shop's plan and lab (check.js, SHOP_REFUSALS): the
// panel shows a tool refused so, with why - it does not hide it (§1.4).
export const SHOP_REFUSALS = Object.freeze(['not_in_plan', 'lab_off', 'no_plan']);

// A plan's name as the panel says it: its handle with a capital, "Free".
export function planName(handle) {
  const text = String(handle ?? '');
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : '?';
}

// Why the shop's plan or lab refuses `toolId` at `level`, by GET /api/tools:
// the code, or null - open, refused by the rights of people, or not known.
export function planRefusal(access, toolId, level = 'read') {
  const code = access?.refusals?.get(toolId)?.[level] ?? null;
  return SHOP_REFUSALS.includes(code) ? code : null;
}

// The words of that refusal (R-63, R-140): off the plan - on which plans the
// tool is (foundations §1.4); a lab's tool not switched on; no plan read.
export function planRefusalText(access, toolId, level = 'read') {
  const code = planRefusal(access, toolId, level);
  if (code === 'not_in_plan') {
    const plans = access?.plans?.get(toolId) ?? [];
    return plans.length > 0 ? t('errors.not_in_plan_on', plans.map(planName).join(', ')) : t('errors.not_in_plan');
  }
  return code ? t(`errors.${code}`) : null;
}

// What the person may do with each tool (GET /api/tools, the one check of
// access; stage 6, step 4): a Map toolId -> {read, 'read+write'}, asked once a
// page. null when it could not be read, or was not a list of tools - the page
// then hides nothing, and the server refuses what is not allowed all the same.
// The Map also carries `fields` (D-121): {key: {write, why}} - whether the
// person may write each editable field, by what Shopify lets them change.
// And, from stage 7 (step 5): `refusals` - toolId -> the one check's code by
// level; `plans` - toolId -> the plans it is open on; `tools` - the list as
// it came (the lab's switches on the page of Access).
let accessAnswer = null;
export function toolAccess() {
  accessAnswer ??= api.get('/api/tools')
    .then((answer) => {
      if (!Array.isArray(answer?.tools)) return null;
      const access = new Map(answer.tools.map((tool) => [tool.id, tool.access ?? {}]));
      access.fields = answer.fields && typeof answer.fields === 'object' ? answer.fields : null;
      // Everything at once - the owner, or the main checkbox in force (D-123 item3).
      access.all = answer.all === true;
      access.refusals = new Map(answer.tools.map((tool) => [tool.id, tool.refusal ?? {}]));
      access.plans = new Map(answer.tools.map((tool) => [tool.id, Array.isArray(tool.plans) ? tool.plans : []]));
      access.tools = answer.tools;
      return access;
    })
    .catch(() => null);
  return accessAnswer;
}

// Whether `access` lets the person write `field` (D-121); without an answer,
// yes - the server decides.
export function mayWriteField(access, field) {
  return access?.fields?.[field]?.write !== false;
}

// Why not, in words: the field's refusal, as the server would say it.
export function fieldRefusalText(access, field) {
  const why = access?.fields?.[field]?.why ?? null;
  if (['shopify_products', 'shopify_prices', 'shopify_inventory', 'shopify_unprobed'].includes(why)) return t(`errors.${why}`);
  return why ? t('errors.forbidden') : null;
}

// The day a tool leaves, in the admin's language - a day of UTC, as written
// in the registry (YYYY-MM-DD).
export function exitDayText(day, locale = adminLocale()) {
  const at = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(at) ? new Date(at).toLocaleDateString(locale, {timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric'}) : String(day ?? '?');
}

// The yellow plate of a tool that leaves the lab, or retires (stage 8, step
// 4; foundations §1.5 item3, 5): its notice, and the day, and for a lab's
// tool the plans it goes to - from GET /api/tools (`labNotice`). Null for a
// tool without one. The Lab section of Access draws it; an extension's own
// page of a lab's tool does the same (HOOKS_AND_EXTENSIONS). Text only.
export function labNotice(tool, {locale = adminLocale(), doc = globalThis.document} = {}) {
  const notice = tool?.labNotice;
  if (!notice || !doc) return null;
  const plate = doc.createElement('div');
  plate.className = 'sbe-lab-notice';
  const words = doc.createElement('p');
  words.textContent = String(notice.notice ?? '');
  const when = doc.createElement('p');
  when.className = 'sbe-lab-notice-when';
  const day = exitDayText(notice.exitsAt, locale);
  const plans = Array.isArray(notice.toPlans) ? notice.toPlans.map(planName) : [];
  when.textContent = tool.stage === 'retiring'
    ? t('lab.retires_on', day)
    : (plans.length > 0 ? t('lab.leaves_on_plans', day, plans.join(', ')) : t('lab.leaves_on', day));
  plate.append(words, when);
  return plate;
}

// Whether `access` lets the person use `toolId` at `level`; 'catalog.*' - any
// tool of the catalogue. Without an answer, yes: see toolAccess.
export function may(access, toolId, level = 'read') {
  if (!access) return true;
  // '*' - everything at once: the owner, or the main checkbox in force.
  if (toolId === '*') return access.all === true;
  if (toolId === 'catalog.*') return [...access].some(([id, levels]) => id.startsWith('catalog.') && levels?.[level] === true);
  return access.get(toolId)?.[level] === true;
}

// How a person is shown (D-115 item1): the name Shopify gave, else the
// address, kept only when verified, else "User #id"; the test subject of
// development as such (D-117 item2). `label` - the server's {kind, text};
// `id` - when it has none. Always text: it goes to textContent (D-057).
export function personText(label, id = null) {
  if ((label?.kind === 'name' || label?.kind === 'email') && label.text) {
    // Two people by one name: the address or "User #id" beside it (the
    // message of 07.10, 11:35).
    return label.also ? `${label.text} (${personText(label.also, id)})` : String(label.text);
  }
  if (label?.kind === 'test' && label.text) return t('people.test', String(label.text));
  // A string, never a number: "User #1,234" would be a wrong id (I-126).
  const shown = String(label?.text || id || '?');
  return t('people.user', shown);
}

async function idToken() {
  // Outside the Shopify admin - a developer opening the page directly - there
  // is no App Bridge and no token. Let the request go out unauthenticated and
  // get an honest 401, rather than throwing something obscure here.
  if (typeof globalThis.shopify?.idToken !== 'function') return null;
  return globalThis.shopify.idToken();
}

// The client's version (stage 9, step 6): every /api answer names the version
// of the client the server has (src/http/client-version.js). A page loaded
// with another one runs modules older than the server it talks to: it is
// told, once, to reload. Without either version - nothing.
export const VERSION_HEADER = 'X-SBE-Client-Version';
let outdatedShown = false;

export function noteClientVersion(served, {doc = globalThis.document} = {}) {
  const mine = globalThis.SBE?.clientVersion;
  if (!served || !mine || served === mine || outdatedShown) return false;
  outdatedShown = true;
  if (!doc?.body) return true;
  const plate = doc.createElement('div');
  plate.className = 'sbe-update-plate';
  plate.setAttribute('role', 'status');
  const words = doc.createElement('span');
  words.textContent = t('app.update.text');
  const reload = doc.createElement('button');
  reload.type = 'button';
  reload.className = 'sbe-primary';
  reload.textContent = t('app.update.reload');
  reload.addEventListener('click', () => globalThis.location?.reload());
  plate.append(words, reload);
  doc.body.prepend(plate);
  return true;
}

async function request(method, path, body) {
  const token = await idToken();

  const headers = {Accept: 'application/json'};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const response = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  noteClientVersion(response.headers?.get?.(VERSION_HEADER));

  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = {raw: text};
    }
  }

  if (!response.ok) {
    throw new ApiError(response.status, payload?.error ?? 'unknown', payload);
  }

  return payload;
}

export const api = {
  get: (path) => request('GET', path),
  post: (path, body) => request('POST', path, body ?? {}),
  put: (path, body) => request('PUT', path, body ?? {}),
  del: (path) => request('DELETE', path),
};

export default api;
