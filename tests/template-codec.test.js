import test from "node:test";
import assert from "node:assert/strict";
import { parseTemplate, encodeTemplate } from "../shared/template-codec.js";

test("parseTemplate parses standard ServiceNow template strings and strips ^EQ", () => {
  const parsed = parseTemplate("priority=2^assignment_group=d625dccec0a8016700a222a0f7900d06^EQ");
  assert.deepEqual(parsed, {
    priority: "2",
    assignment_group: "d625dccec0a8016700a222a0f7900d06",
  });
});

test("parseTemplate unescapes doubled carets (^^) inside field values", () => {
  const parsed = parseTemplate("short_description=A^^B test^state=2^EQ");
  assert.deepEqual(parsed, {
    short_description: "A^B test",
    state: "2",
  });
});

test("parseTemplate returns empty object for blank or null input", () => {
  assert.deepEqual(parseTemplate(""), {});
  assert.deepEqual(parseTemplate(null), {});
  assert.deepEqual(parseTemplate("^EQ"), {});
});

test("encodeTemplate serializes key-values and escapes carets", () => {
  const encoded = encodeTemplate({
    priority: 2,
    short_description: "Net^Ops",
  });
  assert.equal(encoded, "priority=2^short_description=Net^^Ops^EQ");
  assert.deepEqual(parseTemplate(encoded), {
    priority: "2",
    short_description: "Net^Ops",
  });
});
