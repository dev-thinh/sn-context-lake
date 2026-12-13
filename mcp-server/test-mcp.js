import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(__dirname, "server.js");

async function runTest() {
  const transport = new StdioClientTransport({
    command: "node",
    args: ["--use-system-ca", SERVER_PATH],
  });

  const client = new Client({ name: "mcp-smoke-test", version: "2.0.0" });
  await client.connect(transport);

  const toolsRes = await client.listTools();
  console.log("1. Available MCP tools:", toolsRes.tools.map((t) => t.name));

  console.log("\n2. Calling inspect_field_context(field='assignment_group')...");
  const inspectRes = await client.callTool({
    name: "inspect_field_context",
    arguments: { field: "assignment_group" },
  });
  const inspectParsed = JSON.parse(inspectRes.content?.[0]?.text || "{}");
  console.log(
    `Defined on: ${inspectParsed.field_schema?.defined_on} | Recommendations: ${inspectParsed.recommended_mechanisms?.length}`
  );

  console.log("\n3. Calling search_configs(type='declarative_br', limit=5)...");
  const declSearch = await client.callTool({
    name: "search_configs",
    arguments: { type: "declarative_br", limit: 5 },
  });
  const declParsed = JSON.parse(declSearch.content?.[0]?.text || "{}");
  console.log(`Matched No-Code Declarative BRs: ${declParsed.total_matched}`);

  console.log("\n4. Calling get_update_set_status(list_in_progress=false)...");
  const usRes = await client.callTool({
    name: "get_update_set_status",
    arguments: { list_in_progress: false },
  });
  const usParsed = JSON.parse(usRes.content?.[0]?.text || "{}");
  console.log("Active Update Set:", usParsed.active_update_set);

  await client.close();
  console.log("\nSmoke test passed. Check context-lake/mcp-metrics.log for token metrics.");
}

runTest().catch((err) => {
  console.error("MCP smoke test failed:", err);
  process.exit(1);
});
