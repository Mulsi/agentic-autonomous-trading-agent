# S1c Read-only REST adapters, rate-limit aware

## Goal

Add read-only access to Binance's public spot REST API, so S1d (WebSocket gap backfill) and S11a (backfill after restart or wake, D11) can ask for closed klines. Every answer is either validated data or `UNKNOWN` with a reason.

What it must do:

1. **Public data only, by construction.** The app can reach one exact origin and three exact paths with fixed query parameters: `GET /api/v3/time`, `GET /api/v3/exchangeInfo` and `GET /api/v3/klines`. Every other URL is refused before `fetch` runs, including every signed, account, order and withdrawal endpoint. The app sends no API key, no request header and no body, and it reads no environment variable for any of this.
2. **Closed bars by exchange time.** A kline is requested and accepted only when the exchange's own clock says it has closed: `serverTime` from `/api/v3/time`, minus a configured delay. The local clock never closes a bar. A bar that is still forming is never requested, so a provisional copy and a final copy of one bar never meet in one batch.
3. **Rate-limit aware, with no retry.** Read Binance's `X-MBX-USED-WEIGHT-1M` header after every response. Check the weight budget before each request. Obey `429` and `418` with `Retry-After`. Never retry inside a call. When anything is in doubt, the answer is `UNKNOWN` and no request is made.
4. **Reuse S1a and S1b (D13).** The REST kline array is the normalizer's row shape. Rows go through `validateKlines` unchanged. HTTP goes through `boundedGet`, with an allow-list wrapper on the `vision-http.ts` pattern. Symbols are checked with S1b's `checkSymbol`.
5. **Return, do not store.** S1c returns validated batches and stores nothing. It adds no migration, no table and no Nest provider.
6. **One real smoke check, after approval.** Three GETs show that the real responses match the fixtures and carry the weight header.

## Plan references

- Backlog S1c (`factory/backlog.md` line 19): "Read-only REST adapters, rate-limit aware."
- `progress.md` › Settlements › Market data › Hand-offs › **S1c and S1d**. The table under Scope › Hand-offs maps each item to a criterion or an Out line.
- `progress.md` › Current state › Market data: the S1a and S1b conventions (`boundedGet`, the allow-list wrapper, the endpoint scan, accumulated `history`, and summaries with no raw values).
- `factory/jobs/008-normalizer/human-approval.md` and `factory/jobs/009-bulk-loader/human-approval.md`. The amended history rule (S1b criterion 18) applies here too.
- SLICE_1_PLAN:
  - **§5 S1**: "REST adapters (read-only): exchangeInfo, klines, bookTicker, funding, OI, premium index; rate-limit aware". The WebSocket bullet's "gap backfill over REST after any reconnect" is the first consumer. The S1 "Done when" applies when S1d merges.
  - **§2**: spot, long only, paper. The timeframes are 15m, 1h, 4h and 1d. The data list includes "live book ticker".
  - **§4**: `market-data/binance-spot.ts` and `binance-futures.ts`. Calculation code is pure.
  - **D2**: built-in `fetch`, zod for external payloads, decimal.js for money.
  - **D3**: the universe is a config list (§11.5 is open). The startup liquidity check uses 24h quote volume and spread.
  - **D9** and §1: no Binance API keys and no secrets.
  - **D10**: paper fills use live best ask.
  - **D11**: backfill gaps over REST on restart or wake. Fail loudly.
  - **D12**: REST uses milliseconds.
  - **D13**: one TypeScript implementation.
  - **§8**: `reject_on_stale_data: true`.
  - **§12**: master phases 5 to 7 are spot and futures public data.
  - **S12**: "REST outage and 429s" and "clock skew" belong to the failure suite, which comes later.
- Master plan:
  - Part I §3, Rule 3 (credentials stay outside Claude), Rule 9 (UNKNOWN: reconcile, verify, resume; never blindly retry), Rule 11 (external content is data) and Rule 12 (default WAIT).
  - Part I §4: "exchange status" filters the universe.
  - Part II §13 (end): do not invent production numeric limits.
  - Part II §22: failure injection for "REST outage" and "rate limiting".
  - Part II §24, Phase 5 ("read-only Binance spot/futures REST adapters … No order placement") and Phase 7 ("Invalid data must never silently enter the strategy engine").

### Plan versus repo

1. **Endpoint set.** §5 S1 lists six REST endpoints. This job builds the spot subset that has a slice 1 consumer now: `exchangeInfo` and `klines`, plus `time`, which "closed by exchange time" requires. Futures funding, OI and premium index, and spot `bookTicker`, move to backlog items. The reasons are under Scope › Out, and Open decisions names the items. `factory/` is protected, so the orchestrator or the human adds them. This follows the S1b precedent, where derivatives bulk files became S1b2.
2. **File names.** §4 names `market-data/binance-spot.ts`. The adapter takes that name. `binance-futures.ts` stays for the derivatives item.
3. **The history hand-off.** The hand-off says "pass only the previous batch's `checked` output as `history`". S1b criterion 18 was amended at human approval: history is the run's accumulated `checked`, trimmed to `max(window + 1, last checked length)`, so chained runs equal one batch (D13). This job follows the amended rule. History still comes only from the adapter's own earlier `checked` output: never from the database, a WebSocket, or raw input.
4. **The endpoint scan** (`test/unit/market-data/purity.spec.ts`) bans `https://` and `binance.com` under `src/market-data/`. It is narrowed by exactly one file and one origin string. `progress.md` says `binance-vision.ts` is the only URL file under `src/` outside `src/config/`, and that line is updated.
5. **The `assets` comment.** `src/db/schema.ts` says `status` "arrive[s] with S1c". S1c stores nothing, so the comment changes to name the later job that stores exchange status. This is a comment-only change with no migration (Out).
6. **The universe liquidity check.** The S1b spec listed "the universe liquidity check (S1c)" as out of S1b. It is not in S1c either:
   - D3's check needs `ticker/24hr`, which §5 does not list.
   - It needs thresholds that the plan does not give.
   - The universe itself is §11.5.
   - No backlog item holds the check (see Open decisions).

## Scope

### In

**Endpoints and allow-list: `src/market-data/binance-spot-endpoints.ts`** (pure)

