import { and, eq, sql } from "drizzle-orm";
import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { createAuthentication, type VerifyAccessToken } from "./auth.js";
import { buildingKeys, maximumBuildingLevel, playerResources, players, purchaseCommands, purchaseKeyPattern, type PlayerResource, type PublicPlayer } from "./db/schema.js";
import { getRequestId, type Database } from "./infra.js";

export { maximumBuildingLevel, purchaseKeyPattern };
export const buildingKeySchema = z.enum(buildingKeys);
export type BuildingKey = z.infer<typeof buildingKeySchema>;
export const purchaseSchema = z.strictObject({ building: buildingKeySchema });
export type PurchaseInput = z.infer<typeof purchaseSchema>;

export const buildingCatalogue = {
  mine: { name: "Mine", basePrice: "100", basePriceInt: 100, rateIncrease: "1.000000" },
  forge: { name: "Forge", basePrice: "500", basePriceInt: 500, rateIncrease: "5.000000" },
} as const;
const priceTable: Record<BuildingKey, readonly string[]> = {
  mine: Array.from({ length: maximumBuildingLevel + 1 }, (_, lvl) => `${100 * lvl}.000000`),
  forge: Array.from({ length: maximumBuildingLevel + 1 }, (_, lvl) => `${500 * lvl}.000000`),
};
export function priceForLevel(building: BuildingKey, nextLevel: number): string {
  if (!Number.isInteger(nextLevel) || nextLevel < 1 || nextLevel > maximumBuildingLevel) throw new RangeError(`Level must be an integer between 1 and ${maximumBuildingLevel}`);
  return priceTable[building][nextLevel]!;
}

const purchaseKeyRe = new RegExp(purchaseKeyPattern);
export const maximumOfflineSeconds = 8 * 60 * 60;
export type PlayerState = { buildings: { building: BuildingKey; level: number }[]; player: PublicPlayer; resources: Omit<PlayerResource, "playerId"> };

export async function findPlayerState(db: Database, playerId: string): Promise<PlayerState | null> {
  const [state] = await db.select({
    buildings: sql`coalesce((SELECT jsonb_agg(jsonb_build_object('building', building_key, 'level', level) ORDER BY building_key) FROM player_buildings WHERE player_id = ${players.id}), '[]'::jsonb)`.mapWith((v) => v as { building: BuildingKey; level: number }[]),
    player: { id: players.id, email: players.email, role: players.role, createdAt: players.createdAt },
    resources: { gold: playerResources.gold, lifetimeGoldEarned: playerResources.lifetimeGoldEarned, goldPerSecond: playerResources.goldPerSecond, lastCollectedAt: playerResources.lastCollectedAt },
  }).from(players).innerJoin(playerResources, eq(players.id, playerResources.playerId)).where(eq(players.id, playerId)).limit(1);
  return state ?? null;
}

export type CollectResult =
  | { ok: true; credited: string; balance: string; lifetimeEarned: string; rate: string; collectedAt: Date }
  | { ok: false; reason: "player_not_found" | "resource_not_found" };

export async function collect(db: Database, playerId: string, referenceId = getRequestId()): Promise<CollectResult> {
  const result = await db.execute(sql`
    WITH locked AS MATERIALIZED (SELECT * FROM player_resources WHERE player_id = ${playerId}::uuid FOR UPDATE),
    timed AS MATERIALIZED (SELECT *, greatest(last_collected_at, date_trunc('milliseconds', clock_timestamp())) AS collected_at FROM locked),
    earned AS MATERIALIZED (SELECT *, trunc(least(${maximumOfflineSeconds}::numeric, greatest(0::numeric, extract(epoch FROM (collected_at - last_collected_at)))) * gold_per_second, 6)::numeric(30, 6) AS credited FROM timed),
    updated AS (
      UPDATE player_resources AS r SET gold = e.gold + e.credited, lifetime_gold_earned = e.lifetime_gold_earned + e.credited, last_collected_at = e.collected_at
      FROM earned e WHERE r.player_id = e.player_id
      RETURNING e.credited AS credited, r.gold AS balance, r.lifetime_gold_earned AS "lifetimeEarned", r.gold_per_second AS rate, r.last_collected_at AS "collectedAt", r.player_id AS "playerId"
    ), inserted AS (
      INSERT INTO ledger_entries (player_id, amount, kind, reference_id) SELECT "playerId", credited, 'collect', ${referenceId ?? null} FROM updated WHERE credited <> 0
    )
    SELECT credited, balance, "lifetimeEarned", rate, "collectedAt" FROM updated
  `);
  const row = result.rows[0] as { credited: string; balance: string; lifetimeEarned: string; rate: string; collectedAt: Date | string } | undefined;
  if (row) return { ok: true, credited: row.credited, balance: row.balance, lifetimeEarned: row.lifetimeEarned, rate: row.rate, collectedAt: row.collectedAt instanceof Date ? row.collectedAt : new Date(row.collectedAt) };
  const [player] = await db.select({ id: players.id }).from(players).where(eq(players.id, playerId)).limit(1);
  return { ok: false, reason: player ? "resource_not_found" : "player_not_found" };
}

