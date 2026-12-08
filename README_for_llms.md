# PDF Star — README for LLMs

[English](README.md) · [Français](README.fr.md) · **For LLMs**

This file is written for language models and coding agents. Part 1 is for an agent **driving the app** through its MCP tools; part 2 is for an agent **changing the code**. Every statement here was checked against the source (`mcp/server.mjs`, `src/main/*`, `src/renderer/bridge.mjs`); if they disagree, the source wins — and please fix this file.

**PDF Star** is a macOS Electron app: the pdf.js viewer (Firefox's PDF engine) plus a localhost bridge that lets an MCP client read, annotate, redact, reorganise and fill the PDF **the user is looking at, live, in their window**.

---

## Part 1 — Driving the app through MCP

### Setup

```sh
npm install                                                   # Node.js 22.12+
```

Any MCP client works: the server speaks stdio. Register `node /abs/path/to/pdf_star/mcp/server.mjs` — as a JSON entry `{"mcpServers": {"pdf-star": {"command": "node", "args": ["/abs/path/to/pdf_star/mcp/server.mjs"]}}}` in most clients, or with `claude mcp add pdf-star -s user -- node /abs/path/to/pdf_star/mcp/server.mjs` in Claude Code. You do not need to start the app: on the first call, if it is not running, the server launches `/Applications/PDF Star.app` (or `~/Applications/…`), otherwise the development build from the repository, and waits up to 30 s for it.

### Ground rules

- **The user is watching.** Every edit appears in their window immediately (with a small toast), and `search` drives their find bar unless `show_in_viewer: false`. Act like a guest at their desk.
- **Start by looking.** `list_documents` (what is open) and `get_view_state` (which page they are on, what they have selected) before anything else. "This paragraph" or "here" usually means the selection or `current_page`.
- **Nothing reaches the disk until `save`.** Edits only mark the document as unsaved. Do not call `save` unless the user asked for it or clearly expects it — especially after redactions or page deletions.
- **Targeting**: every tool acts on the focused document unless you pass `document` (an `id` or the `path` from `list_documents`). With several windows open, pass it explicitly.
- **Errors** come back as an MCP error result with a plain message (e.g. `"foo" not found`, `Page 12 out of range 1-10`). Read it; most say how to fix the call.

### Coordinates

All coordinates in and out of the tools are **view points**: the page as displayed at 100 % zoom (rotation applied), **origin top-left, y downward**, 1 unit = 1 PDF point (1/72 inch). A US Letter page is 612 × 792.

`render_page` returns the image plus `{width, height, scale, page_size}`. **Pixel = point × scale**, so to target something you see in the image, divide its pixel position by the returned `scale` (use the returned value: the tool may change the scale you asked for, see below). With a `region`, pixels are relative to the region's top-left: add `region.x` / `region.y` after dividing.

`search` returns match rectangles already in view points: the most reliable way to locate text for `highlight_area`, `add_note` or `redact_area`.

### Pages

`pages` arguments take a range string — `"3"`, `"1-3, 7"`, `"10-"` (to the end), `"-4"` (from the start) — or an array of 1-based numbers. Out-of-range pages are an error.

### Tool reference

**Documents**

| Tool | Arguments | Returns / notes |
|---|---|---|
| `list_documents` | — | `[{id, path, title, pages, current_page, unsaved_changes, focused}]` |
| `open_document` | `path` (absolute), `new_window?` | Focuses it if already open; otherwise reuses an empty window or opens a new one. |
| `close_document` | `document?`, `discard_changes?` | Fails on unsaved changes unless `discard_changes: true`. |
| `save` | `document?`, `save_as?` | Writes the file in place (atomically). `save_as: true` opens a **dialog for the user** and waits for them; returns `{canceled: true}` if they cancel. If nothing changed: `{path, unchanged: true}`. |
| `merge_files` | `paths` (≥ 2, absolute), `output` (absolute, `.pdf`), `open?` (default true), `overwrite?` | Writes the merged file immediately and opens it. Fails if `output` exists unless `overwrite: true`, and always if it is a document open in PDF Star. Marked destructive. |

**Reading**

| Tool | Arguments | Returns / notes |
|---|---|---|
| `get_view_state` | `document?` | `{path, title, author, pages, current_page, visible_pages, zoom, unsaved_changes, selection, has_form, xfa}`. `xfa`: `"dynamic"` (an Adobe XFA form laid out from XFA alone), `"static"` (XFA data over ordinary AcroForm fields) or `null`. See *XFA forms* below. |
| `get_selection` | `document?` | `{text, pages}`, or `{text: null}` if nothing is selected. |
| `read_text` | `document?`, `pages?` (default: current page) | `[{page, text}]`. At most 50 pages per call. Scanned pages without a text layer return empty text: use `render_page`, or `ocr`. |
| `search` | `query`, `pages?`, `limit?` (default 50), `show_in_viewer?` (default true) | `{count, matches: [{page, context, rects}]}`. Case-insensitive, whitespace-collapsed, Unicode NFKC; **accents are not folded** (`é` ≠ `e`). A match can span line breaks. |
| `get_outline` | `document?` | Flat list `[{depth, title, page}]`. |
| `list_annotations` | `pages?`, `include_links?` | `[{id, page, type, contents, author, rect, color, url?}]`. Form widgets and pop-ups are skipped; links only with `include_links`. Annotations the user just drew by hand show up only after a save or after your next edit (which folds them in). |
| `get_form_fields` | `document?` | `[{name, type, value, page, read_only, label?, options?, multiline?}]`, type ∈ text, checkbox, radio, dropdown, list, signature. `label` is the field's tooltip (what it asks), when the form has one. Reflects unsaved values typed by the user. On a dynamic XFA form, `options` of radios and dropdowns are `{value, name?, label?}` objects. |
| `render_page` | `page?` (default current), `scale?` (0.25–4, default 1.5), `region?` `{x, y, width, height}` | PNG image + `{width, height, scale, page_size}`. Includes annotations and unsaved edits. The scale is capped so the longest side stays ≤ 2400 px; with `region`, it is raised to at least 3 (then capped the same way) to read small print. On a dynamic XFA form, the page is a screenshot of the viewer: the user's view jumps to it for a moment, the scale is also capped so the area fits in the window, and the window must not be minimised. |

**Navigation**

| Tool | Arguments | Notes |
|---|---|---|
| `go_to_page` | `page` | Scrolls the user's view. The jump is recorded, so the user can return with *Go › Back* (⌘[). |
| `set_zoom` | `zoom`: number (1 = 100 %) or `in`, `out`, `auto`, `page-width`, `page-fit`, `page-actual` | Returns the new zoom. |
| `set_scroll_mode` | `mode`: `vertical`, `horizontal`, `wrapped`, `page` | Remembered across launches. |

**Annotating** — colours: `yellow` (default), `green`, `blue`, `pink`, `red`, `orange`, `purple`, or any hex `#RRGGBB`. Annotations you create carry the author "PDF Star".

| Tool | Arguments | Returns / notes |
|---|---|---|
| `highlight_text` | `query`, `pages?`, `occurrence?`, `color?`, `comment?` | `{highlighted: [{page, id, context}]}`. Highlights every match, or only the nth (`occurrence`, 1-based, counted over the given pages). Refuses more than 100 matches: narrow with `pages` or `occurrence`. |
| `highlight_selection` | `color?`, `comment?` | Highlights the user's selection, then clears it. Fails if nothing is selected. |
| `highlight_area` | `page`, `rects: [{x, y, width, height}]`, `color?`, `comment?` | One annotation covering all the rects (e.g. a figure, a column). |
| `add_note` | `page`, `x`, `y`, `text`, `color?` | A 20 × 20 pt sticky-note icon whose **top-left** is at (x, y); `text` shows on click. |
| `add_text` | `page`, `x`, `y`, `text`, `width?` (200), `height?`, `font_size?` (12), `color?` (black) | Visible text box, top-left at (x, y); wraps inside `width`, grows downward as needed. Helvetica: characters outside extended Latin become "?". |
| `add_image` | `page`, `path` (PNG/JPEG), `x`, `y`, `width`, `height` | Fits the image in the box, keeping its aspect ratio. **Stamped into the page content, not an annotation**: `delete_annotation` cannot remove it, only `undo_last_edit`. |
| `delete_annotation` | `page`, `id` (from `list_annotations`, e.g. `"12R"`) | |
| `fill_form` | `values: {fieldName: value}`, `flatten?` | Text → string, checkbox → boolean, radio / dropdown → an option value, list → array of values. Names come from `get_form_fields`. `flatten: true` bakes the values in and removes the fields: only on request, and not on XFA or encrypted forms. On XFA and encrypted forms, an option can also be given by its label (any case) or, for a radio, by its `name` (refused if several options share it); on a dynamic XFA form, `false` or `""` clears a radio. Every name and value is checked before anything is written. Refused while pages reorganised in the sidebar are unsaved. |

**Redaction** — real removal, not a box on top. See the [README](README.md#redaction) for exactly what is removed.

| Tool | Arguments | Returns / notes |
|---|---|---|
| `redact_text` | `query`, `pages?`, `matches?`, `fill?` | `matches` = 1-based indices **as `search` numbers them for the same `query` and `pages`** (if there are more than 50, pass a larger `limit` to `search` to see them all). Default: every match. At most 200 per call. |
| `redact_area` | `page`, `x`, `y`, `width`, `height`, `fill?` | Everything the rectangle touches: characters (even partly), image pixels inside, drawings entirely inside, annotations over it. |
| `redact_selection` | `fill?` | The user's selection, snapped to its exact glyphs. |

`fill`: `white` (default), `black`, `none`, or hex. Each returns, per area, `{page, rects, snapped, removed_annotations, form_fields_not_redacted?, context?}`. `snapped` says how the area was fitted: `text` (to the query's own glyphs), `chars` (to the glyphs whose centre lies inside), `none` (the area as given).

Before you redact: `search` first and show the user what will go, especially for short or common strings. After you redact: `render_page` to check, and remind the user that metadata, bookmarks and form-field values are **not** touched. Once saved, the removal is permanent in that file.

**Pages**

| Tool | Arguments | Notes |
|---|---|---|
| `rotate_pages` | `pages`, `degrees?` (90, 180, 270, -90) | Clockwise. |
| `delete_pages` | `pages` | Cannot delete every page. |
| `move_pages` | `pages`, `to` | The moved pages keep their order; the first one lands at position `to` of the **resulting** document. Returns the full new `order`. |
| `reorder_pages` | `order` | A permutation of every current page number, e.g. `[3, 1, 2]`. |
| `insert_pdf` | `path`, `pages?` (of the source), `at?` (default: end) | `at` is the 1-based position the first inserted page takes. |
| `insert_blank_page` | `at?`, `width?`, `height?` | Sized like its neighbour by default. |
| `extract_pages` | `pages`, `output` (absolute, `.pdf`), `overwrite?` | Writes a new file **immediately**, including unsaved edits; the open document is unchanged. Fails if `output` exists unless `overwrite: true`, and always if it is a document open in PDF Star. Marked destructive. |

**Other**

| Tool | Arguments | Notes |
|---|---|---|
| `ocr` | `pages?` (default all), `langs?` (default `["eng", "fra"]`; Tesseract codes such as `deu`, `chi_sim`), `force?` | Adds an invisible, searchable text layer. Skips pages that already have text unless `force`. Returns `[{page, words, text}]` or `{page, skipped}`. The first run per language downloads its data (network needed). Each call must finish within 120 s: **OCR a few pages per call** on long scans. |
| `undo_last_edit` | `document?` | Reverts the last edit made through these tools (up to 20 are kept). The history resets when a document is opened **and when it is saved**, so a saved redaction cannot be brought back. |

### How edits behave (worth knowing)

- Every editing tool rewrites the PDF and **reloads it at the same page and zoom**. Annotations the user drew by hand and has not saved are folded in first, so nothing is lost — but pdf.js's own undo stack (Cmd+Z for hand edits) is cleared. Cmd+Z then undoes your edits instead.
- Calls that change the document (edits, `undo_last_edit`, `save`, `ocr`) are queued in the window and run one after another, in arrival order, so parallel calls are safe and none is lost. Reading tools are not queued, except `render_page` on a dynamic XFA form (it changes the zoom for a moment). There is no transaction across calls: to undo several edits, call `undo_last_edit` several times.
- `highlight_text` places highlights from the fonts pdf.js has loaded: exact on pages already displayed, off by about 1 pt elsewhere. If precision matters, `go_to_page` first, or use `search` rects with `highlight_area`.

### XFA forms

Adobe XFA forms (most government forms, e.g. Canada's IRCC `IMM` forms) come in two kinds, which `get_view_state` reports as `xfa`:

- **`"dynamic"`**: the form exists only as XFA, and pdf.js lays it out as HTML. Fields are named after the XFA subforms around them, e.g. `form1.Page1.PersonalDetails.Name.FamilyName`; a radio group is named after its exclusion group, and its `options` list each radio's export `value`, its `name` (`No`, `Yes`…) and its `label`. A field repeated on several pages (a header bound to the same data) is listed once, and filling it fills every copy. Different fields that would get the same name (instances of a repeated subform) are told apart as `name#2`, `name#3`… in page order. Fields without a `label` are usually helpers the form's scripts compute: leave them alone.
- **`"static"`**: ordinary AcroForm fields with an XFA copy of their data. They behave like any AcroForm field, but filling writes the XFA data too, as Adobe reads that copy.

Filling either kind (and any encrypted form) goes through pdf.js and is saved as an **incremental update**: the original bytes stay intact, so the form's Adobe usage-rights signature still holds and Adobe Reader keeps its fill-in and *Validate* features. PDF Star does not run the form's scripts: tell the user that validation, computed fields and the barcode pages happen when they open the saved file in Adobe Reader and press its *Validate* button. Other edits (annotations, pages, redaction) fail on encrypted files.

### Recipes

- **"Highlight the sentence about X"**: `search` → pick the right match from its `context` → `highlight_text` with `occurrence`, or `highlight_area` with that match's `rects`.
- **"What's in this figure?"**: `render_page` for the page, then again with a `region` around the figure.
- **"Sign here"**: `render_page`, locate the signature line, convert pixels → points (÷ scale), `add_image` with the signature file in a box just above the line, `render_page` to check.
- **"Fill this form"**: `get_form_fields` → `fill_form` → `render_page` to check → `save` only if asked. On an XFA form, read each field's `label` to know what it asks, and give dropdowns their label ("France") rather than guessing the code.
- **"Remove the client's name everywhere"**: `search` (show the user the count and contexts) → `redact_text` → `render_page` on a sample of the pages → `save` when the user confirms.

---

## Part 2 — Changing the code

### Shape of the project

Plain ES modules, **no build step**, no TypeScript, no UI framework. Electron main process in `src/main/`, the page side in `src/renderer/`, the MCP server in `mcp/`. pdf.js is vendored **unmodified** in `vendor/pdfjs` (6.4.299); all customisation goes through `src/renderer/boot.js` (viewer options set before startup) and `src/renderer/bridge.mjs` (handlers and a few patches of `PDFViewerApplication`). Every user-facing text (menus, dialogs, toasts, prompts) lives in `src/renderer/strings.mjs`, in English (the default) and French, and is looked up by key — `t(key, vars)` in `src/main/main.js`, `tr(key, vars)` in `src/renderer/bridge.mjs`, both wrapping `t(lang, key, vars)` from `strings.mjs`: never hard-code one. The language is chosen in *View › Language* and stored in `<userData>/settings.json`. Code, comments, tool descriptions and error messages returned to MCP clients are in English. Comments explain *why*, not *what*.

### Data flow of one tool call

```
MCP client ──stdio──▶ mcp/server.mjs            zod schema; reads ~/.pdf_star/bridge.json (port + token)
           ──HTTP POST 127.0.0.1:<port>/rpc, Bearer token──▶ src/main/bridge-server.js
           ──▶ src/main/main.js dispatch()      app-level methods (list/open/close/merge) run here;
                                                 others go to the target window over IPC (120 s timeout)
           ──▶ src/renderer/bridge.mjs handlers  converts view points → PDF user space; for edits, edit():
               currentBytes() → window.pdfstar.applyOps → src/main/pdfops.js applyOps() (pdf-lib;
               "redact" ops through src/main/redact.js, PDFium in WebAssembly) → reload(bytes)
```

Two coordinate spaces meet in `bridge.mjs`: **view points** (MCP side: top-left origin, rotation applied) and **PDF user space** (`pdfops.js`, `redact.js`: bottom-left origin, unrotated, points). `toPdf()` and `toView()` convert between them; never pass view coordinates into an op.

### Adding a tool

1. Declare it in `mcp/server.mjs` with `tool(name, description, zodShape, { readOnly?, destructive? })`. The description is what the client model reads: say what it does, its defaults, and its coordinate space.
2. Implement it in the `handlers` object of `src/renderer/bridge.mjs` — or in `APP_METHODS` in `src/main/main.js` if it does not belong to one window.
3. If it modifies the PDF, add an op to `OPS` in `src/main/pdfops.js` (PDF user space, 1-based pages) and call it through `edit(ops, tr("edit.yourKey"))` so it gets reload, undo and the dirty state for free; add the toast text to both languages in `src/renderer/strings.mjs`.
4. Add a unit test for the op in `test/pdfops.test.mjs` (`node:test`, builds its PDFs with pdf-lib, no app needed).
5. Update the tool list and count in `README.md`, `README.fr.md` and this file.

### Running and checking

```sh
npm start                                  # dev app; renderer console is mirrored in the terminal
npm test                                   # unit tests of pdfops / redaction / forms
node scripts/mcp-smoke.mjs some.pdf        # end to end: MCP client → server → app
```

In development (never in the packaged app), the bridge also accepts a `__eval` method that runs JavaScript in the target window, useful to inspect `PDFViewerApplication`. It is not exposed as an MCP tool; call the bridge directly:

```sh
B=~/.pdf_star/bridge.json
curl -s -H "authorization: Bearer $(jq -r .token $B)" -H 'content-type: application/json' \
  -d '{"method":"__eval","params":{"code":"PDFViewerApplication.pagesCount"}}' \
  "http://127.0.0.1:$(jq -r .port $B)/rpc"
```

### Fragile spots

- `bridge.mjs` uses private pdf.js APIs (`_hasChanges`, `_getVisiblePages`, `_layerProperties`, `_mergedDocumentNeedsSaving`, `forceRendering` of the thumbnail viewer). **Re-check all of them when upgrading `vendor/pdfjs`.**
- Forms through pdf.js (`fill_form` on XFA or encrypted files, `src/renderer/forms.mjs`) rely on pdf.js internals too: the shape of `pdfDocument.allXfaHtml` (`xfaPage`, `xfaField`, `xfaExclgroup` classes; `dataId`, `xfaOn`, `xfaName` attributes) and the annotation-storage values its form layers write (XFA: the data value, keyed by `dataId`; AcroForm: `{value}` per widget id). pdf.js writes the XFA datasets of a static form as it saves each widget, and a radio turned off writes an empty value: that is why `acroStorageValues` saves the radios turned off first, in a separate pass. `npm test` covers forms.mjs against a cut-down tree; check a real XFA form by hand after an upgrade.
- `render_page` on a dynamic XFA form calls Electron's `capturePage`, which returns the last frame the compositor drew: `renderXfaPng` waits for pdf.js to finish the page, then a moment more, before taking it.
- pdf.js auto-saves a modified document when it closes it, and every reload closes it: `reload()` sets `suppressSave` around `app.open()` so a reload never writes the file. Keep any new reload path inside it.
- MCP calls usually arrive while the window is in the background; `main.js` disables Chromium's background throttling so pdf.js keeps rendering. Do not remove those switches.
- `@embedpdf/pdfium` is pinned to an exact version because `redact.js` calls its low-level exports directly (`EPDFPage_ApplyRedactions`, `PDFiumExt_*`).
- The bridge's security rests on the token file being readable only by the user (mode 600) and on listening on `127.0.0.1` only. Keep both.
