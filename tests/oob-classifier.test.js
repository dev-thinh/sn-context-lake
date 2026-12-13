import test from "node:test";
import assert from "node:assert/strict";
import { classifyOrigin } from "../shared/oob-classifier.js";

test("classifyOrigin marks sys_policy=read/protected or paired *SNC base as OOB_PROTECTED", () => {
  assert.equal(
    classifyOrigin({
      record: { sys_policy: "read", name: "IncidentUtilsSNC" },
      updateName: "sys_script_include_1",
      customerUpdatesSet: new Set(["sys_script_include_1"]),
      baselineVersionsSet: new Set(),
      versionTableAvailable: true,
      safePrefix: "[DEMO]",
    }),
    "OOB_PROTECTED"
  );

  assert.equal(
    classifyOrigin({
      record: { sys_policy: "", name: "IncidentUtilsSNC" },
      updateName: "sys_script_include_2",
      customerUpdatesSet: new Set(),
      baselineVersionsSet: new Set(),
      versionTableAvailable: false,
      safePrefix: "[DEMO]",
      isPairedSncBase: true,
    }),
    "OOB_PROTECTED"
  );
});

test("classifyOrigin marks records absent from sys_update_xml as OOB_BASELINE", () => {
  assert.equal(
    classifyOrigin({
      record: { sys_policy: "", name: "mark_closed" },
      updateName: "sys_script_abc",
      customerUpdatesSet: new Set(),
      baselineVersionsSet: new Set(),
      versionTableAvailable: false,
      safePrefix: "[DEMO]",
    }),
    "OOB_BASELINE"
  );
});

test("classifyOrigin distinguishes OOB_MODIFIED vs CUSTOM using baseline versions and safePrefix fallback", () => {
  assert.equal(
    classifyOrigin({
      record: { sys_policy: "", name: " autoclose incident" },
      updateName: "sys_script_oob1",
      customerUpdatesSet: new Set(["sys_script_oob1"]),
      baselineVersionsSet: new Set(["sys_script_oob1"]),
      versionTableAvailable: true,
      safePrefix: "[DEMO]",
    }),
    "OOB_MODIFIED"
  );

  assert.equal(
    classifyOrigin({
      record: { sys_policy: "", name: "[DEMO] Auto Assign Network" },
      updateName: "sys_script_cust1",
      customerUpdatesSet: new Set(["sys_script_cust1"]),
      baselineVersionsSet: new Set(),
      versionTableAvailable: true,
      safePrefix: "[DEMO]",
    }),
    "CUSTOM"
  );

  // Fallback when sys_update_version is 403-unavailable: prefixed record in sys_update_xml -> CUSTOM
  assert.equal(
    classifyOrigin({
      record: { sys_policy: "", name: "[DEMO] Rule" },
      updateName: "sys_script_cust2",
      customerUpdatesSet: new Set(["sys_script_cust2"]),
      baselineVersionsSet: new Set(),
      versionTableAvailable: false,
      safePrefix: "[DEMO]",
    }),
    "CUSTOM"
  );
});
