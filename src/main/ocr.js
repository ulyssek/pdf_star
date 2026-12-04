// OCR with tesseract.js. Language data is downloaded on first use and cached
// under the app's userData folder; one worker per language set is kept warm.
import { createWorker } from "tesseract.js";
import path from "node:path";
import fs from "node:fs";

const workers = new Map();

// tesseract.js builds both a download URL and a cache file path from each
// language code: only accept real codes ("eng", "chi_sim"), never paths.
const LANG_CODE = /^[a-z]{3}(_[a-z]+)*$/;

async function workerFor(langs, cacheDir) {
  if (!Array.isArray(langs) || !langs.length) throw new Error("`langs` must be a non-empty list of language codes");
  const bad = langs.find((l) => typeof l !== "string" || !LANG_CODE.test(l));
  if (bad !== undefined) throw new Error(`Invalid language code: ${JSON.stringify(bad)} (expected e.g. "eng", "fra", "chi_sim")`);
  const key = langs.join("+");
  if (!workers.has(key)) {
    fs.mkdirSync(cacheDir, { recursive: true });
    workers.set(key, createWorker(langs, 1, { cachePath: cacheDir }));
  }
  return workers.get(key);
}

// Returns words with pixel bounding boxes (origin top-left of the image).
export async function recognizeWords(png, { langs = ["eng", "fra"], cacheDir }) {
  const worker = await workerFor(langs, path.join(cacheDir, "tessdata"));
  const { data } = await worker.recognize(png, {}, { blocks: true, text: true });
  const words = [];
  for (const block of data.blocks ?? []) {
    for (const para of block.paragraphs) {
      for (const line of para.lines) {
        for (const w of line.words) {
          if (w.text.trim() && w.confidence > 30) words.push({ text: w.text, bbox: w.bbox, confidence: w.confidence });
        }
      }
    }
  }
  return { text: data.text, words };
}

export async function shutdownOcr() {
  for (const w of workers.values()) (await w).terminate();
  workers.clear();
}
