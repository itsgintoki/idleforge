import { sql } from "drizzle-orm";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { Database } from "./infra.js";

const retentionLockKey = "idleforge:retention";
async function deleteInBatches(client: PoolClient, statement: string, param: number, batchSize: number): Promise<number> {
  let total = 0;
  for (;;) {
    const deleted = (await client.query(statement, [param, batchSize])).rowCount ?? 0;
    total += deleted;
    if (deleted < batchSize) return total;
  }
}

export async function runRetention(
  pool: Pool, options: { purchaseCommandRetentionDays: number; staleReservationHours: number; batchSize?: number },
): Promise<{ skipped: boolean; purchaseCommands: number; staleWorldEvents: number }> {
  if (!Number.isInteger(options.purchaseCommandRetentionDays) || options.purchaseCommandRetentionDays < 1 || !Number.isInteger(options.staleReservationHours) || options.staleReservationHours < 1) {
    throw new RangeError("Retention windows must be positive integers");
  }
  const batchSize = options.batchSize ?? 5000, client = await pool.connect();
  let locked = false;
  try {
    locked = (await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)::bigint) AS locked", [retentionLockKey])).rows[0]?.locked === true;
    if (!locked) return { skipped: true, purchaseCommands: 0, staleWorldEvents: 0 };
    const purchaseCommands = await deleteInBatches(client, `DELETE FROM purchase_commands WHERE ctid IN (SELECT ctid FROM purchase_commands WHERE created_at < clock_timestamp() - ($1::int * interval '1 day') LIMIT $2)`, options.purchaseCommandRetentionDays, batchSize);
    const staleWorldEvents = await deleteInBatches(client, `DELETE FROM world_events WHERE ctid IN (SELECT ctid FROM world_events WHERE applied_at IS NULL AND players_rewarded = 0 AND created_at < clock_timestamp() - ($1::int * interval '1 hour') LIMIT $2)`, options.staleReservationHours, batchSize);
    return { skipped: false, purchaseCommands, staleWorldEvents };
  } finally {
    if (locked) await client.query("SELECT pg_advisory_unlock(hashtext($1)::bigint)", [retentionLockKey]).catch(() => undefined);
    client.release();
  }
}

export type LedgerMismatch = { playerId: string; gold: string; lifetimeGoldEarned: string; ledgerGold: string; ledgerLifetime: string };
const mismatchSchema = z.object({ playerId: z.uuid(), gold: z.string(), lifetimeGoldEarned: z.string(), ledgerGold: z.string(), ledgerLifetime: z.string(), total: z.number().int().nonnegative().optional() });

export async function verifyLedger(db: Database): Promise<{ ok: true; playersChecked: number } | { ok: false; mismatches: number; sample: LedgerMismatch[] }> {
  const result = await db.execute(sql`
    WITH mismatches AS (
      SELECT r.player_id AS "playerId", r.gold, r.lifetime_gold_earned AS "lifetimeGoldEarned",
             COALESCE(SUM(l.amount) FILTER (WHERE l.reference_id IS DISTINCT FROM 'migration:lifetime-baseline'), 0) AS "ledgerGold",
             COALESCE(SUM(l.amount) FILTER (WHERE l.kind <> 'baseline' AND l.amount > 0), 0) + COALESCE(SUM(l.amount) FILTER (WHERE l.reference_id = 'migration:lifetime-baseline'), 0) AS "ledgerLifetime"
      FROM player_resources r LEFT JOIN ledger_entries l ON l.player_id = r.player_id
      GROUP BY r.player_id, r.gold, r.lifetime_gold_earned
      HAVING COALESCE(SUM(l.amount) FILTER (WHERE l.reference_id IS DISTINCT FROM 'migration:lifetime-baseline'), 0) <> r.gold
          OR COALESCE(SUM(l.amount) FILTER (WHERE l.kind <> 'baseline' AND l.amount > 0), 0) + COALESCE(SUM(l.amount) FILTER (WHERE l.reference_id = 'migration:lifetime-baseline'), 0) <> r.lifetime_gold_earned
    )
    SELECT *, count(*) OVER ()::int AS total FROM mismatches ORDER BY "playerId" LIMIT 20
  `);
  const rows = result.rows.map((row) => mismatchSchema.parse(row));
  if (rows.length === 0) {
    const countResult = await db.execute(sql`SELECT count(*)::int AS count FROM player_resources`);
    return { ok: true, playersChecked: Number((countResult.rows[0] as { count: number } | undefined)?.count ?? 0) };
  }
  return { ok: false, mismatches: rows[0]?.total ?? rows.length, sample: rows.map(({ total: _, ...m }) => m) };
}
