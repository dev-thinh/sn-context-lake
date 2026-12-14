import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { encodeTemplate } from "../shared/template-codec.js";
import { lintScript } from "../shared/script-analyzer.js";
import { createSnClient } from "../shared/sn-client.js";
import { scanTableLake } from "../scanner/scan-table-lake.js";
import {
  loadTableLake,
  validateFieldsAndChoices,
  validateDictionaryOverrideTarget,
  enforceOobAndPrefixGuard,
  evaluateUpdateSetGuard,
  recommendMechanisms,
  writeBackupSnapshot,
  validateSafeSysId,
} from "./guardrails.js";

function copyDefinedStrings(target, source, keys) {
  for (const k of keys) {
    if (source[k] !== undefined && source[k] !== null) {
      target[k] = String(source[k]);
    }
  }
}

function buildRollbackRestoreBody(snap) {
  const prev = snap.previous;
  const restoreBody = {};
  if (snap.artifact_type === "dictionary_override") {
    copyDefinedStrings(restoreBody, prev, [
      "mandatory",
      "mandatory_override",
      "read_only",
      "read_only_override",
      "default_value",
      "default_value_override",
      "reference_qual",
      "reference_qual_override",
    ]);
    return restoreBody;
  }
  if (snap.artifact_type === "business_rule_nocode") {
    copyDefinedStrings(restoreBody, prev, [
      "name",
      "when",
      "order",
      "filter_condition",
      "abort_action",
      "add_message",
      "message",
    ]);
    if (Array.isArray(prev.actions)) {
      restoreBody.action_insert = String(prev.actions.includes("insert"));
      restoreBody.action_update = String(prev.actions.includes("update"));
    }
    if (prev.set_field_values !== undefined) {
      restoreBody.template = encodeTemplate(prev.set_field_values);
    }
    restoreBody.advanced = "false";
    restoreBody.script = "";
    return restoreBody;
  }
  if (snap.artifact_type === "assignment_rule") {
    copyDefinedStrings(restoreBody, prev, ["name", "order", "condition", "group", "user"]);
    return restoreBody;
  }
  if (snap.artifact_type === "ui_policy") {
    copyDefinedStrings(restoreBody, prev, [
      "short_description",
      "conditions",
      "order",
      "on_load",
      "reverse_if_false",
      "run_scripts",
    ]);
    return restoreBody;
  }
  if (snap.artifact_type === "scripted_br") {
    copyDefinedStrings(restoreBody, prev, ["name", "when", "order", "filter_condition", "condition"]);
    if (Array.isArray(prev.actions)) {
      restoreBody.action_insert = String(prev.actions.includes("insert"));
      restoreBody.action_update = String(prev.actions.includes("update"));
      restoreBody.action_delete = String(prev.actions.includes("delete"));
      restoreBody.action_query = String(prev.actions.includes("query"));
    }
    if (snap.previous_script !== undefined) restoreBody.script = snap.previous_script;
    return restoreBody;
  }
  if (snap.artifact_type === "client_script") {
    copyDefinedStrings(restoreBody, prev, ["name", "type", "field"]);
    if (snap.previous_script !== undefined) restoreBody.script = snap.previous_script;
    return restoreBody;
  }
  if (snap.artifact_type === "script_include") {
    copyDefinedStrings(restoreBody, prev, ["name", "client_callable"]);
    if (snap.previous_script !== undefined) restoreBody.script = snap.previous_script;
    return restoreBody;
  }
  copyDefinedStrings(restoreBody, prev, [
    "when",
    "order",
    "filter_condition",
    "condition",
    "conditions",
    "short_description",
    "name",
  ]);
  if (snap.previous_script !== undefined) restoreBody.script = snap.previous_script;
  return restoreBody;
}

