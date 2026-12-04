import { test } from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { PDFDocument, PDFName, PDFRawStream, StandardFonts, decodePDFRawStream } from "pdf-lib";
import { applyOps, extractPages } from "../src/main/pdfops.js";

async function fixture(pages = 3) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pages; i++) doc.addPage([612, 792]).drawText(`Page ${i}`, { x: 50, y: 700, font });
  const form = doc.getForm();
  form.createTextField("name").addToPage(doc.getPage(0), { x: 50, y: 600, width: 200, height: 20 });
  form.createCheckBox("ok").addToPage(doc.getPage(0), { x: 50, y: 560, width: 15, height: 15 });
  return doc.save();
}

const load = (bytes) => PDFDocument.load(bytes);
const annots = (doc, i) => doc.getPage(i).node.Annots()?.asArray().map((r) => doc.context.lookup(r)) ?? [];
const subtype = (a) => a.get(PDFName.of("Subtype")).toString();

test("rotate, delete and reorder pages", async () => {
  const { bytes } = await applyOps(await fixture(4), [
    { op: "rotate", pages: [2], degrees: 90 },
    { op: "delete", pages: [4] },
    { op: "reorder", order: [3, 1, 2] },
  ]);
  const doc = await load(bytes);
  assert.equal(doc.getPageCount(), 3);
  assert.equal(doc.getPage(2).getRotation().angle, 90); // old page 2 is now last
});

test("refuses to delete every page", async () => {
  await assert.rejects(applyOps(await fixture(2), [{ op: "delete", pages: [1, 2] }]), /every page/);
});

test("reorder must be a permutation", async () => {
  await assert.rejects(applyOps(await fixture(3), [{ op: "reorder", order: [1, 1, 2] }]), /permutation/);
  // Out-of-range numbers would make pdf-lib insert blank pages in place of the missing ones.
  await assert.rejects(applyOps(await fixture(3), [{ op: "reorder", order: [0, 1, 2] }]), /permutation/);
  await assert.rejects(applyOps(await fixture(3), [{ op: "reorder", order: [1, 2, 4] }]), /permutation/);
});

test("insert blank page in the middle", async () => {
  const { bytes } = await applyOps(await fixture(2), [{ op: "insert_blank", at: 2 }]);
  assert.equal((await load(bytes)).getPageCount(), 3);
});

test("highlight, note and free text become annotations with appearances", async () => {
  const { bytes, results } = await applyOps(await fixture(1), [
    { op: "highlight", page: 1, rects: [[50, 695, 100, 710]], color: "#FFE066", contents: "hi" },
    { op: "note", page: 1, x: 300, y: 700, contents: "note" },
    { op: "freetext", page: 1, rect: [300, 600, 400, 620], text: "a long text that must wrap across several lines", fontSize: 10 },
  ]);
  assert.match(results[0].id, /^\d+R$/);
  const doc = await load(bytes);
  const list = annots(doc, 0).filter((a) => subtype(a) !== "/Widget");
  assert.deepEqual(list.map(subtype), ["/Highlight", "/Text", "/FreeText"]);
  for (const a of list) assert.ok(a.get(PDFName.of("AP")), `${subtype(a)} has an appearance`);
  // The free text box grew downward to fit the wrapped lines.
  const rect = list[2].get(PDFName.of("Rect")).asArray().map((n) => n.asNumber());
  assert.ok(rect[1] < 600);
});

test("delete annotation by id", async () => {
  const first = await applyOps(await fixture(1), [{ op: "note", page: 1, x: 10, y: 10, contents: "x" }]);
  const { bytes } = await applyOps(first.bytes, [{ op: "delete_annotation", page: 1, id: first.results[0].id }]);
  const doc = await load(bytes);
  assert.equal(annots(doc, 0).filter((a) => subtype(a) === "/Text").length, 0);
});

test("fill form fields", async () => {
  const { bytes, results } = await applyOps(await fixture(1), [{ op: "fill_form", values: { name: "Ulysse", ok: true } }]);
  assert.deepEqual(results[0].filled, ["name", "ok"]);
  const form = (await load(bytes)).getForm();
  assert.equal(form.getTextField("name").getText(), "Ulysse");
  assert.equal(form.getCheckBox("ok").isChecked(), true);
});

