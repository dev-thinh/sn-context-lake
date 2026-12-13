import test from "node:test";
import assert from "node:assert/strict";
import { buildSchemaData, buildCatalogAndFieldMap } from "../scanner/lake-builder.js";

const sampleOriginCtx = {
  customerUpdatesSet: new Set(["sys_script_demo1", "sys_ui_policy_uip1"]),
  baselineVersionsSet: new Set(),
  versionTableAvailable: true,
  safePrefix: "[DEMO]",
};

test("buildSchemaData merges parent task fields, child choices precedence, and dictionary overrides", () => {
  const schema = buildSchemaData({
    table: "incident",
    inheritanceChain: ["incident", "task"],
    dictionaryRecords: [
      {
        sys_id: "d1",
        name: "task",
        element: "priority",
        column_label: "Priority",
        internal_type: "integer",
        mandatory: "false",
        read_only: "false",
        default_value: "4",
      },
      {
        sys_id: "d2",
        name: "task",
        element: "assignment_group",
        column_label: "Assignment group",
        internal_type: "reference",
        reference: "sys_user_group",
        mandatory: "false",
        read_only: "false",
        default_value: "",
      },
      {
        sys_id: "d3",
        name: "incident",
        element: "caller_id",
        column_label: "Caller",
        internal_type: "reference",
        reference: "sys_user",
        mandatory: "true",
        read_only: "false",
        default_value: "",
      },
    ],
    overrideRecords: [
      {
        sys_id: "ov1",
        name: "incident",
        element: "assignment_group",
        mandatory: "true",
        mandatory_override: "true",
        read_only: "false",
        read_only_override: "false",
        default_value: "",
        default_value_override: "false",
        reference_qual: "active=true",
        reference_qual_override: "true",
      },
    ],
    choiceRecords: [
      { name: "task", element: "priority", value: "1", label: "Task Critical" },
      { name: "incident", element: "priority", value: "1", label: "1 - Critical" },
      { name: "incident", element: "priority", value: "2", label: "2 - High" },
    ],
    originContext: sampleOriginCtx,
  });

  assert.equal(schema.fields.assignment_group.defined_on, "task");
  assert.equal(schema.fields.assignment_group.effective_mandatory, true);
  assert.equal(schema.fields.assignment_group.override.sys_id, "ov1");
  assert.equal(schema.fields.caller_id.defined_on, "incident");
  // Child incident choices override parent task choices for priority
  assert.deepEqual(
    schema.fields.priority.choices.map((c) => c.label),
    ["1 - Critical", "2 - High"]
  );
});

test("buildCatalogAndFieldMap splits No-Code vs Scripted BRs, maps UI Policies, and populates field-map", () => {
  const schemaData = buildSchemaData({
    table: "incident",
    inheritanceChain: ["incident", "task"],
    dictionaryRecords: [
      { sys_id: "d1", name: "task", element: "assignment_group", column_label: "Assignment group", internal_type: "reference" },
      { sys_id: "d2", name: "task", element: "priority", column_label: "Priority", internal_type: "integer" },
    ],
    overrideRecords: [],
    choiceRecords: [],
    originContext: sampleOriginCtx,
  });

  const { catalog, fieldMap, scriptFiles } = buildCatalogAndFieldMap({
    table: "incident",
    inheritanceChain: ["incident", "task"],
    schemaData,
    originContext: sampleOriginCtx,
    rawArtifacts: {
      businessRules: [
        {
          sys_id: "nocode1",
          name: "Auto Priority High",
          collection: "incident",
          when: "before",
          order: "100",
          advanced: "false",
          action_insert: "true",
          action_update: "false",
          filter_condition: "impact=1^EQ",
          template: "priority=2^EQ",
          abort_action: "false",
          script: "",
        },
        {
          sys_id: "demo1",
          name: "[DEMO] Scripted Group Router",
          collection: "incident",
          when: "before",
          order: "120",
          advanced: "true",
          action_insert: "true",
          action_update: "true",
          filter_condition: "category=network^EQ",
          template: "",
          script: "// comment\ncurrent.assignment_group = getNetGroup();",
        },
      ],
      uiPolicies: [
        {
          sys_id: "uip1",
          short_description: "[DEMO] Lock Priority",
          table: "incident",
          conditions: "state=6^EQ",
          order: "100",
          on_load: "true",
          reverse_if_false: "true",
          run_scripts: "false",
        },
      ],
      uiPolicyActions: [
        {
          sys_id: "uipa1",
          ui_policy: "uip1",
          field: "priority",
          mandatory: "ignore",
          visible: "true",
          disabled: "true",
        },
      ],
      assignmentRules: [
        {
          sys_id: "ar1",
          name: "Network Routing",
          table: "incident",
          condition: "category=network^EQ",
          group: "grp_net",
          user: "",
          order: "100",
          script: "",
        },
      ],
      clientScripts: [],
      scriptIncludes: [
        { sys_id: "si_snc", name: "IncidentUtilsSNC", api_name: "global.IncidentUtilsSNC", script: "var IncidentUtilsSNC = Class.create();" },
        { sys_id: "si_ext", name: "IncidentUtils", api_name: "global.IncidentUtils", script: "var IncidentUtils = Class.create();" },
      ],
    },
  });

  // No-code BR stored inline, zero 0-byte JS files emitted!
  assert.equal(catalog.declarative_brs.length, 1);
  assert.deepEqual(catalog.declarative_brs[0].set_field_values, { priority: "2" });
  assert.equal(catalog.declarative_brs[0].origin, "OOB_BASELINE");

  // Scripted BR emits 1 JS file and has CUSTOM origin
  assert.equal(catalog.scripted_brs.length, 1);
  assert.equal(catalog.scripted_brs[0].origin, "CUSTOM");
  assert.equal(scriptFiles.filter((f) => f.folder === "br").length, 1);

  // Paired *SNC Script Include is automatically protected as OOB_PROTECTED
  const sncInclude = catalog.script_includes.find((s) => s.name === "IncidentUtilsSNC");
  assert.equal(sncInclude.origin, "OOB_PROTECTED");

  // Field map tracks declarative BR + UI policy on priority, and assignment rule + scripted BR on assignment_group
  assert.equal(fieldMap.priority.declarative_brs.length, 1);
  assert.equal(fieldMap.priority.ui_policy_actions[0].read_only, "true");
  assert.equal(fieldMap.assignment_group.assignment_rules.length, 1);
  assert.equal(fieldMap.assignment_group.scripted_writers.length, 1);
});

