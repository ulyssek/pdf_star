// The `pdfstar://app/` protocol: serves the vendored pdf.js viewer, our renderer
// files, and local PDFs (under /@fs/) from a single origin, so the viewer's
// same-origin check on `?file=` passes without weakening web security.
import { protocol, net } from "electron";
import path from "node:path";
import fs from "node:fs/promises";
import { pathToFileURL, fileURLToPath } from "node:url";

export const SCHEME = "pdfstar";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const VENDOR = path.join(ROOT, "vendor/pdfjs");
const RENDERER = path.join(ROOT, "src/renderer");

export const VIEWER_URL = `${SCHEME}://app/pdfjs/web/viewer.html`;

export function fileUrlFor(filePath) {
  const encoded = filePath.split(path.sep).map(encodeURIComponent).join("/");
  return `${SCHEME}://app/@fs${encoded}`;
}

export function registerSchemePrivileges() {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
    },
  ]);
}

// Keeps a request inside `base` so `..` segments can't escape it.
function within(base, rel) {
  const resolved = path.resolve(base, "." + path.sep + rel);
  return resolved === base || resolved.startsWith(base + path.sep) ? resolved : null;
}

async function viewerHtml() {
  const html = await fs.readFile(path.join(VENDOR, "web/viewer.html"), "utf8");
  // boot.js must run before viewer.mjs dispatches "webviewerloaded"; module
  // scripts run in document order, so bridge.mjs goes after viewer.mjs.
  const before = `<link rel="stylesheet" href="/app/pdfstar.css">\n    <script src="/app/boot.js"></script>`;
  const after = `<script src="/app/bridge.mjs" type="module"></script>`;
  return html.replace(/(<script src="viewer\.mjs"[^>]*><\/script>)/, `${before}\n    $1\n    ${after}`);
}

export function registerProtocol() {
  protocol.handle(SCHEME, async (request) => {
    const url = new URL(request.url);
    const pathname = decodeURIComponent(url.pathname);

    if (pathname === "/pdfjs/web/viewer.html") {
      return new Response(await viewerHtml(), { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    let target = null;
    if (pathname.startsWith("/pdfjs/")) target = within(VENDOR, pathname.slice("/pdfjs/".length));
    else if (pathname.startsWith("/app/")) target = within(RENDERER, pathname.slice("/app/".length));
    else if (pathname.startsWith("/@fs/") && /\.pdf$/i.test(pathname)) target = pathname.slice("/@fs".length);

    if (!target) return new Response("Not found", { status: 404 });
    try {
      const response = await net.fetch(pathToFileURL(target).toString());
      if (/\.mjs$/.test(target)) {
        return new Response(response.body, { headers: { "content-type": "text/javascript" } });
      }
      return response;
    } catch {
      return new Response("Not found", { status: 404 });
    }
  });
}
