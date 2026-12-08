import { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, shell } from "electron";
import path from "node:path";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import { fileURLToPath } from "node:url";
import { registerSchemePrivileges, registerProtocol, VIEWER_URL, fileUrlFor } from "./protocol.js";
import { startBridgeServer } from "./bridge-server.js";
import { applyOps, extractPages, mergeFiles } from "./pdfops.js";
import { recognizeWords, shutdownOcr } from "./ocr.js";
import { t as translate, LANGUAGES, DEFAULT_LANGUAGE, isLanguage } from "../renderer/strings.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ICON = path.join(HERE, "../../assets/icon.png");

app.setName("PDF Star");

// ---------- settings ----------

// The interface language, chosen in View › Language and kept in
// <userData>/settings.json. English unless the user picked another one.
const SETTINGS_FILE = path.join(app.getPath("userData"), "settings.json");

// Always a plain object: a missing, corrupt or hand-edited file (`null`, a list…) reads as no settings.
function readSettings() {
  try {
    const value = JSON.parse(fsSync.readFileSync(SETTINGS_FILE, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

const saved = readSettings().language;
let language = isLanguage(saved) ? saved : DEFAULT_LANGUAGE;
const t = (key, vars) => translate(language, key, vars);

// Switches menus and open windows right away; the windows tell the user that
// pdf.js's own toolbar follows in new windows only. If the choice cannot be
// written, it still applies until the app quits.
function setLanguage(lang) {
  if (!isLanguage(lang) || lang === language) return;
  try {
    fsSync.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
    fsSync.writeFileSync(SETTINGS_FILE, JSON.stringify({ ...readSettings(), language: lang }, null, 2));
  } catch (err) {
    console.error("Could not save the language setting:", err);
  }
  language = lang;
  buildMenu();
  for (const { win } of docs.values()) win.webContents.send("language", language);
}

ipcMain.on("get-language", (e) => (e.returnValue = language));

registerSchemePrivileges();
// MCP calls usually arrive while the window is hidden behind another app;
// without these, macOS occlusion stops animation frames and pdf.js stalls.
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
app.commandLine.appendSwitch("disable-renderer-backgrounding");

const isPrimary = app.requestSingleInstanceLock();
if (!isPrimary) app.quit();

// webContents.id -> { win, path, state, ready }
const docs = new Map();
let lastFocused = null;
const pendingOpens = [];

// ---------- windows ----------

function createWindow() {
  const win = new BrowserWindow({
    width: 1100,
    height: 900,
    minWidth: 520,
    minHeight: 400,
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 12, y: 14 },
    backgroundColor: "#2a2a2e",
    icon: APP_ICON,
    show: false,
    webPreferences: {
      preload: path.join(HERE, "../preload/preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      // MCP calls render pages while the window is in the background.
      backgroundThrottling: false,
    },
  });
  const id = win.webContents.id;
  let markReady;
  const entry = { win, path: null, state: {}, ready: new Promise((r) => (markReady = r)), markReady, forceClose: false };
  docs.set(id, entry);

  win.once("ready-to-show", () => win.show());
  win.on("focus", () => (lastFocused = id));
  win.on("close", (event) => onWindowClose(event, entry));
  win.on("closed", () => {
    docs.delete(id);
    if (lastFocused === id) lastFocused = null;
  });
  // pdf.js blocks unload when there are changes; we already asked in "close".
  win.webContents.on("will-prevent-unload", (event) => event.preventDefault());
  win.webContents.on("context-menu", (_e, params) => showContextMenu(entry, params));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith("pdfstar:")) {
      event.preventDefault();
      if (/^https?:/.test(url)) shell.openExternal(url);
    }
  });
  if (!app.isPackaged) {
    win.webContents.on("console-message", ({ level, message, sourceId, lineNumber }) => {
      if (level !== "debug") console.log(`[renderer ${level}] ${message} (${sourceId}:${lineNumber})`);
    });
  }
  win.loadURL(VIEWER_URL);
  lastFocused = id;
  return entry;
}

// Electron shows no menu on right-click: give the usual one, plus the
// selection actions a reader expects next to Copy.
// Select All stays in the Edit menu only: in the viewer it reaches just the
// pages pdf.js has laid out, so highlighting or redacting it would miss the rest.
function showContextMenu(entry, { isEditable, selectionText, linkURL }) {
  const items = [];
  const selected = selectionText.trim();
  if (isEditable) {
    items.push(
      { role: "cut", label: t("menu.cut") },
      { role: "copy", label: t("menu.copy") },
      { role: "paste", label: t("menu.paste") },
      { role: "selectAll", label: t("menu.selectAll") },
    );
  } else if (selected) {
    const run = (method) => () => {
      if (!entry.win.isDestroyed()) callRenderer(entry, method, { interactive: true }).catch((err) => dialog.showErrorBox("PDF Star", err.message));
    };
    const word = selected.length > 24 ? `${selected.slice(0, 24)}…` : selected;
    items.push(
      { role: "copy", label: t("menu.copy") },
      ...(process.platform === "darwin"
        ? [{ label: t("menu.lookUp", { word }), click: () => entry.win.isDestroyed() || entry.win.webContents.showDefinitionForSelection() }]
        : []),
      { type: "separator" },
      { label: t("menu.highlightSelection"), click: run("highlight_selection") },
      { type: "separator" },
      { label: t("menu.redactSelection"), click: run("redact_selection") },
    );
  }
  if (linkURL && /^(https?|mailto):/.test(linkURL)) {
    if (items.length) items.push({ type: "separator" });
    items.push({ label: t("menu.copyLink"), click: () => clipboard.writeText(linkURL) });
  }
  if (items.length) Menu.buildFromTemplate(items).popup({ window: entry.win });
}

async function onWindowClose(event, entry) {
  if (entry.forceClose || !entry.state.dirty) return;
  event.preventDefault();
  const name = entry.path ? path.basename(entry.path) : t("dialog.thisDocument");
  const { response } = await dialog.showMessageBox(entry.win, {
    type: "warning",
    message: t("dialog.saveChanges", { name }),
    detail: t("dialog.saveChangesDetail"),
    buttons: [t("dialog.save"), t("dialog.cancel"), t("dialog.dontSave")],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 1) return;
  if (response === 0) {
    const result = await callRenderer(entry, "save", {}).catch(() => ({ canceled: true }));
    if (result?.canceled) return;
  }
  entry.forceClose = true;
  entry.win.close();
}

function entryFor(sender) {
  return docs.get(sender.id);
}

function resolveTarget(document) {
  if (document != null) {
    for (const [id, e] of docs) {
      if (id === Number(document) || (e.path && e.path === path.resolve(String(document)))) return e;
    }
    throw new Error(`No open document matches "${document}". Use list_documents.`);
  }
  const focused = BrowserWindow.getFocusedWindow();
  const candidates = [focused && docs.get(focused.webContents.id), docs.get(lastFocused), ...docs.values()];
  const hit = candidates.find((e) => e?.path) ?? candidates.find(Boolean);
  if (!hit) throw new Error("No document is open. Use open_document first.");
  return hit;
}

async function openPath(filePath, { preferred, newWindow = false } = {}) {
  filePath = path.resolve(filePath);
  await fs.access(filePath);
  for (const e of docs.values()) {
    if (e.path === filePath) {
      e.win.show();
      e.win.focus();
      return e;
    }
  }
  const isEmpty = (e) => e && !e.path && !e.state.loaded;
  const entry = (!newWindow && [preferred, ...docs.values()].find(isEmpty)) || createWindow();
  await entry.ready;
  await callRenderer(entry, "load_url", { url: fileUrlFor(filePath), path: filePath });
  entry.path = filePath;
  entry.win.setRepresentedFilename(filePath);
  app.addRecentDocument(filePath);
  entry.win.focus();
  return entry;
}

async function openDialog(win) {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    properties: ["openFile", "multiSelections"],
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  });
  if (canceled) return;
  const from = win ? docs.get(win.webContents.id) : null;
  for (const p of filePaths) await openPath(p, { preferred: from });
}

