import { createApp, createAppDependencies } from "./app.js";
import { envSchema } from "./config.js";
import { createDatabase, createRateLimitClient, logEvent, setPoolMetrics, setQueueMetrics } from "./infra.js";
import { createLeaderboardClient } from "./leaderboard.js";
import { createBonusQueue } from "./world-events.js";

const config = envSchema.parse(process.env);
const { db, pool } = createDatabase(config.DATABASE_URL);
const bonusQueue = createBonusQueue(config.REDIS_URL, config.QUEUE_PREFIX);
const leaderboard = createLeaderboardClient(config.REDIS_URL, config.QUEUE_PREFIX);
const rateLimitRedis = createRateLimitClient(config.REDIS_URL);

const app = createApp({
  ...createAppDependencies({
    db, pool, bonusQueue, leaderboard, jwtSecret: config.JWT_SECRET,
    refreshTokenTtlSeconds: config.REFRESH_TOKEN_TTL_DAYS * 86_400,
  }),
  rateLimit: { client: rateLimitRedis, prefix: config.QUEUE_PREFIX },
  refreshMetrics: async () => { setPoolMetrics(pool); await setQueueMetrics(bonusQueue.queue); },
});

pool.on("error", () => logEvent("database_pool_error", {}, "error"));
const server = app.listen(config.PORT, () => logEvent("api_listening", { port: config.PORT }));

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  logEvent("api_shutdown_started");
  server.close(() => {
    leaderboard.redis.disconnect();
    rateLimitRedis.disconnect();
    void Promise.all([pool.end(), bonusQueue.close()])
      .then(() => logEvent("api_stopped"))
      .catch(() => { logEvent("api_shutdown_failed", {}, "error"); process.exitCode = 1; });
  });
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
