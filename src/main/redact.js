// True redaction with PDFium (WebAssembly build from @embedpdf/pdfium): the
// glyphs, image pixels and vector shapes under an area are taken out of the
// page content, not painted over. pdf-lib can rewrite a page but cannot tell
// which glyph of a string sits where; PDFium can. Coordinates are PDF user
// space (origin bottom-left, unrotated page, points); pages are 1-based.
import fs from "node:fs";
import { createRequire } from "node:module";
import { init } from "@embedpdf/pdfium";

const FPDF_ANNOT_REDACT = 28;

let pdfium = null;
async function engine() {
  if (!pdfium) {
    pdfium = (async () => {
      const wasm = fs.readFileSync(createRequire(import.meta.url).resolve("@embedpdf/pdfium/pdfium.wasm"));
      const m = await init({ wasmBinary: wasm });
      m.PDFiumExt_Init();
      return m;
    })();
  }
  return pdfium;
}

// Same normalisation as the viewer's search (bridge.mjs), so a query that
// `search` finds is found here too.
const normalizeQuery = (q) => q.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

function overlapArea(a, b) {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  return w > 0 && h > 0 ? w * h : 0;
}

const normRect = (r) => [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])];

// The characters of a page as PDFium sees them, with their boxes, plus a
// searchable string mapping each character back to its index.
//   box: the glyph's own (tight) box, which is what PDFium hit-tests when it
//   redacts; loose: the box of its line slot (advance x font height).
function readChars(m, textPage, heap) {
  const count = m.FPDFText_CountChars(textPage);
  const chars = [];
  for (let i = 0; i < count; i++) {
    const code = m.FPDFText_GetUnicode(textPage, i);
    let ch = String.fromCharCode(code);
    if (code >= 0xd800 && code < 0xdc00 && i + 1 < count) {
      ch += String.fromCharCode(m.FPDFText_GetUnicode(textPage, i + 1));
    } else if (code >= 0xdc00 && code < 0xe000) ch = "";
    m.FPDFText_GetCharBox(textPage, i, heap, heap + 8, heap + 16, heap + 24);
    const [l, r, b, t] = [0, 8, 16, 24].map((o) => m.pdfium.getValue(heap + o, "double"));
    m.FPDFText_GetLooseCharBox(textPage, i, heap + 32);
    const [ll, lt, lr, lb] = [0, 4, 8, 12].map((o) => m.pdfium.getValue(heap + 32 + o, "float"));
    const generated = !!m.FPDFText_IsGenerated(textPage, i);
    chars.push({ ch, ink: !generated && !!ch.trim(), box: [l, b, r, t], loose: [ll, lb, lr, lt] });
  }
  let text = "";
  const map = [];
  let lastSpace = true;
  chars.forEach((c, i) => {
    if (!c.ink) {
      if (!lastSpace) { text += " "; map.push(-1); lastSpace = true; }
      return;
    }
    for (const x of c.ch.normalize("NFKC").toLowerCase()) { text += x; map.push(i); }
    lastSpace = false;
  });
  return { chars, text, map };
}

const inside = ([x, y], [l, b, r, t], e = 0) => x >= l - e && x <= r + e && y >= b - e && y <= t + e;
const hits = (a, b) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];

