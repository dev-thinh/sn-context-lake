import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(__dirname, "server.js");

async function runTest() {
  const transport = new StdioClientTransport({
    command: "node",
    args: [SERVER_PATH],
  });

  const client = new Client({ name: "mcp-smoke-test", version: "1.0.0" });
  await client.connect(transport);

  console.log("1. Connected to MCP server. Listing tools...");
  const toolsRes = await client.listTools();
  console.log("Available tools:", toolsRes.tools.map((t) => t.name));

  console.log("\n2. Calling search_business_rules(when='before', limit=3)...");
  const searchRes = await client.callTool({
    name: "search_business_rules",
    arguments: { when: "before", limit: 3 },
  });

  const searchText = searchRes.content?.[0]?.text || "{}";
  const parsed = JSON.parse(searchText);
  console.log(`Matched: ${parsed.total_matched} rules | Returned: ${parsed.returned}`);

  if (parsed.rules && parsed.rules.length > 0) {
    const firstRule = parsed.rules[0];
    console.log(`\n3. Calling get_business_rule_code(sys_id='${firstRule.sys_id}') for "${firstRule.name}"...`);
    const codeRes = await client.callTool({
      name: "get_business_rule_code",
      arguments: { sys_id: firstRule.sys_id },
    });

    const preview = (codeRes.content?.[0]?.text || "").split("\n").slice(0, 10).join("\n");
    console.log("--- Code preview (first 10 lines) ---");
    console.log(preview);
  } else {
    console.log("No 'before' rules found in index.json to test get_business_rule_code.");
  }

  await client.close();
  console.log("\nSmoke test passed. Check context-lake/mcp-metrics.log for token metrics.");
}

runTest().catch((err) => {
  console.error("MCP smoke test failed:", err);
  process.exit(1);
});