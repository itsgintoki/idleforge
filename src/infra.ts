import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { Request, RequestHandler } from "express";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";
import * as schema from "./db/schema.js";

export type Database = NodePgDatabase<typeof schema>;
export function createDatabase(connectionString: string) {
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
  return { db: drizzle({ client: pool, schema }), pool };
}

const uuidRe = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
export const isUuid = (s: string): boolean => s.length === 36 && uuidRe.test(s);
const goldRe = /^(0|[1-9]\d{0,23})\.\d{6}$/;
export const isValidGold = (value: string): boolean => goldRe.test(value);

export const scriptSha = (s: string): string => createHash("sha1").update(s).digest("hex");
export async function evalScript(redis: Redis, sha: string, script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> {
  try { return await redis.evalsha(sha, numKeys, ...args); }
  catch (err) { if (err instanceof Error && err.message.includes("NOSCRIPT")) return redis.eval(script, numKeys, ...args); throw err; }
}

export const metricsRegistry = new Registry();
collectDefaultMetrics({ register: metricsRegistry });
const registers = [metricsRegistry];
const httpBuckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];
const jobBuckets = [0.01, 0.05, 0.1, 0.5, 1, 2.5, 5, 10, 30];

export const httpRequestDuration = new Histogram({ name: "http_request_duration_seconds", help: "Duration of HTTP requests in seconds.", labelNames: ["method", "route", "status"] as const, buckets: httpBuckets, registers });
export const httpRequestsTotal = new Counter({ name: "http_requests_total", help: "Total number of HTTP requests.", labelNames: ["method", "route", "status"] as const, registers });
export const rateLimitDegradedTotal = new Counter({ name: "rate_limit_degraded_total", help: "Rate limit checks that failed open because Redis was unavailable.", labelNames: ["name"] as const, registers });
export const outboxPendingJobs = new Gauge({ name: "outbox_pending_jobs", help: "World-event intents waiting to be dispatched or completed.", registers });
export const worldEventApplyDuration = new Histogram({ name: "world_event_apply_duration_seconds", help: "Time to apply a world-event occurrence.", labelNames: ["outcome"] as const, buckets: jobBuckets, registers });
export const worldEventRecipientsTotal = new Counter({ name: "world_event_recipients_total", help: "Players rewarded by world events.", registers });
export const leaderboardRefreshDuration = new Histogram({ name: "leaderboard_refresh_duration_seconds", help: "Time to rebuild the leaderboard projection.", labelNames: ["outcome"] as const, buckets: jobBuckets, registers });
export const leaderboardLastSuccess = new Gauge({ name: "leaderboard_last_success_timestamp_seconds", help: "Unix timestamp of the last successful leaderboard reconciliation.", registers });
export const dbPoolConnections = new Gauge({ name: "db_pool_connections", help: "PostgreSQL pool connections by state.", labelNames: ["state"] as const, registers });
export const bullmqJobs = new Gauge({ name: "bullmq_jobs", help: "BullMQ jobs by state.", labelNames: ["state"] as const, registers });

export function setPoolMetrics(pool: Pool): void {
  dbPoolConnections.set({ state: "total" }, pool.totalCount);
  dbPoolConnections.set({ state: "idle" }, pool.idleCount);
  dbPoolConnections.set({ state: "waiting" }, pool.waitingCount);
}
export async function setQueueMetrics(queue: { getJobCounts: () => Promise<Record<string, number>> }): Promise<void> {
  for (const [state, count] of Object.entries(await queue.getJobCounts())) if (typeof count === "number") bullmqJobs.set({ state }, count);
}

const requestContext = new AsyncLocalStorage<{ requestId: string }>();
export const getRequestId = (): string | undefined => requestContext.getStore()?.requestId;
declare module "express-serve-static-core" { interface Request { requestId?: string; } }

export function logEvent(event: string, fields: Record<string, unknown> = {}, level: "info" | "error" = "info", requestId = getRequestId()): void {
  console.log(JSON.stringify({ time: new Date().toISOString(), level, event, ...(requestId === undefined ? {} : { requestId }), ...fields }));
}

