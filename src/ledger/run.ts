import { workerEnvSchema } from "../config.js";
import { createDatabase, logEvent } from "../infra.js";
import { verifyLedger } from "../maintenance.js";

const config = workerEnvSchema.parse(process.env);
const { db, pool } = createDatabase(config.DATABASE_URL);
try {
  const result = await verifyLedger(db);
  logEvent(result.ok ? "ledger_verify_ok" : "ledger_verify_failed", result, result.ok ? "info" : "error");
  if (!result.ok) process.exitCode = 1;
} catch {
  logEvent("ledger_verify_failed", {}, "error");
  process.exitCode = 1;
} finally {
  await pool.end();
}
