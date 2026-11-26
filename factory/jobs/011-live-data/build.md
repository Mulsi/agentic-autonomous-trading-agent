# 011-live-data build (M1, lean)

Branch `factory/011-live-data`, commit `c8ee654`.

## What changed (all under `local-trading-agent-backend/`)

- `src/market-data/universe.ts`: the D3 list as `UNIVERSE`; `parseSymbols` takes a `--symbols` override, which must be a non-empty subset with no repeats.
- `src/market-data/live-config.ts` and `config/market-data.example.json`: zod-checked `{ spotRest, outlier }`. `spotRest` goes through the S1c `parseSpotRestOptions` unchanged. Any outlier value containing `SET_ME` refuses the run, and the multiple must be at least 1. The module never touches disk: the commands pass `readFileSync` in, because a scan forbids `node:fs` under `src/market-data/`.
- `src/market-data/poller.ts`: `pollOnce` for each symbol and each of 15m, 1h and 4h.
  - It reads the newest `window + 1` stored candles and fetches from `last open_time_ms + step`. With nothing stored, it fetches the last 1,000 slots.
  - It seeds history from those stored candles and pages through the S1c adapter (1,000 slots per page). It stops at the adapter's clamp to the closed boundary, which comes from the exchange's `serverTime`. The wall clock only picks the request's upper end.
  - Each page is stored through the S1b store in one transaction.
  - Data health per symbol is the worst over its intervals. UNKNOWN covers: unverified identity (nothing fetched or written), an adapter UNKNOWN (carried, never retried), a store error, a thrown error, no data, clock skew, missing slots, unjudged bars, a stored conflict, or a gap among the stored history bars. STALE means the data is complete but the newest bar is not the last closed slot: `freshness` with `maxAgeMs = step - 1` against the adapter's `asOfMs`. `blocksEntries` is true for anything but OK.
- `src/market-data/binance-spot.ts` gets two additions:
  - `storedHistory(symbol, interval, candles)` makes a `KlineHistory` from stored candles.
  - `rawRows` is added to `ClosedKlinesOk`, so REST quarantine rows and `stored_conflict` rows keep the raw row.
- `src/market-data/candle-store.ts`: `storeFile` and the new `storeRest` share one `storeRows` path (same insert, conflict and quarantine rules). `recentCandles` is the read side. Bulk behaviour is unchanged.
- `src/poll-once.ts`, `src/backfill-universe.ts`, `src/market-data/live-args.ts`, and the package scripts `poll-once` and `backfill-universe` (`node --env-file=../.env dist/...`). Both commands boot `BackfillModule`. Writes need a VERIFIED identity. Usage and config errors exit 2 before any request.

## Tests (focused, safety only)

- `test/unit/market-data/data-health.spec.ts`, `pollOnce (M1)`:
  - Only exchange-closed bars are stored when the wall clock is days ahead.
  - The state is STALE when the newest closed bar was not fetched.
  - A missing bar gives UNKNOWN.
  - A 429 gives UNKNOWN with exactly one request and nothing stored.
  - An unverified identity means no request and no write.
- `test/unit/market-data/rest-rate-limit.spec.ts`, `the market-data config (M1)`: the committed example is refused while it has placeholders, accepted once they are set, and a multiple below 1 is refused.
- `test/db/candle-store.db-spec.ts`, `the REST poller writes through the store (M1)`: a real Postgres round trip for REST storage, quarantine, resume from stored history, and `recentCandles`.
- I appended these to existing spec files instead of adding new ones. A new spec file fails `repo-files.spec.ts` ("tests.json lists every spec file exactly once"), and this job may not edit `tests.json`. The orchestrator may split them out and register them.

## Results

- `pnpm test` (1957 passed), `pnpm lint` and `pnpm build` all pass.
- **`pnpm test:db` and `pnpm test:e2e` were NOT run.** `make db-up` in this worktree failed because `127.0.0.1:55432` is already held by the main checkout's container (`localtradingagent-postgres-1`). I did not touch it; I tore my own stack down with `down --volumes`. Someone must run `make db-up && pnpm test:db && pnpm test:e2e` in this worktree once the port is free. The new DB case has never run.

## For the reviewer

- **History seeded from the database.** The spec asks for this. It contradicts the S1b/S1c note "History is not seeded from the database". Stored candles exclude outlier-flagged bars, so the reference series differs from S1b's `checked` chain. A bar after such a hole is judged against the last stored close, which is the S1a gap rule.
  - The poller marks UNKNOWN (`stored_gap`) while any hole sits in the `window + 1` reference bars.
  - Holes further back are not detected by the poller. M2 should check contiguity over its own lookback.
- **The REST quarantine key, with no migration.** `source_file` is `binance_rest/klines/<SYMBOL>/<interval>/<pageFromMs>` and `row_index` is the row's index in the answer, so a re-poll of the same range does not duplicate rows. Candles and quarantine rows from REST have `source = 'binance_rest'`.
- **Example config values I chose:** `backoffWithoutRetryAfterMs: 120000` and `closeDelayMs: 2000`. Binance does not publish these; the human should confirm them. The weights (6000/min; 1, 20, 2) are from the spec. Verify them against Binance's current docs.
- `trailingFlatBars` is not in the poll summary: a scan allows that name only in three files.
- The backfill runs monthly and then daily as separate `loadKlines` requests, so history does not chain across that boundary: the first `window + 1` daily bars are stored unjudged.
- On the 1st of a month, last month's monthly file may not be published yet (404, exit 1). Rerun later; the store skips rows it already holds.
- Exit codes: `poll-once` exits 1 when any symbol is not OK.

## Commands for the human (after approving downloads and setting the outlier values)

From `local-trading-agent-backend/`, with `.env` set (VERIFIED identity) and `make db-up` done in the main checkout:

```sh
cp config/market-data.example.json config/market-data.json   # then replace both SET_ME values
pnpm build
# Dry run first (no database, downloads and verifies only):
pnpm backfill-universe --config config/market-data.json --from 2022-01 --intervals 15m,1h,4h --dry-run
# Real backfill (resumable; rerun to continue):
pnpm backfill-universe --config config/market-data.json --from 2022-01 --intervals 15m,1h,4h
# One live poll (JSON summary line on stdout):
pnpm poll-once --config config/market-data.json
# Smaller first try:
pnpm poll-once --config config/market-data.json --symbols BTCUSDT,ETHUSDT
```
