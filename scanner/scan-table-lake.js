import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSnClient } from "../shared/sn-client.js";
import { extractScriptMetadata } from "../shared/script-analyzer.js";
import { buildSchemaData, buildCatalogAndFieldMap } from "./lake-builder.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, "..");

function estimateTokens(text) {
  return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

function mergeRecordsById(existing = [], incoming = []) {
  const map = new Map(existing.map((r) => [r.sys_id, r]));
  for (const rec of incoming) {
    if (String(rec.active) === "false" || String(rec.inactive) === "true") {
      map.delete(rec.sys_id);
    } else {
      map.set(rec.sys_id, rec);
    }
  }
  return [...map.values()];
}

export async function scanTableLake({
  table = process.env.SN_TARGET_TABLE || "incident",
  incremental = false,
  snClient = null,
  rootDir = DEFAULT_ROOT,
} = {}) {
  const client = snClient || createSnClient();
  const safePrefix = process.env.SN_SAFE_PREFIX || "[DEMO]";

  const rawTableDir = path.join(rootDir, "context-lake", "raw", table);
  const lakeTableDir = path.join(rootDir, "context-lake", "lake", table);
  const legacyRawPath = path.join(rootDir, "context-lake", "raw", `${table}_br.json`);

  fs.mkdirSync(rawTableDir, { recursive: true });
  fs.mkdirSync(lakeTableDir, { recursive: true });

  const catalogPath = path.join(lakeTableDir, "catalog.json");
  const rawBundlePath = path.join(rawTableDir, "bundle.json");

  let priorRaw = null;
  let sinceQuery = "";
  if (incremental && fs.existsSync(catalogPath) && fs.existsSync(rawBundlePath)) {
    const priorCatalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
    priorRaw = JSON.parse(fs.readFileSync(rawBundlePath, "utf8"));
    if (priorCatalog.meta?.scanned_at) {
      const snTs = priorCatalog.meta.scanned_at.replace("T", " ").replace(/\.\d+Z$/, "");
      sinceQuery = `^sys_updated_on>=${snTs}`;
    }
  }

  console.log(
    `[Scanner] Scanning multi-config Context Lake for '${table}' (${sinceQuery ? "incremental" : "full"})...`
  );

  // Watermark captured before any network call so records updated mid-scan are re-fetched next time.
  const scanStartedAt = new Date().toISOString();

  // In incremental mode, omit active/inactive filters so deactivated records are returned
  // and mergeRecordsById can drop them from the prior bundle.
  const activeQ = sinceQuery ? "" : "^active=true";
  const inactiveQ = sinceQuery ? "" : "^inactive=false";

  const inheritanceChain = await client.resolveInheritanceChain(table);
  const chainCsv = inheritanceChain.join(",");
  const parentsCsv = inheritanceChain.slice(1).join(",");

  const [dictRes, ovRes, choiceRes, brRes, arRes] = await Promise.all([
    client.getRecords("sys_dictionary", {
      query: `nameIN${chainCsv}${activeQ}^elementISNOTEMPTY${sinceQuery}`,
      fields: [
        "sys_id",
        "name",
        "element",
        "column_label",
        "internal_type",
        "reference",
        "mandatory",
        "read_only",
        "default_value",
        "reference_qual",
        "active",
        "sys_updated_on",
      ],
      limit: 1000,
    }),
    client.getRecords("sys_dictionary_override", {
      query: `name=${table}${sinceQuery}`,
      fields: [
        "sys_id",
        "name",
        "element",
        "mandatory",
        "mandatory_override",
        "read_only",
        "read_only_override",
        "default_value",
        "default_value_override",
        "reference_qual",
        "reference_qual_override",
        "sys_policy",
        "sys_updated_on",
      ],
      limit: 300,
    }),
    client.getRecords("sys_choice", {
      query: `nameIN${chainCsv}${inactiveQ}${sinceQuery}`,
      fields: ["sys_id", "name", "element", "label", "value", "sequence", "inactive"],
      limit: 1500,
    }),
    client.getRecords("sys_script", {
      query: `collectionIN${chainCsv}${activeQ}${sinceQuery}^ORDERBYorder`,
      fields: [
        "sys_id",
        "name",
        "collection",
        "when",
        "order",
        "advanced",
        "action_insert",
        "action_update",
        "action_delete",
        "action_query",
        "filter_condition",
        "condition",
        "template",
        "abort_action",
        "add_message",
        "message",
        "description",
        "script",
        "active",
        "sys_policy",
        "sys_updated_on",
      ],
      limit: 400,
    }),
    client.getRecords("sysrule_assignment", {
      query: `table=${table}${activeQ}${sinceQuery}^ORDERBYorder`,
      fields: [
        "sys_id",
        "name",
        "table",
        "condition",
        "group",
        "user",
        "script",
        "order",
        "active",
        "sys_policy",
        "sys_updated_on",
      ],
      limit: 200,
      allowForbidden: true,
    }),
  ]);

  const uipQuery = parentsCsv
    ? `table=${table}${activeQ}${sinceQuery}^NQtableIN${parentsCsv}${activeQ}^inherit=true${sinceQuery}`
    : `table=${table}${activeQ}${sinceQuery}`;
  const csQuery = parentsCsv
    ? `table=${table}${activeQ}${sinceQuery}^NQtableIN${parentsCsv}${activeQ}^inherited=true${sinceQuery}`
    : `table=${table}${activeQ}${sinceQuery}`;

  const [uipRes, csRes] = await Promise.all([
    client.getRecords("sys_ui_policy", {
      query: uipQuery,
      fields: [
        "sys_id",
        "short_description",
        "table",
        "conditions",
        "on_load",
        "reverse_if_false",
        "inherit",
        "order",
        "run_scripts",
        "active",
        "sys_policy",
        "sys_updated_on",
      ],
      limit: 300,
    }),
    client.getRecords("sys_script_client", {
      query: csQuery,
      fields: [
        "sys_id",
        "name",
        "table",
        "type",
        "field",
        "inherited",
        "script",
        "active",
        "sys_policy",
        "sys_updated_on",
      ],
      limit: 300,
    }),
  ]);

  const dictionaryRecords = priorRaw
    ? mergeRecordsById(priorRaw.dictionaryRecords, dictRes.records)
    : dictRes.records;
  const overrideRecords = priorRaw
    ? mergeRecordsById(priorRaw.overrideRecords, ovRes.records)
    : ovRes.records;
  const choiceRecords = priorRaw
    ? mergeRecordsById(priorRaw.choiceRecords, choiceRes.records)
    : choiceRes.records;
  const businessRules = priorRaw
    ? mergeRecordsById(priorRaw.businessRules, brRes.records)
    : brRes.records;
  const assignmentRules = priorRaw
    ? mergeRecordsById(priorRaw.assignmentRules, arRes.records)
    : arRes.records;
  const uiPolicies = priorRaw
    ? mergeRecordsById(priorRaw.uiPolicies, uipRes.records)
    : uipRes.records;
  const clientScripts = priorRaw
    ? mergeRecordsById(priorRaw.clientScripts, csRes.records)
    : csRes.records;

  const uipIds = uiPolicies.map((u) => u.sys_id);
  const uipActionsRes = await client.getRecordsChunked("sys_ui_policy_action", {
    field: "ui_policy",
    values: uipIds,
    fields: ["sys_id", "ui_policy", "field", "mandatory", "visible", "disabled", "cleared"],
  });
  const uiPolicyActions = uipActionsRes.records;

  // Discover referenced Script Includes + *SNC base/wrapper pairs + prefixed custom includes
  const referencedNames = new Set();
  for (const br of businessRules) {
    for (const cls of extractScriptMetadata(br.script || "").called_script_includes) {
      referencedNames.add(cls);
      referencedNames.add(`${cls}SNC`);
      if (cls.endsWith("SNC")) referencedNames.add(cls.slice(0, -3));
    }
  }

  const [refSiRes, prefSiRes] = await Promise.all([
    client.getRecordsChunked("sys_script_include", {
      field: "name",
      values: [...referencedNames],
      extraQuery: "active=true",
      fields: ["sys_id", "name", "api_name", "client_callable", "script", "sys_policy", "sys_updated_on"],
      allowForbidden: true,
    }),
    client.getRecords("sys_script_include", {
      query: `active=true^nameSTARTSWITH${safePrefix}`,
      fields: ["sys_id", "name", "api_name", "client_callable", "script", "sys_policy", "sys_updated_on"],
      limit: 100,
      allowForbidden: true,
    }),
  ]);
  const scriptIncludes = mergeRecordsById(refSiRes.records, prefSiRes.records);

  // Build update_name list for OOB origin tracking
  const updateNames = [
    ...overrideRecords.map((r) => `sys_dictionary_override_${r.sys_id}`),
    ...businessRules.map((r) => `sys_script_${r.sys_id}`),
    ...uiPolicies.map((r) => `sys_ui_policy_${r.sys_id}`),
    ...assignmentRules.map((r) => `sysrule_assignment_${r.sys_id}`),
    ...clientScripts.map((r) => `sys_script_client_${r.sys_id}`),
    ...scriptIncludes.map((r) => `sys_script_include_${r.sys_id}`),
  ];

  const tracking = await client.fetchOriginTrackingSets(updateNames);
  const originContext = {
    customerUpdatesSet: tracking.customerUpdatesSet,
    baselineVersionsSet: tracking.baselineVersionsSet,
    versionTableAvailable: tracking.versionTableAvailable,
    safePrefix,
  };

  const rawBundle = {
    dictionaryRecords,
    overrideRecords,
    choiceRecords,
    businessRules,
    uiPolicies,
    uiPolicyActions,
    assignmentRules,
    clientScripts,
    scriptIncludes,
  };

  const rawJson = JSON.stringify(rawBundle, null, 2);
  fs.writeFileSync(rawBundlePath, rawJson, "utf8");
  fs.writeFileSync(legacyRawPath, JSON.stringify(businessRules, null, 2), "utf8");

  const schemaData = buildSchemaData({
    table,
    inheritanceChain,
    dictionaryRecords,
    overrideRecords,
    choiceRecords,
    originContext,
  });

  const scannedAt = scanStartedAt;
  const { catalog, fieldMap, scriptFiles } = buildCatalogAndFieldMap({
    table,
    inheritanceChain,
    schemaData,
    rawArtifacts: rawBundle,
    originContext,
    scannedAt,
    warnings: tracking.warnings,
  });

  const schemaJson = JSON.stringify(schemaData, null, 2);
  const catalogJson = JSON.stringify(catalog, null, 2);
  const fieldMapJson = JSON.stringify(fieldMap, null, 2);

  fs.writeFileSync(path.join(lakeTableDir, "schema.json"), schemaJson, "utf8");
  fs.writeFileSync(catalogPath, catalogJson, "utf8");
  fs.writeFileSync(path.join(lakeTableDir, "field-map.json"), fieldMapJson, "utf8");

  // Write cleaned script files by category & prune stale files
  for (const folder of ["br", "client_script", "script_include"]) {
    const dir = path.join(lakeTableDir, "scripts", folder);
    fs.mkdirSync(dir, { recursive: true });
    const expected = new Set(
      scriptFiles.filter((f) => f.folder === folder).map((f) => `${f.sys_id}.js`)
    );
    for (const f of scriptFiles.filter((x) => x.folder === folder)) {
      fs.writeFileSync(path.join(dir, `${f.sys_id}.js`), f.code, "utf8");
    }
    for (const existingFile of fs.readdirSync(dir)) {
      if (existingFile.endsWith(".js") && !expected.has(existingFile)) {
        fs.unlinkSync(path.join(dir, existingFile));
      }
    }
  }

  const rawTokens = estimateTokens(rawJson);
  const catalogTokens = estimateTokens(catalogJson);
  const fieldMapTokens = estimateTokens(fieldMapJson);
  const savingsPct =
    rawTokens > 0 ? (((rawTokens - catalogTokens) / rawTokens) * 100).toFixed(1) : "0.0";

  console.log(`[Scanner] Completed at ${scannedAt} | Chain: ${inheritanceChain.join(" -> ")}`);
  console.log(`[Scanner] Counts:`, catalog.meta.counts);
  console.log(
    `[Scanner] Raw bundle: ~${rawTokens} tokens | Catalog: ~${catalogTokens} tokens (${savingsPct}% smaller) | Field-map: ~${fieldMapTokens} tokens`
  );

  return { schema: schemaData, catalog, fieldMap };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const incremental = process.argv.includes("--incremental");
  scanTableLake({ incremental }).catch((err) => {
    console.error("[Scanner] Error:", err.message);
    process.exit(1);
  });
}