- `BINANCE_SPOT_REST_ORIGIN = 'https://api.binance.com'` is the only REST origin. This file is the only one under `src/` that names `binance.com`.
- `KLINES_MAX_LIMIT = 1000` is Binance's published maximum for `limit` on `/api/v3/klines`. A comment cites the source.
- Builders validate every argument first. They join validated segments, with no `new URL(` (that stays only in `src/config/secrets.ts`):
  - `timeUrl()` gives `${ORIGIN}/api/v3/time`.
  - `exchangeInfoUrl(symbol)` gives `${ORIGIN}/api/v3/exchangeInfo?symbol=${symbol}`.
  - `klinesUrl({ symbol, interval, startTime, endTime, limit })` gives `${ORIGIN}/api/v3/klines?symbol=…&interval=…&startTime=…&endTime=…&limit=…`, in exactly that order.
  - `symbol` goes through `checkSymbol` from `binance-vision.ts`.
  - `interval` is a `KlineInterval`.
  - `startTime` and `endTime` are safe non-negative integers, with `startTime <= endTime`.
  - `limit` is an integer from 1 to `KLINES_MAX_LIMIT`.
  - A bad argument throws a `TypeError` or `RangeError` naming it.
- `isAllowedRestUrl(url)` is true only for a string that one of the three builders could have produced, byte for byte. It parses the string against that strict grammar and rebuilds it with the builder. Every other URL is false, including:
  - another scheme, host, port or user-info
  - another path, a trailing `/`, a different case
  - a query parameter that is missing, extra, repeated or out of order
  - `%`, `..`, `//`, `#`, or an empty value

**HTTP: `src/shared/bounded-fetch.ts` (extended) and `src/market-data/rest-http.ts`**

- `boundedGet(url, limits, options?)` gains an optional third argument `{ pickHeaders: readonly string[] }`:
  - With it, every `ok: true` result, whatever the status (2xx, 418, 429, 5xx), carries `headers`: an object with only the listed lower-case names that the response actually had.
  - A picked value longer than `MAX_HEADER_VALUE_CHARS` (64) is left out, as if absent.
  - Without it, the result has no `headers` key, so S1b's callers and tests are unchanged.
- The request stays `method: 'GET'`, `redirect: 'error'`, `signal`, with no `headers` and no `body`.
- `RestHttpGet` is the REST port, which tests replace with a fake. The production `restHttpGet(get = boundedGet)` rejects any URL for which `isAllowedRestUrl` is false with a `RangeError`, before `get` or `fetch` is called. This is the `vision-http.ts` pattern.

**Input-safety limits: `src/market-data/rest-limits.ts`** (exported constants, each with a comment)

| Constant | Value | Why |
|---|---|---|
| `MAX_TIME_BODY_BYTES` | 1 KiB | `{"serverTime":…}` is about 30 bytes |
| `MAX_EXCHANGE_INFO_BODY_BYTES` | 256 KiB | a one-symbol answer is a few KiB |
| `MAX_KLINES_BODY_BYTES` | 1 MiB | 1,000 rows of about 200 bytes |
| `MAX_FIELD_CHARS` | 64 | the longest string element accepted in a kline row; Binance decimals are about 15 characters |
| `REST_TIMEOUT_MS` | 10 000 | one GET, body included |

These bound what an untrusted answer can make the process hold, as the S1b limits do. They are not trading or risk limits, so master §13 does not apply. They are listed in Open decisions for confirmation.

**Payloads: `src/market-data/rest-payloads.ts`** (pure)

- Decoding: UTF-8 with `fatal: true`, then `JSON.parse` inside a guard, then a zod schema. A failure is a reason, never a throw. The reasons are `bad_encoding`, `bad_json` and `bad_shape`.
- **time.** `{ serverTime }` must be an integer that `normalizeEpoch` reads with unit `ms`. Anything else is `bad_server_time`.
- **exchangeInfo** (one symbol). The schema reads only these fields, and zod strips the rest. Each string is at most `MAX_FIELD_CHARS`.
  - `rateLimits[]`: `rateLimitType`, `interval`, `intervalNum` and `limit`. Exactly one `REQUEST_WEIGHT` / `MINUTE` / `1` entry with a positive integer `limit` must exist, else `bad_shape`.
  - `symbols[]`: exactly one entry, whose `symbol` equals the request, else `symbol_mismatch`. From it: `status` (`^[A-Z_]{1,32}$`), `baseAsset` and `quoteAsset`.
  - The result is `{ symbol, symbolStatus, trading: symbolStatus === 'TRADING', baseAsset, quoteAsset, requestWeightPerMinute }`.
- **klines.** These reject the whole response, with nothing validated and nothing returned:
  - The top level is not an array: `bad_shape`.
  - The response has more rows than the request's `limit`: `too_many_rows`.
  - Any string element of any row is longer than `MAX_FIELD_CHARS`: `field_too_long`.

  Everything else about a row (a wrong length, a wrong type, a JS number where a price should be) is row content. It goes to `validateKlines` unchanged, which quarantines it. Money is never read from a JS `number`, because the normalizer refuses one (`bad_number`).

**Rate limiter: `src/market-data/rest-rate-limit.ts`** (pure: state in, state out, clock passed in)

- **Options** come from `parseSpotRestOptions(input)`, a strict zod object. Every field is required, and there are no defaults:

  | Field | Rule |
  |---|---|
  | `maxUsedWeight1m` | safe integer ≥ the costliest operation (`weights.time + weights.klines`) |
  | `weights.time`, `weights.exchangeInfo`, `weights.klines` | safe integer ≥ 1 |
  | `backoffWithoutRetryAfterMs` | safe integer ≥ 1 |
  | `closeDelayMs` | safe integer, 1 ≤ value < `INTERVAL_MS['15m']` |

  A missing, unknown or invalid field throws, naming it.
