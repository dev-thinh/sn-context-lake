import test from "node:test";
import assert from "node:assert/strict";
import { createSnClient } from "../shared/sn-client.js";

test("resolveInheritanceChain walks super_class links up to root", async () => {
  const calls = [];
  const mockFetch = async (url) => {
    calls.push(url);
    const u = new URL(url);
    const q = u.searchParams.get("sysparm_query") || "";
    if (q === "name=incident") {
      return Response.json({ result: [{ sys_id: "id_inc", name: "incident", super_class: { value: "id_task" } }] });
    }
    if (q === "sys_id=id_task") {
      return Response.json({ result: [{ sys_id: "id_task", name: "task", super_class: "" }] });
    }
    return Response.json({ result: [] });
  };

  const client = createSnClient({
    instance: "https://example.service-now.com/",
    username: "admin",
    password: "secret",
    fetchImpl: mockFetch,
  });

  const chain = await client.resolveInheritanceChain("incident");
  assert.deepEqual(chain, ["incident", "task"]);
  assert.equal(calls.length, 2);
});

test("getRecordsChunked splits large value lists into batches and degrades gracefully on 403 when allowForbidden=true", async () => {
  let batchCount = 0;
  const mockFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/sys_update_version")) {
      return new Response("Forbidden", { status: 403 });
    }
    batchCount += 1;
    return Response.json({ result: [{ name: `item_${batchCount}` }] });
  };

  const client = createSnClient({
    instance: "https://example.service-now.com",
    username: "admin",
    password: "secret",
    fetchImpl: mockFetch,
  });

  const ids = Array.from({ length: 45 }, (_, i) => `sys_script_${i}`);
  const xmlRes = await client.getRecordsChunked("sys_update_xml", {
    field: "name",
    values: ids,
    fields: ["name"],
    chunkSize: 20,
  });
  assert.equal(batchCount, 3);
  assert.equal(xmlRes.records.length, 3);

  const verRes = await client.getRecordsChunked("sys_update_version", {
    field: "name",
    values: ["sys_script_1"],
    fields: ["name"],
    allowForbidden: true,
  });
  assert.equal(verRes.forbidden, true);
  assert.deepEqual(verRes.records, []);
});

test("getActiveUpdateSet resolves user -> update_set preference -> sys_update_set metadata", async () => {
  const mockFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/sys_user")) {
      return Response.json({ result: [{ sys_id: "u1", user_name: "dev.user" }] });
    }
    if (u.pathname.endsWith("/sys_user_preference")) {
      return Response.json({ result: [{ value: "us_123" }] });
    }
    if (u.pathname.endsWith("/sys_update_set")) {
      const q = u.searchParams.get("sysparm_query") || "";
      if (q.includes("sys_id=us_123")) {
        return Response.json({
          result: [{ sys_id: "us_123", name: "STRY00102 - Incident Fixes", state: "in progress", is_default: "false" }],
        });
      }
      return Response.json({
        result: [{ sys_id: "us_123", name: "STRY00102 - Incident Fixes", state: "in progress", is_default: "false" }],
      });
    }
    return Response.json({ result: [] });
  };

  const client = createSnClient({
    instance: "https://example.service-now.com",
    username: "dev.user",
    password: "secret",
    fetchImpl: mockFetch,
  });

  const status = await client.getActiveUpdateSet({ listInProgress: true });
  assert.equal(status.active_update_set.name, "STRY00102 - Incident Fixes");
  assert.equal(status.active_update_set.is_default, false);
  assert.equal(status.in_progress_sets.length, 1);
});
