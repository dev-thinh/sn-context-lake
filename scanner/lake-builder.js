import { parseTemplate } from "../shared/template-codec.js";
import { cleanScript, extractScriptMetadata } from "../shared/script-analyzer.js";
import { classifyOrigin } from "../shared/oob-classifier.js";

function refVal(val) {
  if (val && typeof val === "object") return val.value || "";
  return val ? String(val) : "";
}

function getRuleActions(rule) {
  const actions = [];
  if (String(rule.action_insert) === "true") actions.push("insert");
  if (String(rule.action_update) === "true") actions.push("update");
  if (String(rule.action_delete) === "true") actions.push("delete");
  if (String(rule.action_query) === "true") actions.push("query");
  return actions;
}

export function buildSchemaData({
  table,
  inheritanceChain = [table],
  dictionaryRecords = [],
  overrideRecords = [],
  choiceRecords = [],
  originContext = {},
}) {
  const fields = {};
  // Process from root parent -> child so child definitions override if duplicated
  const orderedTables = [...inheritanceChain].reverse();

  for (const tbl of orderedTables) {
    for (const rec of dictionaryRecords) {
      if (rec.name !== tbl || !rec.element) continue;
      fields[rec.element] = {
        element: rec.element,
        label: rec.column_label || rec.element,
        defined_on: rec.name,
        internal_type: refVal(rec.internal_type) || "string",
        reference: refVal(rec.reference) || null,
        mandatory: String(rec.mandatory) === "true",
        read_only: String(rec.read_only) === "true",
        default_value: rec.default_value ?? "",
        reference_qual: rec.reference_qual ?? "",
        effective_mandatory: String(rec.mandatory) === "true",
        effective_read_only: String(rec.read_only) === "true",
        effective_default_value: rec.default_value ?? "",
        override: null,
        choices: [],
      };
    }
  }

  for (const ov of overrideRecords) {
    if (ov.name !== table || !ov.element) continue;
    const target = fields[ov.element];
    const origin = classifyOrigin({
      record: ov,
      updateName: `sys_dictionary_override_${ov.sys_id}`,
      ...originContext,
    });

    const overrideMeta = {
      sys_id: ov.sys_id,
      element: ov.element,
      mandatory_override: String(ov.mandatory_override) === "true",
      mandatory: String(ov.mandatory) === "true",
      read_only_override: String(ov.read_only_override) === "true",
      read_only: String(ov.read_only) === "true",
      default_value_override: String(ov.default_value_override) === "true",
      default_value: ov.default_value ?? "",
      reference_qual_override: String(ov.reference_qual_override) === "true",
      reference_qual: ov.reference_qual ?? "",
      origin,
      sys_updated_on: ov.sys_updated_on || "",
    };

    if (target) {
      target.override = overrideMeta;
      if (overrideMeta.mandatory_override) target.effective_mandatory = overrideMeta.mandatory;
      if (overrideMeta.read_only_override) target.effective_read_only = overrideMeta.read_only;
      if (overrideMeta.default_value_override) target.effective_default_value = overrideMeta.default_value;
    }
  }

  // Group choices by element and owning table; prefer child table choices over parent table choices
  const choicesByFieldAndTable = new Map();
  for (const ch of choiceRecords) {
    if (!ch.element || !ch.name) continue;
    const key = `${ch.element}::${ch.name}`;
    if (!choicesByFieldAndTable.has(key)) choicesByFieldAndTable.set(key, []);
    choicesByFieldAndTable.get(key).push({
      value: String(ch.value ?? ""),
      label: ch.label || String(ch.value ?? ""),
      sequence: Number(ch.sequence) || 0,
    });
  }

  for (const fieldName of Object.keys(fields)) {
    for (const tbl of inheritanceChain) {
      const key = `${fieldName}::${tbl}`;
      if (choicesByFieldAndTable.has(key)) {
        fields[fieldName].choices = choicesByFieldAndTable
          .get(key)
          .sort((a, b) => a.sequence - b.sequence);
        break;
      }
    }
  }

  return {
    meta: {
      table,
      inheritance_chain: inheritanceChain,
      total_fields: Object.keys(fields).length,
    },
    fields,
  };
}