- **Headers.** `x-mbx-used-weight-1m` and `retry-after` are read only when they match `^[0-9]{1,9}$`. Anything else is unreadable.
- **Window.** The header names a 1-minute window, so the limiter uses 60 000 ms. A count read from a header holds until 60 000 ms have passed on the monotonic clock since it was read. It then falls to 0. This is conservative, because it never resets sooner than Binance does.
- **Ceiling.** The effective ceiling is `min(maxUsedWeight1m, requestWeightPerMinute)` once an `exchangeInfo` answer has been seen. Until then it is `maxUsedWeight1m`.
- **Admission.** An operation's whole cost is checked before its first request (`time + klines` for `closedKlines`, `exchangeInfo` for `exchangeInfo`). It is refused when `used + cost > ceiling`, with `weight_budget`, and when a block is active, with that block's reason. A refusal makes no request and carries `retryAfterMs`. Equality is admitted.
- **Observation** happens after every response, whatever its status:
  - A readable used-weight header replaces the count.
  - No readable header (or a timeout or network failure after the request went out) sets the count to the ceiling for the next 60 000 ms. When in doubt, wait.
  - `429` blocks every operation until `now + Retry-After × 1000`, with reason `rate_limited`.
  - `418` does the same with reason `ip_banned`.
  - An unreadable `Retry-After` uses `backoffWithoutRetryAfterMs`.
  - A new block never shortens an existing one: the later end wins.
- The limiter state lives in memory, one per adapter instance.

**Adapter: `src/market-data/binance-spot.ts`**

- `createSpotRest(deps, options)`:
  - `deps`: `{ http: RestHttpGet; monotonicMs: () => number; wallClockMs: () => number }`
  - `options` is parsed by `parseSpotRestOptions`.
- Clocks: the monotonic clock times the limiter only. The wall clock is used only to report `clockOffsetMs`. Neither one ever decides whether a bar is closed.
- Operations run one at a time through an internal queue, so two callers never interleave requests or weight observations.
- Each GET passes its endpoint's body cap and `REST_TIMEOUT_MS`, and picks `x-mbx-used-weight-1m` and `retry-after`.
- **`exchangeInfo(symbol)`** gives `{ status: 'OK', … }` (see Payloads) or `{ status: 'UNKNOWN', reason, retryAfterMs? }`. It updates the limiter ceiling.
- **`closedKlines({ symbol, interval, fromMs, toMs, outlier, history? })`** works in these steps:
  1. **Arguments.** A bad argument throws before any request:
     - `symbol` is checked with `checkSymbol`
     - `interval` is a `KlineInterval`
     - `fromMs < toMs`, both aligned to the interval
     - `(toMs - fromMs) / step ≤ KLINES_MAX_LIMIT`, so one call is one page
     - `outlier` is required, with no default
     - `history`, if given, is a `KlineHistory` (see below) for the same symbol and interval
  2. **Admission** for `time + klines`.
  3. **`GET /api/v3/time`**. Any failure returns `UNKNOWN`, and klines are never requested. Then `asOfMs = serverTimeMs - closeDelayMs`.
  4. **The closed boundary** is `floor(asOfMs / step) × step`. The effective range is `[fromMs, min(toMs, boundary))`. If it is empty, the call returns `OK` with no rows, and klines are not requested.
  5. **`GET /api/v3/klines`** with `startTime = fromMs`, `endTime = effective toMs - 1` and `limit` = the slot count. Because no requested slot is still forming, a provisional copy of a bar is never requested.
  6. **Payload checks**, then exactly one `validateKlines(rows, { symbol, interval, range: effective, asOfMs, outlier, history })`. It runs only on the rows of that one response.
  7. **The result.** `OK` gives:
     - `range`, `requestedRange`, `serverTimeMs`, `asOfMs`, `clockOffsetMs` (`serverTimeMs - wallClockMs()` read before the time GET) and `roundTripMs`
     - `rows`, `candles`, `quarantined` (records with their raw row), `missing`, `unjudged`, `duplicatesCollapsed`, `outOfOrder`, `timeUnits` (`{ ms, us, unreadable }`) and `trailingFlatBars`
     - `weightSource` (`header` or `none`)
     - the next `history`

     There is no `open` or provisional field. `UNKNOWN` gives `reason`, `status` when it is an HTTP status, and `retryAfterMs` when known, with no data and no history.
- **`KlineHistory`** is an opaque value, made only by `closedKlines` from its own `checked` output: the previous history plus this call's `checked`, trimmed to `max(window + 1, checked.length)`, the S1b rule. It is bound to the symbol and interval. A plain array, a copied object or another symbol's history throws a `TypeError` before any request. After an `UNKNOWN`, the caller's earlier history stays valid.
- `UNKNOWN` reasons: `weight_budget`, `rate_limited`, `ip_banned`, `timeout`, `network`, `redirect`, `too_large`, `http_error` (with `status`), `bad_encoding`, `bad_json`, `bad_shape`, `bad_server_time`, `symbol_mismatch`, `too_many_rows` and `field_too_long`.
- No `UNKNOWN` result and no thrown error carries any body text or header value (Rule 11). The REST files import no logger and log nothing. The caller logs counts and reasons.

**Data health: `src/market-data/data-health.ts`** (pure)

- `trailingFlatRun(candles)` counts the bars at the end of the list where `open`, `high`, `low` and `close` are equal by `Decimal.eq`. `closedKlines` reports it as `trailingFlatBars`. No threshold and no verdict are in code. Those belong to S3 and S7a (see Out).

**Smoke entry: `src/rest-smoke.ts`**, built to `dist/rest-smoke.js`, for the `[human]` criterion

- `run(argv, deps)` returns an exit code, on the `src/backfill.ts` pattern.
- Each of the six options fields is a required flag with no default:
  - `--max-used-weight-1m`
  - `--weight-time`
  - `--weight-exchange-info`
  - `--weight-klines`
  - `--backoff-without-retry-after-ms`
  - `--close-delay-ms`
- A missing, unknown, repeated or invalid flag exits 2, names the flag, and makes no request.
- It builds no Nest context, reads no settings, opens no database connection and reads no environment variable.
- It makes two calls in order:
  1. `exchangeInfo('BTCUSDT')`
  2. `closedKlines` for BTCUSDT 15m over `[1790812800000, 1790899200000)`, with outlier window 4 and multiple 1000, and no history
- It prints one JSON line with counts, times, statuses and request paths, and no price, volume or raw value. It exits 0 when both answers are `OK`, else 1.
- No `package.json` script is added. The command runs `node dist/rest-smoke.js`.

