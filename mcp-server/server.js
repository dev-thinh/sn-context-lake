import dotenv from "dotenv";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT_DIR, ".env") });

const LAKE_DIR = path.join(ROOT_DIR, "context-lake", "lake");
const RAW_DIR = path.join(ROOT_DIR, "context-lake", "raw");
const BACKUPS_DIR = path.join(ROOT_DIR, "context-lake", "backups");
const SCRIPTS_DIR = path.join(LAKE_DIR, "scripts");
const INDEX_PATH = path.join(LAKE_DIR, "index.json");
const METRICS_LOG_PATH = path.join(ROOT_DIR, "context-lake", "mcp-metrics.log");

const SAFE_PREFIX = process.env.SN_SAFE_PREFIX || "[DEMO]";

const IGNORED_CURRENT_METHODS = new Set([
  "setValue",
  "getValue",
  "getDisplayValue",
  "update",
  "insert",
  "deleteRecord",
  "changes",
  "nil",
  "isNewRecord",
  "operation",
  "setAbortAction",
  "getTableName",
  "getUniqueValue",
  "isValidRecord",
  "canRead",
  "canWrite",
  "toString",
]);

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

function saveIndex(indexData) {
  fs.writeFileSync(INDEX_PATH, JSON.stringify(indexData, null, 2), "utf8");
}

