import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(__dirname, "server.js");
const LIVE_WRITE = process.argv.includes("--live-write");
const SAFE_PREFIX = process.env.SN_SAFE_PREFIX || "[DEMO]";

function parseText(res) {
  return res.content?.[0]?.text || "";
}

function parseJson(res) {
  return JSON.parse(parseText(res) || "{}");
}

async function runAllFeatureTests() {
  const transport = new StdioClientTransport({
    command: "node",
    args: ["--use-system-ca", SERVER_PATH],
  });

  const client = new Client({ name: "mcp-full-feature-test", version: "2.0.0" });
  await client.connect(transport);

  let passed = 0;
  async function check(name, fn) {
    await fn();
    passed += 1;
    console.log(`✔ [${passed}] ${name}`);
  }

  try {
    await check("Tool registry exposes all 9 v2.0 tools + 2 legacy aliases", async () => {
      const { tools } = await client.listTools();
      const names = new Set(tools.map((t) => t.name));
      for (const expected of [
        "inspect_field_context",
        "search_configs",
        "get_script_code",
        "get_update_set_status",
        "upsert_dictionary_override",
        "upsert_ui_policy",
        "upsert_declarative_rule",
        "upsert_scripted_config",
        "rollback_config",
        "search_business_rules",
        "get_business_rule_code",
      ]) {
        assert.ok(names.has(expected), `Missing MCP tool: ${expected}`);
      }
    });

    await check("inspect_field_context returns inherited schema (task -> incident) & ranked No-Code advice", async () => {
      const res = await client.callTool({
        name: "inspect_field_context",
        arguments: { table: "incident", field: "assignment_group" },
      });
      assert.notEqual(res.isError, true);
      const data = parseJson(res);
      assert.equal(data.field_schema.defined_on, "task");
      assert.ok(data.recommended_mechanisms[0].includes("upsert_dictionary_override"));
    });

    let oobSample = null;
    let scriptedBrSample = null;

    await check("search_configs queries multiple config types & finds OOB + Scripted samples", async () => {
      const declRes = parseJson(
        await client.callTool({ name: "search_configs", arguments: { type: "declarative_br", limit: 5 } })
      );
      assert.ok(Array.isArray(declRes.items));

      const oobRes = parseJson(
        await client.callTool({
          name: "search_configs",
          arguments: { type: "declarative_br", origin: "OOB_BASELINE", limit: 1 },
        })
      );
      oobSample = oobRes.items?.[0] || null;

      const scrRes = parseJson(
        await client.callTool({ name: "search_configs", arguments: { type: "scripted_br", limit: 1 } })
      );
      scriptedBrSample = scrRes.items?.[0] || null;
      assert.ok(scriptedBrSample, "Expected at least 1 scripted_br in local Context Lake");
    });

    await check("get_script_code & legacy aliases (search_business_rules, get_business_rule_code) work", async () => {
      const codeRes = await client.callTool({
        name: "get_script_code",
        arguments: { type: "scripted_br", sys_id: scriptedBrSample.sys_id },
      });
      assert.notEqual(codeRes.isError, true);
      assert.ok(parseText(codeRes).includes(scriptedBrSample.sys_id));

      const legacySearch = parseJson(
        await client.callTool({ name: "search_business_rules", arguments: { limit: 3 } })
      );
      assert.ok(legacySearch.returned > 0);

      const legacyCode = await client.callTool({
        name: "get_business_rule_code",
        arguments: { sys_id: scriptedBrSample.sys_id },
      });
      assert.notEqual(legacyCode.isError, true);
    });

    await check("get_update_set_status checks active Dev Update Set", async () => {
      const res = await client.callTool({
        name: "get_update_set_status",
        arguments: { list_in_progress: true },
      });
      assert.notEqual(res.isError, true);
      const data = parseJson(res);
      assert.ok(data.active_update_set);
    });

    await check("upsert_dictionary_override dry_run passes for inherited task field & blocks native field", async () => {
      const okRes = await client.callTool({
        name: "upsert_dictionary_override",
        arguments: {
          table: "incident",
          element: "priority",
          default_value: "2",
          dry_run: true,
        },
      });
      assert.notEqual(okRes.isError, true);
      const okData = parseJson(okRes);
      assert.equal(okData.status, "dry_run_passed");
      assert.equal(okData.payload_preview.base_table, "task");
      assert.equal(okData.payload_preview.default_value_override, "true");

      const badRes = await client.callTool({
        name: "upsert_dictionary_override",
        arguments: {
          table: "incident",
          element: "caller_id",
          mandatory: true,
          dry_run: true,
        },
      });
      assert.equal(badRes.isError, true);
      assert.ok(parseText(badRes).includes("defined directly on 'incident'"));
    });

    await check("upsert_ui_policy dry_run compiles pure No-Code UI Policy (run_scripts=false)", async () => {
      const res = await client.callTool({
        name: "upsert_ui_policy",
        arguments: {
          table: "incident",
          short_description: `${SAFE_PREFIX} Test UI Policy`,
          conditions: "priority=1^EQ",
          actions: [{ field: "assignment_group", mandatory: "true", visible: "true" }],
          dry_run: true,
        },
      });
      assert.notEqual(res.isError, true);
      const data = parseJson(res);
      assert.equal(data.status, "dry_run_passed");
      assert.equal(data.policy_preview.run_scripts, "false");
      assert.equal(data.actions_preview[0].mandatory, "true");
    });

    await check("upsert_declarative_rule dry_run compiles No-Code BR template & blocks invalid choice", async () => {
      const okRes = await client.callTool({
        name: "upsert_declarative_rule",
        arguments: {
          table: "incident",
          rule_type: "business_rule_nocode",
          name: `${SAFE_PREFIX} Test No-Code BR`,
          when: "before",
          order: 150,
          actions: ["insert"],
          filter_condition: "impact=1^EQ",
          set_field_values: { priority: "2" },
          dry_run: true,
        },
      });
      assert.notEqual(okRes.isError, true);
      const okData = parseJson(okRes);
      assert.equal(okData.payload_preview.advanced, "false");
      assert.equal(okData.payload_preview.template, "priority=2^EQ");
      assert.equal(okData.payload_preview.script, "");

      const badChoice = await client.callTool({
        name: "upsert_declarative_rule",
        arguments: {
          table: "incident",
          rule_type: "business_rule_nocode",
          name: `${SAFE_PREFIX} Bad Choice BR`,
          filter_condition: "impact=1^EQ",
          set_field_values: { priority: "999" },
          dry_run: true,
        },
      });
      assert.equal(badChoice.isError, true);
      assert.ok(parseText(badChoice).includes("Invalid choice value"));
    });

    await check("OOB Shield blocks OOB_BASELINE update & unknown sys_id, Prefix Guard blocks unprefixed name", async () => {
      if (oobSample) {
        const oobBlock = await client.callTool({
          name: "upsert_declarative_rule",
          arguments: {
            table: "incident",
            rule_type: "business_rule_nocode",
            sys_id: oobSample.sys_id,
            name: `${SAFE_PREFIX} Attempt OOB Overwrite`,
            filter_condition: "impact=1^EQ",
            set_field_values: { priority: "2" },
            dry_run: true,
          },
        });
        assert.equal(oobBlock.isError, true);
        assert.ok(parseText(oobBlock).includes("OOB_BASELINE"));
      }

      const unknownIdBlock = await client.callTool({
        name: "upsert_scripted_config",
        arguments: {
          table: "incident",
          type: "script_include",
          sys_id: "0123456789abcdef0123456789abcdef",
          name: `${SAFE_PREFIX} Unscanned Include`,
          script: "var x = 1;",
          dry_run: true,
        },
      });
      assert.equal(unknownIdBlock.isError, true);
      assert.ok(parseText(unknownIdBlock).includes("not found in local Context Lake"));

      const prefixBlock = await client.callTool({
        name: "upsert_ui_policy",
        arguments: {
          table: "incident",
          short_description: "Missing Prefix Policy",
          conditions: "priority=1^EQ",
          actions: [{ field: "assignment_group", mandatory: "true" }],
          dry_run: true,
        },
      });
      assert.equal(prefixBlock.isError, true);
      assert.ok(parseText(prefixBlock).includes("Prefix guard blocked"));
    });

    await check("upsert_scripted_config Linter blocks before+current.update() & $j(), warns on static BR", async () => {
      const beforeUpdate = await client.callTool({
        name: "upsert_scripted_config",
        arguments: {
          table: "incident",
          type: "scripted_br",
          name: `${SAFE_PREFIX} Bad Before BR`,
          when: "before",
          script: "current.priority = '2'; current.update();",
          dry_run: true,
        },
      });
      assert.equal(beforeUpdate.isError, true);
      assert.ok(parseText(beforeUpdate).includes("current.update()"));

      const domBlock = await client.callTool({
        name: "upsert_scripted_config",
        arguments: {
          table: "incident",
          type: "client_script",
          name: `${SAFE_PREFIX} Bad DOM Client Script`,
          client_type: "onLoad",
          script: "function onLoad() { $j('#incident\\.priority').hide(); }",
          dry_run: true,
        },
      });
      assert.equal(domBlock.isError, true);
      assert.ok(parseText(domBlock).includes("DOM manipulation"));

      const staticWarn = parseJson(
        await client.callTool({
          name: "upsert_scripted_config",
          arguments: {
            table: "incident",
            type: "scripted_br",
            name: `${SAFE_PREFIX} Static Script BR`,
            when: "before",
            script: "current.priority = '2';",
            dry_run: true,
          },
        })
      );
      assert.equal(staticWarn.status, "dry_run_passed");
      assert.ok(staticWarn.linter_warnings.some((w) => w.includes("upsert_declarative_rule")));
    });

    if (LIVE_WRITE) {
      await check("[LIVE-WRITE] Create [DEMO] No-Code BR on Dev and immediately rollback_config", async () => {
        const createRes = parseJson(
          await client.callTool({
            name: "upsert_declarative_rule",
            arguments: {
              table: "incident",
              rule_type: "business_rule_nocode",
              name: `${SAFE_PREFIX} E2E Smoke No-Code BR`,
              when: "before",
              order: 999,
              actions: ["insert"],
              filter_condition: "short_description=SN_LAKE_SMOKE_TEST^EQ",
              set_field_values: { priority: "2" },
              dry_run: false,
            },
          })
        );
        assert.equal(createRes.status, "created");
        assert.ok(createRes.sys_id);
        assert.ok(createRes.backup_file);

        const rbRes = parseJson(
          await client.callTool({
            name: "rollback_config",
            arguments: {
              table: "incident",
              backup_file: createRes.backup_file,
              created_sys_id: createRes.sys_id,
              dry_run: false,
            },
          })
        );
        assert.equal(rbRes.status, "rolled_back");
      });
    } else {
      console.log("ℹ Skipped live Dev write+rollback (pass --live-write to enable real POST + rollback test).");
    }

    console.log(`\nAll ${passed} end-to-end feature checks passed! Check context-lake/mcp-metrics.log for token stats.`);
  } finally {
    await client.close();
  }
}

runAllFeatureTests().catch((err) => {
  console.error("Full feature test failed:", err);
  process.exit(1);
});