**Hand-offs from S1a** (`progress.md` › Settlements › Market data › Hand-offs › S1c and S1d)

| Hand-off | Here |
|---|---|
| Map the REST and WebSocket `k` payloads into the row shape or a `Candle` | **REST: In.** The REST array is the row shape. It goes to `validateKlines` unchanged, and the committed REST fixture equals the bulk fixture (criterion 17). **WebSocket `k`: Out**, to S1d, which owns the stream. |
| Cap payload and field length where data comes in; `parseNonNegativeDecimal` has no length limit | **In.** Body caps per endpoint, `MAX_FIELD_CHARS` before any decimal parse, header values capped at 64 characters and read with bounded patterns (criteria 7, 9, 18). |
| Pass only the previous batch's `checked` as `history`; history prices are not re-validated | **In**, with the S1b amended rule (Plan versus repo 3). History is an opaque `KlineHistory` that only `closedKlines` makes, so no other input can be passed in (criterion 21). |
| A bar counts as closed only by the exchange's signal; a provisional and a final copy never land in one batch | **REST: In.** Exchange `serverTime` minus `closeDelayMs`; forming bars are never requested; one `validateKlines` call per response (criteria 14 to 16). **WebSocket `x` flag, and merging REST with WebSocket bars: Out**, to S1d. |
| `freshness` sees only close times, so a feed stuck on flat bars reads FRESH; treat a long flat run as a data-health signal | **In as reporting**: `trailingFlatBars` (criterion 22). **Out**: the threshold and the UNKNOWN verdict go to S3 and S7a, because the plan gives no number. |

**Housekeeping**

- `progress.md`:
  - Current state › Market data: the REST adapter, its three endpoints, the allow-list, the limiter (`x-mbx-used-weight-1m`, `Retry-After`, `418`), closure by `serverTime`, the limits, and the fact that nothing is stored.
  - The URL-file line corrected (Plan versus repo 4).
  - Settlements › Market data: the choices in Open decisions; the S1c hand-offs marked done or moved; new hand-offs to S1d, S3/S7a and S11a/S12 (see Out).
  - The Done line `- [x] S1c …`, and Next names S1d.
- `src/db/schema.ts`: the `assets` comment only (Plan versus repo 5).
- `tests.json`: one entry per new spec, milestone `S1`. The `covers` text is corrected for each updated spec.

### Out

- **Futures funding, OI and premium index REST** (`fapi.binance.com`, plus `/futures/data/` for OI history):
  - Nothing reads them before S2c.
  - Funding and premium values are signed, and `parseNonNegativeDecimal` refuses them. S1b2 settles their row schemas first, and a second parser here would break D13.
  - The futures host has its own weight limits, which would need a second limiter configuration.
  - This becomes a new backlog item, after S1b2 and before S2c (Open decisions).
- **Spot `bookTicker` REST.**
  - Its slice 1 consumers are paper fills at best ask (D10), the `spread_too_wide` veto and `max_spread_bps`. They read live quotes from the S1d `bookTicker` stream.
  - The spot REST answer carries no exchange timestamp, so a REST quote could only be dated by the request.
  - Its only REST use is the D3 startup liquidity check, which also needs `ticker/24hr`, and that check has no thresholds and no backlog item yet (Open decisions).
- **Storage.** S1c returns validated data and stores nothing: no `candles` or `market_data_quarantine` write, no `assets.status`, no migration.
  - S1d's gap backfill is the first job that persists REST bars. It also decides how they meet stored bulk bars (`stored_conflict`).
  - The quarantine key `(source_file, row_index, reason)` has no file for a REST row. Changing it is a migration, and S1d brings it to a human.
- **Nest wiring and the source of the option values.** No provider is added. Values for `parseSpotRestOptions` come from config that S1d (or S11a) wires, with a human if it touches `src/config/`. That job must create exactly one `SpotRest` per process, so all callers share one limiter.
- **Limiter state across restarts.** It is in memory only, so a restart during a `418` ban forgets the ban. This is handed to S11a and S12: for example, persist the block end or wait out `backoffWithoutRetryAfterMs` at boot.
- **Clock-offset policy.** `clockOffsetMs` is reported. The threshold that makes it UNKNOWN, and `maxAgeMs` for `freshness`, belong to S3, S7a and S12 ("clock skew").
- **Flat-run threshold and verdict** go to S3 and S7a.
- **Multi-page fetches.** One call is at most 1,000 slots. The caller chains calls with `history`.
- **`RAW_REQUESTS` and `ORDERS` limits.** Slice 1's request volume is far below the raw-request limit, and orders do not exist.
- **WebSocket anything** (S1d), **the D3 liquidity check**, and **`exchangeInfo` filters** (tick size, step size, min notional), which S8 parses for its own needs.
- **Changes to `normalizer.ts`, `validator.ts`, `bulk-loader.ts`, `binance-vision.ts` or `vision-http.ts` logic.** This job only imports `checkSymbol`.
- **New dependencies.**
- **Protected and job-owned files:** `src/config/`, `src/db/migrations/`, `factory/`, `.claude/`, `CLAUDE.md`, the plans, `docker-compose.yml`, `.env*`.

## Acceptance criteria

Suites:
- `unit`: `pnpm test`, which the gate runs. No network, database or Docker.
- `db`: `pnpm test:db`. No new db criterion; existing db specs must still pass.
- `e2e`: `pnpm test:e2e`. No new e2e criterion; existing e2e specs must still pass.
- `[human]`

No automated test reaches the network. REST is a fake `RestHttpGet` that serves committed fixtures under `test/fixtures/market-data/`, or a loopback `node:http` server for `boundedGet` alone. Fixtures and tests never write the origin as a literal: they import `BINANCE_SPOT_REST_ORIGIN`, because the endpoint scan covers them.

**Endpoints and allow-list** (`test/unit/market-data/binance-spot-endpoints.spec.ts`, `binance-spot-endpoints.property.spec.ts`; unit)

