export function createSnClient({
  instance = process.env.SN_INSTANCE,
  username = process.env.SN_USERNAME,
  password = process.env.SN_PASSWORD,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!instance || !username || !password) {
    throw new Error("Missing SN_INSTANCE, SN_USERNAME, or SN_PASSWORD.");
  }

  const baseUrl = instance.replace(/\/$/, "");
  const authHeader = "Basic " + Buffer.from(`${username}:${password}`).toString("base64");

  async function requestJson(method, pathOrUrl, { body, allowForbidden = false } = {}) {
    const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${baseUrl}${pathOrUrl}`;
    const headers = {
      Authorization: authHeader,
      Accept: "application/json",
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const response = await fetchImpl(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    if ((response.status === 401 || response.status === 403) && allowForbidden) {
      return { forbidden: true, status: response.status, result: null };
    }

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`ServiceNow ${method} ${url} failed (HTTP ${response.status}): ${errText.slice(0, 300)}`);
    }

    if (response.status === 204) {
      return { forbidden: false, status: 204, result: null };
    }

    const data = await response.json();
    return { forbidden: false, status: response.status, result: data.result };
  }

  async function getRecords(table, { query = "", fields = [], limit = 500, displayValue = "false", allowForbidden = false } = {}) {
    const params = new URLSearchParams();
    if (query) params.set("sysparm_query", query);
    if (fields.length > 0) params.set("sysparm_fields", fields.join(","));
    if (limit) params.set("sysparm_limit", String(limit));
    params.set("sysparm_display_value", displayValue);

    const res = await requestJson("GET", `/api/now/table/${table}?${params.toString()}`, { allowForbidden });
    return {
      forbidden: res.forbidden,
      records: Array.isArray(res.result) ? res.result : [],
    };
  }

  async function getRecordsChunked(
    table,
    { field, values = [], extraQuery = "", fields = [], chunkSize = 40, allowForbidden = false } = {}
  ) {
    const unique = [...new Set(values.filter(Boolean))];
    if (unique.length === 0) {
      return { forbidden: false, records: [] };
    }

    const combined = [];
    for (let i = 0; i < unique.length; i += chunkSize) {
      const slice = unique.slice(i, i + chunkSize);
      const inClause = `${field}IN${slice.join(",")}`;
      const fullQuery = extraQuery ? `${inClause}^${extraQuery}` : inClause;
      const res = await getRecords(table, {
        query: fullQuery,
        fields,
        limit: Math.max(slice.length * 4, 200),
        allowForbidden,
      });
      if (res.forbidden) {
        return { forbidden: true, records: [] };
      }
      combined.push(...res.records);
    }

    return { forbidden: false, records: combined };
  }

  async function createRecord(table, payload) {
    const res = await requestJson("POST", `/api/now/table/${table}`, { body: payload });
    return res.result || {};
  }

  async function updateRecord(table, sysId, payload) {
    const res = await requestJson("PATCH", `/api/now/table/${table}/${sysId}`, { body: payload });
    return res.result || {};
  }

  async function deleteRecord(table, sysId) {
    await requestJson("DELETE", `/api/now/table/${table}/${sysId}`);
    return { deleted: true, sys_id: sysId };
  }

  async function resolveInheritanceChain(targetTable) {
    const chain = [];
    const visited = new Set();

    let currentQuery = `name=${targetTable}`;
    while (currentQuery && chain.length < 8) {
      const { records } = await getRecords("sys_db_object", {
        query: currentQuery,
        fields: ["sys_id", "name", "super_class"],
        limit: 1,
        allowForbidden: true,
      });
      if (records.length === 0) break;
      const obj = records[0];
      if (!obj.name || visited.has(obj.name)) break;
      visited.add(obj.name);
      chain.push(obj.name);

      const parentId = typeof obj.super_class === "object" ? obj.super_class?.value : obj.super_class;
      currentQuery = parentId ? `sys_id=${parentId}` : "";
    }

    return chain.length > 0 ? chain : [targetTable];
  }

  async function fetchOriginTrackingSets(updateNames = []) {
    const xmlRes = await getRecordsChunked("sys_update_xml", {
      field: "name",
      values: updateNames,
      fields: ["name"],
      allowForbidden: true,
    });

    const verRes = await getRecordsChunked("sys_update_version", {
      field: "name",
      values: updateNames,
      extraQuery: "source_tableINsys_upgrade_history,sys_store_app",
      fields: ["name", "source_table"],
      allowForbidden: true,
    });

    return {
      customerUpdatesSet: new Set(xmlRes.records.map((r) => r.name).filter(Boolean)),
      baselineVersionsSet: new Set(verRes.records.map((r) => r.name).filter(Boolean)),
      versionTableAvailable: !verRes.forbidden,
      warnings: [
        ...(xmlRes.forbidden ? ["sys_update_xml returned 401/403; OOB detection degraded to sys_policy + prefix."] : []),
        ...(verRes.forbidden ? ["sys_update_version returned 401/403; using sys_update_xml + prefix heuristic."] : []),
      ],
    };
  }

  async function getActiveUpdateSet({ listInProgress = false } = {}) {
    const warnings = [];
    const userRes = await getRecords("sys_user", {
      query: `user_name=${username}`,
      fields: ["sys_id", "user_name"],
      limit: 1,
      allowForbidden: true,
    });

    let activeSet = {
      sys_id: null,
      name: "Unknown (Default assumed)",
      state: "unknown",
      is_default: true,
    };

    if (userRes.forbidden || userRes.records.length === 0) {
      warnings.push("Could not resolve sys_user for active Update Set lookup.");
    } else {
      const userId = userRes.records[0].sys_id;
      const prefRes = await getRecords("sys_user_preference", {
        query: `user=${userId}^name=update_set`,
        fields: ["value"],
        limit: 1,
        allowForbidden: true,
      });

      const prefSetId = prefRes.records[0]?.value;
      if (prefRes.forbidden) {
        warnings.push("sys_user_preference returned 401/403; cannot verify current Update Set.");
      } else if (prefSetId && prefSetId !== "null") {
        const setRes = await getRecords("sys_update_set", {
          query: `sys_id=${prefSetId}`,
          fields: ["sys_id", "name", "state", "is_default", "application"],
          limit: 1,
          allowForbidden: true,
        });
        if (setRes.records[0]) {
          const s = setRes.records[0];
          activeSet = {
            sys_id: s.sys_id,
            name: s.name,
            state: s.state,
            is_default: String(s.is_default) === "true" || s.name === "Default",
          };
        }
      }
    }

    let inProgressSets = [];
    if (listInProgress) {
      const listRes = await getRecords("sys_update_set", {
        query: "state=in progress^ORDERBYDESCsys_updated_on",
        fields: ["sys_id", "name", "state", "is_default", "sys_updated_on"],
        limit: 20,
        allowForbidden: true,
      });
      inProgressSets = listRes.records.map((s) => ({
        sys_id: s.sys_id,
        name: s.name,
        state: s.state,
        is_default: String(s.is_default) === "true" || s.name === "Default",
        sys_updated_on: s.sys_updated_on,
      }));
    }

    return {
      username,
      active_update_set: activeSet,
      in_progress_sets: inProgressSets,
      warnings,
    };
  }

  return {
    baseUrl,
    username,
    getRecords,
    getRecordsChunked,
    createRecord,
    updateRecord,
    deleteRecord,
    resolveInheritanceChain,
    fetchOriginTrackingSets,
    getActiveUpdateSet,
  };
}
