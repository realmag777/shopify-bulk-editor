// Guard for the UI library transferred from the plugin (public/ui, stage 2
// step 2; SOURCES 2; the store guard of I-057 is the model).
//
// - Every script and stylesheet names its origin on the first line, and the
//   named donor file exists (when the donors are on this machine: they live
//   outside the project, D-035, and the Linux test container does not see them).
// - No WordPress is left in the code: admin-ajax, ajaxurl, nonces, the
//   plugin's globals, jQuery, wp.*. Comments are skipped - they may say what
//   was replaced.
// - No WordPress or WooCommerce admin rules and no Google Fonts are left in
//   the stylesheets (SOURCES 2.3, Q-028).
// - Every relative import, @import and url() points at a file that exists, so
//   a donor file that was not taken (ae/image.js, lib/ranger.js) cannot be
//   reached by accident.
// - Our client code - public/app and the extensions' ext/*/ui - passes
//   Helper.create_element nothing but markup written in the source: a string
//   content goes into innerHTML, so shop data must never travel that way
//   (D-057, CLAUDE.md).

import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI = path.join(ROOT, 'public', 'ui');
const APP = path.join(ROOT, 'public', 'app');
const EXT = path.join(ROOT, 'ext');
const DONORS = path.resolve(ROOT, '..', 'sbe-reference');