const amount = z.string().regex(/^\d{1,24}\.\d{6}$/);
export const purchaseResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), building: buildingKeySchema, level: z.number().int().min(1).max(maximumBuildingLevel), spent: amount, credited: amount, balance: amount, lifetimeEarned: amount, rate: amount, collectedAt: z.union([z.date(), z.iso.datetime().pipe(z.coerce.date())]) }),
  z.object({ ok: z.literal(false), reason: z.enum(["player_not_found", "resource_not_found", "insufficient_funds", "max_level_reached", "idempotency_key_reused"]) }),
]);
export type PurchaseResult = z.infer<typeof purchaseResultSchema>;

export async function purchase(db: Database, playerId: string, input: PurchaseInput, idempotencyKey: string): Promise<PurchaseResult> {
  if (!purchaseKeyRe.test(idempotencyKey)) throw new TypeError("Invalid purchase idempotency key");
  const { basePriceInt, rateIncrease } = buildingCatalogue[input.building];
  return db.transaction(async (tx): Promise<PurchaseResult> => {
    const res = await tx.execute(sql`
      WITH p AS (SELECT id FROM players WHERE id = ${playerId}::uuid FOR KEY SHARE),
      ins AS (INSERT INTO purchase_commands (player_id, idempotency_key, building_key) SELECT id, ${idempotencyKey}, ${input.building}::building_key FROM p ON CONFLICT (player_id, idempotency_key) DO NOTHING RETURNING idempotency_key)
      SELECT EXISTS(SELECT 1 FROM p) AS "playerExists", EXISTS(SELECT 1 FROM ins) AS reserved
    `);
    const status = res.rows[0] as { playerExists: boolean; reserved: boolean } | undefined;
    if (!status?.playerExists) return { ok: false, reason: "player_not_found" };
    if (!status.reserved) {
      const [cmd] = await tx.select().from(purchaseCommands).where(and(eq(purchaseCommands.playerId, playerId), eq(purchaseCommands.key, idempotencyKey)));
      if (!cmd) throw new Error("Reserved purchase command disappeared");
      return cmd.building !== input.building ? { ok: false, reason: "idempotency_key_reused" } : purchaseResultSchema.parse(cmd.result);
    }
    const exec = await tx.execute(sql`
      WITH res AS MATERIALIZED (SELECT player_id, gold, lifetime_gold_earned, gold_per_second, last_collected_at FROM player_resources WHERE player_id = ${playerId}::uuid FOR UPDATE),
      bld AS MATERIALIZED (SELECT level FROM player_buildings WHERE player_id = ${playerId}::uuid AND building_key = ${input.building}::building_key),
      calc AS MATERIALIZED (SELECT res.*, coalesce((SELECT level FROM bld), 0) + 1 AS next_level, (${basePriceInt}::bigint * (coalesce((SELECT level FROM bld), 0) + 1))::numeric(30,6) AS spent, greatest(res.last_collected_at, date_trunc('milliseconds', clock_timestamp())) AS collected_at FROM res),
      checked AS MATERIALIZED (SELECT *, (next_level <= ${maximumBuildingLevel} AND gold >= spent) AS can_buy, CASE WHEN next_level <= ${maximumBuildingLevel} AND gold >= spent THEN trunc(least(${maximumOfflineSeconds}::numeric, greatest(0::numeric, extract(epoch FROM (collected_at - last_collected_at)))) * gold_per_second, 6)::numeric(30,6) ELSE 0::numeric(30,6) END AS credited FROM calc),
      upd_res AS (UPDATE player_resources r SET gold = c.gold - c.spent + c.credited, lifetime_gold_earned = c.lifetime_gold_earned + c.credited, gold_per_second = c.gold_per_second + ${rateIncrease}::numeric, last_collected_at = c.collected_at FROM checked c WHERE r.player_id = c.player_id AND c.can_buy RETURNING r.gold AS balance, r.lifetime_gold_earned AS "lifetimeEarned", r.gold_per_second AS rate, r.last_collected_at AS "collectedAt"),
      upd_bld AS (INSERT INTO player_buildings (player_id, building_key, level) SELECT player_id, ${input.building}::building_key, next_level FROM checked WHERE can_buy ON CONFLICT (player_id, building_key) DO UPDATE SET level = EXCLUDED.level),
      ins_ledger AS (INSERT INTO ledger_entries (player_id, amount, kind, reference_id) SELECT player_id, amt, kind, ref FROM (SELECT 1 AS ord, player_id, -spent AS amt, 'purchase'::text AS kind, ${idempotencyKey}::text AS ref FROM checked WHERE can_buy UNION ALL SELECT 2 AS ord, player_id, credited AS amt, 'collect'::text AS kind, ${`purchase:${idempotencyKey}`}::text AS ref FROM checked WHERE can_buy AND credited <> 0 ORDER BY ord) rows)
      SELECT c.next_level AS level, c.spent::text AS spent, c.credited::text AS credited, c.can_buy AS "canBuy", u.balance::text AS balance, u."lifetimeEarned"::text AS "lifetimeEarned", u.rate::text AS rate, u."collectedAt" AS "collectedAt" FROM checked c LEFT JOIN upd_res u ON TRUE
    `);
    const row = exec.rows[0] as { level: number; spent: string; credited: string; canBuy: boolean; balance: string | null; lifetimeEarned: string | null; rate: string | null; collectedAt: Date | string | null } | undefined;
    const result: PurchaseResult = !row ? { ok: false, reason: "resource_not_found" }
      : !row.canBuy ? { ok: false, reason: row.level > maximumBuildingLevel ? "max_level_reached" : "insufficient_funds" }
      : { ok: true, building: input.building, level: row.level, spent: row.spent, credited: row.credited, balance: row.balance!, lifetimeEarned: row.lifetimeEarned!, rate: row.rate!, collectedAt: row.collectedAt instanceof Date ? row.collectedAt : new Date(row.collectedAt!) };
    const [saved] = await tx.update(purchaseCommands).set({ result }).where(and(eq(purchaseCommands.playerId, playerId), eq(purchaseCommands.key, idempotencyKey))).returning({ key: purchaseCommands.key });
    if (!saved) throw new Error("Reserved purchase command disappeared");
    return result;
  });
}