export const requestIdMiddleware: RequestHandler = (req, res, next) => {
  const incoming = req.get("X-Request-ID");
  const requestId = incoming !== undefined && incoming.length >= 1 && incoming.length <= 128 ? incoming : randomUUID();
  req.requestId = requestId;
  res.set("X-Request-ID", requestId);
  requestContext.run({ requestId }, next);
};
export const requestLoggerMiddleware: RequestHandler = (req, res, next) => {
  const startedAt = Date.now();
  res.on("finish", () => {
    const durationMs = Date.now() - startedAt;
    const labels = { method: req.method, route: req.route === undefined ? "unmatched" : `${req.baseUrl}${String(req.route.path)}`, status: String(res.statusCode) };
    httpRequestDuration.observe(labels, durationMs / 1000);
    httpRequestsTotal.inc(labels);
    logEvent("http_request", { method: req.method, path: req.path, status: res.statusCode, durationMs }, "info", req.requestId ?? getRequestId());
  });
  next();
};

export type RateLimitOptions = { windowMs: number; max: number };
const fixedWindowScript = `local c=redis.call('INCR',KEYS[1]);if c==1 then redis.call('PEXPIRE',KEYS[1],ARGV[1]) end;return {c,redis.call('PTTL',KEYS[1])}`;
const fixedWindowSha = scriptSha(fixedWindowScript);

export function createRateLimitClient(redisUrl: string): Redis {
  const client = new Redis(redisUrl, { maxRetriesPerRequest: 1, enableOfflineQueue: false, connectTimeout: 2000, commandTimeout: 500 });
  client.on("error", () => logEvent("rate_limit_redis_error"));
  return client;
}

export function createRateLimiter(
  { client, prefix, name, windowMs, max, key }: RateLimitOptions & { client: Redis; prefix: string; name: string; key: (req: Request) => string },
): RequestHandler {
  const keyPrefix = `${prefix}:ratelimit:${name}:`, windowArg = String(windowMs);
  let lastDegradedLog = 0;
  return (req, res, next) => {
    const k = keyPrefix + key(req);
    client.evalsha(fixedWindowSha, 1, k, windowArg)
      .catch((err) => err instanceof Error && err.message.includes("NOSCRIPT") ? client.eval(fixedWindowScript, 1, k, windowArg) : Promise.reject(err))
      .then((raw) => {
        const [count = 0, ttl = 0] = raw as [number | string, number | string];
        if (Number(count) > max) return void res.set("Retry-After", String(Math.max(1, Math.ceil(Number(ttl) / 1000)))).status(429).json({ error: "rate_limited" });
        next();
      })
      .catch(() => {
        rateLimitDegradedTotal.inc({ name });
        const now = Date.now();
        if (now - lastDegradedLog > 10_000) { lastDegradedLog = now; logEvent("rate_limit_degraded", { name }, "error"); }
        next();
      });
  };
}
export const ipKey = (req: Request): string => req.ip ?? "unknown";
export const playerOrIpKey = (req: Request): string => req.auth?.sub ?? req.ip ?? "unknown";

export function startHealthServer(options: {
  port: number; pool: Pool; checkReady: () => Promise<{ db: boolean; redis: boolean }>; isHealthy?: () => boolean;
}): { server: Server; ready: Promise<void>; close: () => Promise<void> } {
  const reply = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const server = createServer((req, res) => {
    void (async () => {
      if (req.method === "GET" && req.url === "/healthz") { const ok = options.isHealthy?.() ?? true; return reply(res, ok ? 200 : 503, { status: ok ? "ok" : "shutting_down" }); }
      if (req.method === "GET" && req.url === "/ready") {
        const checks = await options.checkReady().catch(() => ({ db: false, redis: false }));
        return reply(res, checks.db && checks.redis ? 200 : 503, { status: checks.db && checks.redis ? "ready" : "not_ready", checks });
      }
      if (req.method === "GET" && req.url === "/metrics") { setPoolMetrics(options.pool); res.writeHead(200, { "content-type": metricsRegistry.contentType }); return void res.end(await metricsRegistry.metrics()); }
      reply(res, 404, { error: "not_found" });
    })().catch(() => reply(res, 500, { error: "internal_error" }));
  });
  return { server, ready: new Promise((r) => server.listen(options.port, "0.0.0.0", r)), close: () => new Promise((r) => server.close(() => r())) };
}
