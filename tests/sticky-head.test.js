// The header of the products table stays in sight while the page scrolls
// (Rostislav, 06.10 13:03; public/app/sticky-head.js): where it starts to
// follow the page and how far it goes, the animation started anew when that
// changes, wide screens only, and the same place set by hand where the
// browser has no scroll-driven animations. The browser's own part - the
// header under the bar, the columns over the rows - is the live check's
// (scripts/ui-check/steps-sticky-head.js).

import test from 'node:test';
import assert from 'node:assert/strict';

import {headPlacement, headShift, stickHead, STICKY_CLASS, STICKY_MEDIA} from '../public/app/sticky-head.js';

function fakeTable({top = 280, headHeight = 40, innerHeight = 3889, footHeight = 0} = {}) {
  const classes = new Set();
  const log = [];
  const props = new Map();
  let head = {offsetTop: 0, offsetHeight: headHeight, style: {transform: ''}};
  const foot = {offsetHeight: footHeight};
  const listeners = {};
  const doc = {
    body: {},
    addEventListener: (type, fn) => { listeners[type] = fn; },
    removeEventListener: (type) => { delete listeners[type]; },
  };
  const table = {
    isConnected: true,
    ownerDocument: doc,
    clientTop: 0,
    clientHeight: innerHeight,
    top,
    getBoundingClientRect() { return {top: this.top}; },
    querySelector: (selector) => (selector === 'data-table-head' ? head : (selector === 'data-table-foot' ? foot : null)),
    classList: {
      add: (name) => { classes.add(name); log.push(`+${name}`); },
      remove: (name) => { if (classes.has(name)) log.push(`-${name}`); classes.delete(name); },
      contains: (name) => classes.has(name),
    },
    style: {setProperty: (name, value) => props.set(name, value)},
  };
  return {
    table, classes, log, props, listeners,
    get head() { return head; },
    newHead() { head = {offsetTop: 0, offsetHeight: headHeight, style: {transform: ''}}; return head; },
  };
}

function fakeWindow({wide = true, timeline = true} = {}) {
  const listeners = {};
  const frames = [];
  const media = {
    matches: wide,
    query: null,
    addEventListener: (type, fn) => { media.onchange = fn; },
    removeEventListener: () => { media.onchange = null; },
  };
  return {
    scrollY: 0,
    matchMedia: (query) => { media.query = query; return media; },
    media,
    CSS: {supports: (condition) => timeline && condition === 'animation-timeline: scroll()'},
    getComputedStyle: () => ({animationName: 'sbe-head-stick'}),
    requestAnimationFrame: (fn) => frames.push(fn),
    cancelAnimationFrame() {},
    flush() { while (frames.length > 0) frames.shift()(); },
    addEventListener: (type, fn) => { listeners[type] = fn; },
    removeEventListener: (type) => { delete listeners[type]; },
    listeners,
  };
}

const bar = (height = 91) => ({hidden: false, offsetHeight: height});

test('where the header follows the page: from the table\'s top less the bar, in the page\'s own offsets; as far as the rows go', () => {
  const at0 = headPlacement({scrollY: 0, tableTop: 280, headOffset: 0, headHeight: 40, tableInnerHeight: 3889, barHeight: 91});
  assert.deepEqual(at0, {start: 189, travel: 3849, end: 4038});
  // The same table seen 400 px further down: the same place in the page.
  assert.deepEqual(headPlacement({scrollY: 400, tableTop: -120, headOffset: 0, headHeight: 40, tableInnerHeight: 3889, barHeight: 91}), at0);
  // The repeated header under the rows stops it above them; no bar - the very top.
  assert.equal(headPlacement({scrollY: 0, tableTop: 280, headOffset: 0, headHeight: 40, tableInnerHeight: 3889, footHeight: 40, barHeight: 91}).travel, 3809);
  assert.equal(headPlacement({scrollY: 0, tableTop: 280, headOffset: 0, headHeight: 40, tableInnerHeight: 3889}).start, 280);
  // A table no taller than its header: nowhere to go.
  assert.equal(headPlacement({scrollY: 0, tableTop: 280, headOffset: 0, headHeight: 40, tableInnerHeight: 30, barHeight: 91}).travel, 0);

  const placement = {start: 189, travel: 3809, end: 3998};
  assert.deepEqual([0, 189, 400, 3998, 9000].map((y) => headShift(placement, y)), [0, 0, 211, 3809, 3809]);
  assert.equal(headShift(null, 400), 0);
  assert.equal(headShift({start: 189, travel: 0, end: 189}, 400), 0);
});

