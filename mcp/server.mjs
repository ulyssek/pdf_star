#!/usr/bin/env node
// MCP server for PDF Star: relays tool calls to the running app over its
// localhost bridge (~/.pdf_star/bridge.json), launching the app if needed.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const BRIDGE_FILE = path.join(os.homedir(), ".pdf_star", "bridge.json");
const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function readBridge() {
  try {
    return JSON.parse(fs.readFileSync(BRIDGE_FILE, "utf8"));
  } catch {
    return null;
  }
}

async function post(info, method, params) {
  const res = await fetch(`http://127.0.0.1:${info.port}/rpc`, {
    method: "POST",
    headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
    body: JSON.stringify({ method, params }),
  });
  const body = await res.json();
  if (body.error) throw new Error(body.error);
  return body.result;
}

function launchApp() {
  const installed = ["/Applications/PDF Star.app", path.join(os.homedir(), "Applications/PDF Star.app")].find(fs.existsSync);
  const child = installed
    ? spawn("open", ["-a", installed], { detached: true, stdio: "ignore" })
    : spawn(path.join(PROJECT, "node_modules/.bin/electron"), [PROJECT], { detached: true, stdio: "ignore", cwd: PROJECT });
  child.unref();
}

let launching = null;
async function call(method, params = {}) {
  const info = readBridge();
  if (info) {
    try {
      return await post(info, method, params);
    } catch (err) {
      if (!/fetch failed|ECONNREFUSED/.test(String(err?.cause?.code ?? err?.message))) throw err;
    }
  }
  launching ??= (async () => {
    const stale = info?.token;
    launchApp();
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const next = readBridge();
      if (next && next.token !== stale) {
        try {
          await post(next, "list_documents", {});
          return;
        } catch {}
      }
    }
    throw new Error("PDF Star did not start within 30s");
  })().finally(() => (launching = null));
  await launching;
  return post(readBridge(), method, params);
}

const json = (value) => ({ content: [{ type: "text", text: JSON.stringify(value ?? { ok: true }, null, 2) }] });
const failure = (err) => ({ isError: true, content: [{ type: "text", text: err?.message ?? String(err) }] });

const server = new McpServer(
  { name: "pdf-star", version: "0.1.0" },
  {
    instructions: [
      "Drives the PDF Star app the user is looking at: what you do appears live in their window.",
      "Start with list_documents / get_view_state to see what is open, which page they are on, and what they have selected.",
      "Coordinates are view points: the page as displayed at 100% zoom, origin top-left, y downward, 1 unit = 1 PDF point.",
      "render_page at scale s returns an image where pixel = point × s, so divide pixel positions by s to get coordinates.",
      "Edits (highlights, notes, text, images, redactions, page operations, form filling, OCR) mark the document as unsaved; call save to write the file.",
      "Each tool targets the focused document unless `document` (an id or a path from list_documents) is given.",
    ].join("\n"),
  },
);

const documentArg = z.union([z.number().int(), z.string()]).optional()
  .describe("Document id or file path from list_documents; defaults to the focused document");
const pagesArg = z.union([z.string(), z.array(z.number().int())])
  .describe('Pages as a range string like "1-3, 7, 10-" or an array of 1-based page numbers');
const colorArg = z.string().optional()
  .describe("yellow (default), green, blue, pink, red, orange, purple, or a hex color like #FFAA00");
const box = { x: z.number(), y: z.number(), width: z.number(), height: z.number() };
const fillArg = z.string().optional()
  .describe('What to paint where the content was: "white" (default), "black", "none", or a hex color like #000000');

function tool(name, description, shape, { readOnly = false, destructive = false, method = name, map } = {}) {
  server.registerTool(
    name,
    { description, inputSchema: shape, annotations: { readOnlyHint: readOnly, destructiveHint: destructive } },
    async (args) => {
      try {
        const result = await call(method, map ? map(args) : args);
        return json(result);
      } catch (err) {
        return failure(err);
      }
    },
  );
}

// ---- documents ----

tool("list_documents", "List documents open in PDF Star (id, path, page count, current page, unsaved state).", {}, { readOnly: true });

tool("open_document", "Open a PDF file in PDF Star (focuses it if already open).", {
  path: z.string().describe("Absolute path to a .pdf file"),
  new_window: z.boolean().optional(),
});

tool("close_document", "Close a document window. Fails on unsaved changes unless discard_changes is true.", {
  document: documentArg,
  discard_changes: z.boolean().optional(),
});

