# Progress

Read this and `tests.json` at the start of every session (master Part II §24). Keep both current.

## Current state

The app is a standalone Nest application context in `local-trading-agent-backend/`. It has no HTTP server and no telemetry, and since S0d no HTTP adapter is installed either. It validates settings, connects to Postgres, checks which database it is talking to, logs one identity line and one startup line as structured JSON, closes the context and exits. It has no trading logic yet.

- Settings have three keys: `DATABASE_URL`, `TRADER_MODE` and the optional `DATABASE_IDENTITY`. The app loads no Anthropic credential (D9). `TRADER_MODE` accepts only `paper`. Invalid settings, including an unparseable `DATABASE_URL`, refuse the start without printing the value, and before any connection opens.
- Logs are JSON through `pino` and `nestjs-pino`, with UTC timestamps and a `correlationId` from `src/shared/correlation.ts`. Secrets are redacted by key path, and every line is also scrubbed by value: `src/config/secrets.ts` derives the loaded secret values from the settings (today the `DATABASE_URL` password, in each form it can be logged in), and a pino `hooks.streamWrite` replaces them with `[REDACTED]` wherever they appear. `AppModule` builds the logger from the settings parsed at boot.
- A fast-check property (`test/unit/config/secrets.property.spec.ts`) checks that every `DATABASE_URL` that `parseSettings` accepts also gets through `secretValues` and the logger options without throwing, so a zod upgrade cannot quietly turn a valid setting into a refused boot.
- A failed boot is loud and scrubbed. Two paths print outside pino, and both go through `scrubSecrets` with the values `ConfigModule` recorded from its one parse (`src/config/boot-output.ts`): Nest's own logger before `useLogger` (a `BootConsoleLogger` passed to `createApplicationContext`, which prints the `ExceptionHandler` line and the flushed boot lines), and `printBootFailure`, which replaces Node's printer for the rejected bootstrap in `src/main.ts`. The process exits 1, not by a signal, and stderr says what failed, with `[REDACTED]` where a secret was.
- Output after a successful boot is not covered yet: a pool `error` event or an uncaught error at run time is printed by Node without the scrub. S11a and S12 own runtime crash handling.
- `make test`, `make lint`, `make typecheck` and `make db-up` work from a clean checkout. These are the S0 "Done when" commands.

### Database

- `docker-compose.yml` at the repo root runs one service, Postgres 16.15, published on `127.0.0.1:55432` only, with its data in a named volume and the server time zone set to UTC. The credentials are fixed local-development values, and `.env.example` and the `Makefile` carry the same URL. The file has no interpolation and no `env_file`.
- The image is pinned by digest: `postgres:16.15@sha256:<index digest>`. The digest is the multi-platform image index of the official `docker.io/library/postgres` image, so the same line runs on arm64 and amd64 and every checkout gets the same bytes. To move to a newer 16.x release:
  1. Run `docker buildx imagetools inspect docker.io/library/postgres:16` and note the release (`org.opencontainers.image.version`) and the index `Digest` at the top, not a per-platform manifest digest.
  2. Write both into `image:` as `postgres:16.<minor>@sha256:<digest>`.
  3. Run `make db-up` and `pnpm test:db`.

  In an existing checkout, the next `make db-up` after the image line changes recreates the container on the pinned image and keeps the `pgdata` volume, so the data and the migration rows stay.
- `make db-up` finds Docker even when it is not on `PATH`, starts Postgres, waits until it is healthy, installs dependencies and runs `pnpm db:migrate` against the compose database. It is safe to run again, it never reads `.env`, and any failure exits non-zero.
  - Before starting Postgres it reads the image reference with `docker compose config --images` (S0g). When Docker already has that exact reference, it starts with `--pull never`, because a pull can hang in Docker's credential helper even for a local image. Otherwise it pulls as before, so a clean checkout still works. Compose's default policy is not enough on its own: it pulls a digest-pinned image whose local tag differs. A failed, empty or multi-word read stops the target with a `db-up:` message.
