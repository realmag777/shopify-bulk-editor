// A small stand-in for the browser DOM: enough to run the UI library in
// public/ui (the donor's table and sidebar) under node:test.
//
// What it is for. The table and the sidebar write shop data - product titles,
// vendors, SKUs - into the page. D-055 item 4 requires that data to land as
// text. This DOM parses markup the way a browser would for the simple cases the
// tests need: a string written with innerHTML, or parsed with DOMParser, turns
// <img src=x onerror=...> into an IMG element. So a test can tell "the title
// became an element" from "the title stayed text" by looking at the tree.
//
// What it is not. It runs no scripts and loads no images, so it cannot show
// that nothing fired in a browser. That proof is the live check with a real
// product (D-056); these tests guard against a regression in between.
//
// The API surface is the standard DOM one, by name, and only as much of it as
// the UI library touches. A method the library calls and this file lacks
// throws, which is the signal to add it here - with the real name and meaning.

const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr',
]);
const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'title']);

const ENTITIES = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' '};

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[name.toLowerCase()] ?? match;
  });
}

function escapeText(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/ /g, '&nbsp;');
}

function kebab(camel) {
  return camel.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

// What children and querySelectorAll give in a browser: an HTMLCollection or
// a NodeList - indexable and iterable, forEach on a NodeList only, and none of
// the array methods. Code that calls .map or .some on them fails here as it
// would in the browser.
function listOf(items, {forEach = false} = {}) {
  const list = Object.create(null);
  items.forEach((item, index) => {
    list[index] = item;
  });
  Object.defineProperty(list, 'length', {value: items.length});
  Object.defineProperty(list, 'item', {value: (index) => items[index] ?? null});
  Object.defineProperty(list, Symbol.iterator, {value: () => items[Symbol.iterator]()});
  if (forEach) {
    Object.defineProperty(list, 'forEach', {value: (callback, thisArg) => items.forEach((item, index) => callback.call(thisArg, item, index, list))});
  }
  return Object.freeze(list);
}

function camel(kebabName) {
  return kebabName.replace(/-([a-z])/g, (m, c) => c.toUpperCase());
}

// ─── Nodes ────────────────────────────────────────────────────────────────────

export class FakeNode extends EventTarget {
  constructor(ownerDocument) {
    super();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
  }

  get firstChild() {
    return this.childNodes[0] ?? null;
  }

  get children() {
    return listOf(this.childNodes.filter((node) => node instanceof FakeElement));
  }

  get textContent() {
    return this.childNodes.map((node) => node.textContent).join('');
  }

  set textContent(value) {
    this.#detachChildren();
    const text = value === null || value === undefined ? '' : String(value);
    if (text !== '') this.#insert(new FakeText(this.ownerDocument, text), null);
  }

  appendChild(node) {
    this.#insert(node, null);
    return node;
  }

  append(...nodes) {
    for (const node of nodes) this.#insert(this.#asNode(node), null);
  }

  prepend(...nodes) {
    const first = this.firstChild;
    for (const node of nodes) this.#insert(this.#asNode(node), first);
  }

  insertBefore(node, reference) {
    this.#insert(node, reference);
    return node;
  }

  removeChild(node) {
    const index = this.childNodes.indexOf(node);
    if (index === -1) throw new Error('removeChild: not a child of this node');
    this.childNodes.splice(index, 1);
    node.parentNode = null;
    return node;
  }

  remove() {
    this.parentNode?.removeChild(this);
  }

  before(...nodes) {
    if (!this.parentNode) return;
    for (const node of nodes) this.parentNode.#insert(this.#asNode(node), this);
  }

  after(...nodes) {
    if (!this.parentNode) return;
    const siblings = this.parentNode.childNodes;
    let reference = siblings[siblings.indexOf(this) + 1] ?? null;
    for (const node of nodes) {
      this.parentNode.#insert(this.#asNode(node), reference);
      reference = siblings[siblings.indexOf(node) + 1] ?? null;
    }
  }

  contains(node) {
    for (let current = node; current; current = current.parentNode) {
      if (current === this) return true;
    }
    return false;
  }

  #asNode(node) {
    return node instanceof FakeNode ? node : new FakeText(this.ownerDocument, String(node));
  }

  #detachChildren() {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
  }

  // A document fragment hands over its children, as in the DOM.
  #insert(node, reference) {
    if (!(node instanceof FakeNode)) throw new TypeError('Only nodes can be inserted');
    if (node instanceof FakeFragment) {
      for (const child of [...node.childNodes]) this.#insert(child, reference);
      return;
    }
    node.parentNode?.removeChild(node);
    const index = reference === null ? -1 : this.childNodes.indexOf(reference);
    if (index === -1) this.childNodes.push(node);
    else this.childNodes.splice(index, 0, node);
    node.parentNode = this;
  }
}

