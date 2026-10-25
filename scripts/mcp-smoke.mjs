// End-to-end check of the MCP server against the running app (launches it if needed):
//   node scripts/mcp-smoke.mjs /path/to/file.pdf
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const file = process.argv[2];
if (!file) throw new Error("usage: node scripts/mcp-smoke.mjs <file.pdf>");
const server = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../mcp/server.mjs");

const client = new Client({ name: "pdf-star-smoke", version: "0.0.0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [server] }));

const { tools } = await client.listTools();
console.log(`${tools.length} tools:`, tools.map((t) => t.name).join(", "));

const call = async (name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content.find((c) => c.type === "text")?.text ?? "";
  const image = res.content.find((c) => c.type === "image");
  console.log(`\n${res.isError ? "✗" : "✓"} ${name}`, image ? `[image ${image.data.length} b64 chars]` : "", text.slice(0, 300));
  return res;
};

await call("open_document", { path: path.resolve(file) });
await call("get_view_state");
await call("read_text", { pages: "1" });
await call("search", { query: "the", limit: 2, show_in_viewer: false });
await call("render_page", { page: 1, scale: 0.5 });
await call("go_to_page", { page: 1 });
await call("read_text", { pages: "999" });
await client.close();