function describe(id, e) {
  return {
    id,
    path: e.path,
    title: e.state.title ?? null,
    pages: e.state.numPages ?? 0,
    current_page: e.state.page ?? null,
    unsaved_changes: !!e.state.dirty,
    focused: id === lastFocused,
  };
}

// ---------- renderer RPC ----------

let rpcSeq = 0;
const rpcPending = new Map();

function callRenderer(entry, method, params, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const id = ++rpcSeq;
    const timer = setTimeout(() => {
      rpcPending.delete(id);
      reject(new Error(`Timed out waiting for the viewer (${method})`));
    }, timeoutMs);
    rpcPending.set(id, { resolve, reject, timer });
    entry.win.webContents.send("rpc", { id, method, params });
  });
}

ipcMain.on("rpc-result", (_e, { id, result, error }) => {
  const p = rpcPending.get(id);
  if (!p) return;
  rpcPending.delete(id);
  clearTimeout(p.timer);
  error ? p.reject(new Error(error)) : p.resolve(result);
});

ipcMain.on("renderer-ready", (e) => {
  const entry = entryFor(e.sender);
  if (!entry) return;
  entry.markReady();
  // The page reloaded (crash, devtools reload): bring its document back.
  if (entry.path) {
    entry.state = {};
    callRenderer(entry, "load_url", { url: fileUrlFor(entry.path), path: entry.path }).catch(console.error);
  }
});

