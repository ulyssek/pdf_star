<p align="center"><img src="assets/icon.png" width="112" alt="PDF Star icon"></p>

# PDF Star

**English** · [Français](README.fr.md) · [For LLMs](README_for_llms.md)

A lightweight PDF reader and editor for macOS, built to replace Adobe Acrobat for everyday use — and **LLM-friendly by design**: any AI assistant that speaks [MCP](https://modelcontextprotocol.io) (Claude, Cursor, a local model in LM Studio…) can see what you are reading (page, selection), and highlight, annotate, redact, reorganise and fill your PDFs right in the open window, while you watch.

**What makes it LLM-friendly:**
- **36 MCP tools** cover reading, annotating, redaction, pages, forms and OCR, and every edit appears live in your window, so you and the model work on the same page.
- **The model can see the page**: `render_page` returns an image, zoomable into a region, with coordinates that map straight back to tool arguments.
- **Edits are safe to delegate**: nothing reaches the disk and every model edit can be undone until you save, and parallel calls are queued instead of colliding.
- **Documentation written for models**: [README_for_llms.md](README_for_llms.md) gives an agent every parameter, return value, limit and pitfall, plus recipes — and a map of the code for agents that want to change it.

## What the app does

- **Reading**: thumbnails, table of contents, search (Cmd+F), zoom, full screen, printing — through the [pdf.js](https://github.com/mozilla/pdf.js) viewer (Firefox's PDF engine), bundled in `vendor/pdfjs`.
- **Navigating**: the *Go* menu goes back to where you were after following a link, a table-of-contents entry or a thumbnail (*Back* ⌘[, *Forward* ⌘]), and has previous/next/first/last page and *Go to Page…* (⌥⌘G). Back survives edits, but is cleared when pages are deleted, moved or inserted.
- **Selecting and copying text**: drag to select, Cmd+C to copy, or right-click the selection for *Copy*, *Look Up*, *Highlight Selection* (⌃⌘H) and *Redact Selection*. Scanned pages have no text to select until you run OCR (below).
- **Horizontal scrolling**: toolbar button or ⇧⌘H; the choice is remembered across launches.
- **Annotating by hand**: highlights, free text, drawing, images, comments, with undo/redo (pdf.js's native tools, top right).
- **Signing**: pdf.js's signature editor (drawn, typed or imported), turned on by default here.
- **Pages**: reorder, delete, extract from the thumbnail sidebar; *File › Extract Pages…* and *File › Merge PDFs…*.
- **Forms**: fill them in directly on the page, including Adobe XFA forms (government forms such as Canada's IRCC ones). Filling saves as an incremental update, so the form's Adobe usage rights survive: open the result in Adobe Reader and its own buttons (*Validate*, barcodes) still work.
- **Redaction**: *Edit › Redact Selection* truly removes the selected text from the file (not a box laid on top); see below.
- **OCR**: *File › Recognize Text (OCR)* adds an invisible, searchable text layer to scanned pages (tesseract.js, English + French; language data is downloaded on first use, then cached).
- **Saving**: Cmd+S writes the original file, Cmd+Shift+S is "Save as". Closing a modified window asks for confirmation.

**Languages**: the interface is in English by default, and also in French: *View › Language* (the choice is remembered).

## Installation

Requirements: macOS and Node.js 22.12 or later. (PDF Star is an Electron app; it has only been tested on macOS.)

```sh
npm install
npm start                # run the app in development mode
npm run dist             # build dist/mac-arm64/PDF Star.app (unsigned)
```

To make it your default PDF app: copy `PDF Star.app` to `/Applications`, then in Finder, *Get Info* on a PDF › *Open with* › PDF Star › *Change All…*.

The app is unsigned, so macOS blocks the first launch: right-click › *Open*, or `xattr -dr com.apple.quarantine "/Applications/PDF Star.app"`.

## The MCP server

PDF Star ships a standard stdio MCP server, so it works with any MCP client. Most clients take a JSON entry like this one (in Claude Desktop, Cursor, Windsurf, LM Studio…):

```json
{
  "mcpServers": {
    "pdf-star": { "command": "node", "args": ["/path/to/pdf_star/mcp/server.mjs"] }
  }
}
```

With Claude Code, one command does it:

```sh
claude mcp add pdf-star -s user -- node /path/to/pdf_star/mcp/server.mjs
```

The MCP server relays each call to the running app; if the app is closed, it launches it (the copy installed in `/Applications` if there is one, otherwise the development version from the repository).

**Tools** (36) — reading: `list_documents`, `get_view_state`, `get_selection`, `read_text`, `search`, `get_outline`, `list_annotations`, `get_form_fields`, `render_page` (returns an image of the page, optionally zoomed into a region); navigation: `go_to_page`, `set_zoom`, `set_scroll_mode`; annotating: `highlight_text`, `highlight_selection`, `highlight_area`, `add_note`, `add_text`, `add_image`, `delete_annotation`, `fill_form`; redaction: `redact_text`, `redact_area`, `redact_selection`; pages: `rotate_pages`, `delete_pages`, `move_pages`, `reorder_pages`, `insert_pdf`, `insert_blank_page`, `extract_pages`, `merge_files`; other: `ocr`, `undo_last_edit`, `open_document`, `close_document`, `save`.

**Coordinates** are "view points": the page as displayed at 100% zoom (rotation applied), origin top-left, y pointing down, 1 unit = 1 PDF point. A `render_page` image at scale *s* therefore has pixel = point × *s*.

**Edits do not touch the disk** until `save` is called (or Cmd+S): they mark the document as modified, just like an edit made by hand.

Every tool's details (parameters, return values, limits, pitfalls) are in [README_for_llms.md](README_for_llms.md).

## Redaction

`redact_text` {query, pages?, matches?, fill?}, `redact_area` {page, x, y, width, height, fill?} and `redact_selection` {fill?} **remove the content from the page** instead of covering it: once saved, the redacted text can no longer be seen, searched or copied, and it is nowhere left in the file. `matches` numbers the occurrences the same way `search` does (same `query` and `pages`); `fill` is `white` (default), `black`, `none` or a hex colour. Like every other edit, it can be undone with `undo_last_edit` until the document is saved.

What is removed under the area:
- **text**: every glyph the area touches, including inside form XObjects (shared headers: only the targeted page changes). For `redact_text` and `redact_selection`, the area is first snapped to the exact glyphs, so neighbouring characters stay, even italic or kerned ones;
- **images**: the pixels inside the area are erased (white); an image shared with other pages is duplicated first, so the other pages keep theirs;
- **vector drawings**: those entirely inside the area (a path that extends beyond it stays whole);
- **annotations** overlapping the area (highlight, note, free text…) and their pop-ups, as well as the page thumbnail. Form fields stay (removing them would break the form): they are reported in `form_fields_not_redacted`.

The file is rewritten in full (no incremental update) and objects left orphaned are deleted: earlier revisions do not survive.

Engine: [PDFium](https://pdfium.googlesource.com/pdfium/) (Chrome's PDF engine) compiled to WebAssembly by [@embedpdf/pdfium](https://www.npmjs.com/package/@embedpdf/pdfium) (MIT, pinned version), with no native dependency. pdf-lib can rewrite a page but cannot tell which glyph of a string sits where; PDFium can.

## Architecture

```
src/main/main.js           windows, menus, closing, routing MCP calls to the right window
src/main/protocol.js       pdfstar:// protocol: serves the viewer, our files and local PDFs from a single origin
src/main/bridge-server.js  JSON-RPC server on 127.0.0.1, token in ~/.pdf_star/bridge.json (mode 600)
src/main/pdfops.js         edits with pdf-lib (pages, annotations with appearances, forms, OCR layer, redaction finishing)
src/main/redact.js         redaction with PDFium (WebAssembly): snapping to glyphs, removing content
src/main/ocr.js            tesseract.js
src/preload/preload.cjs    minimal API exposed to the page (window.pdfstar)
src/renderer/boot.js       turns on pdf.js's experimental features before it starts
src/renderer/strings.mjs   every user-facing text, in English and French (menus, dialogs, toasts)
src/renderer/bridge.mjs    saving, "modified" state, scrolling, and the window-side handlers behind the MCP tools
src/renderer/forms.mjs     form fields of XFA and encrypted forms, filled through pdf.js instead of pdf-lib
mcp/server.mjs             stdio MCP server
vendor/pdfjs               pdf.js viewer 6.4.299 (official distribution, unmodified)
```

**The key design choice**: edits requested through MCP go through pdf-lib (the PDF is modified, then reloaded at the same page and zoom), while edits made by hand stay pdf.js's own. The two converge on save: unsaved native annotations are folded in before every MCP edit, so nothing is lost. The trade-off: an MCP edit clears pdf.js's native undo stack; `undo_last_edit` (and *Edit › Undo*) undoes MCP edits.

**One exception, forms that pdf-lib would break**: `fill_form` on an XFA form or an encrypted one goes through pdf.js instead. pdf-lib rewrites the whole file, cannot write encryption, and fills only the AcroForm fields while Adobe reads the XFA data. pdf.js appends an incremental update that also writes the XFA datasets, and leaves the original bytes, and the usage-rights signature over them, untouched.

**Why a save lock**: pdf.js's `PDFViewerApplication.close()` automatically saves a modified document, and every reload goes through it; `bridge.mjs` suppresses that save during its own reloads so the file is never overwritten behind your back.

**Security**: the bridge between the MCP server and the app listens only on `127.0.0.1`, on a random port, and requires a random token regenerated at each launch and readable only by your user (`~/.pdf_star/bridge.json`, mode 600).

## Tests

```sh
npm test                                   # pdfops and forms unit tests (no app needed)
node scripts/mcp-smoke.mjs file.pdf        # end to end: MCP client → server → app
```

## Known limitations

- Added text (`add_text`, OCR layer) uses standard Helvetica: French accents are fine, but symbols outside extended Latin are not (replaced with "?").
- `highlight_text` measures characters with the PDF's fonts as loaded by pdf.js: very precise on pages already displayed, off by about 1 point elsewhere.
- OCR quality depends on the scan resolution (300 dpi recommended).
- XFA forms: PDF Star fills them but does not run their scripts. Validation buttons, computed fields and barcodes work in Adobe Reader only. Encrypted PDFs (most government forms) can be filled and saved, but other MCP edits (annotations, pages, redaction) fail on them, because pdf-lib cannot write encryption.
- `render_page` on a dynamic XFA form takes a screenshot of the page as displayed. The user's view jumps to that page for a moment, and the resolution is limited by the window size.
- Redaction: only page content is processed. Text repeated elsewhere (metadata, bookmarks, alt text of a tagged PDF, a form field's value) stays where it is. On a scanned page, it is the image that must be redacted (`redact_area`); the OCR layer alone is not enough. If the same image appears twice on one page, both placements lose the erased pixels.

## License

[MIT](LICENSE). pdf.js (`vendor/pdfjs`) is under the Apache 2.0 license, see `vendor/pdfjs/LICENSE`.