test("invisible OCR text layer is added to the page content", async () => {
  const { bytes } = await applyOps(await fixture(1), [
    { op: "ocr_text", page: 1, words: [{ text: "Bonjour", rect: [50, 500, 120, 512] }] },
  ]);
  const doc = await load(bytes);
  assert.equal(doc.getPageCount(), 1);
  assert.ok(bytes.length > (await fixture(1)).length);
});

test("extract pages into a new document", async () => {
  const out = await load(await extractPages(await fixture(5), [2, 4]));
  assert.equal(out.getPageCount(), 2);
});

test("page out of range is a clear error", async () => {
  await assert.rejects(applyOps(await fixture(2), [{ op: "rotate", pages: [9] }]), /Page 9 out of range 1-2/);
});

// ---------- redaction ----------

// pdf.js (the viewer's own engine) extracts the text, as PDF Star would. Node
// 24 lacks Uint8Array#toHex, which this pdf.js build expects (Electron has it).
Uint8Array.prototype.toHex ??= function () { return Buffer.from(this).toString("hex"); };
const pdfjs = await import("../vendor/pdfjs/build/pdf.mjs");

async function pageTexts(bytes) {
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0, isEvalSupported: false });
  const pdf = await task.promise;
  const out = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const { items } = await (await pdf.getPage(i)).getTextContent();
    out.push(items.map((it) => it.str + (it.hasEOL ? "\n" : "")).join(""));
  }
  await task.destroy();
  return out;
}

// Everything the file holds, as text: the raw bytes, then every object with
// its stream decompressed and its hex strings decoded. A redacted word must
// not appear anywhere in it.
async function rawText(bytes) {
  const parts = [Buffer.from(bytes).toString("latin1")];
  const doc = await PDFDocument.load(bytes);
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    const text = obj instanceof PDFRawStream ? Buffer.from(decodePDFRawStream(obj).decode()).toString("latin1") : obj.toString();
    parts.push(text);
    for (const [, hex] of text.matchAll(/<([0-9A-Fa-f\s]+)>/g)) {
      const raw = Buffer.from(hex.replace(/\s/g, ""), "hex");
      // UTF-16BE text strings (annotation contents) start with a BOM.
      parts.push(raw[0] === 0xfe && raw[1] === 0xff ? Buffer.from(raw.subarray(2)).swap16().toString("utf16le") : raw.toString("latin1"));
    }
  }
  return parts.join("\n");
}

function solidPng(w, h, [r, g, b]) {
  const crc = (buf) => {
    let c = ~0;
    for (const x of buf) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
    return ~c >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => [r, g, b]).flat())]);
  const idat = zlib.deflateSync(Buffer.concat(Array.from({ length: h }, () => row)));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

const SECRET = "BROUILLON — document de travail, non signé.";
const LINE = `Gauche ${SECRET} Droite`;

// Page 2 carries the draft line between two others; pages 1 and 3 must not
// change (page 3 even says BROUILLON). A red logo is shared by every page.
async function redactFixture() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const logo = await doc.embedPng(solidPng(20, 20, [255, 0, 0]));
  for (let i = 1; i <= 3; i++) {
    const page = doc.addPage([612, 792]);
    page.drawText(`Page ${i}`, { x: 50, y: 740, font, size: 12 });
    page.drawImage(logo, { x: 500, y: 730, width: 20, height: 20 });
  }
  const p2 = doc.getPage(1);
  p2.drawText("Avant la ligne.", { x: 50, y: 700, font, size: 12 });
  p2.drawText(LINE, { x: 50, y: 680, font, size: 12 });
  p2.drawText("Apres la ligne.", { x: 50, y: 660, font, size: 12 });
  doc.getPage(2).drawText("BROUILLON en page 3", { x: 50, y: 700, font, size: 12 });
  return { bytes: await doc.save(), font };
}

