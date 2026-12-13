---
description: 'Analyze conflicts from the ServiceNow Context Lake and safely update a Business Rule via MCP'
---

You are executing the ServiceNow Business Rule Update Automation Flow. Follow these exact steps in order:

## Step 1 — Locate Target & Candidate Conflicts (Metadata Only)
- Use `search_business_rules` (via the `servicenow-context-lake` MCP server) to find:
  1. The target Business Rule mentioned in the user request.
  2. Other active rules running in the same `when` phase that read or write the same fields.
- Do NOT read files under `context-lake/raw/`.

## Step 2 — Inspect Selective Code
- Call `get_business_rule_code` ONLY for the target rule and up to 3 candidate conflicting rules.

## Step 3 — Conflict & Best-Practice Audit
Output a short Markdown table summarizing:
- Target rule (`name`, `sys_id`, current `when`, `order`).
- Potential conflicts found (overlapping `written_fields`, execution `order` overwrite risk, or `current.update()` issues).
- Recommended changes (`order`, `condition`, and `script`).

## Step 4 — Dry-Run & Approval Gate
- Call `update_business_rule` with `dry_run: true` to confirm prefix guard, JS syntax, and `before`-rule safety checks pass.
- Display the proposed changes (including a clean code diff).
- **STOP and ask for explicit user confirmation** before applying the live change.

## Step 5 — Apply & Verify (Only After User Approves)
- Call `update_business_rule` with `dry_run: false`.
- Report the updated fields, new `order`, local backup file path, and confirm that the local Context Lake has been synced.