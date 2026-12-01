import { workerEnvSchema } from "../config.js";
import { createDatabase, logEvent } from "../infra.js";
import { runRetention } from "../maintenance.js";

const config = workerEnvSchema.parse(process.env);
const { pool } = createDatabase(config.DATABASE_URL);
try {
  logEvent("retention_finished", await runRetention(pool, {
    purchaseCommandRetentionDays: config.PURCHASE_COMMAND_RETENTION_DAYS,
    staleReservationHours: config.WORLD_EVENT_STALE_RESERVATION_HOURS,
  }));
} catch {
  logEvent("retention_failed", {}, "error");
  process.exitCode = 1;
} finally {
  await pool.end();
}