// Where SECRET sits on page 2 per the font metrics, widened by 4 pt on each
// side: rougher than the viewer's geometry, and enough to reach the "e" of
// Gauche and the "D" of Droite if the rect were not snapped to the match.
function secretRect(font) {
  const x0 = 50 + font.widthOfTextAtSize("Gauche ", 12);
  const x1 = x0 + font.widthOfTextAtSize(SECRET, 12);
  return [x0 - 4, 677, x1 + 4, 692];
}

test("redacting a text match removes it from the saved file, keeps the rest", async () => {
  const { bytes, font } = await redactFixture();
  const before = await pageTexts(bytes);
  const { bytes: out, results } = await applyOps(bytes, [
    { op: "redact", page: 2, rects: [secretRect(font)], text: SECRET, fill: "#FFFFFF" },
  ]);
  assert.equal(results[0].snapped, "text");
  const after = await pageTexts(out);
  assert.equal(after.length, 3);
  assert.equal((await load(out)).getPageCount(), 3);
  // The draft line is gone, from the text layer and from the file itself.
  assert.doesNotMatch(after[1], /BROUILLON|document de travail|signé/);
  const raw = await rawText(out);
  assert.ok(!raw.includes("document de travail"), "no trace of the line anywhere in the file");
  assert.ok(!raw.includes("BROUILLON \x97") && !raw.includes("non sign"), "no trace of the line anywhere in the file");
  // Same line and same page: the neighbours survive, letter for letter.
  assert.match(after[1], /Gauche\b/);
  assert.match(after[1], /\bDroite/);
  assert.match(after[1], /Avant la ligne\./);
  assert.match(after[1], /Apres la ligne\./);
  // Other pages are untouched.
  assert.equal(after[0], before[0]);
  assert.equal(after[2], before[2]);
  assert.match(after[2], /BROUILLON en page 3/);
});

test("redacting an area removes text, image pixels and annotations under it", async () => {
  const { bytes } = await redactFixture();
  const noted = await applyOps(bytes, [
    { op: "note", page: 2, x: 505, y: 745, contents: "Note sur le logo" },
    { op: "note", page: 2, x: 300, y: 500, contents: "elsewhere" },
  ]);
  // "Page 2" (50-86 pt) and the logo's left half (500-510 pt), no fill.
  const { bytes: out, results } = await applyOps(noted.bytes, [
    { op: "redact", page: 2, rects: [[45, 735, 90, 755]] },
    { op: "redact", page: 2, rects: [[495, 725, 510, 755]] },
  ]);
  assert.equal(results[0].snapped, "none");
  assert.equal(results[1].removed_annotations, 1);
  const texts = await pageTexts(out);
  assert.doesNotMatch(texts[1], /Page 2/);
  assert.match(texts[1], /Avant la ligne\./);
  const doc = await load(out);
  assert.equal(annots(doc, 1).length, 1, "the note away from the area stays");
  const raw = await rawText(out);
  assert.ok(!raw.includes("Note sur le logo"), "the removed note is gone from the file, not just unlinked");
  assert.ok(raw.includes("elsewhere"));
  // The logo on page 2 lost the pixels under the area, the other pages' did not.
  const logoOn = (i) => {
    const xobjects = doc.getPage(i).node.Resources().lookup(PDFName.of("XObject"));
    const [ref] = xobjects.values();
    return Buffer.from(decodePDFRawStream(doc.context.lookup(ref)).decode());
  };
  const red = (px) => px.length / 3 - [...Array(px.length / 3).keys()].filter((k) => px[k * 3 + 1] > 0).length;
  assert.equal(red(logoOn(0)), 400);
  assert.equal(red(logoOn(2)), 400);
  assert.ok(red(logoOn(1)) > 0 && red(logoOn(1)) < 400, "only part of page 2's logo is erased");
});