export function buildCatalogAndFieldMap({
  table,
  inheritanceChain = [table],
  schemaData,
  rawArtifacts = {},
  originContext = {},
  scannedAt = new Date().toISOString(),
  warnings = [],
}) {
  const {
    businessRules = [],
    uiPolicies = [],
    uiPolicyActions = [],
    assignmentRules = [],
    clientScripts = [],
    scriptIncludes = [],
    overrideRecords = [],
  } = rawArtifacts;

  const scriptFiles = [];
  const declarativeBrs = [];
  const scriptedBrs = [];

  for (const rule of businessRules) {
    const cleaned = cleanScript(rule.script || "");
    const setFieldValues = parseTemplate(rule.template || "");
    const isAdvanced = String(rule.advanced) === "true" && cleaned.length > 0;
    const origin = classifyOrigin({
      record: rule,
      updateName: `sys_script_${rule.sys_id}`,
      ...originContext,
    });

    if (!isAdvanced) {
      declarativeBrs.push({
        sys_id: rule.sys_id,
        name: rule.name,
        table: rule.collection,
        when: rule.when || "before",
        order: Number(rule.order) || 100,
        actions: getRuleActions(rule),
        filter_condition: rule.filter_condition || "",
        set_field_values: setFieldValues,
        written_fields: Object.keys(setFieldValues).sort(),
        abort_action: String(rule.abort_action) === "true",
        add_message: String(rule.add_message) === "true",
        message: rule.message || "",
        origin,
        sys_updated_on: rule.sys_updated_on || "",
      });
    } else {
      const meta = extractScriptMetadata(cleaned);
      for (const f of Object.keys(setFieldValues)) {
        if (!meta.written_fields.includes(f)) meta.written_fields.push(f);
        if (!meta.touched_fields.includes(f)) meta.touched_fields.push(f);
      }
      meta.written_fields.sort();
      meta.touched_fields.sort();

      scriptFiles.push({ folder: "br", sys_id: rule.sys_id, code: cleaned });
      scriptedBrs.push({
        sys_id: rule.sys_id,
        name: rule.name,
        table: rule.collection,
        when: rule.when || "before",
        order: Number(rule.order) || 100,
        actions: getRuleActions(rule),
        filter_condition: rule.filter_condition || "",
        condition: rule.condition || "",
        set_field_values: setFieldValues,
        touched_fields: meta.touched_fields,
        written_fields: meta.written_fields,
        called_script_includes: meta.called_script_includes,
        has_current_update: meta.has_current_update,
        script_lines: cleaned.split("\n").length,
        origin,
        sys_updated_on: rule.sys_updated_on || "",
      });
    }
  }

  const actionsByPolicy = new Map();
  for (const act of uiPolicyActions) {
    const policyId = refVal(act.ui_policy);
    if (!policyId) continue;
    if (!actionsByPolicy.has(policyId)) actionsByPolicy.set(policyId, []);
    const rawField = act.field || "";
    const normalizedField = rawField.includes(".") ? rawField.split(".").pop() : rawField;
    actionsByPolicy.get(policyId).push({
      sys_id: act.sys_id,
      field: normalizedField,
      mandatory: act.mandatory || "ignore",
      visible: act.visible || "ignore",
      read_only: act.disabled || "ignore",
      cleared: String(act.cleared) === "true",
    });
  }

  const catalogUiPolicies = uiPolicies.map((uip) => {
    const origin = classifyOrigin({
      record: uip,
      updateName: `sys_ui_policy_${uip.sys_id}`,
      ...originContext,
    });
    return {
      sys_id: uip.sys_id,
      short_description: uip.short_description || "",
      table: uip.table,
      conditions: uip.conditions || "",
      order: Number(uip.order) || 100,
      on_load: String(uip.on_load) !== "false",
      reverse_if_false: String(uip.reverse_if_false) !== "false",
      run_scripts: String(uip.run_scripts) === "true",
      actions: actionsByPolicy.get(uip.sys_id) || [],
      origin,
      sys_updated_on: uip.sys_updated_on || "",
    };
  });

  const catalogAssignmentRules = assignmentRules.map((ar) => {
    const cleaned = cleanScript(ar.script || "");
    const origin = classifyOrigin({
      record: ar,
      updateName: `sysrule_assignment_${ar.sys_id}`,
      ...originContext,
    });
    return {
      sys_id: ar.sys_id,
      name: ar.name || "",
      table: ar.table,
      order: Number(ar.order) || 100,
      condition: ar.condition || "",
      group: refVal(ar.group),
      user: refVal(ar.user),
      has_script: cleaned.length > 0,
      origin,
      sys_updated_on: ar.sys_updated_on || "",
    };
  });

  const catalogClientScripts = clientScripts.map((cs) => {
    const cleaned = cleanScript(cs.script || "");
    if (cleaned) {
      scriptFiles.push({ folder: "client_script", sys_id: cs.sys_id, code: cleaned });
    }
    const gFormFields = new Set();
    if (cs.field) gFormFields.add(cs.field);
    for (const m of cleaned.matchAll(/\bg_form\.[a-zA-Z]+\(\s*['"]([a-zA-Z0-9_]+)['"]/g)) {
      gFormFields.add(m[1]);
    }
    const origin = classifyOrigin({
      record: cs,
      updateName: `sys_script_client_${cs.sys_id}`,
      ...originContext,
    });
    return {
      sys_id: cs.sys_id,
      name: cs.name || "",
      table: cs.table,
      type: cs.type || "onLoad",
      field: cs.field || "",
      touched_fields: [...gFormFields].sort(),
      script_lines: cleaned ? cleaned.split("\n").length : 0,
      origin,
      sys_updated_on: cs.sys_updated_on || "",
    };
  });

  const includeNames = new Set(scriptIncludes.map((si) => si.name));
  const catalogScriptIncludes = scriptIncludes.map((si) => {
    const cleaned = cleanScript(si.script || "");
    if (cleaned) {
      scriptFiles.push({ folder: "script_include", sys_id: si.sys_id, code: cleaned });
    }
    const isPairedSncBase = si.name?.endsWith("SNC") && includeNames.has(si.name.slice(0, -3));
    const hasSncBase = !si.name?.endsWith("SNC") && includeNames.has(`${si.name}SNC`);
    const origin = classifyOrigin({
      record: si,
      updateName: `sys_script_include_${si.sys_id}`,
      isPairedSncBase,
      ...originContext,
    });
    return {
      sys_id: si.sys_id,
      name: si.name,
      api_name: si.api_name || si.name,
      client_callable: String(si.client_callable) === "true",
      is_snc_base: Boolean(isPairedSncBase),
      has_snc_base: Boolean(hasSncBase),
      script_lines: cleaned ? cleaned.split("\n").length : 0,
      origin,
      sys_updated_on: si.sys_updated_on || "",
    };
  });

  const dictionaryOverrides = Object.values(schemaData.fields || {})
    .filter((f) => f.override)
    .map((f) => f.override);

  const catalog = {
    meta: {
      table,
      inheritance_chain: inheritanceChain,
      scanned_at: scannedAt,
      counts: {
        dictionary_overrides: dictionaryOverrides.length,
        ui_policies: catalogUiPolicies.length,
        assignment_rules: catalogAssignmentRules.length,
        declarative_brs: declarativeBrs.length,
        scripted_brs: scriptedBrs.length,
        client_scripts: catalogClientScripts.length,
        script_includes: catalogScriptIncludes.length,
      },
      warnings,
    },
    dictionary_overrides: dictionaryOverrides,
    ui_policies: catalogUiPolicies.sort((a, b) => a.order - b.order),
    assignment_rules: catalogAssignmentRules.sort((a, b) => a.order - b.order),
    declarative_brs: declarativeBrs.sort((a, b) => a.order - b.order),
    scripted_brs: scriptedBrs.sort((a, b) => a.order - b.order),
    client_scripts: catalogClientScripts,
    script_includes: catalogScriptIncludes,
  };

  // Build reverse field-map
  const fieldMap = {};
  function ensureFieldEntry(fieldName) {
    if (!fieldName) return null;
    if (!fieldMap[fieldName]) {
      const fMeta = schemaData.fields?.[fieldName];
      fieldMap[fieldName] = {
        defined_on: fMeta?.defined_on || "unknown",
        internal_type: fMeta?.internal_type || "unknown",
        reference: fMeta?.reference || null,
        effective_mandatory: fMeta?.effective_mandatory ?? false,
        effective_read_only: fMeta?.effective_read_only ?? false,
        has_override: Boolean(fMeta?.override),
        ui_policy_actions: [],
        assignment_rules: [],
        declarative_brs: [],
        scripted_writers: [],
        scripted_readers: [],
      };
    }
    return fieldMap[fieldName];
  }

  for (const fieldName of Object.keys(schemaData.fields || {})) {
    ensureFieldEntry(fieldName);
  }

  for (const uip of catalog.ui_policies) {
    for (const act of uip.actions) {
      const entry = ensureFieldEntry(act.field);
      if (entry) {
        entry.ui_policy_actions.push({
          sys_id: uip.sys_id,
          short_description: uip.short_description,
          conditions: uip.conditions,
          mandatory: act.mandatory,
          visible: act.visible,
          read_only: act.read_only,
          origin: uip.origin,
        });
      }
    }
  }

  for (const ar of catalog.assignment_rules) {
    if (ar.group) {
      ensureFieldEntry("assignment_group")?.assignment_rules.push({
        sys_id: ar.sys_id,
        name: ar.name,
        condition: ar.condition,
        group: ar.group,
        order: ar.order,
        origin: ar.origin,
      });
    }
    if (ar.user) {
      ensureFieldEntry("assigned_to")?.assignment_rules.push({
        sys_id: ar.sys_id,
        name: ar.name,
        condition: ar.condition,
        user: ar.user,
        order: ar.order,
        origin: ar.origin,
      });
    }
  }

  for (const dbr of catalog.declarative_brs) {
    for (const [fName, val] of Object.entries(dbr.set_field_values || {})) {
      ensureFieldEntry(fName)?.declarative_brs.push({
        sys_id: dbr.sys_id,
        name: dbr.name,
        when: dbr.when,
        order: dbr.order,
        filter_condition: dbr.filter_condition,
        set_value: val,
        abort_action: dbr.abort_action,
        origin: dbr.origin,
      });
    }
  }

  for (const sbr of catalog.scripted_brs) {
    for (const fName of sbr.written_fields) {
      ensureFieldEntry(fName)?.scripted_writers.push({
        type: "scripted_br",
        sys_id: sbr.sys_id,
        name: sbr.name,
        when: sbr.when,
        order: sbr.order,
        origin: sbr.origin,
      });
    }
    for (const fName of sbr.touched_fields) {
      if (!sbr.written_fields.includes(fName)) {
        ensureFieldEntry(fName)?.scripted_readers.push({
          type: "scripted_br",
          sys_id: sbr.sys_id,
          name: sbr.name,
          when: sbr.when,
          order: sbr.order,
          origin: sbr.origin,
        });
      }
    }
  }

  for (const cs of catalog.client_scripts) {
    for (const fName of cs.touched_fields) {
      ensureFieldEntry(fName)?.scripted_readers.push({
        type: "client_script",
        sys_id: cs.sys_id,
        name: cs.name,
        client_type: cs.type,
        origin: cs.origin,
      });
    }
  }

  return { catalog, fieldMap, scriptFiles };
}
