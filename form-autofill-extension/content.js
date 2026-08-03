/* Google Form Autofill — content script
 *
 * Runs on any docs.google.com/forms page. It:
 *   1. Scans the questions currently on screen (works per-section on multi-page forms).
 *   2. Fills every question it already has a saved answer for.
 *   3. Opens a panel listing questions it does NOT know, or whose saved answer is no
 *      longer a valid choice, and stores whatever you type there for next time.
 *   4. Records each form's question -> entry-id map, so the options page can build a
 *      prefilled URL for phones (where extensions don't run).
 *
 * Answers are keyed by QUESTION TEXT, not by the form's entry id, because the same
 * application form is re-published under new links. A new link with the same
 * questions fills with zero prompts.
 *
 * It never clicks Submit. Review, then submit yourself.
 */

(() => {
  'use strict';

  const DEFAULTS = { autofill: true, autoAsk: true, showButton: true, autoAttach: true };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const norm = (s) =>
    (s || '')
      .replace(/ /g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/\s*\*\s*$/, '')
      .trim();

  /* Key an answer by its question text. Punctuation, casing and stray whitespace
   * are ignored so "Phone number:" and "Phone Number" are the same question. */
  const keyOf = (label) => label.toLowerCase().replace(/[^a-z0-9]+/g, '');

  // ---------------------------------------------------------------- storage --

  const store = {
    async read() {
      const d = await chrome.storage.local.get(['fields', 'forms', 'settings', 'attachments']);
      return {
        fields: d.fields || {},
        forms: d.forms || {},
        attachments: d.attachments || {},
        settings: Object.assign({}, DEFAULTS, d.settings || {}),
      };
    },
    save(patch) {
      return chrome.storage.local.set(patch);
    },
  };

  // ------------------------------------------------------- question scanning --

  function itemTitle(item) {
    const h = item.querySelector('[role="heading"]');
    if (h) return norm(h.innerText);
    const m = item.querySelector('.M7eMe');
    return m ? norm(m.innerText) : '';
  }

  function itemEntry(item) {
    const el = item.querySelector('input[name^="entry."], textarea[name^="entry."]');
    if (!el) return null;
    // entry.123456_sentinel / entry.123456_year -> entry.123456
    return el.name.split('_')[0];
  }

  function isRequired(item) {
    return !!item.querySelector('[aria-label="Required question"], .vnumgf');
  }

  function optionValues(root, sel) {
    return $$(sel, root).map((o) => o.dataset.value).filter((v) => v != null && v !== '');
  }

  /* Returns an array because a grid question yields one record per row. */
  function parseItem(item) {
    const label = itemTitle(item);
    if (!label) return [];

    const entry = itemEntry(item);
    const base = {
      label,
      entry,
      required: isRequired(item),
      item,
      linkable: true,
      key: keyOf(label),
    };

    // File upload — browsers do not let scripts attach files. Flag it only.
    const fileBtn = item.querySelector('[aria-label*="Add file" i]');
    if (fileBtn && !item.querySelector('input[type="text"], textarea')) {
      return [{ ...base, type: 'file', linkable: false }];
    }

    if (item.querySelector('textarea')) return [{ ...base, type: 'paragraph' }];
    if (item.querySelector('input[type="date"]')) return [{ ...base, type: 'date' }];
    if (item.querySelector('input[type="time"]')) return [{ ...base, type: 'time' }];

    const listbox = item.querySelector('div[role="listbox"]');
    if (listbox) {
      return [{ ...base, type: 'dropdown', options: optionValues(listbox, 'div[role="option"]') }];
    }

    if (item.querySelector('div[role="checkbox"]')) {
      return [{
        ...base,
        type: 'checkbox',
        options: $$('div[role="checkbox"]', item)
          .map((c) => c.dataset.answerValue ?? c.getAttribute('aria-label'))
          .filter(Boolean),
      }];
    }

    const groups = $$('div[role="radiogroup"]', item);
    if (groups.length > 1) {
      // Grid: one radiogroup per row. Each row is a separate entry id that we
      // can't reliably pair up from the DOM, so grids fill but don't link-prefill.
      return groups.map((g) => {
        const row = norm(g.getAttribute('aria-label'));
        return {
          ...base,
          type: 'grid',
          linkable: false,
          group: g,
          row,
          options: optionValues(g, 'div[role="radio"]'),
          label: `${label} — ${row}`,
          key: keyOf(`${label} ${row}`),
        };
      });
    }
    if (groups.length === 1) {
      return [{ ...base, type: 'radio', options: optionValues(groups[0], 'div[role="radio"]') }];
    }

    if (item.querySelector('input[type="text"], input[type="email"], input[type="tel"], input[type="url"], input[type="number"]')) {
      return [{ ...base, type: 'short' }];
    }
    return [];
  }

  const scan = () => $$('div[role="listitem"]').flatMap(parseItem);

  function formInfo() {
    const m = location.pathname.match(/\/forms\/d\/e\/([^/]+)/) ||
              location.pathname.match(/\/forms\/d\/([^/]+)/);
    return {
      id: m ? m[1] : location.pathname,
      title: norm(document.title.replace(/\s*-\s*Google Forms?$/i, '')),
      url: location.origin + location.pathname.replace(/\/(viewform|formResponse).*$/, '/viewform'),
    };
  }

  // -------------------------------------------------- near-match suggestions --

  const words = (s) =>
    new Set(
      s.toLowerCase()
        .replace(/[^a-z0-9 ]+/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length > 2)
    );

  /* When a question is reworded enough to miss the exact key, offer the closest
   * saved answers so you can reuse one instead of retyping. */
  function suggest(fields, q) {
    const a = words(q.label);
    if (!a.size) return [];
    return Object.values(fields)
      .filter((r) => !Array.isArray(r.value) && r.value && r.type !== 'file')
      .map((r) => {
        const b = words(r.label || '');
        let hit = 0;
        for (const w of a) if (b.has(w)) hit++;
        const union = new Set([...a, ...b]).size || 1;
        return { rec: r, score: hit / union };
      })
      .filter((s) => s.score >= 0.34)
      .sort((x, y) => y.score - x.score)
      .slice(0, 3);
  }

  // -------------------------------------------------------------- filling ----

  function setNative(el, value) {
    const proto = el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    for (const t of ['input', 'change', 'keyup', 'blur']) {
      el.dispatchEvent(new Event(t, { bubbles: true }));
    }
  }

  /* Google's dropdown ignores a bare .click() — it listens for the full pointer
   * sequence. Radios and checkboxes are fine with .click(), so this is only used
   * where it's needed. */
  function realClick(el) {
    const o = { bubbles: true, cancelable: true, view: window, button: 0 };
    try { el.dispatchEvent(new PointerEvent('pointerdown', { ...o, pointerId: 1, isPrimary: true })); } catch (_) {}
    el.dispatchEvent(new MouseEvent('mousedown', o));
    if (el.focus) el.focus();
    try { el.dispatchEvent(new PointerEvent('pointerup', { ...o, pointerId: 1, isPrimary: true })); } catch (_) {}
    el.dispatchEvent(new MouseEvent('mouseup', o));
    el.dispatchEvent(new MouseEvent('click', o));
  }

  async function waitFor(fn, timeout = 1500, step = 50) {
    const end = Date.now() + timeout;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(step);
    }
  }

  const visible = (el) => !!(el && el.getClientRects().length);

  /* Which option is currently chosen. Google marks it aria-selected, but the
   * collapsed control sometimes only carries the text, so fall back to that. */
  function dropdownValue(item) {
    const sel = item.querySelector('div[role="option"][aria-selected="true"]');
    if (sel && sel.dataset.value) return sel.dataset.value;
    const lb = item.querySelector('div[role="listbox"]');
    if (!lb) return '';
    const shown = lb.querySelector('[role="presentation"] span, span[jsname]');
    const t = shown ? shown.textContent.trim() : '';
    return t === 'Choose' || t === 'Select' ? '' : t;
  }

  function currentValue(q) {
    switch (q.type) {
      case 'short':
      case 'date':
      case 'time':
        return q.item.querySelector('input:not([type="hidden"])')?.value || '';
      case 'paragraph':
        return q.item.querySelector('textarea')?.value || '';
      case 'radio':
        return q.item.querySelector('div[role="radio"][aria-checked="true"]')?.dataset.value || '';
      case 'grid':
        return q.group.querySelector('div[role="radio"][aria-checked="true"]')?.dataset.value || '';
      case 'checkbox':
        return $$('div[role="checkbox"][aria-checked="true"]', q.item)
          .map((c) => c.dataset.answerValue ?? c.getAttribute('aria-label'));
      case 'dropdown':
        return dropdownValue(q.item);
      default:
        return '';
    }
  }

  const isEmpty = (v) => v == null || v === '' || (Array.isArray(v) && v.length === 0);

  async function fill(q, value) {
    switch (q.type) {
      case 'short':
      case 'date':
      case 'time': {
        const el = q.item.querySelector('input:not([type="hidden"])');
        if (!el) return false;
        setNative(el, value);
        return true;
      }
      case 'paragraph': {
        const el = q.item.querySelector('textarea');
        if (!el) return false;
        setNative(el, value);
        return true;
      }
      case 'radio':
      case 'grid': {
        const root = q.type === 'grid' ? q.group : q.item;
        const radios = $$('div[role="radio"]', root);
        const target = radios.find((r) => r.dataset.value === value);
        if (target) {
          if (target.getAttribute('aria-checked') !== 'true') target.click();
          return true;
        }
        // Fall back to an "Other:" free-text option if the form offers one.
        const other = radios.find((r) => r.dataset.value === '__other_option__');
        if (!other) return false;
        if (other.getAttribute('aria-checked') !== 'true') other.click();
        await sleep(60);
        const box = q.item.querySelector('input[type="text"]');
        if (box) setNative(box, value);
        return true;
      }
      case 'checkbox': {
        const wanted = Array.isArray(value) ? value : [value];
        let ok = true;
        for (const w of wanted) {
          const box = $$('div[role="checkbox"]', q.item).find(
            (c) => (c.dataset.answerValue ?? c.getAttribute('aria-label')) === w
          );
          if (!box) { ok = false; continue; }
          if (box.getAttribute('aria-checked') !== 'true') box.click();
          await sleep(40);
        }
        return ok;
      }
      case 'dropdown': {
        const lb = q.item.querySelector('div[role="listbox"]');
        if (!lb) return false;
        if (dropdownValue(q.item) === value) return true;

        // Some builds render the open list outside the question, so look in the
        // listbox first and then fall back to a document-wide search.
        const findOption = () =>
          $$('div[role="option"]', lb).find((o) => o.dataset.value === value) ||
          $$('div[role="option"]').find((o) => o.dataset.value === value && visible(o));

        realClick(lb);
        await waitFor(() => lb.getAttribute('aria-expanded') === 'true' || visible(findOption()));

        let opt = findOption();
        if (opt) {
          realClick(opt);
          if (await waitFor(() => dropdownValue(q.item) === value, 1200)) return true;
        }

        // Second attempt: the list may have closed on us. Reopen and use the
        // keyboard, which Google's listbox handles independently of pointer events.
        realClick(lb);
        await sleep(150);
        opt = findOption();
        if (opt) {
          opt.scrollIntoView({ block: 'nearest' });
          realClick(opt);
          if (await waitFor(() => dropdownValue(q.item) === value, 1200)) return true;
        }

        // Last resort: type-ahead. Focus the control and send the first letters.
        lb.focus();
        lb.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await sleep(150);
        for (const ch of String(value).slice(0, 4)) {
          lb.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true }));
          await sleep(60);
        }
        lb.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        return !!(await waitFor(() => dropdownValue(q.item) === value, 1000));
      }
      default:
        return false;
    }
  }

  /* A saved answer goes stale if the form owner edits the available choices. */
  function stillValid(q, value) {
    if (!q.options || !q.options.length) return true;
    if (q.options.includes('__other_option__')) return true;
    const arr = Array.isArray(value) ? value : [value];
    return arr.every((v) => q.options.includes(v));
  }

  // ------------------------------------------------------------- main run ----

  let running = false;

  async function run({ force = false, ask = true } = {}) {
    if (running) return;
    running = true;
    try {
      const { fields, forms, attachments, settings } = await store.read();
      const info = formInfo();
      const questions = scan();
      const pending = [];
      let manualFiles = 0;
      let filled = 0;
      const haveAttachments = Object.keys(attachments).length > 0;

      // Remember this form's question -> entry map for the phone link generator.
      const form = forms[info.id] || { entries: {}, order: [] };
      form.title = info.title || form.title || '';
      form.url = info.url;

      for (const q of questions) {
        if (!(q.key in form.entries)) form.order.push(q.key);
        form.entries[q.key] = q.entry || null;

        if (q.type === 'file') {
          const known = fields[q.key];
          const att = known && attachments[known.value];
          if (att) {
            const btn = mountAttach(q, known.value, att);
            // Serialised deliberately: the picker is a modal dialog, so two
            // upload questions must be handled one after the other.
            if (settings.autoAttach && !alreadyAttached(q.item)) {
              if (await doAttach(q, known.value, att, btn)) filled++;
            }
          } else if (haveAttachments) {
            pending.push({ q, old: null, reason: 'new', attachments });
          } else manualFiles++;
          continue;
        }

        const rec = fields[q.key];
        if (!rec || isEmpty(rec.value)) {
          pending.push({ q, old: null, reason: 'new' });
          continue;
        }
        if (!stillValid(q, rec.value)) {
          pending.push({ q, old: rec.value, reason: 'changed' });
          continue;
        }
        if (!force && !isEmpty(currentValue(q))) continue;

        if (await fill(q, rec.value)) filled++;
        else pending.push({ q, old: rec.value, reason: 'changed' });
      }

      forms[info.id] = form;
      await store.save({ forms });

      toast(summary(filled, pending.length, manualFiles));
      if (ask && settings.autoAsk && pending.length) openPanel(pending, fields);
      else if (!pending.length) closePanel();
    } finally {
      running = false;
    }
  }

  function summary(filled, pending, files) {
    const bits = [`Filled ${filled}`];
    if (pending) bits.push(`${pending} need${pending === 1 ? 's' : ''} your input`);
    if (files) bits.push(`${files} file upload${files === 1 ? '' : 's'} — attach manually`);
    return bits.join(' · ');
  }

  // ------------------------------------------------------------------ UI -----

  let panelEl = null;
  const closePanel = () => { if (panelEl) { panelEl.remove(); panelEl = null; } };

  function openPanel(pending, fields) {
    closePanel();
    const wrap = document.createElement('div');
    wrap.className = 'gfaf-panel';
    wrap.innerHTML = `
      <div class="gfaf-head">
        <strong>${pending.length} question${pending.length === 1 ? '' : 's'} need${pending.length === 1 ? 's' : ''} an answer</strong>
        <button class="gfaf-x" title="Close">&times;</button>
      </div>
      <div class="gfaf-body"></div>
      <div class="gfaf-foot">
        <span class="gfaf-note">Saved and reused on every future form.</span>
        <button class="gfaf-save">Save &amp; fill</button>
      </div>`;

    const body = wrap.querySelector('.gfaf-body');

    pending.forEach((p) => {
      const q = p.q;
      const row = document.createElement('div');
      row.className = 'gfaf-row';

      const lab = document.createElement('label');
      lab.className = 'gfaf-label';
      lab.textContent = q.label + (q.required ? ' *' : '');
      if (p.reason === 'changed') {
        const b = document.createElement('span');
        b.className = 'gfaf-badge';
        b.textContent = 'changed';
        b.title = `Saved answer no longer available: ${JSON.stringify(p.old)}`;
        lab.appendChild(b);
      }
      row.appendChild(lab);

      const choices = (q.options || []).filter((o) => o !== '__other_option__');
      const hasOther = (q.options || []).includes('__other_option__');
      let input;
      let other = null;

      if (q.type === 'file') {
        // Pick which stored attachment this upload question should use.
        input = document.createElement('select');
        const blank = document.createElement('option');
        blank.value = '';
        blank.textContent = '— which file? —';
        input.appendChild(blank);
        Object.values(p.attachments || {}).forEach((a) => {
          const op = document.createElement('option');
          op.value = a.name;
          op.textContent = `${a.name} (${a.filename})`;
          input.appendChild(op);
        });
      } else if (q.type === 'checkbox') {
        input = document.createElement('div');
        input.className = 'gfaf-checks';
        choices.forEach((o) => {
          const l = document.createElement('label');
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.value = o;
          if (Array.isArray(p.old) && p.old.includes(o)) cb.checked = true;
          const sp = document.createElement('span');
          sp.textContent = o;
          l.append(cb, sp);
          input.appendChild(l);
        });
      } else if (choices.length) {
        input = document.createElement('select');
        const blank = document.createElement('option');
        blank.value = '';
        blank.textContent = '— choose —';
        input.appendChild(blank);
        choices.forEach((o) => {
          const op = document.createElement('option');
          op.value = o;
          op.textContent = o;
          input.appendChild(op);
        });
        if (hasOther) {
          const op = document.createElement('option');
          op.value = '__gfaf_other__';
          op.textContent = 'Other… (type below)';
          input.appendChild(op);
        }
      } else if (q.type === 'paragraph') {
        input = document.createElement('textarea');
        input.rows = 4;
      } else {
        input = document.createElement('input');
        input.type = q.type === 'date' ? 'date' : q.type === 'time' ? 'time' : 'text';
      }
      input.classList.add('gfaf-input');
      row.appendChild(input);

      if (input.tagName === 'SELECT' && hasOther) {
        other = document.createElement('input');
        other.type = 'text';
        other.className = 'gfaf-input gfaf-other';
        other.placeholder = 'Your own answer';
        other.style.display = 'none';
        input.addEventListener('change', () => {
          other.style.display = input.value === '__gfaf_other__' ? '' : 'none';
        });
        row.appendChild(other);
      }

      // Reworded question? Offer the closest answers already on file.
      if (p.reason === 'new' && !choices.length && q.type !== 'file') {
        const hints = suggest(fields, q);
        if (hints.length) {
          const bar = document.createElement('div');
          bar.className = 'gfaf-hints';
          const cap = document.createElement('span');
          cap.textContent = 'Reuse:';
          bar.appendChild(cap);
          hints.forEach((h) => {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'gfaf-chip';
            const v = String(h.rec.value);
            chip.textContent = v.length > 28 ? v.slice(0, 28) + '…' : v;
            chip.title = `From: ${h.rec.label}`;
            chip.addEventListener('click', () => {
              input.value = h.rec.value;
              input.focus();
            });
            bar.appendChild(chip);
          });
          row.appendChild(bar);
        }
      }

      row._read = () => {
        if (q.type === 'checkbox') return $$('input:checked', input).map((c) => c.value);
        if (input.value === '__gfaf_other__') return other ? other.value : '';
        return input.value;
      };
      row._q = q;
      body.appendChild(row);
    });

    wrap.querySelector('.gfaf-x').addEventListener('click', closePanel);
    wrap.querySelector('.gfaf-save').addEventListener('click', async () => {
      const cur = await store.read();
      for (const row of $$('.gfaf-row', body)) {
        const v = row._read();
        if (isEmpty(v)) continue;
        const q = row._q;
        cur.fields[q.key] = {
          label: q.label,
          type: q.type,
          options: q.options || null,
          linkable: q.linkable !== false,
          value: v,
        };
      }
      await store.save({ fields: cur.fields });
      closePanel();
      await run({ force: false, ask: true });
    });

    document.body.appendChild(wrap);
    panelEl = wrap;
  }

  const findAddButton = (item) =>
    item.querySelector('[aria-label*="Add file" i]') ||
    $$('[role="button"]', item).find((x) => /add file/i.test(x.textContent || ''));

  /* Don't upload a second copy. Either we already did it on this page, or the
   * form is showing an attached file with its remove (×) control. */
  function alreadyAttached(item) {
    if (item.dataset.gfafAttached === '1') return true;
    return !!item.querySelector(
      '[aria-label*="Remove" i], [aria-label*="Delete" i], [data-tooltip*="Remove" i]'
    );
  }

  async function doAttach(q, attName, att, btn) {
    const add = findAddButton(q.item);
    if (!add) {
      toast('Could not find this question’s "Add file" button');
      return false;
    }
    await chrome.storage.local.set({ pending: { name: attName, at: Date.now() } });
    if (btn) btn.textContent = 'Uploading…';
    realClick(add);

    // picker.js clears `pending` once it has handed the bytes over.
    const done = await waitFor(
      async () => !(await chrome.storage.local.get('pending')).pending,
      20000,
      400
    );
    if (done) q.item.dataset.gfafAttached = '1';
    else await chrome.storage.local.remove('pending');
    if (btn) btn.textContent = done ? `Attached ${att.filename}` : `Attach ${att.filename}`;
    return !!done;
  }

  /* The button stays even when auto-attach is on — it's the retry path when the
   * picker misbehaves, and it shows what happened. */
  function mountAttach(q, attName, att) {
    const existing = q.item.querySelector('.gfaf-attach');
    if (existing) return existing;

    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'gfaf-attach';
    b.textContent = `Attach ${att.filename}`;
    b.title = `Uploads your saved "${attName}" through Google's file picker.`;
    b.addEventListener('click', () => doAttach(q, attName, att, b));

    // Sit inside the question card, next to the upload control, not below it.
    const add = findAddButton(q.item);
    if (add && add.parentElement) add.parentElement.appendChild(b);
    else q.item.appendChild(b);
    return b;
  }

  let toastEl = null;
  function toast(msg) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'gfaf-toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.classList.add('gfaf-show');
    clearTimeout(toastEl._t);
    toastEl._t = setTimeout(() => toastEl.classList.remove('gfaf-show'), 4000);
  }

  function mountButton() {
    if (document.querySelector('.gfaf-fab')) return;
    const b = document.createElement('button');
    b.className = 'gfaf-fab';
    b.textContent = 'Fill';
    b.title = 'Fill from your saved profile (Alt+F). Shift+click to overwrite answers already on the form.';
    b.addEventListener('click', (e) => run({ force: e.shiftKey, ask: true }));
    document.body.appendChild(b);
  }

  // ------------------------------------------------------------- lifecycle ---

  document.addEventListener('keydown', (e) => {
    if (e.altKey && (e.key === 'f' || e.key === 'F')) {
      e.preventDefault();
      run({ force: e.shiftKey, ask: true });
    }
  });

  /* Multi-section forms swap questions in place when you press Next, so re-run
   * whenever the visible question list changes. */
  let debounce = null;
  let lastSig = '';
  const observer = new MutationObserver(() => {
    clearTimeout(debounce);
    debounce = setTimeout(async () => {
      const sig = $$('div[role="listitem"]').map(itemTitle).join('|');
      if (!sig || sig === lastSig) return;
      lastSig = sig;
      const { settings } = await store.read();
      if (settings.showButton) mountButton();
      if (settings.autofill) run({ force: false, ask: true });
    }, 500);
  });

  (async () => {
    const { settings } = await store.read();
    if (settings.showButton) mountButton();
    lastSig = $$('div[role="listitem"]').map(itemTitle).join('|');
    if (settings.autofill) await run({ force: false, ask: true });
    observer.observe(document.body, { childList: true, subtree: true });
  })();
})();
