import { eq } from "drizzle-orm";
import express, { type ErrorRequestHandler } from "express";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { createAuthRouter, issueAccessToken, issueRefreshToken, login, revokeRefreshToken, rotateRefreshToken, signup, verifyAccessToken, type AuthDependencies } from "./auth.js";
import { players } from "./db/schema.js";
import { createRateLimiter, getRequestId, ipKey, logEvent, metricsRegistry, playerOrIpKey, requestIdMiddleware, requestLoggerMiddleware, type Database, type RateLimitOptions } from "./infra.js";
import { createLeaderboardRouter, readLeaderboard, syncPlayerLeaderboard, type LeaderboardClient, type LeaderboardDependencies } from "./leaderboard.js";
import { collect, createPlayerRouter, findPlayerState, purchase, type PlayerDependencies } from "./players.js";
import { createWorldEventRouter, markOutboxDispatched, recordBonusIntent, type BonusQueue, type WorldEventDependencies } from "./world-events.js";

export type ReadinessState = { db: boolean; redis: boolean };
export type RateLimitName = "auth" | "player" | "leaderboard" | "admin";
export type RateLimitSettings = { client: Redis; prefix: string; limits?: Partial<Record<RateLimitName, RateLimitOptions>> };
export type CoreDependencies = AuthDependencies & PlayerDependencies & WorldEventDependencies & LeaderboardDependencies & { checkReadiness: () => Promise<ReadinessState> };
export type AppDependencies = CoreDependencies & { rateLimit: RateLimitSettings; refreshMetrics?: () => Promise<void> };
export type AppWiring = { db: Database; pool: Pool; bonusQueue: BonusQueue; leaderboard: LeaderboardClient; jwtSecret: string; refreshTokenTtlSeconds: number };

export function createAppDependencies({ db, pool, bonusQueue, leaderboard, jwtSecret, refreshTokenTtlSeconds }: AppWiring): CoreDependencies {
  return {
    isAdmin: async (playerId) => (await db.select({ role: players.role }).from(players).where(eq(players.id, playerId)).limit(1))[0]?.role === "admin",
    enqueueBonus: async (occurrenceId) => {
      const uuid = occurrenceId.toLowerCase(), normalized = `manual-${uuid}`;
      await recordBonusIntent(db, normalized);
      try {
        const job = await bonusQueue.enqueueJob({ source: "manual", version: 1, occurrenceId: uuid }, normalized);
        await markOutboxDispatched(db, normalized);
        return { jobId: job.id, occurrenceId: normalized, status: "accepted" as const };
      } catch {
        logEvent("bonus_intent_pending_dispatch", { occurrenceId: normalized }, "error");
        return { jobId: undefined, occurrenceId: normalized, status: "accepted" as const };
      }
    },
    getFailedJobs: (limit) => bonusQueue.getFailedJobs(limit),
    signup: async (input) => { const r = await signup(db, input); if (r.ok) await syncPlayerLeaderboard(db, leaderboard, r.player.id, "0.000000"); return r; },
    login: (input) => login(db, input),
    issueAccessToken: (player) => issueAccessToken(player, jwtSecret),
    issueRefreshToken: async (playerId) => ({ refreshToken: (await issueRefreshToken(db, playerId, refreshTokenTtlSeconds)).refreshToken, expiresIn: refreshTokenTtlSeconds }),
    rotateRefreshToken: (token) => rotateRefreshToken(db, token, refreshTokenTtlSeconds),
    revokeRefreshToken: (token) => revokeRefreshToken(db, token),
    verifyAccessToken: (token) => verifyAccessToken(token, jwtSecret),
    purchase: async (playerId, input, key) => { const r = await purchase(db, playerId, input, key); if (r.ok) await syncPlayerLeaderboard(db, leaderboard, playerId, r.lifetimeEarned); return r; },
    collect: async (playerId) => { const r = await collect(db, playerId); if (r.ok) await syncPlayerLeaderboard(db, leaderboard, playerId, r.lifetimeEarned); return r; },
    findPlayerState: (playerId) => findPlayerState(db, playerId),
    readLeaderboard: (playerId, limit) => readLeaderboard(leaderboard, playerId, limit),
    checkReadiness: async () => {
      const [dbOk, redisOk] = await Promise.all([pool.query("SELECT 1").then(() => true).catch(() => false), leaderboard.redis.ping().then((p) => p === "PONG").catch(() => false)]);
      return { db: dbOk, redis: redisOk };
    },
  };
}

export const handleError: ErrorRequestHandler = (error: unknown, req, res, _next) => {
  const errType = typeof error === "object" && error !== null ? (error as { type?: unknown }).type : undefined;
  if (errType === "entity.parse.failed" || errType === "entity.too.large") return void res.status(errType === "entity.too.large" ? 413 : 400).json({ error: "invalid_request_body" });
  const requestId = req.requestId ?? getRequestId();
  console.error(JSON.stringify({ time: new Date().toISOString(), level: "error", event: "http_request_failed", ...(requestId === undefined ? {} : { requestId }), method: req.method, path: req.path }));
  res.status(500).json({ error: "internal_error" });
};

export function createApp(dependencies: AppDependencies) {
  const app = express();
  app.set("trust proxy", 1);
  app.use(requestIdMiddleware, requestLoggerMiddleware, express.json({ limit: "16kb" }));
  const { client, prefix, limits } = dependencies.rateLimit;
  const lim = (name: RateLimitName, windowMs: number, max: number, key: typeof ipKey) => createRateLimiter({ windowMs, max, ...limits?.[name], client, prefix, name, key });

  app.get("/health", (_req, res) => { res.json({ status: "ok" }); });
  app.get("/ready", async (_req, res) => {
    try { const checks = await dependencies.checkReadiness(); res.status(checks.db && checks.redis ? 200 : 503).json({ status: checks.db && checks.redis ? "ready" : "not_ready", checks }); }
    catch { res.status(503).json({ status: "not_ready", checks: { db: false, redis: false } }); }
  });
  app.get("/metrics", async (_req, res) => {
    try { await dependencies.refreshMetrics?.(); } catch { /* best effort */ }
    res.set("Content-Type", metricsRegistry.contentType).status(200).send(await metricsRegistry.metrics());
  });
  app.get("/", (_req, res) => { res.json({ name: "IdleForge", version: "0.1.0" }); });
  app.use("/auth", lim("auth", 15 * 60 * 1000, 100, ipKey), createAuthRouter(dependencies));
  app.use("/player", createPlayerRouter(dependencies, lim("player", 60 * 1000, 300, playerOrIpKey)));
  app.use("/admin/world-events", createWorldEventRouter(dependencies, lim("admin", 60 * 1000, 60, playerOrIpKey)));
  app.use("/leaderboard", createLeaderboardRouter(dependencies, lim("leaderboard", 60 * 1000, 300, playerOrIpKey)));
  app.use(handleError);
  return app;
}