ipcMain.on("doc-state", (e, state) => {
  const entry = entryFor(e.sender);
  if (!entry) return;
  entry.state = { ...entry.state, ...state };
  entry.win.setDocumentEdited(!!entry.state.dirty);
});

// ---------- file services for the renderer ----------

async function writeAtomic(target, bytes) {
  const tmp = `${target}.pdfstar-${process.pid}.tmp`;
  await fs.writeFile(tmp, Buffer.from(bytes));
  await fs.rename(tmp, target);
}

// A file path handed in by a tool call (not picked in a dialog): an absolute
// .pdf path that replaces nothing unless asked to, and never a document open
// here, whose window would go on showing what the file no longer holds.
async function outputPath(output, overwrite = false) {
  if (typeof output !== "string" || !path.isAbsolute(output)) throw new Error("`output` must be an absolute path");
  const target = path.resolve(output);
  if (!/\.pdf$/i.test(target)) throw new Error("`output` must end in .pdf");
  if ([...docs.values()].some((e) => e.path === target)) {
    throw new Error(`${target} is open in PDF Star: choose another output file`);
  }
  if (!overwrite && (await fs.access(target).then(() => true, () => false))) {
    throw new Error(`${target} already exists: pass overwrite: true to replace it`);
  }
  return target;
}

async function askSavePath(win, defaultPath) {
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    defaultPath,
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  });
  return canceled ? null : filePath;
}

ipcMain.handle("save", async (e, { bytes, saveAs, filename }) => {
  const entry = entryFor(e.sender);
  let target = entry.path;
  if (saveAs || !target) {
    const fallback = path.join(app.getPath("documents"), filename || "document.pdf");
    target = await askSavePath(entry.win, entry.path ?? fallback);
    if (!target) return { canceled: true };
  }
  await writeAtomic(target, bytes);
  entry.path = target;
  entry.win.setRepresentedFilename(target);
  app.addRecentDocument(target);
  return { path: target, url: fileUrlFor(target) };
});

ipcMain.handle("apply-ops", (_e, { bytes, ops }) => applyOps(bytes, ops));

ipcMain.handle("extract", async (e, { bytes, pages, output, overwrite }) => {
  const entry = entryFor(e.sender);
  const base = entry.path ? path.basename(entry.path, ".pdf") : "document";
  const suggested = path.join(entry.path ? path.dirname(entry.path) : app.getPath("documents"), `${base} (pages).pdf`);
  const target = output ? await outputPath(output, overwrite) : await askSavePath(entry.win, suggested);
  if (!target) return { canceled: true };
  await writeAtomic(target, await extractPages(bytes, pages));
  return { path: target };
});

ipcMain.handle("ocr", (_e, { png, langs }) => recognizeWords(Buffer.from(png, "base64"), { langs, cacheDir: app.getPath("userData") }));

