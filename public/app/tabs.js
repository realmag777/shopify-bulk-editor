// Origin: sbe-reference/botoscope/assets/js/tabs.js (REWRITE)
//
// The plugin's tabs, without jQuery (SOURCES 2.2). The markup and the class
// names are the plugin's, so base.css and theme.css style them as they are:
//
//   <div class="botoscope-tabs">
//     <nav><ul>
//       <li><a href="#tab-products">Products</a></li> ...
//     </ul></nav>
//     <div class="content-wrap">
//       <section id="tab-products"> ... </section> ...
//     </div>
//   </div>
//
// A link in the nav whose href is #<id of one of the sections> shows that
// section: its li gets tab-current, the section gets content-current, and the
// siblings lose them. Then the container announces the switch with a
// tab_switched event (detail: {id}), as the plugin did for the tab it opened.
//
// Where this differs from the plugin, on purpose (I-075):
// - siblings lose only tab-current / content-current; the plugin cleared every
//   class they had;
// - a link that does not point at one of the sections is left alone - it
//   works as a link; the plugin cancelled every click in the nav;
// - the first tab and section become current only when none is marked
//   current; the plugin marked the first one even next to another.

const TAB_CURRENT = 'tab-current';
const CONTENT_CURRENT = 'content-current';

const childrenNamed = (element, name) => [...element.children].filter((child) => child.localName === name);

// Sets up one .botoscope-tabs container. Returns show(id) for code that needs
// to switch a tab itself; it returns false when id is not a section here.
export function initTabs(container) {
  const nav = childrenNamed(container, 'nav')[0] ?? null;
  const wrap = [...container.children].find((child) => child.classList.contains('content-wrap')) ?? null;
  const sections = wrap ? childrenNamed(wrap, 'section') : [];
  const tabs = nav ? [...nav.querySelectorAll('li')] : [];

  function show(id) {
    const section = sections.find((candidate) => candidate.id === id);
    if (!section) return false;

    for (const tab of tabs) {
      const link = tab.querySelector('a');
      tab.classList.toggle(TAB_CURRENT, link?.getAttribute('href') === `#${id}`);
    }
    for (const candidate of sections) candidate.classList.toggle(CONTENT_CURRENT, candidate === section);

    container.dispatchEvent(new CustomEvent('tab_switched', {bubbles: true, detail: {id}}));
    return true;
  }

  if (tabs.length > 0 && !tabs.some((tab) => tab.classList.contains(TAB_CURRENT))) tabs[0].classList.add(TAB_CURRENT);
  if (sections.length > 0 && !sections.some((section) => section.classList.contains(CONTENT_CURRENT))) {
    sections[0].classList.add(CONTENT_CURRENT);
  }

  for (const link of nav ? nav.querySelectorAll('a') : []) {
    link.addEventListener('click', (event) => {
      const href = link.getAttribute('href') ?? '';
      if (!href.startsWith('#') || !sections.some((section) => section.id === href.slice(1))) return;
      event.preventDefault();
      show(href.slice(1));
    });
  }

  return {show};
}

// Every .botoscope-tabs container under root.
export function initAllTabs(root = document) {
  return [...root.querySelectorAll('.botoscope-tabs')].map(initTabs);
}
