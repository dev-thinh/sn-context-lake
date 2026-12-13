---
description: 'Audit conflicts from the ServiceNow Context Lake and safely configure or update a Business Rule (No-Code first) via MCP'
---

Execute the ServiceNow Business Rule Automation Flow:

## Step 1 — Inspect Field Context & Candidate Conflicts
- Call `get_update_set_status` and `inspect_field_context` for the fields read or written by the rule.
- Use `search_configs` (`type: "declarative_br"` and `type: "scripted_br"`) to locate the target rule and overlapping rules. Do NOT read files under `context-lake/`.

## Step 2 — Prefer No-Code UI Rule Over Script
- If the rule only checks conditions and sets field values or aborts save, use `upsert_declarative_rule` (`rule_type: "business_rule_nocode"`, `advanced=false`, `set_field_values`).
- Only inspect JS via `get_script_code` (max 3 rules) and use `upsert_scripted_config` if dynamic queries/calculations are required.
- Never modify `OOB_BASELINE` or `OOB_PROTECTED` rules in-place; create an additive rule with the configured `SN_SAFE_PREFIX` and appropriate `order`.

## Step 3 — Dry-Run & Approval Gate
- Run `upsert_declarative_rule` or `upsert_scripted_config` with `dry_run: true`.
- Display the active Update Set, conflict audit, linter warnings, and proposed diff.
- **STOP and ask for explicit user approval.**

## Step 4 — Live Apply
- After approval, call the tool with `dry_run: false` and report the `sys_id`, backup path, and Context Lake sync confirmation.
