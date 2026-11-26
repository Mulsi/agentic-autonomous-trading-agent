# Build: 014-risk-paper (M4, lean mode)

Branch `factory/014-risk-paper`, commit `ba3d1fe`.

## What changed

- `RISK_POLICY.yaml`: the §8 block, verbatim (a test compares it with SLICE_1_PLAN.md). `src/risk/policy.ts` checks it with zod. Unknown or missing keys refuse it. Hard rules are literals: paper mode, WAIT, 48 entries, the gate numbers 5/3/2/2, every `require_*` and safety flag, and `provisional: true`. `stats_min_samples` must equal M3's EV minimum. `src/main.ts` loads the policy first, so a missing or invalid policy refuses the start.
- **Dependency:** `yaml` 2.9.0, pinned exactly, because Node has no YAML parser. It was installed offline from the store and has no dependencies of its own.
- `src/risk/checks.ts` and `src/risk/engine.ts` are pure (D13). They run 23 checks, each returning `{check, value, limit, pass}`:
  - DB identity, M1 data health, verified candles, market regime, asset regime, spread
  - the gate, re-run through `evaluateGate` on the raw signals
  - EV from `evFor`, which must be known and > 0, plus a check that the policy costs equal `PAPER_COSTS`
  - R:R at the expected fill (ask + slippage) and stop geometry (ordered levels, ATR bounds at the expected fill)
  - per-trade risk, asset exposure, total exposure, max concurrent positions, one position per asset (D8)
  - daily loss, the 48-entry counter, cooldown after a stop-out, no UNKNOWN orders, ledger reconciliation, kill switch
  - exchange filters (minQty, maxQty, minNotional) and cash
- **Quantity (master §20):** equity × risk fraction ÷ (entry − stop). It is reduced to fit asset and total exposure, cash including the fee, and maxQty, then rounded down to the lot step. Prices round down to the tick.
- **Approval** happens only when every check in `ENTRY_CHECKS` ran and passed.
- **Exits:** `evaluateExit` always approves. Its parameters include no kill switch, identity, data health, regime or Claude state.
- `exchangeInfo` now parses PRICE_FILTER, LOT_SIZE and NOTIONAL/MIN_NOTIONAL into `filters`, which is undefined if any is unreadable. The S1c adapter has a `bookTicker(symbol)` method that uses the same limiter, makes no retries, and returns exact Decimal or UNKNOWN. `/api/v3/ticker/bookTicker?symbol=` is on the allow-list.
- `src/risk/entry-counter.ts`: `approveEntry` runs one SERIALIZABLE transaction. It reads the identity marker, the kill switch and the 24h count, runs the engine, writes `risk_events`, and on approval writes `trade_entry_counter`. A serialization conflict or other DB error is a rejection, still recorded as a risk event. It is never retried.
- `src/risk/kill-switch.ts`: a latching DB flag. A second `kill` keeps the first reason, and only `resume` clears it. `flatten` engages the switch, then closes everything through the broker.
- `src/execution/`:
  - `order-state.ts`: the §29 machine. UNKNOWN can be left only by reconciliation.
  - `exchange-adapter.ts`: the S8 interface.
  - `ledger.ts`: reconciliation checks that cash from fills equals cash, that the fills of each position sum to its quantity, that cash plus positions at their marks equals equity, and that there are no orphan orders.
  - `paper-broker.ts`: market fills at ask/bid ± slippage + fee, resident stop and targets, idempotent `client_order_id`, a pre-trade check that the live price is still between the stop and TP1, failure injection for UNKNOWN, `reconcile()`, and `flatten()`. While entries are paused it refuses entries, but never exits.
  - `paper-store.ts`: saves and loads a snapshot.
- `src/positions/monitor.ts`:
  - On each closed 15m bar it applies `exits.ts`. Between bars it checks the bid against the resident orders at the caller's interval.
  - Emergency rules: a BTC 15m bar drawdown (open to low), a spread blowout, and stale data on a held asset.
- Migration `0006_risk_paper.sql` (generated) adds the tables `risk_events`, `trade_entry_counter`, `kill_switch`, `positions`, `orders`, `fills` and `paper_account`. It also adds the indexes `positions_one_open_per_symbol` (unique, partial, `status = 'OPEN'`) and `trade_entry_counter_symbol_time`. **It needs human approval at merge.**

## Provisional values

