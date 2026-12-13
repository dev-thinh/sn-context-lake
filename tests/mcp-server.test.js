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
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
