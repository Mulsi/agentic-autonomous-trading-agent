# Build: 010-rest-adapters (S1c read-only REST adapters, rate-limit aware)

Branch `factory/010-rest-adapters`, commit `4cb1f50` on top of `d38b8bd`. Nothing was pushed, and `main` was not touched. No Binance host was contacted, and no package was added.

## What changed

**New source** (`local-trading-agent-backend/src/`)

- `market-data/binance-spot-endpoints.ts` (pure):
  - `BINANCE_SPOT_REST_ORIGIN` and `KLINES_MAX_LIMIT = 1000`, with a comment citing the Binance docs.
  - `timeUrl`, `exchangeInfoUrl` and `klinesUrl`, which validate every argument first. `checkSymbol` and `checkInterval` come from `binance-vision.ts`.
  - `isAllowedRestUrl`: a strict grammar parse, a rebuild with the builder, then a byte comparison. There is no `new URL(`.
- `market-data/rest-http.ts`: the `RestHttpGet` port and `restHttpGet(get = boundedGet)`, which rejects any URL that is not allowed before `get` or `fetch` runs.
- `market-data/rest-limits.ts`: the five input-safety constants, each with a comment.
- `market-data/rest-payloads.ts` (pure):
  - `decodeJson`, which does strict UTF-8, then a guarded `JSON.parse`.
  - `parseServerTime`, `parseExchangeInfo` (zod, strips unknown fields) and `parseKlinesPayload` (the three whole-answer rejections).
- `market-data/rest-rate-limit.ts` (pure):
  - `parseSpotRestOptions`: a strict zod object with no defaults.
  - `parseUsedWeight` and `parseRetryAfter`.
  - The state functions `initialRateLimitState`, `admit`, `observe`, `ceiling`, `usedWeight` and `withExchangeLimit`, with `WEIGHT_WINDOW_MS = 60 000`.
- `market-data/data-health.ts` (pure): `trailingFlatRun`.
- `market-data/binance-spot.ts` (pure, with clocks and HTTP from `deps`):
  - `createSpotRest(deps, options)` returns `exchangeInfo` and `closedKlines`.
  - An internal promise queue runs operations one at a time.
  - `KlineHistory` is an opaque frozen object, registered in a module `WeakMap`.
- `rest-smoke.ts`, built to `dist/rest-smoke.js`: `run(argv, deps)` and `parseSmokeArgs`, with the six required flags. It runs only under `import.meta.main`.

**Changed source**

- `shared/bounded-fetch.ts`:
  - A new optional third argument, `{ pickHeaders }`, which is validated as lower-case names.
  - `MAX_HEADER_VALUE_CHARS = 64`.
  - Every `ok: true` result carries `headers` only when the option is given.
- `db/schema.ts`: the `assets` comment only.

**Other files**

- `progress.md`:
  - Current state › Market data gets an S1c block, and the URL-file line is corrected.
  - Settlements › Market data gets the S1c choices. The S1c and S1d hand-offs are marked done or moved, and new hand-offs go to S1d, S11a/S12, S3/S7a/S12 and the D3 universe check.
  - `- [x] S1c …` is added, and Next names S1d.
- `tests.json`:
  - 11 new entries with milestone `S1`.
  - The `covers` text is extended for `purity.spec.ts`, `bounded-fetch.spec.ts` and `repo-files.spec.ts`. For `repo-files.spec.ts`, the S1b text no longer says "S1c next".

**Tests and fixtures**

- New specs:
  - `test/unit/market-data/`:
    - `binance-spot-endpoints.spec.ts` and `binance-spot-endpoints.property.spec.ts`
    - `rest-http.spec.ts`
    - `rest-rate-limit.spec.ts` and `rest-rate-limit.property.spec.ts`
    - `binance-spot.spec.ts` and `binance-spot.property.spec.ts`
    - `data-health.spec.ts`
    - `rest-smoke.spec.ts`
    - `reuse.spec.ts`
  - `test/unit/tooling/no-credentials.spec.ts`
- Updated specs:
  - `bounded-fetch.spec.ts`: new cases only. The loopback server now also records request headers and body length.
  - `purity.spec.ts`: the narrowed scan, `PURE_FILES` plus five files, and new S1c cases.
  - `repo-files.spec.ts`: the S1c to S1d swap, plus a new S1c block.
- New fixtures under `test/fixtures/market-data/`:
  - `btcusdt-exchange-info.rest.json`: a hand-written one-symbol answer in the documented shape.
  - `btcusdt-15m-flat.rest.json`: six flat bars.
  - `rest.ts`: `FakeRest`, which mimics `boundedGet`'s cap, empty non-2xx body and header picking. It also holds `FakeClocks`, the test options, `HOSTILE`, and `dayRestRows()`, which is the committed 96-row bulk day converted to REST ms rows.
  - `refused-urls.ts`: the criterion 3 list. Hosts and schemes are built from parts, so the endpoint scan still holds.

