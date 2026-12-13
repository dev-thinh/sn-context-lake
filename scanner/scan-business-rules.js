import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanTableLake } from "./scan-table-lake.js";

export async function scanBusinessRules(table = process.env.SN_TARGET_TABLE || "incident") {
  const incremental = process.argv.includes("--incremental");
  const { catalog } = await scanTableLake({ table, incremental });
  return catalog;
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  scanBusinessRules().catch((err) => {
    console.error("[Scanner] Error:", err.message);
    process.exit(1);
  });
}