// A screenshot of part of the window, in CSS pixels; the PNG comes back at the
// screen's resolution, so its size is read from the PNG header.
ipcMain.handle("capture", async (e, rect) => {
  const image = await e.sender.capturePage(rect);
  // Empty when the window is minimised or hidden: say so rather than fail
  // reading the header of an empty PNG.
  if (image.isEmpty()) throw new Error("The PDF Star window must be visible (not minimised) to render a page of a dynamic XFA form");
  const png = image.toPNG();
  return { data: png.toString("base64"), width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
});

ipcMain.handle("open-path", (e, { path: p }) => openPath(p, { preferred: entryFor(e.sender) }).then(() => true));

ipcMain.handle("open-dialog", (e) => openDialog(BrowserWindow.fromWebContents(e.sender)));

ipcMain.handle("doc-path", (e) => entryFor(e.sender)?.path ?? null);

// ---------- MCP bridge dispatch ----------

const APP_METHODS = {
  list_documents() {
    return [...docs].map(([id, e]) => describe(id, e));
  },
  async open_document({ path: p, new_window }) {
    const entry = await openPath(p, { newWindow: !!new_window });
    const id = entry.win.webContents.id;
    return describe(id, docs.get(id));
  },
  async merge_files({ paths, output, open = true, overwrite = false }) {
    if (!Array.isArray(paths) || paths.length < 2) throw new Error("Give at least two PDF paths");
    const target = await outputPath(output, overwrite);
    await writeAtomic(target, await mergeFiles(paths.map((p) => path.resolve(p))));
    if (open) await openPath(target);
    return { path: target };
  },
  async close_document({ document, discard_changes = false }) {
    const entry = resolveTarget(document);
    if (entry.state.dirty && !discard_changes) {
      throw new Error("Document has unsaved changes: call save first, or pass discard_changes: true");
    }
    entry.forceClose = true;
    entry.win.close();
    return { closed: true };
  },
};

async function dispatch(method, params) {
  if (APP_METHODS[method]) return APP_METHODS[method](params);
  const { document, ...rest } = params;
  const entry = resolveTarget(document);
  await entry.ready;
  // Development only: evaluate code in the viewer (never exposed when packaged).
  if (method === "__eval" && !app.isPackaged) return entry.win.webContents.executeJavaScript(rest.code);
  return callRenderer(entry, method, rest);
}

// ---------- menu ----------

function sendToFocused(method, params = {}) {
  const win = BrowserWindow.getFocusedWindow();
  const entry = win && docs.get(win.webContents.id);
  if (entry) callRenderer(entry, method, params).catch((err) => dialog.showErrorBox("PDF Star", err.message));
}

function buildMenu() {
  // Accelerators pdf.js already handles in-page are shown but not registered,
  // so the key reaches the viewer (its undo stack, save hook, print, zoom).
  const shown = (accelerator) => ({ accelerator, registerAccelerator: false });
  const template = [
    { role: "appMenu" },
    {
      label: t("menu.file"),
      submenu: [
        { label: t("menu.newWindow"), accelerator: "CmdOrCtrl+N", click: () => createWindow() },
        { label: t("menu.open"), ...shown("CmdOrCtrl+O"), click: (_m, win) => openDialog(win) },
        { role: "recentDocuments", label: t("menu.openRecent"), submenu: [{ role: "clearRecentDocuments", label: t("menu.clearRecent") }] },
        { type: "separator" },
        { label: t("menu.save"), ...shown("CmdOrCtrl+S"), click: () => sendToFocused("save") },
        { label: t("menu.saveAs"), accelerator: "CmdOrCtrl+Shift+S", click: () => sendToFocused("save", { save_as: true }) },
        { label: t("menu.extract"), click: () => sendToFocused("prompt_extract") },
        { label: t("menu.merge"), click: () => mergeDialog() },
        { type: "separator" },
        { label: t("menu.ocr"), click: () => sendToFocused("ocr", { interactive: true }) },
        { type: "separator" },
        { label: t("menu.print"), ...shown("CmdOrCtrl+P"), click: () => sendToFocused("print") },
        { role: "close", label: t("menu.close") },
      ],
    },
    {
      label: t("menu.edit"),
      submenu: [
        { label: t("menu.undo"), ...shown("CmdOrCtrl+Z"), click: () => sendToFocused("undo") },
        { label: t("menu.redo"), ...shown("CmdOrCtrl+Shift+Z"), click: () => sendToFocused("redo") },
        { type: "separator" },
        { role: "cut", label: t("menu.cut") },
        { role: "copy", label: t("menu.copy") },
        { role: "paste", label: t("menu.paste") },
        { role: "selectAll", label: t("menu.selectAll") },
        { type: "separator" },
        { label: t("menu.find"), ...shown("CmdOrCtrl+F"), click: () => sendToFocused("open_find") },
        { type: "separator" },
        { label: t("menu.highlightSelection"), accelerator: "CmdOrCtrl+Ctrl+H", click: () => sendToFocused("highlight_selection", { interactive: true }) },
        { label: t("menu.redactSelection"), click: () => sendToFocused("redact_selection", { interactive: true }) },
      ],
    },
    {
      label: t("menu.view"),
      submenu: [
        { label: t("menu.zoomIn"), ...shown("CmdOrCtrl+Plus"), click: () => sendToFocused("set_zoom", { zoom: "in" }) },
        { label: t("menu.zoomOut"), ...shown("CmdOrCtrl+-"), click: () => sendToFocused("set_zoom", { zoom: "out" }) },
        { label: t("menu.actualSize"), ...shown("CmdOrCtrl+0"), click: () => sendToFocused("set_zoom", { zoom: "page-actual" }) },
        { label: t("menu.fitWidth"), click: () => sendToFocused("set_zoom", { zoom: "page-width" }) },
        { type: "separator" },
        { label: t("menu.toggleScroll"), accelerator: "CmdOrCtrl+Shift+H", click: () => sendToFocused("toggle_scroll_mode") },
        { label: t("menu.sidebar"), ...shown("F4"), click: () => sendToFocused("toggle_sidebar") },
        { role: "togglefullscreen", label: t("menu.fullScreen") },
        {
          label: t("menu.language"),
          submenu: Object.entries(LANGUAGES).map(([code, name]) => ({
            label: name, type: "radio", checked: code === language, click: () => setLanguage(code),
          })),
        },
        { type: "separator" },
        { role: "toggleDevTools", label: t("menu.devTools") },
      ],
    },
    {
      label: t("menu.go"),
      submenu: [
        { label: t("menu.back"), accelerator: "CmdOrCtrl+[", click: () => sendToFocused("go", { to: "back" }) },
        { label: t("menu.forward"), accelerator: "CmdOrCtrl+]", click: () => sendToFocused("go", { to: "forward" }) },
        { type: "separator" },
        { label: t("menu.previousPage"), accelerator: "Alt+CmdOrCtrl+Up", click: () => sendToFocused("go", { to: "previous" }) },
        { label: t("menu.nextPage"), accelerator: "Alt+CmdOrCtrl+Down", click: () => sendToFocused("go", { to: "next" }) },
        { label: t("menu.firstPage"), ...shown("Home"), click: () => sendToFocused("go", { to: "first" }) },
        { label: t("menu.lastPage"), ...shown("End"), click: () => sendToFocused("go", { to: "last" }) },
        { type: "separator" },
        { label: t("menu.goToPage"), ...shown("Alt+CmdOrCtrl+G"), click: () => sendToFocused("prompt_go_to_page") },
      ],
    },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function mergeDialog() {
  const win = BrowserWindow.getFocusedWindow();
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    message: t("dialog.chooseMerge"),
    properties: ["openFile", "multiSelections"],
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  });
  if (canceled || filePaths.length < 2) return;
  const target = await askSavePath(win, path.join(path.dirname(filePaths[0]), t("dialog.mergedName")));
  // The save dialog has already asked before replacing an existing file.
  if (target) await APP_METHODS.merge_files({ paths: filePaths, output: target, overwrite: true }).catch((err) => dialog.showErrorBox("PDF Star", err.message));
}

// ---------- lifecycle ----------

const pdfArgs = (argv) => argv.filter((a) => /\.pdf$/i.test(a) && !a.startsWith("-"));

app.on("open-file", (event, p) => {
  event.preventDefault();
  app.isReady() ? openPath(p).catch(console.error) : pendingOpens.push(p);
});

app.on("second-instance", (_e, argv, cwd) => {
  for (const p of pdfArgs(argv.slice(1))) openPath(path.resolve(cwd, p)).catch(console.error);
});

app.whenReady().then(async () => {
  if (!isPrimary) return;
  if (process.platform === "darwin") app.dock?.setIcon(APP_ICON);
  registerProtocol();
  buildMenu();
  const stopBridge = startBridgeServer(dispatch);
  app.on("will-quit", () => {
    stopBridge();
    shutdownOcr();
  });
  const initial = [...pendingOpens, ...pdfArgs(process.argv.slice(app.isPackaged ? 1 : 2))];
  if (initial.length) for (const p of initial) await openPath(p).catch(console.error);
  else createWindow();
});

app.on("activate", () => {
  if (docs.size === 0) createWindow();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
