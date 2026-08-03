/* Runs inside Google's file-picker iframe (the dialog that opens when you press
 * "Add file" on a Forms upload question).
 *
 * A page cannot put a file into <input type="file"> by path — that's blocked for
 * good reason. It CAN hand over a File object it already holds, via DataTransfer.
 * So the extension stores your resume/certificates as bytes, and this script
 * feeds them to the picker's upload input exactly as a drag-and-drop would.
 */

(() => {
  'use strict';

  // The picker is always framed. Bailing out here keeps this script off normal
  // Docs, Sheets and Drive pages even though the manifest matches them.
  if (window.top === window) return;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const visible = (el) => !!(el && el.getClientRects().length);

  async function waitFor(fn, timeout = 12000, step = 120) {
    const end = Date.now() + timeout;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(step);
    }
  }

  function toFile(att) {
    const bin = atob(att.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], att.filename, {
      type: att.mime || 'application/octet-stream',
    });
  }

  /* The picker opens on "Recent"/"My Drive"; the upload input only exists once
   * the Upload tab is showing. */
  function openUploadTab() {
    const candidates = [
      ...$$('[role="tab"]'),
      ...$$('[role="button"]'),
      ...$$('button'),
    ];
    const tab = candidates.find(
      (el) => visible(el) && /^\s*(upload|browse)\b/i.test(el.textContent || '')
    );
    if (tab) tab.click();
    return !!tab;
  }

  function deliver(input, file) {
    const dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  /* Some picker builds only listen for a drop on the dashed target rather than
   * for a change on the input. Fire that too — a duplicate is harmless because
   * the picker de-duplicates by name, a miss is not. */
  function dropOnZone(file) {
    const zone = $$('div').find(
      (d) => visible(d) && /drag.*drop|drop files|drag a file/i.test(d.textContent || '') &&
             (d.textContent || '').length < 200
    );
    if (!zone) return false;
    const dt = new DataTransfer();
    dt.items.add(file);
    for (const type of ['dragenter', 'dragover', 'drop']) {
      zone.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
    }
    return true;
  }

  function clickUploadConfirm() {
    const btn = $$('button, [role="button"]').find(
      (el) =>
        visible(el) &&
        !el.hasAttribute('disabled') &&
        el.getAttribute('aria-disabled') !== 'true' &&
        /^\s*(upload|select|insert|open|done)\s*$/i.test(el.textContent || '')
    );
    if (btn) btn.click();
    return !!btn;
  }

  (async () => {
    const { pending, attachments } = await chrome.storage.local.get(['pending', 'attachments']);
    if (!pending || !pending.name) return;
    // A stale request from an abandoned dialog shouldn't upload anything later.
    if (Date.now() - (pending.at || 0) > 120000) {
      await chrome.storage.local.remove('pending');
      return;
    }
    const att = (attachments || {})[pending.name];
    if (!att) return;

    const file = toFile(att);

    let input = await waitFor(() => $$('input[type="file"]').find((i) => !i.disabled), 4000);
    if (!input) {
      openUploadTab();
      input = await waitFor(() => $$('input[type="file"]').find((i) => !i.disabled), 8000);
    }

    if (input) deliver(input, file);
    else if (!dropOnZone(file)) {
      console.warn('[form-autofill] No upload input or drop zone found in the picker.');
      return;
    }

    await sleep(600);
    clickUploadConfirm();

    // Tell the page script the handoff happened so it can update the button.
    await chrome.storage.local.remove('pending');
  })();
})();
