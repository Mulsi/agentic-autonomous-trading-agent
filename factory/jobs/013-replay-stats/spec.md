# M3 Replay, exits and EV stats (lean mode)

Lean mode: read `factory/backlog.md` › Lean MVP path. Write no broad unit tests. The required focused tests:
- The exit logic in item 1: stop first when both stop and target are touched in one bar; TP1, TP2, trail and time stop; a gap through the stop fills at the open.
- EV is UNKNOWN for a bucket with fewer than `min_samples`.
- No look-ahead in replay: entries fill at the next bar's open, never the signal bar.

Register any new spec file in `tests.json`; you may edit `tests.json` for that. Do not edit `CLAUDE.md` or `factory/` (except `build.md`). Existing suites must still pass.

Follow `SLICE_1_PLAN.md` §5 S6, D6, D14, and §8 for the costs, `stats_min_samples` and the exit geometry. Use §5 S10a for the exit rules. Logic used by both replay and live is pure TypeScript, written once (D13). Money is `Decimal`.

## Build

1. **`src/positions/exits.ts`.** Pure deterministic exits, shared with M4's live paper broker:
   - initial stop, TP1 and TP2 (§8 R multiples), ATR trail after TP1, and the time stop
   - per-bar update over 15m bars
   - the conservative intrabar tie-break: stop first
   Partial exits follow §8 or §5 S10a. Any value they lack goes in a provisional params constant.
2. **`src/stats/fill-model.ts`.** Entry at the next 15m bar's open plus slippage plus fee. Exits at the stop or target price, or at the open when the bar gaps past it, minus slippage and fee. Costs come from §8. If §8 lacks one, it is a provisional param listed in `build.md`.
3. **`src/stats/replay.ts`** with a CLI entry `src/replay.ts` and a `pnpm replay` script.
   - It reads the stored candles, 15m and 1h, for the D3 universe from the database, read-only.
   - It walks time in 15m steps, calls M2's `evaluateAt(t, …)` (the same code as live), opens simulated positions for candidates, and manages them with `exits.ts`.
   - One position per symbol at a time, no pyramiding (§11.1).
   - It honours the 48-entries-per-asset rolling-24h ceiling.
   - It records each trade with its market regime, asset regime, `signal_close_ms` and whether that signal bar closed inside the D14 window (19:00–08:00 Europe/Ljubljana, DST-correct).
   - **Splits** per §5 S6: train 2022-01 → 2024-06, validation 2024-07 → 2025-06, test 2025-07 → 2026-09. `--split train|validation|test`. Running `test` needs `--i-understand-test-runs-once`, and it records in the DB that test ran for this `strategy_version`; a second test run for the same version refuses.
   - **Performance:** a full train replay over 15 symbols should finish in under about 30 minutes. Cache indicator series per symbol or compute them incrementally if `evaluateAt` is too slow. The results must stay identical to calling `evaluateAt`.
4. **`strategy_stats` table** via `pnpm db:generate` and a committed migration (this needs human approval at merge). Key it per `(strategy_version, split, window_filter, market_regime, asset_regime)`, with n, win rate, avg win R, avg loss R, expectancy R, cost assumptions, data range and `provisional: true`. The replay writes it, D14-filtered and unfiltered.
5. **`src/stats/ev.ts`.** `evFor(strategyVersion, marketRegime, assetRegime, geometry)` returns EV in R and in quote, net of costs, from the D14-filtered train stats. Below `stats_min_samples` it returns UNKNOWN.
6. **Report.** The replay writes `reports/replay-<strategy_version>-<split>.md` with:
   - an overall summary: trades, win rate, expectancy R, total R, max drawdown in R, profit factor
   - per-regime buckets
   - per symbol
   - D14-filtered against unfiltered
   - cost assumptions
   - the survivorship-bias warning
   Add `reports/` to `.gitignore`.

## Done when

`pnpm test`, `pnpm lint` and `pnpm build` pass. `pnpm test:db` and `pnpm test:e2e` pass against the main compose Postgres, which is already on 127.0.0.1:55432. Don't run `make db-up` in the worktree: the main checkout's container holds the port, and the DB tests use throwaway `trader_test_*` databases only. `build.md` gives the exact replay commands and lists every provisional value.