function cleanScript(rawScript = "") {
  return rawScript
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => !/^\s*\/\//.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractFieldUsage(script = "") {
  const touched = new Set();
  const written = new Set();

  for (const match of script.matchAll(/\bcurrent\.([a-zA-Z0-9_]+)\s*=(?!=)/g)) {
    if (!IGNORED_CURRENT_METHODS.has(match[1])) {
      written.add(match[1]);
      touched.add(match[1]);
    }
  }

  for (const match of script.matchAll(/\bcurrent\.setValue\(\s*['"]([a-zA-Z0-9_]+)['"]/g)) {
    written.add(match[1]);
    touched.add(match[1]);
  }

  for (const match of script.matchAll(/\bcurrent\.get(?:Display)?Value\(\s*['"]([a-zA-Z0-9_]+)['"]/g)) {
    touched.add(match[1]);
  }

  for (const match of script.matchAll(/\bcurrent\.([a-zA-Z0-9_]+)/g)) {
    if (!IGNORED_CURRENT_METHODS.has(match[1])) {
      touched.add(match[1]);
    }
  }

  return {
    touched_fields: [...touched].sort(),
    written_fields: [...written].sort(),
    has_current_update: /\bcurrent\.update\s*\(/.test(script),
  };
}

function validateScriptSyntax(script) {
  try {
    new Function("current", "previous", script);
    return { valid: true };
  } catch (err) {
    return { valid: false, error: err.message };
  }
}

function logMetric(toolName, args, responseText, table = "incident") {
  const estTokens = estimateTokens(responseText);
  sessionTokens += estTokens;
  const rawTokens = getRawBaselineTokens(table);
  const ratioInfo = rawTokens
    ? ` | session_vs_raw=${((sessionTokens / rawTokens) * 100).toFixed(1)}% of ~${rawTokens} raw est. tokens`
    : "";

  const safeArgs = { ...args };
  if (typeof safeArgs.script === "string" && safeArgs.script.length > 80) {
    safeArgs.script = `<${safeArgs.script.length} chars>`;
  }

  const line = `[${new Date().toISOString()}] [MCP] tool=${toolName} args=${JSON.stringify(safeArgs)} est_tokens=${estTokens} session_total=${sessionTokens}${ratioInfo}`;
  console.error(line);
  fs.appendFileSync(METRICS_LOG_PATH, line + "\n", "utf8");
}

const server = new McpServer({
  name: "servicenow-context-lake",
  version: "1.1.0",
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

// Tool 3: Safely update a Business Rule on ServiceNow and sync local Context Lake
server.tool(
  "update_business_rule",
  `Safely update an existing ServiceNow Business Rule via Table API (PATCH). Only rules whose name starts with "${SAFE_PREFIX}" are allowed. Automatically validates syntax, blocks current.update() in 'before' rules, creates a local backup, and updates the local Context Lake on success.`,
  {
    sys_id: z.string().min(1).describe("Exact sys_id of the Business Rule to update"),
    script: z.string().optional().describe("Updated JavaScript code for the Business Rule"),
    order: z.number().int().min(1).max(100000).optional().describe("Updated execution order"),
    when: z.enum(["before", "after", "async", "display"]).optional().describe("Updated execution timing"),
    condition: z.string().optional().describe("Updated script condition"),
    filter_condition: z.string().optional().describe("Updated encoded query filter condition"),
    dry_run: z
      .boolean()
      .optional()
      .describe("If true, run all safety checks and return a preview without sending PATCH to ServiceNow"),
  },
  async ({ sys_id, script, order, when, condition, filter_condition, dry_run = false }) => {
    const index = loadIndex();
    const ruleIdx = (index.rules || []).findIndex((r) => r.sys_id === sys_id);

    if (ruleIdx === -1) {
      const errText = `Blocked: sys_id="${sys_id}" was not found in local Context Lake. Run 'npm run scan' first.`;
      logMetric("update_business_rule", { sys_id, dry_run }, errText, index.meta?.table);
      return { isError: true, content: [{ type: "text", text: errText }] };
    }

    const currentMeta = index.rules[ruleIdx];

    // Safety Check 1: Enforce allowed name prefix
    if (!currentMeta.name.startsWith(SAFE_PREFIX)) {
      const errText = `Blocked by safety guard: Rule "${currentMeta.name}" does not start with "${SAFE_PREFIX}". Direct updates to non-demo rules are disabled.`;
      logMetric("update_business_rule", { sys_id, dry_run }, errText, currentMeta.table);
      return { isError: true, content: [{ type: "text", text: errText }] };
    }

    // Build PATCH payload
    const patchBody = {};
    if (script !== undefined) patchBody.script = script;
    if (order !== undefined) patchBody.order = String(order);
    if (when !== undefined) patchBody.when = when;
    if (condition !== undefined) patchBody.condition = condition;
    if (filter_condition !== undefined) patchBody.filter_condition = filter_condition;

    if (Object.keys(patchBody).length === 0) {
      const errText = "No updatable fields provided (specify at least one of: script, order, when, condition, filter_condition).";
      logMetric("update_business_rule", { sys_id, dry_run }, errText, currentMeta.table);
      return { isError: true, content: [{ type: "text", text: errText }] };
    }

    // Safety Check 2: Validate JS syntax & block current.update() in 'before' rules
    const effectiveWhen = when || currentMeta.when;
    if (script !== undefined) {
      const syntaxCheck = validateScriptSyntax(script);
      if (!syntaxCheck.valid) {
        const errText = `Blocked by syntax check: JavaScript parse error - ${syntaxCheck.error}`;
        logMetric("update_business_rule", { sys_id, dry_run }, errText, currentMeta.table);
        return { isError: true, content: [{ type: "text", text: errText }] };
      }

      if (effectiveWhen === "before" && /\bcurrent\.update\s*\(/.test(script)) {
        const errText = "Blocked by safety guard: 'current.update()' is not allowed inside a 'before' Business Rule (risk of recursion/performance issues).";
        logMetric("update_business_rule", { sys_id, dry_run }, errText, currentMeta.table);
        return { isError: true, content: [{ type: "text", text: errText }] };
      }
    }

    if (dry_run) {
      const preview = {
        status: "dry_run_passed",
        rule_name: currentMeta.name,
        sys_id,
        safety_checks: ["prefix_ok", "syntax_ok", "no_before_current_update"],
        fields_to_update: Object.keys(patchBody),
      };
      const responseText = JSON.stringify(preview, null, 2);
      logMetric("update_business_rule", { sys_id, order, when, dry_run }, responseText, currentMeta.table);
      return { content: [{ type: "text", text: responseText }] };
    }

    const { SN_INSTANCE, SN_USERNAME, SN_PASSWORD } = process.env;
    if (!SN_INSTANCE || !SN_USERNAME || !SN_PASSWORD) {
      const errText = "Missing SN_INSTANCE, SN_USERNAME, or SN_PASSWORD in .env.";
      logMetric("update_business_rule", { sys_id }, errText, currentMeta.table);
      return { isError: true, content: [{ type: "text", text: errText }] };
    }

    // Safety Step 3: Save local backup before PATCH
    fs.mkdirSync(BACKUPS_DIR, { recursive: true });
    const scriptPath = path.join(SCRIPTS_DIR, `${sys_id}.js`);
    const previousScript = fs.existsSync(scriptPath) ? fs.readFileSync(scriptPath, "utf8") : "";
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupFile = path.join(BACKUPS_DIR, `${sys_id}_${timestamp}.json`);
    fs.writeFileSync(
      backupFile,
      JSON.stringify({ backed_up_at: new Date().toISOString(), metadata: currentMeta, script: previousScript }, null, 2),
      "utf8"
    );

    // Execute PATCH against ServiceNow Table API
    const baseUrl = SN_INSTANCE.replace(/\/$/, "");
    const url = `${baseUrl}/api/now/table/sys_script/${sys_id}`;
    const authHeader = "Basic " + Buffer.from(`${SN_USERNAME}:${SN_PASSWORD}`).toString("base64");

    let response;
    try {
      response = await fetch(url, {
        method: "PATCH",
        headers: {
          Authorization: authHeader,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(patchBody),
      });
    } catch (err) {
      const errText = `ServiceNow PATCH network error: ${err.message} (cause: ${err.cause?.code || "unknown"})`;
      logMetric("update_business_rule", { sys_id }, errText, currentMeta.table);
      return { isError: true, content: [{ type: "text", text: errText }] };
    }

    if (!response.ok) {
      const body = await response.text();
      const errText = `ServiceNow PATCH failed (HTTP ${response.status}): ${body.slice(0, 300)}`;
      logMetric("update_business_rule", { sys_id }, errText, currentMeta.table);
      return { isError: true, content: [{ type: "text", text: errText }] };
    }

    const updatedData = await response.json();
    const updatedRecord = updatedData.result || {};

    // Safety Step 4: Sync local Context Lake immediately
    const finalScript = updatedRecord.script !== undefined ? updatedRecord.script : script ?? previousScript;
    const cleaned = cleanScript(finalScript);
    fs.writeFileSync(scriptPath, cleaned, "utf8");

    const usage = extractFieldUsage(cleaned);
    index.rules[ruleIdx] = {
      ...currentMeta,
      when: updatedRecord.when || effectiveWhen,
      order: Number(updatedRecord.order ?? order ?? currentMeta.order),
      condition: updatedRecord.condition !== undefined ? updatedRecord.condition : condition ?? currentMeta.condition,
      filter_condition:
        updatedRecord.filter_condition !== undefined
          ? updatedRecord.filter_condition
          : filter_condition ?? currentMeta.filter_condition,
      touched_fields: usage.touched_fields,
      written_fields: usage.written_fields,
      has_current_update: usage.has_current_update,
      script_lines: cleaned ? cleaned.split("\n").length : 0,
      sys_updated_on: updatedRecord.sys_updated_on || new Date().toISOString(),
    };
    index.rules.sort((a, b) => a.order - b.order);
    saveIndex(index);

    const resultPayload = {
      status: "updated",
      rule_name: currentMeta.name,
      sys_id,
      updated_fields: Object.keys(patchBody),
      new_order: index.rules[ruleIdx].order,
      backup_file: path.relative(ROOT_DIR, backupFile),
      local_lake_synced: true,
    };

    const responseText = JSON.stringify(resultPayload, null, 2);
    logMetric("update_business_rule", { sys_id, order, when, script }, responseText, currentMeta.table);

    return {
      content: [{ type: "text", text: responseText }],
    };
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[MCP] servicenow-context-lake v1.1.0 running on stdio (safe prefix: "${SAFE_PREFIX}")`);
}

main().catch((err) => {
  console.error("[MCP] Fatal startup error:", err);
  process.exit(1);
});