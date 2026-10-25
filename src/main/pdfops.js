// Structural and annotation edits applied with pdf-lib. Every op works in PDF
// user space (origin bottom-left, unrotated page, points); the renderer converts
// from on-screen coordinates before calling in. Page numbers are 1-based.
import fs from "node:fs/promises";
import {
  PDFDocument, PDFName, PDFString, PDFHexString, PDFNumber, PDFRef,
  StandardFonts, degrees,
  pushGraphicsState, popGraphicsState, beginText, endText, setFontAndSize,
  setTextRenderingMode, TextRenderingMode, setTextMatrix, showText, setCharacterSqueeze,
} from "pdf-lib";

const AUTHOR = "PDF Star";

export async function applyOps(bytes, ops) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const results = [];
  for (const op of ops) {
    const fn = OPS[op.op];
    if (!fn) throw new Error(`Unknown op: ${op.op}`);
    results.push((await fn(doc, op)) ?? null);
  }
  return { bytes: await doc.save(), results };
}

function pageAt(doc, n) {
  const count = doc.getPageCount();
  if (!Number.isInteger(n) || n < 1 || n > count) throw new Error(`Page ${n} out of range 1-${count}`);
  return doc.getPage(n - 1);
}

function checkPages(doc, pages) {
  if (!Array.isArray(pages) || pages.length === 0) throw new Error("`pages` must be a non-empty array");
  pages.forEach((n) => pageAt(doc, n));
  return [...new Set(pages)];
}

function hexColor(color, fallback) {
  const hex = (color || fallback).replace("#", "");
  const v = parseInt(hex.length === 3 ? hex.replace(/./g, "$&$&") : hex, 16);
  return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
}

function pdfDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `D:${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

function baseAnnot(doc, page, subtype, rect, { contents, color }) {
  const dict = doc.context.obj({
    Type: "Annot",
    Subtype: subtype,
    Rect: rect,
    F: 4,
    P: page.ref,
    T: PDFHexString.fromText(AUTHOR),
    M: PDFString.of(pdfDate()),
    NM: PDFString.of(`pdfstar-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
  });
  if (contents) dict.set(PDFName.of("Contents"), PDFHexString.fromText(contents));
  if (color) dict.set(PDFName.of("C"), doc.context.obj(color));
  return dict;
}

function attach(doc, page, dict) {
  const ref = doc.context.register(dict);
  page.node.addAnnot(ref);
  return `${ref.objectNumber}R`;
}

function appearance(doc, bbox, content, resources = {}) {
  const stream = doc.context.stream(content, {
    Type: "XObject", Subtype: "Form", BBox: bbox, Resources: resources,
  });
  return doc.context.obj({ N: doc.context.register(stream) });
}

const n = (x) => +x.toFixed(2);

function wrapLines(font, text, size, maxWidth) {
  const lines = [];
  for (const para of String(text).split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/)) {
      const next = line ? `${line} ${word}` : word;
      if (line && font.widthOfTextAtSize(next, size) > maxWidth) {
        lines.push(line);
        line = word;
      } else line = next;
    }
    lines.push(line);
  }
  return lines;
}

// Helvetica is WinAnsi-encoded: drop characters it can't represent instead of failing.
function encodable(font, text) {
  return [...text].map((ch) => { try { font.encodeText(ch); return ch; } catch { return "?"; } }).join("");
}

