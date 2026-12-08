// Glue between the pdf.js viewer and PDF Star: file open/save through the main
// process, dirty-state reporting, and the RPC handlers behind the MCP tools.
//
// Coordinates exposed to MCP clients are "view points": the page as displayed
// at 100% zoom (rotation applied), origin top-left, y pointing down, 1 unit =
// 1 PDF point. render_page at scale s yields an image where pixel = point * s.

import { t } from "./strings.mjs";
import { xfaFields, describeXfaField, xfaStorageValues, acroStorageValues } from "./forms.mjs";

const app = window.PDFViewerApplication;
const api = window.pdfstar;
await app.initializedPromise;
const { AnnotationMode, PixelsPerInch } = globalThis.pdfjsLib;
const tr = (key, vars) => t(api.language(), key, vars);

let currentName = null;
let suppressSave = false;
let saveAsNext = false;
let pendingSave = null;
let reloading = false; // inside reload(): the document is briefly gone, then reopened
const editHistory = []; // bytes before each MCP edit, for undo_last_edit

// ---------- small UI helpers ----------

const toast = (() => {
  const el = document.createElement("div");
  el.id = "pdfstarToast";
  document.body.append(el);
  let timer;
  return (message, ms = 2600) => {
    el.textContent = message;
    el.classList.add("visible");
    clearTimeout(timer);
    if (ms) timer = setTimeout(() => el.classList.remove("visible"), ms);
  };
})();

function askText(message, value = "") {
  return new Promise((resolve) => {
    const dlg = document.createElement("dialog");
    dlg.id = "pdfstarPrompt";
    dlg.innerHTML = `<form method="dialog"><label></label><input type="text"><menu>
      <button value="cancel" type="button"></button><button value="ok" class="primary"></button></menu></form>`;
    dlg.querySelector('button[value="cancel"]').textContent = tr("prompt.cancel");
    dlg.querySelector('button[value="ok"]').textContent = tr("prompt.ok");
    dlg.querySelector("label").textContent = message;
    const input = dlg.querySelector("input");
    input.value = value;
    dlg.querySelector('button[value="cancel"]').onclick = () => dlg.close("cancel");
    dlg.addEventListener("close", () => {
      resolve(dlg.returnValue === "ok" ? input.value : null);
      dlg.remove();
    });
    document.body.append(dlg);
    dlg.showModal();
    input.select();
  });
}

// "1-3, 7, 10-" -> [1,2,3,7,10,...numPages]
function parseRange(spec, numPages) {
  const pages = [];
  for (const part of String(spec).split(",").map((s) => s.trim()).filter(Boolean)) {
    const m = part.match(/^(\d*)\s*-\s*(\d*)$/);
    if (m) {
      const a = m[1] ? +m[1] : 1, b = m[2] ? +m[2] : numPages;
      for (let i = a; i <= b; i++) pages.push(i);
    } else if (/^\d+$/.test(part)) pages.push(+part);
    else throw new Error(`Invalid page range: "${part}"`);
  }
  const bad = pages.find((p) => p < 1 || p > numPages);
  if (bad) throw new Error(`Page ${bad} out of range 1-${numPages}`);
  return [...new Set(pages)];
}

function pagesParam(pages, numPages) {
  if (pages == null) return Array.from({ length: numPages }, (_, i) => i + 1);
  if (Array.isArray(pages)) return parseRange(pages.join(","), numPages);
  return parseRange(String(pages), numPages);
}

// ---------- document state ----------

function doc() {
  if (!app.pdfDocument) throw new Error("No document is loaded in this window");
  return app.pdfDocument;
}

function editorManager() {
  return app.pdfViewer._layerProperties?.annotationEditorUIManager ?? null;
}

function reportState() {
  api.reportState({
    loaded: !!app.pdfDocument,
    numPages: app.pagesCount || 0,
    page: app.page || null,
    dirty: !!app.pdfDocument && app._hasChanges(),
    title: currentName,
  });
}

const originalSetTitle = app.setTitle.bind(app);
app.setTitle = (title) => {
  originalSetTitle(currentName ?? title);
  reportState();
};

for (const evt of ["documentloaded", "pagechanging", "pagesinit", "annotationeditorstateschanged", "switchannotationeditormode"]) {
  app.eventBus.on(evt, () => queueMicrotask(reportState));
}

// The bytes as they should be written: native edits, then page reorganisation.
async function currentBytes() {
  editorManager()?.endCurrentEditing();
  const pdf = doc();
  if (app.pdfThumbnailViewer?.hasStructuralChanges()) {
    const { pageInfos, copyLevels } = app.pdfThumbnailViewer.getStructuralChanges();
    return pdf.extractPages(pageInfos, copyLevels);
  }
  return pdf.annotationStorage.size > 0 ? pdf.saveDocument() : pdf.getData();
}

// Reopen from new bytes or a URL while keeping page and zoom.
async function reload(source, { dirty }) {
  const page = app.page;
  const scale = app.pdfViewer.currentScaleValue;
  const pagesReady = new Promise((resolve) => app.eventBus.on("pagesinit", resolve, { once: true }));
  app.pdfDocument?.annotationStorage.resetModified();
  suppressSave = reloading = true;
  try {
    try {
      await app.open(source);
    } finally {
      suppressSave = false;
    }
    if (dirty) app._mergedDocumentNeedsSaving = true;
    else delete app._mergedDocumentNeedsSaving;
    await pagesReady;
    if (scale) {
      app.pdfViewer.currentScaleValue = scale;
      app.page = Math.min(page, app.pagesCount);
    }
  } finally {
    reloading = false;
  }
  app.setTitle();
}

// Page operations that renumber pages, after which saved positions point elsewhere.
const RENUMBERING = new Set(["delete", "reorder", "insert_pdf", "insert_blank"]);

async function edit(ops, message) {
  const before = await currentBytes();
  const { bytes, results } = await api.applyOps(before.slice(), ops);
  await commit(before, bytes, message);
  if (ops.some((o) => RENUMBERING.has(o.op))) nav.clear();
  return results;
}

