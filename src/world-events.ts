import { createHash } from "node:crypto";
import { Queue, UnrecoverableError, Worker, type Job, type JobsOptions } from "bullmq";
import { and, eq, gte, isNull, lt, ne, or, sql } from "drizzle-orm";
import { Router, type RequestHandler } from "express";
import { Redis } from "ioredis";
import { z } from "zod";
import { createAuthentication, type VerifyAccessToken } from "./auth.js";
import { eventOutbox, worldEvents } from "./db/schema.js";
import { isUuid, logEvent, outboxPendingJobs, worldEventApplyDuration, worldEventRecipientsTotal, type Database } from "./infra.js";

export const worldEventQueueName = "world-events";
export const goldBonusJobName = "global-gold-bonus-v1";
export const goldBonusSchedulerId = "hourly-gold-bonus-v1";
export const goldBonusCron = "0 * * * *";
export const goldBonusAmount = "100.000000";

export const manualBonusSchema = z.strictObject({ occurrenceId: z.uuid() });
export const bonusJobSchema = z.discriminatedUnion("source", [
  manualBonusSchema.extend({ source: z.literal("manual"), version: z.literal(1) }),
  z.strictObject({ source: z.literal("scheduled"), version: z.literal(1), schedulerId: z.literal(goldBonusSchedulerId) }),
]);
export type BonusJobData = z.infer<typeof bonusJobSchema>;
const occurrenceIdRe = /^(manual-[0-9a-f-]{36}|scheduled-[0-9a-f]{64})$/;
export const occurrenceIdSchema = z.string().regex(occurrenceIdRe);
export type BonusResult = { occurrenceId: string; bonus: typeof goldBonusAmount; playersRewarded: number; appliedAt: Date; replayed: boolean };

export const scheduledHourStart = (at: Date): Date => new Date(Math.floor(at.getTime() / 3_600_000) * 3_600_000);
let cachedHourMs = -1;
let cachedScheduledId = "";
export function scheduledOccurrenceId(at: Date): string {
  const hourMs = Math.floor(at.getTime() / 3_600_000) * 3_600_000;
  if (hourMs !== cachedHourMs) {
    cachedHourMs = hourMs;
    cachedScheduledId = `scheduled-${createHash("sha256").update(`${goldBonusSchedulerId}:${new Date(hourMs).toISOString()}`).digest("hex")}`;
  }
  return cachedScheduledId;
}
export const occurrenceForJob = (data: BonusJobData, at: Date = new Date()): string =>
  data.source === "manual" ? `manual-${data.occurrenceId.toLowerCase()}` : scheduledOccurrenceId(at);

type WorldEventRow = typeof worldEvents.$inferSelect;
const toBonusResult = (row: WorldEventRow, replayed: boolean): BonusResult => {
  if (row.appliedAt === null || row.bonus !== goldBonusAmount) throw new Error("Invalid world event row");
  return { occurrenceId: row.occurrenceId, bonus: goldBonusAmount, playersRewarded: row.playersRewarded, appliedAt: row.appliedAt, replayed };
};

