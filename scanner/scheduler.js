import "dotenv/config";
import cron from "node-cron";
import { scanTableLake } from "./scan-table-lake.js";

const schedule = process.env.SCAN_CRON || "*/15 * * * *";

if (!cron.validate(schedule)) {
  console.error(`[Scheduler] Invalid cron expression: "${schedule}"`);
  process.exit(1);
}

console.log(`[Scheduler] Starting multi-config Context Lake sync job (cron: "${schedule}")`);

scanTableLake({ incremental: false }).catch((err) => {
  console.error("[Scheduler] Initial full scan failed:", err.message);
});

cron.schedule(schedule, async () => {
  console.log("[Scheduler] Triggering incremental scheduled scan...");
  try {
    await scanTableLake({ incremental: true });
  } catch (err) {
    console.error("[Scheduler] Scheduled incremental scan failed:", err.message);
  }
});
