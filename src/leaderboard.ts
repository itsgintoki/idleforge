import { randomUUID } from "node:crypto";
import { eq, gt } from "drizzle-orm";
import { Router, type RequestHandler } from "express";
import { Redis } from "ioredis";
import { createAuthentication, type VerifyAccessToken } from "./auth.js";
import { playerResources } from "./db/schema.js";
import { evalScript, isUuid, isValidGold, logEvent, scriptSha, type Database } from "./infra.js";

export const leaderboardRefreshMs = 60_000;
export const leaderboardMaxAgeMs = 90_000;
export const leaderboardSnapshotBatchSize = 1000;
export const leaderboardPublishBatchSize = 500;
export type LeaderboardClient = { redis: Redis; key: string; exactKey: string; readyKey: string };
export type LeaderboardEntry = { rank: number; playerId: string; lifetimeGoldEarned: string };
export type LeaderboardPage = { entries: LeaderboardEntry[]; me: LeaderboardEntry | null; lastReconciledAt: string };

export function toLeaderboardScore(lifetimeGoldEarned: string): number {
  if (!isValidGold(lifetimeGoldEarned)) throw new TypeError('Invalid format: lifetimeGoldEarned must be 1-24 digits followed by "." and exactly 6 digits.');
  return Number(lifetimeGoldEarned);
}
export function createLeaderboardClient(redisUrl: string, prefix: string): LeaderboardClient {
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 1, enableOfflineQueue: false, connectTimeout: 2000, commandTimeout: 2000 });
  redis.on("error", () => logEvent("leaderboard_redis_error"));
  const key = `${prefix}:leaderboard:lifetime-gold`;
  return { redis, key, exactKey: `${key}:exact`, readyKey: `${key}:ready` };
}
function checkedResults(results: [Error | null, unknown][] | null): unknown[] {
  if (!results || results.some(([err]) => err !== null)) throw new Error("Leaderboard Redis transaction failed");
  return results.map(([, val]) => val);
}

const writeScoreScript = `local ex=redis.call('HGET',KEYS[2],ARGV[1]);if ex then local ei,ef=string.match(ex,'^0*(%d+)%.(%d+)$');local ii,ifrac=string.match(ARGV[2],'^0*(%d+)%.(%d+)$');if not ei or not ii then return redis.error_reply('Invalid exact score format') end;if #ii<#ei or (#ii==#ei and (ii<ei or (ii==ei and ifrac<=ef))) then return 0 end end;redis.call('HSET',KEYS[2],ARGV[1],ARGV[2]);redis.call('ZADD',KEYS[1],ARGV[3],ARGV[1]);return 1`;
const writeScoreSha = scriptSha(writeScoreScript);

export async function writeLeaderboardScore(store: LeaderboardClient, playerId: string, lifetimeGoldEarned: string): Promise<boolean> {
  const score = toLeaderboardScore(lifetimeGoldEarned);
  const res = await evalScript(store.redis, writeScoreSha, writeScoreScript, 2, store.key, store.exactKey, playerId, lifetimeGoldEarned, String(score));
  if (res !== 0 && res !== 1) throw new Error("Unexpected writeLeaderboardScore result");
  return res === 1;
}

export async function readLeaderboard(store: LeaderboardClient, playerId: string, limit: number): Promise<LeaderboardPage> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RangeError("Invalid leaderboard limit");
  const [rawMeta, pairs, ownRank, ownScore, card, exactCard] = checkedResults(await store.redis.multi()
    .get(store.readyKey).zrange(store.key, 0, String(limit - 1), "REV", "WITHSCORES")
    .zrevrank(store.key, playerId).zscore(store.key, playerId).zcard(store.key).hlen(store.exactKey).exec()
  ) as [string | null, string[], number | null, string | null, number, number];
  if (typeof rawMeta !== "string" || !Array.isArray(pairs) || typeof card !== "number" || typeof exactCard !== "number") throw new Error("Leaderboard has no complete snapshot");
  const meta = JSON.parse(rawMeta) as { startedAtMs?: unknown; playerCount?: unknown };
  if (typeof meta?.startedAtMs !== "number" || !Number.isInteger(meta.startedAtMs) || meta.startedAtMs < 0
    || typeof meta?.playerCount !== "number" || !Number.isInteger(meta.playerCount) || meta.playerCount < 0) throw new Error("Invalid leaderboard metadata");
  const age = Date.now() - meta.startedAtMs;
  if (age < 0 || age >= leaderboardMaxAgeMs || card < meta.playerCount || exactCard < meta.playerCount) throw new Error("Leaderboard snapshot is stale or incomplete");
  if (pairs.length !== Math.min(limit, card) * 2) throw new Error("Invalid leaderboard page");
  if ((ownRank === null) !== (ownScore === null) || (ownRank !== null && (typeof ownRank !== "number" || ownRank < 0 || ownRank >= card))) throw new Error("Invalid leaderboard rank");

  const count = pairs.length >> 1;
  const members: string[] = new Array(count);
  let selfIdx = -1;
  for (let i = 0; i < count; i++) {
    const id = pairs[i * 2];
    if (typeof id !== "string" || !isUuid(id)) throw new Error("Invalid leaderboard member");
    members[i] = id;
    if (id === playerId) selfIdx = i;
  }
  const fields = ownRank !== null && selfIdx === -1 ? [...members, playerId] : members;
  const exactValues = fields.length === 0 ? [] : await store.redis.hmget(store.exactKey, ...fields);
  const entries: LeaderboardEntry[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const exact = exactValues[i], rawScore = pairs[i * 2 + 1];
    if (typeof exact !== "string" || typeof rawScore !== "string" || toLeaderboardScore(exact) !== Number(rawScore)) throw new Error("Leaderboard score and exact value disagree");
    entries[i] = { rank: i + 1, playerId: members[i]!, lifetimeGoldEarned: exact };
  }
  let me: LeaderboardEntry | null = null;
  if (ownRank !== null && ownScore !== null) {
    if (selfIdx !== -1) me = entries[selfIdx]!;
    else {
      const exact = exactValues[count];
      if (typeof exact !== "string" || toLeaderboardScore(exact) !== Number(ownScore)) throw new Error("Leaderboard score and exact value disagree");
      me = { rank: ownRank + 1, playerId, lifetimeGoldEarned: exact };
    }
  }
  return { entries, me, lastReconciledAt: new Date(meta.startedAtMs).toISOString() };
}

const publishSnapshotScript = `local sa=tonumber(ARGV[1]);local dl=tonumber(ARGV[2]);local c=tonumber(ARGV[3]);local clk=redis.call('TIME');local now=tonumber(clk[1])*1000+math.floor(tonumber(clk[2])/1000);if sa>now or dl<=now then return redis.error_reply('Leaderboard snapshot expired or has a future timestamp') end;if redis.call('TYPE',KEYS[5]).ok=='string' then local ok,p=pcall(cjson.decode,redis.call('GET',KEYS[5]));if ok and type(p)=='table' and type(p.startedAtMs)=='number' and p.startedAtMs<=now and p.startedAtMs>sa then return 0 end end;if c>0 then if redis.call('TYPE',KEYS[1]).ok~='zset' or redis.call('ZCARD',KEYS[1])~=c then return redis.error_reply('Leaderboard staging set is incomplete') end;if redis.call('TYPE',KEYS[3]).ok~='hash' or redis.call('HLEN',KEYS[3])~=c then return redis.error_reply('Leaderboard staging hash is incomplete') end end;redis.call('DEL',KEYS[5]);if c==0 then redis.call('DEL',KEYS[2],KEYS[4]) else redis.call('RENAME',KEYS[1],KEYS[2]);redis.call('PERSIST',KEYS[2]);redis.call('RENAME',KEYS[3],KEYS[4]);redis.call('PERSIST',KEYS[4]) end;redis.call('SET',KEYS[5],ARGV[4],'PXAT',ARGV[2]);return 1`;
const publishSnapshotSha = scriptSha(publishSnapshotScript);

export async function publishLeaderboardSnapshot(
  store: LeaderboardClient, source: AsyncIterable<{ playerId: string; lifetimeGoldEarned: string }[]>, startedAt: string,
): Promise<{ published: boolean; players: number }> {
  const startedAtMs = Date.parse(startedAt);
  if (!Number.isFinite(startedAtMs)) throw new TypeError("Invalid startedAt timestamp");
  const stagingKey = `${store.key}:build:${randomUUID()}`, stagingExactKey = `${store.exactKey}:build:${randomUUID()}`;
  let players = 0;
  try {
    let batch: { playerId: string; lifetimeGoldEarned: string }[] = [];
    const flush = async () => {
      const n = batch.length;
      if (n === 0) return;
      const scores: (number | string)[] = new Array(n * 2), exact: string[] = new Array(n * 2);
      for (let i = 0, j = 0; i < n; i++, j += 2) {
        const e = batch[i]!;
        scores[j] = toLeaderboardScore(e.lifetimeGoldEarned); scores[j + 1] = e.playerId;
        exact[j] = e.playerId; exact[j + 1] = e.lifetimeGoldEarned;
      }
      checkedResults(await store.redis.multi().zadd(stagingKey, ...scores).hset(stagingExactKey, ...exact).pexpire(stagingKey, 300_000).pexpire(stagingExactKey, 300_000).exec());
      players += n;
      batch = [];
    };
    for await (const page of source) for (const entry of page) { batch.push(entry); if (batch.length >= leaderboardPublishBatchSize) await flush(); }
    await flush();
    const published = await evalScript(
      store.redis, publishSnapshotSha, publishSnapshotScript, 5,
      stagingKey, store.key, stagingExactKey, store.exactKey, store.readyKey,
      startedAtMs, startedAtMs + leaderboardMaxAgeMs, players, JSON.stringify({ startedAtMs, playerCount: players }),
    );
    if (published !== 0 && published !== 1) throw new Error("Unexpected publishSnapshotScript result");
    return { published: published === 1, players };
  } finally {
    try { await store.redis.del(stagingKey, stagingExactKey); } catch (err) {
      logEvent("leaderboard_staging_cleanup_failed", { stagingKey, stagingExactKey, error: err instanceof Error ? err.message : String(err) }, "error");
    }
  }
}

