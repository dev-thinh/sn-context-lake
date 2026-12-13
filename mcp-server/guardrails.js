import fs from "node:fs";
import path from "node:path";

export function validateSafeSysId(sysId) {
  if (typeof sysId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(sysId)) {
    throw new Error(
      `Invalid sys_id '${sysId}'. Only 1-64 alphanumeric, underscore, or hyphen characters are allowed.`
    );
  }
  return sysId;
}

export function loadTableLake(rootDir, table = process.env.SN_TARGET_TABLE || "incident") {
  if (!table || typeof table !== "string" || !/^[a-zA-Z0-9_]+$/.test(table)) {
    throw new Error(
      `Invalid table name '${table}'. Only alphanumeric characters and underscores are allowed.`
    );
  }
  const lakeTableDir = path.join(rootDir, "context-lake", "lake", table);
  const schemaPath = path.join(lakeTableDir, "schema.json");
  const catalogPath = path.join(lakeTableDir, "catalog.json");
  const fieldMapPath = path.join(lakeTableDir, "field-map.json");

  if (!fs.existsSync(catalogPath) || !fs.existsSync(schemaPath)) {
    throw new Error(
      `Context Lake for table '${table}' not found at ${lakeTableDir}. Run 'npm run scan' first.`
    );
  }

  return {
    lakeTableDir,
    schema: JSON.parse(fs.readFileSync(schemaPath, "utf8")),
    catalog: JSON.parse(fs.readFileSync(catalogPath, "utf8")),
    fieldMap: fs.existsSync(fieldMapPath)
      ? JSON.parse(fs.readFileSync(fieldMapPath, "utf8"))
      : {},
  };
}

export function validateFieldsAndChoices(schema, fieldValues = {}, fieldNamesOnly = []) {
  const errors = [];
  const warnings = [];
  const fieldsDict = schema?.fields || {};
  const hasLoadedSchema = Object.keys(fieldsDict).length > 0;

  if (!hasLoadedSchema) {
    warnings.push("Schema dictionary is empty; skipped strict column name check.");
    return { valid: true, errors, warnings };
  }

  for (const fieldName of fieldNamesOnly) {
    if (!fieldName) continue;
    if (!fieldsDict[fieldName]) {
      errors.push(`Invalid column '${fieldName}' for table '${schema.meta?.table}'.`);
    }
  }

  for (const [fieldName, val] of Object.entries(fieldValues)) {
    const meta = fieldsDict[fieldName];
    if (!meta) {
      errors.push(`Invalid column '${fieldName}' for table '${schema.meta?.table}'.`);
      continue;
    }
    if (
      val !== undefined &&
      val !== null &&
      val !== "" &&
      Array.isArray(meta.choices) &&
      meta.choices.length > 0
    ) {
      const allowed = meta.choices.map((c) => String(c.value));
      if (!allowed.includes(String(val))) {
        errors.push(
          `Invalid choice value '${val}' for '${fieldName}'. Valid values: ${meta.choices
            .map((c) => `${c.value} (${c.label})`)
            .slice(0, 12)
            .join(", ")}.`
        );
      }
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

export function validateDictionaryOverrideTarget(
  schema,
  table,
  element,
  existingOrigin = null,
  allowOverrideEdit = false
) {
  const errors = [];
  const meta = schema?.fields?.[element];
  if (!meta) {
    errors.push(`Column '${element}' does not exist in '${table}' schema.`);
    return { valid: false, errors };
  }

  if (meta.defined_on === table) {
    errors.push(
      `Column '${element}' is defined directly on '${table}' (not inherited from parent). Dictionary Override only applies to inherited columns.`
    );
  }

  if (
    (existingOrigin === "OOB_BASELINE" || existingOrigin === "OOB_PROTECTED") &&
    !allowOverrideEdit
  ) {
    errors.push(
      `OOB Protection Shield blocked: Existing Dictionary Override on '${table}.${element}' has origin '${existingOrigin}'. Set SN_ALLOW_OVERRIDE_EDIT=true only if intentional.`
    );
  }

  return { valid: errors.length === 0, errors };
}

export function enforceOobAndPrefixGuard({
  existingRecord = null,
  nameLabel = "",
  safePrefix = "[DEMO]",
  requirePrefix = true,
} = {}) {
  const errors = [];

  if (existingRecord) {
    if (existingRecord.origin === "OOB_PROTECTED" || existingRecord.origin === "OOB_BASELINE") {
      errors.push(
        `OOB Protection Shield blocked: Record '${
          existingRecord.name || existingRecord.short_description || existingRecord.sys_id
        }' is '${existingRecord.origin}'. Modifying OOB baseline records causes Skipped Upgrades. Create an additive prefixed config (e.g. UI Policy, Assignment Rule, or Declarative Rule) instead.`
      );
    }
  }

  if (requirePrefix && safePrefix && !String(nameLabel).startsWith(safePrefix)) {
    errors.push(
      `Prefix guard blocked: Name/description '${nameLabel}' must start with '${safePrefix}'.`
    );
  }

  return { valid: errors.length === 0, errors };
}

export function evaluateUpdateSetGuard(updateSetStatus, requireCustomUpdateSet = false) {
  const errors = [];
  const warnings = [];
  const active = updateSetStatus?.active_update_set;

  if (!active || active.is_default) {
    const msg = `Active Update Set on Dev is '${active?.name || "Default"}' (Default). Changes written via REST API will land in Default Update Set.`;
    if (requireCustomUpdateSet) {
      errors.push(`Update Set Guard blocked: ${msg} Switch to an 'in progress' named Update Set on Dev first.`);
    } else {
      warnings.push(msg);
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

export function recommendMechanisms(schema, table, field) {
  const meta = schema?.fields?.[field];
  const recs = [];

  if (meta && meta.defined_on && meta.defined_on !== table) {
    recs.push(
      `1. [No-Code UI] upsert_dictionary_override — Column '${field}' is inherited from '${meta.defined_on}'. Use Dictionary Override for table-level default_value, mandatory, read_only, or reference_qual without touching '${meta.defined_on}' OOB dictionary.`
    );
  }

  recs.push(
    "2. [No-Code UI] upsert_ui_policy — Use for dynamic form-level mandatory, visible, or read_only behavior (preferred over Client Scripts)."
  );

  if (field === "assignment_group" || field === "assigned_to") {
    recs.push(
      "3. [No-Code UI] upsert_declarative_rule (rule_type='assignment_rule') — Use ServiceNow Assignment Rules for condition-based group/user routing."
    );
  }

  recs.push(
    "4. [No-Code UI] upsert_declarative_rule (rule_type='business_rule_nocode') — Use filter_condition + set_field_values (template, advanced=false) or abort_action without writing JS."
  );

  recs.push(
    "5. [Pro-Code Last Resort] upsert_scripted_config — Only when multi-table queries or dynamic calculations cannot be expressed declaratively."
  );

  return recs;
}

export function writeBackupSnapshot(rootDir, snapshot) {
  if (snapshot.sys_id) {
    validateSafeSysId(snapshot.sys_id);
  }
  const backupsDir = path.join(rootDir, "context-lake", "backups");
  fs.mkdirSync(backupsDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const idPart = snapshot.sys_id || "new";
  const fileName = `${snapshot.artifact_type || "config"}_${idPart}_${ts}.json`;
  const fullPath = path.join(backupsDir, fileName);
  fs.writeFileSync(
    fullPath,
    JSON.stringify({ backed_up_at: new Date().toISOString(), ...snapshot }, null, 2),
    "utf8"
  );
  return path.relative(rootDir, fullPath);
}