export async function applyGoldBonus(
  db: Database, occurrenceId: string, options: { hourStart?: Date; batchSize?: number } = {},
): Promise<BonusResult> {
  if (!occurrenceIdRe.test(occurrenceId)) throw new TypeError("Invalid occurrenceId");
  const { hourStart, batchSize = 1000 } = options;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 10_000) throw new RangeError("Invalid batchSize");
  if (occurrenceId.startsWith("scheduled-") && hourStart === undefined) throw new TypeError("Scheduled occurrences require hourStart");

  const reservation = await db.transaction(async (tx): Promise<{ done: true; row: WorldEventRow } | { done: false }> => {
    if (hourStart !== undefined) {
      const prevHourId = scheduledOccurrenceId(new Date(hourStart.getTime() - 3_600_000));
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`idleforge:world-event-hour:${hourStart.toISOString()}`})::bigint)`);
      const [already] = await tx.select().from(worldEvents).where(and(
        gte(worldEvents.appliedAt, hourStart), lt(worldEvents.appliedAt, new Date(hourStart.getTime() + 3_600_000)),
        sql`${worldEvents.occurrenceId} LIKE 'scheduled-%'`, ne(worldEvents.occurrenceId, prevHourId),
      )).limit(1);
      if (already) return { done: true, row: already };
    }
    const [ins] = await tx.insert(worldEvents).values({ occurrenceId, bonus: goldBonusAmount }).onConflictDoNothing({ target: worldEvents.occurrenceId }).returning();
    if (ins) return { done: false };
    const [existing] = await tx.select().from(worldEvents).where(eq(worldEvents.occurrenceId, occurrenceId));
    if (!existing) throw new Error("World event reservation disappeared");
    return existing.appliedAt === null ? { done: false } : { done: true, row: existing };
  });
  if (reservation.done) return toBonusResult(reservation.row, true);

  for (;;) {
    const next = await db.transaction(async (tx) => {
      const [row] = await tx.select().from(worldEvents).where(eq(worldEvents.occurrenceId, occurrenceId)).for("update");
      if (!row) throw new Error("World event reservation disappeared");
      if (row.appliedAt !== null) return { done: true as const, row, replayed: true };
      const cursor = row.lastPlayerId;
      const updated = await tx.execute(sql`
        WITH batch AS MATERIALIZED (
          SELECT player_id FROM player_resources WHERE ${cursor === null ? sql`TRUE` : sql`player_id > ${cursor}::uuid`}
          ORDER BY player_id LIMIT ${batchSize} FOR UPDATE
        ), updated AS (
          UPDATE player_resources AS r SET gold = r.gold + ${goldBonusAmount}::numeric, lifetime_gold_earned = r.lifetime_gold_earned + ${goldBonusAmount}::numeric
          FROM batch WHERE r.player_id = batch.player_id RETURNING r.player_id
        ), inserted AS (
          INSERT INTO ledger_entries (player_id, amount, kind, reference_id)
          SELECT player_id, ${goldBonusAmount}::numeric, 'bonus', ${occurrenceId} FROM updated
        )
        SELECT count(*)::int AS count, max(player_id::text) AS "maxId" FROM updated
      `);
      const summary = updated.rows[0] as { count: number; maxId: string | null } | undefined;
      const count = summary?.count ?? 0;
      const complete = count < batchSize;
      const [updatedRow] = await tx.update(worldEvents).set({
        lastPlayerId: summary?.maxId ?? row.lastPlayerId,
        playersRewarded: row.playersRewarded + count,
        ...(complete ? { appliedAt: sql`clock_timestamp()` } : {}),
      }).where(eq(worldEvents.occurrenceId, occurrenceId)).returning();
      if (!updatedRow) throw new Error("World event reservation disappeared");
      return complete ? { done: true as const, row: updatedRow, replayed: false } : { done: false as const };
    });
    if (next.done) return toBonusResult(next.row, next.replayed);
  }
}

export async function recordBonusIntent(db: Database, occurrenceId: string): Promise<{ created: boolean }> {
  if (!occurrenceIdRe.test(occurrenceId) || !occurrenceId.startsWith("manual-")) throw new TypeError("Only manual bonuses use the outbox");
  const payload: BonusJobData = { source: "manual", version: 1, occurrenceId: occurrenceId.slice(7) };
  const [inserted] = await db.insert(eventOutbox).values({ occurrenceId, kind: "world_event_gold_bonus", payload })
    .onConflictDoNothing({ target: eventOutbox.occurrenceId }).returning({ id: eventOutbox.id });
  return { created: inserted !== undefined };
}

export const markOutboxDispatched = (db: Database, occurrenceId: string) =>
  db.update(eventOutbox).set({ dispatchedAt: sql`clock_timestamp()`, dispatchAttempts: sql`${eventOutbox.dispatchAttempts} + 1`, lastError: null })
    .where(eq(eventOutbox.occurrenceId, occurrenceId));

export async function drainOutbox(db: Database, queue: BonusQueue, limit = 100) {
  const candidates = await db.select({ occurrenceId: eventOutbox.occurrenceId, payload: eventOutbox.payload })
    .from(eventOutbox).where(and(
      isNull(eventOutbox.completedAt),
      or(isNull(eventOutbox.dispatchedAt), lt(eventOutbox.dispatchedAt, sql`clock_timestamp() - interval '5 minutes'`)),
      sql`NOT EXISTS (SELECT 1 FROM world_events AS e WHERE e.occurrence_id = ${eventOutbox.occurrenceId} AND e.applied_at IS NOT NULL)`,
    )).orderBy(eventOutbox.createdAt).limit(Math.min(Math.max(limit, 1), 1000));
  const fail = (id: string, reason: string) => db.update(eventOutbox)
    .set({ dispatchAttempts: sql`${eventOutbox.dispatchAttempts} + 1`, lastError: reason }).where(eq(eventOutbox.occurrenceId, id));
  let dispatched = 0;
  for (const c of candidates) {
    const data = bonusJobSchema.safeParse(c.payload);
    if (!data.success) { await fail(c.occurrenceId, "invalid_payload"); continue; }
    try { await queue.enqueueJob(data.data, c.occurrenceId); await markOutboxDispatched(db, c.occurrenceId); dispatched += 1; }
    catch { await fail(c.occurrenceId, "queue_unavailable"); logEvent("outbox_dispatch_failed", { occurrenceId: c.occurrenceId }, "error"); }
  }
  await db.execute(sql`UPDATE event_outbox AS o SET completed_at = clock_timestamp() WHERE o.completed_at IS NULL AND EXISTS (SELECT 1 FROM world_events AS e WHERE e.occurrence_id = o.occurrence_id AND e.applied_at IS NOT NULL)`);
  const cnt = await db.execute(sql`SELECT count(*)::int AS count FROM event_outbox WHERE completed_at IS NULL`);
  outboxPendingJobs.set(Number((cnt.rows[0] as { count: number } | undefined)?.count ?? 0));
  return { candidates: candidates.length, dispatched };
}

export const applyScheduledHour = (db: Database, at: Date = new Date(), batchSize?: number) =>
  applyGoldBonus(db, scheduledOccurrenceId(at), { hourStart: scheduledHourStart(at), ...(batchSize === undefined ? {} : { batchSize }) });

export const bonusJobOptions: JobsOptions = { attempts: 5, backoff: { type: "exponential", delay: 1000 }, removeOnComplete: { count: 1000 }, removeOnFail: false };

export function createBonusQueue(redisUrl: string, prefix: string) {
  const connection = new Redis(redisUrl, { maxRetriesPerRequest: 1, enableOfflineQueue: false, connectTimeout: 5000, commandTimeout: 5000 });
  connection.on("error", () => logEvent("redis_producer_error"));
  const queue = new Queue<BonusJobData>(worldEventQueueName, { connection, prefix, defaultJobOptions: bonusJobOptions });
  queue.on("error", () => logEvent("bonus_queue_error"));
  return {
    queue,
    async enqueueJob(data: BonusJobData, jobId: string) {
      if (connection.status !== "ready") throw new Error("Bonus queue unavailable");
      return queue.add(goldBonusJobName, data, { jobId });
    },
    async waitUntilReady() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([queue.waitUntilReady(), new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("Bonus queue unavailable")), 5000); })]);
      } finally { clearTimeout(timer); }
    },
    async getFailedJobs(limit: number) {
      const jobs = await queue.getFailed(0, Math.min(Math.max(limit, 1), 100) - 1);
      return jobs.map((j) => ({ jobId: j.id ?? "unknown", attemptsMade: j.attemptsMade, failedReason: String(j.failedReason ?? "unknown").slice(0, 500), finishedOn: j.finishedOn ?? null }));
    },
    async close() { connection.disconnect(); await queue.close(); },
  };
}
export type BonusQueue = ReturnType<typeof createBonusQueue>;

export async function registerBonusSchedule(queue: Queue<BonusJobData>): Promise<void> {
  await queue.upsertJobScheduler(goldBonusSchedulerId, { pattern: goldBonusCron, tz: "UTC" }, {
    name: goldBonusJobName, data: { source: "scheduled", version: 1, schedulerId: goldBonusSchedulerId }, opts: bonusJobOptions,
  });
  logEvent("bonus_schedule_registered", { schedulerId: goldBonusSchedulerId, pattern: goldBonusCron, timezone: "UTC" });
}

export function createBonusWorker(db: Database, redisUrl: string, prefix: string, afterBonus?: () => Promise<void>, batchSize = 1000) {
  const connection = new Redis(redisUrl, { maxRetriesPerRequest: null, connectTimeout: 5000 });
  connection.on("error", () => logEvent("redis_worker_error"));
  const worker = new Worker<unknown>(worldEventQueueName, async (job: Job<unknown>): Promise<BonusResult> => {
    const data = bonusJobSchema.safeParse(job.data);
    if (job.name !== goldBonusJobName || !data.success || typeof job.id !== "string" || job.id.length < 1 || job.id.length > 256) {
      throw new UnrecoverableError("Invalid world-event job");
    }
    const at = new Date();
    const hourStart = data.data.source === "scheduled" ? scheduledHourStart(at) : undefined;
    const occurrenceId = occurrenceForJob(data.data, at);
    const ctx = { jobId: job.id, attempt: job.attemptsMade + 1, occurrenceId, ...(hourStart ? { hourStart } : {}) };
    logEvent("bonus_started", ctx);
    const startedAt = Date.now();
    let outcome = "failed";
    try {
      const result = await applyGoldBonus(db, occurrenceId, hourStart ? { hourStart, batchSize } : { batchSize });
      outcome = result.replayed ? "replayed" : "applied";
      worldEventRecipientsTotal.inc(result.playersRewarded);
      await db.update(eventOutbox).set({ completedAt: sql`clock_timestamp()` })
        .where(and(eq(eventOutbox.occurrenceId, occurrenceId), isNull(eventOutbox.completedAt)))
        .catch(() => logEvent("outbox_completion_failed", ctx));
      await afterBonus?.().catch(() => logEvent("bonus_leaderboard_refresh_failed", ctx));
      logEvent(result.replayed ? "bonus_replayed" : "bonus_applied", { ...ctx, playersRewarded: result.playersRewarded });
      return result;
    } catch { logEvent("bonus_application_failed", ctx); throw new Error("World bonus application failed"); }
    finally { worldEventApplyDuration.observe({ outcome }, (Date.now() - startedAt) / 1000); }
  }, { connection, prefix, concurrency: 1 });
  worker.on("failed", (job, err) => logEvent("bonus_job_failed", { jobId: job?.id, attempt: job?.attemptsMade, reason: err instanceof UnrecoverableError ? "invalid_job" : "application_failed" }));
  worker.on("error", () => logEvent("bonus_worker_error"));
  return { worker, async close() { try { await worker.close(); } finally { connection.disconnect(); } } };
}

export type WorldEventDependencies = {
  verifyAccessToken: VerifyAccessToken;
  isAdmin: (playerId: string) => Promise<boolean>;
  enqueueBonus: (occurrenceId: string) => Promise<{ jobId: string | undefined; occurrenceId: string; status: "accepted" }>;
  getFailedJobs: (limit: number) => Promise<readonly { jobId: string; attemptsMade: number; failedReason: string; finishedOn: number | null }[]>;
};

export function createWorldEventRouter(deps: WorldEventDependencies, rateLimiter: RequestHandler) {
  const router = Router();
  router.use(createAuthentication(deps.verifyAccessToken), rateLimiter, async (req, res, next) => {
    if (!req.auth || !(await deps.isAdmin(req.auth.sub))) return void res.status(403).json({ error: "forbidden" });
    next();
  });
  router.post("/gold-bonus", async (req, res) => {
    const b: unknown = req.body;
    const occ = typeof b === "object" && b !== null && !Array.isArray(b) && Object.keys(b).length === 1 ? (b as { occurrenceId?: unknown }).occurrenceId : undefined;
    if (typeof occ !== "string" || !isUuid(occ)) return void res.status(400).json({ error: "invalid_input" });
    const queued = await deps.enqueueBonus(occ);
    logEvent("bonus_enqueued", { ...queued, playerId: req.auth?.sub });
    res.set("Cache-Control", "no-store").status(202).json(queued);
  });
  router.get("/jobs/failed", async (req, res) => {
    const q = req.query as Record<string, unknown>;
    const keys = Object.keys(q);
    const limit = keys.length === 0 ? 20 : keys.length === 1 && keys[0] === "limit" && typeof q.limit === "string" && /^\d+$/.test(q.limit) ? Number(q.limit) : -1;
    if (limit < 1 || limit > 100) return void res.status(400).json({ error: "invalid_input" });
    try { res.set("Cache-Control", "no-store").status(200).json({ jobs: await deps.getFailedJobs(limit) }); }
    catch { res.status(503).json({ error: "queue_unavailable" }); }
  });
  return router;
}
