import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerContextLakeTools } from "../mcp-server/tools.js";

function seedFixtureLake(tmpRoot) {
  const lakeDir = path.join(tmpRoot, "context-lake", "lake", "incident");
  fs.mkdirSync(path.join(lakeDir, "scripts", "br"), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, "context-lake", "raw", "incident"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpRoot, "context-lake", "raw", "incident", "bundle.json"),
    JSON.stringify({ sample: "x".repeat(4000) }),
    "utf8"
  );

  fs.writeFileSync(
    path.join(lakeDir, "schema.json"),
    JSON.stringify({
      meta: { table: "incident", inheritance_chain: ["incident", "task"], total_fields: 2 },
      fields: {
        assignment_group: {
          element: "assignment_group",
          defined_on: "task",
          internal_type: "reference",
          reference: "sys_user_group",
          effective_mandatory: false,
          effective_read_only: false,
          override: null,
          choices: [],
        },
        priority: {
          element: "priority",
          defined_on: "task",
          internal_type: "integer",
          effective_mandatory: false,
          effective_read_only: false,
          override: null,
          choices: [
            { value: "1", label: "1 - Critical" },
            { value: "2", label: "2 - High" },
          ],
        },
      },
    }),
    "utf8"
  );

  fs.writeFileSync(
    path.join(lakeDir, "catalog.json"),
    JSON.stringify({
      meta: { table: "incident", inheritance_chain: ["incident", "task"], scanned_at: "2026-12-13T15:00:00Z" },
      dictionary_overrides: [],
      ui_policies: [],
      assignment_rules: [],
      declarative_brs: [
        {
          sys_id: "oob_nocode_1",
          name: "OOB Priority Setter",
          table: "incident",
          when: "before",
          order: 100,
          actions: ["insert"],
          filter_condition: "impact=1^EQ",
          set_field_values: { priority: "2" },
          written_fields: ["priority"],
          abort_action: false,
          origin: "OOB_BASELINE",
        },
      ],
      scripted_brs: [
        {
          sys_id: "cust_br_1",
          name: "[DEMO] Custom Group Rule",
          table: "incident",
          when: "before",
          order: 120,
          actions: ["insert", "update"],
          filter_condition: "category=network^EQ",
          written_fields: ["assignment_group"],
          touched_fields: ["assignment_group", "category"],
          origin: "CUSTOM",
        },
      ],
      client_scripts: [],
      script_includes: [],
    }),
    "utf8"
  );

  fs.writeFileSync(
    path.join(lakeDir, "field-map.json"),
    JSON.stringify({
      priority: {
        defined_on: "task",
        internal_type: "integer",
        ui_policy_actions: [],
        assignment_rules: [],
        declarative_brs: [{ sys_id: "oob_nocode_1", name: "OOB Priority Setter", set_value: "2", origin: "OOB_BASELINE" }],
        scripted_writers: [],
        scripted_readers: [],
      },
      assignment_group: {
        defined_on: "task",
        internal_type: "reference",
        ui_policy_actions: [],
        assignment_rules: [],
        declarative_brs: [],
        scripted_writers: [{ type: "scripted_br", sys_id: "cust_br_1", name: "[DEMO] Custom Group Rule", origin: "CUSTOM" }],
        scripted_readers: [],
      },
    }),
    "utf8"
  );

  fs.writeFileSync(
    path.join(lakeDir, "scripts", "br", "cust_br_1.js"),
    "current.assignment_group = getNetGroup();",
    "utf8"
  );
}

async function setupMcpPair(tmpRoot, mockClient) {
  const server = new McpServer({ name: "test-sn-lake", version: "2.0.0" });
  registerContextLakeTools(server, {
    rootDir: tmpRoot,
    safePrefix: "[DEMO]",
    getSnClient: () => mockClient,
    rescanLake: async () => ({}),
  });

  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, client };
}