// Shows `bytes` in place of `before`, which undo_last_edit can bring back.
async function commit(before, bytes, message) {
  editHistory.push(before);
  if (editHistory.length > 20) editHistory.shift();
  await reload({ data: bytes, filename: currentName ?? "document.pdf" }, { dirty: true });
  if (message) toast(`✦ ${message}`);
}

// Form filling through pdf.js rather than pdf-lib. pdf.js saves by appending an
// incremental update: the original bytes stay as they were, so an Adobe
// usage-rights signature over them still holds (Adobe Reader then keeps
// filling and validating enabled); it also writes encrypted files and the XFA
// datasets that Adobe reads instead of the AcroForm fields. `phases` are
// lists of [storage key, value], each saved before the next is stored.
async function fillThroughViewer(phases, message) {
  // Pages reorganised in the sidebar would be saved by rewriting the file
  // (extractPages), which is exactly what this path avoids.
  if (app.pdfThumbnailViewer?.hasStructuralChanges()) {
    throw new Error("Save or undo the page changes made in the sidebar before filling this form");
  }
  const wasDirty = app._hasChanges();
  const before = await currentBytes();
  let bytes = before;
  try {
    for (const [i, entries] of phases.entries()) {
      if (i > 0) await reload({ data: bytes, filename: currentName ?? "document.pdf" }, { dirty: true });
      for (const [key, value] of entries) doc().annotationStorage.setValue(key, value);
      bytes = await doc().saveDocument();
    }
  } catch (err) {
    // Values half stored, or the first phase already shown: go back to the
    // document as it was, or the next save would write a partial fill.
    await reload({ data: before, filename: currentName ?? "document.pdf" }, { dirty: wasDirty }).catch(() => {});
    throw err;
  }
  await commit(before, bytes, message);
}

// pdf-lib cannot write encrypted files, and fills only the AcroForm fields of
// a form that also carries XFA data, which Adobe would then show empty.
async function fillsInViewer() {
  const { info } = await doc().getMetadata();
  return !!(info?.IsXFAPresent || info?.EncryptFilterName);
}

function currentXfaFields() {
  const storage = doc().annotationStorage;
  return xfaFields(doc().allXfaHtml, (key) => storage.getRawValue(key)?.value);
}

async function allWidgets() {
  const out = [];
  for (let n = 1; n <= app.pagesCount; n++) {
    for (const a of await (await doc().getPage(n)).getAnnotations()) {
      if (a.subtype === "Widget" && a.fieldName) out.push({ ...a, page: n });
    }
  }
  return out;
}

// ---------- open / save plumbing ----------

app.downloadManager.download = async (data, _url, filename) => {
  if (suppressSave) return;
  const saveAs = saveAsNext;
  saveAsNext = false;
  const waiter = pendingSave;
  pendingSave = null;
  try {
    const bytes = data ?? (await doc().getData());
    const result = await api.save(bytes, { saveAs, filename: currentName ?? filename });
    if (!result.canceled) {
      currentName = result.path.split("/").pop();
      // Undo must not reach past a save: the history holds the bytes from
      // before each edit, so undoing a saved redaction would bring the text back.
      editHistory.length = 0;
      await reload({ url: result.url }, { dirty: false });
      toast(tr("toast.saved", { name: currentName }));
    }
    waiter?.resolve(result);
  } catch (err) {
    toast(tr("toast.saveFailed", { error: err.message }), 6000);
    waiter?.reject(err);
  }
};

async function save({ save_as = false } = {}) {
  if (!app.pdfDocument) throw new Error("Nothing to save");
  if (!save_as && !app._hasChanges()) {
    const path = await api.docPath();
    if (path) return { path, unchanged: true };
  }
  const done = new Promise((resolve, reject) => (pendingSave = { resolve, reject }));
  saveAsNext = save_as;
  await app.downloadOrSave();
  return done;
}

// pdf.js "Open" and drag-and-drop go through the main process, which knows real paths.
document.addEventListener("click", (e) => {
  if (e.target?.id === "fileInput") {
    e.preventDefault();
    api.openDialog();
  }
}, true);

window.addEventListener("drop", (e) => {
  const files = [...(e.dataTransfer?.files ?? [])].filter((f) => /\.pdf$/i.test(f.name));
  if (!files.length) return;
  e.preventDefault();
  e.stopPropagation();
  for (const f of files) api.openPath(api.pathForFile(f));
}, true);

// ---------- scroll mode ----------

const SCROLL_MODES = { vertical: 0, horizontal: 1, wrapped: 2, page: 3 };

const scrollToggle = (() => {
  const button = document.createElement("button");
  button.id = "pdfstarScrollToggle";
  button.className = "toolbarButton";
  button.type = "button";
  const span = document.createElement("span");
  button.append(span);
  const label = () => {
    span.textContent = tr("button.horizontalScroll");
    button.title = `${span.textContent} (⇧⌘H)`;
  };
  label();
  api.onLanguage(label);
  // pdf.js picks its locale once, when the window loads: say so on a switch.
  api.onLanguage(() => toast(tr("toast.languageLater"), 5000));
  button.addEventListener("click", () => setScrollMode(isHorizontal() ? "vertical" : "horizontal"));
  document.getElementById("secondaryToolbarToggle")?.before(button);
  return button;
})();

const isHorizontal = () => app.pdfViewer.scrollMode === SCROLL_MODES.horizontal;

function setScrollMode(mode) {
  const value = SCROLL_MODES[mode];
  if (value === undefined) throw new Error(`Unknown scroll mode: ${mode}`);
  app.eventBus.dispatch("switchscrollmode", { source: window, mode: value });
  return { scroll_mode: mode };
}

// Remember the choice, and reapply it when PDF Star reloads the document after an edit.
app.eventBus.on("scrollmodechanged", ({ mode }) => {
  scrollToggle.classList.toggle("toggled", mode === SCROLL_MODES.horizontal);
  window.PDFViewerApplicationOptions.set("scrollModeOnLoad", mode);
  try { localStorage.setItem("pdfstar.scrollMode", String(mode)); } catch {}
});

