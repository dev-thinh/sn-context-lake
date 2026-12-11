import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const RAW_DIR = path.join(ROOT_DIR, "context-lake", "raw");
const LAKE_DIR = path.join(ROOT_DIR, "context-lake", "lake");
const SCRIPTS_DIR = path.join(LAKE_DIR, "scripts");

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

function estimateTokens(text) {
  // Rule-of-thumb estimate for JS/JSON (~4 characters per token)
  return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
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

  // Detect direct assignment: current.assignment_group = ...
  for (const match of script.matchAll(/\bcurrent\.([a-zA-Z0-9_]+)\s*=(?!=)/g)) {
    if (!IGNORED_CURRENT_METHODS.has(match[1])) {
      written.add(match[1]);
      touched.add(match[1]);
    }
  }

  // Detect current.setValue('field', ...)
  for (const match of script.matchAll(/\bcurrent\.setValue\(\s*['"]([a-zA-Z0-9_]+)['"]/g)) {
    written.add(match[1]);
    touched.add(match[1]);
  }

  // Detect current.getValue('field') or current.getDisplayValue('field')
  for (const match of script.matchAll(/\bcurrent\.get(?:Display)?Value\(\s*['"]([a-zA-Z0-9_]+)['"]/g)) {
    touched.add(match[1]);
  }

  // Detect general property access: current.category, current.priority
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

function getActions(rule) {
  const actions = [];
  if (rule.action_insert === "true") actions.push("insert");
  if (rule.action_update === "true") actions.push("update");
  if (rule.action_delete === "true") actions.push("delete");
  if (rule.action_query === "true") actions.push("query");
  return actions;
}

export async function scanBusinessRules(table = process.env.SN_TARGET_TABLE || "incident") {
  const { SN_INSTANCE, SN_USERNAME, SN_PASSWORD } = process.env;

  if (!SN_INSTANCE || !SN_USERNAME || !SN_PASSWORD) {
    throw new Error("Missing SN_INSTANCE, SN_USERNAME, or SN_PASSWORD in .env");
  }

  fs.mkdirSync(RAW_DIR, { recursive: true });
  fs.mkdirSync(SCRIPTS_DIR, { recursive: true });

  const baseUrl = SN_INSTANCE.replace(/\/$/, "");
  const query = new URLSearchParams({
    sysparm_query: `collection=${table}^active=true^ORDERBYorder`,
    sysparm_fields: [
      "sys_id",
      "name",
      "collection",
      "when",
      "order",
      "action_insert",
      "action_update",
      "action_delete",
      "action_query",
      "filter_condition",
      "condition",
      "description",
      "script",
      "sys_updated_on",
    ].join(","),
    sysparm_limit: "200",
  });

  const url = `${baseUrl}/api/now/table/sys_script?${query.toString()}`;
  const authHeader = "Basic " + Buffer.from(`${SN_USERNAME}:${SN_PASSWORD}`).toString("base64");

  console.log(`[Scanner] Fetching active Business Rules for table '${table}'...`);

  const response = await fetch(url, {
    headers: {
      Authorization: authHeader,
      Accept: "application/json",
    },
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`ServiceNow API failed (HTTP ${response.status}): ${body.slice(0, 300)}`);
  }

  const payload = await response.json();
  const rawRules = payload.result || [];

  // 1. Save raw snapshot (baseline for token comparison)
  const rawPath = path.join(RAW_DIR, `${table}_br.json`);
  const rawContent = JSON.stringify(rawRules, null, 2);
  fs.writeFileSync(rawPath, rawContent, "utf8");

  // 2. Build compressed Context Lake (index + individual cleaned scripts)
  const activeSysIds = new Set();
  const indexedRules = rawRules.map((rule) => {
    const cleaned = cleanScript(rule.script || "");
    const scriptPath = path.join(SCRIPTS_DIR, `${rule.sys_id}.js`);
    fs.writeFileSync(scriptPath, cleaned, "utf8");
    activeSysIds.add(`${rule.sys_id}.js`);

    const usage = extractFieldUsage(cleaned);

    return {
      sys_id: rule.sys_id,
      name: rule.name,
      table: rule.collection,
      when: rule.when || "before",
      order: Number(rule.order) || 100,
      actions: getActions(rule),
      filter_condition: rule.filter_condition || "",
      condition: rule.condition || "",
      description: (rule.description || "").slice(0, 160),
      touched_fields: usage.touched_fields,
      written_fields: usage.written_fields,
      has_current_update: usage.has_current_update,
      script_lines: cleaned ? cleaned.split("\n").length : 0,
      sys_updated_on: rule.sys_updated_on,
    };
  });

  // Remove stale script files from previous scans
  for (const file of fs.readdirSync(SCRIPTS_DIR)) {
    if (file.endsWith(".js") && !activeSysIds.has(file)) {
      fs.unlinkSync(path.join(SCRIPTS_DIR, file));
    }
  }

  const indexData = {
    meta: {
      table,
      scanned_at: new Date().toISOString(),
      total_rules: indexedRules.length,
    },
    rules: indexedRules,
  };

  const indexPath = path.join(LAKE_DIR, "index.json");
  const indexContent = JSON.stringify(indexData, null, 2);
  fs.writeFileSync(indexPath, indexContent, "utf8");

  const rawTokens = estimateTokens(rawContent);
  const indexTokens = estimateTokens(indexContent);
  const reductionPct = rawTokens > 0 ? (((rawTokens - indexTokens) / rawTokens) * 100).toFixed(1) : "0.0";

  console.log(`[Scanner] Completed at ${indexData.meta.scanned_at}`);
  console.log(`[Scanner] Total active rules indexed: ${indexedRules.length}`);
  console.log(`[Scanner] Raw baseline : ${rawPath} (~${rawTokens} est. tokens)`);
  console.log(`[Scanner] Lake index   : ${indexPath} (~${indexTokens} est. tokens)`);
  console.log(`[Scanner] Index vs Raw : ~${reductionPct}% fewer tokens than loading full raw JSON`);

  return indexData;
}

// Allow direct CLI execution
const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  scanBusinessRules().catch((err) => {
    console.error("[Scanner] Error:", err.message);
    if (err.cause) {
      console.error("[Scanner] Cause:", err.cause.code || err.cause.message || err.cause);
    }
    process.exit(1);
  });
}