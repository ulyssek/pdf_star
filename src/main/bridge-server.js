// Localhost JSON-RPC endpoint the MCP server talks to. The port and a random
// bearer token are written to ~/.pdf_star/bridge.json (mode 600), so only
// processes running as this user can drive the app.
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const BRIDGE_DIR = path.join(os.homedir(), ".pdf_star");
export const BRIDGE_FILE = path.join(BRIDGE_DIR, "bridge.json");

export function startBridgeServer(dispatch) {
  const token = crypto.randomBytes(24).toString("hex");
  const server = http.createServer(async (req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method !== "POST" || req.url !== "/rpc") return reply(404, { error: "Not found" });
    const auth = req.headers.authorization ?? "";
    const expected = `Bearer ${token}`;
    if (auth.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(auth), Buffer.from(expected))) {
      return reply(401, { error: "Unauthorized" });
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    try {
      const { method, params } = JSON.parse(body);
      reply(200, { result: await dispatch(method, params ?? {}) });
    } catch (err) {
      reply(200, { error: err?.message ?? String(err) });
    }
  });

  server.listen(0, "127.0.0.1", () => {
    fs.mkdirSync(BRIDGE_DIR, { recursive: true, mode: 0o700 });
    const info = { port: server.address().port, token, pid: process.pid };
    fs.writeFileSync(BRIDGE_FILE, JSON.stringify(info), { mode: 0o600 });
  });

  return () => {
    server.close();
    try {
      const info = JSON.parse(fs.readFileSync(BRIDGE_FILE, "utf8"));
      if (info.pid === process.pid) fs.unlinkSync(BRIDGE_FILE);
    } catch {}
  };
}
