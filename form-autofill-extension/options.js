/* Options / popup page: edit the saved answer profile, tweak settings, and build
 * prefilled URLs for phones (where Chrome extensions can't run). */

const DEFAULTS = { autofill: true, autoAsk: true, showButton: true, autoAttach: true };
const $ = (s) => document.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const isEmpty = (v) => v == null || v === '' || (Array.isArray(v) && v.length === 0);

let state = { fields: {}, forms: {}, attachments: {}, settings: { ...DEFAULTS } };

async function load() {
  const d = await chrome.storage.local.get(['fields', 'forms', 'attachments', 'settings']);
  state = {
    fields: d.fields || {},
    forms: d.forms || {},
    attachments: d.attachments || {},
    settings: { ...DEFAULTS, ...(d.settings || {}) },
  };
}

// ------------------------------------------------------------- attachments --

const kb = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB');

function renderAtts() {
  const host = $('#atts');
  host.textContent = '';
  const list = Object.values(state.attachments);
  if (!list.length) {
    host.innerHTML =
      '<p class="empty">No files yet. Add your resume PDF, and a PDF or ZIP of certificates.</p>';
    return;
  }
  for (const a of list) {
    const card = document.createElement('div');
    card.className = 'card';
    const h = document.createElement('h3');
    h.textContent = a.name;
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = `${a.filename} · ${kb(a.size)} · ${a.mime || 'unknown type'}`;
    const del = document.createElement('button');
    del.className = 'danger';
    del.textContent = 'Remove';
    del.addEventListener('click', async () => {
      delete state.attachments[a.name];
      await chrome.storage.local.set({ attachments: state.attachments });
      renderAtts();
    });
    card.append(h, meta, del);
    host.appendChild(card);
  }
}

$('#attAdd').addEventListener('click', async () => {
  const file = $('#attFile').files[0];
  const name = $('#attName').value.trim() || (file && file.name.replace(/\.[^.]+$/, ''));
  if (!file) { $('#attStatus').textContent = 'Choose a file first'; return; }
  if (file.size > 20 * 1024 * 1024) {
    $('#attStatus').textContent = 'That file is over 20 MB — too big to store';
    return;
  }
  const data = await new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1]);
    r.onerror = rej;
    r.readAsDataURL(file);
  });
  state.attachments[name] = {
    name,
    filename: file.name,
    mime: file.type,
    size: file.size,
    data,
  };
  await chrome.storage.local.set({ attachments: state.attachments });
  $('#attName').value = '';
  $('#attFile').value = '';
  $('#attStatus').textContent = 'Saved';
  setTimeout(() => ($('#attStatus').textContent = ''), 1800);
  renderAtts();
});

// ------------------------------------------------------------ prefill link --

/* Google Forms accepts answers as URL params on /viewform. Text and choice
 * questions map to entry.<id>; dates and times split into sub-params; checkboxes
 * repeat the same param once per selected value. */
function buildLink(form) {
  const p = new URLSearchParams();
  p.set('usp', 'pp_url');
  const skipped = [];

  for (const key of form.order || Object.keys(form.entries || {})) {
    const rec = state.fields[key];
    const e = (form.entries || {})[key];
    if (!rec || isEmpty(rec.value)) continue;
    if (rec.linkable === false || rec.type === 'grid' || rec.type === 'file' || !e) {
      skipped.push(rec.label || key);
      continue;
    }
    const v = rec.value;

    if (rec.type === 'date') {
      const [y, m, d] = String(v).split('-');
      if (y) p.append(`${e}_year`, y);
      if (m) p.append(`${e}_month`, String(Number(m)));
      if (d) p.append(`${e}_day`, String(Number(d)));
    } else if (rec.type === 'time') {
      const [h, mi] = String(v).split(':');
      if (h != null) p.append(`${e}_hour`, String(Number(h)));
      if (mi != null) p.append(`${e}_minute`, String(Number(mi)));
    } else if (rec.type === 'checkbox') {
      (Array.isArray(v) ? v : [v]).forEach((x) => p.append(e, x));
    } else if (
      rec.options && rec.options.length &&
      rec.options.includes('__other_option__') && !rec.options.includes(v)
    ) {
      p.append(e, '__other_option__');
      p.append(`${e}.other_option_response`, v);
    } else {
      p.append(e, v);
    }
  }
  return { url: `${form.url}?${p.toString()}`, skipped };
}

