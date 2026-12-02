// Origin: sbe-reference/botoscope/assets/js/lib/sidebar.js (TAKE)
// Changed against the donor:
// - strings come from window.SBE.lang instead of botoscope_lang (SOURCES 2.2);
// - set_content() and its hooks after_set() / after_save() are not taken: it
//   loaded ready HTML from the server, and the content here is built on the
//   page, as the donor's variations.js does (I-072). With it went the only uses
//   of Helper and Functions, so the imports went too;
// - a security fix (DECISIONS D-055 item 4, I-073): the title goes in as text.
//   The donor put it into the HTML template, so a product title ran as markup.
'use strict';
import {t} from '../../app/api.js';
//13-01-2025
export default class Sidebar {
    constructor(data_table, row_id, title = '', width = 400) {
        this.element = null;//dom element
        this.content_container = null;
        this.data_table = data_table;
        this.row_id = row_id;
        this.title = title;
        this.width = width;

        this.draw();
    }

    draw() {
        let template = this.get_template();
        this.element = (new DOMParser).parseFromString(template, 'text/html').querySelector('div');

        //deviation (D-055): the title is text, never part of the template
        if (this.title.length > 0) {
            this.element.querySelector('header h3').textContent = this.title;
        }

        document.body.appendChild(this.element);
        this.transparent(true);
        this.content_container = this.element.querySelector('section');

        setTimeout(() => {
            this.element.classList.add('botoscope-static-sidebar-opened');
        }, 23);

        this.element.querySelector('.botoscope-sidebar-close').addEventListener('click', e => {
            e.preventDefault();

            this.close();

            return false;
        });
    }

    close() {
        this.element.classList.remove('botoscope-static-sidebar-opened');
        this.transparent(false);

        setTimeout(() => {
            this.element.remove();
        }, 777);
    }

    transparent(is = true) {
        is ? document.querySelector('.transparent-window').classList.add('active')
                : document.querySelector('.transparent-window').classList.remove('active');
    }

    get_template() {

        let header = '';

        if (this.title.length > 0) {
            //deviation (D-055): the title is set as text in draw()
            header = `<header>
                <h3></h3>
            </header>`;
        }

        return `
<div class="botoscope-static-sidebar" style="width: ${this.width};">

    <div class="botoscope-sidebar-close">
        <a href="#" title="${t('common.close')}" rel="nofollow" class="icon-cancel-circled">${t('common.close')}</a>
    </div>

    <div class="botoscope-static-sidebar-widget">

        ${header}

        <section>${t('common.loading')}</section>

    </div>
</div>
`;
    }

    clear() {
        this.content_container.innerHTML = '';
    }
}



