import "dotenv/config";
import cron from "node-cron";
import { scanBusinessRules } from "./scan-business-rules.js";

const schedule = process.env.SCAN_CRON || "*/15 * * * *";

if (!cron.validate(schedule)) {
  console.error(`[Scheduler] Invalid cron expression: "${schedule}"`);
  process.exit(1);
}

console.log(`[Scheduler] Starting Business Rules sync job (cron: "${schedule}")`);

// Run once immediately on startup
scanBusinessRules().catch((err) => {
  console.error("[Scheduler] Initial scan failed:", err.message);
});

cron.schedule(schedule, async () => {
  console.log(`[Scheduler] Triggering scheduled scan...`);
  try {
    await scanBusinessRules();
  } catch (err) {
    console.error("[Scheduler] Scheduled scan failed:", err.message);
  }
});