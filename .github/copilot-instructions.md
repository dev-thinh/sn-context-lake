# ServiceNow UI-First Context Lake & OOB Preservation Rules

When configuring or modifying ServiceNow behavior in this repository (Dev instance only), strictly follow these rules to minimize token usage, prioritize UI/No-Code configuration, and protect Out-Of-The-Box (OOB) records:

1. **Use Context Lake MCP First — Never Read Raw Dumps:**
   - NEVER open or search files inside `context-lake/raw/` or `context-lake/lake/` directly with file-reading tools.
   - Start with `inspect_field_context` (for target columns) and `get_update_set_status` (to verify the active Dev Update Set).
   - Use `search_configs` to inspect related UI Policies, Assignment Rules, Dictionary Overrides, and Business Rules. Only call `get_script_code` for at most 3 relevant scripted records.

2. **UI-Config / No-Code First Hierarchy (Configure, Don't Customize):**
   Always choose the highest declarative tier that satisfies the requirement before writing JavaScript:
   1. `upsert_dictionary_override` — Inherited column defaults, mandatory, read-only, or reference qualifiers (preserves parent `task` OOB dictionary).
   2. `upsert_ui_policy` — Dynamic form mandatory, visible, and read-only rules (do NOT write Client Scripts for these).
   3. `upsert_declarative_rule` (`assignment_rule` or `business_rule_nocode`) — Group/user routing or server-side conditional field assignment (`template` with `advanced=false`, zero JS).
   4. `upsert_scripted_config` — Last resort only when multi-record queries or dynamic calculations cannot be expressed declaratively.

3. **Strict OOB Protection & Human-in-the-Loop Gate:**
   - NEVER patch records marked `OOB_PROTECTED` or `OOB_BASELINE` (prevents ServiceNow *Skipped Upgrade* debt). Create additive custom configs using the required `SN_SAFE_PREFIX` or extend non-`SNC` wrapper Script Includes.
   - ALWAYS execute the chosen `upsert_*` tool with `dry_run: true` first.
   - Present the active Update Set, OOB & conflict audit, and configuration/code diff, then **wait for explicit user approval** before calling `dry_run: false`.
