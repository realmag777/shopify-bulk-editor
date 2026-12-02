// public/app/tabs.js - the plugin's tabs rewritten without jQuery (stage 2
// step 3; SOURCES 2.2; I-075). Run on the fake DOM: the markup below is the
// plugin's, parsed the way a browser would parse it.

import test from 'node:test';
import assert from 'node:assert/strict';

import {installFakeDom} from './helpers/fake-dom.js';

const document = installFakeDom();
const {initTabs, initAllTabs} = await import('../public/app/tabs.js');

function tabsMarkup({current = null, id = 'x'} = {}) {
  const holder = document.createElement('div');
  holder.innerHTML = `
    <div class="botoscope-tabs" id="tabs-${id}">
      <nav><ul>
        <li${current === 'a' ? ' class="tab-current"' : ''}><a href="#${id}-a"><span class="icon-database"></span>First</a></li>
        <li class="wide${current === 'b' ? ' tab-current' : ''}"><a href="#${id}-b">Second</a></li>
        <li><a href="https://help.example/">Help</a></li>
      </ul></nav>
      <div class="content-wrap">
        <section id="${id}-a">A</section>
        <section id="${id}-b" class="wide${current === 'b' ? ' content-current' : ''}">B</section>
      </div>
    </div>`;
  document.body.appendChild(holder);
  const container = holder.querySelector('.botoscope-tabs');
  const tab = (n) => container.querySelectorAll('nav li')[n];
  const section = (n) => container.querySelectorAll('.content-wrap section')[n];
  const link = (n) => tab(n).querySelector('a');
  return {container, tab, section, link};
}

const has = (element, name) => element.classList.contains(name);

function click(element) {
  const event = new Event('click', {cancelable: true});
  element.dispatchEvent(event);
  return event;
}

test('with nothing marked current, the first tab and the first section become current', () => {
  const {container, tab, section} = tabsMarkup();
  initTabs(container);
  assert.ok(has(tab(0), 'tab-current'));
  assert.ok(has(section(0), 'content-current'));
  assert.equal(has(tab(1), 'tab-current') || has(section(1), 'content-current'), false);
});

test('a tab marked current in the markup stays the only current one', () => {
  const {container, tab, section} = tabsMarkup({current: 'b'});
  initTabs(container);
  assert.deepEqual([0, 1, 2].map((n) => has(tab(n), 'tab-current')), [false, true, false]);
  assert.deepEqual([0, 1].map((n) => has(section(n), 'content-current')), [false, true]);
});

test('a click on a tab shows its section; siblings lose only the state classes', () => {
  const {container, tab, section, link} = tabsMarkup();
  initTabs(container);

  const event = click(link(1));
  assert.ok(event.defaultPrevented, 'the page does not jump to the anchor');
  assert.deepEqual([0, 1, 2].map((n) => has(tab(n), 'tab-current')), [false, true, false]);
  assert.deepEqual([0, 1].map((n) => has(section(n), 'content-current')), [false, true]);

  click(link(0));
  assert.deepEqual([0, 1].map((n) => has(section(n), 'content-current')), [true, false]);
  assert.ok(has(tab(1), 'wide') && has(section(1), 'wide'), 'other classes stay - the plugin cleared them');
});

test('a link that is not one of the sections works as a link', () => {
  const {container, tab, section, link} = tabsMarkup();
  initTabs(container);

  const event = click(link(2));
  assert.equal(event.defaultPrevented, false);
  assert.ok(has(tab(0), 'tab-current') && has(section(0), 'content-current'), 'nothing switched');
});

test('the switch is announced with tab_switched, and show() switches from code', async () => {
  const {container, section, link} = tabsMarkup({id: 'y'});
  const tabs = initTabs(container);

  const seen = [];
  container.addEventListener('tab_switched', (event) => seen.push(event.detail.id));
  click(link(1));
  assert.deepEqual(seen, ['y-b']);

  assert.equal(tabs.show('y-a'), true);
  assert.ok(has(section(0), 'content-current'));
  assert.equal(tabs.show('not-here'), false);
  assert.deepEqual(seen, ['y-b', 'y-a']);
});

test('two sets of tabs on a page do not touch each other', () => {
  document.body.textContent = '';
  const first = tabsMarkup({id: 'p'});
  const second = tabsMarkup({id: 'q'});
  assert.equal(initAllTabs(document).length, 2);

  click(first.link(1));
  assert.ok(has(first.section(1), 'content-current'));
  assert.ok(has(second.section(0), 'content-current') && !has(second.section(1), 'content-current'));
});