1. **The builders give exact strings**, each built in the test from the imported origin constant:
   - `timeUrl()` is `` `${ORIGIN}/api/v3/time` ``.
   - `exchangeInfoUrl('BTCUSDT')` is `` `${ORIGIN}/api/v3/exchangeInfo?symbol=BTCUSDT` ``.
   - `klinesUrl({ symbol: 'BTCUSDT', interval: '15m', startTime: 1790812800000, endTime: 1790899199999, limit: 96 })` is `` `${ORIGIN}/api/v3/klines?symbol=BTCUSDT&interval=15m&startTime=1790812800000&endTime=1790899199999&limit=96` ``.
2. **Bad arguments throw**, naming the argument, and no string is returned:
   - each bad symbol from S1b criterion 2
   - an interval of `5m` or `1M`
   - a time that is negative, `1.5`, `2**53` or `NaN`
   - `startTime > endTime`
   - a limit of 0, 1001 or 1.5
3. **What the allow-list refuses.** `isAllowedRestUrl` is false for each URL in a committed list:
   - **Signed, account, order and withdrawal paths:** `/api/v3/order`, `/api/v3/order/test`, `/api/v3/order/oco`, `/api/v3/orderList/oco`, `/api/v3/openOrders`, `/api/v3/allOrders`, `/api/v3/account`, `/api/v3/myTrades`, `/api/v3/rateLimit/order`, `/api/v3/userDataStream`, `/sapi/v1/capital/withdraw/apply`, `/sapi/v1/capital/config/getall`, `/sapi/v1/asset/transfer`, `/fapi/v1/order`.
   - **A valid klines URL with one change:**
     - an added `&signature=…`, `&timestamp=…`, `&recvWindow=…` or `&apiKey=…`
     - a parameter removed, repeated or moved
     - an empty value
   - **Path tricks:** `/api/v3/time?x=1`, `/api/v3/time/`, `/API/v3/time`, `/api/v3/../v3/time`, `%2e%2e`, `//`, `#frag`.
   - **Host tricks:**
     - `http://` instead of `https://`
     - `api1.binance.com`
     - `api.binance.com.evil.example`
     - `api.binance.com@evil.example`
     - `api.binance.com:443`
     - `data.binance.vision`
4. **Property** (fast-check, ≥ 500 runs):
   - Every URL a builder makes from valid generated arguments is allowed.
   - For arbitrary strings, and for allowed URLs with one character inserted, deleted or changed, `isAllowedRestUrl(u)` is true only when a builder reproduces `u` byte for byte from the parts parsed out of it.
5. **The production `RestHttpGet`** (`test/unit/market-data/rest-http.spec.ts`; unit):
   - `restHttpGet(get)` rejects every URL from criterion 3 with a `RangeError`, and spies show that neither `get` nor `globalThis.fetch` was called.
   - An allowed URL reaches `get` with its limits and pick list unchanged.
6. **No credentials, by construction** (`test/unit/tooling/no-credentials.spec.ts`, plus new loopback cases in `bounded-fetch.spec.ts`; unit):
   - No non-spec source under `src/` contains `x-mbx-apikey` (case-insensitive), `apiKey`, `signature`, `recvWindow`, `createHmac`, `BINANCE_API` or `secretKey`.
   - No non-spec source contains the words `POST`, `PUT` or `PATCH` as an HTTP method (`DELETE` is already banned by `drizzle.spec.ts`).
   - In `boundedGet`, the loopback server sees `GET`, no request body, and no `x-mbx-apikey`, `authorization` or `cookie` header.
   - The `RequestInit` passed to `fetch` (spied) has exactly the keys `method`, `redirect` and `signal`.
   - None of `binance-spot*.ts`, `rest-*.ts` or `rest-smoke.ts` contains `process.env`, `node:crypto` or `--env-file`.
   - `settingsSchema` keys are still exactly `DATABASE_URL`, `TRADER_MODE` and `DATABASE_IDENTITY` (the existing `repo-files.spec.ts` case passes unchanged).

**HTTP headers** (`test/unit/shared/bounded-fetch.spec.ts`, new cases; unit)

7. With `pickHeaders: ['x-mbx-used-weight-1m', 'retry-after']`, these hold against the loopback server:
   - A 200 returns `headers` with exactly the picked names that the server sent.
   - 429 and 418 responses return `{ ok: true, status, body: <empty>, headers }`, with `retry-after` included.
   - A header the server sent but that was not picked (`set-cookie`, `x-mbx-apikey`) is never returned.
   - A picked value of 65 characters is left out, and one of 64 is kept.

   Without the option, the result has no `headers` key. Every existing case in the file passes unchanged.

**Rate limiter** (`test/unit/market-data/rest-rate-limit.spec.ts`, `rest-rate-limit.property.spec.ts`; unit)

8. **Options are required.** `parseSpotRestOptions` throws, naming the field, for each of these:
   - each of the six fields left out
   - an unknown key
   - a value that is `0`, `-1`, `1.5`, `'5'`, `2**53` or `NaN`
   - `closeDelayMs` of 900 000
   - `maxUsedWeight1m` below `weights.time + weights.klines`

   A text scan of `rest-rate-limit.ts` and `binance-spot.ts` finds no `.default(`, `.catch(` or `??` on any options field.
9. **Header parsing.** `parseUsedWeight` and `parseRetryAfter` accept `0`, `7` and `999999999`. They treat each of these as unreadable: `''`, `-1`, `1.5`, `1e3`, `' 5'`, `'5 '`, `'0x10'`, a 10-digit value, and an HTTP-date.
10. **Admission and window.**
    - With the ceiling at 100, used weight 97 from a header, and cost 3, the operation is admitted. At used weight 98 it is refused as `weight_budget`, with `retryAfterMs` equal to the time left in the 60 000 ms window.
    - A later readable header replaces the count, whether lower or higher.
    - The count falls to 0 exactly 60 000 ms after the last reading.
    - A 2xx with no readable header, a timeout, or a network failure sets the count to the ceiling for 60 000 ms.
    - After an `exchangeInfo` answer with `requestWeightPerMinute` 50 and `maxUsedWeight1m` 100, the ceiling is 50. With 200 it stays 100.
11. **429 and 418.**
    - A 429 with `Retry-After: 7` blocks every operation for exactly 7 000 ms: refused at +6 999 ms with `rate_limited`, admitted at +7 000 ms.
    - A 418 does the same with `ip_banned`.
    - An unreadable `Retry-After` blocks for `backoffWithoutRetryAfterMs`.
    - A second 429 with a shorter `Retry-After` does not shorten the block.