tool("save", "Save the document to its file (or choose a new file with save_as, which opens a dialog for the user).", {
  document: documentArg,
  save_as: z.boolean().optional(),
});

tool("merge_files", "Merge several PDF files, in order, into a new file and open it.", {
  paths: z.array(z.string()).min(2).describe("Absolute paths of the PDFs to merge"),
  output: z.string().describe("Absolute path of the merged PDF to create (.pdf; not a document open in PDF Star)"),
  open: z.boolean().optional(),
  overwrite: z.boolean().optional().describe("Replace `output` if it already exists; default false (fails instead)"),
}, { destructive: true });

// ---- reading ----

tool("get_view_state", "What the user is looking at: path, metadata, page count, current and visible pages, zoom, selected text, unsaved changes, whether it has a form.", {
  document: documentArg,
}, { readOnly: true });

tool("get_selection", "The text the user currently has selected in the viewer, and on which pages.", { document: documentArg }, { readOnly: true });

tool("read_text", "Extract the text of pages (default: current page). Max 50 pages per call.", {
  document: documentArg,
  pages: pagesArg.optional(),
}, { readOnly: true });

tool("search", "Find text (case- and whitespace-insensitive) and return each match's page, surrounding context and rects. Also highlights the matches in the viewer's find bar unless show_in_viewer is false.", {
  document: documentArg,
  query: z.string(),
  pages: pagesArg.optional(),
  limit: z.number().int().optional(),
  show_in_viewer: z.boolean().optional(),
}, { readOnly: true });

tool("get_outline", "The document's table of contents (bookmarks) with page numbers.", { document: documentArg }, { readOnly: true });

tool("list_annotations", "List annotations (highlights, notes, text boxes, ink…) with id, type, contents, author and rect. Unsaved edits made with the viewer's own tools appear after save.", {
  document: documentArg,
  pages: pagesArg.optional(),
  include_links: z.boolean().optional(),
}, { readOnly: true });

tool("get_form_fields", "List fillable form fields with type, current value, page, label (the field's tooltip: what it asks) and options. Works on Adobe XFA forms (e.g. government forms) too.", { document: documentArg }, { readOnly: true });

server.registerTool(
  "render_page",
  {
    description: "Render a page (default: current page) as a PNG so you can see it, including annotations and unsaved edits. Optionally zoom into a region (view coordinates) to read small print.",
    inputSchema: {
      document: documentArg,
      page: z.number().int().optional(),
      scale: z.number().min(0.25).max(4).optional().describe("Pixels per point, default 1.5"),
      region: z.object(box).optional().describe("Crop to this area, in view points"),
    },
    annotations: { readOnlyHint: true },
  },
  async (args) => {
    try {
      const { data, ...meta } = await call("render_page", args);
      return { content: [{ type: "image", data, mimeType: "image/png" }, { type: "text", text: JSON.stringify(meta) }] };
    } catch (err) {
      return failure(err);
    }
  },
);

// ---- navigation ----

tool("go_to_page", "Scroll the user's viewer to a page.", { document: documentArg, page: z.number().int() });

tool("set_zoom", "Set the viewer zoom.", {
  document: documentArg,
  zoom: z.union([z.number(), z.enum(["in", "out", "auto", "page-width", "page-fit", "page-actual"])])
    .describe("A scale factor (1 = 100%) or a preset"),
});

tool("set_scroll_mode", "Switch how pages scroll in the viewer (remembered for next time).", {
  document: documentArg,
  mode: z.enum(["vertical", "horizontal", "wrapped", "page"]),
});

// ---- annotating ----

tool("highlight_text", "Highlight every occurrence of a text (or only the nth with occurrence), optionally with a comment attached to the highlight.", {
  document: documentArg,
  query: z.string(),
  pages: pagesArg.optional(),
  occurrence: z.number().int().optional().describe("1-based index among all matches, to highlight just one"),
  color: colorArg,
  comment: z.string().optional(),
});

tool("highlight_selection", "Highlight the text the user currently has selected, optionally with a comment.", {
  document: documentArg,
  color: colorArg,
  comment: z.string().optional(),
});

tool("highlight_area", "Highlight rectangular areas of a page (view coordinates), e.g. a figure or a column.", {
  document: documentArg,
  page: z.number().int(),
  rects: z.array(z.object(box)).min(1),
  color: colorArg,
  comment: z.string().optional(),
});

tool("add_note", "Add a sticky-note comment at a point (view coordinates).", {
  document: documentArg,
  page: z.number().int(),
  x: z.number(),
  y: z.number(),
  text: z.string(),
  color: colorArg,
});

