# ServiceNow Context Lake & Automation Rules

When working on ServiceNow Business Rules in this repository, always follow these rules to minimize token usage and prevent unsafe edits:

1. **Use Context Lake MCP first — never read raw dumps:**
   - NEVER open, search, or read files inside `context-lake/raw/` or `context-lake/lake/index.json` directly using workspace file-reading tools.
   - ALWAYS start with the `search_business_rules` tool from the `servicenow-context-lake` MCP server to locate relevant rules using compact metadata.
2. **Fetch code selectively:**
   - Only call `get_business_rule_code` for the target rule and at most 3 other rules that have a realistic chance of conflict (same `when` phase or overlapping `written_fields`).
3. **Safe update workflow (mandatory human-in-the-loop):**
   - Before modifying any rule, check for execution `order` conflicts, field overwrite risks, and anti-patterns (such as `current.update()` inside a `before` rule).
   - Always call `update_business_rule` with `dry_run: true` first to verify safety checks.
   - Present a clear summary of conflicts and a `before` vs `after` code/order diff, then ask the user for explicit approval.
   - Only call `update_business_rule` with `dry_run: false` after the user approves.