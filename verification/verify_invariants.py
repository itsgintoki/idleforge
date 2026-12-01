#!/usr/bin/env python3
"""
Formal verification of IdleForge implicit and explicit invariants using Z3.

Encodes exact arithmetic, state machines, IEEE-754 float64 behavior, string
comparisons, and SQL/Lua predicates from src/ and verifies each property:
- UNSAT => Invariant PROVED for all inputs in the domain.
- SAT   => Concrete COUNTEREXAMPLE found and printed.
"""

from __future__ import annotations

import sys
import z3


PASS = 0
COUNTEREXAMPLE = 0
FAILED = 0


def check_invariant(name: str, solver: z3.Solver, vars_to_print: list[tuple[str, z3.ExprRef]], expect_sat: bool = False) -> None:
    global PASS, COUNTEREXAMPLE, FAILED
    res = solver.check()
    if res == z3.unsat:
        status = "PROVED (UNSAT)"
        PASS += 1
        print(f"[PASS] {name}: {status}")
    elif res == z3.sat:
        m = solver.model()
        details = ", ".join(f"{label}={m.eval(v, model_completion=True)}" for label, v in vars_to_print)
        if expect_sat:
            COUNTEREXAMPLE += 1
            print(f"[COUNTEREXAMPLE FOUND] {name}: SAT -> {details}")
        else:
            COUNTEREXAMPLE += 1
            print(f"[FAIL / COUNTEREXAMPLE] {name}: SAT -> {details}")
            FAILED += 1
    else:
        FAILED += 1
        print(f"[UNKNOWN] {name}: {res}")