All are from §8 (`RISK_POLICY.yaml`, `provisional: true`):
- `max_entries_per_asset_rolling_24h` 48 (hard)
- gate 5 / 3 / 2 / 2 (hard)
- `min_reward_risk_tp1` 1.5
- `stats_min_samples` 30
- `paper_starting_equity_usdt` 10000
- `risk_fraction_per_trade` 0.0025
- `stop_atr_min` 0.8, `stop_atr_max` 3.0
- `max_concurrent_positions` 3
- `max_asset_exposure_pct` 20, `max_total_exposure_pct` 60
- `daily_loss_limit_pct` 1.5
- `cooldown_after_stop_minutes` 120
- `max_spread_bps` 10
- `paper_slippage_bps` 5, `paper_taker_fee_bps` 10

Values I set:
- **bookTicker weight 2.** This is Binance's published weight for a single symbol. It is set in `config/market-data.json` and the example. The option is optional, so the S1c smoke script needs no new flag; `bookTicker()` throws if the weight is not configured.
- **No emergency thresholds.** The plan gives no numbers ("beyond threshold"). The values are required constructor arguments of `PositionMonitor` with no defaults. **M6 must ask the human for them.** The tests use 3% BTC drawdown, 50 bps spread and 30 min staleness as test values only.

## Required tests

| Requirement | Test |
|---|---|
| fast-check: no input approved when any hard check fails | `test/unit/risk/engine.spec.ts`. The table has 39 mutations, each breaking one check. One property applies any non-empty set of them; another uses arbitrary inputs and asserts that approval implies every check ran and passed. |
| 48-counter rolling boundary | `engine.spec.ts` (pure) and `test/db/risk.db-spec.ts` (23:59:59.999 counts, 24:00 does not, one ms later the seeded entries leave the window) |
| two concurrent approvals at 47, exactly one passes | `risk.db-spec.ts`, three rounds |
| counter survives a restart | `risk.db-spec.ts` (reconnect, same count, still rejects) |
| kill switch latches, blocks entries, never blocks exits, flatten closes everything | `test/unit/execution/paper-broker.spec.ts`; DB latch across restart in `risk.db-spec.ts` |
| UNKNOWN identity, data, order or regime blocks entries | `engine.spec.ts`; wrong marker in the DB transaction in `risk.db-spec.ts` |
| exits allowed under kill on, data UNKNOWN, identity UNKNOWN | `paper-broker.spec.ts`, "exits are allowed while…". It covers the resident stop, exits.ts on a bar (stop first; TP1 then time stop) and all three emergency rules. |
| state machine: legal and illegal transitions, idempotent resubmit, UNKNOWN recovery via `reconcile()` | `paper-broker.spec.ts` |
| ledger mismatch pauses entries | `paper-broker.spec.ts` (tampered cash; fills that do not match the quantity) |

Also small, non-required:
- `test/unit/risk/policy.spec.ts` (verbatim file, refusals)
- `test/unit/market-data/book-ticker.spec.ts` (fake HTTP, no network)

Unverified candles (`outlier_checked = false`, a quarantine row, only unjudged support) are rows in the engine mutation table.

## Existing tests extended (none deleted or skipped)

- **Table lists** now include the seven new tables and their objects: `drizzle.spec.ts`, `schema-scan.spec.ts`, `migrate.db-spec.ts` (sorted in `name` C order).
- **`drizzle.spec.ts` writer allow-list** now includes `paper-store.ts`, `entry-counter.ts` and `kill-switch.ts`, plus a new check that each writes only its own tables.
- **Dependency list:** `backfill-entry.spec.ts` now expects `yaml`.
- **`refused-urls.ts`** listed `bookTicker?symbol=BTCUSDT` as refused; the spec now allows it. That entry was replaced with six still-refused variants (no query, `symbols=`, lower case, an extra parameter, `ticker/24hr`, `ticker/price`).
- **Fixtures:** the `exchangeInfo` `toEqual` gained the parsed filters, the weight fixtures gained `bookTicker: 2`, and `FakeRest` has a `bookTicker` endpoint.

## Gate results

- `pnpm test`: 62 files, 2139 passed. `pnpm lint` and `pnpm build` are clean.
- `pnpm test:db`: 11 files, 104 passed, against 127.0.0.1:55432 on `trader_test_*` only.
- `pnpm test:e2e`: 2 files, 41 passed. On the first run one test failed: my new "Risk policy loaded" log line had a `mode` field, which the "one startup line" filter also matched. I renamed the field to `policyMode`. Postgres on 55432 was down for about ten minutes during the run; I waited for it and did not touch Docker.
- After it came back, `pnpm test:db` passed again: 104 tests.

## For the reviewer

