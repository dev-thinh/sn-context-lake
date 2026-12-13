import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerContextLakeTools } from "./tools.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT_DIR, ".env") });

const SAFE_PREFIX = process.env.SN_SAFE_PREFIX || "[DEMO]";

const server = new McpServer({
  name: "servicenow-context-lake",
  version: "2.0.0",
});

registerContextLakeTools(server, {
  rootDir: ROOT_DIR,
  safePrefix: SAFE_PREFIX,
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[MCP] servicenow-context-lake v2.0.0 running on stdio (safe prefix: "${SAFE_PREFIX}")`);
}

main().catch((err) => {
  console.error("[MCP] Fatal startup error:", err);
  process.exit(1);
});
