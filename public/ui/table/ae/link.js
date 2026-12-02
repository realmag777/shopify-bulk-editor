// Origin: sbe-reference/botoscope/assets/js/table/ae/link.js (TAKE)
// One deviation from the donor, a security fix (DECISIONS D-057, I-074): the
// label is written as text; markup only when the link value declares
// html: true - the rule cell.js follows for columns (D-055).
'use strict';
import Helper from '../lib/helper.js';
import Element from './element.js';
//02-08-2023
export default class Link extends Element {
    draw() {
        const label = this.value.title ? this.value.title : this.value.value;
        const as_html = this.value.html === true;

        //deviation (D-057): the donor always passed the label as markup; a node
        //label is still appended as it was
        this.input = Helper.create_element('a', {
            href: 'javascript: void(0);'
        }, as_html || typeof label === 'object' ? label : '');

        if (!as_html && typeof label !== 'object' && label !== undefined) {
            this.input.textContent = label;
        }

        if (Object.keys(this.value).length > 0) {
            for (const [key, value] of Object.entries(this.value)) {
                if (['title', 'action', 'element', 'value', 'html'].includes(key)) {
                    continue;
                }

                this.input.setAttribute(key, value);                
            }
        }
        
        this.input.classList.add('data-table-cell-link');
        this.wrapper.appendChild(this.input);
        return this.input;
    }
}
