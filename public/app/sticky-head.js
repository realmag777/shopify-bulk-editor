// The header of the products table stays in sight while the page scrolls
// (Rostislav, 06.10 13:03): under the bar of the running operations, for as
// long as the table goes on. Wide screens only - a phone shows the rows as
// cards (mobile.css).
//
// position: sticky cannot do it: the table scrolls sideways itself, with the
// checkboxes stuck on the left (D-096), so the header would stick to the
// table, not to the page. Instead the header is moved down by a scroll-driven
// animation on the page's own scroll (products.css): the browser moves it
// together with the scroll, no lag behind it. This module only measures where
// the header starts to follow the page and how far it may go - again when the
// table is drawn, the window is resized or the bar changes - and hands that
// to the stylesheet as --sbe-head-start, --sbe-head-end, --sbe-head-travel.
// Where the browser has no scroll-driven animations, the same place is set on
// each scroll instead.

export const STICKY_MEDIA = '(min-width: 769px)';
export const STICKY_CLASS = 'sbe-head-sticky';

// Where the header follows the page, in the page's own scroll offsets: from
// `start` it goes down with the page, `travel` pixels at most - then the end
// of the table takes it away. The header's own box, not its picture: a
// transform it has already got changes nothing here.
// - tableTop - the top of the table's inner box, in the window, now;
// - headOffset - the header's offset in the table, headHeight - its height;
// - tableInnerHeight - the table's height without its horizontal scrollbar;
// - footHeight - the repeated header under the rows, 0 when hidden;
// - barHeight - the bar of the operations, stuck to the top; 0 when hidden.
export function headPlacement({scrollY, tableTop, headOffset, headHeight, tableInnerHeight, footHeight = 0, barHeight = 0}) {
  const start = scrollY + tableTop + headOffset - barHeight;
  const travel = Math.max(0, tableInnerHeight - headOffset - headHeight - footHeight);
  return {start, travel, end: start + travel};
}

// How far down the header goes at a scroll offset: none before `start`, then
// with the page, never past `travel`.
export function headShift(placement, scrollY) {
  if (!placement || placement.travel <= 0) return 0;
  return Math.min(Math.max(scrollY - placement.start, 0), placement.travel);
}

const px = (value) => `${Math.round(value * 100) / 100}px`;

// `table` - the data-table element; `bar` - #sbe-operations-bar. `win` - the
// window; without one, or without matchMedia, nothing is done.
export function stickHead(table, {bar = null, win = globalThis.window ?? null} = {}) {
  const wide = typeof win?.matchMedia === 'function' ? win.matchMedia(STICKY_MEDIA) : null;
  if (!table || !wide) return {update() {}, stop() {}, get placement() { return null; }};
  const timeline = win.CSS?.supports?.('animation-timeline: scroll()') === true;
  const doc = table.ownerDocument;
  let placement = null;
  // What the running animation was started with, and on which header.
  let applied = null;
  let frame = 0;

  const head = () => table.querySelector('data-table-head');

  function measure() {
    const h = head();
    if (!h || !wide.matches || !table.isConnected) return null;
    const foot = table.querySelector('data-table-foot');
    return headPlacement({
      scrollY: win.scrollY,
      tableTop: table.getBoundingClientRect().top + table.clientTop,
      headOffset: h.offsetTop,
      headHeight: h.offsetHeight,
      tableInnerHeight: table.clientHeight,
      footHeight: foot ? foot.offsetHeight : 0,
      barHeight: bar && !bar.hidden ? bar.offsetHeight : 0,
    });
  }

  // Without scroll-driven animations: the header put in place by hand.
  function follow() {
    const h = head();
    if (!h) return;
    const shift = headShift(placement, win.scrollY);
    h.style.transform = shift > 0 ? `translateY(${px(shift)})` : '';
  }

  function update() {
    placement = measure();
    const h = head();
    if (placement === null || placement.travel <= 0) {
      table.classList.remove(STICKY_CLASS);
      applied = null;
    } else if (!applied || applied.head !== h || applied.start !== placement.start || applied.travel !== placement.travel) {
      // A running scroll-driven animation keeps the range and the keyframes
      // it started with - Chrome does not take new values of the custom
      // properties into it (06.10: after 10 rows became 50 the header stood
      // 37 px too high, under the bar). So it is started anew: the class off,
      // the style read, the values set, the class back - in one task, so
      // nothing is painted in between.
      table.classList.remove(STICKY_CLASS);
      if (h) win.getComputedStyle?.(h).animationName;
      table.style.setProperty('--sbe-head-start', px(placement.start));
      table.style.setProperty('--sbe-head-end', px(placement.end));
      table.style.setProperty('--sbe-head-travel', px(placement.travel));
      table.classList.add(STICKY_CLASS);
      applied = {head: h, start: placement.start, travel: placement.travel};
    }
    if (!timeline) follow();
  }

  const onScroll = () => {
    if (frame) return;
    frame = win.requestAnimationFrame(() => {
      frame = 0;
      follow();
    });
  };
  const onDrawn = () => update();

  // The table's height, the bar's, and everything above the table move the
  // header's start: the body grows with any of them.
  const observer = typeof win.ResizeObserver === 'function' ? new win.ResizeObserver(() => update()) : null;
  for (const element of [table, bar, doc?.body]) if (element && observer) observer.observe(element);
  wide.addEventListener?.('change', update);
  doc?.addEventListener?.('data-table-drawn', onDrawn);
  if (!timeline) win.addEventListener?.('scroll', onScroll, {passive: true});
  update();

  return {
    update,
    stop() {
      observer?.disconnect();
      wide.removeEventListener?.('change', update);
      doc?.removeEventListener?.('data-table-drawn', onDrawn);
      win.removeEventListener?.('scroll', onScroll);
      if (frame) win.cancelAnimationFrame?.(frame);
      table.classList.remove(STICKY_CLASS);
      applied = null;
      const h = head();
      if (h) h.style.transform = '';
    },
    get placement() { return placement; },
  };
}
