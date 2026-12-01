import { createHmac, randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import fc from "fast-check";
import type { Request, Response } from "express";
import type { Redis } from "ioredis";
import { describe, expect, it } from "vitest";
import {
  accessTokenLifetimeSeconds,
  issueAccessToken,
  tokenAudience,
  tokenIssuer,
  verifyAccessToken,
} from "../../src/auth.js";
import { envSchema, workerEnvSchema } from "../../src/config.js";
import { createRateLimiter, isValidGold } from "../../src/infra.js";
import { toLeaderboardScore } from "../../src/leaderboard.js";
import { maximumBuildingLevel, maximumOfflineSeconds, priceForLevel, purchaseSchema } from "../../src/players.js";
import {
  occurrenceForJob,
  occurrenceIdSchema,
  scheduledHourStart,
  scheduledOccurrenceId,
} from "../../src/world-events.js";

const toMicros = (gold: string): bigint => {
  const [i, f] = gold.split(".");
  return BigInt(i!) * 1_000_000n + BigInt(f!);
};

const canonicalGoldArb = fc
  .tuple(fc.bigInt({ min: 0n, max: 999_999_999_999_999_999_999_999n }), fc.integer({ min: 0, max: 999_999 }))
  .map(([whole, frac]) => `${whole}.${String(frac).padStart(6, "0")}`);

describe("historical bug property suite", () => {
  it("leaderboard gold validation & float64 ranking monotonicity across full numeric(30,6) (842f4c6, 07c8155, 2ea63f0, Z3-I8)", () => {
    fc.assert(
      fc.property(canonicalGoldArb, canonicalGoldArb, (a, b) => {
        expect(isValidGold(a)).toBe(true);
        expect(isValidGold(b)).toBe(true);
        const sa = toLeaderboardScore(a);
        const sb = toLeaderboardScore(b);
        expect(Number.isFinite(sa)).toBe(true);
        expect(sa).toBeGreaterThanOrEqual(0);

        const ma = toMicros(a);
        const mb = toMicros(b);
        if (ma <= mb) expect(sa).toBeLessThanOrEqual(sb);
        if (mb <= ma) expect(sb).toBeLessThanOrEqual(sa);

        // Mirrors writeScoreScript string comparison after stripping leading zeros
        const [ai, af] = a.split(".") as [string, string];
        const [bi, bf] = b.split(".") as [string, string];
        const strLe = ai.length < bi.length || (ai.length === bi.length && (ai < bi || (ai === bi && af <= bf)));
        expect(strLe).toBe(ma <= mb);
      }),
      { numRuns: 300 },
    );
  });

  it("rejects leading zeros, >24 integer digits, negatives, and malformed decimals (Z3-I8a)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5 }),
        fc.integer({ min: 0, max: 999_999 }),
        fc.integer({ min: 0, max: 999_999 }),
        (zeros, intPart, frac) => {
          const leadingZero = `${"0".repeat(zeros)}${intPart}.${String(frac).padStart(6, "0")}`;
          expect(isValidGold(leadingZero)).toBe(false);
          expect(() => toLeaderboardScore(leadingZero)).toThrow(TypeError);
        },
      ),
      { numRuns: 100 },
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant("-1.000000"),
          fc.constant("1.00000"),
          fc.constant("1.0000000"),
          fc.constant("1234567890123456789012345.000000"),
          fc.constant("NaN"),
          fc.constant("Infinity"),
          fc.constant("1e6"),
        ),
        (bad) => {
          expect(isValidGold(bad)).toBe(false);
          expect(() => toLeaderboardScore(bad)).toThrow(TypeError);
        },
      ),
    );
  });

  it("building pricing is exact basePrice * nextLevel and rejects invalid levels/payloads (2981327, 2ea63f0)", () => {
    fc.assert(
      fc.property(fc.constantFrom("mine" as const, "forge" as const), fc.integer({ min: 1, max: maximumBuildingLevel }), (b, lvl) => {
        const expected = `${(b === "mine" ? 100 : 500) * lvl}.000000`;
        expect(priceForLevel(b, lvl)).toBe(expected);
        expect(isValidGold(expected)).toBe(true);
      }),
      { numRuns: 200 },
    );

    fc.assert(
      fc.property(
        fc.constantFrom("mine" as const, "forge" as const),
        fc.oneof(fc.integer({ max: 0 }), fc.integer({ min: maximumBuildingLevel + 1 }), fc.double({ noInteger: true })),
        (b, badLvl) => {
          expect(() => priceForLevel(b, badLvl)).toThrow();
        },
      ),
    );

    fc.assert(
      fc.property(
        fc.string().filter((s) => s !== "mine" && s !== "forge"),
        fc.string(),
        (badBuilding, extraKey) => {
          expect(purchaseSchema.safeParse({ building: badBuilding }).success).toBe(false);
          if (extraKey !== "building") {
            expect(purchaseSchema.safeParse({ building: "mine", [extraKey]: 1 }).success).toBe(false);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("collect clamping, 8h split bound, and ledger balance conservation (012629a, 2981327, 2ea63f0, Z3-I1/I2/I4/I6)", () => {
    const stepCollect = (lastMs: number, nowMs: number, rateMicros: bigint) => {
      const collectedMs = Math.max(lastMs, nowMs);
      const dtMs = Math.min(maximumOfflineSeconds * 1000, Math.max(0, collectedMs - lastMs));
      const credited = (BigInt(dtMs) * rateMicros) / 1000n;
      return { collectedMs, credited };
    };

    fc.assert(
      fc.property(
        fc.integer({ min: 1_000_000_000_000, max: 2_000_000_000_000 }),
        fc.integer({ min: -10_000_000, max: 2 * maximumOfflineSeconds * 1000 }),
        fc.bigInt({ min: 0n, max: 1_000_000_000n }),
        (lastMs, deltaMs, rate) => {
          const { collectedMs, credited } = stepCollect(lastMs, lastMs + deltaMs, rate);
          expect(collectedMs).toBeGreaterThanOrEqual(lastMs);
          if (deltaMs <= 0) expect(credited).toBe(0n);
          expect(credited).toBeGreaterThanOrEqual(0n);
          expect(credited).toBeLessThanOrEqual(BigInt(maximumOfflineSeconds) * rate);
        },
      ),
      { numRuns: 250 },
    );

    // Split collect within 8h window <= single collect
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: maximumOfflineSeconds * 1000 }),
        fc.integer({ min: 0, max: maximumOfflineSeconds * 1000 }),
        fc.bigInt({ min: 1n, max: 500_000_000n }),
        (d1, d2, rate) => {
          fc.pre(d1 + d2 <= maximumOfflineSeconds * 1000);
          const s1 = stepCollect(0, d1, rate);
          const s2 = stepCollect(s1.collectedMs, d1 + d2, rate);
          const single = stepCollect(0, d1 + d2, rate);
          expect(s1.credited + s2.credited).toBeLessThanOrEqual(single.credited);
        },
      ),
      { numRuns: 250 },
    );

    // Ledger conservation across arbitrary economy action sequences
    const actionArb = fc.oneof(
      fc.record({ kind: fc.constant("collect" as const), dtMs: fc.integer({ min: 0, max: 40_000_000 }) }),
      fc.record({ kind: fc.constant("purchase" as const), building: fc.constantFrom("mine" as const, "forge" as const), dtMs: fc.integer({ min: 0, max: 10_000_000 }) }),
      fc.record({ kind: fc.constant("bonus" as const) }),
    );

    fc.assert(
      fc.property(fc.array(actionArb, { minLength: 1, maxLength: 30 }), (actions) => {
        let gold = 0n;
        let lifetime = 0n;
        let rate = 1_000_000n;
        let lastMs = 1_700_000_000_000;
        let mineLvl = 0;
        let forgeLvl = 0;
        const ledger: bigint[] = [];

        for (const a of actions) {
          if (a.kind === "collect") {
            const { collectedMs, credited } = stepCollect(lastMs, lastMs + a.dtMs, rate);
            lastMs = collectedMs;
            gold += credited;
            lifetime += credited;
            if (credited > 0n) ledger.push(credited);
          } else if (a.kind === "purchase") {
            const cur = a.building === "mine" ? mineLvl : forgeLvl;
            const next = cur + 1;
            if (next <= maximumBuildingLevel) {
              const spent = BigInt(a.building === "mine" ? 100 : 500) * BigInt(next) * 1_000_000n;
              if (gold >= spent) {
                const { collectedMs, credited } = stepCollect(lastMs, lastMs + a.dtMs, rate);
                lastMs = collectedMs;
                gold = gold - spent + credited;
                lifetime += credited;
                rate += a.building === "mine" ? 1_000_000n : 5_000_000n;
                if (a.building === "mine") mineLvl = next;
                else forgeLvl = next;
                ledger.push(-spent);
                if (credited > 0n) ledger.push(credited);
              }
            }
          } else {
            const bonus = 100_000_000n;
            gold += bonus;
            lifetime += bonus;
            ledger.push(bonus);
          }
          expect(gold).toBeGreaterThanOrEqual(0n);
          expect(gold).toBeLessThanOrEqual(lifetime);
        }

        const sumAll = ledger.reduce((acc, v) => acc + v, 0n);
        const sumPos = ledger.filter((v) => v > 0n).reduce((acc, v) => acc + v, 0n);
        expect(sumAll).toBe(gold);
        expect(sumPos).toBe(lifetime);
      }),
      { numRuns: 150 },
    );
  });

  it("access tokens roundtrip valid claims and reject tampering, alg=none, wrong claims, or expiry (2ea63f0)", () => {
    const secretArb = fc.string({ minLength: 64, maxLength: 96 });
    const roleArb = fc.constantFrom("player" as const, "admin" as const);

    fc.assert(
      fc.property(fc.uuid(), roleArb, secretArb, (id, role, secret) => {
        const token = issueAccessToken({ id, role }, secret);
        const claims = verifyAccessToken(token, secret);
        expect(claims).not.toBeNull();
        expect(claims?.sub).toBe(id);
        expect(claims?.role).toBe(role);
        expect(claims?.iss).toBe(tokenIssuer);
        expect(claims?.aud).toBe(tokenAudience);
        expect(claims!.exp - claims!.iat).toBe(accessTokenLifetimeSeconds);

        // Wrong secret must fail
        expect(verifyAccessToken(token, `${secret}x`)).toBeNull();

        // Single-char signature corruption must fail (index 0 affects byte 0; char 42 has 2 unused base64url bits)
        const parts = token.split(".");
        const badSig = `${parts[2]!.startsWith("A") ? "B" : "A"}${parts[2]!.slice(1)}`;
        expect(verifyAccessToken(`${parts[0]}.${parts[1]}.${badSig}`, secret)).toBeNull();
      }),
      { numRuns: 100 },
    );

    // Reject alg=none, non-UUID sub, >900s age, nbf in future
    const secret = "s".repeat(64);
    const id = randomUUID();
    const algNoneHeader = Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url");
    const validPayload = Buffer.from(
      JSON.stringify({ sub: id, role: "player", iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600, iss: tokenIssuer, aud: tokenAudience }),
    ).toString("base64url");
    expect(verifyAccessToken(`${algNoneHeader}.${validPayload}.`, secret)).toBeNull();

    const oldIat = Math.floor(Date.now() / 1000) - accessTokenLifetimeSeconds - 5;
    const oldPayload = Buffer.from(
      JSON.stringify({ sub: id, role: "player", iat: oldIat, exp: oldIat + accessTokenLifetimeSeconds + 60, iss: tokenIssuer, aud: tokenAudience }),
    ).toString("base64url");
    const oldSig = createHmac("sha256", secret).update(`${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString("base64url")}.${oldPayload}`).digest("base64url");
    expect(verifyAccessToken(`${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString("base64url")}.${oldPayload}.${oldSig}`, secret)).toBeNull();

    const nonUuidSub = jwt.sign({ role: "player" }, secret, {
      algorithm: "HS256", subject: "not-a-uuid", issuer: tokenIssuer, audience: tokenAudience, expiresIn: 60,
    });
    expect(verifyAccessToken(nonUuidSub, secret)).toBeNull();

    fc.assert(
      fc.property(fc.string(), (garbage) => {
        expect(verifyAccessToken(garbage, secret)).toBeNull();
      }),
      { numRuns: 100 },
    );
  });

  it("world-event scheduled IDs, hour alignment, spillover fix, and batch cursor preservation (5b92244, 2ea63f0, Z3-I9)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1_577_836_800_000, max: 2_000_000_000_000 }),
        fc.integer({ min: 0, max: 3_599_999 }),
        fc.integer({ min: 1, max: 100 }),
        (baseHourMs, offsetMs, hourDelta) => {
          const alignedHour = Math.floor(baseHourMs / 3_600_000) * 3_600_000;
          const t1 = new Date(alignedHour);
          const t2 = new Date(alignedHour + offsetMs);
          const tNext = new Date(alignedHour + hourDelta * 3_600_000);

          const h1 = scheduledHourStart(t1);
          const h2 = scheduledHourStart(t2);
          expect(h1.getTime()).toBe(alignedHour);
          expect(h2.getTime()).toBe(alignedHour);

          const id1 = scheduledOccurrenceId(t1);
          const id2 = scheduledOccurrenceId(t2);
          const idNext = scheduledOccurrenceId(tNext);
          expect(id1).toBe(id2);
          expect(id1).not.toBe(idNext);
          expect(occurrenceIdSchema.safeParse(id1).success).toBe(true);
        },
      ),
      { numRuns: 200 },
    );

    fc.assert(
      fc.property(fc.uuid(), (uuid) => {
        const upper = uuid.toUpperCase();
        expect(occurrenceForJob({ source: "manual", version: 1, occurrenceId: upper })).toBe(`manual-${uuid.toLowerCase()}`);
      }),
      { numRuns: 50 },
    );

    // Z3-I9b model: exact-multiple batching preserves cursor and rewards every player once
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 40 }), fc.integer({ min: 1, max: 10 }), (totalPlayers, batchSize) => {
        const ids = Array.from({ length: totalPlayers }, (_, i) => i + 1);
        let cursor: number | null = null;
        let rewarded = 0;
        const hits = new Array<number>(totalPlayers).fill(0);
        for (;;) {
          const batch = ids.filter((id) => cursor === null || id > cursor).slice(0, batchSize);
          const maxId = batch.length > 0 ? batch[batch.length - 1]! : null;
          for (const id of batch) hits[id - 1]! += 1;
          rewarded += batch.length;
          // Fixed cursor rule: summary?.maxId ?? row.lastPlayerId
          cursor = maxId ?? cursor;
          if (batch.length < batchSize) break;
        }
        expect(rewarded).toBe(totalPlayers);
        expect(hits.every((h) => h === 1)).toBe(true);
        if (totalPlayers > 0) expect(cursor).toBe(totalPlayers);
      }),
      { numRuns: 100 },
    );
  });

  it("rate limiter enforces fixed windows, sets Retry-After >= 1, and fails open on Redis outages (2ea63f0)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 1, max: 40 }),
        fc.integer({ min: -1, max: 60_000 }),
        fc.boolean(),
        async (max, count, pttl, redisDown) => {
          const client = {
            evalsha: async () => {
              if (redisDown) throw new Error("ECONNREFUSED");
              return [count, pttl];
            },
            eval: async () => [count, pttl],
          } as unknown as Redis;

          const mw = createRateLimiter({
            client, prefix: "test", name: "player", windowMs: 60_000, max, key: () => "u1",
          });

          const outcome = await new Promise<{ nextCalled: boolean; status: number; headers: Record<string, string> }>((resolve) => {
            const headers: Record<string, string> = {};
            let status = 200;
            const res = {
              set(k: string, v: string) { headers[k] = v; return this; },
              status(code: number) { status = code; return this; },
              json() { resolve({ nextCalled: false, status, headers }); },
            } as unknown as Response;
            mw({} as Request, res, () => resolve({ nextCalled: true, status, headers }));
          });

          if (redisDown || count <= max) {
            expect(outcome.nextCalled).toBe(true);
          } else {
            expect(outcome.nextCalled).toBe(false);
            expect(outcome.status).toBe(429);
            expect(Number(outcome.headers["Retry-After"])).toBeGreaterThanOrEqual(1);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("config validation rejects invalid protocols, short secrets, invalid ports, and bad prefixes (2ea63f0)", () => {
    const validWorker = { DATABASE_URL: "postgresql://u:p@localhost:5432/db" };
    const validApi = { ...validWorker, JWT_SECRET: "x".repeat(64) };
    expect(workerEnvSchema.safeParse(validWorker).success).toBe(true);
    expect(envSchema.safeParse(validApi).success).toBe(true);

    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 63 }), (shortSecret) => {
        expect(envSchema.safeParse({ ...validApi, JWT_SECRET: shortSecret }).success).toBe(false);
      }),
      { numRuns: 50 },
    );

    fc.assert(
      fc.property(fc.constantFrom("mysql://localhost/db", "http://localhost/db", "not-a-url"), (badDb) => {
        expect(workerEnvSchema.safeParse({ DATABASE_URL: badDb }).success).toBe(false);
      }),
    );

    fc.assert(
      fc.property(fc.oneof(fc.integer({ max: 0 }), fc.integer({ min: 65536 })), (badPort) => {
        expect(envSchema.safeParse({ ...validApi, PORT: badPort }).success).toBe(false);
      }),
    );
  });
});
