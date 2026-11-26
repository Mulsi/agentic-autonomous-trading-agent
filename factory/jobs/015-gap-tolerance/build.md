# Build: 015-gap-tolerance (M3.1, lean)

Branch `factory/015-gap-tolerance`, commit `aadcc45`.

## What changed

- `src/strategy/evaluate.ts`: `closedTail` now takes the window of `length` slots that ends at the latest closed slot, and the bars present in it. It rejects in this order: `bad_input` (wrong symbol or interval, misaligned, unsorted or duplicate), `stale` (unchanged: the last bar must close at the latest closed slot), `recent_gap` (a missing slot among the last 4x15m or 2x1h), then too many missing (`gap`, or `insufficient_history` when the series starts inside the window). No bar is filled in. 4H aggregation still drops incomplete groups.
- `src/strategy/params.ts`: adds `recentComplete15mBars` 4, `recentComplete1hBars` 2 and `maxLookbackGapFraction` 0.02. All are provisional. That allows up to 6 missing 15m slots and 24 missing 1h slots.
- `src/strategy/trend-continuation.ts`: `STRATEGY_VERSION` is now `trend_continuation-m2-2`.
- `src/market-data/quarantined-kline.ts` (new, pure): `parseQuarantinedKline` re-parses a raw quarantine line through `normalizeKlineRow`. It reads a JSON array for REST rows and a CSV line for bulk rows. Anything that does not parse is dropped.
- `src/market-data/candle-store.ts`: adds `outlierCandlesBetween`, which reads `reason = 'outlier'` rows for the range. It keeps one candle per open time (the earliest quarantined that parses) and only if the parsed open time matches the row.
- `src/stats/replay.ts`: `CandleSource` now requires `outlierCandlesBetween`. The replay buffers outlier 15m candles. `Book.onBar` uses one only when the stored bar is missing and a position is open, and never for entry fills, signals or `end_of_data`. New counters are `quarantinedBarsWhileOpen` and `exitsFromQuarantinedBar` (exit fills). `missingBarsWhileOpen` now counts only bars with no candle at all.
- `src/stats/report.ts`: the report prints both new counts.
- `test/db/replay-stats.db-spec.ts`: the fake source gets the new method.
- `tests.json`: covers text updated for the two specs.

## Required tests

- evaluateAt gap tolerance: `test/unit/signals/evaluate.spec.ts` › "M3.1 gap tolerance: one missing slot deep in the lookback still evaluates; one in the last 4x15m is data_unknown" (the reason is `15m_recent_gap`).
- Replay quarantined stop: `test/unit/stats/replay.spec.ts` › "M3.1: with a position open, a quarantined crash bar that crosses the stop triggers the stop". The bar after an entry is removed from stored candles and offered as an outlier whose low is 0.9 x stop. The trade exits `stop` at that bar's close, at the stop price, and both counters are at least 1.

## Results

- `pnpm test`: 58 files, 2026 tests passed. `pnpm lint` and `pnpm build` are clean.
- **`pnpm test:db` was not run.** Nothing listens on 127.0.0.1:55432 and the Docker daemon is not running. I was told not to run `make db-up`, so all 10 db files fail on ECONNREFUSED. The orchestrator must run `pnpm test:db` once Postgres is up.

## For the reviewer

- `outlierCandlesBetween` has no DB test (lean mode). Its SQL and its dedupe and parse rules are checked only by typecheck. The next `pnpm test:db` exercises only the changed fake.
- Ordering: a stale last bar still reports `stale` before `recent_gap`, so the existing "15m_stale" test is unchanged.
- The replay uses a quarantined candle for exits even when its 1h aggregate is missing too. Signals never see it.
- `ev.spec.ts` still uses the literal `trend_continuation-m2-1` as test data. That is intended.