12. **Property** (≥ 500 runs). Over generated sequences of operations, responses and monotonic clock steps:
    - Responses: status 200, 400, 418, 429, 500, timeout or network.
    - The used-weight and retry-after headers are present, absent or malformed.

    These hold throughout:
    - Nothing is admitted while a block is active.
    - Nothing is admitted when the last reading plus the costs admitted since then plus the new cost would pass the ceiling within 60 000 ms of that reading.
    - The number of GETs the fake sees equals the number of admitted requests, so nothing is ever retried.

**Closed bars and time** (`test/unit/market-data/binance-spot.spec.ts`, `binance-spot.property.spec.ts`, with a fake `RestHttpGet` and fake clocks; unit)

13. **Time first, then klines, with no retry.**
    - A successful `closedKlines` makes exactly two GETs: `timeUrl()`, then the klines URL.
    - For each time failure, the result is `UNKNOWN` with that reason, the fake saw exactly one GET, and klines were never requested. The failures:
      - a 429, a 418, a 500, a timeout, a network failure
      - a body over `MAX_TIME_BODY_BYTES`
      - invalid UTF-8, or a body that is not JSON
      - a `serverTime` that is a string, a float, µs (`1790812800000000`), before 2017, or missing
    - For each klines failure, the fake saw exactly two GETs.
14. **Closed by exchange time, never by the local clock.** Take 15m with `fromMs` 1790812800000 and `toMs` 1790820000000 (8 slots), and `serverTimeMs` 1790813700500:
    - With `closeDelayMs` 1 000, `asOfMs` is 1790813699500. The boundary is 1790812800000, the range is empty, no klines GET is made, and the result is `OK` with `rows: 0`.
    - With `closeDelayMs` 200, the boundary is 1790813700000. The klines GET has `endTime=1790813699999&limit=1`, and `range.toMs` is 1790813700000.

    Setting the wall and monotonic clocks one hour or one day ahead or behind changes neither the requested URL nor the accepted set.
15. **Property** (≥ 500 runs). For generated `serverTimeMs`, `closeDelayMs`, interval and request range:
    - Every requested `endTime` is below `floor((serverTimeMs - closeDelayMs) / step) × step`.
    - Every returned candle has `closeTimeMs < serverTimeMs - closeDelayMs`.
    - The result's `range.toMs ≤ toMs`, and `requestedRange` echoes the input.
16. **No provisional copy in a batch.**
    - The `OK` result type has no `open` field (a type-level test with `expectTypeOf`), and `validateKlines`'s `open` output is not returned.
    - A fake klines answer that adds the forming bar after the boundary quarantines it as `future_bar` or `outside_range`. It is never in `candles`, and no slot is reported twice.
    - A spy shows exactly one `validateKlines` call per `closedKlines`, with exactly the rows of the one klines response.
17. **REST rows are the S1a row shape (D12, D13).**
    - The committed 8-row REST fixture (`btcusdt-15m-2026-10-01.rest.json`), served by the fake, gives 8 candles equal to the bulk CSV fixture parsed by `normalizeKlineRow`: times by `===`, money by `Decimal.eq`, `tradeCount` by `===`.
    - `timeUnits` is `{ ms: 8, us: 0, unreadable: 0 }`.
    - `rows === candles.length + quarantined.length + duplicatesCollapsed`.
    - `normalizer.ts` and `validator.ts` are byte-identical to `main` (criterion 27).
18. **Payload caps.** The fake records the limits of each GET: `maxBytes` is the endpoint's constant, and `timeoutMs` is `REST_TIMEOUT_MS`. In every reject case below, `validateKlines` is not called and the result holds no rows:
    - A klines body over `MAX_KLINES_BODY_BYTES`: `too_large`.
    - Invalid UTF-8: `bad_encoding`.
    - Not JSON: `bad_json`.
    - A JSON object: `bad_shape`.
    - `limit + 1` rows: `too_many_rows`.
    - A row with a 65-character string field: `field_too_long`.
    - A 64-character decimal field reaches `validateKlines`, where it is accepted or quarantined by the S1a rules.
    - A price given as a JSON number is quarantined `bad_number`.

**`exchangeInfo`** (`binance-spot.spec.ts`; unit)

19. **Answers.**
    - The committed one-symbol fixture gives `OK` with `symbol: 'BTCUSDT'`, `symbolStatus: 'TRADING'`, `trading: true`, the fixture's base and quote assets, and `requestWeightPerMinute` from its `REQUEST_WEIGHT` / `MINUTE` / `1` entry.
    - A status of `BREAK` gives `trading: false`.
    - Zero symbols, two symbols, or a different symbol gives `UNKNOWN` `symbol_mismatch`.
    - No `REQUEST_WEIGHT` / `MINUTE` / `1` entry, a non-integer limit, or a status that fails `^[A-Z_]{1,32}$` gives `UNKNOWN` `bad_shape`.
    - The answer lowers the limiter ceiling as in criterion 10.

**Rate limits end to end** (`binance-spot.spec.ts`; unit)

20. **Each case:**
    1. A klines answer of 429 with `Retry-After: 7` gives `UNKNOWN` `rate_limited` with `retryAfterMs` 7 000, after exactly two GETs. A call at +6 999 ms makes no GET and gives `rate_limited`. A call at +7 000 ms proceeds.
    2. Case 1 with 418 gives `ip_banned`.
    3. A time answer with `x-mbx-used-weight-1m: 5999`, against a ceiling of 6 000, refuses the next call (cost 3) as `weight_budget` before any GET.
    4. A 200 klines answer with no weight header returns `OK` data with `weightSource: 'none'`. The next call is refused as `weight_budget` until 60 000 ms have passed.
    5. A 500 gives `http_error` with `status: 500`, after exactly two GETs.
    6. Two concurrent `closedKlines` calls give the GET sequence time, klines, time, klines, never interleaved.

**History** (`binance-spot.spec.ts`, `binance-spot.property.spec.ts`; unit)