export type PlayerDependencies = {
  purchase: (playerId: string, input: PurchaseInput, key: string) => Promise<PurchaseResult>;
  collect: (playerId: string) => Promise<CollectResult>;
  verifyAccessToken: VerifyAccessToken;
  findPlayerState: (playerId: string) => Promise<PlayerState | null>;
};
const purchaseFailureStatus = { player_not_found: 404, resource_not_found: 404, insufficient_funds: 409, max_level_reached: 409, idempotency_key_reused: 409 } as const;

export function createPlayerRouter(deps: PlayerDependencies, rateLimiter: RequestHandler) {
  const router = Router();
  router.use(createAuthentication(deps.verifyAccessToken), rateLimiter);
  router.get("/me", async (req, res) => {
    if (!req.auth) return void res.status(401).json({ error: "unauthorized" });
    const state = await deps.findPlayerState(req.auth.sub);
    if (!state) return void res.status(404).json({ error: "player_state_not_found" });
    res.set("Cache-Control", "no-store").json(state);
  });
  router.post("/collect", async (req, res) => {
    if (!req.auth) return void res.status(401).json({ error: "unauthorized" });
    const b: unknown = req.body;
    if (b !== undefined && (typeof b !== "object" || b === null || Array.isArray(b) || Object.keys(b).length !== 0)) return void res.status(400).json({ error: "invalid_input" });
    const r = await deps.collect(req.auth.sub);
    if (!r.ok) return void res.status(404).json({ error: r.reason });
    const { ok: _, ...collection } = r;
    res.set("Cache-Control", "no-store").json(collection);
  });
  router.post("/purchases", async (req, res) => {
    if (!req.auth) return void res.status(401).json({ error: "unauthorized" });
    const b: unknown = req.body;
    const key = req.get("Idempotency-Key");
    if (typeof key !== "string" || !purchaseKeyRe.test(key) || typeof b !== "object" || b === null || Array.isArray(b) || Object.keys(b).length !== 1) return void res.status(400).json({ error: "invalid_input" });
    const building = (b as { building?: unknown }).building;
    if (building !== "mine" && building !== "forge") return void res.status(400).json({ error: "invalid_input" });
    const r = await deps.purchase(req.auth.sub, { building }, key);
    if (!r.ok) return void res.status(purchaseFailureStatus[r.reason]).json({ error: r.reason });
    const { ok: _, ...purchased } = r;
    res.set("Cache-Control", "no-store").status(200).json(purchased);
  });
  return router;
}
