---
description: 'Implement a ServiceNow Dev configuration change using UI-First No-Code priority, OOB protection, and Context Lake token optimization'
---

Execute the ServiceNow UI-First Configuration Workflow in strict order:

## Step 1 — Field Context & Dev Update Set Check (Low-Token Metadata)
- Call `get_update_set_status` and `inspect_field_context` for every target field mentioned in the user's requirement.
- Call `search_configs` if broader table-level context is needed. Do NOT read files under `context-lake/`.

## Step 2 — UI-First Mechanism Selection & OOB Audit
- Pick the highest applicable declarative tier:
  1. `upsert_dictionary_override` (inherited column metadata)
  2. `upsert_ui_policy` (form visibility/mandatory/read-only)
  3. `upsert_declarative_rule` (`assignment_rule` or `business_rule_nocode` with `template`)
  4. `upsert_scripted_config` (only if tiers 1–3 cannot express the requirement — explicitly explain why)
- Verify no `OOB_PROTECTED` or `OOB_BASELINE` record will be modified in-place, and check for conflicts with existing UI Policies, Assignment Rules, or Business Rule `order`.

## Step 3 — Mandatory Dry-Run & Approval Gate
- Call the selected `upsert_*` tool with `dry_run: true`.
- Present a concise summary table:
  - Active Dev Update Set (flag if `Default`)
  - Chosen mechanism & why No-Code/UI tier was selected (or why Pro-Code was required)
  - Conflicts/warnings & proposed configuration payload or code diff
- **STOP and ask for explicit user confirmation.**

## Step 4 — Apply & Verify (Only After User Approves)
- Call the `upsert_*` tool with `dry_run: false`.
- Report the saved `sys_id`, active Update Set, backup file path (for `rollback_config`), and confirm Context Lake sync.
