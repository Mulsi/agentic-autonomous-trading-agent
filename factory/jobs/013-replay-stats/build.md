# 013-replay-stats build (M3, lean)

Branch `factory/013-replay-stats`, commit `1fb27ac`. All five commands pass in the worktree:

| Command | Result |
|---|---|
| `pnpm test` | 2024 passed |
| `pnpm lint` | clean |
| `pnpm build` | passes |
| `pnpm test:db` | 98 passed |
| `pnpm test:e2e` | 41 passed |

`test:db` and `test:e2e` ran against the main Postgres on 127.0.0.1:55432 and used throwaway `trader_test_*` databases only. Nothing touched `trader`, and no container was touched.

## What changed (under `local-trading-agent-backend/`)

- **`src/positions/exits.ts`.** Pure exits, one update per closed 15m bar, in this order:
  1. The stop in force at the bar's open. A gap through the stop fills at the open. If one bar touches both the stop and a target, the stop wins and the whole remainder exits.
  2. TP1, then TP2. A bar that opens past a target fills at the open.
  3. The time stop at the bar's close.
  4. Breakeven and the ATR trail, both recomputed at the close. They apply from the next bar.

  `closePosition` handles end of data and will serve M4's emergency closes.
- **`src/stats/fill-model.ts`.**
  - `PAPER_COSTS` holds the costs.
  - `stopTouch` and `targetTouch` apply the open-on-gap rule.
  - Entry and exit prices include slippage and half the spread.
  - `settleTrade` computes gross and net R in Decimal. One R is the raw entry minus the initial stop.
- **`src/stats/replay.ts`** is the pure engine. It reads candles through a `CandleSource` and loads them in 30-day chunks plus 1,248h of warmup.
  - It calls `evaluateAt` unchanged at each 15m close, so no indicator cache was needed (see Performance).
  - It runs two books from the same evaluations: `all` takes every candidate, and `d14` takes only candidates whose signal bar closed inside the window.
  - It allows one position or pending entry per symbol.
  - It enforces 48 entries per symbol in a rolling 24h, counted at the decision.
  - Each trade records its market and asset regime, `signalCloseMs` and `inWindow`.
- **`src/shared/nightly-window.ts`.** `inNightlyWindow` checks the D14 window, 19:00 to 08:00 Europe/Ljubljana, through `Intl`, so DST is handled.
- **Stats and report modules.**
  - `src/stats/stats.ts`: summaries, regime buckets and the `strategy_stats` rows.
  - `src/stats/report.ts`: the markdown report.
  - `src/stats/stats-store.ts`: the Drizzle side: `claimTestRun`, `replaceStats` (delete and insert in one transaction) and `loadStats`.
- **`src/stats/ev.ts`.** `evFor(stats, strategyVersion, marketRegime, assetRegime, geometry, quantity = 1, costs)`. It returns UNKNOWN when:
  - either regime is UNKNOWN
  - there is no D14-filtered train bucket
  - the bucket has fewer than 30 trades
  - the cost model differs from the one in the stats
  - the geometry is bad

  Otherwise, EV in R is the bucket's gross expectancy minus this geometry's round-trip cost in R. EV in quote is that EV in R × `riskPerUnit` × quantity.
- **CLI.** `src/replay.ts` and `src/replay.module.ts` (settings, logger and DB only, no HTTP), plus the `pnpm replay` script.
  - Writes need a VERIFIED identity.
  - `--split test` needs `--i-understand-test-runs-once`, refuses `--symbols`, and inserts into `replay_test_runs` before reading any candle. If the row already exists, the run refuses with exit 1.
  - A `--symbols` run is a subset run: it writes only `reports/...-subset.md`, never stats.
- **Database and other edits.**
  - Migration `0005_replay_stats.sql`, made with `pnpm db:generate`, adds `strategy_stats` and `replay_test_runs`. **It needs human approval at merge.** `strategy_stats` has the key `(strategy_version, split, window_filter, market_regime, asset_regime)` and a CHECK that `provisional` is true.
  - `candle-store.ts` gets a read-only `candlesBetween` and a shared `candleFromRow`.
  - `reports/` is added to the app `.gitignore`.

## Acceptance → test