- Drizzle lives in the app folder: `drizzle.config.ts`, `src/db/schema.ts` (the identity marker table and, since S1b, the market-data tables) and `src/db/migrations/` (protected by the gate): the empty `0000_init`, the marker table, the marker row, the research role, and `0004_market_data` (S1b).
- **Market-data tables (S1b).** `assets` (a subset of master §4: `id` UUID from `gen_random_uuid()`, exchange, market type, symbol, base and quote asset, `created_at timestamptz(3)`, unique on exchange, market type and symbol), `candles` (master §4 plus §7, keyed by `asset_id`, `timeframe` and `open_time_ms`, with `close_time_ms`, eight string-mode `numeric` money columns with no precision, `trade_count` as a bigint-mode `bigint`, `is_closed`, `outlier_checked`, `source` and `ingested_at timestamptz(3)`, a foreign key to `assets` and a `timeframe` check), and `market_data_quarantine` (append-only, keyed by `source_file`, `row_index` and `reason`, with the raw line as `text` and a `reason` check). Choice columns are `text` with a `CHECK`, never `pgEnum`. `research_reader` reads them through the 0003 default privileges; no grant was added. The only file that writes them is `src/market-data/candle-store.ts`.
- `pnpm db:generate` runs `drizzle-kit generate`. `pnpm db:migrate` applies the committed migrations to the database named by `DATABASE_URL` in the process environment, and fails when it is unset. Both set `DOTENV_CONFIG_PATH=/dev/null`, because drizzle-kit otherwise loads a `.env` from its working directory. No script uses `drizzle-kit push`.
- `pnpm test:db` runs `test/**/*.db-spec.ts` against the compose Postgres. Each test works in a throwaway `trader_test_*` database and drops it afterwards; a guard in `test/fixtures/db.ts` refuses any other name. `pnpm test` collects no DB spec and needs no database: unit tests that boot `AppModule` substitute the connection on the test side. `pnpm test:e2e` now needs `make db-up`, because a successful boot needs a migrated database; its cases run on throwaway databases too.
- **The connection.** `src/db/client.ts` is the only file under `src/` that opens a connection. `DbModule` (`src/db/db.module.ts`) builds a `pg` pool and a Drizzle instance from the parsed settings while the context is created, proves one connection, and ends the pool when the context closes.
  - Every field `pg` would otherwise take from the environment (`PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`, `PGOPTIONS`, `PGSSLMODE` and the rest) is set from `DATABASE_URL`, with the libpq defaults where the URL is silent: port 5432, the operating-system user, and a database named after the user. The query string is ignored.
  - The URL is parsed by the same WHATWG parser as `secretValues`, not by `pg`'s own parser, so the password the client sends is always one of the scrubbed forms.
  - The connect timeout is 5 seconds. One failed connect fails the boot, with no retry (D11, Rule 9), and `launchd` restarts the process.
  - No type parser changes: `numeric` and `int8` stay strings, and `timestamptz` keeps the driver's parsing.
- **The identity check.** Every checkout publishes Postgres on `127.0.0.1:55432`, so a leftover worktree database or an empty volume after a folder rename can answer in place of the real one, where the 48-entry counter reads 0 and a latched kill switch is missing. Each database carries a marker in `database_identity`: a UUID that Postgres generates with `gen_random_uuid()` the first time the database is migrated. The table holds at most one row, and the app never writes it, creates it or runs migrations.
  - At boot the app compares the marker with `DATABASE_IDENTITY`, exactly. The result is `VERIFIED` only on a match. Anything else is `UNKNOWN`, with one of four reasons: `not_configured` (the setting is unset or blank), `missing_marker` (no table, or no row), `mismatch` (any difference, case and whitespace included) or `unreadable` (any other failure after the connection opened).
  - `UNKNOWN` never fails the boot, so exits keep running. `blocksEntries` in `src/db/identity.ts` is the pure predicate for S7a: every `UNKNOWN` blocks entries.
  - Boot logs one identity line before the startup line: `info` for `VERIFIED`, `warn` for `UNKNOWN`, with the status, the reason and the stored marker.
  - An `unreadable` line carries `sqlstate` when the failed read had one (S0f): the error's `code`, only when it has the SQLSTATE shape `^[0-9A-Z]{5}$`. A Node error code, pg's read timeout, a malformed code and every other error field (message, detail, hint, stack) never reach the line, because a stand-in server controls them (Rule 11). `42P01` is still `missing_marker`, with no `sqlstate`.
  - The marker rows are checked with zod where they enter the app (`src/db/marker-rows.ts`, S0f). Rows that are not an array of objects each holding a string `marker` (a number, `NULL`, a missing key, ...) are a failed read, so `UNKNOWN` `unreadable` with no marker on the line, never a crash and never a coerced marker.
  - Setup, only for a database's first run: the first time the ledger database is created and migrated, and before any paper run has written to it. It is never a way to clear an `UNKNOWN`.
    1. Run `make db-up` in the main checkout, then run the app once.
    2. Read the stored marker from the identity line. On a first run it says `not_configured`.
    3. Run `docker compose ps` in that checkout and confirm that its own container is the one answering on the port.
    4. Set `DATABASE_IDENTITY` in `.env` to that marker, and run the app again to see `VERIFIED`.
  - After that first run, a `mismatch` or `missing_marker` is an incident, not a setup step (Rule 9: reconcile, verify, resume). The app may be talking to a stand-in: a leftover worktree database, or an empty volume after the folder was renamed, where the 48-entry counter reads 0 and the kill switch is missing. Every setup step above passes on such a stand-in too. Find the original volume and its container, and confirm the ledger before touching anything. **Never copy the marker printed on a `mismatch` line into `.env`, and never answer a `missing_marker` by migrating that database and copying its new marker:** either would pin the stand-in as the ledger.