21. **Only the adapter's own history.**
    - Each of these throws a `TypeError` before any GET when passed as `history`: a plain `Candle[]`, a spread copy of a `KlineHistory`, or a `KlineHistory` from another symbol or interval.
    - An `UNKNOWN` result has no `history`, and the earlier history still works on the next call.
    - **Property** (≥ 200 runs): for generated multi-slot series served in consecutive adjacent calls, with `result.history` chained, the accepted, outlier and unjudged sets across the calls equal those of one `validateKlines` over the whole range with the same `asOfMs` (D13).

**Data health** (`test/unit/market-data/data-health.spec.ts`; unit)

22. **Flat runs.**
    - `trailingFlatRun` returns 0 for an empty list, 3 for three flat bars at the end after a normal bar, and 0 when the last bar is not flat.
    - `closedKlines` over 6 flat fixture bars reports `trailingFlatBars: 6`, and the bars are still accepted under the S1a rules.
    - A text scan finds no numeric threshold next to `trailingFlatBars` or `trailingFlatRun` in `src/`.

**External content is data** (`binance-spot.spec.ts`; unit)

23. **Rule 11.** The six hostile strings from S1b criterion 19 are planted in kline fields, in an `exchangeInfo` status, in an error-response body, and in `x-mbx-used-weight-1m` and `retry-after` values. Then:
    - The kline rows are quarantined with their raw row intact.
    - `JSON.stringify` of every `UNKNOWN` result and every thrown error message contains none of the strings.
    - The REST files import no logger (`purity.spec.ts`, criterion 24).

**Scans and recorded-state tests** (unit)

24. **The endpoint scan, narrowed** (`purity.spec.ts`).
    - The criterion-26 needles stay banned in every file under `src/market-data/`, `test/unit/market-data/` and `test/fixtures/market-data/`, with two exceptions:
      - the existing `binance-vision.ts` one
      - `src/market-data/binance-spot-endpoints.ts`, which contains `https://api.binance.com` exactly once and no other URL
    - No other file under `src/` names `binance.com`, case-insensitively.
    - The S1b cases pass unchanged.
    - `PURE_FILES` adds `binance-spot-endpoints.ts`, `rest-payloads.ts`, `rest-rate-limit.ts`, `data-health.ts` and `binance-spot.ts`, under the same import allow-list and hidden-input bans. `binance-spot.ts` takes its clocks from `deps`, so it never names `Date.now`, `performance` or `fetch(`.
25. **Housekeeping** (`repo-files.spec.ts`), with these exact updates:
    - `/^- \[x\] S1c /m`.
    - Next matches `/^- S1d /m` and still says `S0 is complete`. The existing "names S1c as next" case changes to S1d, and that is the only changed assertion.
    - Current state › Market data names `` `binance-spot.ts` ``, `x-mbx-used-weight-1m`, `Retry-After` and `serverTime`.
    - Settlements › Market data names `S1d`, `S11a` and `S3`.
    - `tests.json` lists every new spec once with milestone `S1`, and the existing registry tests pass.
26. **Dependencies.**
    - `package.json` and `pnpm-lock.yaml` are unchanged, with no new script.
    - `pnpm install --frozen-lockfile` passes.
    - `dependencies.spec.ts` (D9) and `no-telemetry.spec.ts` pass unchanged.
27. **Whole job.**
    - `pnpm test`, `pnpm lint`, `pnpm typecheck` and `pnpm build` pass.
    - `pnpm test:db` and `pnpm test:e2e` pass after `make db-up`, with their output pasted in `build.md`.
    - No test is deleted, skipped or loosened, beyond the exact updates in criteria 24 and 25.
    - A unit test compares `git show main:<path>` with the working file for `normalizer.ts`, `validator.ts`, `bulk-loader.ts` and `vision-http.ts`, and finds them identical. Where git is unavailable, the builder pastes `git diff --stat main` in `build.md` instead.
    - Nothing changes under `src/config/`, `src/db/migrations/`, `factory/`, `.claude/`, `CLAUDE.md`, the plans, `docker-compose.yml` or `.env*`. The only change to `src/db/schema.ts` is the `assets` comment.
    - `dist/rest-smoke.js` exists after `pnpm build`.
28. **Smoke entry** (`test/unit/market-data/rest-smoke.spec.ts`; unit).
    - `run(argv, deps)` with the full flag set and a fake `RestHttpGet` serving the fixtures prints exactly one JSON line and returns 0.
    - With either answer `UNKNOWN`, it returns 1.
    - Each flag left out, an unknown flag, a repeated flag, or a value of `0` returns 2, names the flag, and makes no GET.
    - The printed line contains no fixture price or volume string.
    - It succeeds with an empty `process.env`.
29. **[human] Real smoke check. It is required, and S1c does not merge without it.**

    The orchestrator runs it only after the human approves these three GETs to `api.binance.com`, with a total published weight of about 23:
    - `/api/v3/exchangeInfo?symbol=BTCUSDT`
    - `/api/v3/time`
    - `/api/v3/klines` for BTCUSDT 15m on 2026-10-01

    It runs from the job worktree root, after the gate passes:

    ```sh
    . factory/env.sh
    cd local-trading-agent-backend
    pnpm build
    env -i PATH="$PATH" HOME="$HOME" node dist/rest-smoke.js \
      --max-used-weight-1m 100 --weight-time 1 --weight-exchange-info 20 --weight-klines 2 \
      --backoff-without-retry-after-ms 120000 --close-delay-ms 2000
    echo "exit=$?"
    ```

    These option values are for the smoke check only. They are not production values, and the human confirms them when approving.

    Expected result: `exit=0`, and stdout holds exactly one JSON line with these values:

    | Field | Value |
    |---|---|
    | requests, in order | the three URLs above, the klines one ending `startTime=1790812800000&endTime=1790899199999&limit=96` |
    | `exchangeInfo.status` | `"OK"` |
    | `exchangeInfo.symbolStatus` | `"TRADING"` |
    | `exchangeInfo.requestWeightPerMinute` | a positive integer (record it) |
    | `exchangeInfo.weightSource` | `"header"` |
    | `klines.status` | `"OK"` |
    | `klines.range` | `{"fromMs":1790812800000,"toMs":1790899200000}` |
    | `klines.rows` | `96` |
    | `klines.accepted` | `96` |
    | `klines.quarantined` | `{}` |
    | `klines.missing` | `[]` |
    | `klines.unjudged` | `5` |
    | `klines.duplicatesCollapsed` | `0` |
    | `klines.outOfOrder` | `0` |
    | `klines.timeUnits` | `{"ms":96,"us":0,"unreadable":0}` |
    | `klines.firstOpenTimeMs` | `1790812800000` |
    | `klines.lastOpenTimeMs` | `1790898300000` |
    | `klines.lastCloseTimeMs` | `1790899199999` |
    | `klines.weightSource` | `"header"` |
    | `serverTimeMs`, `clockOffsetMs`, `roundTripMs`, `trailingFlatBars`, used weight after each call | record them |

    The open times match S1b's `real-file-check.md` for the same day: the same bars in ms instead of µs.

    The orchestrator pastes the command, the full stdout and the exit code into `factory/jobs/010-rest-adapters/rest-smoke-check.md`.
    - **Any value differs:** the job goes back to the builder, with a new fixture that reproduces the difference.
    - **`weight_budget`:** this IP used weight elsewhere. Rerun once after a minute.
    - **A 403 or 451:** the origin is not reachable from this network. The human decides the origin (Open decisions).
    - **Never rerun after a 418 or 429.** Report it and stop.

