// Origin: sbe-reference/botoscope/assets/js/lib/functions.js (ADAPT)
// Taken so far: message() (I-072), and edit_table_cell with save_cell_to_db
// for editing at stage 3 (I-090). SOURCES 2.2 lists the other helpers to take
// from this file; each comes when a page needs it.
//
// message() is the donor's with one deviation, a security fix (DECISIONS
// D-057, I-074): the text is written as text. Notices will carry product
// titles from stage 3 on. Markup only when asked for: {html: true}.

import {api} from '../../app/api.js';

// An edited cell to the server (SOURCES 2.2: rewritten over api.js). The
// donor posted {key, id, value, what} to admin-ajax as botoscope_edit_cell;
// here `what` is the API path, and what the path needs besides the value -
// for the edit API the entity, its id, the field and the value the staff
// member saw - comes in additional_params. Changed against the donor:
// - the answer comes back to the page: the edit API answers with the edit;
// - the donor's sleep before each save, which staggered its ajax calls, is
//   gone: the edit journal orders edits itself (D-064);
// - writing the value into the table's rows is the page's: the donor did it
//   here, and a page that shows an edit's value over the mirror's needs the
//   row to keep the mirror's.
export async function edit_table_cell(data, what, additional_params = {}) {
    if (!data?.extra?.id) {
        return null;
    }

    return save_cell_to_db(data.key, data.extra.id, data.value, what, additional_params);
}

export async function save_cell_to_db(key, id, value, what, additional_params = {}) {
    return api.post(what, {
        field: key,
        entityId: id,
        ...additional_params,
        newValue: value
    });
}

export function message(message_txt, type = 'notice', duration = 0, {html = false} = {}) {
    if (duration === 0) {
        duration = 1777;
    }

    //***

    let container = null;

    if (!document.querySelectorAll('#growls').length) {
        container = document.createElement('div');
        container.setAttribute('id', 'growls');
        container.className = 'default';
        document.querySelector('body').appendChild(container);
    } else {
        container = document.getElementById('growls');
    }

    //***


    let wrapper = document.createElement('div');
    wrapper.className = 'growl growl-large growl-' + type;

    let title = document.createElement('div');
    title.className = 'growl-title';
    let title_text = '';

    switch (type) {
        case 'warning':
            title_text = 'Warning';
            break;

        case 'error':
            title_text = 'Error';
            break;

        default:
            title_text = 'Notice';
            break;
    }

    title.innerHTML = title_text;

    let message = document.createElement('div');
    message.className = 'growl-message';

    //deviation (D-057): the donor always used innerHTML here
    if (html) {
        message.innerHTML = message_txt;
    } else {
        message.textContent = message_txt;
    }

    //***

    //wrapper.appendChild(close);
    wrapper.appendChild(title);
    wrapper.appendChild(message);

    container.innerHTML = '';
    container.appendChild(wrapper);

    wrapper.addEventListener('click', function (e) {
        e.stopPropagation();
        this.remove();
        return false;
    });

    if (duration !== -1) {
        setTimeout(function () {
            wrapper.style.opacity = 0;
            setTimeout(function () {
                wrapper.remove();
            }, 777);
        }, duration);
}

}