- **The research role.** The migrations create `research_reader` on the server they run against, if it is missing, and set its attributes either way: `LOGIN` with a fixed local-development password written only in the migration and `research/README.md`, and no superuser, create-database, create-role, replication or bypass-RLS right. In each migrated database it gets `CONNECT`, `USAGE` on `public`, `SELECT` on every table in `public`, and default privileges so tables that `trader` creates later are readable too. It can write nothing and create nothing. `trader` stays the superuser that the app and `make db-up` use.
- **Column conventions,** enforced by a schema scan (`test/unit/db/schema-scan.spec.ts`) over the table metadata and the source text: money is `numeric` in its default string mode (no `real`, `doublePrecision`, or `numeric` in number or bigint mode), and time is `timestamptz` or epoch milliseconds in a number-mode `bigint` whose SQL name ends in `_ms`. No `customType`. A round trip under `TZ=Europe/Ljubljana` (`test/db/round-trip.db-spec.ts`) proves it.
  - Since S0f the metadata layer is an allow-list of Drizzle `columnType` values, so a type it does not know (`date`, `interval`, `point`, a type a drizzle-orm upgrade renames) fails it.
  - Integers: `integer`, `smallint`, `serial` and `smallserial` are allowed for counts and identifiers only, never for money or time, and never on an `_ms` name (32 bits cannot hold epoch milliseconds). `bigint` and `bigserial` outside `_ms` use bigint mode; a number-mode `bigserial` is banned. Through the raw pool an `int8` stays a string.
  - Arrays: only of `text`, `varchar`, `char`, `uuid`, `boolean` or an enum, at any nesting depth. A `numeric[]` keeps its exact strings through Drizzle, whose session replaces the array parser on its own queries, but comes back as JS numbers through the raw pool (`1.1`, `-1e-8`), so it is banned.
  - JSON: `json` and `jsonb` are banned until a job needs one and defines how money inside stays a string, because `JSON.parse` turns any number inside into a JS `number`.
  - D12, µs against ms: a `timestamptz` the server fills (`.defaultNow()` or any `.default(...)`) must declare `precision` 0 to 3. `now()` stores microseconds and both JS read paths keep milliseconds, so `=` on a value read back misses the row. A `$defaultFn` is filled in JS and is exempt. One pinned exemption: `database_identity.created_at`, which nothing reads or compares; a stale exemption fails the scan.

### Market data

S1a added the first market-data code: pure TypeScript with no Nest, database, network, clock, environment or logging, so live trading and the S6 replay call the same functions (D13). S1b added the bulk history loader, the first job that stores market data. S1c added the read-only spot REST adapter, which returns validated data and stores nothing.

- `src/shared/decimal.ts` exports the money type, a `Decimal.clone()` of `decimal.js` with its default settings, so no module changes the global configuration. `parseNonNegativeDecimal` reads only a plain non-negative decimal string (no sign, exponent, whitespace or extra leading zero) and returns `undefined` for anything else, a JS `number` included.
- `normalizer.ts` in `src/market-data/` turns one Binance kline row (the 12-element array that REST JSON and a split bulk CSV line share) into a `Candle`: times in UTC epoch ms, the eight price and volume fields as `Decimal`, the trade count as a number. Interval types and lengths cover `15m`, `1h`, `4h` and `1d` (§2).
  - D12: `normalizeEpoch` reads each timestamp as ms when it lies in [2017-01-01, 2100-01-01) in ms, and as µs when it lies in the same span in µs; anything else, nanoseconds included, is invalid. Open and close must be in the same unit, the open time aligned to the interval in that unit, and the close time exactly `open + interval - 1`.
  - Row reasons, first failure wins: `malformed_row`, `bad_timestamp`, `timestamp_unit_mismatch`, `misaligned_open_time`, `bad_close_time`, `bad_number`, `non_positive_price`, `ohlc_inconsistent`, `volume_inconsistent`.