// A mouse wheel only scrolls vertically: in horizontal mode, turn it sideways
// when the pages fit the window height (otherwise vertical scrolling is needed).
app.appConfig.viewerContainer.addEventListener("wheel", (e) => {
  const c = app.appConfig.viewerContainer;
  if (!isHorizontal() || e.ctrlKey || e.metaKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
  if (c.scrollHeight > c.clientHeight + 1) return;
  e.preventDefault();
  c.scrollLeft += e.deltaY;
}, { passive: false });

// ---------- back / forward ----------

// pdf.js's own history is off (boot.js: disableHistory): it keeps positions in
// the window's URL history and starts over on every reload, i.e. after each
// edit. This one keeps them in memory, so Back still works after a highlight.
// pdf.js reports every jump to it: links, outline, thumbnails, the page box.
const nav = (() => {
  const back = [], forward = [];
  let pausedUntil = 0;
  let loading = false;
  const here = () => {
    app.pdfViewer.update(); // _location otherwise lags until the next animation frame
    const { pageNumber, top, left } = app.pdfViewer._location ?? {};
    return pageNumber ? { page: pageNumber, top, left } : null;
  };
  const same = (a, b) => a && b && a.page === b.page && Math.abs(a.top - b.top) < 1 && Math.abs(a.left - b.left) < 1;
  const show = ({ page, top, left }) => app.pdfViewer.scrollPageIntoView({
    pageNumber: Math.min(page, app.pdfLinkService.pagesCount),
    destArray: [null, { name: "XYZ" }, left, top, null],
    allowNegativeOffset: true,
  });
  const step = (from, to) => {
    const target = from.pop();
    if (!target) return false;
    const now = here();
    if (now) to.push(now);
    show(target);
    return true;
  };
  return {
    // Called by pdf.js just before a jump.
    pushCurrentPosition() {
      if (loading || Date.now() < pausedUntil) return;
      const now = here();
      if (!now) return;
      forward.length = 0;
      if (same(now, back.at(-1))) return;
      back.push(now);
      if (back.length > 100) back.shift();
    },
    push() {},
    pushPage() {},
    back: () => step(back, forward),
    forward: () => step(forward, back),
    clear() { back.length = forward.length = 0; },
    // Ignore jumps for a moment: pdf.js follows its own page edits with one.
    pause(ms) { pausedUntil = Date.now() + ms; },
    // pdf.js restores the view of a newly opened document through the link
    // service: those are not jumps the user made.
    set loading(value) { loading = value; },
  };
})();
app.pdfLinkService.setHistory(nav);

// Page edits made in pdf.js's thumbnail sidebar renumber pages, and its "add
// file" reopens the document without going through reload() (see app.open
// below): either way, the saved positions would point at other pages.
app.eventBus.on("pagesedited", () => {
  nav.clear();
  nav.pause(200);
});
{
  // pdf.js applies the initial view right before documentinit, and applies it
  // again once the pages are loaded (pagesloaded) when page sizes differ: wait
  // for both, in either order, then for the microtasks that follow.
  let waiting = new Set();
  const seen = (evt) => {
    waiting.delete(evt);
    if (!waiting.size) setTimeout(() => (nav.loading = false), 0);
  };
  app.eventBus.on("documentinit", () => seen("documentinit"));
  app.eventBus.on("pagesloaded", () => seen("pagesloaded"));
  const open = app.open.bind(app);
  app.open = async (...args) => {
    if (!reloading) nav.clear();
    nav.loading = true;
    waiting = new Set(["documentinit", "pagesloaded"]);
    try {
      return await open(...args);
    } catch (err) {
      nav.loading = false;
      throw err;
    }
  };
}

// ---------- thumbnail sidebar ----------

// pdf.js draws thumbnails on the main thread, in ~15 ms slices per frame, as
// soon as they scroll into view: on a long document the sidebar stutters. Hold
// new thumbnail renders until the sidebar has stopped scrolling for a moment.
{
  const THUMB_SETTLE_MS = 150;
  const thumbs = app.pdfThumbnailViewer;
  const forceRendering = thumbs.forceRendering.bind(thumbs);
  let scrolling = false;
  let settleTimer;
  thumbs.scrollableContainer.addEventListener("scroll", () => {
    scrolling = true;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      scrolling = false;
      app.pdfRenderingQueue.renderHighestPriority();
    }, THUMB_SETTLE_MS);
  }, { passive: true });
  thumbs.forceRendering = () => !scrolling && forceRendering();
}

// ---------- text & geometry ----------

const measureCtx = document.createElement("canvas").getContext("2d");

function viewportOf(page) {
  return page.getViewport({ scale: 1 });
}

// PDF-space rect -> view-space {x, y, width, height}
function toView(viewport, rect) {
  const [x1, y1] = viewport.convertToViewportPoint(rect[0], rect[1]);
  const [x2, y2] = viewport.convertToViewportPoint(rect[2], rect[3]);
  const r = (v) => Math.round(v * 10) / 10;
  return { x: r(Math.min(x1, x2)), y: r(Math.min(y1, y2)), width: r(Math.abs(x2 - x1)), height: r(Math.abs(y2 - y1)) };
}

// view-space {x, y, width, height} -> PDF-space [x1, y1, x2, y2]
function toPdf(viewport, { x, y, width, height }) {
  const [ax, ay] = viewport.convertToPdfPoint(x, y);
  const [bx, by] = viewport.convertToPdfPoint(x + width, y + height);
  return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
}

async function textContent(n) {
  const page = await doc().getPage(n);
  const content = await page.getTextContent();
  return { page, items: content.items, styles: content.styles };
}

function itemsToText(items) {
  return items.map((it) => it.str + (it.hasEOL ? "\n" : "")).join("").replace(/[ \t]+\n/g, "\n").trim();
}

