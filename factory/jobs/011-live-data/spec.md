# M1 Live data loop (lean mode)

Lean mode: read `factory/backlog.md` › Lean MVP path. Do not write broad unit tests. Add at most a few focused tests, and only where a safety rule depends on them (closed bars by exchange time; UNKNOWN or stale blocks entries). Do not edit `progress.md`, `tests.json`, `CLAUDE.md` or `factory/`. Existing suites must still pass.

## Build

1. **Universe** (`src/market-data/universe.ts`): the D3 static list (BTC, ETH, SOL, BNB, XRP, DOGE, ADA, AVAX, LINK, DOT, LTC, BCH, NEAR, SUI, TRX, all `…USDT`) as a typed constant. Make it easy to override with a shorter list on the CLI.
2. **Market-data config** (`src/market-data/live-config.ts`): a zod-checked object for the S1c limiter and the validator.
   - The limiter values (max used weight per minute, endpoint weights, fallback backoff, close delay) and the validator values (outlier window and multiple, with the multiple at least 1) come from one JSON file. Its path is given on the CLI (`--config`).
   - Commit `config/market-data.example.json` with Binance's published numbers: 6000 weight per minute, weights 1 for time, 20 for exchangeInfo and 2 for klines. Leave the outlier values as obvious placeholders the human must fill. The loader refuses to run with a placeholder in place.
3. **Poller** (`src/market-data/poller.ts`): a pure-ish service over the S1c adapter and the S1b candle store.
   - For each symbol and each interval in [15m, 1h, 4h], fetch only closed bars since the last stored `open_time_ms`, on exchange time.
   - Validate with history from the stored candles, using the S1a/S1b accumulated-history rule.
   - Store the accepted bars and quarantine the rest, through the S1b store. The S1b store's write path needs a VERIFIED identity.
   - Per symbol, report a data-health state: OK, STALE or UNKNOWN. Anything but OK blocks entries.
   - Never retry blindly: S1c already returns UNKNOWN, so just carry it.
4. **Commands**, as built entries under `src/`:
   - `poll-once.ts`: one pass over the universe, with a JSON summary on stdout.
   - `backfill-universe.ts`: runs the S1b loader for every universe symbol and the given intervals over monthly files, from `--from` (e.g. 2022-01) to the last closed month, then daily files for the current month up to yesterday. Outlier values come from the config. It supports `--dry-run`, and it is resumable: already-stored rows are skipped by the S1b store's idempotency.
   - Add package scripts `poll-once` and `backfill-universe`, following `backfill`, which uses `--env-file=../.env`.
5. **No network in tests.** Use the existing fake HTTP layers.

## Done when

`pnpm test`, `pnpm lint` and `pnpm build` pass, and `make db-up` followed by `pnpm test:db` and `pnpm test:e2e` pass. `build.md` lists the exact commands for the human to run the real backfill and one live poll.
