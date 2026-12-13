import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  loadTableLake,
  validateSafeSysId,
  validateFieldsAndChoices,
  validateDictionaryOverrideTarget,
  enforceOobAndPrefixGuard,
  evaluateUpdateSetGuard,
  recommendMechanisms,
  writeBackupSnapshot,
} from "../mcp-server/guardrails.js";

const mockSchema = {
  meta: { table: "incident", inheritance_chain: ["incident", "task"] },
  fields: {
    priority: {
      element: "priority",
      defined_on: "task",
      internal_type: "integer",
      choices: [
        { value: "1", label: "1 - Critical" },
        { value: "2", label: "2 - High" },
      ],
    },
    caller_id: {
      element: "caller_id",
      defined_on: "incident",
      internal_type: "reference",
      choices: [],
    },
  },
};

test("validateFieldsAndChoices blocks nonexistent fields and warns/blocks invalid choice values", () => {
  const badField = validateFieldsAndChoices(mockSchema, { fake_column: "123" });
  assert.equal(badField.valid, false);
  assert.ok(badField.errors[0].includes("fake_column"));

  const badChoice = validateFieldsAndChoices(mockSchema, { priority: "99" });
  assert.equal(badChoice.valid, false);
  assert.ok(badChoice.errors[0].includes("99"));

  const okChoice = validateFieldsAndChoices(mockSchema, { priority: "2" }, ["caller_id"]);
  assert.equal(okChoice.valid, true);
});

test("validateDictionaryOverrideTarget allows inherited task column and blocks native child column or OOB override edit", () => {
  const okInherited = validateDictionaryOverrideTarget(mockSchema, "incident", "priority", null, false);
  assert.equal(okInherited.valid, true);

  const badNative = validateDictionaryOverrideTarget(mockSchema, "incident", "caller_id", null, false);
  assert.equal(badNative.valid, false);
  assert.ok(badNative.errors[0].includes("defined directly on 'incident'"));

  const blockedOobOverride = validateDictionaryOverrideTarget(
    mockSchema,
    "incident",
    "priority",
    "OOB_BASELINE",
    false
  );
  assert.equal(blockedOobOverride.valid, false);
  assert.ok(blockedOobOverride.errors[0].includes("OOB_BASELINE"));
});

test("enforceOobAndPrefixGuard blocks OOB_BASELINE / OOB_PROTECTED updates and enforces safePrefix", () => {
  const oobBlock = enforceOobAndPrefixGuard({
    existingRecord: { sys_id: "1", name: "mark_closed", origin: "OOB_BASELINE" },
    nameLabel: "[DEMO] mark_closed",
    safePrefix: "[DEMO]",
  });
  assert.equal(oobBlock.valid, false);
  assert.ok(oobBlock.errors[0].includes("OOB_BASELINE"));

  const prefixBlock = enforceOobAndPrefixGuard({
    existingRecord: null,
    nameLabel: "My Unprefixed Policy",
    safePrefix: "[DEMO]",
  });
  assert.equal(prefixBlock.valid, false);
  assert.ok(prefixBlock.errors[0].includes("[DEMO]"));

  const customOk = enforceOobAndPrefixGuard({
    existingRecord: { sys_id: "2", name: "[DEMO] Net Rule", origin: "CUSTOM" },
    nameLabel: "[DEMO] Net Rule",
    safePrefix: "[DEMO]",
  });
  assert.equal(customOk.valid, true);
});

test("evaluateUpdateSetGuard warns or blocks Default Update Set depending on requireCustomUpdateSet", () => {
  const status = {
    active_update_set: { sys_id: "d1", name: "Default", is_default: true, state: "in progress" },
  };
  const advisory = evaluateUpdateSetGuard(status, false);
  assert.equal(advisory.valid, true);
  assert.equal(advisory.warnings.length, 1);

  const strict = evaluateUpdateSetGuard(status, true);
  assert.equal(strict.valid, false);
  assert.equal(strict.errors.length, 1);
});

test("recommendMechanisms prioritizes Dictionary Override and UI/No-Code tools", () => {
  const recs = recommendMechanisms(mockSchema, "incident", "priority");
  assert.ok(recs[0].includes("upsert_dictionary_override"));
  assert.ok(recs.some((r) => r.includes("upsert_ui_policy")));
  assert.ok(recs.some((r) => r.includes("upsert_declarative_rule")));
});

test("writeBackupSnapshot persists backup JSON file and returns relative path", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sn-lake-guard-"));
  try {
    const rel = writeBackupSnapshot(tmpRoot, {
      artifact_type: "ui_policy",
      operation: "update",
      sys_id: "uip123",
      records: [],
    });
    assert.ok(rel.includes("uip123"));
    assert.ok(fs.existsSync(path.join(tmpRoot, rel)));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("loadTableLake and validateSafeSysId reject path/URL traversal inputs", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sn-lake-path-"));
  try {
    assert.throws(() => loadTableLake(tmpRoot, "../etc"), /Invalid table name/);
    assert.throws(() => validateSafeSysId("../../bad"), /Invalid sys_id/);
    assert.throws(() => validateSafeSysId("abc?foo=1"), /Invalid sys_id/);
    assert.equal(validateSafeSysId("cust_br_1"), "cust_br_1");
    assert.equal(validateSafeSysId("a1b2c3d4e5f60718293a4b5c6d7e8f90"), "a1b2c3d4e5f60718293a4b5c6d7e8f90");
    assert.throws(
      () =>
        writeBackupSnapshot(tmpRoot, {
          artifact_type: "ui_policy",
          operation: "update",
          sys_id: "../escape",
        }),
      /Invalid sys_id/
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
