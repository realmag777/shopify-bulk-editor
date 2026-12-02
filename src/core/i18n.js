// Origin: sbe-reference/new-wolf-site/helpers.js -> _t() (ADAPT)
//
// The lookup-by-key idea is kept; everything around it that served a public
// multilingual site is not. No AsyncLocalStorage for the current locale, no
// getLocale(req), no URL prefixes, no per-locale data directories
// (SOURCES, section 3.2). One locale, `en`, loaded once.
//
// The same JSON is handed to the browser inside the page as window.SBE.lang,
// which is what replaces the plugin's botoscope_lang object (SOURCES 2.1).

import {readFileSync, existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LANGUAGES_DIR = path.join(HERE, '..', '..', 'languages');

export const DEFAULT_LOCALE = 'en';

let strings = null;

export function loadStrings(locale = DEFAULT_LOCALE, dir = LANGUAGES_DIR) {
  const file = path.join(dir, `${locale}.json`);
  if (!existsSync(file)) {
    throw new Error(`Language file not found: ${file}`);
  }
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function getStrings() {
  if (strings === null) strings = loadStrings();
  return strings;
}

// Extensions add their own strings under their slug, so ext keys cannot collide
// with core keys or with each other.
export function mergeStrings(slug, extStrings) {
  const all = getStrings();
  all[slug] = {...(all[slug] ?? {}), ...extStrings};
}

// Translate by key. A missing key returns the key itself rather than an empty
// string: a page showing "products.title" says what to go and add, while a
// blank space says nothing at all.
//
// Placeholders are {0}, {1}, ... positionally.
export function t(key, ...args) {
  const value = key.split('.').reduce((acc, part) => acc?.[part], getStrings());

  if (typeof value !== 'string') return key;
  if (args.length === 0) return value;

  return value.replace(/\{(\d+)\}/g, (match, index) => {
    const arg = args[Number(index)];
    return arg === undefined ? match : String(arg);
  });
}

// Tests only.
export function resetStrings() {
  strings = null;
}