- **Stop geometry is checked at the expected fill.** For a stop the strategy put exactly at the 3×ATR bound, any ask above the 15m reference close makes the distance exceed the bound, and the check rejects. This is strict on purpose; loosen it only on a human decision.
- **Paper venue truth lives in memory.** An UNKNOWN order that spans a restart reconciles to FAILED. This is safe because no fill was applied locally. Pending-entry context is also memory only.
- **Fill prices.** Targets fill at their limit price with no slippage. Stops and market sells take slippage (S8). The M3 replay applied adverse costs to every exit, so paper results run slightly better than the replay on targets.
- **Not yet wired:**
  - Day-start equity rolls at the first `accountState` call after 00:00 UTC, not exactly at midnight.
  - The cooldown counts initial-stop exits only, not trailing stops after TP1.
  - `kill_on_reconciliation_failure` is not wired to engage the kill switch automatically. A mismatch pauses entries through the `reconciliation` check and the broker's own refusal. Engaging the switch on a mismatch belongs to the M6 loop.
- `paper-store.ts` reads `side`, `type` and `state` with `as` casts. The DB check constraints guarantee the values.
- `positions.id` is the entry `client_order_id`, at most 24 characters, so resident and exit ids stay within Binance's 36.
- I did not touch `src/strategy/evaluate.ts` or `src/stats/replay.ts`.

## Round 2

I fixed every CHANGES item from `round-1/review-risk.md`. I did not disagree with any of them.

- **B1, the 48 counter.** The upper bound is gone, both in SQL (`countEntries`) and in `countEntriesInWindow`. Every row with `entered_at_ms > nowMs - 24h` counts, so a row stamped after the caller's `nowMs` counts too.
  - New db tests in `test/db/risk.db-spec.ts`. In the sequential test, 47 seeded entries, then an approval at T+5s, then an evaluation at T: the second is rejected, leaving 48. In the concurrent test, two approvals at 47 with `nowMs` T and T+5s run three times; each time exactly one passes, leaving 48.
  - The pure test in `engine.spec.ts` adds a future-stamped row.
- **B2, the fill price.** The broker refuses an entry fill (`price_moved`) when ask + slippage is above the approved `plan.expectedEntryPrice`, or when the ask is not above the stop.
  - Test: the ask moves from 100 to 100.01 between `evaluateEntry` and `openPosition`. The order is REJECTED, with no fill and cash unchanged.
- **B3, UNKNOWN exits.** `reconcileBeforeExit` runs `reconcile()` when a position has an UNKNOWN order. It runs before `closePosition`, `onQuote` (resident fills), `onBar` and a `submitOrder` sell. Only what is still held is then sold, and nothing is re-sent.
  - Test: an injected `executed` UNKNOWN emergency sell, then a second `tick()`, a stop-level quote and `reconcile()`. The result is one sell of 6.172, the position CLOSED with quantity 0, no UNKNOWN left, and a clean ledger.
- **B4, flatten.** `flatten` tries `kill`, calls `broker.flatten` whatever happened, and returns `{closed, killEngaged, killError?}`.
  - Test: a store whose `write` throws still closes both positions, and the report carries the error.
- **Engine-bypass paths.**
  - `submitOrder` throws on any BUY: entries go only through `openPosition`.
  - `OpenRequest` is now `{approval: ApprovalResult, geometry, stepSize}`. The broker requires `decision.approved`, a plan, and a recorded `riskEventId`. The client order id is always `entryClientOrderId(riskEventId)`, which has moved to the pure `engine.ts`.
  - Tests cover all three refusals.
  - The broker cannot check that the `risk_events` row really exists; it checks the shape and derives the id from it. M6 must pass the result of `approveEntry` unchanged.
- **Monitor `tick()`.** Each position is checked inside its own try/catch. `tick()` now returns `{actions, errors}`, and `start()` passes each error to `onError`.
  - Test: the quote for one position throws, and the other position's stop still fills.
- **Cheap non-blocking items also done:**
  - A throwing `bookTicker` inside the broker now ends as FAILED `no_quote` instead of leaving the order in SUBMITTING.
  - `onQuote` is now async and falls back to a market close when there is no resident stop.
  - `approveEntry` returns the DB `error` with the rejection.
  - `DrizzleKillSwitchStore` keeps the cause of an UNKNOWN read in `lastReadError`.
- **Left for M6, as the review lists:**
  - Seed the stale-data map from stored bars after a restart.
  - Run entry approvals one at a time across assets.
  - Seed the kill-switch row.
  - Build the broker costs from the policy.
  - Auto-kill on reconciliation failure.

Gates, round 2:
- `pnpm test`: 2144 passed.
- `pnpm lint` and `pnpm build`: clean.
- `pnpm test:db`: 106 passed.
- `pnpm test:e2e`: 41 passed.

All runs used only `trader_test_*` databases. I did not touch `src/strategy/evaluate.ts` or `src/stats/replay.ts`.
