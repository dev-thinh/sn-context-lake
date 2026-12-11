import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const LAKE_DIR = path.join(ROOT_DIR, "context-lake", "lake");
const RAW_DIR = path.join(ROOT_DIR, "context-lake", "raw");
const SCRIPTS_DIR = path.join(LAKE_DIR, "scripts");
const INDEX_PATH = path.join(LAKE_DIR, "index.json");
const METRICS_LOG_PATH = path.join(ROOT_DIR, "context-lake", "mcp-metrics.log");

let sessionTokens = 0;

function estimateTokens(text) {
  return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

function getRawBaselineTokens(table = "incident") {
  const rawPath = path.join(RAW_DIR, `${table}_br.json`);
  if (!fs.existsSync(rawPath)) return null;
  const rawContent = fs.readFileSync(rawPath, "utf8");
  return estimateTokens(rawContent);
}

function loadIndex() {
  if (!fs.existsSync(INDEX_PATH)) {
    throw new Error(`Context Lake index not found at ${INDEX_PATH}. Run 'npm run scan' first.`);
  }
  return JSON.parse(fs.readFileSync(INDEX_PATH, "utf8"));
}

function logMetric(toolName, args, responseText, table = "incident") {
  const estTokens = estimateTokens(responseText);
  sessionTokens += estTokens;
  const rawTokens = getRawBaselineTokens(table);
  const ratioInfo = rawTokens
    ? ` | session_vs_raw=${((sessionTokens / rawTokens) * 100).toFixed(1)}% of ~${rawTokens} raw est. tokens`
    : "";

  const line = `[${new Date().toISOString()}] [MCP] tool=${toolName} args=${JSON.stringify(args)} est_tokens=${estTokens} session_total=${sessionTokens}${ratioInfo}`;
  console.error(line);
  fs.appendFileSync(METRICS_LOG_PATH, line + "\n", "utf8");
}

const server = new McpServer({
  name: "servicenow-context-lake",
  version: "1.0.0",
});

// Tool 1: Search compact metadata index
server.tool(
  "search_business_rules",
  "Search active ServiceNow Business Rules from the compressed local Context Lake index. Use this first to locate relevant rules before fetching full script code.",
  {
    when: z
      .enum(["before", "after", "async", "display"])
      .optional()
      .describe("Filter by execution timing (before, after, async, display)"),
    field: z
      .string()
      .optional()
      .describe("Filter by field touched or written in the script (e.g., assignment_group, priority, state)"),
    keyword: z
      .string()
      .optional()
      .describe("Case-insensitive keyword to match rule name, description, or condition"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(15)
      .optional()
      .describe("Maximum number of matching rules to return (default: 10, max: 15)"),
  },
  async ({ when, field, keyword, limit = 10 }) => {
    const index = loadIndex();
    let matches = index.rules || [];

    if (when) {
      matches = matches.filter((r) => (r.when || "").toLowerCase() === when.toLowerCase());
    }

    if (field) {
      const targetField = field.toLowerCase();
      matches = matches.filter(
        (r) =>
          (r.touched_fields || []).some((f) => f.toLowerCase().includes(targetField)) ||
          (r.written_fields || []).some((f) => f.toLowerCase().includes(targetField))
      );
    }

    if (keyword) {
      const kw = keyword.toLowerCase();
      matches = matches.filter((r) => {
        const haystack = [r.name, r.description, r.filter_condition, r.condition]
          .join(" ")
          .toLowerCase();
        return haystack.includes(kw);
      });
    }

    const sliced = matches.slice(0, limit).map((r) => ({
      sys_id: r.sys_id,
      name: r.name,
      when: r.when,
      order: r.order,
      actions: r.actions,
      filter_condition: r.filter_condition,
      condition: r.condition,
      written_fields: r.written_fields,
      touched_fields: r.touched_fields,
      has_current_update: r.has_current_update,
      script_lines: r.script_lines,
    }));

    const payload = {
      table: index.meta?.table || "incident",
      scanned_at: index.meta?.scanned_at,
      total_matched: matches.length,
      returned: sliced.length,
      rules: sliced,
    };

    const responseText = JSON.stringify(payload, null, 2);
    logMetric("search_business_rules", { when, field, keyword, limit }, responseText, payload.table);

    return {
      content: [{ type: "text", text: responseText }],
    };
  }
);

// Tool 2: Fetch cleaned code for a single rule by sys_id
server.tool(
  "get_business_rule_code",
  "Retrieve the cleaned JavaScript code and metadata for a single Business Rule by sys_id from the local Context Lake. Call only for specific rules that require detailed inspection.",
  {
    sys_id: z.string().min(1).describe("The exact sys_id of the Business Rule from search_business_rules"),
  },
  async ({ sys_id }) => {
    const index = loadIndex();
    const meta = (index.rules || []).find((r) => r.sys_id === sys_id);

    if (!meta) {
      const errText = `Business Rule not found in Context Lake index for sys_id="${sys_id}".`;
      logMetric("get_business_rule_code", { sys_id }, errText, index.meta?.table);
      return {
        isError: true,
        content: [{ type: "text", text: errText }],
      };
    }

    const scriptPath = path.join(SCRIPTS_DIR, `${sys_id}.js`);
    const script = fs.existsSync(scriptPath) ? fs.readFileSync(scriptPath, "utf8") : "";

    const responseText = [
      `// Name: ${meta.name}`,
      `// sys_id: ${meta.sys_id}`,
      `// Table: ${meta.table} | When: ${meta.when} | Order: ${meta.order} | Actions: ${(meta.actions || []).join(", ")}`,
      `// Filter Condition: ${meta.filter_condition || "(none)"}`,
      `// Script Condition: ${meta.condition || "(none)"}`,
      `// Written Fields: ${(meta.written_fields || []).join(", ") || "(none)"}`,
      "",
      script || "// (empty script)",
    ].join("\n");

    logMetric("get_business_rule_code", { sys_id }, responseText, meta.table);

    return {
      content: [{ type: "text", text: responseText }],
    };
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[MCP] servicenow-context-lake server running on stdio");
}

main().catch((err) => {
  console.error("[MCP] Fatal startup error:", err);
  process.exit(1);
});