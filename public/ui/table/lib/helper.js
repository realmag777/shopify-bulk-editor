// Origin: sbe-reference/botoscope/assets/js/table/lib/helper.js (ADAPT)
// Adapted: ajax() (SOURCES 2.1). One security fix (DECISIONS D-057, I-074):
// create_html_select() writes option labels as text. The rest is the donor's.
//
// create_element(type, data, content) writes a string content with innerHTML.
// It takes markup written in the source, never shop data (D-057, CLAUDE.md);
// data goes in with textContent after the element is made.
'use strict';
import api from '../../../app/api.js';

//12-03-2025
export default class Helper {
    static cast(event, data) {
        document.dispatchEvent(new CustomEvent(event, {detail: data}));
    }

    //adapted: the plugin posted a form to admin-ajax.php with a WordPress nonce;
    //here the call goes through the app's single path to /api/* (app/api.js),
    //JSON with the session token. method: get, post, put or del; path: /api/...
    static async ajax(method, path, body = undefined, callback = null) {
        const call = api[method];

        if (typeof call !== 'function') {
            throw new TypeError(`Helper.ajax: unknown method ${method}`);
        }

        const result = await call(path, body);

        if (callback) {
            callback(result);
        }

        return result;
    }

    static create_element(type, data = {}, content = '', event = null) {
        let item = document.createElement(type);

        if (Object.values(data)) {
            for (const [key, value] of Object.entries(data)) {
                item.setAttribute(key, value);
            }
        }

        if (content) {
            if (typeof content === 'string') {
                item.innerHTML = content;
            }

            if (typeof content === 'object') {
                item.appendChild(content);
            }
        }

        if (event) {
            item.addEventListener(event.name, e => {
                e.preventDefault();//!!
                e.stopPropagation();
                event.callback(e);
                return false;
            });
        }

        return item;
    }

    static create_html_select(options, selected = null, data = {}, event = null) {
        let select = Helper.create_element('select', data, '', event);

        if (!options) {
            return null;
        }

        const is_array = Array.isArray(options);

        for (const [k, v] of Object.entries(options)) {
            const value = is_array ? v : k;

            //deviation (D-057): the label is text, as in ae/select.js; the donor
            //passed it to create_element as markup
            let option = Helper.create_element('option', {
                value: typeof v === 'object' ? v.id : value
            });
            option.textContent = typeof v === 'object' ? v.title : v;
            if (selected) {
                if (Array.isArray(selected)) {
                    if (selected.map(String).includes(value.toString())) {
                        option.selected = true;
                        option.setAttribute('selected', true);
                    }
                } else {
                    if (value == selected) {//!! ==, no ===
                        option.selected = true;
                    }
                }
            }

            if (data.disabled) {
                if (data.disabled.map(String).includes(option.value.toString())) {
                    option.disabled = true;
                }
            }

            select.appendChild(option);
        }

        return select;
    }

    static generate_key(prefix = 't') {
        return prefix + '-' + Math.random().toString(36).substring(7);
    }

    //avoid multiple reactions for reinited objects which uses document attached events
    static events = [];
    static addSingleEventListener(event_name, instance, callback) {

        if (!instance.instance_key) {
            console.error(`Instance ${instance.constructor.name} not has instance_key field!`);
            return;
        }

        if (!Helper.events[instance.instance_key]) {
            Helper.events[instance.instance_key] = [];
        }

        if (!Helper.events[instance.instance_key][event_name]) {
            Helper.events[instance.instance_key][event_name] = callback.bind(instance);
            document.addEventListener(event_name, e => Helper.events[instance.instance_key][event_name](e));
        } else {
            Helper.events[instance.instance_key][event_name] = callback.bind(instance);
        }
    }

    static sortMediaByOrder(mediaArray, orderArray, key) {
        // Create an object for quick access to elements by key
        const mediaMap = mediaArray.reduce((map, item) => {
            map[item[key]] = item;
            return map;
        }, {});

        return orderArray.map(aid => mediaMap[aid]).filter(Boolean);
    }

}

