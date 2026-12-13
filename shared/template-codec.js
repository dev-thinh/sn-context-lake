const CARET_PLACEHOLDER = "\u0000CARET\u0000";

export function parseTemplate(templateStr = "") {
  if (!templateStr || typeof templateStr !== "string") return {};
  const escaped = templateStr.trim().replace(/\^\^/g, CARET_PLACEHOLDER);
  const tokens = escaped.split("^").filter((part) => part && part !== "EQ");

  const result = {};
  for (const token of tokens) {
    const eqIdx = token.indexOf("=");
    if (eqIdx <= 0) continue;
    const field = token.slice(0, eqIdx).trim();
    const rawVal = token.slice(eqIdx + 1).replaceAll(CARET_PLACEHOLDER, "^");
    if (field) {
      result[field] = rawVal;
    }
  }
  return result;
}

export function encodeTemplate(fieldsObj = {}) {
  if (!fieldsObj || typeof fieldsObj !== "object") return "";
  const entries = Object.entries(fieldsObj).filter(
    ([key, val]) => key && val !== undefined && val !== null
  );
  if (entries.length === 0) return "";

  const parts = entries.map(([key, val]) => {
    const safeVal = String(val).replace(/\^/g, "^^");
    return `${key.trim()}=${safeVal}`;
  });
  return `${parts.join("^")}^EQ`;
}