## Results

| Command | Result |
|---|---|
| `pnpm install --frozen-lockfile` | passes |
| `pnpm test` | 53 files, 1949 tests passed |
| `pnpm lint` | clean |
| `pnpm typecheck` / `pnpm build` | clean; `dist/rest-smoke.js` exists |
| `pnpm test:db` | **not run**, see Docker below |
| `pnpm test:e2e` | **not run**, see Docker below |

**Docker: `pnpm test:db` and `pnpm test:e2e` were skipped, per the instructions.**

- `docker info` answered at once with 28.3.2.
- The pinned reference `postgres:16.15@sha256:f9a7b9eb…` is not local under that name. `docker image inspect` says "No such image".
- The same digest is present only as `postgres:16` (image `9fded1618a50`).
- `make db-up` therefore would not pass `--pull never`, and compose would pull the `16.15` tag.
- I did not run `make db-up`, tag the image, or touch any container, volume or image. Nothing was started, so nothing was torn down.
- Risk: this job changes no database code. The only DB-side file change is a comment in `schema.ts`. The orchestrator can run both suites once the image is available under the pinned reference.

Criterion 27's git comparison runs as a unit test (`reuse.spec.ts`). `git diff --stat main` is 30 files, 5442 insertions and 26 deletions. `git diff --stat main` over these paths is empty:

- `package.json` and `pnpm-lock.yaml`
- `src/config/` and `src/db/migrations/`
- `factory/` and `.claude/`
- `CLAUDE.md` and both plans
- `docker-compose.yml` and `.env.example`

## Acceptance criteria

| # | Proved by |
|---|---|
| 1 | `binance-spot-endpoints.spec.ts` › "the builders give exact strings" (expected strings built from the imported origin) |
| 2 | `binance-spot-endpoints.spec.ts` › "bad arguments throw, naming the argument" (the S1b symbols, `5m`, `1M`, -1, 1.5, 2**53, NaN for both times, `startTime > endTime`, limits 0, 1001 and 1.5; no string returned) |
| 3 | `binance-spot-endpoints.spec.ts` › "what the allow-list refuses", over `fixtures/market-data/refused-urls.ts`: every listed path bare and with a query; `signature`, `timestamp`, `recvWindow` and `apiKey` added; each parameter removed, repeated or emptied; two reorders; path and host tricks; and more |
| 4 | `binance-spot-endpoints.property.spec.ts` (600 runs for builders and arbitrary strings, 2,000 for one-character mutations, against an independent loose parser) |
| 5 | `rest-http.spec.ts` (every criterion 3 URL is rejected with `get` and `globalThis.fetch` spied and never called; allowed URLs reach `get` with the same limits and options objects) |
| 6 | `no-credentials.spec.ts` (credential words, `POST`/`PUT`/`PATCH` as words, `process.env`/`node:crypto`/`--env-file` in the REST files, settings keys); `bounded-fetch.spec.ts` › "no credentials on the wire" (loopback sees GET, 0 body bytes, no key, authorization or cookie header; the spied `RequestInit` keys are exactly `method`, `redirect` and `signal`); `repo-files.spec.ts` settings case unchanged |
| 7 | `bounded-fetch.spec.ts` › "picked headers" (200, 429, 418 and 500; unpicked `set-cookie` and `x-mbx-apikey` never returned; 64 kept, 65 dropped; no option means no `headers` key). Every existing case is unchanged |
| 8 | `rest-rate-limit.spec.ts` › "options are required" (six fields missing, unknown keys at both levels, the six bad values for every field, `closeDelayMs` 900 000, `maxUsedWeight1m` 2 with 1 + 2; a text scan for `.default(`, `.catch(` and `??` on option names) |
| 9 | `rest-rate-limit.spec.ts` › "header parsing" |
| 10 | `rest-rate-limit.spec.ts` › "admission and window"; `binance-spot.spec.ts` › "an answer of 50 lowers a ceiling of 100 to 50" and "… 200 leaves … 100" |
| 11 | `rest-rate-limit.spec.ts` › "429 and 418" |
| 12 | `rest-rate-limit.property.spec.ts` (600 runs, adapter level, against a spec model; asserts that both refusal kinds are reached) |
| 13 | `binance-spot.spec.ts` › "time first, then klines, with no retry" (15 time failures with one GET each, 10 klines failures with two GETs each) |
| 14 | `binance-spot.spec.ts` › "closed by exchange time, never by the local clock" (both delays; clocks ±1 h and ±1 d) |
| 15 | `binance-spot.property.spec.ts` › "closed by exchange time" (500 runs, including a server that slips in the forming bar) |
| 16 | `binance-spot.spec.ts` › "no provisional copy in a batch" (`expectTypeOf<ClosedKlinesOk>().not.toHaveProperty('open')`; a forming bar at the boundary gives `outside_range`, and one after `asOfMs` gives `future_bar`; the `validateKlines` spy sees one call with exactly the served rows) |
| 17 | `binance-spot.spec.ts` › "REST rows are the S1a row shape"; `reuse.spec.ts` (normalizer and validator byte-identical to `main`) |
| 18 | `binance-spot.spec.ts` › "payload caps" |
| 19 | `binance-spot.spec.ts` › "exchangeInfo" |
| 20 | `binance-spot.spec.ts` › "rate limits end to end" (cases 1 to 6; case 6 also adds an `exchangeInfo` to the concurrent batch) |
| 21 | `binance-spot.spec.ts` › "only the adapter's own history"; `binance-spot.property.spec.ts` › "chained calls equal one batch" (250 runs, `15m` and `1h`, up to 7 adjacent calls) |
| 22 | `data-health.spec.ts` |
| 23 | `binance-spot.spec.ts` › "external content is data" (24 hostile plantings across `exchangeInfo` status, error bodies and headers on 429 and 418, and 200 bodies on all three endpoints; thrown errors for symbol and interval); `purity.spec.ts` › "the REST files import no logger" |
| 24 | `purity.spec.ts` (the narrowed needle scan; REST origin exactly once and no other URL; no other `src/` file names the host in any case; `PURE_FILES` plus five; S1b cases unchanged; `binance-spot.ts` names no `Date.now`, `performance`, `fetch(`, `hrtime` or `setTimeout`) |
| 25 | `repo-files.spec.ts` (the only changed assertion is S1c to S1d in the S0-complete case; new S1c block); the registry tests pass |
| 26 | `package.json` and `pnpm-lock.yaml` unchanged (git diff above); `pnpm install --frozen-lockfile` passes; `dependencies.spec.ts`, `no-telemetry.spec.ts` and `backfill-entry.spec.ts` (dependency lists) pass unchanged; `rest-smoke.spec.ts` checks that no script names `rest-smoke` |
| 27 | The results above; `reuse.spec.ts` (four files byte-identical to `git show main:`). **`pnpm test:db` and `pnpm test:e2e` were not run** (Docker, above) |
| 28 | `rest-smoke.spec.ts` |
| 29 | **[human] Not run. No Binance host was contacted.** See below. |