function estimateTokens(text) {
  return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

export function registerContextLakeTools(
  server,
  {
    rootDir,
    safePrefix = process.env.SN_SAFE_PREFIX || "[DEMO]",
    requireCustomUpdateSet = process.env.SN_REQUIRE_CUSTOM_UPDATE_SET === "true",
    allowOverrideEdit = process.env.SN_ALLOW_OVERRIDE_EDIT === "true",
    getSnClient = () => createSnClient(),
    rescanLake = (opts) => scanTableLake({ ...opts, rootDir }),
  }
) {
  let sessionTokens = 0;
  const metricsLogPath = path.join(rootDir, "context-lake", "mcp-metrics.log");

  function getRawBaselineTokens(table) {
    const bundlePath = path.join(rootDir, "context-lake", "raw", table, "bundle.json");
    if (fs.existsSync(bundlePath)) {
      return estimateTokens(fs.readFileSync(bundlePath, "utf8"));
    }
    const legacyPath = path.join(rootDir, "context-lake", "raw", `${table}_br.json`);
    if (fs.existsSync(legacyPath)) {
      return estimateTokens(fs.readFileSync(legacyPath, "utf8"));
    }
    return null;
  }

  function respond(toolName, args, payloadObj, table = "incident", isError = false) {
    const text = typeof payloadObj === "string" ? payloadObj : JSON.stringify(payloadObj, null, 2);
    const estTokens = estimateTokens(text);
    sessionTokens += estTokens;
    const rawTokens = getRawBaselineTokens(table);
    const ratioInfo = rawTokens
      ? ` | session_vs_raw=${((sessionTokens / rawTokens) * 100).toFixed(1)}% of ~${rawTokens} raw est. tokens`
      : "";

    const safeArgs = { ...args };
    if (typeof safeArgs.script === "string" && safeArgs.script.length > 80) {
      safeArgs.script = `<${safeArgs.script.length} chars>`;
    }

    const line = `[${new Date().toISOString()}] [MCP] tool=${toolName} args=${JSON.stringify(
      safeArgs
    )} est_tokens=${estTokens} session_total=${sessionTokens}${ratioInfo}`;
    fs.mkdirSync(path.dirname(metricsLogPath), { recursive: true });
    fs.appendFileSync(metricsLogPath, line + "\n", "utf8");

    return {
      ...(isError ? { isError: true } : {}),
      content: [{ type: "text", text }],
    };
  }

  function findExistingInCatalog(catalog, categoryKey, sysId) {
    if (!sysId) return null;
    return (catalog[categoryKey] || []).find((item) => item.sys_id === sysId) || null;
  }

  // 1. inspect_field_context
  server.tool(
    "inspect_field_context",
    "Inspect full schema, inheritance (e.g. task vs incident), valid choices, touching UI Policies, Assignment Rules, Declarative/Scripted Business Rules, and ranked UI-First No-Code recommendations for a field.",
    {
      table: z.string().optional().describe("Target ServiceNow table (default: SN_TARGET_TABLE or 'incident')"),
      field: z.string().min(1).describe("Exact field column name (e.g. assignment_group, priority, state)"),
    },
    async ({ table = process.env.SN_TARGET_TABLE || "incident", field }) => {
      const { schema, fieldMap } = loadTableLake(rootDir, table);
      const fieldSchema = schema.fields?.[field] || null;
      if (!fieldSchema) {
        const candidates = Object.keys(schema.fields || {}).filter((k) =>
          k.toLowerCase().includes(field.toLowerCase())
        );
        return respond(
          "inspect_field_context",
          { table, field },
          `Field '${field}' not found in '${table}' schema. Similar columns: ${
            candidates.slice(0, 10).join(", ") || "(none)"
          }`,
          table,
          true
        );
      }

      const payload = {
        table,
        inheritance_chain: schema.meta?.inheritance_chain,
        field_schema: fieldSchema,
        touching_configs: fieldMap[field] || {},
        recommended_mechanisms: recommendMechanisms(schema, table, field),
      };
      return respond("inspect_field_context", { table, field }, payload, table);
    }
  );

  // 2. search_configs
  server.tool(
    "search_configs",
    "Search across all scanned ServiceNow configurations (UI Policies, Assignment Rules, Dictionary Overrides, No-Code & Scripted Business Rules, Client Scripts, Script Includes) in the local Context Lake.",
    {
      table: z.string().optional().describe("Target table (default: incident)"),
      type: z
        .enum([
          "all",
          "dictionary_override",
          "ui_policy",
          "assignment_rule",
          "declarative_br",
          "scripted_br",
          "client_script",
          "script_include",
        ])
        .optional()
        .describe("Configuration category filter"),
      field: z.string().optional().describe("Filter by touched/written/target field"),
      origin: z
        .enum(["OOB_PROTECTED", "OOB_BASELINE", "OOB_MODIFIED", "CUSTOM"])
        .optional()
        .describe("Filter by OOB vs Custom classification"),
      when: z.enum(["before", "after", "async", "display"]).optional().describe("Filter BR timing"),
      keyword: z.string().optional().describe("Case-insensitive keyword search"),
      limit: z.number().int().min(1).max(15).optional().describe("Max items to return (default 10)"),
    },
    async ({ table = process.env.SN_TARGET_TABLE || "incident", type = "all", field, origin, when, keyword, limit = 10 }) => {
      const { catalog } = loadTableLake(rootDir, table);
      const mapKeyToType = [
        ["dictionary_overrides", "dictionary_override"],
        ["ui_policies", "ui_policy"],
        ["assignment_rules", "assignment_rule"],
        ["declarative_brs", "declarative_br"],
        ["scripted_brs", "scripted_br"],
        ["client_scripts", "client_script"],
        ["script_includes", "script_include"],
      ];

      let items = [];
      for (const [catKey, itemType] of mapKeyToType) {
        if (type !== "all" && type !== itemType) continue;
        for (const entry of catalog[catKey] || []) {
          items.push({ config_type: itemType, ...entry });
        }
      }

      if (origin) items = items.filter((i) => i.origin === origin);
      if (when) items = items.filter((i) => (i.when || "").toLowerCase() === when.toLowerCase());
      if (field) {
        const f = field.toLowerCase();
        items = items.filter((i) => {
          const fields = [
            i.element,
            i.field,
            ...(i.written_fields || []),
            ...(i.touched_fields || []),
            ...((i.actions || []).map((a) => (typeof a === "object" ? a.field : ""))),
            ...(i.group ? ["assignment_group"] : []),
            ...(i.user ? ["assigned_to"] : []),
          ]
            .filter(Boolean)
            .map((x) => String(x).toLowerCase());
          return fields.some((x) => x.includes(f));
        });
      }
      if (keyword) {
        const kw = keyword.toLowerCase();
        items = items.filter((i) =>
          [i.name, i.short_description, i.filter_condition, i.conditions, i.condition, i.element]
            .filter(Boolean)
            .join(" ")
            .toLowerCase()
            .includes(kw)
        );
      }

      const sliced = items.slice(0, limit);
      return respond(
        "search_configs",
        { table, type, field, origin, when, keyword, limit },
        {
          table,
          scanned_at: catalog.meta?.scanned_at,
          total_matched: items.length,
          returned: sliced.length,
          items: sliced,
        },
        table
      );
    }
  );

  // 3. get_script_code
  server.tool(
    "get_script_code",
    "Retrieve stripped JS code for a single scripted artifact (scripted_br, client_script, or script_include) by sys_id. Only call when Pro-Code inspection is required.",
    {
      table: z.string().optional().describe("Target table (default: incident)"),
      type: z.enum(["scripted_br", "client_script", "script_include"]).describe("Scripted config category"),
      sys_id: z.string().min(1).describe("Exact sys_id from search_configs"),
    },
    async ({ table = process.env.SN_TARGET_TABLE || "incident", type, sys_id }) => {
      if (sys_id) validateSafeSysId(sys_id);
      const { catalog, lakeTableDir } = loadTableLake(rootDir, table);
      const folderMap = {
        scripted_br: ["scripted_brs", "br"],
        client_script: ["client_scripts", "client_script"],
        script_include: ["script_includes", "script_include"],
      };
      const [catKey, folder] = folderMap[type];
      const meta = findExistingInCatalog(catalog, catKey, sys_id);
      if (!meta) {
        return respond(
          "get_script_code",
          { table, type, sys_id },
          `${type} sys_id='${sys_id}' not found in Context Lake.`,
          table,
          true
        );
      }
      const scriptPath = path.join(lakeTableDir, "scripts", folder, `${sys_id}.js`);
      const code = fs.existsSync(scriptPath) ? fs.readFileSync(scriptPath, "utf8") : "";
      const header = [
        `// Type: ${type} | Origin: ${meta.origin}`,
        `// Name: ${meta.name} | sys_id: ${meta.sys_id}`,
        meta.when ? `// Table: ${meta.table} | When: ${meta.when} | Order: ${meta.order}` : "",
        meta.filter_condition ? `// Filter Condition: ${meta.filter_condition}` : "",
        "",
        code || "// (empty script)",
      ]
        .filter((line, idx) => line !== "" || idx >= 4)
        .join("\n");

      return respond("get_script_code", { table, type, sys_id }, header, table);
    }
  );

  // 4. get_update_set_status
  server.tool(
    "get_update_set_status",
    "Check the currently active ServiceNow Update Set on the Dev instance for SN_USERNAME and optionally list open 'in progress' Update Sets.",
    {
      list_in_progress: z.boolean().optional().describe("List up to 20 open 'in progress' Update Sets on Dev"),
    },
    async ({ list_in_progress = true }) => {
      const snClient = getSnClient();
      const status = await snClient.getActiveUpdateSet({ listInProgress: list_in_progress });
      const guard = evaluateUpdateSetGuard(status, requireCustomUpdateSet);
      return respond("get_update_set_status", { list_in_progress }, { ...status, guard });
    }
  );

  // 5. upsert_dictionary_override
  server.tool(
    "upsert_dictionary_override",
    "UI-Equivalent No-Code tool: Create or update a Dictionary Override (sys_dictionary_override) on a child table (e.g. incident) for an inherited column (e.g. from task), preserving OOB parent dictionary.",
    {
      table: z.string().optional().describe("Child table name (default: incident)"),
      sys_id: z.string().optional().describe("Existing sys_dictionary_override sys_id if updating"),
      element: z.string().min(1).describe("Inherited column name (e.g. assignment_group, priority)"),
      mandatory: z.boolean().optional(),
      read_only: z.boolean().optional(),
      default_value: z.string().optional(),
      reference_qual: z.string().optional(),
      dry_run: z.boolean().optional().describe("Default true recommended first to verify guardrails"),
    },
    async ({
      table = process.env.SN_TARGET_TABLE || "incident",
      sys_id,
      element,
      mandatory,
      read_only,
      default_value,
      reference_qual,
      dry_run = false,
    }) => {
      if (sys_id) validateSafeSysId(sys_id);
      const { schema, catalog } = loadTableLake(rootDir, table);
      const existingById = sys_id ? findExistingInCatalog(catalog, "dictionary_overrides", sys_id) : null;
      if (sys_id && !existingById) {
        return respond(
          "upsert_dictionary_override",
          { table, sys_id, element, dry_run },
          `Blocked: sys_id='${sys_id}' was not found in local Context Lake. Run 'npm run scan' first so OOB origin can be verified.`,
          table,
          true
        );
      }
      const existing =
        existingById ||
        (catalog.dictionary_overrides || []).find((o) => o.element === element) ||
        null;

      const targetCheck = validateDictionaryOverrideTarget(
        schema,
        table,
        element,
        existing?.origin || null,
        allowOverrideEdit
      );
      const valCheck = validateFieldsAndChoices(
        schema,
        default_value !== undefined ? { [element]: default_value } : {},
        [element]
      );

      const snClient = getSnClient();
      const usStatus = await snClient.getActiveUpdateSet();
      const usGuard = evaluateUpdateSetGuard(usStatus, requireCustomUpdateSet);

      const errors = [...targetCheck.errors, ...valCheck.errors, ...usGuard.errors];
      if (
        mandatory === undefined &&
        read_only === undefined &&
        default_value === undefined &&
        reference_qual === undefined
      ) {
        errors.push(
          "No override fields provided. Specify at least one of: mandatory, read_only, default_value, reference_qual."
        );
      }
      if (errors.length > 0) {
        return respond("upsert_dictionary_override", { table, element, dry_run }, { blocked: true, errors }, table, true);
      }

      const targetId = sys_id || existing?.sys_id || null;
      const baseTable = schema.fields?.[element]?.defined_on || "parent";
      if (!targetId) {
        return respond(
          "upsert_dictionary_override",
          { table, element, dry_run },
          {
            blocked: true,
            errors: [
              `Blocked net-new Dictionary Override POST for '${table}.${element}': ServiceNow Table API marks 'sys_dictionary_override.base_table' as read-only, so creating a brand-new override via REST API leaves 'base_table' empty.`,
            ],
            remediation: [
              `Option 1 (Dictionary Override): Create the override once from the '${baseTable}.${element}' Dictionary record in the ServiceNow UI (which auto-populates base_table='${baseTable}'), run 'npm run scan', then use upsert_dictionary_override to PATCH it.`,
              `Option 2 (100% API No-Code): Use upsert_declarative_rule (rule_type='business_rule_nocode', when='before', actions=['insert']) with set_field_values to set default values without JS.`,
            ],
          },
          table,
          true
        );
      }
      const payload = { name: table, element };
      if (baseTable && baseTable !== table) {
        payload.base_table = baseTable;
      }
      if (mandatory !== undefined) {
        payload.mandatory = String(mandatory);
        payload.mandatory_override = "true";
      }
      if (read_only !== undefined) {
        payload.read_only = String(read_only);
        payload.read_only_override = "true";
      }
      if (default_value !== undefined) {
        payload.default_value = default_value;
        payload.default_value_override = "true";
      }
      if (reference_qual !== undefined) {
        payload.reference_qual = reference_qual;
        payload.reference_qual_override = "true";
      }

      if (dry_run) {
        return respond(
          "upsert_dictionary_override",
          { table, element, dry_run },
          {
            status: "dry_run_passed",
            operation: targetId ? "PATCH" : "POST",
            sn_table: "sys_dictionary_override",
            target_sys_id: targetId,
            active_update_set: usStatus.active_update_set,
            warnings: [...valCheck.warnings, ...usGuard.warnings],
            payload_preview: payload,
          },
          table
        );
      }

      const backupFile = writeBackupSnapshot(rootDir, {
        artifact_type: "dictionary_override",
        sn_table: "sys_dictionary_override",
        operation: targetId ? "update" : "create",
        sys_id: targetId,
        previous: existing,
      });

      const saved = targetId
        ? await snClient.updateRecord("sys_dictionary_override", targetId, payload)
        : await snClient.createRecord("sys_dictionary_override", payload);

      await rescanLake({ table, incremental: true });
      return respond(
        "upsert_dictionary_override",
        { table, element, dry_run },
        {
          status: targetId ? "updated" : "created",
          sys_id: saved.sys_id || targetId,
          active_update_set: usStatus.active_update_set,
          backup_file: backupFile,
          local_lake_synced: true,
        },
        table
      );
    }
  );

  // 6. upsert_ui_policy
  server.tool(
    "upsert_ui_policy",
    "UI-Equivalent No-Code tool: Create or update a pure declarative ServiceNow UI Policy (sys_ui_policy with run_scripts=false) and its field UI Policy Actions (mandatory, visible, read_only).",
    {
      table: z.string().optional(),
      sys_id: z.string().optional(),
      short_description: z.string().min(1),
      conditions: z.string().describe("ServiceNow encoded query condition (e.g. category=network^EQ)"),
      order: z.number().int().min(1).max(100000).optional(),
      on_load: z.boolean().optional(),
      reverse_if_false: z.boolean().optional(),
      actions: z
        .array(
          z.object({
            field: z.string().min(1),
            mandatory: z.enum(["true", "false", "ignore"]).optional(),
            visible: z.enum(["true", "false", "ignore"]).optional(),
            read_only: z.enum(["true", "false", "ignore"]).optional(),
            cleared: z.boolean().optional(),
          })
        )
        .min(1),
      dry_run: z.boolean().optional(),
    },
    async ({
      table = process.env.SN_TARGET_TABLE || "incident",
      sys_id,
      short_description,
      conditions,
      order = 100,
      on_load = true,
      reverse_if_false = true,
      actions,
      dry_run = false,
    }) => {
      if (sys_id) validateSafeSysId(sys_id);
      const { schema, catalog } = loadTableLake(rootDir, table);
      const existing = findExistingInCatalog(catalog, "ui_policies", sys_id);
      if (sys_id && !existing) {
        return respond(
          "upsert_ui_policy",
          { table, sys_id, short_description, dry_run },
          `Blocked: sys_id='${sys_id}' was not found in local Context Lake. Run 'npm run scan' first so OOB origin can be verified.`,
          table,
          true
        );
      }

      const oobCheck = enforceOobAndPrefixGuard({
        existingRecord: existing,
        nameLabel: short_description,
        safePrefix,
      });
      const fieldCheck = validateFieldsAndChoices(
        schema,
        {},
        actions.map((a) => a.field)
      );

      const snClient = getSnClient();
      const usStatus = await snClient.getActiveUpdateSet();
      const usGuard = evaluateUpdateSetGuard(usStatus, requireCustomUpdateSet);

      const errors = [...oobCheck.errors, ...fieldCheck.errors, ...usGuard.errors];
      if (errors.length > 0) {
        return respond("upsert_ui_policy", { table, short_description, dry_run }, { blocked: true, errors }, table, true);
      }

      const targetTable = existing?.table || table;
      const policyPayload = {
        table: targetTable,
        short_description,
        conditions,
        order: String(order),
        on_load: String(on_load),
        reverse_if_false: String(reverse_if_false),
        run_scripts: "false",
        script_true: "",
        script_false: "",
        active: "true",
      };

      const actionsPayload = actions.map((a) => ({
        table: targetTable,
        field: a.field,
        mandatory: a.mandatory || "ignore",
        visible: a.visible || "ignore",
        disabled: a.read_only || "ignore",
        cleared: String(Boolean(a.cleared)),
      }));

      if (dry_run) {
        return respond(
          "upsert_ui_policy",
          { table, short_description, dry_run },
          {
            status: "dry_run_passed",
            operation: sys_id ? "PATCH" : "POST",
            sn_table: "sys_ui_policy + sys_ui_policy_action",
            active_update_set: usStatus.active_update_set,
            warnings: [...fieldCheck.warnings, ...usGuard.warnings],
            policy_preview: policyPayload,
            actions_preview: actionsPayload,
          },
          table
        );
      }

      const backupFile = writeBackupSnapshot(rootDir, {
        artifact_type: "ui_policy",
        sn_table: "sys_ui_policy",
        operation: sys_id ? "update" : "create",
        sys_id: sys_id || null,
        previous: existing,
      });

      const savedPolicy = sys_id
        ? await snClient.updateRecord("sys_ui_policy", sys_id, policyPayload)
        : await snClient.createRecord("sys_ui_policy", policyPayload);
      const policyId = savedPolicy.sys_id || sys_id;

      try {
        const existingActionsByField = new Map((existing?.actions || []).map((a) => [a.field, a]));
        for (const actBody of actionsPayload) {
          const prevAct = existingActionsByField.get(actBody.field);
          if (prevAct?.sys_id) {
            await snClient.updateRecord("sys_ui_policy_action", prevAct.sys_id, {
              ...actBody,
              ui_policy: policyId,
            });
          } else {
            await snClient.createRecord("sys_ui_policy_action", {
              ...actBody,
              ui_policy: policyId,
            });
          }
        }
      } catch (err) {
        return respond(
          "upsert_ui_policy",
          { table, short_description, dry_run },
          {
            error: err.message,
            partial_policy_sys_id: policyId,
            backup_file: backupFile,
            remediation: "Use rollback_config with backup_file to restore.",
          },
          table,
          true
        );
      }

      await rescanLake({ table, incremental: true });
      return respond(
        "upsert_ui_policy",
        { table, short_description, dry_run },
        {
          status: sys_id ? "updated" : "created",
          sys_id: policyId,
          actions_synced: actionsPayload.length,
          active_update_set: usStatus.active_update_set,
          backup_file: backupFile,
          local_lake_synced: true,
        },
        table
      );
    }
  );

  // 7. upsert_declarative_rule
  server.tool(
    "upsert_declarative_rule",
    "UI-Equivalent No-Code tool: Create or update an Assignment Rule (sysrule_assignment) or a No-Code Business Rule (sys_script with advanced=false and encoded Set Field Values template, zero JS script).",
    {
      table: z.string().optional(),
      rule_type: z.enum(["business_rule_nocode", "assignment_rule"]),
      sys_id: z.string().optional(),
      name: z.string().min(1),
      when: z.enum(["before", "after"]).optional(),
      order: z.number().int().min(1).max(100000).optional(),
      actions: z.array(z.enum(["insert", "update"])).optional(),
      filter_condition: z.string().min(1).describe("Encoded condition builder query (e.g. category=network^EQ)"),
      set_field_values: z.record(z.string()).optional().describe("Field -> value map compiled into ServiceNow UI template"),
      assign_group: z.string().optional().describe("Group sys_id for assignment_rule"),
      assign_user: z.string().optional().describe("User sys_id for assignment_rule"),
      abort_action: z.boolean().optional(),
      message: z.string().optional(),
      dry_run: z.boolean().optional(),
    },
    async ({
      table = process.env.SN_TARGET_TABLE || "incident",
      rule_type,
      sys_id,
      name,
      when = "before",
      order = 100,
      actions = ["insert", "update"],
      filter_condition,
      set_field_values = {},
      assign_group,
      assign_user,
      abort_action = false,
      message = "",
      dry_run = false,
    }) => {
      if (sys_id) validateSafeSysId(sys_id);
      const { schema, catalog } = loadTableLake(rootDir, table);
      const catKey = rule_type === "assignment_rule" ? "assignment_rules" : "declarative_brs";
      const existing =
        findExistingInCatalog(catalog, catKey, sys_id) ||
        (rule_type === "business_rule_nocode" ? findExistingInCatalog(catalog, "scripted_brs", sys_id) : null);
      if (sys_id && !existing) {
        return respond(
          "upsert_declarative_rule",
          { table, rule_type, sys_id, name, dry_run },
          `Blocked: sys_id='${sys_id}' was not found in local Context Lake. Run 'npm run scan' first so OOB origin can be verified.`,
          table,
          true
        );
      }

      const oobCheck = enforceOobAndPrefixGuard({
        existingRecord: existing,
        nameLabel: name,
        safePrefix,
      });

      const fieldCheck = validateFieldsAndChoices(schema, set_field_values);
      const snClient = getSnClient();
      const usStatus = await snClient.getActiveUpdateSet();
      const usGuard = evaluateUpdateSetGuard(usStatus, requireCustomUpdateSet);

      const errors = [...oobCheck.errors, ...fieldCheck.errors, ...usGuard.errors];
      if (rule_type === "assignment_rule" && !assign_group && !assign_user) {
        errors.push("assignment_rule requires at least assign_group or assign_user.");
      }
      if (
        rule_type === "business_rule_nocode" &&
        Object.keys(set_field_values).length === 0 &&
        !abort_action &&
        !message
      ) {
        errors.push("business_rule_nocode requires set_field_values, abort_action=true, or message.");
      }

      if (errors.length > 0) {
        return respond("upsert_declarative_rule", { table, rule_type, name, dry_run }, { blocked: true, errors }, table, true);
      }

      const targetTable = existing?.table || table;
      const snTable = rule_type === "assignment_rule" ? "sysrule_assignment" : "sys_script";
      const payload =
        rule_type === "assignment_rule"
          ? {
              name,
              table: targetTable,
              order: String(order),
              condition: filter_condition,
              group: assign_group || "",
              user: assign_user || "",
              script: "",
              active: "true",
            }
          : {
              name,
              collection: targetTable,
              when,
              order: String(order),
              advanced: "false",
              action_insert: String(actions.includes("insert")),
              action_update: String(actions.includes("update")),
              filter_condition,
              condition: "",
              template: encodeTemplate(set_field_values),
              abort_action: String(Boolean(abort_action)),
              add_message: String(Boolean(message)),
              message,
              script: "",
              active: "true",
            };

      if (dry_run) {
        return respond(
          "upsert_declarative_rule",
          { table, rule_type, name, dry_run },
          {
            status: "dry_run_passed",
            operation: sys_id ? "PATCH" : "POST",
            sn_table: snTable,
            active_update_set: usStatus.active_update_set,
            warnings: [...fieldCheck.warnings, ...usGuard.warnings],
            payload_preview: payload,
          },
          table
        );
      }

      const backupFile = writeBackupSnapshot(rootDir, {
        artifact_type: rule_type,
        sn_table: snTable,
        operation: sys_id ? "update" : "create",
        sys_id: sys_id || null,
        previous: existing,
      });

      const saved = sys_id
        ? await snClient.updateRecord(snTable, sys_id, payload)
        : await snClient.createRecord(snTable, payload);

      await rescanLake({ table, incremental: true });
      return respond(
        "upsert_declarative_rule",
        { table, rule_type, name, dry_run },
        {
          status: sys_id ? "updated" : "created",
          sn_table: snTable,
          sys_id: saved.sys_id || sys_id,
          active_update_set: usStatus.active_update_set,
          backup_file: backupFile,
          local_lake_synced: true,
        },
        table
      );
    }
  );

  // 8. upsert_scripted_config
  server.tool(
    "upsert_scripted_config",
    "Guarded Pro-Code fallback tool: Create or update a Scripted Business Rule, Client Script, or Script Include ONLY when No-Code declarative mechanisms cannot express the logic. Runs OOB Shield, Update Set Guard, and ServiceNow Best-Practice Static Linter.",
    {
      table: z.string().optional(),
      type: z.enum(["scripted_br", "client_script", "script_include"]),
      sys_id: z.string().optional(),
      name: z.string().min(1),
      script: z.string().min(1),
      when: z.enum(["before", "after", "async", "display"]).optional(),
      order: z.number().int().min(1).max(100000).optional(),
      actions: z.array(z.enum(["insert", "update", "delete", "query"])).optional(),
      filter_condition: z.string().optional(),
      condition: z.string().optional(),
      client_type: z.enum(["onLoad", "onChange", "onSubmit", "onCellEdit"]).optional(),
      field: z.string().optional(),
      client_callable: z.boolean().optional(),
      dry_run: z.boolean().optional(),
    },
    async ({
      table = process.env.SN_TARGET_TABLE || "incident",
      type,
      sys_id,
      name,
      script,
      when = "before",
      order = 100,
      actions = ["insert", "update"],
      filter_condition = "",
      condition = "",
      client_type = "onLoad",
      field = "",
      client_callable = false,
      dry_run = false,
    }) => {
      if (sys_id) validateSafeSysId(sys_id);
      const { schema, catalog, lakeTableDir } = loadTableLake(rootDir, table);
      const mapCat = {
        scripted_br: ["scripted_brs", "sys_script", "br"],
        client_script: ["client_scripts", "sys_script_client", "client_script"],
        script_include: ["script_includes", "sys_script_include", "script_include"],
      };
      const [catKey, snTable, scriptFolder] = mapCat[type];
      const existing =
        findExistingInCatalog(catalog, catKey, sys_id) ||
        (type === "scripted_br" ? findExistingInCatalog(catalog, "declarative_brs", sys_id) : null);
      if (sys_id && !existing) {
        return respond(
          "upsert_scripted_config",
          { table, type, sys_id, name, dry_run },
          `Blocked: sys_id='${sys_id}' was not found in local Context Lake. Run 'npm run scan' first so OOB origin can be verified.`,
          table,
          true
        );
      }

      const oobCheck = enforceOobAndPrefixGuard({
        existingRecord: existing,
        nameLabel: name,
        safePrefix,
        requirePrefix: !(type === "script_include" && existing?.has_snc_base),
      });

      const lintRes = lintScript({ script, type, when });
      const fieldCheck = field ? validateFieldsAndChoices(schema, {}, [field]) : { errors: [], warnings: [] };

      const snClient = getSnClient();
      const usStatus = await snClient.getActiveUpdateSet();
      const usGuard = evaluateUpdateSetGuard(usStatus, requireCustomUpdateSet);

      const errors = [...oobCheck.errors, ...lintRes.errors, ...fieldCheck.errors, ...usGuard.errors];
      if (errors.length > 0) {
        return respond(
          "upsert_scripted_config",
          { table, type, name, dry_run },
          { blocked: true, errors, warnings: lintRes.warnings },
          table,
          true
        );
      }

      const targetTable = existing?.table || table;
      let payload;
      if (type === "scripted_br") {
        payload = {
          name,
          collection: targetTable,
          when,
          order: String(order),
          advanced: "true",
          action_insert: String(actions.includes("insert")),
          action_update: String(actions.includes("update")),
          action_delete: String(actions.includes("delete")),
          action_query: String(actions.includes("query")),
          filter_condition,
          condition,
          script,
          active: "true",
        };
      } else if (type === "client_script") {
        payload = {
          name,
          table: targetTable,
          type: client_type,
          field,
          script,
          ui_type: "10",
          active: "true",
        };
      } else {
        payload = {
          name,
          client_callable: String(client_callable),
          script,
          active: "true",
        };
      }

      if (dry_run) {
        return respond(
          "upsert_scripted_config",
          { table, type, name, dry_run },
          {
            status: "dry_run_passed",
            operation: sys_id ? "PATCH" : "POST",
            sn_table: snTable,
            active_update_set: usStatus.active_update_set,
            linter_warnings: lintRes.warnings,
            warnings: [...lintRes.warnings, ...usGuard.warnings],
            fields_to_write: Object.keys(payload),
          },
          table
        );
      }

      let previousScript = "";
      if (sys_id) {
        const p = path.join(lakeTableDir, "scripts", scriptFolder, `${sys_id}.js`);
        if (fs.existsSync(p)) previousScript = fs.readFileSync(p, "utf8");
      }

      const backupFile = writeBackupSnapshot(rootDir, {
        artifact_type: type,
        sn_table: snTable,
        operation: sys_id ? "update" : "create",
        sys_id: sys_id || null,
        previous: existing,
        previous_script: previousScript,
      });

      const saved = sys_id
        ? await snClient.updateRecord(snTable, sys_id, payload)
        : await snClient.createRecord(snTable, payload);

      await rescanLake({ table, incremental: true });
      return respond(
        "upsert_scripted_config",
        { table, type, name, script, dry_run },
        {
          status: sys_id ? "updated" : "created",
          sn_table: snTable,
          sys_id: saved.sys_id || sys_id,
          linter_warnings: lintRes.warnings,
          active_update_set: usStatus.active_update_set,
          backup_file: backupFile,
          local_lake_synced: true,
        },
        table
      );
    }
  );

  // 9. rollback_config
  server.tool(
    "rollback_config",
    "Restore a configuration record on the ServiceNow Dev instance from a local backup snapshot under context-lake/backups/ and sync the Context Lake.",
    {
      table: z.string().optional(),
      backup_file: z.string().min(1).describe("Relative backup file path returned by an upsert_* tool"),
      created_sys_id: z.string().optional().describe("If rolling back a newly created record, its sys_id to deactivate"),
      dry_run: z.boolean().optional(),
    },
    async ({ table = process.env.SN_TARGET_TABLE || "incident", backup_file, created_sys_id, dry_run = false }) => {
      if (created_sys_id) validateSafeSysId(created_sys_id);
      const resolved = path.resolve(rootDir, backup_file);
      const backupsRoot = path.resolve(rootDir, "context-lake", "backups");
      if (!resolved.startsWith(backupsRoot + path.sep) || !fs.existsSync(resolved)) {
        return respond(
          "rollback_config",
          { backup_file, dry_run },
          `Backup file not found inside context-lake/backups/: ${backup_file}`,
          table,
          true
        );
      }

      const snap = JSON.parse(fs.readFileSync(resolved, "utf8"));
      if (snap.sys_id) validateSafeSysId(snap.sys_id);
      const snClient = getSnClient();

      if (dry_run) {
        return respond(
          "rollback_config",
          { backup_file, dry_run },
          {
            status: "dry_run_passed",
            sn_table: snap.sn_table,
            operation: snap.operation === "create" ? "deactivate_created_record" : "restore_previous_fields",
            target_sys_id: snap.sys_id || created_sys_id || null,
          },
          table
        );
      }

      if (snap.operation === "create") {
        const idToDisable = created_sys_id || snap.sys_id;
        if (!idToDisable) {
          return respond(
            "rollback_config",
            { backup_file },
            "Provide created_sys_id to deactivate a newly created record.",
            table,
            true
          );
        }
        if (snap.artifact_type === "dictionary_override") {
          await snClient.deleteRecord(snap.sn_table, idToDisable);
        } else {
          await snClient.updateRecord(snap.sn_table, idToDisable, { active: "false" });
        }
      } else if (snap.previous && snap.sys_id) {
        const restoreBody = buildRollbackRestoreBody(snap);
        await snClient.updateRecord(snap.sn_table, snap.sys_id, restoreBody);
      }

      await rescanLake({ table, incremental: true });
      return respond(
        "rollback_config",
        { backup_file, dry_run },
        { status: "rolled_back", sn_table: snap.sn_table, local_lake_synced: true },
        table
      );
    }
  );

  // Backward-compatible aliases so existing prompts/tests continue to work seamlessly
  server.tool(
    "search_business_rules",
    "Alias of search_configs scoped to No-Code and Scripted Business Rules.",
    {
      when: z.enum(["before", "after", "async", "display"]).optional(),
      field: z.string().optional(),
      keyword: z.string().optional(),
      limit: z.number().int().min(1).max(15).optional(),
    },
    async ({ when, field, keyword, limit = 10 }) => {
      const table = process.env.SN_TARGET_TABLE || "incident";
      const { catalog } = loadTableLake(rootDir, table);
      let rules = [
        ...(catalog.declarative_brs || []).map((r) => ({ br_mode: "declarative_nocode", ...r })),
        ...(catalog.scripted_brs || []).map((r) => ({ br_mode: "scripted", ...r })),
      ];
      if (when) rules = rules.filter((r) => (r.when || "").toLowerCase() === when.toLowerCase());
      if (field) {
        const f = field.toLowerCase();
        rules = rules.filter(
          (r) =>
            (r.written_fields || []).some((x) => x.toLowerCase().includes(f)) ||
            (r.touched_fields || []).some((x) => x.toLowerCase().includes(f))
        );
      }
      if (keyword) {
        const kw = keyword.toLowerCase();
        rules = rules.filter((r) =>
          [r.name, r.filter_condition, r.condition].filter(Boolean).join(" ").toLowerCase().includes(kw)
        );
      }
      const sliced = rules.slice(0, limit);
      return respond(
        "search_business_rules",
        { when, field, keyword, limit },
        { table, total_matched: rules.length, returned: sliced.length, rules: sliced },
        table
      );
    }
  );

  server.tool(
    "get_business_rule_code",
    "Alias to inspect a Business Rule (returns declarative template summary for No-Code rules or JS script for Scripted rules).",
    {
      sys_id: z.string().min(1),
    },
    async ({ sys_id }) => {
      if (sys_id) validateSafeSysId(sys_id);
      const table = process.env.SN_TARGET_TABLE || "incident";
      const { catalog, lakeTableDir } = loadTableLake(rootDir, table);
      const decl = findExistingInCatalog(catalog, "declarative_brs", sys_id);
      if (decl) {
        return respond("get_business_rule_code", { sys_id }, decl, table);
      }
      const scr = findExistingInCatalog(catalog, "scripted_brs", sys_id);
      if (!scr) {
        return respond("get_business_rule_code", { sys_id }, `BR sys_id='${sys_id}' not found.`, table, true);
      }
      const p = path.join(lakeTableDir, "scripts", "br", `${sys_id}.js`);
      const code = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
      return respond(
        "get_business_rule_code",
        { sys_id },
        `// Name: ${scr.name} | Origin: ${scr.origin} | When: ${scr.when} | Order: ${scr.order}\n\n${code}`,
        table
      );
    }
  );
}