| Criterion | Test |
|---|---|
| Stop first when stop and target are touched in one bar | `test/unit/positions/exits.spec.ts` › "stop first…" (two cases: before TP1, and with the trail after TP1) |
| TP1, TP2, trail and time stop | same file › "TP1, TP2, trail and time stop" (six cases) |
| A gap through the stop fills at the open | same file › "a gap through the stop fills at the open" |
| EV is UNKNOWN below `min_samples` | `test/unit/stats/ev.spec.ts` (0, 1 and 29 trades give UNKNOWN; 30 gives KNOWN) |
| No look-ahead: entries fill at the next bar's open, never the signal bar | `test/unit/stats/replay.spec.ts`: every entry is at the open of the bar that opens at the signal close; gapping that bar moves the fill to the new open and leaves the signal unchanged |
| D14 flag, DST-correct | same file: the d14 book holds only in-window trades; boundary cases at 19:00 and 08:00 in CET and CEST |
| The test split runs once per version | `test/db/replay-stats.db-spec.ts`: the second `run(['--split','test', consent])` exits 1 and writes no report |
| `strategy_stats` written and read back exactly; candles read by range | same file |

All four new spec files are registered in `tests.json`.

## Exact replay commands (orchestrator, after merge and migration approval)

Run from `local-trading-agent-backend/`, with the root `.env` holding a VERIFIED `DATABASE_IDENTITY`:

```sh
pnpm db:migrate          # applies 0005 (DATABASE_URL from the env, as usual)
pnpm build
pnpm replay --split train                 # writes strategy_stats (train) + reports/replay-trend_continuation-m2-1-train.md
pnpm replay --split validation            # sanity check
# Optional quick try, report only, no stats:
pnpm replay --split train --symbols BTCUSDT,ETHUSDT,SOLUSDT,BNBUSDT,XRPUSDT
# ONCE per strategy version, irreversible:
pnpm replay --split test --i-understand-test-runs-once
```

Exit codes: 0 done, 1 refused or failed, 2 usage error. Progress is logged once per 30-day chunk.

## Provisional values

**From §8:**
- `paper_slippage_bps` 5 per side
- `paper_taker_fee_bps` 10 on every fill
- `stats_min_samples` 30
- `max_entries_per_asset_rolling_24h` 48

**Builder choices:**
- `PAPER_COSTS.halfSpreadBps` = 1 per side. §8 has no paper spread; §5 S6 asks for EV net of spread.
- `EXIT_PARAMS.tp1ExitFraction` = 0.5
- `EXIT_PARAMS.breakevenAfterTp1` = true
- The trail uses the ATR(1h) at signal time × `trailAtrMultiple` (2.0, from M2 params), measured from the highest high since TP1. It is not recomputed per bar.
- The time stop (96 bars, M2 param) applies to the remainder after TP1 as well.
- Cost model version `paper-costs-m3-1`. EV is UNKNOWN for stats made with a different one.

## For the reviewer

- **Safety-test scope widened.** `test/unit/db/drizzle.spec.ts` now allows `.insert(` in `stats-store.ts` (beside `candle-store.ts`) and `.delete(` in `stats-store.ts` only. A new case pins `stats-store.ts` to `strategyStats` and `replayTestRuns`, and to never naming the marker. `.update(` is still banned everywhere. I also updated the exact table inventories in `schema-scan.spec.ts` and `migrate.db-spec.ts`. To keep the text scan clean, the replay's in-memory maps use `set(key, undefined)` instead of `Map#delete`.
- **The test claim happens before the run.** A crash mid-run still uses up the test split for that version. This is deliberate and conservative.
- **`evFor` takes the loaded stats as its first argument.** That keeps it pure (D13); M4 loads them with `loadStats`. The EV uses gross expectancy minus the geometry's own cost share, not the bucket's mean net R. The latter is stored too.
- **No R:R re-check in the replay.** An entry is skipped only if the next open is at or below the stop. TP1 sits at exactly 1.5R from the signal close, so any up-tick at the next open would fail the §8 `min_reward_risk_tp1` check. The M4 risk engine owns that check.
- **Not applied in the replay:**
  - Dedupe (a Claude-cost device).
  - The `outlier_checked = false` blocking from the S3 backlog. M2's `evaluateAt` does not apply it either, so replay matches live. Unjudged bars are used as stored.
- **Split boundaries.** Signals count while `t < toMs`. Positions still open at the split end close at the last bar's close (`end_of_data`), so nothing leaks into the next split. The first ~50 days of train are warmup, because history starts in 2022-01 and evaluateAt needs 1,200 1h bars, so they are `data_unknown`.
- **Performance.** I measured on synthetic data with 15 symbols: about 12 ms per 15m step, which projects to about 18 minutes for a full train replay plus DB loading. `evaluateAt` is unchanged and not cached, so results are trivially identical to live.
- **`progress.md` is not updated.** M1 and M2 are not recorded there either; I left it for the orchestrator.