test('a wide screen: the class and the three values for the stylesheet; nothing set by hand where the browser animates it', () => {
  const t = fakeTable();
  const win = fakeWindow();
  const sticky = stickHead(t.table, {bar: bar(), win});
  assert.equal(win.media.query, STICKY_MEDIA);
  assert.equal(t.classes.has(STICKY_CLASS), true);
  assert.deepEqual(Object.fromEntries(t.props), {'--sbe-head-start': '189px', '--sbe-head-end': '4038px', '--sbe-head-travel': '3849px'});
  assert.deepEqual(sticky.placement, {start: 189, travel: 3849, end: 4038});
  assert.equal('scroll' in win.listeners, false, 'the browser moves it with the scroll');
  assert.equal(t.head.style.transform, '');
  assert.equal(typeof t.listeners['data-table-drawn'], 'function', 'measured again when the table is drawn');
});

test('new values start the animation anew - a running one keeps those it started with (06.10: 37 px under the bar after 10 rows became 50)', () => {
  const t = fakeTable();
  const win = fakeWindow();
  const sticky = stickHead(t.table, {bar: bar(), win});
  assert.deepEqual(t.log, ['+sbe-head-sticky']);
  sticky.update();
  assert.deepEqual(t.log, ['+sbe-head-sticky'], 'the same place: the running animation stays');

  // 37 px more above the table: off, the new values, on again.
  t.table.top = 317;
  sticky.update();
  assert.deepEqual(t.log, ['+sbe-head-sticky', '-sbe-head-sticky', '+sbe-head-sticky']);
  assert.equal(t.props.get('--sbe-head-start'), '226px');

  // The table drawn again: a new header, its animation started anew too.
  t.newHead();
  t.listeners['data-table-drawn']();
  assert.deepEqual(t.log.slice(3), ['-sbe-head-sticky', '+sbe-head-sticky']);
});

test('a narrow screen - a phone\'s cards - has none of it; turning the screen sets it on and off', () => {
  const t = fakeTable();
  const win = fakeWindow({wide: false});
  stickHead(t.table, {bar: bar(), win});
  assert.equal(t.classes.has(STICKY_CLASS), false);
  assert.equal(t.props.size, 0);
  win.media.matches = true;
  win.media.onchange();
  assert.equal(t.classes.has(STICKY_CLASS), true);
  win.media.matches = false;
  win.media.onchange();
  assert.equal(t.classes.has(STICKY_CLASS), false);
});

test('without scroll-driven animations the header is put in place by hand on each scroll; a hidden bar is no bar; stop takes it all back', () => {
  const t = fakeTable({footHeight: 40});
  const win = fakeWindow({timeline: false});
  const hidden = {hidden: true, offsetHeight: 91};
  const sticky = stickHead(t.table, {bar: hidden, win});
  assert.equal(sticky.placement.start, 280, 'no bar: the header goes to the very top');
  assert.equal(typeof win.listeners.scroll, 'function');

  win.scrollY = 100;
  win.listeners.scroll();
  win.flush();
  assert.equal(t.head.style.transform, '', 'not yet at the top');
  win.scrollY = 1000;
  win.listeners.scroll();
  win.listeners.scroll();
  win.flush();
  assert.equal(t.head.style.transform, 'translateY(720px)');
  win.scrollY = 99999;
  win.listeners.scroll();
  win.flush();
  assert.equal(t.head.style.transform, 'translateY(3809px)', 'never past the end of the rows');

  sticky.stop();
  assert.equal(t.classes.has(STICKY_CLASS), false);
  assert.equal(t.head.style.transform, '');
  assert.equal('scroll' in win.listeners, false);
  assert.equal('data-table-drawn' in t.listeners, false);
});

test('no window or no matchMedia - the tests\' fake DOM, an old browser: nothing is done', () => {
  const t = fakeTable();
  const none = stickHead(t.table, {win: null});
  none.update();
  none.stop();
  assert.equal(none.placement, null);
  assert.equal(t.classes.size, 0);
  assert.equal(stickHead(t.table, {win: {}}).placement, null);
});