// Flatten a page's text into a searchable string, remembering where each char came from.
function buildIndex(items) {
  let text = "";
  const map = [];
  let lastSpace = true;
  items.forEach((it, k) => {
    [...it.str].forEach((ch, j) => {
      if (/\s/.test(ch)) {
        if (!lastSpace) { text += " "; map.push([k, j]); lastSpace = true; }
        return;
      }
      for (const c of ch.normalize("NFKC").toLowerCase()) { text += c; map.push([k, j]); }
      lastSpace = false;
    });
    if ((it.hasEOL || it.str === "") && !lastSpace) { text += " "; map.push([k, -1]); lastSpace = true; }
  });
  return { text, map };
}

const normalizeQuery = (q) => q.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

// Width-accurate offset of char j inside a text item, using the item's font.
function charOffset(item, style, j) {
  if (j <= 0) return 0;
  if (j >= item.str.length) return item.width;
  // pdf.js registers embedded fonts under item.fontName once a page using them
  // has rendered; fall back to the generic family otherwise.
  measureCtx.font = `100px "${item.fontName}", ${style?.fontFamily ?? "sans-serif"}`;
  const full = measureCtx.measureText(item.str).width;
  return full > 0 ? (measureCtx.measureText(item.str.slice(0, j)).width / full) * item.width : (j / item.str.length) * item.width;
}