function renderForms() {
  const host = $('#forms');
  host.textContent = '';
  const ids = Object.keys(state.forms);
  if (!ids.length) {
    host.innerHTML =
      '<p class="empty">No forms seen yet. Open your Google Form in Chrome on this computer once — ' +
      'the extension will learn its fields and a link will appear here.</p>';
    return;
  }
  // Newest form first — that's usually the link you're applying with right now.
  ids.reverse();

  for (const id of ids) {
    const form = state.forms[id];
    const { url, skipped } = buildLink(form);

    const card = document.createElement('div');
    card.className = 'card';

    const h = document.createElement('h3');
    h.textContent = form.title || 'Untitled form';
    card.appendChild(h);

    const meta = document.createElement('div');
    meta.className = 'meta';
    const all = form.order || Object.keys(form.entries || {});
    const known = all.filter((k) => state.fields[k] && !isEmpty(state.fields[k].value)).length;
    meta.textContent = `${known} of ${all.length} questions prefilled · link ${url.length} characters`;
    card.appendChild(meta);

    const box = document.createElement('textarea');
    box.className = 'linkbox';
    box.readOnly = true;
    box.value = url;
    card.appendChild(box);

    const btns = document.createElement('div');
    btns.className = 'row-btns';

    const copy = document.createElement('button');
    copy.textContent = 'Copy link';
    const done = document.createElement('span');
    done.className = 'status';
    copy.addEventListener('click', async () => {
      await navigator.clipboard.writeText(url);
      done.textContent = 'Copied';
      setTimeout(() => (done.textContent = ''), 1800);
    });

    const open = document.createElement('button');
    open.className = 'ghost';
    open.textContent = 'Open prefilled';
    open.addEventListener('click', () => chrome.tabs.create({ url }));

    btns.append(copy, open, done);
    card.appendChild(btns);

    if (skipped.length) {
      const w = document.createElement('div');
      w.className = 'warn';
      w.textContent =
        `Can't be prefilled by link (fill these on the phone yourself): ${skipped.join(', ')}`;
      card.appendChild(w);
    }

    const help = document.createElement('details');
    help.innerHTML =
      '<summary>Put this on your phone</summary>' +
      '<ol>' +
      '<li>Click <b>Open prefilled</b>, then in Chrome tap the address bar → <b>Share</b> → <b>Create QR code</b>, and scan it with your phone. (Or just copy the link and message/email it to yourself.)</li>' +
      '<li>On the phone, open the link and sign in to the Google account once.</li>' +
      '<li>Chrome/Safari menu → <b>Add to Home screen</b>. You now have a one-tap icon.</li>' +
      '<li>Each time: tap the icon → the form opens already filled → attach any file → <b>Submit</b>.</li>' +
      '</ol>' +
      '<p class="warn">Re-copy the link after you change any answer here — the link carries the values inside it.</p>';
    card.appendChild(help);

    host.appendChild(card);
  }
}

// ---------------------------------------------------------- answers editor --

function renderFields() {
  const tb = $('#tbl tbody');
  tb.textContent = '';
  const keys = Object.keys(state.fields).sort((a, b) =>
    (state.fields[a].label || a).localeCompare(state.fields[b].label || b)
  );
  $('#count').textContent = keys.length
    ? `${keys.length} answers saved. Edit any value and press Save changes.`
    : '';

  if (!keys.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 3;
    td.className = 'empty';
    td.textContent = 'Nothing saved yet — open the form and answer the panel once.';
    tr.appendChild(td);
    tb.appendChild(tr);
    return;
  }

  for (const key of keys) {
    const rec = state.fields[key];
    const tr = document.createElement('tr');

    const q = document.createElement('td');
    q.className = 'q';
    q.textContent = rec.label || key;
    const t = document.createElement('div');
    t.className = 'type';
    t.textContent = rec.type || '?';
    q.appendChild(t);
    tr.appendChild(q);

    const v = document.createElement('td');
    let input;
    if (Array.isArray(rec.value)) {
      input = document.createElement('input');
      input.className = 'val';
      input.value = rec.value.join(' | ');
      input.dataset.multi = '1';
      input.title = 'Multiple choices, separated by |';
    } else if (rec.type === 'paragraph') {
      input = document.createElement('textarea');
      input.className = 'val';
      input.rows = 3;
      input.value = rec.value ?? '';
    } else {
      input = document.createElement('input');
      input.className = 'val';
      input.value = rec.value ?? '';
    }
    input.dataset.key = key;
    v.appendChild(input);
    tr.appendChild(v);

    const a = document.createElement('td');
    const del = document.createElement('button');
    del.className = 'danger';
    del.textContent = 'Forget';
    del.addEventListener('click', async () => {
      delete state.fields[key];
      await chrome.storage.local.set({ fields: state.fields });
      renderFields();
      renderForms();
    });
    a.appendChild(del);
    tr.appendChild(a);

    tb.appendChild(tr);
  }
}

$('#save').addEventListener('click', async () => {
  for (const el of $$('.val')) {
    const rec = state.fields[el.dataset.key];
    if (!rec) continue;
    rec.value = el.dataset.multi
      ? el.value.split('|').map((s) => s.trim()).filter(Boolean)
      : el.value;
  }
  await chrome.storage.local.set({ fields: state.fields });
  $('#saved').textContent = 'Saved';
  setTimeout(() => ($('#saved').textContent = ''), 1800);
  renderForms();
});

// ------------------------------------------------------- settings & backup --

for (const id of ['autofill', 'autoAsk', 'autoAttach', 'showButton']) {
  $('#' + id).addEventListener('change', async (e) => {
    state.settings[id] = e.target.checked;
    await chrome.storage.local.set({ settings: state.settings });
  });
}

$('#export').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'form-autofill-profile.json';
  a.click();
  URL.revokeObjectURL(a.href);
});

$('#importBtn').addEventListener('click', () => $('#importFile').click());
$('#importFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    state.fields = { ...state.fields, ...(data.fields || {}) };
    state.forms = { ...state.forms, ...(data.forms || {}) };
    state.attachments = { ...state.attachments, ...(data.attachments || {}) };
    if (data.settings) state.settings = { ...state.settings, ...data.settings };
    await chrome.storage.local.set(state);
    render();
    $('#ioStatus').textContent = 'Imported';
  } catch (err) {
    $('#ioStatus').textContent = 'Could not read that file';
  }
  setTimeout(() => ($('#ioStatus').textContent = ''), 2500);
  e.target.value = '';
});

function render() {
  for (const id of ['autofill', 'autoAsk', 'autoAttach', 'showButton']) {
    $('#' + id).checked = !!state.settings[id];
  }
  renderAtts();
  renderForms();
  renderFields();
}

load().then(render);