tool("add_text", "Add a visible text box whose top-left corner is at (x, y); text wraps within width.", {
  document: documentArg,
  page: z.number().int(),
  x: z.number(),
  y: z.number(),
  text: z.string(),
  width: z.number().optional(),
  height: z.number().optional(),
  font_size: z.number().optional(),
  color: z.string().optional().describe("Text color, default black"),
});

tool("add_image", "Stamp a PNG or JPEG image (e.g. a signature) into a box on the page, preserving aspect ratio.", {
  document: documentArg,
  page: z.number().int(),
  path: z.string().describe("Absolute path to a .png or .jpg"),
  ...box,
});

tool("delete_annotation", "Delete an annotation by the id from list_annotations.", {
  document: documentArg,
  page: z.number().int(),
  id: z.string(),
});

tool("fill_form", "Fill form fields by name (from get_form_fields). Text fields take strings, checkboxes booleans, radio groups and dropdowns an option value (on XFA and encrypted forms, also an option's label or name). flatten bakes the values in (not on XFA or encrypted forms). XFA and encrypted forms are saved as an incremental update that keeps Adobe Reader's usage rights; their scripts (validation, barcodes) run only in Adobe Reader.", {
  document: documentArg,
  values: z.record(z.string(), z.union([z.string(), z.boolean(), z.array(z.string())])),
  flatten: z.boolean().optional(),
});

// ---- redaction ----

tool("redact_text", "Redact a text for good: every match (or only those listed in matches) is removed from the page content, so it can no longer be seen, searched or copied, and the area is painted over. Characters next to a match are kept. Annotations over it are removed too. undo_last_edit restores it until the document is saved.", {
  document: documentArg,
  query: z.string(),
  pages: pagesArg.optional(),
  matches: z.array(z.number().int().min(1)).optional()
    .describe("1-based indices of the matches to redact, numbered as search lists them for the same query and pages; default all"),
  fill: fillArg,
}, { destructive: true });

tool("redact_area", "Redact a rectangle of a page (view coordinates): removes from the page content every character it touches, the image pixels inside it and the drawings entirely inside it, plus annotations over it, then paints the area over. undo_last_edit restores it until the document is saved.", {
  document: documentArg,
  page: z.number().int(),
  ...box,
  fill: fillArg,
}, { destructive: true });

tool("redact_selection", "Redact the text the user currently has selected in the viewer, as redact_text does.", {
  document: documentArg,
  fill: fillArg,
}, { destructive: true });

// ---- pages ----

tool("rotate_pages", "Rotate pages clockwise by a multiple of 90°.", {
  document: documentArg,
  pages: pagesArg,
  degrees: z.number().int().optional().describe("90 (default), 180, 270 or -90"),
});

tool("delete_pages", "Delete pages.", { document: documentArg, pages: pagesArg });

tool("move_pages", "Move pages (kept in their order) so the first one ends up at position `to` (1-based, in the resulting document).", {
  document: documentArg,
  pages: pagesArg,
  to: z.number().int(),
});

tool("reorder_pages", "Reorder all pages: `order` lists every current page number in the new order.", {
  document: documentArg,
  order: z.array(z.number().int()),
});

tool("insert_pdf", "Insert pages from another PDF file at position `at` (default: end).", {
  document: documentArg,
  path: z.string().describe("Absolute path of the PDF to insert from"),
  pages: pagesArg.optional().describe("Pages of the source file, default all"),
  at: z.number().int().optional(),
});

tool("insert_blank_page", "Insert a blank page at position `at` (default: end), sized like its neighbour unless width/height are given.", {
  document: documentArg,
  at: z.number().int().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
});

tool("extract_pages", "Write selected pages to a new PDF file (with current edits).", {
  document: documentArg,
  pages: pagesArg,
  output: z.string().describe("Absolute path of the PDF to create (.pdf; not a document open in PDF Star)"),
  overwrite: z.boolean().optional().describe("Replace `output` if it already exists; default false (fails instead)"),
}, { destructive: true });

tool("ocr", "Recognise text in scanned pages and add an invisible, searchable text layer. Pages that already have text are skipped unless force. Returns the recognised text.", {
  document: documentArg,
  pages: pagesArg.optional(),
  langs: z.array(z.string()).optional().describe('Tesseract language codes, default ["eng", "fra"]'),
  force: z.boolean().optional(),
});

tool("undo_last_edit", "Revert the last edit made through these tools (highlight, note, page operation…).", { document: documentArg });

await server.connect(new StdioServerTransport());
