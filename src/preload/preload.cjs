// Narrow, explicit API exposed to the viewer page as `window.pdfstar`.
const { contextBridge, ipcRenderer, webUtils } = require("electron");

// Read synchronously so boot.js can hand pdf.js its locale before it starts.
let language = ipcRenderer.sendSync("get-language");
const languageListeners = [];
ipcRenderer.on("language", (_e, lang) => {
  language = lang;
  for (const fn of languageListeners) fn(lang);
});

contextBridge.exposeInMainWorld("pdfstar", {
  language: () => language,
  onLanguage: (fn) => languageListeners.push(fn),
  onRpc(handler) {
    ipcRenderer.on("rpc", async (_e, { id, method, params }) => {
      try {
        ipcRenderer.send("rpc-result", { id, result: await handler(method, params) });
      } catch (err) {
        ipcRenderer.send("rpc-result", { id, error: err?.message ?? String(err) });
      }
    });
  },
  ready: () => ipcRenderer.send("renderer-ready"),
  reportState: (state) => ipcRenderer.send("doc-state", state),
  save: (bytes, opts) => ipcRenderer.invoke("save", { bytes, ...opts }),
  applyOps: (bytes, ops) => ipcRenderer.invoke("apply-ops", { bytes, ops }),
  extract: (bytes, pages, output, overwrite) => ipcRenderer.invoke("extract", { bytes, pages, output, overwrite }),
  ocr: (png, langs) => ipcRenderer.invoke("ocr", { png, langs }),
  capture: (rect) => ipcRenderer.invoke("capture", rect),
  openPath: (path) => ipcRenderer.invoke("open-path", { path }),
  openDialog: () => ipcRenderer.invoke("open-dialog"),
  docPath: () => ipcRenderer.invoke("doc-path"),
  pathForFile: (file) => webUtils.getPathForFile(file),
});