export class FakeText extends FakeNode {
  constructor(ownerDocument, data) {
    super(ownerDocument);
    this.data = data;
  }

  get nodeValue() {
    return this.data;
  }

  get textContent() {
    return this.data;
  }

  set textContent(value) {
    this.data = String(value ?? '');
  }
}

export class FakeElement extends FakeNode {
  #attributes = new Map();
  #style = null;
  #value = undefined;

  constructor(ownerDocument, tagName) {
    super(ownerDocument);
    this.localName = tagName.toLowerCase();
    this.tagName = this.localName.toUpperCase();
    this.dataset = new Proxy({}, {
      get: (target, prop) => (typeof prop === 'string' ? this.getAttribute(`data-${kebab(prop)}`) ?? undefined : undefined),
      set: (target, prop, value) => {
        this.setAttribute(`data-${kebab(prop)}`, value);
        return true;
      },
      deleteProperty: (target, prop) => {
        this.removeAttribute(`data-${kebab(prop)}`);
        return true;
      },
      has: (target, prop) => this.hasAttribute(`data-${kebab(String(prop))}`),
      ownKeys: () => [...this.#attributes.keys()].filter((name) => name.startsWith('data-')).map((name) => camel(name.slice(5))),
      getOwnPropertyDescriptor: (target, prop) => (
        this.hasAttribute(`data-${kebab(String(prop))}`)
          ? {enumerable: true, configurable: true, value: this.getAttribute(`data-${kebab(String(prop))}`)}
          : undefined
      ),
    });
  }

  // Attributes

  setAttribute(name, value) {
    this.#attributes.set(String(name).toLowerCase(), String(value));
  }

  getAttribute(name) {
    return this.#attributes.get(String(name).toLowerCase()) ?? null;
  }

  hasAttribute(name) {
    return this.#attributes.has(String(name).toLowerCase());
  }

  removeAttribute(name) {
    this.#attributes.delete(String(name).toLowerCase());
  }

  get attributes() {
    return [...this.#attributes].map(([name, value]) => ({name, value}));
  }

  get id() {
    return this.getAttribute('id') ?? '';
  }

  set id(value) {
    this.setAttribute('id', value);
  }

  get className() {
    return this.getAttribute('class') ?? '';
  }

  set className(value) {
    this.setAttribute('class', value);
  }

  get classList() {
    const element = this;
    const read = () => element.className.split(/\s+/).filter(Boolean);
    const write = (list) => element.setAttribute('class', list.join(' '));
    return {
      add: (...names) => write([...new Set([...read(), ...names])]),
      remove: (...names) => write(read().filter((name) => !names.includes(name))),
      contains: (name) => read().includes(name),
      toggle: (name, force) => {
        const has = read().includes(name);
        const want = force === undefined ? !has : Boolean(force);
        if (want && !has) write([...read(), name]);
        if (!want && has) write(read().filter((item) => item !== name));
        return want;
      },
      get length() {
        return read().length;
      },
    };
  }

  // A CSSStyleDeclaration in miniature: custom properties through
  // setProperty, ordinary ones as plain fields, style[0] as the first name.
  get style() {
    if (!this.#style) {
      const values = new Map();
      const declaration = {
        setProperty: (name, value) => values.set(name, String(value)),
        getPropertyValue: (name) => values.get(name) ?? '',
        removeProperty: (name) => {
          const old = values.get(name) ?? '';
          values.delete(name);
          return old;
        },
      };
      this.#style = new Proxy(declaration, {
        get: (target, prop) => {
          if (prop in target) return target[prop];
          if (typeof prop === 'string' && /^\d+$/.test(prop)) return [...values.keys()][Number(prop)];
          if (typeof prop === 'string') return values.get(kebab(prop)) ?? '';
          return undefined;
        },
        set: (target, prop, value) => {
          values.set(kebab(String(prop)), String(value));
          return true;
        },
      });
    }
    return this.#style;
  }

  // Markup