- `validator.ts` in `src/market-data/`:
  - `validateKlines(rows, options)` checks a batch against the caller's `asOfMs` and a half-open `range`. Every input row lands in exactly one of `candles` (accepted, closed), `open` (valid but not closed at `asOfMs`), `quarantined`, or the `duplicatesCollapsed` count.
  - Batch reasons: `future_bar`, `outside_range`, `duplicate_conflict` (copies of one slot that differ: every copy is quarantined) and `outlier`. Identical copies collapse to one. Out-of-order rows are sorted and counted in `outOfOrder`, not quarantined.
  - Outliers: a causal true-range ratio against the median of the previous `window` ratios, in `Decimal`. `outlier.window` and `outlier.maxRangeMultiple` are required arguments with no default. A bar the rule cannot judge is accepted and listed in `unjudged`: either fewer than `window + 1` bars precede it, or the median is zero, as after a halt or a run of zero-trade bars (S1a round 2). A bar with a zero median is never flagged, a genuine spike included; it still goes through every other check. `history` (a previous batch's `checked` tail) lets the rule judge from the first bar. A quarantine record keeps the raw row, and the candle when it parsed.
  - What the outlier rule guarantees: flagged bars stay in the reference series, so one spike or level shift does not change the scale later bars are judged against. A lasting rise in bar range is not absorbed at once: with `maxRangeMultiple` of at least 1, up to `floor(window / 2) + 1` bars of the new range are flagged before the median holds it, so a production window of about 96 on 15m could flag about 12 hours. Those slots are missing, so entries are blocked and the candles stay readable in `quarantined[].candle`.
  - `missing` lists every expected slot (aligned, in range, closed by `asOfMs`) with no accepted candle, as maximal half-open ranges. A quarantined slot is missing. Nothing is filled or interpolated. `missingRanges` is the generic gap function, for any regular series such as the 5-minute metrics.
  - `freshness` (`newestCloseMs`, `asOfMs`, `maxAgeMs`) gives `FRESH`, `STALE`, or `UNKNOWN` (`no_data`, `clock_skew`); `freshnessBlocksEntries` is true for everything but `FRESH`. `maxAgeMs` has no default.
  - Argument errors (an unknown interval, an unaligned or reversed range, a non-integer `asOfMs`, bad outlier options or `maxAgeMs`, inconsistent `history`) throw a `TypeError` or `RangeError` naming the argument. Row content never throws.
- Fixtures under `test/fixtures/market-data/` are hand-written in the documented formats: a bulk CSV excerpt with µs times, the same bars as REST JSON in ms, and a 5-minute metrics time list with a gap. Nothing is fetched.
- **The bulk loader (S1b).** `bulk-loader.ts` in `src/market-data/` loads Binance spot kline archives (15m, 1h, 4h, 1d; daily or monthly) for one symbol per run, one file at a time, in ascending order, with no concurrency and no retry (Rule 9).
  - Names and URLs come from `binance-vision.ts`: one origin constant, joined with validated segments (symbol `^[A-Z0-9]{1,20}USDT$`, interval, period, UTC date). Since S1c, `binance-vision.ts` and `binance-spot-endpoints.ts` are the only files under `src/` outside `src/config/` that hold a URL, one origin constant each.
  - Download: `src/shared/bounded-fetch.ts` is the only `fetch(` in `src/`: GET only, `redirect: 'error'`, a timeout over the whole exchange, a refused `Content-Length` over the cap, and a counted stream aborted past it. The production `HttpGet` refuses any URL outside the spot bulk-data path before `fetch` runs. Archives stay in memory; nothing is written to disk.
  - Verify, then parse: the `.CHECKSUM` (one line, 64 lower-case hex, one or two spaces, exactly the expected zip name) is fetched first; a 404, a failure or a bad line means the zip is never requested. The zip's SHA-256 must match before the archive is opened.
  - Archive rules (`zip-entry.ts`, `node:zlib` only): exactly one entry, named exactly the computed CSV name; no directory, encryption, ZIP64, multi-disk or method other than stored or deflate; local and central headers agree; declared and inflated size at most `MAX_CSV_BYTES`; sizes and CRC-32 match. It never throws on content.
  - CSV (`bulk-csv.ts`): the documented header is skipped only on an exact match; any other first line is a data row and is quarantined if invalid. Invalid UTF-8, a NUL, a line over 1024 bytes or more than `2 × slots + 1` lines reject the whole file.
  - Limits (`bulk-limits.ts`): `MAX_CHECKSUM_BYTES` 1 KiB, `MAX_ARCHIVE_BYTES` 8 MiB, `MAX_CSV_BYTES` 16 MiB, `MAX_LINE_BYTES` 1024, `REQUEST_TIMEOUT_MS` 60 s. They are input-safety bounds, not trading limits.
  - Rows go through `validateKlines` unchanged. `history` is the `checked` output of the earlier files in the run that reached validation: at least the whole last file, and enough earlier bars for `window + 1`, so a chained run judges every bar as one batch over the whole range would. Only fully closed periods are requested.
  - Storage (`candle-store.ts`): one transaction per file. The asset is inserted if absent; candles with `ON CONFLICT DO NOTHING`, in chunks under the parameter limit; a candle already stored is compared field by field (`===` for times, `Decimal.eq` for the rest) and counts as `alreadyStored`, or quarantines the incoming line as `stored_conflict`. A stored row is never changed, `outlier_checked` included. Quarantined rows go to `market_data_quarantine` with their original line as `raw`, mapped back by the identity of the validator's `raw`. Any error rolls the file back (`store_error`). A second run over the same files changes nothing.
  - Unjudged bars are stored with `outlier_checked = false`.
  - The command: `src/backfill.ts`, built to `dist/backfill.js`, run with `pnpm backfill` for write runs. Every flag is required except `--dry-run`, with no default for `--outlier-window` (integer ≥ 1) or `--outlier-multiple` (decimal ≥ 1); summaries echo them as `provisional: true`. A dry run builds no Nest context, reads no settings, opens no database connection and prints one JSON summary per file. A write run boots `BackfillModule` and writes only when the identity is `VERIFIED`. Exit codes: 0 all loaded, 1 any failure or a refused write, 2 usage.
  - Summaries and log lines carry counts, reasons, times and file names, never a raw line or a field value (Rule 11).
- **The spot REST adapter (S1c).** `binance-spot.ts` in `src/market-data/` reads Binance's public spot REST API for S1d's gap backfill and S11a's restart backfill (D11). Every answer is validated data or `UNKNOWN` with a reason, and nothing is stored: no table, migration or Nest provider.
  - Three endpoints on one origin, built in `binance-spot-endpoints.ts` (pure): `GET /api/v3/time`, `GET /api/v3/exchangeInfo?symbol=…` and `GET /api/v3/klines?symbol=…&interval=…&startTime=…&endTime=…&limit=…`, with `limit` at most Binance's published 1000. `isAllowedRestUrl` is true only for a string a builder reproduces byte for byte. The production `RestHttpGet` (`rest-http.ts`) refuses every other URL before `fetch` runs, so no signed, account, order or withdrawal endpoint is reachable. The app sends no API key, header or body, and reads no environment variable for any of this.
  - `boundedGet` takes an optional `pickHeaders` list and returns only those response headers, each at most 64 characters, for every answer with a status. Without it the result is unchanged.
  - Closure by exchange time: `closedKlines` first GETs `serverTime`, then requests only slots closed at `serverTime - closeDelayMs`. The local clocks never close a bar: the monotonic clock times the limiter and the wall clock only reports `clockOffsetMs`. A forming bar is never requested, and one klines answer goes through one `validateKlines` call, so a provisional and a final copy of one bar never meet. A failed time call stops the klines call.
  - The limiter (`rest-rate-limit.ts`, pure) reads `x-mbx-used-weight-1m` after every response, checks the whole operation's weight before its first request and the klines weight again before the klines request, and obeys `429` and `418` with `Retry-After` (an unreadable one uses `backoffWithoutRetryAfterMs`; a new block never shortens one). A missing or unreadable weight header, a timeout or a network failure counts the 60-second window as full. The ceiling is `min(maxUsedWeight1m, REQUEST_WEIGHT per minute from exchangeInfo)`. Nothing retries. State lives in memory, one per adapter, and operations run one at a time.
  - Every rate-limit value and `closeDelayMs` is a required option (`parseSpotRestOptions`) with no default.
  - Payloads (`rest-payloads.ts`, pure): strict UTF-8, guarded `JSON.parse`, zod. A klines answer that is not an array, has more rows than `limit`, or has a string over 64 characters is rejected whole; every other row problem is row content for `validateKlines`, unchanged. REST rows are the S1a row shape in ms (D12). Limits (`rest-limits.ts`): 1 KiB time, 256 KiB exchangeInfo, 1 MiB klines bodies, 64-character fields, a 10 s timeout. They are input-safety bounds, not trading limits.
  - `exchangeInfo(symbol)` gives the symbol's status, `trading`, base and quote assets and the exchange's `REQUEST_WEIGHT` limit, which lowers the limiter ceiling.
  - History is an opaque `KlineHistory` that only `closedKlines` makes from its own `checked` output, trimmed to `max(window + 1, checked length)` (the S1b rule), bound to its symbol and interval. Anything else passed as `history` throws before any request. Chained adjacent calls judge bars exactly as one batch.
  - `trailingFlatBars` (`data-health.ts`) reports the flat bars at the end of the accepted candles, with no threshold or verdict.
  - No `UNKNOWN` and no thrown error carries body text or a header value, and the REST files log nothing (Rule 11).
  - `src/rest-smoke.ts`, built to `dist/rest-smoke.js`, is the one real check: two calls, three GETs, one JSON line with counts, times, statuses and request paths. Every option is a required flag. It boots no Nest context and reads no settings or environment. It has no `package.json` script.

### Run loop (M6)

`pnpm trader run | status | kill [--flatten] | resume | report [--date D]` (`src/trader.ts`, built to `dist/trader.js`). The loop (`src/trader/loop.ts`, no Nest or DB) wakes at each 15m close plus `closeDelayMs`: poll (M1), bar exits for held assets and the BTC emergency bar, reconcile (a mismatch engages the kill switch), save; then `evaluateAt`, and per candidate in sequence EV from the stats, the M5 guard (WAIT outside the D14 window, no process), and only on BUY `approveEntry` and `openPosition` with the approval unchanged. Every `positionTickMs` the monitor tick runs, plus a pending `kill --flatten`, the nightly preflight at window open and the daily report at 08:05 Europe/Ljubljana. One run at a time through a Postgres advisory lock. Events go to `trader_events` (migration 0008); the report and status read the database only. Emergency thresholds, the tick and the live strategy version come from `config/trading.json` (the example has `SET_ME`; placeholders refuse the start). `ops/` has the launchd example and its README; nothing is installed.

### Research

`research/` at the repo root is the Python skeleton (D13): `pyproject.toml` for uv with Python 3.12 and no dependencies, `.python-version`, `uv.lock`, `notebooks/` and `reports/`. It is offline only and stays out of every TypeScript script, config and `make` target. `research/README.md` states the boundary, and says research connects only as `research_reader`, never as `trader`.

## Done

- [x] S0a Repo foundation
- [x] S0b Database: Postgres 16 in Docker, Drizzle with an empty first migration, `make db-up`, `pnpm test:db`, and the `research/` skeleton
- [x] S0c Settings and log redaction: `ANTHROPIC_API_KEY` removed from the settings and `.env.example` (D9), a value-based scrub of the loaded secrets on top of the key paths, and no password in a `DATABASE_URL` parse error
- [x] S0d Dependency cleanup: Express, `multer` and the rest of the HTTP adapter out of the installed tree, `@nestjs/mau` and the `deploy` script removed, a fresh lockfile, TypeScript pinned inside the typescript-eslint peer range, the esbuild advisory decided, the compose image pinned by digest, and a fast-check property for boot availability
- [x] S0e Database client: the first connection through `src/db/client.ts`, the database identity marker and its boot check, the `research_reader` role, the column conventions, scrubbed failed-boot output, the D9 dependency test
- [x] S0f Database client follow-ups: `sqlstate` on the `unreadable` identity line, a zod check on the marker rows, the value scrub before `util.inspect` on both failed-boot printers, the schema scan as an allow-list with the integer, array, `jsonb` and server-filled `precision` rules, and the raw-pool `int8` and D12 evidence
- [x] S0g Small fixes: `make db-up` starts with `--pull never` when the pinned image is already local, the identity property also draws failed reads that carry a `sqlstate`, and the `scrubbedForInspect` comment names its one called getter, an Error's own `stack`
- [x] S1a Normalizer and validator: D12 ms and µs timestamps, `Decimal` money through `decimal.js`, row checks, duplicates, ordering, range and future bars, closed against open bars, causal outliers, explicit missing ranges, freshness, and quarantine as a pure result type
- [x] S1b Bulk history loader: spot klines from the bulk-data archive with CHECKSUM verification before parsing, a bounded GET, an in-memory single-entry zip reader, the S1a validator unchanged with chained history, the `assets`, `candles` and `market_data_quarantine` tables, idempotent writes that never overwrite, a dry run with no database, and a write run gated on a `VERIFIED` identity. The real-file check (S1a criterion 31) runs after human approval.
- [x] S1c Read-only REST adapters, rate-limit aware: public spot `time`, `exchangeInfo` and `klines` behind a byte-exact allow-list, closure by exchange `serverTime`, a weight limiter that obeys `429` and `418` and never retries, the S1a validator unchanged with opaque chained history, nothing stored, and a smoke entry for the real check after human approval.

## Next

- S1d WebSocket workers: reconnect, rotation, resubscribe, gap backfill. It also takes the S1d hand-offs under Settlements › Market data, including wiring the S1c REST adapter.

S0 is complete: S0a to S0g have merged, and every S0 "Done when" command works from a clean checkout.

## Settlements

### D1, app location

The app stays in `local-trading-agent-backend/`. This departs from the letter of the slice plan's D1 and §4, whose tree sits directly at the root. The intent holds: the folder is the git root, with no `crypto-trading-agent/` wrapper.

Moving the app would break `factory/gate.sh`, which runs inside that folder, and would stop the protected patterns from matching, so risk code would lose human sign-off.

- Files that master Part II §2 puts at the top level, other than app packaging, live at the repo root: `.nvmrc`, `Makefile`, `.env.example`, `progress.md`, `tests.json`, `docker-compose.yml` and `research/`.
- `package.json`, tsconfig, the ESLint config, `drizzle.config.ts`, `src/` and `test/` stay in the app folder. So does `src/db/migrations/`, which the gate's protected pattern `/src/db/migrations/` matches.
- Later jobs must keep `prompts/` and `scripts/` in the app folder too, because the protected pattern `/prompts/` matches only there.
- Moving the app later would be its own job, changing the gate in step. It is not planned.

### Linter

typescript-eslint with type-aware rules replaces oxlint, following D2. `no-explicit-any` and `no-floating-promises` are errors. `eslint-config-prettier` keeps ESLint and Prettier from conflicting, and the script stays named `lint` because the gate calls it.

### Database

- S0 narrows master Phase 3 to the connection, the identity marker table and migration tests. Every table, index and enum from §7 and master §4 arrives with the job that first uses it.
- Number-mode `bigint` columns are allowed only for epoch milliseconds, recognised by an SQL name ending in `_ms`. A scan cannot tell a money column from a time column, so the name carries the rule.
- `docker-compose.yml` has no fixed `name:`. A fixed name would share one volume across every checkout, so a scratch clone's `down -v` would delete the real paper-run data. The identity marker is the defence instead.
- Python packaging stays inside `research/`, so there is no root `pyproject.toml` and no `research/datasets/`. Research reads from Postgres.

### Market data

- **Quarantine is a result type, not a table (S1a).** Validation is calculation code that the replay calls without a database (§4, D13), and §7 lists no quarantine table. `validateKlines` returns every quarantined row with its reason, its raw input and, when it parsed, its candle, so the caller can log, store or report it without validating again.
- **S1b choices** (from the plan's intent; reviewers and the human confirm them):
  - Klines only. USDⓈ-M `fundingRate`, `metrics` and `premiumIndexKlines` bulk files, their row schemas (signed premium values, `create_time` strings, the metrics off-grid rule) and their tables move to a new backlog item that must merge before S2c, which is the first job that reads them. The orchestrator or the human adds that line.
  - `assets` arrives now with a subset of the master §4 columns, so `candles` keys on `asset_id` with a foreign key.
  - The S1b quarantine store is a table, `market_data_quarantine`: an append-only incident log keyed by `(source_file, row_index, reason)`. A re-run with other outlier inputs may add rows.
  - A bar after a gap of missing slots is still judged against the last checked close (the S1a rule, pinned by a validator test). It fails safe: a flagged bar's slot goes missing. Revisit with the production outlier values.
  - Archives stay in memory only; the zip reader is in-repo over `node:zlib`; the write path requires a `VERIFIED` identity, and the dry run needs no database.
  - Outlier window and multiple have no production value and no default. Each run passes them, the multiple at least 1, and summaries mark them provisional. Fitting them on the train split is research (S6, `research/`), and the human picks the values for the 2022 backfill.
  - History is not seeded from the database: stored candles exclude outlier-flagged bars, so it would not equal `checked`. The first `window + 1` bars of a run are stored unjudged.
  - The CLI entry is `src/backfill.ts`, not `scripts/backfill.ts` (§4): `pnpm build` compiles only `src/`. The S11b `trader` CLI can absorb it.
  - The sink method is `storeFile`, not `writeFile`, so the scan that bans `writeFile` under `src/market-data/` stays exact.
- **S1c choices** (from the plan's intent; reviewers and the human confirm them):
  - Three spot endpoints: `time`, `exchangeInfo`, `klines`. Futures funding, OI and premium index move to a derivatives REST item after S1b2 and before S2c; spot `bookTicker` moves with the D3 check. The orchestrator or the human adds both items.
  - No storage, no migration, no Nest provider: S1d persists REST bars and wires the adapter.
  - One page per call, at most 1,000 slots. A request past the closed boundary is clamped and reported, not refused.
  - A missing weight header counts the window as full for 60 s. A time answer without one therefore also stops the klines request in the same call.
  - The limiter lives in memory, one per adapter.
  - Input-safety limits: 1 KiB, 256 KiB and 1 MiB bodies, 64-character fields and header values, a 10 s timeout.
  - `trailingFlatBars` is reported with no threshold.
  - The origin is `https://api.binance.com`. The market-data-only host is the alternative if the human prefers it or the smoke check gets a 403 or 451.
- **Choices from the plan's intent.** Out-of-order rows are sorted and counted, not quarantined: a bar's own open time fixes its slot. Conflicting duplicates quarantine every copy and the slot becomes missing. Outlier-flagged bars stay in the reference series. A zero reference median leaves the bar unjudged instead of flagged (S1a round 2), so no bar is flagged because the median is zero. That does not mean a flat run never flags the bars after it: zero ratios stay in the window once the median turns non-zero and bias it low, so for up to `window` bars after a flat run a bar is judged against a lower threshold (for an even window, as low as half the smallest real ratio in the window) and can still be flagged. That fails safe: the slot is missing and entries are blocked. A lasting rise in bar range still flags up to `floor(window / 2) + 1` bars before the median moves; the rule does not promise more than that. A row that fails a row check carries no candle in its record.
- **Hand-offs.**
  - **S1b** (done or moved):
    - Done: quarantined rows are stored in `market_data_quarantine` through bound parameters, never in a log line or a summary, and never read by a snapshot (Rule 11; security review 2).
    - Done, as required input: `outlier.window` and `outlier.maxRangeMultiple` are required CLI flags with no default, the multiple at least 1, echoed as provisional. Moved to S6 and `research/`: choosing the production values on the train split.
    - Done, as a decision: a bar across a gap is judged against the last checked close (pinned by a validator test).
    - Done: CSV header handling (exact match only).
    - Moved to the derivatives bulk-file item before S2c: the metrics off-grid rule (quant review 3) and the row schemas for premium-index klines, funding and metrics.
  - **S2c:** must not start before the derivatives bulk-file item (funding, metrics, premium-index) has merged.
  - **S1c and S1d** (S1c done or moved):
    - Done for REST: the REST kline array is the row shape and goes to `validateKlines` unchanged; the committed REST fixture equals the bulk fixture. Moved to S1d: the WebSocket `k` payload.
    - Done for REST: body caps per endpoint, 64-character fields before any decimal parse, header values capped at 64 characters and read with bounded patterns. S1d does the same for WebSocket frames.
    - Done for REST, with the S1b amended rule: history is an opaque `KlineHistory` that only `closedKlines` makes from its own accumulated `checked`, so no other input can be passed in.
    - Done for REST: closure by exchange `serverTime` minus `closeDelayMs`, forming bars never requested, one `validateKlines` call per answer. Moved to S1d: the WebSocket `x` flag, and merging REST bars with WebSocket bars.
    - Done as reporting: `trailingFlatBars`. Moved to S3 and S7a: the flat-run threshold and the UNKNOWN verdict, because the plan gives no number.
  - **S1d** (from S1c):
    - Wire the REST adapter: exactly one `SpotRest` per process, so every caller shares one limiter, with the option values (`maxUsedWeight1m`, the three weights, `backoffWithoutRetryAfterMs`, `closeDelayMs`) from config set by a human (through `src/config/` with a human if it touches it). Verify the weights against Binance's current documentation; the smoke check records the exchange's own `REQUEST_WEIGHT` limit.
    - Persist REST bars for the first time, and decide how they meet stored bulk bars (`stored_conflict`). The quarantine key `(source_file, row_index, reason)` has no file for a REST row; changing it is a migration and needs a human.
    - Chain multi-page backfills: one call covers at most 1,000 slots and may be clamped at the closed boundary, so continue from `result.range.toMs` with `result.history`.
  - **S11a and S12** (from S1c): the limiter is in memory, so a restart during a `418` ban forgets it. Persist the block end or wait out `backoffWithoutRetryAfterMs` at boot. S12 covers REST outage, `429`, `418` and clock skew in the failure suite.
  - **S3, S7a and S12** (from S1c): `clockOffsetMs` is reported with no threshold. Set the offset that makes data UNKNOWN, and `maxAgeMs` for `freshness`, from config.
  - **The D3 universe check** (no backlog item yet): spot `bookTicker` and `ticker/24hr` REST, the startup liquidity check and its thresholds, and storing `assets.status` from `exchangeInfo`. A human places the item and sets the thresholds.
  - **S3 and S7a:** take `maxAgeMs` from config, and treat `freshnessBlocksEntries` and `missing` slots as UNKNOWN.
  - **S3 and S7a:** bars listed in `unjudged` have not passed the outlier check (warm-up bars, and zero-median bars such as a spike right after a flat run). Decide whether they count as verified input for an entry signal. Fail-safe default: they do not, because UNKNOWN blocks entries. If a later job needs to tell warm-up from zero-median bars apart, add a reason to the result (security round 2 note 1, risk round 2 note 1).
  - **S10b:** the emergency exits read outlier-flagged candles from the quarantine record (`quarantined[].candle`), so a real crash bar flagged as an outlier is never hidden from the exit side.

### Dependencies

S0d settled the dependency tree. `pnpm audit --prod` reports no advisory.

- **Removed.**
  - `@nestjs/platform-express`, `express`, `multer`, `cors` and everything only they pulled in. The lockfile held them only as a stale resolution of `@nestjs/core`'s optional peer, which pnpm does not install on a fresh resolution. Resolving `@nestjs/platform-express` from `@nestjs/core` now fails, so a future `NestFactory.create` fails loudly instead of finding an HTTP adapter. D2 has no HTTP server in slice 1; W2 brings HTTP back in its own job.
  - `@nestjs/mau`, the `deploy` script (`nest deploy`) and the app README's Deployment text. Slice 1 is local only (§2 Ops). They caused 23 of the 26 advisories on `main` (21 `undici`, 2 `tmp`).
- **Added.** `fast-check`, as a devDependency (D2). It is the only direct addition.
- **New transitive package.** `@isaacs/nonrecursive-glob-match` is a transitive dev package that came in through `@nestjs/cli` 12.0.12 and its `minimatch` 11. minimatch's author publishes it, and it has no install script that pnpm runs.
- **`decimal.js` (S1a).** `decimal.js` 10.6.0 is a runtime dependency, pinned exactly and added with `pnpm add`, as D2 names it for money. It has no dependencies and no install script, so `pnpm-workspace.yaml` is unchanged. `pnpm audit --prod` still reports no advisory.
- **D9 is a unit test.** `test/unit/tooling/dependencies.spec.ts` fails if the Anthropic SDK or an exchange client package appears in any dependency section of `package.json` or among the `pnpm-lock.yaml` packages.
- **Lockfile.** `pnpm-lock.yaml` is a fresh resolution of `package.json` and `pnpm-workspace.yaml`, not an edit of the old one. Nest moved from 12.2 to 12.4. pnpm 12 skips versions published in the last day, and S0d left that setting alone.
- **TypeScript pin.** `typescript` is `~6.0.3`, not `^6.0.2`. typescript-eslint 8.72 declares the peer range `typescript >=4.8.4 <6.1.0`, and a caret range would let a refresh move TypeScript to 6.1 outside it. Raise the pin only to a version that the locked typescript-eslint declares.
- **Install scripts stay off.** `pnpm-workspace.yaml` denies every build script (`allowBuilds`, each `false`). The fresh resolution brought in no new package with a lifecycle script; esbuild is still the only one, and it runs without its postinstall.
- **esbuild, GHSA-67mh-4wv8-2f99.** esbuild is overridden. drizzle-kit depends on `@esbuild-kit/esm-loader`, whose `@esbuild-kit/core-utils` pinned `esbuild@0.18.20`, which the advisory covers (before 0.25.0, any website can read esbuild's dev server responses). `pnpm-workspace.yaml` overrides only that edge, `@esbuild-kit/core-utils>esbuild`, to `^0.25.4`, the range drizzle-kit itself uses. The lockfile now holds only esbuild 0.25.12 (drizzle-kit) and 0.28.2 (tsx and vite), so no new esbuild version entered. Bare `esbuild` is never overridden, because that would move the tsx and vite copies too. drizzle-kit's own CLI loads `drizzle.config.ts` through its bundled tsx, not through `@esbuild-kit`. `pnpm db:generate`, `pnpm test:db`, `make db-up` and `migrate-env.spec.ts` all pass under the override.
  - **Fallback**, if a later drizzle-kit breaks under it: drop the override and keep `esbuild@0.18.20`. The advisory covers only esbuild's dev server, which `serve` starts. Nothing in the repo calls `serve`, and the package is dev-only. Record what failed.
- **Advisories that remain.** `pnpm audit` reports one, dev-only:

  | Package | Version | Advisory | Severity | Path | Why it stays |
  |---|---|---|---|---|---|
  | `minimatch` | 10.2.6 | GHSA-g3hv-75wg-m249 (glob pattern amplification) | moderate | `eslint>minimatch`, `eslint>@eslint/config-array>minimatch`, `typescript-eslint>@typescript-eslint/typescript-estree>minimatch` | Dev-only lint tooling. The fix is in minimatch 11, outside the `^10` ranges that eslint 10.14, `@eslint/config-array` 0.23 and `@typescript-eslint/typescript-estree` 8.72 declare, and 10.2.6 is the newest 10.x. The patterns come only from the committed ESLint config and the `eslint src test` arguments, never from outside input. Revisit when eslint moves to minimatch 11. |

### Hand-offs from S0e

- **S7a** must treat an identity `UNKNOWN` (`blocksEntries` in `src/db/identity.ts`, provided through DI as `IDENTITY`) as a hard entry check, and decide whether it also counts as `kill_on_database_integrity_failure` (§8).
- **S7b**: the 48-entry counter and the kill switch must never read an unverified database as "zero entries" or "kill switch off".
- **S11a and S12** own the identity re-check after boot (for example when the pool reconnects to a different server), runtime crash handling, and scrubbed output after a successful boot: a pool `error` event or an uncaught run-time error is still printed by Node without the scrub.

### Other

- `strictPropertyInitialization: false` is gone, and `noUncheckedIndexedAccess` is on.
- `pnpm build` runs `pnpm typecheck` first. The build config excludes spec files, and the gate does not run `pnpm typecheck`, so this chain is what enforces types in tests.
- `.env.example` has three keys: `DATABASE_URL`, `TRADER_MODE=paper` and a blank `DATABASE_IDENTITY`. S0 is stricter than master Part II §3 and wins, and S0c removed `ANTHROPIC_API_KEY` per D9. S0e added the identity key, which is optional and not a secret; §5 S0 lists two keys, and a human confirms the third.
