import test from "node:test";
import assert from "node:assert/strict";
import { cleanScript, extractScriptMetadata, lintScript } from "../shared/script-analyzer.js";

test("cleanScript strips full-line // comments and collapses blank lines", () => {
  const raw = "// Header comment\r\nvar x = 1;\r\n\r\n\r\n  // indented comment\r\ncurrent.priority = x;\r\n";
  assert.equal(cleanScript(raw), "var x = 1;\n\ncurrent.priority = x;");
});

test("extractScriptMetadata detects touched/written fields and Script Include calls", () => {
  const code = `
    if (current.category == 'network' && current.getValue('impact') == '1') {
      var util = new IncidentAssignmentUtil();
      current.assignment_group = util.resolveGroup(current);
      current.setValue('priority', '2');
      var ok = TicketHelper.validateState(current.state);
    }
  `;
  const meta = extractScriptMetadata(code);
  assert.deepEqual(meta.written_fields, ["assignment_group", "priority"]);
  assert.deepEqual(meta.touched_fields, ["assignment_group", "category", "impact", "priority", "state"]);
  assert.equal(meta.has_current_update, false);
  assert.deepEqual(meta.called_script_includes, ["IncidentAssignmentUtil", "TicketHelper"]);

  const commentedMeta = extractScriptMetadata("// current.commented_field = '1';\n// var x = new CommentedInclude();\ncurrent.state = 2;");
  assert.deepEqual(commentedMeta.written_fields, ["state"]);
  assert.deepEqual(commentedMeta.touched_fields, ["state"]);
  assert.deepEqual(commentedMeta.called_script_includes, []);
});

test("lintScript blocks syntax errors, before current.update(), and client DOM manipulation", () => {
  const syntaxRes = lintScript({ script: "function (", type: "scripted_br", when: "before" });
  assert.equal(syntaxRes.valid, false);
  assert.ok(syntaxRes.errors.some((e) => e.includes("Syntax error")));

  const beforeUpdate = lintScript({
    script: "current.state = 2; current.update();",
    type: "scripted_br",
    when: "before",
  });
  assert.equal(beforeUpdate.valid, false);
  assert.ok(beforeUpdate.errors.some((e) => e.includes("current.update()")));

  const domClient = lintScript({
    script: "function onLoad() { document.getElementById('x').style.display = 'none'; }",
    type: "client_script",
  });
  assert.equal(domClient.valid, false);
  assert.ok(domClient.errors.some((e) => e.includes("DOM")));

  const jqClient = lintScript({
    script: "function onLoad() { $j('#x').hide(); }",
    type: "client_script",
  });
  assert.equal(jqClient.valid, false);
  assert.ok(jqClient.errors.some((e) => e.includes("DOM")));
});

test("lintScript warns on GlideRecord in loop, hardcoded sys_id, getRowCount, and unnecessary static script", () => {
  const antiPatternCode = `
    var items = ['a', 'b'];
    for (var i = 0; i < items.length; i++) {
      var gr = new GlideRecord('incident');
      gr.addQuery('assignment_group', 'd625dccec0a8016700a222a0f7900d06');
      gr.query();
      var count = gr.getRowCount();
    }
  `;
  const res = lintScript({ script: antiPatternCode, type: "scripted_br", when: "after" });
  assert.equal(res.valid, true);
  assert.ok(res.warnings.some((w) => w.includes("GlideRecord query inside a loop")));
  assert.ok(res.warnings.some((w) => w.includes("Hardcoded 32-char sys_id")));
  assert.ok(res.warnings.some((w) => w.includes("getRowCount()")));

  const staticOnlyBr = `
    (function executeRule(current, previous) {
      current.priority = '2';
      current.setValue('urgency', '1');
    })(current, previous);
  `;
  const staticRes = lintScript({ script: staticOnlyBr, type: "scripted_br", when: "before" });
  assert.equal(staticRes.valid, true);
  assert.ok(staticRes.warnings.some((w) => w.includes("upsert_declarative_rule")));
});