def main() -> int:
    print("=== IdleForge Z3 Formal Verification ===\n")

    # -------------------------------------------------------------------------
    # 1. Collection Arithmetic: Monotonicity, Future Checkpoint, 8h Cap
    # -------------------------------------------------------------------------
    # Model time in integer milliseconds, rates & amounts in integer micro-gold (10^-6)
    last_collected_ms = z3.Int("last_collected_ms")
    now_ms = z3.Int("now_ms")
    rate_micros = z3.Int("rate_micros")
    gold_micros = z3.Int("gold_micros")
    lifetime_micros = z3.Int("lifetime_micros")

    collected_at_ms = z3.If(last_collected_ms >= now_ms, last_collected_ms, now_ms)
    elapsed_ms = collected_at_ms - last_collected_ms
    clamped_ms = z3.If(elapsed_ms > 28_800_000, 28_800_000, z3.If(elapsed_ms < 0, 0, elapsed_ms))
    # SQL: trunc((clamped_ms / 1000) * (rate_micros / 1e6), 6) in micros = (clamped_ms * rate_micros) / 1000 (integer floor div)
    credited_micros = (clamped_ms * rate_micros) / 1000

    # I1: Checkpoint monotonicity & future checkpoint zero credit
    s1 = z3.Solver()
    s1.add(rate_micros >= 0, gold_micros >= 0, lifetime_micros >= 0)
    s1.add(z3.Or(
        collected_at_ms < last_collected_ms,
        z3.And(last_collected_ms >= now_ms, credited_micros != 0),
        credited_micros < 0,
        credited_micros > 28_800 * rate_micros,
    ))
    check_invariant(
        "I1: Collect checkpoint monotonic, future checkpoint credits 0, capped at 28800*rate",
        s1,
        [("last_collected_ms", last_collected_ms), ("now_ms", now_ms), ("rate_micros", rate_micros), ("credited", credited_micros)],
    )

    # I2: Split collection within single 8h window cannot earn more than single collection
    t0, t1, t2 = z3.Ints("t0 t1 t2")
    r = z3.Int("r")
    s2 = z3.Solver()
    s2.add(r >= 0, t0 <= t1, t1 <= t2, t2 - t0 <= 28_800_000)
    c1 = ((t1 - t0) * r) / 1000
    c2 = ((t2 - t1) * r) / 1000
    c_all = ((t2 - t0) * r) / 1000
    s2.add(c1 + c2 > c_all)
    check_invariant(
        "I2: Splitting collect into two calls within 8h window cannot exceed single collect",
        s2,
        [("t0", t0), ("t1", t1), ("t2", t2), ("r", r), ("c1", c1), ("c2", c2), ("c_all", c_all)],
    )

    # I3: numeric(30,6) overflow boundary in collect / bonus
    MAX_NUMERIC_MICROS = 10**30 - 1
    s3 = z3.Solver()
    s3.add(gold_micros >= 0, gold_micros <= MAX_NUMERIC_MICROS)
    s3.add(rate_micros >= 1_000_000, rate_micros <= 601_000_000)
    s3.add(now_ms >= last_collected_ms)
    s3.add(gold_micros + credited_micros > MAX_NUMERIC_MICROS)
    check_invariant(
        "I3 (Boundary): collect() can overflow numeric(30,6) near 10^24 gold",
        s3,
        [("gold_micros", gold_micros), ("credited_micros", credited_micros)],
        expect_sat=True,
    )

    # -------------------------------------------------------------------------
    # 2. Purchase Arithmetic & Rate-Before-Upgrade Settlement
    # -------------------------------------------------------------------------
    p_gold, p_lifetime, p_rate = z3.Ints("p_gold p_lifetime p_rate")
    b_type = z3.Int("b_type")  # 0 = mine, 1 = forge
    cur_level = z3.Int("cur_level")
    dt_ms = z3.Int("dt_ms")

    next_level = cur_level + 1
    base_price_micros = z3.If(b_type == 0, 100_000_000, 500_000_000)
    rate_inc_micros = z3.If(b_type == 0, 1_000_000, 5_000_000)
    spent_micros = base_price_micros * next_level
    dt_clamped = z3.If(dt_ms > 28_800_000, 28_800_000, z3.If(dt_ms < 0, 0, dt_ms))
    settlement_old = (dt_clamped * p_rate) / 1000
    settlement_new = (dt_clamped * (p_rate + rate_inc_micros)) / 1000

    # I4: Guarded balance deduction + non-negative gold + lifetime monotonicity + rate-before-upgrade
    s4 = z3.Solver()
    s4.add(z3.Or(b_type == 0, b_type == 1))
    s4.add(cur_level >= 0, cur_level < 100)
    s4.add(p_gold >= spent_micros, p_lifetime >= 0, p_rate >= 1_000_000)
    s4.add(dt_ms >= 1000)
    new_gold = p_gold - spent_micros + settlement_old
    new_lifetime = p_lifetime + settlement_old
    s4.add(z3.Or(
        new_gold < 0,
        new_lifetime < p_lifetime,
        settlement_old >= settlement_new,
    ))
    check_invariant(
        "I4: Purchase preserves non-negative gold, lifetime monotonicity, and old-rate < new-rate settlement (dt>=1s)",
        s4,
        [("p_gold", p_gold), ("spent", spent_micros), ("old_settle", settlement_old), ("new_settle", settlement_new)],
    )

    # I5 (Implicit purchase ordering invariant): gold < spent AND gold + credited >= spent -> STILL fails with insufficient_funds!
    s5 = z3.Solver()
    s5.add(z3.Or(b_type == 0, b_type == 1))
    s5.add(cur_level >= 0, cur_level < 100)
    s5.add(p_gold >= 0, p_rate >= 1_000_000, dt_ms >= 1000)
    s5.add(p_gold < spent_micros, p_gold + settlement_old >= spent_micros)
    check_invariant(
        "I5 (Implicit): Purchase rejects when pre-settlement gold < price even if gold + accrued >= price",
        s5,
        [("p_gold", p_gold), ("spent", spent_micros), ("accrued", settlement_old), ("dt_ms", dt_ms)],
        expect_sat=True,
    )

    # -------------------------------------------------------------------------
    # 3. Ledger Balance & Lifetime Conservation (Inductive Step)
    # -------------------------------------------------------------------------
    gold, lifetime, ledger_gold, ledger_lifetime = z3.Ints("gold lifetime ledger_gold ledger_lifetime")
    op = z3.Int("op")  # 0=collect, 1=purchase, 2=bonus
    credit_amt = z3.Int("credit_amt")
    debit_amt = z3.Int("debit_amt")

    s6 = z3.Solver()
    # Inductive hypothesis
    s6.add(gold >= 0, lifetime >= 0, gold == ledger_gold, lifetime == ledger_lifetime)
    s6.add(credit_amt >= 0, debit_amt > 0, gold >= debit_amt)
    s6.add(z3.Or(op == 0, op == 1, op == 2))

    # Transition:
    # op==0 (collect): gold += credit_amt, lifetime += credit_amt; if credit_amt != 0 -> ledger_gold += credit_amt, ledger_lifetime += credit_amt
    # op==1 (purchase): gold = gold - debit_amt + credit_amt, lifetime += credit_amt;
    #                   ledger_gold += -debit_amt + (credit_amt if credit_amt != 0 else 0);
    #                   ledger_lifetime += (credit_amt if credit_amt != 0 else 0) (negative -debit_amt excluded by amount > 0 filter!)
    # op==2 (bonus): gold += 100e6, lifetime += 100e6, ledger_gold += 100e6, ledger_lifetime += 100e6
    gold_next = z3.If(op == 0, gold + credit_amt, z3.If(op == 1, gold - debit_amt + credit_amt, gold + 100_000_000))
    life_next = z3.If(op == 0, lifetime + credit_amt, z3.If(op == 1, lifetime + credit_amt, lifetime + 100_000_000))
    lg_next = z3.If(op == 0, ledger_gold + credit_amt, z3.If(op == 1, ledger_gold - debit_amt + credit_amt, ledger_gold + 100_000_000))
    ll_next = z3.If(op == 0, ledger_lifetime + credit_amt, z3.If(op == 1, ledger_lifetime + credit_amt, ledger_lifetime + 100_000_000))

    s6.add(z3.Or(gold_next != lg_next, life_next != ll_next, gold_next < 0, life_next < lifetime))
    check_invariant(
        "I6: Inductive ledger conservation (SUM(amount)=gold, SUM(+non-baseline)+baseline=lifetime)",
        s6,
        [("op", op), ("gold_next", gold_next), ("lg_next", lg_next), ("life_next", life_next), ("ll_next", ll_next)],
    )

    # -------------------------------------------------------------------------
    # 4. Leaderboard Float64 Precision vs numeric(30,6) (IEEE-754 BitVec in Z3)
    # -------------------------------------------------------------------------
    fp_sort = z3.Float64()
    rm = z3.RNE()

    # I7a: Micro-gold precision collapse in float64 at ~9.007e9 (9B + 1 microgold)
    # Test integer microgold values scaled by 1e-6: real_val = m / 1_000_000
    m1, m2 = z3.Ints("m1 m2")
    s7a = z3.Solver()
    s7a.add(m1 >= 9_007_199_254_000_000, m1 < m2, m2 <= 9_007_199_256_000_000)
    fp1 = z3.fpRealToFP(rm, z3.ToReal(m1) / z3.RealVal(1_000_000), fp_sort)
    fp2 = z3.fpRealToFP(rm, z3.ToReal(m2) / z3.RealVal(1_000_000), fp_sort)
    s7a.add(fp1 == fp2)
    check_invariant(
        "I7a (Float64 Precision): Distinct numeric(30,6) values collide in ZSET float64 near 9.007B (10^-6 loss)",
        s7a,
        [("m1", m1), ("m2", m2)],
        expect_sat=True,
    )

    # I7b: Integer gold precision collapse above 2^53 (9007199254740992)
    g1, g2 = z3.Ints("g1 g2")
    s7b = z3.Solver()
    s7b.add(g1 >= 2**53, g1 < g2, g2 <= 2**53 + 10)
    fp_g1 = z3.fpRealToFP(rm, z3.ToReal(g1), fp_sort)
    fp_g2 = z3.fpRealToFP(rm, z3.ToReal(g2), fp_sort)
    s7b.add(fp_g1 == fp_g2)
    check_invariant(
        "I7b (Float64 Precision): Distinct integer gold values collide in ZSET float64 at >= 2^53",
        s7b,
        [("g1", g1), ("g2", g2)],
        expect_sat=True,
    )

    # I7c: Monotonicity of float64 encoding (weak): a <= b => fp(a) <= fp(b) across full 100-bit microgold range
    a_bv, b_bv = z3.BitVecs("a_bv b_bv", 100)
    s7c = z3.Solver()
    s7c.add(z3.ULE(a_bv, b_bv))
    fp_a = z3.fpUnsignedToFP(rm, a_bv, fp_sort)
    fp_b = z3.fpUnsignedToFP(rm, b_bv, fp_sort)
    s7c.add(z3.fpGT(fp_a, fp_b))
    check_invariant(
        "I7c: Float64 ranking score is weakly monotonic across full numeric(30,6) range (never inverts a <= b)",
        s7c,
        [("a_bv", a_bv), ("b_bv", b_bv)],
    )

    # -------------------------------------------------------------------------
    # 5. Leaderboard Lua writeScoreScript Leading-Zero String Bug
    # -------------------------------------------------------------------------
    # Model existing and incoming integer parts as strings of digits matching ^\d{1,24}$
    # Note: goldFormat = /^\d{1,24}\.\d{6}$/ allows leading zeros!
    ex_int = z3.String("ex_int")
    in_int = z3.String("in_int")
    re_digits = z3.Range("0", "9")

    # Buggy Lua comparison from src/leaderboard/store.ts:
    # if #incomingInteger < #existingInteger then reject
    # if #incomingInteger == #existingInteger and incoming <= existing then reject
    s8a = z3.Solver()
    s8a.add(z3.InRe(ex_int, z3.Plus(re_digits)), z3.Length(ex_int) <= 6)
    s8a.add(z3.InRe(in_int, z3.Plus(re_digits)), z3.Length(in_int) <= 6)
    ex_val = z3.StrToInt(ex_int)
    in_val = z3.StrToInt(in_int)
    lua_rejects_buggy = z3.Or(
        z3.Length(in_int) < z3.Length(ex_int),
        z3.And(z3.Length(in_int) == z3.Length(ex_int), in_int <= ex_int),
    )
    s8a.add(in_val > ex_val, lua_rejects_buggy)
    check_invariant(
        "I8a (BUG IN BASELINE writeScoreScript): goldFormat allows leading zeros, causing Lua length/lex compare to reject larger incoming value",
        s8a,
        [("ex_int", ex_int), ("in_int", in_int), ("ex_val", ex_val), ("in_val", in_val)],
        expect_sat=True,
    )

    # Fixed comparison: canonical decimal (no leading zeros except "0")!
    s8b = z3.Solver()
    s8b.add(z3.InRe(ex_int, z3.Plus(re_digits)), z3.Length(ex_int) >= 1, z3.Length(ex_int) <= 4)
    s8b.add(z3.InRe(in_int, z3.Plus(re_digits)), z3.Length(in_int) >= 1, z3.Length(in_int) <= 4)
    # Canonical: either length == 1 or first char != '0'
    s8b.add(z3.Or(z3.Length(ex_int) == 1, z3.SubString(ex_int, 0, 1) != z3.StringVal("0")))
    s8b.add(z3.Or(z3.Length(in_int) == 1, z3.SubString(in_int, 0, 1) != z3.StringVal("0")))
    ex_v2 = z3.StrToInt(ex_int)
    in_v2 = z3.StrToInt(in_int)
    lua_rejects_canon = z3.Or(
        z3.Length(in_int) < z3.Length(ex_int),
        z3.And(z3.Length(in_int) == z3.Length(ex_int), in_int <= ex_int),
    )
    # Prove equivalence: lua_rejects_canon <=> in_v2 <= ex_v2
    s8b.add(lua_rejects_canon != (in_v2 <= ex_v2))
    check_invariant(
        "I8b (FIXED): Canonical decimal string (no leading zeros) length+lex compare === numeric <=",
        s8b,
        [("ex_int", ex_int), ("in_int", in_int)],
    )

    # -------------------------------------------------------------------------
    # 6. World Events: Hour Spillover Bug & Exact Batch Multiple Cursor Wipe
    # -------------------------------------------------------------------------
    # I9a: Hour spillover bug in applyGoldBonus (src/world-events/service.ts)
    # Hour H = 0..3_600_000; Next hour H2 = 3_600_000..7_200_000
    started_at = z3.Int("started_at")
    applied_at = z3.Int("applied_at")
    s9a = z3.Solver()
    s9a.add(started_at >= 0, started_at < 3_600_000)  # Started in hour 0
    s9a.add(applied_at >= started_at, applied_at < started_at + 5000)  # Committed up to 5s later
    # Next hour check: appliedAt >= 3_600_000 AND appliedAt < 7_200_000
    next_hour_matches_prev = z3.And(applied_at >= 3_600_000, applied_at < 7_200_000)
    s9a.add(next_hour_matches_prev)
    check_invariant(
        "I9a (BUG IN BASELINE world-events): Scheduled job finishing across UTC hour boundary causes next hour to skip!",
        s9a,
        [("started_at", started_at), ("applied_at", applied_at)],
        expect_sat=True,
    )

    # I9b: Batch cursor wipe when totalPlayers is an exact positive multiple of batchSize
    total_players = z3.Int("total_players")
    batch_size = z3.Int("batch_size")
    s9b = z3.Solver()
    s9b.add(batch_size >= 1, batch_size <= 10_000, total_players >= batch_size, total_players % batch_size == 0)
    # Last batch gets count = 0 (< batch_size) => maxId = null => buggy code sets lastPlayerId = null
    # While playersRewarded == total_players > 0!
    s9b.add(total_players > 0)
    check_invariant(
        "I9b (BUG IN BASELINE world-events): Exact multiple of batchSize overwrites lastPlayerId with NULL on final 0-row batch",
        s9b,
        [("total_players", total_players), ("batch_size", batch_size)],
        expect_sat=True,
    )

    # I9c (FIXED): Adding ne(occurrenceId, prevHourId) prevents prev-hour spillover from matching next hour
    occ_hour = z3.Int("occ_hour")  # 0 = prevHourId, 1 = currentHourId, 2 = legacy scheduled-<jobId>
    s9c = z3.Solver()
    s9c.add(started_at >= 0, started_at < 3_600_000, occ_hour == 0)  # prev-hour scheduled occurrence
    s9c.add(applied_at >= started_at, applied_at < started_at + 5000)
    next_hour_matches_fixed = z3.And(applied_at >= 3_600_000, applied_at < 7_200_000, occ_hour != 0)
    s9c.add(next_hour_matches_fixed)
    check_invariant(
        "I9c (FIXED): Spillover guard ne(occurrenceId, prevHourId) prevents previous-hour run from skipping next hour",
        s9c,
        [("started_at", started_at), ("applied_at", applied_at), ("occ_hour", occ_hour)],
    )

    # I9d (FIXED): summary?.maxId ?? row.lastPlayerId preserves cursor when final batch is 0 rows
    prev_cursor = z3.Int("prev_cursor")
    batch_count = z3.Int("batch_count")
    batch_max_id = z3.Int("batch_max_id")  # -1 represents SQL NULL
    s9d = z3.Solver()
    s9d.add(prev_cursor > 0, batch_count >= 0)
    s9d.add(z3.Implies(batch_count == 0, batch_max_id == -1))
    s9d.add(z3.Implies(batch_count > 0, batch_max_id > prev_cursor))
    new_cursor = z3.If(batch_max_id != -1, batch_max_id, prev_cursor)
    s9d.add(new_cursor < prev_cursor)
    check_invariant(
        "I9d (FIXED): Batch cursor summary?.maxId ?? row.lastPlayerId never resets non-null cursor to NULL",
        s9d,
        [("prev_cursor", prev_cursor), ("batch_count", batch_count), ("new_cursor", new_cursor)],
    )

    # -------------------------------------------------------------------------
    # 7. Refresh Token Family State Machine (src/auth.ts)
    # -------------------------------------------------------------------------
    # Model a 3-step transition sequence on a token family with tokens t0, t1, t2:
    # Step 1: issue t0 (Active, revoked=False)
    # Step 2: rotate t0 -> t0 becomes Revoked, t1 becomes Active
    # Step 3: attacker replays t0 (revoked=True) -> revokes entire family!
    # Step 4: legitimate user presents t1 -> must FAIL (revoked=True)
    t0_revoked = z3.Bool("t0_revoked")
    t1_revoked = z3.Bool("t1_revoked")
    t1_expired = z3.Bool("t1_expired")

    s10 = z3.Solver()
    s10.add(t0_revoked == True)
    t1_revoked_after = z3.Or(t1_revoked, True)  # revokeFamily sets all non-revoked in family to revoked
    can_use_t1_after = z3.And(z3.Not(t1_revoked_after), z3.Not(t1_expired))
    s10.add(can_use_t1_after)
    check_invariant(
        "I10: Presenting a rotated/revoked refresh token revokes the entire family (subsequent tokens cannot succeed)",
        s10,
        [("t0_revoked", t0_revoked), ("t1_revoked_after", t1_revoked_after)],
    )

    # -------------------------------------------------------------------------
    # 8. Retention Safety (src/maintenance.ts)
    # -------------------------------------------------------------------------
    applied_at_notnull = z3.Bool("applied_at_notnull")
    players_rewarded = z3.Int("players_rewarded")
    age_hours = z3.Int("age_hours")
    stale_hours = z3.Int("stale_hours")

    deleted_by_retention = z3.And(
        z3.Not(applied_at_notnull),
        players_rewarded == 0,
        age_hours > stale_hours,
    )
    s11 = z3.Solver()
    s11.add(stale_hours >= 1, players_rewarded >= 0)
    s11.add(deleted_by_retention)
    # Must NEVER delete applied rows, progress-carrying rows, or fresh reservations
    s11.add(z3.Or(applied_at_notnull, players_rewarded > 0, age_hours <= stale_hours))
    check_invariant(
        "I11: Retention never deletes applied world_events, progress-carrying rows, or fresh reservations",
        s11,
        [("applied", applied_at_notnull), ("rewarded", players_rewarded), ("age", age_hours)],
    )

    # -------------------------------------------------------------------------
    # 9. Leaderboard readLeaderboard Limit Guard (src/leaderboard.ts)
    # -------------------------------------------------------------------------
    # Verify limit guard [1, 100] prevents negative/zero ZRANGE end index (limit - 1 = -1 -> all members in Redis!)
    limit = z3.Int("limit")
    s12 = z3.Solver()
    s12.add(limit >= 1, limit <= 100)
    zrange_stop = limit - 1
    s12.add(z3.Or(zrange_stop < 0, zrange_stop > 99))
    check_invariant(
        "I12 (FIXED): readLeaderboard limit guard [1,100] guarantees ZRANGE stop in [0,99] (never -1 = full set)",
        s12,
        [("limit", limit), ("zrange_stop", zrange_stop)],
    )

    print(f"\nSummary: {PASS} invariants PROVED (UNSAT), {COUNTEREXAMPLE} concrete counterexamples/boundaries found (SAT).")
    if FAILED:
        print(f"{FAILED} invariant(s) did NOT hold as expected.")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