  get innerHTML() {
    return this.childNodes.map(serialize).join('');
  }

  // Parsed, not stored: markup written here becomes elements, which is what
  // the tests look for. Inside a textarea, title, script or style a browser
  // makes no elements: the string is text, and in a textarea or title its
  // character references are decoded.
  set innerHTML(value) {
    const html = String(value ?? '');
    this.ownerDocument.htmlWrites.push({element: this, value: html});
    if (RAW_TEXT_ELEMENTS.has(this.localName)) {
      this.textContent = this.localName === 'textarea' || this.localName === 'title' ? decodeEntities(html) : html;
      return;
    }
    this.textContent = '';
    for (const node of parseFragment(this.ownerDocument, html)) this.appendChild(node);
  }

  // Selectors: tag, #id, .class and descendant combinations of them.

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector) {
    const steps = selector.trim().split(/\s+/).map(parseCompound);
    const found = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (matchesChain(child, steps)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return listOf(found, {forEach: true});
  }

  matches(selector) {
    return matchesChain(this, selector.trim().split(/\s+/).map(parseCompound));
  }

  closest(selector) {
    for (let node = this; node instanceof FakeElement; node = node.parentNode) {
      if (node.matches(selector)) return node;
    }
    return null;
  }

  getElementsByTagName(tag) {
    return this.querySelectorAll(tag);
  }

  click() {
    this.dispatchEvent(new Event('click', {cancelable: true}));
  }

  // Form controls. Until a value is set, a textarea's value is its text - so
  // markup written into it shows up there with character references decoded -
  // an option's is its value attribute or its text, an input's its attribute.
  get value() {
    if (this.#value !== undefined) return this.#value;
    if (this.localName === 'textarea') return this.textContent;
    if (this.localName === 'option') return this.getAttribute('value') ?? this.textContent;
    return this.getAttribute('value') ?? '';
  }

  set value(value) {
    this.#value = value === null ? '' : String(value);
  }

  focus() {}

  blur() {}

  select() {}

  // The plugin's cell puts the caret at the end of the text it opens.
  setSelectionRange() {}

  // Close enough for these tests: the text, without layout.
  get innerText() {
    return this.textContent;
  }

  set innerText(value) {
    this.textContent = value;
  }
}

export class FakeFragment extends FakeNode {
  querySelector(selector) {
    return FakeElement.prototype.querySelector.call(this, selector);
  }

  querySelectorAll(selector) {
    return FakeElement.prototype.querySelectorAll.call(this, selector);
  }
}

function serialize(node) {
  if (node instanceof FakeText) return escapeText(node.data);
  const attributes = node.attributes.map(({name, value}) => ` ${name}="${value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`).join('');
  if (VOID_ELEMENTS.has(node.localName)) return `<${node.localName}${attributes}>`;
  return `<${node.localName}${attributes}>${node.childNodes.map(serialize).join('')}</${node.localName}>`;
}

// A compound selector: tag, #id, .class, [attr] and [attr="value"]. Anything
// else in it is refused rather than ignored - a selector that matched more
// than it says would make a test pass for the wrong reason.
function parseCompound(text) {
  const ATTRIBUTE_PART = /\[([\w-]+)(?:="([^"]*)")?\]/g;
  const attributes = [...text.matchAll(ATTRIBUTE_PART)].map((m) => ({name: m[1], value: m[2] ?? null}));
  // Tag, id and classes are read with the [...] parts taken out, so a dot or a
  // hash inside an attribute value is not mistaken for either.
  const plain = text.replace(ATTRIBUTE_PART, '');

  const rest = plain.replace(/^[a-z][\w-]*/i, '').replace(/#[\w-]+/g, '').replace(/\.[\w-]+/g, '');
  if (rest !== '') throw new Error(`fake DOM: selector part not supported: ${text}`);

  const tag = plain.match(/^[a-z][\w-]*/i)?.[0]?.toLowerCase() ?? null;
  const id = plain.match(/#([\w-]+)/)?.[1] ?? null;
  const classes = [...plain.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
  return {tag, id, classes, attributes};
}

function matchesCompound(element, {tag, id, classes, attributes}) {
  if (tag && element.localName !== tag) return false;
  if (id && element.id !== id) return false;
  if (!classes.every((name) => element.classList.contains(name))) return false;
  return attributes.every(({name, value}) =>
    value === null ? element.hasAttribute(name) : element.getAttribute(name) === value
  );
}

// The last step matches the element itself, earlier steps match its ancestors
// in order. As in the DOM, ancestors may lie outside the element the search
// started from; only the results are limited to its descendants.
function matchesChain(element, steps) {
  if (!matchesCompound(element, steps[steps.length - 1])) return false;
  let index = steps.length - 2;
  for (let node = element.parentNode; node && index >= 0; node = node.parentNode) {
    if (node instanceof FakeElement && matchesCompound(node, steps[index])) index -= 1;
  }
  return index < 0;
}

// ─── A small HTML parser ──────────────────────────────────────────────────────
//
// Tags with quoted or bare attribute values, void elements, text with
// entities, raw-text elements, comments. Enough for templates and for the
// markup a test feeds in; not a full HTML5 tree builder.

const TOKEN = /<!--[\s\S]*?-->|<\/\s*([a-z][\w-]*)\s*>|<([a-z][\w-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+|<)/gi;
const ATTRIBUTE = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

export function parseFragment(document, html) {
  const root = new FakeFragment(document);
  const stack = [root];
  const top = () => stack[stack.length - 1];

  let rawTextTag = null;
  let rawText = '';

  for (const match of html.matchAll(TOKEN)) {
    const [whole, closeTag, openTag, attributeText, selfClosing, text] = match;

    if (rawTextTag) {
      if (closeTag && closeTag.toLowerCase() === rawTextTag) {
        if (rawText) top().appendChild(new FakeText(document, rawTextTag === 'textarea' || rawTextTag === 'title' ? decodeEntities(rawText) : rawText));
        stack.pop();
        rawTextTag = null;
        rawText = '';
      } else {
        rawText += whole;
      }
      continue;
    }

    if (whole.startsWith('<!--')) continue;

    if (closeTag) {
      const name = closeTag.toLowerCase();
      const index = stack.findLastIndex((node) => node.localName === name);
      if (index > 0) stack.length = index;
      continue;
    }

    if (openTag) {
      const element = new FakeElement(document, openTag);
      for (const [, name, double, single, bare] of (attributeText ?? '').matchAll(ATTRIBUTE)) {
        element.setAttribute(name, decodeEntities(double ?? single ?? bare ?? ''));
      }
      top().appendChild(element);
      if (!VOID_ELEMENTS.has(element.localName) && !selfClosing) {
        stack.push(element);
        if (RAW_TEXT_ELEMENTS.has(element.localName)) rawTextTag = element.localName;
      }
      continue;
    }

    if (text !== undefined) top().appendChild(new FakeText(document, decodeEntities(text)));
  }

  return [...root.childNodes];
}

// ─── Document and installation ────────────────────────────────────────────────

export class FakeDocument extends EventTarget {
  constructor() {
    super();
    // Every innerHTML assignment, in order: {element, value}.
    this.htmlWrites = [];
    // Every string handed to DOMParser.parseFromString, in order.
    this.parsedHtml = [];
    this.documentElement = new FakeElement(this, 'html');
    this.body = new FakeElement(this, 'body');
    this.documentElement.appendChild(this.body);
  }

  createElement(tagName) {
    return new FakeElement(this, tagName);
  }

  createTextNode(data) {
    return new FakeText(this, String(data));
  }

  createDocumentFragment() {
    return new FakeFragment(this);
  }

  querySelector(selector) {
    return this.documentElement.querySelector(selector);
  }

  querySelectorAll(selector) {
    return this.documentElement.querySelectorAll(selector);
  }

  getElementById(id) {
    return this.documentElement.querySelectorAll(`#${id}`)[0] ?? null;
  }
}

// Puts the fake on globalThis - document, DOMParser, Node - and returns the
// document. The UI modules must be imported after this, with import(), since
// they reach for these globals when they run.
export function installFakeDom() {
  const document = new FakeDocument();

  class FakeDOMParser {
    parseFromString(html, type) {
      if (type !== 'text/html') throw new Error(`FakeDOMParser: unsupported type ${type}`);
      document.parsedHtml.push(html);
      // A parsed document of its own, as DOMParser gives, with the markup in its body.
      const parsed = new FakeDocument();
      for (const node of parseFragment(parsed, html)) parsed.body.appendChild(node);
      return parsed;
    }
  }

  globalThis.document = document;
  globalThis.DOMParser = FakeDOMParser;
  globalThis.Node = FakeNode;
  return document;
}