function filesUnder(dir) {
  return readdirSync(dir, {recursive: true, withFileTypes: true})
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/');
const uiFiles = filesUnder(UI);
const scripts = uiFiles.filter((file) => file.endsWith('.js'));
const styles = uiFiles.filter((file) => file.endsWith('.css'));

const withoutComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

// The fonts: fontello from the plugin; Nunito, latin and latin-ext, four
// weights each, from the npm package @fontsource/nunito with its licence text
// (D-057, D-058).
const FONT_FILE = /[\\/]fonts[\\/](fontello\.(eot|svg|ttf|woff)|nunito-latin(-ext)?-(300|400|600|700)-normal\.woff2|nunito-OFL\.txt)$/;

test('public/ui holds only scripts, stylesheets and the fonts', () => {
  const other = uiFiles.filter((file) => !/\.(js|css)$/.test(file) && !FONT_FILE.test(file));
  assert.deepEqual(other.map(rel), []);
  assert.ok(scripts.length > 0 && styles.length > 0);

  const woff2 = uiFiles.filter((file) => file.endsWith('.woff2'));
  assert.equal(woff2.length, 8);
  for (const file of woff2) assert.equal(readFileSync(file).subarray(0, 4).toString('latin1'), 'wOF2', rel(file));
  assert.match(readFileSync(path.join(UI, 'fonts', 'nunito-OFL.txt'), 'utf8'), /SIL Open Font License, Version 1\.1/);
});

test('every transferred file names its origin on the first line', () => {
  const problems = [];
  for (const file of [...scripts, ...styles]) {
    // CRLF too: with core.autocrlf a Windows checkout has it.
    const first = readFileSync(file, 'utf8').split(/\r?\n/)[0];
    const match = file.endsWith('.js')
      ? first.match(/^\/\/ Origin: sbe-reference\/(\S+) \((TAKE|ADAPT)\)$/)
      : first.match(/^\/\* Origin: sbe-reference\/(\S+) \((TAKE|ADAPT)\) \*\/$/);
    if (!match) {
      problems.push(`${rel(file)}: no Origin line`);
      continue;
    }
    if (existsSync(DONORS) && !existsSync(path.join(DONORS, match[1]))) {
      problems.push(`${rel(file)}: donor file ${match[1]} does not exist`);
    }
  }
  assert.deepEqual(problems, []);
});

test('no WordPress is left in the transferred scripts', () => {
  const WORDPRESS = /admin-ajax|ajaxurl|nonce|botoscope_lang|botoscope_url|botoscope_is_mobile|woof_|jQuery|\$\(|\bwp\./g;
  const problems = [];
  for (const file of scripts) {
    for (const [found] of withoutComments(readFileSync(file, 'utf8')).matchAll(WORDPRESS)) {
      problems.push(`${rel(file)}: ${found}`);
    }
  }
  assert.deepEqual(problems, []);
});

test('no WordPress or WooCommerce admin rules and no Google Fonts in the stylesheets', () => {
  const ADMIN = /#wpbody|#wpcontent|#wpfooter|#adminmenu|#wp-admin-bar|\.wp-|dashicons|select2|\bmce-|woocommerce|fonts\.googleapis|fonts\.gstatic/gi;
  const problems = [];
  for (const file of styles) {
    for (const [found] of withoutComments(readFileSync(file, 'utf8')).matchAll(ADMIN)) {
      problems.push(`${rel(file)}: ${found}`);
    }
  }
  assert.deepEqual(problems, []);
});

test('every relative import in public/ui and public/app points at a file that exists', () => {
  const IMPORT = /(?:^|\s)import\s+(?:[^'"`;]*?\s+from\s+)?['"](\.{1,2}\/[^'"]+)['"]|import\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/gm;
  const problems = [];
  for (const file of [...scripts, ...filesUnder(APP).filter((f) => f.endsWith('.js'))]) {
    for (const match of withoutComments(readFileSync(file, 'utf8')).matchAll(IMPORT)) {
      const target = path.resolve(path.dirname(file), match[1] ?? match[2]);
      if (!existsSync(target)) problems.push(`${rel(file)} imports ${match[1] ?? match[2]}`);
    }
  }
  assert.deepEqual(problems, []);
});

test('every @import and url() in the stylesheets points at a file that exists', () => {
  const REFERENCE = /@import\s+(?:url\()?\s*['"]([^'"]+)['"]|url\(\s*['"]?([^'")]*)['"]?\s*\)/g;
  const problems = [];
  for (const file of styles) {
    for (const match of withoutComments(readFileSync(file, 'utf8')).matchAll(REFERENCE)) {
      const reference = (match[1] ?? match[2]).trim();
      // url() with nothing in it sits in custom properties the donor never fills.
      if (reference === '' || reference.startsWith('data:')) continue;
      if (/^[a-z]+:/i.test(reference)) {
        problems.push(`${rel(file)}: outside reference ${reference}`);
        continue;
      }
      const target = path.resolve(path.dirname(file), reference.replace(/[?#].*$/, ''));
      if (!existsSync(target)) problems.push(`${rel(file)}: ${reference}`);
    }
  }
  assert.deepEqual(problems, []);
});

// ─── create_element gets written markup only (D-057) ──────────────────────────

// Index just past a string or template literal that starts at i. A template's
// ${...} parts are skipped with the braces, strings and templates inside them.
function skipLiteral(code, i) {
  const quote = code[i];
  let k = i + 1;
  while (k < code.length && code[k] !== quote) {
    if (code[k] === '\\') {
      k += 2;
      continue;
    }
    if (quote === '`' && code.startsWith('${', k)) {
      k = skipBalanced(code, k + 2, '}');
      continue;
    }
    k += 1;
  }
  return k + 1;
}

// Index just past the closer that balances what is open at i.
function skipBalanced(code, i, closer) {
  let k = i;
  let depth = 0;
  while (k < code.length) {
    const c = code[k];
    if (c === '"' || c === "'" || c === '`') {
      k = skipLiteral(code, k);
      continue;
    }
    if ('([{'.includes(c)) depth += 1;
    if (')]}'.includes(c)) {
      if (depth === 0 && c === closer) return k + 1;
      depth -= 1;
    }
    k += 1;
  }
  return k;
}

// The arguments of the call whose opening parenthesis ends just before start.
function callArguments(code, start) {
  const args = [];
  let from = start;
  let k = start;
  let depth = 0;
  while (k < code.length) {
    const c = code[k];
    if (c === '"' || c === "'" || c === '`') {
      k = skipLiteral(code, k);
      continue;
    }
    if ('([{'.includes(c)) depth += 1;
    if (')]}'.includes(c)) {
      if (depth === 0) break;
      depth -= 1;
    }
    if (c === ',' && depth === 0) {
      args.push(code.slice(from, k).trim());
      from = k + 1;
    }
    k += 1;
  }
  const last = code.slice(from, k).trim();
  if (last) args.push(last);
  return args;
}

const WRITTEN_MARKUP = [
  /^'(?:[^'\\\n]|\\.)*'$/s,
  /^"(?:[^"\\\n]|\\.)*"$/s,
  /^`(?:[^`\\$]|\\.|\$(?!\{))*`$/s,
];

// The third argument of every create_element(...) call that is not a string
// written in the source.
function createElementViolations(code) {
  const problems = [];
  for (const match of code.matchAll(/\bcreate_element\s*\(/g)) {
    const content = callArguments(code, match.index + match[0].length)[2];
    if (content !== undefined && !WRITTEN_MARKUP.some((pattern) => pattern.test(content))) problems.push(content);
  }
  return problems;
}

test('the create_element check tells markup written in the source from data', () => {
  assert.deepEqual(createElementViolations(
    "Helper.create_element('a', {href: '#'}, '<span class=\"icon-left-open\"></span>', {name: 'click', callback: () => go(a, [b, c])});"
  ), []);
  assert.deepEqual(createElementViolations(
    "create_element('div', {class: 'x'}); create_element('div', {}, ''); create_element('b', {}, `<i>written</i>`);"
  ), []);
  assert.deepEqual(createElementViolations("Helper.create_element('span', {}, row.title);"), ['row.title']);
  assert.deepEqual(createElementViolations('create_element(\'b\', {}, `<i>${name}</i>`);'), ['`<i>${name}</i>`']);
  assert.deepEqual(createElementViolations("create_element('b', {}, '<i>' + name + '</i>');"), ["'<i>' + name + '</i>'"]);
  assert.deepEqual(createElementViolations("create_element('b', {title: f(x, y)}, t('common.close'));"), ["t('common.close')"]);
});

test('our client code passes create_element only markup written in the source', () => {
  const extensionUi = existsSync(EXT)
    ? readdirSync(EXT, {withFileTypes: true})
      .filter((entry) => entry.isDirectory() && existsSync(path.join(EXT, entry.name, 'ui')))
      .flatMap((entry) => filesUnder(path.join(EXT, entry.name, 'ui')))
    : [];
  const ours = [...filesUnder(APP), ...extensionUi].filter((file) => file.endsWith('.js'));
  assert.ok(ours.length > 0);

  const problems = [];
  for (const file of ours) {
    for (const content of createElementViolations(withoutComments(readFileSync(file, 'utf8')))) {
      problems.push(`${rel(file)}: ${content}`);
    }
  }
  assert.deepEqual(problems, []);
});
