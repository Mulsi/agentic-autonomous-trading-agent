# M3.1 Gap tolerance and exits on quarantined bars (lean mode)

Read `factory/backlog.md` › Lean MVP path. This is a small fix. The only required tests are the two focused cases listed below. Register any new spec file in `tests.json`, and do not edit `CLAUDE.md` or `factory/` (except `build.md`).

## Problem (first train replay, `reports/replay-trend_continuation-m2-1-train.md`)

- **Most evaluations are skipped.** 991,173 of about 1.31M symbol evaluations returned `data_unknown`. `closedTail` in `src/strategy/evaluate.ts` rejects a symbol when there is any gap in its 300×15m or 1200×1h lookback. About 2,884 bars were quarantined as outliers during the backfill, and each one blocks its symbol for up to 50 days.
- **Crash bars can hide stop hits.** While a position is open, the replay skips quarantined bars ("Missing 15m bars while a position was open: 5").

## Fix

1. **Gap tolerance in `evaluate.ts`.**
   - The lookback may contain missing slots, with two limits:
     - (a) none in the most recent bars: the last 4×15m and the last 2×1h
     - (b) at most a provisional fraction of the lookback span missing (`maxLookbackGapFraction`, default 0.02, in `STRATEGY_PARAMS`, marked provisional)
   - Indicators run on the bars that are present. Never fill in, interpolate or invent a bar.
   - The staleness check is unchanged: the last bar must be the latest closed slot.
   - Live (M6) and replay call the same code (D13).
2. **Exits see quarantined bars.**
   - The replay loads the `outlier` rows from `market_data_quarantine` for the replay range. They hold the raw line, so re-parse it with `normalizeKlineRow`.
   - When a 15m slot is missing while a position is open, use the quarantined candle for that slot in `exits.ts` only, never for signals or entries.
   - Report how many exits came from a quarantined bar.
3. **Bump the strategy version** to `trend_continuation-m2-2`, so the new stats are new rows.

## Required tests

- `evaluateAt`: a single missing slot deep in the lookback still evaluates; a missing slot within the last 4×15m bars returns `data_unknown`.
- Replay: with a position open, a quarantined crash bar that crosses the stop triggers the stop.

## Done when

`pnpm test`, `pnpm lint` and `pnpm build` pass. `pnpm test:db` passes against the main Postgres on 127.0.0.1:55432, using throwaway `trader_test_*` databases only. Do not run the real replay; the orchestrator does that.