test("text drawn through a form XObject is redacted, on that page only", async () => {
  const src = await PDFDocument.create();
  const f = await src.embedFont(StandardFonts.Helvetica);
  src.addPage([200, 40]).drawText("EN-TETE CONFIDENTIEL", { x: 5, y: 15, font: f, size: 12 });
  const doc = await PDFDocument.create();
  const [header] = await doc.embedPdf(await src.save());
  for (let i = 0; i < 2; i++) doc.addPage([612, 792]).drawPage(header, { x: 100, y: 700 });
  const { bytes: out } = await applyOps(await doc.save(), [{ op: "redact", page: 1, rects: [[100, 700, 300, 740]] }]);
  const texts = await pageTexts(out);
  assert.doesNotMatch(texts[0], /CONFIDENTIEL/);
  assert.match(texts[1], /EN-TETE CONFIDENTIEL/);
});

test("an earlier revision of the file does not survive a redaction", async () => {
  const { bytes, font } = await redactFixture();
  // An incremental update, as pdf.js writes when saving native annotations:
  // the original revision (with the line) stays in the file underneath.
  const base = Buffer.from(bytes).toString("latin1");
  const startxref = +base.match(/startxref\s+(\d+)/)[1];
  const root = base.match(/\/Root (\d+ \d+ R)/)[1];
  const obj = `\n99 0 obj\n<< /Producer (rev2) >>\nendobj\n`;
  const xref = `xref\n99 1\n${String(bytes.length + 1).padStart(10, "0")} 00000 n \n`;
  const trailer = `trailer\n<< /Size 100 /Root ${root} /Info 99 0 R /Prev ${startxref} >>\nstartxref\n${bytes.length + obj.length}\n%%EOF\n`;
  const updated = Buffer.concat([Buffer.from(bytes), Buffer.from(obj + xref + trailer, "latin1")]);
  assert.equal((await PDFDocument.load(updated, { updateMetadata: false })).getProducer(), "rev2");
  assert.ok((await rawText(updated)).includes("document de travail"));
  const { bytes: out } = await applyOps(updated, [{ op: "redact", page: 2, rects: [secretRect(font)], text: SECRET }]);
  assert.ok(!(await rawText(out)).includes("document de travail"));
  assert.equal((await load(out)).getPageCount(), 3);
});

test("a redacted match takes no overlapping neighbour along (italic, kerning)", async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.TimesRomanItalic);
  doc.addPage([300, 200]).drawText("AVAWAY fij", { x: 20, y: 100, font, size: 10 });
  // In italics the W's slant reaches over the next A: a plain rect over
  // "VAW" would take that A too.
  const x0 = 20 + font.widthOfTextAtSize("A", 10);
  const x1 = x0 + font.widthOfTextAtSize("VAW", 10);
  const { bytes } = await applyOps(await doc.save(), [{ op: "redact", page: 1, rects: [[x0 - 1, 97, x1 + 1, 110]], text: "VAW" }]);
  const [text] = await pageTexts(bytes);
  assert.match(text, /^A\s*AY fij/);
});

test("redacting text also clears the image behind it (a scan under an OCR layer)", async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([300, 100]);
  page.drawImage(await doc.embedPng(solidPng(200, 20, [255, 0, 0])), { x: 10, y: 40, width: 200, height: 20 });
  page.drawText("Nom : SECRET fin", { x: 20, y: 45, font, size: 12 });
  const x0 = 20 + font.widthOfTextAtSize("Nom : ", 12);
  const x1 = x0 + font.widthOfTextAtSize("SECRET", 12);
  const { bytes } = await applyOps(await doc.save(), [{ op: "redact", page: 1, rects: [[x0, 42, x1, 58]], text: "SECRET" }]);
  const [text] = await pageTexts(bytes);
  assert.match(text, /^Nom :\s+fin$/);
  const out = await load(bytes);
  const [ref] = out.getPage(0).node.Resources().lookup(PDFName.of("XObject")).values();
  const px = Buffer.from(decodePDFRawStream(out.context.lookup(ref)).decode());
  const erased = [...Array(px.length / 3).keys()].filter((k) => px[k * 3 + 1] > 0).length;
  // SECRET is ~45 pt wide on a 1 px/pt image: a few hundred pixels, not the whole strip.
  assert.ok(erased > 300 && erased < 1500, `${erased} pixels erased`);
});