// One rect per line for the shown and painted area: the characters' boxes,
// stretched to the line's height as far as no other character is reached.
function lineRects(chars, targets) {
  const set = new Set(targets);
  const rects = [];
  let loose = null;
  for (const i of [...set].sort((a, b) => a - b)) {
    const { box } = chars[i];
    const prev = rects.at(-1);
    const overlap = prev && Math.min(prev[3], box[3]) - Math.max(prev[1], box[1]);
    if (prev && overlap > 0.3 * Math.min(prev[3] - prev[1], box[3] - box[1]) && box[0] >= prev[0] - 1) {
      rects[rects.length - 1] = [Math.min(prev[0], box[0]), Math.min(prev[1], box[1]), Math.max(prev[2], box[2]), Math.max(prev[3], box[3])];
      loose[loose.length - 1] = [Math.min(loose.at(-1)[0], chars[i].loose[1]), Math.max(loose.at(-1)[1], chars[i].loose[3])];
    } else {
      rects.push([...box]);
      (loose ??= []).push([chars[i].loose[1], chars[i].loose[3]]);
    }
  }
  return rects.map(([l, b, r, t], k) => {
    let [bottom, top] = [Math.min(b, loose[k][0]), Math.max(t, loose[k][1])];
    for (const [j, c] of chars.entries()) {
      if (!c.ink || set.has(j) || c.box[2] <= l || c.box[0] >= r) continue;
      if (c.box[3] <= b && c.box[3] > bottom) bottom = c.box[3];
      if (c.box[1] >= t && c.box[1] < top) top = c.box[1];
    }
    return [l, bottom, r, top];
  });
}

// What PDFium is given for snapped characters: a dot inside each glyph's box
// where no other glyph's box reaches, so that a kerned or italic neighbour, or
// a descender from the line above, is not taken along.
function probes(chars, targets) {
  const set = new Set(targets);
  const others = chars.filter((c, j) => c.ink && !set.has(j));
  const steps = [0.5, 0.3, 0.7, 0.15, 0.85];
  return [...set].map((i) => {
    const [l, b, r, t] = chars[i].box;
    const near = others.filter((c) => hits(c.box, chars[i].box));
    let dot = [(l + r) / 2, (b + t) / 2];
    search: for (const fy of steps) {
      for (const fx of steps) {
        const p = [l + fx * (r - l), b + fy * (t - b)];
        if (!near.some((c) => inside(p, c.box, 0.1))) { dot = p; break search; }
      }
    }
    return [dot[0] - 0.05, dot[1] - 0.05, dot[0] + 0.05, dot[1] + 0.05];
  });
}

// The line's rect, pulled back from any other glyph it reaches: given to
// PDFium as well, so that what lies under the text (the scan behind an OCR
// layer, an underline) goes too, and no neighbour with it.
function clearance(rect, chars, set) {
  let [l, b, r, t] = rect;
  for (const [j, c] of chars.entries()) {
    if (!c.ink || set.has(j) || !hits(c.box, [l, b, r, t])) continue;
    const [cx, cy] = [(c.box[0] + c.box[2]) / 2, (c.box[1] + c.box[3]) / 2];
    const [mx, my] = [(l + r) / 2, (b + t) / 2];
    if (Math.abs(cx - mx) / (r - l) >= Math.abs(cy - my) / (t - b)) {
      if (cx < mx) l = c.box[2] + 0.1; else r = c.box[0] - 0.1;
    } else if (cy < my) b = c.box[3] + 0.1; else t = c.box[1] - 0.1;
    if (r <= l || t <= b) return null;
  }
  return [l, b, r, t];
}

// Turns approximate rects (from the viewer's text layer) into the exact boxes
// of the characters they designate, so neighbouring characters survive and no
// edge character is left half-covered. PDFium removes every glyph that
// touches a rect, so precision matters. Returns the rects to show and fill,
// the probes to give PDFium, and how it snapped: "text" (the query's own
// characters), "chars" (those whose centre lies in the rects) or "none"
// (the rects as given, for areas: everything they touch goes).
function snap(page, job, used) {
  const hints = job.rects.map(normRect);
  const done = (targets, snapped) => {
    const rects = lineRects(page.chars, targets);
    const clear = rects.map((r) => clearance(r, page.chars, new Set(targets))).filter(Boolean);
    return { rects, probes: [...probes(page.chars, targets), ...clear], snapped };
  };
  if (!job.text && !job.snap) return { rects: hints, probes: hints, snapped: "none" };
  if (job.text) {
    const q = normalizeQuery(job.text);
    let best = null;
    for (let at = q ? page.text.indexOf(q) : -1; at !== -1; at = page.text.indexOf(q, at + 1)) {
      if (used.has(at)) continue;
      const targets = page.map.slice(at, at + q.length).filter((i) => i >= 0);
      const score = lineRects(page.chars, targets).reduce((s, r) => s + hints.reduce((t, h) => t + overlapArea(r, h), 0), 0);
      if (score > 0 && (!best || score > best.score)) best = { at, targets, score };
    }
    if (best) {
      used.add(best.at);
      return done(best.targets, "text");
    }
  }
  const centred = page.chars.flatMap((c, i) => (c.ink && hints.some((h) =>
    inside([(c.box[0] + c.box[2]) / 2, (c.box[1] + c.box[3]) / 2], h)) ? [i] : []));
  if (centred.length) return done(centred, "chars");
  return { rects: hints, probes: hints, snapped: "none" };
}