## Rules that apply

- **No real orders and no secrets.**
  - Only three public GET paths on one origin are reachable, and the allow-list refuses everything else before `fetch` (criteria 3 to 6).
  - No API key, header, signature or environment variable exists in the REST code. No exchange package is added (D9 test).
  - Automated tests use fakes only. The one real call is the `[human]` criterion 29.
- **UNKNOWN: reconcile, verify, resume. Never blindly retry (Rule 9).**
  - No call retries.
  - `429` and `418` are obeyed.
  - A missing weight header waits out the window.
  - A failed time call stops the klines call.
  - Every failure is `UNKNOWN` with no data (criteria 12, 13 and 20).
- **Default action is WAIT, and UNKNOWN blocks entries.** An `UNKNOWN` answer carries no candles. Consumers treat it as stale or missing, which blocks entries (S3, S7a). Nothing here blocks an exit, and no exit path is touched.
- **No look-ahead.** Bars close by exchange time minus a delay, never by the local clock. Forming bars are never requested. History comes only from the adapter's own `checked` output (criteria 14 to 16, 21).
- **Invalid data is quarantined, never silently used. Missing data is explicit.** Every row is accounted for, and slots without an accepted candle are listed in `missing` (criterion 17).
- **External content is data (Rule 11).** Bodies and headers are capped and parsed by schema. No body text or header value reaches a result reason, an error or a log (criteria 7, 18 and 23).
- **Money is `Decimal`.** Prices come only from strings, through the S1a normalizer. A JSON number price is quarantined (criterion 18).
- **One implementation (D13).** `validateKlines`, `normalizeKlineRow` and `checkSymbol` are reused unchanged. Chained calls equal one batch (criterion 21).
- **UTC everywhere.** Times are epoch ms, and the clock tests run ahead and behind (criterion 14).
- **No invented numbers (master §13).**
  - Every rate-limit value and the close delay are required options with no default.
  - `KLINES_MAX_LIMIT` and the 1-minute window come from Binance's published API.
  - The byte, field and timeout limits are input-safety bounds.
- **Never delete or skip a test to go green.** The only changed assertions are the exact updates in criteria 24 and 25. Write tests first: every new criterion fails on today's `main`.

## Open decisions

- **SLICE_1_PLAN §11.** No §11 item blocks this job. §11.5 (the universe) does not matter, because each call takes one symbol. §11.6 (futures access) concerns trading from W8, not public data.
- **Rate-limit and close-delay values have no defaults.** The plan gives none, so S1c makes them required options. The job that wires the adapter (S1d) takes them from config, and the human sets them.
  - For reference only, Binance's published spot numbers as last known: `REQUEST_WEIGHT` is 6,000 per minute per IP, and the weights are `/api/v3/time` 1, `/api/v3/exchangeInfo` 20 and `/api/v3/klines` 2.
  - Verify these against the current docs before setting them. The smoke check records the exchange's own `REQUEST_WEIGHT` limit.
  - Binance publishes no number for `backoffWithoutRetryAfterMs` (used only when `Retry-After` is unreadable) or for `closeDelayMs` (how long after `serverTime` passes a close time the bar counts as final).
- **Origin.** The default is `https://api.binance.com`, Binance's documented spot base.
  - The alternative is `https://data-api.binance.vision`, Binance's market-data-only host, where account endpoints do not exist at all. It is defence in depth on top of the allow-list.
  - Choosing it needs a human, and it changes the S1b host scan, which today reserves `binance.vision` for `binance-vision.ts`.
  - A 403 or 451 in the smoke check also forces this decision.
- **Backlog items to add.** `factory/` is protected, so the orchestrator or the human adds them:
  1. "S1c2 Derivatives REST: USDⓈ-M `fundingRate`, `openInterest` (and OI history), `premiumIndexKlines` on the futures host, with its own allow-list and limiter options. After S1b2, before S2c."
  2. Spot `bookTicker` and `ticker/24hr` REST, with the D3 startup liquidity check. The check has no backlog item and no thresholds in the plan, so its placement and thresholds are a human decision.
- **Choices made here, from the plan's intent.** Reviewers and the human should confirm them.
  1. Three endpoints (`time`, `exchangeInfo`, `klines`). Futures and `bookTicker` are split out (Scope › Out).
  2. **No storage, no migration, no Nest provider.** S1d persists REST bars and wires the adapter.
  3. **One page per call** (at most 1,000 slots). A request past the closed boundary is clamped and reported, not refused, because the boundary is known only after the time call.
  4. **A missing weight header** counts the window as full for 60 s.
  5. **The limiter lives in memory.** The restart-during-ban case is handed to S11a and S12.
  6. **Input-safety limits:** 1 KiB, 256 KiB and 1 MiB bodies, 64-character fields and header values, and a 10 s timeout.
  7. **`trailingFlatBars` is reported with no threshold.** S3 and S7a set the verdict.
  8. **`src/rest-smoke.ts`** is a tested entry for the `[human]` check, with required flags and no stored values.
