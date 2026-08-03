# Google Form Autofill

Fills long Google Form job applications from a saved answer profile. Learns each
question once, then fills it on every future form — including forms published under
a **new link**, because answers are keyed by the question text, not by the form's
internal field IDs.

- **New link, same questions** → fills completely, asks nothing.
- **A question was added or reworded** → a panel asks only about that one, and offers
  your closest existing answers as one-click "Reuse" chips.
- **A dropdown's choices changed** and your saved answer is gone → flagged as `changed`,
  you pick a new one, it's remembered.
- **Resume / certificates** → stored in the extension and pushed through Google's file
  picker with one click per upload question.
- It **never submits**. You review and press Submit.

---

## Install (desktop Chrome / Edge / Brave)

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top-right)
3. **Load unpacked** → select the folder:
   `C:\Document Copy\DEVELOPMENT_files\Form Automation\form-autofill-extension`

That's it. Pin it to the toolbar if you want quick access to the answer editor.

## Daily use (desktop)


1. Open the job application form. It fills itself.
2. If a panel appears, answer the new questions → **Save & fill**.
3. Press the **Attach …** button under each upload question.
4. Press **Submit**.

Controls:

| Action | How |
| --- | --- |
| Fill now (including uploads) | Floating **Fill** button, or `Alt+F` |
| Overwrite answers already on the form | `Shift`+click **Fill**, or `Alt+Shift+F` |
| Edit / delete saved answers | Click the extension icon |
| Back up your profile | Extension icon → **Export profile** |

---

## Resume and certificates

**Set up once:** extension icon → **Files** → give it a label (`Resume`,
`Certificates`), choose the PDF or ZIP, **Add file**. Up to 20 MB each.

**First form:** the panel asks which stored file each upload question wants. Pick it;
that mapping is remembered like any other answer.

**After that:** it uploads on its own. Each upload question still shows an
**Attach Resume.pdf** button, but it's now a retry/status control — it reads
*Uploading…*, then *Attached Resume.pdf*. Turn this off with **Settings → Upload the
mapped file automatically** if you'd rather approve each one.

It won't upload twice: it skips a question that already shows an attached file with its
× control, or that it handled earlier on the same page. With two upload questions the
uploads run one after the other, because Google's picker is a modal dialog.

Two things worth knowing:

- The file bytes live in the extension, so a page can hand a real `File` object to the
  picker. Setting an upload box from a *path* is impossible in any browser — that's a
  security boundary, not a limitation of this tool.
- The picker runs in an iframe, which is why the manifest asks for
  `docs.google.com/*` and `drive.google.com/*`. `picker.js` exits immediately unless
  it's inside a frame, so it never touches your normal Docs, Sheets or Drive pages.

---

## Using it on your phone

Chrome on Android/iOS does not run extensions, so there are two options.

### Option A — prefilled link (works on any phone, nothing to install)

The extension builds a URL that carries all your answers in it.

1. On desktop, open the form once (so the extension learns that link's field IDs).
2. Click the extension icon → under **Phone links**, press **Copy link**.
   To move it across: press **Open prefilled**, then in Chrome use the address bar →
   Share → **Create QR code** and scan it with your phone. Emailing it to yourself
   works just as well.
3. On the phone, open the link, sign in to Google once, then browser menu →
   **Add to Home screen**.

After that: tap the icon → form opens already filled → attach file → Submit.

Caveat that matters for you: **the link contains the answers and the field IDs of that
specific form.** When the form gets republished under a new link, open the new link on
desktop once and copy the fresh link. Grid questions and file uploads can't be carried
by a link — the options page tells you which ones those are.

### Option B — real autofill on Android

Some Chromium browsers on Android load Chrome extensions: **Kiwi Browser**, **Lemur
Browser**, **Mises Browser**, or **Edge Canary**. Install one, zip the
`form-autofill-extension` folder, then in that browser open its extensions page →
Developer mode → load the zip. You then get the full desktop behaviour on the phone,
including automatic handling of new links and new questions.

On iPhone there is no equivalent — use Option A.

---

## How answers are matched

An answer is stored under a normalised form of its question text
(`"Phone number:"` and `"Phone Number *"` are the same key). So:

| Situation | What happens |
| --- | --- |
| Same questions, brand new form link | Filled silently |
| Question reworded slightly | Asked once, with "Reuse" chips from similar saved answers |
| New question added | Asked once, remembered |
| Choice list edited, your answer removed | Marked `changed`, you re-pick |
| Multi-section form | Each section fills as you press **Next** |

Everything lives in `chrome.storage.local` on your machine — nothing is sent anywhere.

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | Extension manifest (MV3) |
| `content.js` | Scans the form, fills it, asks about unknown fields |
| `content.css` | Styling for the panel, buttons and toast |
| `picker.js` | Runs inside Google's file-picker iframe and delivers the stored file |
| `options.html` / `options.js` | Answers, files, settings, phone-link generator, export/import |

## Troubleshooting

**Nothing fills, toast says `Filled 0`.** The page markup didn't match. The selectors
in `content.js` → `parseItem` are the place to adjust.

**A dropdown still won't fill.** `fill()` tries three strategies in order: a full
pointer sequence on the listbox then a click on the option, a reopen-and-retry, and
finally keyboard type-ahead. If all three miss, open DevTools on the form and run
`document.querySelectorAll('div[role="option"]')` — if that returns nothing, the
options are rendered somewhere unexpected and the selector needs widening.

**The Attach button says *Uploading…* forever.** The picker's markup didn't match.
Open DevTools, switch the console's frame selector to the picker iframe, and check for
a `[form-autofill]` warning — it means neither an upload input nor a drop zone was
found. Send me what `document.querySelectorAll('input[type=file]').length` returns in
that frame.