### Criterion 29, ready for the orchestrator

I ran the spec's exact command against the built `dist/rest-smoke.js` with `node --import <scratch preload>`. The preload lives outside the repo. It replaces `globalThis.fetch` with a stub that serves the committed exchangeInfo fixture, the time, and the 96-row day as REST rows, with an incrementing `x-mbx-used-weight-1m`. It refuses any other URL, so no network connection is made.

- `exit=0` in about 0.07 s.
- Exactly three `GET … redirect=error` calls, each with init keys `method,redirect,signal`, in this order:
  1. `exchangeInfo?symbol=BTCUSDT`
  2. `time`
  3. `klines?symbol=BTCUSDT&interval=15m&startTime=1790812800000&endTime=1790899199999&limit=96`
- One JSON line:
  - `exchangeInfo`: `status` OK, `symbolStatus` TRADING, `requestWeightPerMinute` 6000, `weightSource` header.
  - `klines`: `status` OK and `range` `{1790812800000, 1790899200000}`. `rows` 96, `accepted` 96, `quarantined {}`, `missing []`, `unjudged` 5, `duplicatesCollapsed` 0 and `outOfOrder` 0. `timeUnits {"ms":96,"us":0,"unreadable":0}`. First open 1790812800000, last open 1790898300000, last close 1790899199999. `weightSource` header.
- With `--close-delay-ms` left out, it exits 2 with the usage message, and the stub saw no request.

The printed line has these fields:

- `requests`: an array of `{path, httpStatus, failure, usedWeight1m}`, so the used weight after each call is recorded.
- `exchangeInfo`: `{status, symbol, symbolStatus, trading, requestWeightPerMinute, weightSource}`.
- `klines`: the criterion 29 table fields, plus `requestedRange`, `serverTimeMs`, `asOfMs`, `clockOffsetMs`, `roundTripMs` and `trailingFlatBars`.
- An UNKNOWN prints `{status, reason, httpStatus, retryAfterMs}`.

Possible real-answer differences:

- A `REQUEST_WEIGHT` entry with a non-integer limit, or two such entries.
- A `status` outside `^[A-Z_]{1,32}$`.
- A `baseAsset` or `quoteAsset` over 64 characters.
- A `/api/v3/time` answer with no `x-mbx-used-weight-1m` header. This gives `weight_budget` after one GET (deviation 2).
- A 403 or 451 from this network.

## Deviations and points for reviewers

1. **`httpStatus`, not `status`, on UNKNOWN.**
   - The spec makes `status` the `'OK' | 'UNKNOWN'` discriminant, and also asks UNKNOWN to carry "`status` when it is an HTTP status" (criterion 20.5: "`http_error` with `status: 500`"). One key cannot hold both.
   - I kept `status` as the discriminant, because the smoke table reads `exchangeInfo.status` and `klines.status` as "OK", and named the HTTP status `httpStatus`.
   - It is set for `http_error`, `rate_limited` (429) and `ip_banned` (418).
2. **The weight budget is also checked before the klines request.**
   - Goal 3 says "Check the weight budget before each request." Step 2 admits `time + klines` before the first GET.
   - After the time answer replaces the count, the klines weight is admitted again against the new reading.
   - Effects:
     - A time answer of 5999 against 6000 gives `weight_budget` after one GET, as does the next call (criterion 20.3 passes on both).
     - A time answer with no readable weight header fills the window, so that call also stops with `weight_budget` before klines.
   - Both are tested. This is stricter than the step list. Please confirm.
3. **Admitted cost is added to the count until the next reading.** With no current reading, the 60 s window starts at admission. Every admitted request is followed by an observation, a header or "none", so this matters only between admission and the response.
4. **Behaviours the spec leaves open:**
   - A `Retry-After: 0` on a 429 sets a block that ends at once. It is read as published.
   - A cost larger than the ceiling on its own is refused with `retryAfterMs` of 60 000.
   - Any status other than 200 that is not 429 or 418 is `http_error`, 2xx included.
5. **Missing `serverTime`.**
   - `{}` gives `bad_server_time`, as criterion 13 asks.
   - A top level that is not an object (for example `[1]`) gives `bad_shape`.
6. **The opaque history** is a frozen `{symbol, interval, size}` registered in a module-level `WeakMap`.
   - A history from another adapter instance with the same pair is accepted. It is still the adapter code's own `checked` output.
   - A history that does not end before `fromMs` throws a `RangeError` before any GET. Without this check, `validateKlines` would throw only after both GETs.
7. **An empty effective range** returns OK with `range {fromMs, fromMs}`, zero counts and the history passed in, re-wrapped. `validateKlines` is not called, so criterion 16's "one call per `closedKlines`" holds for every call that reaches a klines response.
8. **`batch.open` is provably empty.** Every requested slot closes before `asOfMs`, and a forming bar is `outside_range` or `future_bar`. It is not returned, and not checked at run time.
9. **`outlier.maxRangeMultiple`** is checked as finite and > 0 before any request, the validator's rule. The S1b CLI's ≥ 1 rule is not applied here. Production values remain the human's.
10. **Request headers.** The app passes no `headers`, but undici adds its defaults: `accept`, `user-agent`, `accept-encoding` and others. The loopback test asserts the absence of `x-mbx-apikey`, `authorization`, `cookie` and a body.
11. **`no-credentials.spec.ts`** matches `signature` case-sensitively, as listed. `zip-entry.ts` has upper-case `*_SIGNATURE` constants, which do not match.
12. **The production monotonic clock** in `rest-smoke.ts` is `process.hrtime.bigint() / 1_000_000n`, and the wall clock is `Date.now` without a call. Calling `performance.now()` would trip the existing `now()` scan in `market-data-migration.spec.ts`.
13. **Mutation checks.** I ran these by hand and reverted each one:
    - The S1b literal history rule fails the chaining property.
    - A boundary one step later fails five tests.
    - Removing the queue fails the concurrency tests.
    - A limiter off by one fails the criterion 12 property.
    - Letting a second 429 shorten a block is not observable through the adapter, because no request goes out during a block. Criterion 11's unit test covers it.
14. **`reuse.spec.ts` compares against `main`.** A later job that changes `validator.ts` (for example) must update it on its branch. After that job merges, the test passes again.

## Open decisions for the orchestrator or the human

- **Approve the three criterion 29 GETs and their option values.** The values are smoke-only.
- **Add the two backlog items.** `factory/` is protected, so I added neither:
  1. S1c2 derivatives REST.
  2. Spot `bookTicker` and `ticker/24hr` with the D3 liquidity check.
- **Confirm the S1c choices** now recorded in `progress.md` › Settlements › Market data, and deviations 1 and 2 above.
- **The pinned Postgres image reference** is not local on this machine, so the db and e2e suites need a run once it is.