const OPS = {
  rotate(doc, { pages, degrees: deg = 90 }) {
    if (deg % 90 !== 0) throw new Error("Rotation must be a multiple of 90");
    for (const p of checkPages(doc, pages)) {
      const page = pageAt(doc, p);
      page.setRotation(degrees((((page.getRotation().angle + deg) % 360) + 360) % 360));
    }
  },

  delete(doc, { pages }) {
    const list = checkPages(doc, pages);
    if (list.length >= doc.getPageCount()) throw new Error("Cannot delete every page");
    for (const p of list.sort((a, b) => b - a)) doc.removePage(p - 1);
  },

  // `order` is the full new sequence of current page numbers, e.g. [3,1,2].
  reorder(doc, { order }) {
    const count = doc.getPageCount();
    if (!Array.isArray(order) || order.length !== count || new Set(order).size !== count) {
      throw new Error(`\`order\` must be a permutation of 1-${count}`);
    }
    const pages = doc.getPages();
    for (let i = count - 1; i >= 0; i--) doc.removePage(i);
    order.forEach((p, i) => doc.insertPage(i, pages[p - 1]));
  },

  async insert_pdf(doc, { source, pages, at }) {
    const src = await PDFDocument.load(await fs.readFile(source), { ignoreEncryption: true });
    const indices = (pages ?? src.getPageIndices().map((i) => i + 1)).map((p) => p - 1);
    const copied = await doc.copyPages(src, indices);
    let index = at == null ? doc.getPageCount() : at - 1;
    for (const page of copied) doc.insertPage(index++, page);
    return { inserted: copied.length };
  },

  insert_blank(doc, { at, width, height }) {
    const ref = doc.getPage(Math.max(0, Math.min((at ?? doc.getPageCount()) - 2, doc.getPageCount() - 1)));
    const size = [width ?? ref.getWidth(), height ?? ref.getHeight()];
    doc.insertPage(at == null ? doc.getPageCount() : at - 1, size);
  },

  // rects: [[x1, y1, x2, y2], ...] — one per line fragment of the highlighted text.
  highlight(doc, { page: p, rects, color, contents }) {
    const page = pageAt(doc, p);
    const c = hexColor(color, "#FFE066");
    const xs = rects.flatMap((r) => [r[0], r[2]]);
    const ys = rects.flatMap((r) => [r[1], r[3]]);
    const bbox = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(n);
    const dict = baseAnnot(doc, page, "Highlight", bbox, { contents, color: c });
    const quads = rects.flatMap(([x1, y1, x2, y2]) => {
      const [l, r, b, t] = [Math.min(x1, x2), Math.max(x1, x2), Math.min(y1, y2), Math.max(y1, y2)];
      return [l, t, r, t, l, b, r, b].map(n);
    });
    dict.set(PDFName.of("QuadPoints"), doc.context.obj(quads));
    dict.set(PDFName.of("CA"), PDFNumber.of(1));
    const content = [
      "/GS0 gs", `${c.map(n).join(" ")} rg`,
      ...rects.map(([x1, y1, x2, y2]) => `${n(Math.min(x1, x2))} ${n(Math.min(y1, y2))} ${n(Math.abs(x2 - x1))} ${n(Math.abs(y2 - y1))} re f`),
    ].join("\n");
    const resources = doc.context.obj({ ExtGState: { GS0: { BM: "Multiply", ca: 1 } } });
    dict.set(PDFName.of("AP"), appearance(doc, bbox, content, resources));
    return { id: attach(doc, page, dict) };
  },

  // Sticky note anchored at (x, y) = its top-left corner.
  note(doc, { page: p, x, y, contents, color }) {
    const page = pageAt(doc, p);
    const c = hexColor(color, "#FFD43B");
    const bbox = [n(x), n(y - 20), n(x + 20), n(y)];
    const dict = baseAnnot(doc, page, "Text", bbox, { contents, color: c });
    dict.set(PDFName.of("Name"), PDFName.of("Comment"));
    dict.set(PDFName.of("Open"), doc.context.obj(false));
    // A speech-bubble icon, so the note is visible in any viewer and in renders.
    const [l, b] = [bbox[0], bbox[1]];
    const icon = [
      `${c.map(n).join(" ")} rg 0.35 0.3 0.1 RG 0.8 w`,
      `${l + 1} ${b + 5} m ${l + 19} ${b + 5} l ${l + 19} ${b + 19} l ${l + 1} ${b + 19} l h`,
      `${l + 5} ${b + 5} m ${l + 4} ${b + 1} l ${l + 9} ${b + 5} l B`,
      `0.35 0.3 0.1 rg`,
      ...[15, 12, 9].map((dy) => `${l + 4} ${b + dy} 12 1 re f`),
    ].join("\n");
    dict.set(PDFName.of("AP"), appearance(doc, bbox, icon));
    return { id: attach(doc, page, dict) };
  },

  // Visible text box. `rect` = [x1, y1, x2, y2]; the text wraps inside it.
  async freetext(doc, { page: p, rect, text, fontSize = 12, color }) {
    const page = pageAt(doc, p);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const c = hexColor(color, "#000000");
    let [l, b, r, t] = [Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3]), Math.max(rect[0], rect[2]), Math.max(rect[1], rect[3])];
    const lines = wrapLines(font, encodable(font, text), fontSize, r - l - 4);
    const lead = fontSize * 1.2;
    // Grow the box downward when the wrapped text needs more room.
    b = Math.min(b, t - 4 - fontSize - (lines.length - 1) * lead - fontSize * 0.3);
    const bbox = [l, b, r, t].map(n);
    const dict = baseAnnot(doc, page, "FreeText", bbox, { contents: text });
    dict.set(PDFName.of("DA"), PDFString.of(`/Helv ${fontSize} Tf ${c.map(n).join(" ")} rg`));
    dict.set(PDFName.of("BS"), doc.context.obj({ W: 0 }));
    const ops = lines.map((line, i) => `1 0 0 1 ${n(l + 2)} ${n(t - 2 - fontSize - i * lead)} Tm ${font.encodeText(line).toString()} Tj`);
    const content = ["BT", `/Helv ${fontSize} Tf`, `${c.map(n).join(" ")} rg`, ...ops, "ET"].join("\n");
    dict.set(PDFName.of("AP"), appearance(doc, bbox, content, doc.context.obj({ Font: { Helv: font.ref } })));
    return { id: attach(doc, page, dict) };
  },

  // Stamps an image (e.g. a signature) into the page content. `rect` = [x1, y1, x2, y2].
  async image(doc, { page: p, rect, path: imagePath, data }) {
    const page = pageAt(doc, p);
    const raw = data ? Buffer.from(data, "base64") : await fs.readFile(imagePath);
    const isPng = raw[0] === 0x89 && raw[1] === 0x50;
    const img = isPng ? await doc.embedPng(raw) : await doc.embedJpg(raw);
    const [l, b, r, t] = [Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3]), Math.max(rect[0], rect[2]), Math.max(rect[1], rect[3])];
    // Fit inside the rect, preserving aspect ratio.
    const scale = Math.min((r - l) / img.width, (t - b) / img.height);
    const w = img.width * scale, h = img.height * scale;
    page.drawImage(img, { x: l + (r - l - w) / 2, y: b + (t - b - h) / 2, width: w, height: h });
  },

  delete_annotation(doc, { page: p, id }) {
    const page = pageAt(doc, p);
    const num = parseInt(String(id), 10);
    const annots = page.node.Annots();
    if (!annots) throw new Error(`No annotations on page ${p}`);
    for (let i = 0; i < annots.size(); i++) {
      const ref = annots.get(i);
      if (ref instanceof PDFRef && ref.objectNumber === num) {
        annots.remove(i);
        return;
      }
    }
    throw new Error(`Annotation ${id} not found on page ${p}`);
  },

  // values: { fieldName: string | boolean | string[] }
  fill_form(doc, { values, flatten = false }) {
    const form = doc.getForm();
    const filled = [];
    for (const [name, value] of Object.entries(values)) {
      const field = form.getField(name);
      const kind = field.constructor.name;
      if (kind === "PDFTextField") field.setText(String(value));
      else if (kind === "PDFCheckBox") value ? field.check() : field.uncheck();
      else if (kind === "PDFRadioGroup") field.select(String(value));
      else if (kind === "PDFDropdown" || kind === "PDFOptionList") field.select(value);
      else throw new Error(`Field "${name}" (${kind}) is not fillable`);
      filled.push(name);
    }
    form.updateFieldAppearances();
    if (flatten) form.flatten();
    return { filled };
  },

  // Invisible OCR text layer. words: [{ text, rect: [x1, y1, x2, y2] }]
  async ocr_text(doc, { page: p, words }) {
    const page = pageAt(doc, p);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const key = page.node.newFontDictionary(font.name, font.ref);
    const ops = [pushGraphicsState(), beginText(), setTextRenderingMode(TextRenderingMode.Invisible)];
    for (const { text, rect } of words) {
      const clean = encodable(font, text);
      const [l, b, r, t] = rect;
      const size = Math.max(1, t - b);
      const natural = font.widthOfTextAtSize(clean, size);
      if (!clean.trim() || natural <= 0) continue;
      ops.push(
        setFontAndSize(key, size),
        setCharacterSqueeze(((r - l) / natural) * 100),
        setTextMatrix(1, 0, 0, 1, l, b + size * 0.2),
        showText(font.encodeText(clean)),
      );
    }
    ops.push(endText(), popGraphicsState());
    page.pushOperators(...ops);
    return { words: words.length };
  },
};

export async function extractPages(bytes, pages) {
  const src = await PDFDocument.load(bytes, { updateMetadata: false });
  checkPages(src, pages);
  const out = await PDFDocument.create();
  for (const page of await out.copyPages(src, pages.map((p) => p - 1))) out.addPage(page);
  return out.save();
}

export async function mergeFiles(paths) {
  const out = await PDFDocument.create();
  for (const p of paths) {
    const src = await PDFDocument.load(await fs.readFile(p), { ignoreEncryption: true });
    for (const page of await out.copyPages(src, src.getPageIndices())) out.addPage(page);
  }
  return out.save();
}
