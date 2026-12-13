const IGNORED_CURRENT_METHODS = new Set([
  "setValue",
  "getValue",
  "getDisplayValue",
  "update",
  "insert",
  "deleteRecord",
  "changes",
  "changesTo",
  "changesFrom",
  "nil",
  "isNewRecord",
  "operation",
  "setAbortAction",
  "getTableName",
  "getUniqueValue",
  "isValidRecord",
  "isValidField",
  "canRead",
  "canWrite",
  "toString",
  "addQuery",
  "addEncodedQuery",
]);

const BUILTIN_SN_CLASSES = new Set([
  "GlideRecord",
  "GlideRecordSecure",
  "GlideAggregate",
  "GlideDateTime",
  "GlideDate",
  "GlideTime",
  "GlideDuration",
  "GlideElement",
  "GlideFilter",
  "GlideSysAttachment",
  "GlideSession",
  "GlideSystem",
  "ArrayUtil",
  "JSUtil",
  "JSON",
  "Object",
  "Array",
  "String",
  "Number",
  "Boolean",
  "Date",
  "RegExp",
  "Error",
  "Map",
  "Set",
  "Promise",
  "Math",
  "Buffer",
  "RESTMessageV2",
  "SOAPMessageV2",
  "GlideAjax",
]);

export function cleanScript(rawScript = "") {
  if (!rawScript || typeof rawScript !== "string") return "";
  return rawScript
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => !/^\s*\/\//.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function extractScriptMetadata(script = "") {
  const cleaned = !script || typeof script !== "string" ? "" : cleanScript(script);
  const touched = new Set();
  const written = new Set();
  const includes = new Set();

  if (!cleaned) {
    return {
      touched_fields: [],
      written_fields: [],
      has_current_update: false,
      called_script_includes: [],
    };
  }

  for (const match of cleaned.matchAll(/\bcurrent\.([a-zA-Z0-9_]+)\s*=(?!=)/g)) {
    if (!IGNORED_CURRENT_METHODS.has(match[1])) {
      written.add(match[1]);
      touched.add(match[1]);
    }
  }

  for (const match of cleaned.matchAll(/\bcurrent\.setValue\(\s*['"]([a-zA-Z0-9_]+)['"]/g)) {
    written.add(match[1]);
    touched.add(match[1]);
  }

  for (const match of cleaned.matchAll(/\bcurrent\.get(?:Display)?Value\(\s*['"]([a-zA-Z0-9_]+)['"]/g)) {
    touched.add(match[1]);
  }

  for (const match of cleaned.matchAll(/\bcurrent\.([a-zA-Z0-9_]+)/g)) {
    if (!IGNORED_CURRENT_METHODS.has(match[1])) {
      touched.add(match[1]);
    }
  }

  for (const match of cleaned.matchAll(/\bnew\s+(?:global\.)?([A-Z][A-Za-z0-9_]+)\s*\(/g)) {
    if (!BUILTIN_SN_CLASSES.has(match[1])) {
      includes.add(match[1]);
    }
  }

  for (const match of cleaned.matchAll(/\b([A-Z][A-Za-z0-9_]+)\.[a-zA-Z_][A-Za-z0-9_]*\s*\(/g)) {
    if (!BUILTIN_SN_CLASSES.has(match[1])) {
      includes.add(match[1]);
    }
  }

  return {
    touched_fields: [...touched].sort(),
    written_fields: [...written].sort(),
    has_current_update: /\bcurrent\.update\s*\(/.test(cleaned),
    called_script_includes: [...includes].sort(),
  };
}

function isOnlyStaticFieldAssignments(cleaned) {
  if (!cleaned) return false;
  let body = cleaned
    .replace(/^\s*\(function\s+executeRule\s*\([^)]*\)\s*\{/, "")
    .replace(/\}\s*\)\s*\(\s*current(?:\s*,\s*previous)?\s*\)\s*;?\s*$/, "")
    .trim();

  if (!body) return false;
  const statements = body
    .split(/\n|;/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (statements.length === 0) return false;

  const staticAssignRe =
    /^(?:current\.[a-zA-Z0-9_]+\s*=\s*(?:['"][^'"]*['"]|\d+|true|false)|current\.setValue\(\s*['"][a-zA-Z0-9_]+['"]\s*,\s*(?:['"][^'"]*['"]|\d+|true|false)\s*\))$/;

  return statements.every((stmt) => staticAssignRe.test(stmt));
}

export function lintScript({ script = "", type = "scripted_br", when = "before" } = {}) {
  const errors = [];
  const warnings = [];
  const cleaned = cleanScript(script);

  try {
    new Function("current", "previous", "g_form", "g_user", "gs", script);
  } catch (err) {
    errors.push(`Syntax error: ${err.message}`);
  }

  if (type === "scripted_br" && when === "before" && /\bcurrent\.update\s*\(/.test(cleaned)) {
    errors.push(
      "Anti-pattern blocked: 'current.update()' inside a 'before' Business Rule causes recursion and performance degradation."
    );
  }

  if (
    type === "client_script" &&
    (/\b(?:document|window)\.[a-zA-Z_$]/.test(cleaned) || /(?:(?<![\w$])\$j|\bgel)\s*\(/.test(cleaned))
  ) {
    errors.push(
      "Anti-pattern blocked: Direct DOM manipulation (document/window/$j/gel) in Client Script violates ServiceNow Isolate Script best practices. Use g_form or UI Policies."
    );
  }

  if (/\b(?:for|while)\s*\([^)]*\)\s*\{[\s\S]*?\bnew\s+GlideRecord(?:Secure)?\s*\([\s\S]*?\.query\s*\(/m.test(cleaned)) {
    warnings.push(
      "Performance warning: GlideRecord query inside a loop detected. Batch queries or use GlideAggregate outside the loop."
    );
  }

  if (/['"][0-9a-f]{32}['"]/i.test(cleaned)) {
    warnings.push(
      "Maintainability warning: Hardcoded 32-char sys_id literal detected. Store sys_ids in System Properties (gs.getProperty) or lookup by unique key."
    );
  }

  if (/\.getRowCount\s*\(\s*\)/.test(cleaned)) {
    warnings.push(
      "Performance warning: getRowCount() loads all rows into memory. Prefer GlideAggregate('COUNT')."
    );
  }

  if (type === "scripted_br" && when === "before" && isOnlyStaticFieldAssignments(cleaned)) {
    warnings.push(
      "UI-First optimization warning: Script only assigns static literal values to fields. Convert to upsert_declarative_rule (No-Code Business Rule with advanced=false and template)."
    );
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}