// jobs: [{ page, rects: [[x1, y1, x2, y2], ...], text?, snap? }]
//   text: the words the rects are meant to cover (a search match): the rects
//   are snapped to those characters. snap: snap to the characters inside the
//   rects (a selection). Neither: the rects are redacted as given (an area).
// Returns the rewritten file (full rewrite, no incremental update) and, per
// job, the rects actually redacted.
export async function redactWithPdfium(bytes, jobs) {
  const m = await engine();
  const { malloc, free } = m.pdfium.wasmExports;
  const filePtr = malloc(bytes.length);
  m.pdfium.HEAPU8.set(bytes, filePtr);
  const heap = malloc(64);
  const docPtr = m.FPDF_LoadMemDocument(filePtr, bytes.length, "");
  try {
    if (!docPtr) throw new Error(`PDFium could not open the document (error ${m.FPDF_GetLastError()})`);
    const results = new Array(jobs.length);
    const byPage = new Map();
    jobs.forEach((job, k) => byPage.set(job.page, [...(byPage.get(job.page) ?? []), k]));
    for (const [n, ks] of byPage) {
      const pagePtr = m.FPDF_LoadPage(docPtr, n - 1);
      if (!pagePtr) throw new Error(`PDFium could not load page ${n}`);
      try {
        const textPage = m.FPDFText_LoadPage(pagePtr);
        const page = readChars(m, textPage, heap);
        m.FPDFText_ClosePage(textPage);
        const used = new Set();
        for (const k of ks) {
          const { probes: marks, ...result } = snap(page, jobs[k], used);
          results[k] = result;
          for (const [l, b, r, t] of marks) {
            const annot = m.FPDFPage_CreateAnnot(pagePtr, FPDF_ANNOT_REDACT);
            // FS_RECTF: left, top, right, bottom
            [l, t, r, b].forEach((v, i) => m.pdfium.setValue(heap + 32 + 4 * i, v, "float"));
            const ok = annot && m.FPDFAnnot_SetRect(annot, heap + 32);
            if (annot) m.FPDFPage_CloseAnnot(annot);
            if (!ok) throw new Error(`PDFium could not mark an area on page ${n}`);
          }
        }
        if (!m.EPDFPage_ApplyRedactions(pagePtr) || !m.FPDFPage_GenerateContent(pagePtr)) {
          throw new Error(`PDFium could not apply the redaction on page ${n}`);
        }
      } finally {
        m.FPDF_ClosePage(pagePtr);
      }
    }
    const writer = m.PDFiumExt_OpenFileWriter();
    try {
      if (!m.PDFiumExt_SaveAsCopy(docPtr, writer)) throw new Error("PDFium could not write the document");
      const size = m.PDFiumExt_GetFileWriterSize(writer);
      const out = malloc(size);
      m.PDFiumExt_GetFileWriterData(writer, out, size);
      const data = m.pdfium.HEAPU8.slice(out, out + size);
      free(out);
      return { bytes: data, results };
    } finally {
      m.PDFiumExt_CloseFileWriter(writer);
    }
  } finally {
    if (docPtr) m.FPDF_CloseDocument(docPtr);
    free(heap);
    free(filePtr);
  }
}