test("scanTableLake full then incremental scan removes deactivated BR and uses canonical incremental queries", async () => {
  const fs = (await import("node:fs")).default;
  const os = (await import("node:os")).default;
  const path = (await import("node:path")).default;
  const { scanTableLake } = await import("../scanner/scan-table-lake.js");

  process.env.SN_SAFE_PREFIX = "[DEMO]";
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "lake-scan-"));
  const brActive = {
    sys_id: "br1",
    name: "[DEMO] Scripted BR",
    collection: "incident",
    when: "before",
    order: "100",
    advanced: "true",
    action_insert: "true",
    action_update: "true",
    script: "(function executeRule(current, previous) {\n  current.setValue('priority', 1);\n})(current, previous);",
    active: "true",
    sys_updated_on: "2026-01-01 00:00:00",
  };
  let mode = "full";
  const queries = {};
  const mockClient = {
    async resolveInheritanceChain() {
      return ["incident", "task"];
    },
    async getRecords(tableName, { query }) {
      (queries[mode] ||= {})[tableName] = query;
      if (tableName === "sys_script") {
        return { records: [mode === "full" ? brActive : { ...brActive, active: "false" }] };
      }
      if (tableName === "sys_dictionary" && mode === "full") {
        return {
          records: [
            { sys_id: "d1", name: "task", element: "priority", column_label: "Priority", internal_type: "integer", active: "true" },
          ],
        };
      }
      return { records: [] };
    },
    async getRecordsChunked() {
      return { records: [] };
    },
    async fetchOriginTrackingSets() {
      return { customerUpdatesSet: new Set(), baselineVersionsSet: new Set(), versionTableAvailable: true, warnings: [] };
    },
  };

  const origLog = console.log;
  console.log = () => {};
  try {
    await scanTableLake({ table: "incident", snClient: mockClient, rootDir });
    const lakeDir = path.join(rootDir, "context-lake", "lake", "incident");
    for (const f of ["schema.json", "catalog.json", "field-map.json"]) {
      assert.ok(fs.existsSync(path.join(lakeDir, f)), `${f} should exist`);
    }
    const brFile = path.join(lakeDir, "scripts", "br", "br1.js");
    assert.ok(fs.existsSync(brFile));
    let catalog = JSON.parse(fs.readFileSync(path.join(lakeDir, "catalog.json"), "utf8"));
    assert.ok(catalog.scripted_brs.some((b) => b.sys_id === "br1"));

    mode = "incremental";
    await scanTableLake({ table: "incident", snClient: mockClient, rootDir, incremental: true });
    catalog = JSON.parse(fs.readFileSync(path.join(lakeDir, "catalog.json"), "utf8"));
    assert.ok(!catalog.scripted_brs.some((b) => b.sys_id === "br1"));
    assert.ok(!fs.existsSync(brFile));

    const brQuery = queries.incremental.sys_script;
    assert.ok(!brQuery.includes("active=true"), brQuery);
    assert.ok(brQuery.includes("sys_updated_on>="), brQuery);
    assert.ok(brQuery.indexOf("sys_updated_on>=") < brQuery.indexOf("ORDERBYorder"), brQuery);
    assert.ok(!queries.incremental.sys_choice.includes("inactive=false"));
    assert.ok(!queries.incremental.sys_ui_policy.includes("active=true"));
    assert.ok(!queries.incremental.sys_script_client.includes("active=true"));
    assert.ok(queries.full.sys_script.includes("active=true"));
    assert.ok(queries.full.sys_script.indexOf("active=true") < queries.full.sys_script.indexOf("ORDERBYorder"));
  } finally {
    console.log = origLog;
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});