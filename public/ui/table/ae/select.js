// Origin: sbe-reference/botoscope/assets/js/table/ae/select.js (TAKE)
// One deviation from the donor, a security fix (DECISIONS D-057, I-074): an
// option label is written as text. Always - a browser shows an option as plain
// text anyway, so markup in it had no use, only the risk.
'use strict';
import Helper from '../lib/helper.js';
import Element from './element.js';
//02-08-2023
export default class Select extends Element {
    draw() {
        this.input = Helper.create_element('select');

        for (const [value, title] of Object.entries(this.options)) {

            //deviation (D-057): the donor passed the label as markup
            let option = Helper.create_element('option', {
                value: value
            });
            option.textContent = title.toString();
            if (this.value == value) {
                option.setAttribute('selected', true);
            }

            this.input.appendChild(option);
        }

        this.wrapper.appendChild(this.input);
        return this.input;
    }
}
