export function classifyOrigin({
  record = {},
  updateName = "",
  customerUpdatesSet = new Set(),
  baselineVersionsSet = new Set(),
  versionTableAvailable = false,
  safePrefix = "[DEMO]",
  isPairedSncBase = false,
} = {}) {
  const policy = String(record.sys_policy || "").toLowerCase();
  if (policy === "read" || policy === "protected" || isPairedSncBase) {
    return "OOB_PROTECTED";
  }

  const label = String(record.name || record.short_description || "");
  const hasCustomerUpdate = updateName ? customerUpdatesSet.has(updateName) : false;
  const hasBaselineVersion = updateName ? baselineVersionsSet.has(updateName) : false;

  if (!hasCustomerUpdate) {
    if (safePrefix && label.startsWith(safePrefix)) {
      return "CUSTOM";
    }
    return "OOB_BASELINE";
  }

  if (versionTableAvailable) {
    return hasBaselineVersion ? "OOB_MODIFIED" : "CUSTOM";
  }

  // Fallback heuristic when sys_update_version is inaccessible (HTTP 403)
  if (safePrefix && label.startsWith(safePrefix)) {
    return "CUSTOM";
  }
  return "OOB_MODIFIED";
}