// PDF-space rects covering chars [j0, j1) of a text item.
function itemRect(item, style, j0, j1) {
  const [a, b, , , e, f] = item.transform;
  const h = item.height || Math.hypot(item.transform[2], item.transform[3]);
  const x0 = charOffset(item, style, j0), x1 = charOffset(item, style, j1);
  const ascent = style?.ascent ?? 0.8, descent = style?.descent ?? -0.2;
  const len = Math.hypot(a, b) || 1;
  const [ux, uy] = [a / len, b / len]; // text direction
  const [vx, vy] = [-uy, ux]; // "up"
  const corners = [[x0, descent * h], [x1, descent * h], [x0, ascent * h], [x1, ascent * h]]
    .map(([s, t]) => [e + ux * s + vx * t, f + uy * s + vy * t]);
  const xs = corners.map((c) => c[0]), ys = corners.map((c) => c[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

function matchRects(items, styles, map, start, end) {
  const rects = [];
  let k = null, j0 = 0, j1 = 0;
  const flush = () => {
    if (k !== null && j1 > j0) rects.push(itemRect(items[k], styles[items[k].fontName], j0, j1));
  };
  for (let i = start; i < end; i++) {
    const [ik, ij] = map[i];
    if (ij < 0) continue;
    if (ik !== k) { flush(); k = ik; j0 = ij; }
    j1 = ij + 1;
  }
  flush();
  return mergeLines(rects);
}

// Join rects that sit on the same line and touch, so one line = one rect.
function mergeLines(rects) {
  const out = [];
  for (const r of rects) {
    const prev = out.at(-1);
    const overlap = prev && Math.min(prev[3], r[3]) - Math.max(prev[1], r[1]);
    if (prev && overlap > 0.6 * Math.min(prev[3] - prev[1], r[3] - r[1]) && r[0] - prev[2] < 6) {
      out[out.length - 1] = [Math.min(prev[0], r[0]), Math.min(prev[1], r[1]), Math.max(prev[2], r[2]), Math.max(prev[3], r[3])];
    } else out.push(r);
  }
  return out;
}

async function findMatches(query, pages, { limit = 200, context = 60 } = {}) {
  const q = normalizeQuery(query);
  if (!q) throw new Error("Empty query");
  const results = [];
  for (const n of pages) {
    const { page, items, styles } = await textContent(n);
    const { text, map } = buildIndex(items);
    const viewport = viewportOf(page);
    let at = text.indexOf(q);
    while (at !== -1 && results.length < limit) {
      const rects = matchRects(items, styles, map, at, at + q.length);
      results.push({
        page: n,
        context: text.slice(Math.max(0, at - context), at + q.length + context),
        rects,
        view_rects: rects.map((r) => toView(viewport, r)),
      });
      at = text.indexOf(q, at + q.length);
    }
    if (results.length >= limit) break;
  }
  return results;
}

// Selected text in the viewer, grouped by page, with PDF-space rects per line.
function selectionByPage() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return [];
  const byPage = new Map();
  const views = Array.from({ length: app.pagesCount }, (_, i) => app.pdfViewer.getPageView(i));
  for (let r = 0; r < sel.rangeCount; r++) {
    for (const rect of sel.getRangeAt(r).getClientRects()) {
      if (rect.width < 1 || rect.height < 1) continue;
      const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
      const view = views.find((v) => {
        const b = v?.div.getBoundingClientRect();
        return b && cx >= b.left && cx <= b.right && cy >= b.top && cy <= b.bottom;
      });
      if (!view) continue;
      const box = (view.div.querySelector(".canvasWrapper") ?? view.div).getBoundingClientRect();
      const [ax, ay] = view.viewport.convertToPdfPoint(rect.left - box.left, rect.top - box.top);
      const [bx, by] = view.viewport.convertToPdfPoint(rect.right - box.left, rect.bottom - box.top);
      const entry = byPage.get(view.id) ?? { page: view.id, rects: [] };
      entry.rects.push([Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)]);
      byPage.set(view.id, entry);
    }
  }
  const text = sel.toString();
  return [...byPage.values()].map((e) => ({ ...e, rects: mergeLines(e.rects), text }));
}

// ---------- rendering ----------

async function renderPng(n, { scale = 1.5, region = null, maxSide = 2400 } = {}) {
  const page = await doc().getPage(n);
  const base = viewportOf(page);
  scale = Math.min(scale, maxSide / Math.max(base.width, base.height));
  if (region) {
    // Zooming into a region: allow a higher scale as only the region is kept.
    scale = Math.min(Math.max(scale, 3), maxSide / Math.max(region.width, region.height));
  }
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  await page.render({
    canvasContext: canvas.getContext("2d"),
    viewport,
    // "print" flattens annotations that pdf.js would otherwise draw on their own canvas (notes).
    intent: "print",
    annotationMode: AnnotationMode.ENABLE_STORAGE,
  }).promise;
  let out = canvas;
  if (region) {
    out = document.createElement("canvas");
    out.width = Math.ceil(region.width * scale);
    out.height = Math.ceil(region.height * scale);
    out.getContext("2d").drawImage(canvas, -region.x * scale, -region.y * scale);
  }
  const data = out.toDataURL("image/png").split(",")[1];
  return { data, width: out.width, height: out.height, scale, page_size: { width: base.width, height: base.height } };
}

const until = async (test, ms = 5000) => {
  for (const end = Date.now() + ms; !test(); await new Promise((r) => setTimeout(r, 50))) {
    if (Date.now() > end) throw new Error("Timed out waiting for the page to render");
  }
};
const RENDERING_FINISHED = 3; // pdf.js RenderingStates.FINISHED
const SCROLL_PAGE = 3; // pdf.js ScrollMode.PAGE: only the current page is in the DOM

// A pure XFA page is HTML that pdf.js lays out in the viewer, not canvas
// content: it is photographed as displayed, at a zoom where the area fits in
// the window, then the user's zoom and scroll position are put back.
async function renderXfaPng(n, { scale = 1.5, region = null } = {}) {
  const base = viewportOf(await doc().getPage(n));
  const area = region ?? { x: 0, y: 0, width: base.width, height: base.height };
  const viewer = app.pdfViewer, box = viewer.container;
  const fit = Math.min((box.clientWidth - 16) / area.width, (box.clientHeight - 16) / area.height);
  // A minimised or hidden window has no frame to capture.
  if (document.visibilityState === "hidden" || !(fit > 0)) {
    throw new Error("The PDF Star window must be visible (not minimised) to render a page of a dynamic XFA form");
  }
  const saved = { scale: viewer.currentScaleValue, page: viewer.currentPageNumber, top: box.scrollTop, left: box.scrollLeft };
  const pageMode = viewer.scrollMode === SCROLL_PAGE;
  const zoom = Math.min(scale / (window.devicePixelRatio || 1), fit);
  // Top-left of the area on screen: the page box starts inside its border.
  const origin = (view) => {
    const r = view.div.getBoundingClientRect();
    return { x: r.left + view.div.clientLeft + area.x * zoom, y: r.top + view.div.clientTop + area.y * zoom };
  };
  try {
    // `zoom` is CSS pixels per point; the viewer's 100% is 96/72 of them.
    viewer.currentScaleValue = String(zoom / PixelsPerInch.PDF_TO_CSS_UNITS);
    if (pageMode) viewer.currentPageNumber = n;
    const view = viewer.getPageView(n - 1);
    const at = origin(view), frame = box.getBoundingClientRect();
    box.scrollTop += at.y - frame.top - 8;
    box.scrollLeft += at.x - frame.left - 8;
    await until(() => view.renderingState === RENDERING_FINISHED && view.xfaLayer?.div);
    document.getElementById("pdfstarToast")?.classList.remove("visible");
    // capturePage takes the last frame the compositor drew, which can still
    // be the old zoom a few frames after the layout has changed.
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await new Promise((r) => setTimeout(r, 250));
    const { x, y } = origin(view);
    const shot = await api.capture({ x: Math.round(x), y: Math.round(y), width: Math.round(area.width * zoom), height: Math.round(area.height * zoom) });
    return { ...shot, scale: Math.round((shot.width / area.width) * 1000) / 1000, page_size: { width: base.width, height: base.height } };
  } finally {
    viewer.currentScaleValue = saved.scale;
    if (pageMode) viewer.currentPageNumber = saved.page;
    box.scrollTop = saved.top;
    box.scrollLeft = saved.left;
  }
}

// What a redaction did, in view coordinates.
async function redactionReport(results, matches = []) {
  const out = [];
  for (const [i, { page, rects, ...rest }] of results.entries()) {
    const viewport = viewportOf(await doc().getPage(page));
    out.push({ page, ...(matches[i] ? { context: matches[i].context } : {}), rects: rects.map((r) => toView(viewport, r)), ...rest });
  }
  return out;
}

// ---------- OCR ----------

async function ocrPages(pages, { langs, force = false } = {}) {
  const ops = [];
  const report = [];
  for (const [i, n] of pages.entries()) {
    const { items } = await textContent(n);
    const existing = items.map((it) => it.str).join("").trim().length;
    if (existing > 20 && !force) {
      report.push({ page: n, skipped: "already has text" });
      continue;
    }
    toast(tr("toast.ocrPage", { page: n, index: i + 1, total: pages.length }), 0);
    const { data, scale } = await renderPng(n, { scale: 3, maxSide: 4000 });
    const { text, words } = await api.ocr(data, langs);
    const viewport = viewportOf(await doc().getPage(n));
    const pdfWords = words.map((w) => ({
      text: w.text,
      rect: toPdf(viewport, { x: w.bbox.x0 / scale, y: w.bbox.y0 / scale, width: (w.bbox.x1 - w.bbox.x0) / scale, height: (w.bbox.y1 - w.bbox.y0) / scale }),
    }));
    if (pdfWords.length) ops.push({ op: "ocr_text", page: n, words: pdfWords });
    report.push({ page: n, words: words.length, text: text.trim() });
  }
  if (ops.length) await edit(ops, tr("toast.ocrDone", { count: ops.length }));
  else toast(tr("toast.ocrNothing"));
  return report;
}

// ---------- RPC handlers ----------

const colorNames = { yellow: "#FFE066", green: "#8CE99A", blue: "#74C0FC", pink: "#FCC2D7", red: "#FF8787", orange: "#FFC078", purple: "#D0BFFF" };
const color = (c) => colorNames[c] ?? c;
// Redaction fill: white by default (the page as if never written on), or none.
const fillColor = (f = "white") => (f === "none" ? null : ({ white: "#FFFFFF", black: "#000000" })[f] ?? color(f));

function requirePage(n) {
  if (!Number.isInteger(n) || n < 1 || n > app.pagesCount) throw new Error(`Page ${n} out of range 1-${app.pagesCount}`);
  return n;
}

async function pdfRectFor(n, box) {
  return toPdf(viewportOf(await doc().getPage(requirePage(n))), box);
}

const handlers = {
  async load_url({ url, path }) {
    currentName = path.split("/").pop();
    await reload({ url }, { dirty: false });
    editHistory.length = 0;
    nav.clear();
    return { pages: app.pagesCount };
  },

  async get_view_state() {
    const pdf = doc();
    const { info } = await pdf.getMetadata();
    const sel = window.getSelection()?.toString() || null;
    return {
      path: await api.docPath(),
      title: info?.Title || null,
      author: info?.Author || null,
      pages: app.pagesCount,
      current_page: app.page,
      visible_pages: app.pdfViewer._getVisiblePages().views.map((v) => v.id),
      zoom: app.pdfViewer.currentScaleValue,
      unsaved_changes: app._hasChanges(),
      selection: sel,
      has_form: !!(info?.IsAcroFormPresent || info?.IsXFAPresent),
      // "dynamic": laid out from XFA alone; "static": XFA over AcroForm fields.
      xfa: pdf.isPureXfa ? "dynamic" : info?.IsXFAPresent ? "static" : null,
    };
  },

  async get_selection() {
    const parts = selectionByPage();
    if (!parts.length) return { text: null };
    return { text: parts[0].text, pages: parts.map((p) => p.page) };
  },

  async read_text({ pages }) {
    const list = pagesParam(pages ?? String(app.page), app.pagesCount);
    if (list.length > 50) throw new Error("At most 50 pages per call");
    const out = [];
    for (const n of list) out.push({ page: n, text: itemsToText((await textContent(n)).items) });
    return out;
  },

  async search({ query, pages, limit = 50, show_in_viewer = true }) {
    const matches = await findMatches(query, pagesParam(pages, app.pagesCount), { limit });
    if (show_in_viewer) {
      app.eventBus.dispatch("find", { source: window, type: "", query, caseSensitive: false, entireWord: false, highlightAll: true, findPrevious: false, matchDiacritics: false });
    }
    return { count: matches.length, matches: matches.map(({ page, context, view_rects }) => ({ page, context, rects: view_rects })) };
  },

  async render_page({ page, scale, region }) {
    const n = requirePage(page ?? app.page);
    return doc().isPureXfa ? renderXfaPng(n, { scale, region }) : renderPng(n, { scale, region });
  },

  async get_outline() {
    const pdf = doc();
    const outline = (await pdf.getOutline()) ?? [];
    const flat = [];
    const walk = async (nodes, depth) => {
      for (const node of nodes) {
        let page = null;
        try {
          const dest = typeof node.dest === "string" ? await pdf.getDestination(node.dest) : node.dest;
          if (dest?.[0]) page = typeof dest[0] === "object" ? (await pdf.getPageIndex(dest[0])) + 1 : dest[0] + 1;
        } catch {}
        flat.push({ depth, title: node.title, page });
        await walk(node.items ?? [], depth + 1);
      }
    };
    await walk(outline, 0);
    return flat;
  },

  async list_annotations({ pages, include_links = false }) {
    const out = [];
    for (const n of pagesParam(pages, app.pagesCount)) {
      const page = await doc().getPage(n);
      const viewport = viewportOf(page);
      for (const a of await page.getAnnotations()) {
        if (a.subtype === "Widget" || a.subtype === "Popup" || (a.subtype === "Link" && !include_links)) continue;
        out.push({
          id: a.id,
          page: n,
          type: a.subtype,
          contents: a.contentsObj?.str || null,
          author: a.titleObj?.str || null,
          rect: toView(viewport, a.rect),
          color: a.color ? `#${[...a.color].map((c) => c.toString(16).padStart(2, "0")).join("")}` : null,
          ...(a.url ? { url: a.url } : {}),
        });
      }
    }
    return out;
  },

  // Built from widget annotations: pdf.js's getFieldObjects() misses fields
  // in some files (e.g. ones written by pdf-lib). A pure XFA form has no
  // widgets: its fields come from the layout pdf.js made of it.
  async get_form_fields() {
    if (doc().isPureXfa) return currentXfaFields().map(describeXfaField);
    const storage = doc().annotationStorage;
    const fields = new Map();
    for (const a of await allWidgets()) {
      if (a.pushButton) continue;
      const live = storage.getRawValue(a.id)?.value;
      const type = a.fieldType === "Tx" ? "text"
        : a.fieldType === "Ch" ? (a.combo ? "dropdown" : "list")
        : a.fieldType === "Sig" ? "signature"
        : a.radioButton ? "radio" : "checkbox";
      const field = fields.get(a.fieldName) ?? { name: a.fieldName, type, value: null, page: a.page, read_only: !!a.readOnly };
      if (a.alternativeText && !field.label && type !== "radio") field.label = a.alternativeText;
      if (type === "radio") {
        field.options = [...(field.options ?? []), a.buttonValue];
        const on = live ?? a.fieldValue === a.buttonValue;
        if (on === true || (typeof on === "string" && on === a.buttonValue)) field.value = a.buttonValue;
      } else if (type === "checkbox") {
        field.value = live ?? (a.fieldValue != null && a.fieldValue !== "Off");
      } else {
        field.value = live ?? a.fieldValue ?? null;
        if (a.options) field.options = a.options.map((o) => o.exportValue ?? o.displayValue);
      }
      fields.set(a.fieldName, field);
    }
    return [...fields.values()];
  },

  // ----- navigation -----

  // Through the link service, so Back returns to where the user was.
  go_to_page({ page }) {
    app.pdfLinkService.goToPage(requirePage(page));
    return { current_page: app.page };
  },

  // ----- Go menu -----

  // Keyboard shortcuts: quietly nothing in an empty window or mid-reload.
  go({ to }) {
    if (!app.pdfDocument || reloading) return;
    if (to === "next") app.pdfViewer.nextPage();
    else if (to === "previous") app.pdfViewer.previousPage();
    else if (to === "first") app.pdfLinkService.goToPage(1);
    else if (to === "last") app.pdfLinkService.goToPage(app.pdfLinkService.pagesCount);
    else if (to === "back") nav.back();
    else if (to === "forward") nav.forward();
    else throw new Error(`Unknown destination: ${to}`);
  },

  // pdfLinkService.pagesCount, not app.pagesCount: it follows sidebar page edits.
  async prompt_go_to_page() {
    if (!app.pdfDocument) return;
    const value = await askText(tr("prompt.goToPage", { count: app.pdfLinkService.pagesCount }), String(app.page));
    if (value == null || !app.pdfDocument) return;
    const spec = value.trim(), count = app.pdfLinkService.pagesCount;
    const page = app.pdfViewer.pageLabelToPageNumber(spec) || Number(spec); // a label ("iv") or a number
    if (!Number.isInteger(page) || page < 1 || page > count) return toast(tr("toast.noSuchPage", { page: spec, count }));
    app.pdfLinkService.goToPage(page);
  },

  set_zoom({ zoom }) {
    if (zoom === "in") app.zoomIn();
    else if (zoom === "out") app.zoomOut();
    else app.pdfViewer.currentScaleValue = typeof zoom === "number" ? String(zoom) : zoom;
    return { zoom: app.pdfViewer.currentScaleValue };
  },

  set_scroll_mode({ mode }) { return setScrollMode(mode); },
  toggle_scroll_mode() { return setScrollMode(isHorizontal() ? "vertical" : "horizontal"); },

  toggle_sidebar() { app.viewsManager?.toggle(); },
  open_find() { app.findBar?.open(); },
  print() { app.triggerPrinting(); },

  undo() {
    const m = editorManager();
    if (m?.hasSomethingToUndo()) m.undo();
    else return handlers.undo_last_edit();
  },
  redo() { editorManager()?.redo(); },

  // ----- annotations -----

  async highlight_text({ query, pages, occurrence, color: c = "yellow", comment }) {
    let matches = await findMatches(query, pagesParam(pages, app.pagesCount));
    if (!matches.length) throw new Error(`"${query}" not found`);
    if (occurrence != null) {
      const m = matches[occurrence - 1];
      if (!m) throw new Error(`Only ${matches.length} occurrence(s) of "${query}"`);
      matches = [m];
    }
    if (matches.length > 100) throw new Error(`${matches.length} matches: narrow with pages or occurrence`);
    const ops = matches.map((m) => ({ op: "highlight", page: m.page, rects: m.rects, color: color(c), contents: comment }));
    const results = await edit(ops, tr("edit.highlightText", { query, count: matches.length }));
    return { highlighted: matches.map((m, i) => ({ page: m.page, id: results[i]?.id, context: m.context })) };
  },

  async highlight_selection({ color: c = "yellow", comment, interactive = false, selection }) {
    const parts = selection ?? selectionByPage();
    if (!parts.length) {
      if (interactive) return toast(tr("toast.selectToHighlight"));
      throw new Error("Nothing is selected in the viewer");
    }
    const ops = parts.map((p) => ({ op: "highlight", page: p.page, rects: p.rects, color: color(c), contents: comment }));
    window.getSelection().removeAllRanges();
    await edit(ops, tr("edit.highlightSelection"));
    return { text: parts[0].text, pages: parts.map((p) => p.page) };
  },

  async highlight_area({ page, rects, color: c = "yellow", comment }) {
    const pdfRects = await Promise.all(rects.map((r) => pdfRectFor(page, r)));
    const [res] = await edit([{ op: "highlight", page, rects: pdfRects, color: color(c), contents: comment }], tr("edit.highlightArea"));
    return res;
  },

  async add_note({ page, x, y, text, color: c }) {
    const [px, , , py] = await pdfRectFor(page, { x, y, width: 0, height: 0 });
    const [res] = await edit([{ op: "note", page, x: px, y: py, contents: text, color: color(c) }], tr("edit.note"));
    return res;
  },

  async add_text({ page, x, y, width = 200, height, text, font_size = 12, color: c }) {
    const lines = String(text).split("\n").length;
    const h = height ?? Math.max(font_size * 1.4 * lines + 4, font_size * 2);
    const rect = await pdfRectFor(page, { x, y, width, height: h });
    const [res] = await edit([{ op: "freetext", page, rect, text, fontSize: font_size, color: color(c) }], tr("edit.text"));
    return res;
  },

  async add_image({ page, x, y, width, height, path }) {
    const rect = await pdfRectFor(page, { x, y, width, height });
    await edit([{ op: "image", page, rect, path }], tr("edit.image"));
    return { placed: true };
  },

  async delete_annotation({ page, id }) {
    await edit([{ op: "delete_annotation", page: requirePage(page), id }], tr("edit.deleteAnnotation"));
    return { deleted: id };
  },

  async fill_form({ values, flatten = false }) {
    if (doc().isPureXfa || (await fillsInViewer())) {
      if (flatten) throw new Error("flatten is not available for XFA or encrypted forms");
      const phases = doc().isPureXfa
        ? [xfaStorageValues(currentXfaFields(), values).map(([key, value]) => [key, { value }])]
        : acroStorageValues(await allWidgets(), values);
      await fillThroughViewer(phases, tr("edit.fillForm"));
      return { filled: Object.keys(values) };
    }
    const [res] = await edit([{ op: "fill_form", values, flatten }], tr("edit.fillForm"));
    return res;
  },

  // ----- redaction -----
  // Removes the content itself (see src/main/redact.js), not a cover on top.

  async redact_text({ query, pages, matches: picks, fill }) {
    let matches = await findMatches(query, pagesParam(pages, app.pagesCount), { limit: 1000 });
    if (!matches.length) throw new Error(`"${query}" not found`);
    if (picks?.length) {
      const bad = picks.find((i) => !matches[i - 1]);
      if (bad != null) throw new Error(`No match ${bad}: only ${matches.length} match(es) of "${query}"`);
      matches = [...new Set(picks)].map((i) => matches[i - 1]);
    }
    if (matches.length > 200) throw new Error(`${matches.length} matches: narrow with pages or matches`);
    const ops = matches.map((m) => ({ op: "redact", page: m.page, rects: m.rects, text: query, fill: fillColor(fill) }));
    const results = await edit(ops, tr("edit.redactText", { query, count: matches.length }));
    return { redacted: await redactionReport(results, matches) };
  },

  async redact_area({ page, x, y, width, height, fill }) {
    const rect = await pdfRectFor(page, { x, y, width, height });
    const results = await edit([{ op: "redact", page, rects: [rect], fill: fillColor(fill) }], tr("edit.redactArea"));
    return (await redactionReport(results))[0];
  },

  async redact_selection({ fill, interactive = false, selection }) {
    const parts = selection ?? selectionByPage();
    if (!parts.length) {
      if (interactive) return toast(tr("toast.selectToRedact"));
      throw new Error("Nothing is selected in the viewer");
    }
    const ops = parts.map((p) => ({ op: "redact", page: p.page, rects: p.rects, snap: true, fill: fillColor(fill) }));
    window.getSelection().removeAllRanges();
    const results = await edit(ops, tr("edit.redactSelection"));
    return { text: parts[0].text, redacted: await redactionReport(results) };
  },

  // ----- pages -----

  async rotate_pages({ pages, degrees = 90 }) {
    await edit([{ op: "rotate", pages: pagesParam(pages, app.pagesCount), degrees }], tr("edit.rotate"));
    return { pages: app.pagesCount };
  },

  async delete_pages({ pages }) {
    await edit([{ op: "delete", pages: pagesParam(pages, app.pagesCount) }], tr("edit.delete"));
    return { pages: app.pagesCount };
  },

  // Move `pages` (kept in order) so the first lands at position `to` in the result.
  async move_pages({ pages, to }) {
    const moving = pagesParam(pages, app.pagesCount);
    const rest = Array.from({ length: app.pagesCount }, (_, i) => i + 1).filter((p) => !moving.includes(p));
    const at = Math.max(0, Math.min(to - 1, rest.length));
    const order = [...rest.slice(0, at), ...moving, ...rest.slice(at)];
    await edit([{ op: "reorder", order }], tr("edit.move"));
    return { order };
  },

  async reorder_pages({ order }) {
    await edit([{ op: "reorder", order }], tr("edit.reorder"));
    return { order };
  },

  async insert_pdf({ path, pages, at }) {
    const [res] = await edit([{ op: "insert_pdf", source: path, pages: pages && pagesParam(pages, 10_000), at }], tr("edit.insertPdf"));
    return { ...res, pages: app.pagesCount };
  },

  async insert_blank_page({ at, width, height }) {
    await edit([{ op: "insert_blank", at, width, height }], tr("edit.insertBlank"));
    return { pages: app.pagesCount };
  },

  async extract_pages({ pages, output, overwrite }) {
    return api.extract(await currentBytes(), pagesParam(pages, app.pagesCount), output, overwrite);
  },

  async prompt_extract() {
    const spec = await askText(tr("prompt.extract"), String(app.page));
    if (spec == null) return;
    const res = await handlers.extract_pages({ pages: spec });
    if (res?.path) toast(tr("toast.extracted", { name: res.path.split("/").pop() }));
  },

  async ocr({ pages, langs = ["eng", "fra"], force = false, interactive = false }) {
    if (interactive) {
      const spec = await askText(tr("prompt.ocr"), `1-${app.pagesCount}`);
      if (spec == null) return;
      pages = spec;
    }
    return ocrPages(pagesParam(pages, app.pagesCount), { langs, force });
  },

  async undo_last_edit() {
    const prev = editHistory.pop();
    if (!prev) throw new Error("No PDF Star edit to undo");
    await reload({ data: prev, filename: currentName ?? "document.pdf" }, { dirty: true });
    nav.clear(); // the undone edit may have renumbered pages
    toast(tr("toast.undone"));
    return { pages: app.pagesCount };
  },

  save,
};

// Calls that read the document, rewrite it and reload it run one at a time,
// in arrival order: two edits started together would both start from the same
// bytes, and the second reload would drop the first edit.
const SERIAL = new Set([
  "load_url", "save", "undo", "redo", "undo_last_edit", "ocr",
  "highlight_text", "highlight_selection", "highlight_area", "add_note", "add_text", "add_image",
  "delete_annotation", "fill_form", "redact_text", "redact_area", "redact_selection",
  "rotate_pages", "delete_pages", "move_pages", "reorder_pages", "insert_pdf", "insert_blank_page",
]);
const SELECTION_METHODS = new Set(["highlight_selection", "redact_selection"]);
let queue = Promise.resolve();

api.onRpc(async (method, params) => {
  const handler = handlers[method];
  if (!handler) throw new Error(`Unknown method: ${method}`);
  // The selection as it is now, not when the queue gets to the call: by then an
  // earlier edit's reload may have cleared it, or the user selected something else.
  if (SELECTION_METHODS.has(method)) params = { ...params, selection: selectionByPage() };
  const run = async () => (await handler(params ?? {})) ?? { ok: true };
  // render_page on a dynamic XFA form changes the zoom and scroll for a
  // moment: a reload meanwhile would keep that zoom, and two such renders
  // would each "restore" the other's.
  const serial = SERIAL.has(method) || (method === "render_page" && !!app.pdfDocument?.isPureXfa);
  if (!serial) return run();
  const result = queue.then(run, run);
  queue = result.catch(() => {});
  return result;
});
api.ready();
reportState();