test("MCP inspect_field_context, declarative dry_run, and OOB shield work end-to-end", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sn-mcp-test-"));
  try {
    seedFixtureLake(tmpRoot);

    const mockSnClient = {
      getActiveUpdateSet: async () => ({
        username: "dev.admin",
        active_update_set: { sys_id: "us1", name: "STRY001 - Dev Work", is_default: false, state: "in progress" },
        in_progress_sets: [],
        warnings: [],
      }),
    };

    const { client, server } = await setupMcpPair(tmpRoot, mockSnClient);
    try {
      // 1. inspect_field_context returns schema + touching rules + UI-first recommendations
      const inspectRes = await client.callTool({
        name: "inspect_field_context",
        arguments: { table: "incident", field: "priority" },
      });
      const inspectData = JSON.parse(inspectRes.content[0].text);
      assert.equal(inspectData.field_schema.defined_on, "task");
      assert.equal(inspectData.touching_configs.declarative_brs.length, 1);
      assert.ok(inspectData.recommended_mechanisms[0].includes("upsert_dictionary_override"));

      // 2. upsert_declarative_rule compiles template in dry_run without emitting JS
      const declRes = await client.callTool({
        name: "upsert_declarative_rule",
        arguments: {
          table: "incident",
          rule_type: "business_rule_nocode",
          name: "[DEMO] Set High Priority",
          when: "before",
          order: 150,
          actions: ["insert"],
          filter_condition: "impact=1^EQ",
          set_field_values: { priority: "2" },
          dry_run: true,
        },
      });
      const declData = JSON.parse(declRes.content[0].text);
      assert.equal(declData.status, "dry_run_passed");
      assert.equal(declData.payload_preview.advanced, "false");
      assert.equal(declData.payload_preview.template, "priority=2^EQ");
      assert.equal(declData.payload_preview.script, "");

      // 3. Updating OOB_BASELINE record is blocked by OOB Shield
      const oobRes = await client.callTool({
        name: "upsert_declarative_rule",
        arguments: {
          table: "incident",
          rule_type: "business_rule_nocode",
          sys_id: "oob_nocode_1",
          name: "[DEMO] OOB Priority Setter",
          filter_condition: "impact=1^EQ",
          set_field_values: { priority: "1" },
          dry_run: true,
        },
      });
      assert.equal(oobRes.isError, true);
      assert.ok(oobRes.content[0].text.includes("OOB_BASELINE"));

      // 4. Converting an OOB_BASELINE declarative BR via upsert_scripted_config is also blocked
      const oobScriptRes = await client.callTool({
        name: "upsert_scripted_config",
        arguments: {
          table: "incident",
          type: "scripted_br",
          sys_id: "oob_nocode_1",
          name: "[DEMO] OOB Priority Setter",
          when: "after",
          script: "gs.info('override');",
          dry_run: true,
        },
      });
      assert.equal(oobScriptRes.isError, true);
      assert.ok(oobScriptRes.content[0].text.includes("OOB_BASELINE"));
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("MCP rollback_config restores declarative/dictionary_override fields and rejects sibling backup paths", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sn-mcp-rollback-"));
  try {
    seedFixtureLake(tmpRoot);
    const backupsDir = path.join(tmpRoot, "context-lake", "backups");
    const siblingDir = path.join(tmpRoot, "context-lake", "backups-other");
    fs.mkdirSync(backupsDir, { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });

    const brBackupRel = path.join("context-lake", "backups", "br-nocode.json");
    fs.writeFileSync(
      path.join(tmpRoot, brBackupRel),
      JSON.stringify({
        artifact_type: "business_rule_nocode",
        sn_table: "sys_script",
        operation: "update",
        sys_id: "cust_nocode_1",
        previous: {
          name: "[DEMO] Priority Rule",
          when: "before",
          order: 150,
          actions: ["insert"],
          filter_condition: "impact=1^EQ",
          set_field_values: { priority: "2" },
          abort_action: false,
          add_message: false,
          message: "",
        },
      }),
      "utf8"
    );

    const dictBackupRel = path.join("context-lake", "backups", "dict-override.json");
    fs.writeFileSync(
      path.join(tmpRoot, dictBackupRel),
      JSON.stringify({
        artifact_type: "dictionary_override",
        sn_table: "sys_dictionary_override",
        operation: "update",
        sys_id: "cust_override_1",
        previous: {
          mandatory: true,
          mandatory_override: true,
        },
      }),
      "utf8"
    );

    fs.writeFileSync(path.join(siblingDir, "x.json"), JSON.stringify({ sn_table: "sys_script" }), "utf8");

    const updateCalls = [];
    const mockSnClient = {
      updateRecord: async (snTable, sysId, body) => {
        updateCalls.push({ snTable, sysId, body });
        return { sys_id: sysId };
      },
    };

    const { client, server } = await setupMcpPair(tmpRoot, mockSnClient);
    try {
      const brRes = await client.callTool({
        name: "rollback_config",
        arguments: { table: "incident", backup_file: brBackupRel },
      });
      assert.equal(JSON.parse(brRes.content[0].text).status, "rolled_back");
      assert.equal(updateCalls[0].snTable, "sys_script");
      assert.equal(updateCalls[0].sysId, "cust_nocode_1");
      assert.equal(updateCalls[0].body.template, "priority=2^EQ");
      assert.equal(updateCalls[0].body.filter_condition, "impact=1^EQ");
      assert.equal(updateCalls[0].body.advanced, "false");
      assert.equal(updateCalls[0].body.script, "");
      assert.equal(updateCalls[0].body.action_insert, "true");
      assert.equal(updateCalls[0].body.action_update, "false");

      const dictRes = await client.callTool({
        name: "rollback_config",
        arguments: { table: "incident", backup_file: dictBackupRel },
      });
      assert.equal(JSON.parse(dictRes.content[0].text).status, "rolled_back");
      assert.equal(updateCalls[1].snTable, "sys_dictionary_override");
      assert.equal(updateCalls[1].sysId, "cust_override_1");
      assert.equal(updateCalls[1].body.mandatory, "true");
      assert.equal(updateCalls[1].body.mandatory_override, "true");

      const siblingRes = await client.callTool({
        name: "rollback_config",
        arguments: {
          table: "incident",
          backup_file: path.join("context-lake", "backups", "..", "backups-other", "x.json"),
        },
      });
      assert.equal(siblingRes.isError, true);
      assert.ok(siblingRes.content[0].text.includes("Backup file not found inside context-lake/backups/"));
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("MCP blocks unknown sys_id (OOB shield bypass) and rejects invalid table/sys_id paths", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sn-mcp-sec-"));
  try {
    seedFixtureLake(tmpRoot);
    const mockSnClient = {
      getActiveUpdateSet: async () => ({
        username: "dev.admin",
        active_update_set: { sys_id: "us1", name: "STRY001 - Dev Work", is_default: false, state: "in progress" },
        in_progress_sets: [],
        warnings: [],
      }),
    };

    const { client, server } = await setupMcpPair(tmpRoot, mockSnClient);
    try {
      const unknownScriptRes = await client.callTool({
        name: "upsert_scripted_config",
        arguments: {
          table: "incident",
          type: "scripted_br",
          sys_id: "unscanned_oob_id",
          name: "[DEMO] Bypass Attempt",
          script: "gs.info('hi');",
          dry_run: true,
        },
      });
      assert.equal(unknownScriptRes.isError, true);
      assert.ok(unknownScriptRes.content[0].text.includes("not found in local Context Lake"));

      const unknownUiPolicyRes = await client.callTool({
        name: "upsert_ui_policy",
        arguments: {
          table: "incident",
          sys_id: "unscanned_uip_id",
          short_description: "[DEMO] Bypass UI Policy",
          conditions: "priority=1^EQ",
          actions: [{ field: "assignment_group", mandatory: "true" }],
          dry_run: true,
        },
      });
      assert.equal(unknownUiPolicyRes.isError, true);
      assert.ok(unknownUiPolicyRes.content[0].text.includes("not found in local Context Lake"));

      const badTableRes = await client.callTool({
        name: "search_configs",
        arguments: { table: "../etc" },
      });
      assert.equal(badTableRes.isError, true);
      assert.ok(badTableRes.content[0].text.includes("Invalid table name"));

      const badSysIdRes = await client.callTool({
        name: "get_script_code",
        arguments: { table: "incident", type: "scripted_br", sys_id: "../../bad" },
      });
      assert.equal(badSysIdRes.isError, true);
      assert.ok(badSysIdRes.content[0].text.includes("Invalid sys_id"));

      const ovDryRun = await client.callTool({
        name: "upsert_dictionary_override",
        arguments: { table: "incident", element: "priority", default_value: "2", dry_run: true },
      });
      assert.notEqual(ovDryRun.isError, true);
      const ovParsed = JSON.parse(ovDryRun.content[0].text);
      assert.equal(ovParsed.payload_preview.base_table, "task");
      assert.equal(ovParsed.payload_preview.default_value, "2");
      assert.equal(ovParsed.payload_preview.default_value_override, "true");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("MCP rollback_config deletes created dictionary_override and upsert_ui_policy returns backup_file on partial action failure", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sn-mcp-resilience-"));
  try {
    seedFixtureLake(tmpRoot);
    const backupsDir = path.join(tmpRoot, "context-lake", "backups");
    fs.mkdirSync(backupsDir, { recursive: true });

    const dictCreateBackupRel = path.join("context-lake", "backups", "dict-create.json");
    fs.writeFileSync(
      path.join(tmpRoot, dictCreateBackupRel),
      JSON.stringify({
        artifact_type: "dictionary_override",
        sn_table: "sys_dictionary_override",
        operation: "create",
        sys_id: null,
        previous: null,
      }),
      "utf8"
    );

    const deleteCalls = [];
    const mockSnClient = {
      getActiveUpdateSet: async () => ({
        username: "dev.admin",
        active_update_set: { sys_id: "us1", name: "STRY001 - Dev Work", is_default: false, state: "in progress" },
        in_progress_sets: [],
        warnings: [],
      }),
      deleteRecord: async (snTable, sysId) => {
        deleteCalls.push({ snTable, sysId });
        return { deleted: true };
      },
      createRecord: async (snTable) => {
        if (snTable === "sys_ui_policy") {
          return { sys_id: "new_uip_1" };
        }
        throw new Error("Simulated action creation failure");
      },
    };

    const { client, server } = await setupMcpPair(tmpRoot, mockSnClient);
    try {
      const rollbackRes = await client.callTool({
        name: "rollback_config",
        arguments: {
          table: "incident",
          backup_file: dictCreateBackupRel,
          created_sys_id: "created_override_1",
        },
      });
      assert.equal(JSON.parse(rollbackRes.content[0].text).status, "rolled_back");
      assert.equal(deleteCalls.length, 1);
      assert.deepEqual(deleteCalls[0], {
        snTable: "sys_dictionary_override",
        sysId: "created_override_1",
      });

      const uipRes = await client.callTool({
        name: "upsert_ui_policy",
        arguments: {
          table: "incident",
          short_description: "[DEMO] Partial Fail Policy",
          conditions: "priority=1^EQ",
          actions: [{ field: "assignment_group", mandatory: "true" }],
          dry_run: false,
        },
      });
      assert.equal(uipRes.isError, true);
      const uipData = JSON.parse(uipRes.content[0].text);
      assert.equal(uipData.partial_policy_sys_id, "new_uip_1");
      assert.ok(uipData.backup_file);
      assert.ok(uipData.remediation.includes("rollback_config"));
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
