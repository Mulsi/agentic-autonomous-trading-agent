VERDICT: PASS

Round 2 re-check of the round 1 blocking items B1 to B4 and the engine-bypass closure, against `ba3d1fe..86f8ea1`. I read the code only. No suites, Docker or Binance; the gate results are in `build.md`.

## Findings

All four blocking items are fixed, and no new blocking defect was found.

- **B1, the counter (fixed).**
  - `countEntries` (`src/risk/entry-counter.ts`) and `countEntriesInWindow` (`src/risk/checks.ts`) dropped the `<= nowMs` upper bound. Any row with `entered_at_ms > nowMs - 24h` counts, so a caller whose clock runs behind can no longer miss later entries.
  - Two concurrent approvals now each read a range that covers the other's insert. That makes a two-way conflict, so SERIALIZABLE aborts one.
  - New db tests cover the sequential case (T+5s, then T) and the concurrent case (different `nowMs`, three rounds). Both end at 48 entries.
- **B2, the fill price (fixed).** `executeMarket` refuses an entry with `price_moved` when ask + slippage is above `plan.expectedEntryPrice`, or when the ask is not above the stop. Dropping the old `< tp1` check is safe, because the engine already verified that `expectedEntryPrice` is below TP1. A test covers a 0.01 move in the ask.
- **B3, UNKNOWN exits (fixed).**
  - `reconcileBeforeExit` runs `reconcile()` before every exit path: `closePosition`, `onQuote`, `onBar` and a `submitOrder` sell. Each path then re-reads the position and sells only what is still held.
  - In paper, reconcile is synchronous, so it never holds an exit back.
  - The test drives an executed UNKNOWN sell through a second tick, a stop-level quote and a reconcile. It ends with one sell, quantity 0, and a clean ledger.
- **B4, flatten (fixed).** `flatten` tries `kill` and calls `broker.flatten` whatever happened. A failed kill comes back as `killError` rather than being swallowed. A test uses a store whose `write` throws, and every position still closes.
- **Engine bypass (closed).**
  - `submitOrder` throws on any BUY.
  - `openPosition` requires an `ApprovalResult` that is approved, has a plan and has a `riskEventId`. The client order id is derived from that id through a uuid check, so one approval can open at most one order.
  - Refusal tests exist.

Non-blocking residuals:
- An in-process caller could still build a fake `ApprovalResult` by hand; the broker cannot confirm that the `risk_events` row exists. M6 must pass the result of `approveEntry` through unchanged, as `build.md` says.
- `PaperBroker.flatten` closes positions in a loop with no per-position try/catch. A throw on one position, which is now unlikely because quote errors become FAILED `no_quote`, would skip the rest.
- The items left for M6 stand as listed in `build.md`.
