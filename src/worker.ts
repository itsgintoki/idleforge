import { z } from "zod";
import { workerEnvSchema } from "./config.js";
import { createDatabase, leaderboardLastSuccess, leaderboardRefreshDuration, logEvent, startHealthServer } from "./infra.js";
import { createLeaderboardClient, leaderboardRefreshMs, reconcileLeaderboard } from "./leaderboard.js";
import { runRetention } from "./maintenance.js";
import { applyScheduledHour, createBonusQueue, createBonusWorker, drainOutbox, scheduledHourStart } from "./world-events.js";

const config = workerEnvSchema.parse(process.env);
const { db, pool } = createDatabase(config.DATABASE_URL);
const leaderboard = createLeaderboardClient(config.REDIS_URL, config.QUEUE_PREFIX);
const outboxQueue = createBonusQueue(config.REDIS_URL, config.QUEUE_PREFIX);
let closing = false, refreshRequested = false, activeRefresh: Promise<void> | null = null;
let appliedHour: string | undefined, supervisorPromise: Promise<void> | undefined, retentionPromise: Promise<void> | undefined;

function refreshLeaderboard(): Promise<void> {
  if (closing) return Promise.resolve();
  refreshRequested = true;
  if (!activeRefresh) {
    activeRefresh = (async () => {
      do {
        refreshRequested = false;
        const startedAt = Date.now();
        let outcome = "failed";
        try { if ((await reconcileLeaderboard(db, leaderboard)).ok) { outcome = "completed"; leaderboardLastSuccess.set(Date.now() / 1000); } }
        finally { leaderboardRefreshDuration.observe({ outcome }, (Date.now() - startedAt) / 1000); }
      } while (refreshRequested && !closing);
    })().catch(() => logEvent("leaderboard_refresh_failed")).finally(() => { activeRefresh = null; if (refreshRequested && !closing) void refreshLeaderboard(); });
  }
  return activeRefresh;
}

const bonusWorker = createBonusWorker(db, config.REDIS_URL, config.QUEUE_PREFIX, refreshLeaderboard, config.BONUS_BATCH_SIZE);
const refreshTimer = setInterval(() => { void refreshLeaderboard(); }, leaderboardRefreshMs);
leaderboard.redis.on("ready", () => { void refreshLeaderboard(); });
void refreshLeaderboard();

function runSupervisor(): void {
  if (closing || supervisorPromise) return;
  supervisorPromise = (async () => {
    await drainOutbox(db, outboxQueue);
    const now = new Date(), hour = scheduledHourStart(now).toISOString();
    if (appliedHour === hour) return;
    try {
      const result = await applyScheduledHour(db, now, config.BONUS_BATCH_SIZE);
      appliedHour = hour;
      logEvent(result.replayed ? "scheduled_bonus_replayed" : "scheduled_bonus_applied", { occurrenceId: result.occurrenceId, playersRewarded: result.playersRewarded });
      await refreshLeaderboard();
    } catch { logEvent("scheduled_bonus_failed", {}, "error"); }
  })().catch(() => logEvent("world_event_supervisor_failed", {}, "error")).finally(() => { supervisorPromise = undefined; });
}
const supervisorTimer = setInterval(runSupervisor, 30_000);
runSupervisor();

function runRetentionOnce(): void {
  if (closing || retentionPromise) return;
  retentionPromise = runRetention(pool, { purchaseCommandRetentionDays: config.PURCHASE_COMMAND_RETENTION_DAYS, staleReservationHours: config.WORLD_EVENT_STALE_RESERVATION_HOURS })
    .then((result) => logEvent("retention_finished", result)).catch(() => logEvent("retention_failed", {}, "error")).finally(() => { retentionPromise = undefined; });
}
const retentionTimer = setInterval(runRetentionOnce, 60 * 60 * 1000);
const retentionInitialTimer = setTimeout(runRetentionOnce, 60_000);

const healthPort = z.coerce.number().int().min(1).max(65535).parse(process.env.PORT ?? config.METRICS_PORT);
const health = startHealthServer({
  port: healthPort, pool, isHealthy: () => !closing,
  checkReady: async () => {
    const [dbOk, redisOk] = await Promise.all([pool.query("SELECT 1").then(() => true).catch(() => false), leaderboard.redis.ping().then((p) => p === "PONG").catch(() => false)]);
    return { db: dbOk, redis: redisOk };
  },
});
health.server.on("error", () => logEvent("worker_health_server_error", {}, "error"));
logEvent("worker_health_listening", { port: healthPort });
pool.on("error", () => logEvent("worker_database_connection_error"));
bonusWorker.worker.on("ready", () => logEvent("worker_ready"));

async function shutdown() {
  if (closing) return;
  closing = true;
  clearInterval(refreshTimer); clearInterval(supervisorTimer); clearInterval(retentionTimer); clearTimeout(retentionInitialTimer);
  try {
    try { await bonusWorker.close(); } finally {
      try { await Promise.all([supervisorPromise, retentionPromise, activeRefresh]); } finally {
        leaderboard.redis.disconnect();
        await health.close().catch(() => undefined);
        await Promise.all([pool.end(), outboxQueue.close()]);
      }
    }
    logEvent("worker_stopped");
  } catch { logEvent("worker_shutdown_failed", {}, "error"); process.exitCode = 1; }
}
process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });
