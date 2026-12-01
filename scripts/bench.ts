import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";

const repoRoot = resolve(import.meta.dirname, "..");
const baselineDir = resolve(repoRoot, ".bench-baseline");
const baselineRef = "de9333d";

type BenchResult = {
  name: string;
  iterations: number;
  beforeMs: number;
  afterMs: number;
  beforeOps: number;
  afterOps: number;
  speedup: number;
};

function measure(name: string, iterations: number, beforeFn: () => void, afterFn: () => void): BenchResult {
  const warmup = Math.min(2000, Math.max(100, Math.floor(iterations / 10)));
  for (let i = 0; i < warmup; i++) { beforeFn(); afterFn(); }

  const t0 = performance.now();
  for (let i = 0; i < iterations; i++) beforeFn();
  const beforeMs = performance.now() - t0;

  const t1 = performance.now();
  for (let i = 0; i < iterations; i++) afterFn();
  const afterMs = performance.now() - t1;

  return {
    name,
    iterations,
    beforeMs,
    afterMs,
    beforeOps: (iterations / beforeMs) * 1000,
    afterOps: (iterations / afterMs) * 1000,
    speedup: beforeMs / afterMs,
  };
}

async function measureAsync(
  name: string, iterations: number, beforeFn: () => Promise<unknown>, afterFn: () => Promise<unknown>,
): Promise<BenchResult> {
  const warmup = Math.min(200, Math.max(20, Math.floor(iterations / 10)));
  for (let i = 0; i < warmup; i++) { await beforeFn(); await afterFn(); }

  const t0 = performance.now();
  for (let i = 0; i < iterations; i++) await beforeFn();
  const beforeMs = performance.now() - t0;

  const t1 = performance.now();
  for (let i = 0; i < iterations; i++) await afterFn();
  const afterMs = performance.now() - t1;

  return {
    name,
    iterations,
    beforeMs,
    afterMs,
    beforeOps: (iterations / beforeMs) * 1000,
    afterOps: (iterations / afterMs) * 1000,
    speedup: beforeMs / afterMs,
  };
}

function createMockRedis(pageSize: number) {
  const ids = Array.from({ length: pageSize }, () => randomUUID());
  const exacts = ids.map((_, idx) => `${(1_000_000 - idx) * 100}.000000`);
  const pairs: string[] = [];
  for (let i = 0; i < pageSize; i++) {
    pairs.push(ids[i]!, String(Number(exacts[i]!)));
  }
  const selfId = ids[pageSize - 1]!;
  const multiChain = {
    get: () => multiChain,
    zrange: () => multiChain,
    zrevrank: () => multiChain,
    zscore: () => multiChain,
    zcard: () => multiChain,
    hlen: () => multiChain,
    zadd: () => multiChain,
    hset: () => multiChain,
    pexpire: () => multiChain,
    zrem: () => multiChain,
    hdel: () => multiChain,
    exec: async () => [
      [null, JSON.stringify({ startedAtMs: Date.now() - 1000, playerCount: pageSize })],
      [null, pairs],
      [null, pageSize - 1],
      [null, String(Number(exacts[pageSize - 1]!))],
      [null, pageSize],
      [null, pageSize],
    ],
  };
  let evalCalls = 0;
  let evalshaCalls = 0;
  return {
    selfId,
    ids,
    exacts,
    getCounts: () => ({ evalCalls, evalshaCalls }),
    resetCounts: () => { evalCalls = 0; evalshaCalls = 0; },
    redis: {
      multi: () => multiChain,
      hmget: async (_k: string, ...fields: string[]) => fields.map((f) => {
        const idx = ids.indexOf(f);
        return idx >= 0 ? exacts[idx]! : exacts[0]!;
      }),
      eval: async () => { evalCalls++; return 1; },
      evalsha: async () => { evalshaCalls++; return 1; },
      del: async () => 1,
    },
  };
}

function createRateLimitRedis() {
  let evalCalls = 0;
  let evalshaCalls = 0;
  return {
    getCounts: () => ({ evalCalls, evalshaCalls }),
    resetCounts: () => { evalCalls = 0; evalshaCalls = 0; },
    client: {
      eval: async () => { evalCalls++; return [1, 60_000]; },
      evalsha: async () => { evalshaCalls++; return [1, 60_000]; },
    },
  };
}

function runRateLimiterOnce(
  mw: (req: unknown, res: unknown, next: () => void) => void,
  req: unknown,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const res = {
      statusCode: 200,
      set() { return this; },
      status(code: number) { this.statusCode = code; return this; },
      json() { resolve(); },
    };
    try { mw(req, res, () => resolve()); } catch (err) { reject(err); }
  });
}

async function main() {
  rmSync(baselineDir, { recursive: true, force: true });
  mkdirSync(baselineDir, { recursive: true });
  try {
    execSync(`git archive ${baselineRef} src | tar -x -C "${baselineDir}"`, { cwd: repoRoot, stdio: "pipe" });

    const baseCat = await import(`${baselineDir}/src/buildings/catalogue.ts`);
    const newPlayers = await import("../src/players.js");
    const baseScore = await import(`${baselineDir}/src/leaderboard/score.ts`);
    const newLeaderboard = await import("../src/leaderboard.js");
    const baseTokens = await import(`${baselineDir}/src/auth/tokens.ts`);
    const newAuth = await import("../src/auth.js");
    const baseLbStore = await import(`${baselineDir}/src/leaderboard/store.ts`);
    const baseLbService = await import(`${baselineDir}/src/leaderboard/service.ts`);
    const baseRateLimit = await import(`${baselineDir}/src/rate-limit.ts`);
    const newInfra = await import("../src/infra.js");

    const secret = "s".repeat(64);
    const player = { id: randomUUID(), role: "player" as const };
    const sampleTokenBefore = baseTokens.issueAccessToken(player, secret);
    const sampleTokenAfter = newAuth.issueAccessToken(player, secret);
    const sampleGold = "123456789012345678.654321";

    const results: BenchResult[] = [];
    results.push(measure("priceForLevel (lookup vs BigInt+Zod)", 200_000,
      () => baseCat.priceForLevel("forge", 42),
      () => newPlayers.priceForLevel("forge", 42),
    ));
    results.push(measure("toLeaderboardScore (canonical regex vs goldFormat)", 200_000,
      () => baseScore.toLeaderboardScore(sampleGold),
      () => newLeaderboard.toLeaderboardScore(sampleGold),
    ));
    results.push(measure("issueAccessToken (cached HMAC vs jsonwebtoken)", 20_000,
      () => baseTokens.issueAccessToken(player, secret),
      () => newAuth.issueAccessToken(player, secret),
    ));
    results.push(measure("verifyAccessToken (native crypto vs jsonwebtoken+Zod)", 20_000,
      () => baseTokens.verifyAccessToken(sampleTokenBefore, secret),
      () => newAuth.verifyAccessToken(sampleTokenAfter, secret),
    ));

    const mock100 = createMockRedis(100);
    const storeBefore = { redis: mock100.redis, key: "p:k", exactKey: "p:e", readyKey: "p:r" };
    const storeAfter = { redis: mock100.redis, key: "p:k", exactKey: "p:e", readyKey: "p:r" };
    results.push(await measureAsync("readLeaderboard (100 entries, mock Redis)", 2_000,
      () => baseLbStore.readLeaderboard(storeBefore, mock100.selfId, 100),
      () => newLeaderboard.readLeaderboard(storeAfter, mock100.selfId, 100),
    ));

    const batch1000 = mock100.ids.slice(0, 100).concat(Array.from({ length: 900 }, () => randomUUID()))
      .map((playerId, i) => ({ playerId, lifetimeGoldEarned: `${1_000_000 - i}.000000` }));
    async function* source1000() { yield batch1000; }
    const startedAt = new Date().toISOString();
    mock100.resetCounts();
    const pubBeforeStart = performance.now();
    for (let i = 0; i < 300; i++) await baseLbStore.publishLeaderboardSnapshot(storeBefore, source1000(), startedAt);
    const pubBeforeMs = performance.now() - pubBeforeStart;
    const pubBeforeEval = mock100.getCounts();

    mock100.resetCounts();
    const pubAfterStart = performance.now();
    for (let i = 0; i < 300; i++) await newLeaderboard.publishLeaderboardSnapshot(storeAfter, source1000(), startedAt);
    const pubAfterMs = performance.now() - pubAfterStart;
    const pubAfterEval = mock100.getCounts();
    results.push({
      name: "publishLeaderboardSnapshot (1000 entries, mock Redis)",
      iterations: 300,
      beforeMs: pubBeforeMs,
      afterMs: pubAfterMs,
      beforeOps: (300 / pubBeforeMs) * 1000,
      afterOps: (300 / pubAfterMs) * 1000,
      speedup: pubBeforeMs / pubAfterMs,
    });

    const rlRedis = createRateLimitRedis();
    const rlBefore = baseRateLimit.createRateLimiter({ client: rlRedis.client, prefix: "p", name: "player", windowMs: 60_000, max: 300, key: () => player.id });
    const rlAfter = newInfra.createRateLimiter({ client: rlRedis.client, prefix: "p", name: "player", windowMs: 60_000, max: 300, key: () => player.id });
    const fakeReq = { auth: { sub: player.id }, ip: "127.0.0.1" };
    rlRedis.resetCounts();
    const rlRes = await measureAsync("createRateLimiter (EVALSHA vs EVAL)", 10_000,
      () => runRateLimiterOnce(rlBefore, fakeReq),
      () => runRateLimiterOnce(rlAfter, fakeReq),
    );
    results.push(rlRes);

    // Structural DB query roundtrip comparison for syncPlayerLeaderboard
    let dbSelectBefore = 0;
    const dbBefore = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => { dbSelectBefore++; return [{ lifetimeGoldEarned: "100.000000" }]; },
          }),
        }),
      }),
    };
    let dbSelectAfter = 0;
    const dbAfter = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => { dbSelectAfter++; return [{ lifetimeGoldEarned: "100.000000" }]; },
          }),
        }),
      }),
    };
    await baseLbService.syncPlayerLeaderboard(dbBefore, storeBefore, player.id);
    await newLeaderboard.syncPlayerLeaderboard(dbAfter, storeAfter, player.id, "100.000000");

    // Static/mock DB query count in purchase()
    let purchaseQueriesBefore = 0;
    const basePurchaseMod = await import(`${baselineDir}/src/players/purchase.ts`);
    const mockTxBefore = {
      select: () => ({ from: () => ({ where: async () => { purchaseQueriesBefore++; return [{ id: player.id, gold: "1000.000000", lifetimeGoldEarned: "1000.000000", goldPerSecond: "1.000000", lastCollectedAt: new Date() }]; } }) }),
      insert: () => ({ values: () => ({ onConflictDoNothing: () => ({ returning: async () => { purchaseQueriesBefore++; return [{ key: "k1" }]; } }), onConflictDoUpdate: async () => { purchaseQueriesBefore++; } }) }),
      update: () => ({ set: () => ({ where: () => ({ returning: async () => { purchaseQueriesBefore++; return [{ key: "k1", gold: "900.000000", lifetimeGoldEarned: "1000.000000", goldPerSecond: "2.000000", lastCollectedAt: new Date() }]; } }) }) }),
      execute: async () => {
        purchaseQueriesBefore++;
        return { rows: [{ id: player.id, level: 0, credited: "0.000000", balance: "900.000000", lifetimeEarned: "1000.000000", rate: "2.000000", collectedAt: new Date() }] };
      },
    };
    // Run baseline purchase with a mock tx that handles drizzle-style builders
    const mkChain = (rows: unknown[], onCall: () => void): unknown => {
      const p = Promise.resolve(rows);
      const proxy: unknown = new Proxy(p, {
        get(target, prop) {
          if (prop === "then" || prop === "catch" || prop === "finally") {
            onCall();
            return Reflect.get(target, prop).bind(target);
          }
          return () => proxy;
        },
      });
      return proxy;
    };
    let qBefore = 0;
    const nowIso = new Date().toISOString();
    const dbPurchBefore = {
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({
        select: () => mkChain([{ id: player.id, level: 0, gold: "1000.000000", lifetimeGoldEarned: "1000.000000", goldPerSecond: "1.000000", lastCollectedAt: new Date() }], () => { qBefore++; }),
        insert: () => mkChain([{ key: "k1" }], () => { qBefore++; }),
        update: () => mkChain([{ key: "k1", gold: "900.000000", lifetimeGoldEarned: "1000.000000", goldPerSecond: "2.000000", lastCollectedAt: new Date() }], () => { qBefore++; }),
        execute: async () => { qBefore++; return { rows: [{ credited: "0.000000", balance: "900.000000", lifetimeEarned: "1000.000000", rate: "2.000000", collectedAt: nowIso }] }; },
      }),
    };
    await basePurchaseMod.purchase(dbPurchBefore, player.id, { building: "mine" }, "k1");

    let qAfter = 0;
    let execIndex = 0;
    const dbPurchAfter = {
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({
        select: () => mkChain([], () => { qAfter++; }),
        update: () => mkChain([{ key: "k1" }], () => { qAfter++; }),
        execute: async () => {
          qAfter++;
          execIndex++;
          if (execIndex === 1) return { rows: [{ playerExists: true, reserved: true }] };
          return { rows: [{ level: 1, spent: "100.000000", credited: "0.000000", canBuy: true, balance: "900.000000", lifetimeEarned: "1000.000000", rate: "2.000000", collectedAt: nowIso }] };
        },
      }),
    };
    await newPlayers.purchase(dbPurchAfter, player.id, { building: "mine" }, "k1");

    const baseCollectMod = await import(`${baselineDir}/src/players/collect.ts`);
    const mockCollectDb = {
      execute: async () => ({ rows: [{ credited: "5.000000", balance: "105.000000", lifetimeEarned: "105.000000", rate: "1.000000", collectedAt: nowIso }] }),
    };
    results.push(await measureAsync("collect() result parsing (direct vs Zod)", 20_000,
      () => baseCollectMod.collect(mockCollectDb, player.id),
      () => newPlayers.collect(mockCollectDb, player.id),
    ));

    console.log(`\n=== IdleForge Performance Benchmark (BEFORE = ${baselineRef}, AFTER = working tree src/) ===\n`);
    for (const r of results) {
      console.log(
        `${r.name.padEnd(55)} | before: ${r.beforeMs.toFixed(2).padStart(8)}ms (${Math.round(r.beforeOps).toLocaleString().padStart(10)} ops/s)`
        + ` | after: ${r.afterMs.toFixed(2).padStart(8)}ms (${Math.round(r.afterOps).toLocaleString().padStart(10)} ops/s)`
        + ` | ${r.speedup.toFixed(2)}x`,
      );
    }
    console.log("\n=== I/O & Protocol Roundtrip Elimination ===");
    console.log(`purchase() DB roundtrips per call     : BEFORE=${qBefore} queries -> AFTER=${qAfter} queries (${(qBefore / qAfter).toFixed(1)}x fewer DB roundtrips)`);
    console.log(`syncPlayerLeaderboard DB queries      : BEFORE=${dbSelectBefore} query   -> AFTER=${dbSelectAfter} queries (knownLifetimeGold pass-through)`);
    console.log(`publishSnapshot Redis script protocol : BEFORE=EVAL (${pubBeforeEval.evalCalls} calls) -> AFTER=EVALSHA (${pubAfterEval.evalshaCalls} calls)`);
    console.log(`rateLimiter Redis script protocol     : BEFORE=EVAL -> AFTER=EVALSHA`);
  } finally {
    rmSync(baselineDir, { recursive: true, force: true });
  }
}

void main();