async function invalidateReady(lb: LeaderboardClient, playerId?: string): Promise<void> {
  try { await lb.redis.del(lb.readyKey); } catch (err) {
    logEvent("leaderboard_ready_invalidation_failed", { ...(playerId ? { playerId } : {}), reason: "invalid_score", error: err instanceof Error ? err.message : String(err) }, "error");
  }
}

export async function syncPlayerLeaderboard(db: Database, lb: LeaderboardClient, playerId: string, knownLifetimeGold?: string): Promise<void> {
  try {
    let gold = knownLifetimeGold;
    if (gold === undefined) {
      const [row] = await db.select({ lifetimeGoldEarned: playerResources.lifetimeGoldEarned }).from(playerResources).where(eq(playerResources.playerId, playerId)).limit(1);
      gold = row?.lifetimeGoldEarned;
    }
    if (gold === undefined) await lb.redis.multi().zrem(lb.key, playerId).hdel(lb.exactKey, playerId).exec();
    else await writeLeaderboardScore(lb, playerId, gold);
  } catch (err) {
    const invalid = err instanceof TypeError;
    if (invalid) await invalidateReady(lb, playerId);
    logEvent("leaderboard_player_sync_failed", { playerId, reason: invalid ? "invalid_score" : "unavailable" });
  }
}

export async function reconcileLeaderboard(db: Database, lb: LeaderboardClient): Promise<{ ok: true; players: number; published: boolean } | { ok: false; reason: "invalid_score" | "unavailable" }> {
  try {
    async function* pages() {
      let cursor: string | null = null;
      for (;;) {
        const rows = await db.select({ playerId: playerResources.playerId, lifetimeGoldEarned: playerResources.lifetimeGoldEarned })
          .from(playerResources).where(cursor === null ? undefined : gt(playerResources.playerId, cursor)).orderBy(playerResources.playerId).limit(leaderboardSnapshotBatchSize);
        if (rows.length === 0) return;
        yield rows;
        if (rows.length < leaderboardSnapshotBatchSize) return;
        cursor = rows[rows.length - 1]?.playerId ?? null;
      }
    }
    const res = await publishLeaderboardSnapshot(lb, pages(), new Date().toISOString());
    return { ok: true, players: res.players, published: res.published };
  } catch (err) {
    const reason = err instanceof TypeError ? "invalid_score" : "unavailable";
    if (reason === "invalid_score") await invalidateReady(lb);
    logEvent("leaderboard_reconcile_failed", { reason });
    return { ok: false, reason };
  }
}

export type LeaderboardDependencies = { verifyAccessToken: VerifyAccessToken; readLeaderboard: (playerId: string, limit: number) => Promise<LeaderboardPage> };

export function createLeaderboardRouter(deps: LeaderboardDependencies, rateLimiter: RequestHandler): Router {
  const router = Router();
  router.use(createAuthentication(deps.verifyAccessToken), rateLimiter);
  router.get("/", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const q = req.query as Record<string, unknown>, keys = Object.keys(q);
    const limit = keys.length === 0 ? 20 : keys.length === 1 && keys[0] === "limit" && typeof q.limit === "string" && /^\d+$/.test(q.limit) ? Number(q.limit) : -1;
    if (limit < 1 || limit > 100) return void res.status(400).json({ error: "invalid_input" });
    if (!req.auth?.sub) return void res.status(401).json({ error: "unauthorized" });
    try { res.status(200).json(await deps.readLeaderboard(req.auth.sub, limit)); }
    catch { res.status(503).json({ error: "leaderboard_unavailable" }); }
  });
  return router;
}
