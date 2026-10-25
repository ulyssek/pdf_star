import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, PDFName, StandardFonts } from "pdf-lib";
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
