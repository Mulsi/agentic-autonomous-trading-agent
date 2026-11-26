VERDICT: CHANGES

Combined safety review (lean mode), round 1, commit `ba3d1fe`. I read the diff and the code. I did not rerun the suites; the gate outputs are the ones in `build.md`.

## Findings

### Blocking

**B1. The 48 counter misses entries stamped after the caller's `nowMs`. The hard ceiling depends on callers passing increasing timestamps.**
`src/risk/entry-counter.ts:61-62` (`lte(enteredAtMs, nowMs)`) and `src/risk/checks.ts:154` (`at <= nowMs`); the row is written at the caller's `input.nowMs` (`entry-counter.ts:122`).
- Sequential case: A is approved and stamped at T+5s. B is evaluated later with `nowMs = T`. That happens if the caller's clock steps back (NTP), a second process runs slightly behind, or M6 passes a bar or snapshot time. B's window `(T-24h, T]` leaves out A's row. Starting from 47, both are approved, so the window holds 49 entries.
- Concurrent case: two transactions at 47 with `nowA > nowB`. A's read covers B's insert, but B's read does not cover A's insert. That is a single rw-dependency, so SERIALIZABLE lets both commit. Today one of them aborts only because predicate locks happen to be page-level. The db test passes the same `NOW_MS` to both calls, so it never tries this case.
- Fix: count every row with `entered_at_ms > nowMs - 24h` and drop the upper bound, both in SQL and in `countEntriesInWindow`. A future-stamped row then counts, which is the safe side. Alternatively, read any row with `entered_at_ms > nowMs` as UNKNOWN and reject. Add two db tests: a sequential approval with an earlier `nowMs` after 47 entries, and a concurrent pair at 47 with different `nowMs`. Each must leave 48 entries, never 49.

**B2. The broker fills an entry at a fresh ask that the engine never priced. Per-trade risk and R:R are not checked again.**
`src/execution/paper-broker.ts:625-636`. The engine sizes the trade on the ask in its quote (`plan.quoteAsk` and `plan.expectedEntryPrice`). `executeMarket` then fetches a second bookTicker and checks only `ask > stop` and `price < tp1`. Nothing in `src/` reads `quoteAsk` or `expectedEntryPrice`.
- Scenario: the trade is approved at ask 100, with stop 97, TP1 105, and qty = risk ÷ 3.05. Before the fill the ask spikes to 104. The fill passes. Risk becomes qty × (104.05 − 97), about 2.3 × the per-trade cap, and R:R is about 0.13 against a minimum of 1.5. The fill can also break the ATR stop bound and the exposure limits.
- Fix: reject with `price_moved` when the fill price is above `plan.expectedEntryPrice`. If a tolerance is wanted, recheck per-trade risk and R:R at the fill price instead. Add a unit test that moves the ask up between `evaluateEntry` and `openPosition`.

**B3. An exit whose order is UNKNOWN is sent again without reconciling first (a blind retry, which can double-sell).**
`src/execution/paper-broker.ts:528-550` (`closePosition`), together with `src/positions/monitor.ts:117-141`.
- Scenario:
  1. An emergency or time-stop sell comes back UNKNOWN but was executed at the venue. Its fill is not applied, and the position stays OPEN at full quantity.
  2. On the next `tick()`, the monitor calls `closePosition` again with a new id (`-x-<seq>`) and sells the full quantity a second time. The resident stop in `onQuote` can do the same.
  3. `reconcile()` then applies the venue fill. The position quantity goes negative, cash is credited twice, and the ledger turns unclean.
- In a live system this is a double sell. Today only the broker's injection hook (S8/S12) can produce UNKNOWN, but the order-state rule says "reconcile, verify, resume; never blindly retry".
- Fix: before any exit fill or exit submission for a position that has an UNKNOWN order, run `reconcile()` first. It is synchronous and local in paper, so the exit is never held back. Then exit only what is still held. Add a test: an injected `executed` UNKNOWN exit, then `tick()`, then `reconcile()`. It must end with one sell, quantity 0, and a clean ledger.

**B4. `flatten` never closes positions when the kill-switch write fails.**
`src/risk/kill-switch.ts:55-63`. `await kill(...)` runs first. `DrizzleKillSwitchStore.write` (`:92-100`) throws when the database is down, so `broker.flatten` is never reached. A database outage is exactly when an operator kill-with-flatten must still close positions, and exits must never be blocked.
- Fix: try `kill`, then call `broker.flatten(atMs)` whatever the kill outcome was, then rethrow or report the kill error. This stays safe: with the database down, `approveEntry` already rejects every entry. Add a test with a store whose `write` throws: every position still closes.

### Non-blocking (short)

- **Paths that skip the engine:**
  - `PaperBroker.submitOrder` accepts a MARKET BUY with no plan (`paper-broker.ts:271-276`). It applies only the cash and paused checks.
  - `openPosition` accepts any `EntryPlan` value, even one not tied to an approval.
  - Nothing in `src/` calls either today. Before M6 wiring: refuse BUY in `submitOrder` (entries only via `openPosition`), and require the `riskEventId`, checking that `clientOrderId === entryClientOrderId(riskEventId)`.
- **Errors that disappear:**
  - `approveEntry`'s catch (`entry-counter.ts:130-148`) and `DrizzleKillSwitchStore.read` (`kill-switch.ts:84-90`) both fail safe, but they drop the error itself. Log it or return it.
  - The monitor's `tick()` (`monitor.ts:117-141`) aborts the whole loop if one `bookTicker` call throws (for example, the weight is not configured), so later positions get no exit check in that tick. Isolate each position with its own try/catch.
  - A throw there also leaves the order stuck in SUBMITTING (`paper-broker.ts:602-608`).
- **Resident stop missing:** the `onQuote` stop branch (`paper-broker.ts:421-430`) fills only if a resident stop exists. Without one (for example after the public `cancelOrder`), the position stays open below its stop until the next bar resyncs. Fall back to `closePosition` there.
- **Stale-data rule after a restart:** it uses the in-memory `lastBarCloseMs`, falling back to `openedAtMs` (`monitor.ts:118-120`). After a restart, every position older than `staleDataMs` is emergency-closed on the first tick. This errs toward exiting, but M6 should seed the map from stored bars.
- **Facts the transaction does not read:** cross-asset limits (max concurrent positions, total exposure, daily loss, ledger, UNKNOWN orders) come from the caller, not from the approval transaction. M6 must run entry approvals one at a time across all assets.
- **Kill switch with no row:** a missing row reads as OFF (`kill-switch.ts:73`). Acceptable as the initial state, but M6 could seed the row in the migration or at boot.
- **Broker costs:** `PaperBrokerDeps.costs` is separate from the policy. The EV check pins the policy to `PAPER_COSTS`, but nothing pins the broker's costs. M6 should build them from the policy, or assert that they are equal.
- **Deferred items, as documented:** `kill_on_reconciliation_failure` auto-kill, the cooldown counting initial stops only, and the day-start roll happening on first use.

### Checked and fine

- **No approval when a check fails:**
  - `evaluateEntry` approves only when every name in `ENTRY_CHECKS` ran and passed, the quantity is > 0, and EV is KNOWN.
  - Every UNKNOWN input fails its own check: identity, data health, regime, quote, filters, kill switch, EV, and daily loss.
  - Two fast-check properties cover this.
  - The gate is re-run on the raw signals through `evaluateGate`; no upstream flag is trusted.
- **Counter inside the transaction:** the identity, the kill switch and the count are read inside one SERIALIZABLE transaction. Entry rows are written only on approval, and exits never write the counter. A transaction failure is a rejection and is never retried. A restart and the 23:59:59.999 versus 24:00 boundary are both tested. (Different-`nowMs` callers are a gap; see B1.)
- **Kill switch:**
  - It latches: a second kill keeps the first reason, and only `resume` clears it.
  - When engaged it blocks entries. Nothing on the exit path reads it.
  - `evaluateExit` takes no entry state, and the monitor and broker exits do not check the switch, the ledger or UNKNOWN.
- **EV:** it comes only from `evFor` on the stats table. A cost-model mismatch is UNKNOWN. Claude has no input anywhere in this change.
- **Money:**
  - Prices, quantities, fees, P&L and thresholds are all `Decimal`. Every DB money column is `numeric` stored as text.
  - Quantity and prices round down to the step and tick, and min/max qty and min notional are enforced.
  - Policy numbers go from number to String to Decimal, which is fine for these config literals.
- **Paper only:**
  - Paper is enforced as a policy literal, with `provisional: true`. The policy is loaded before Nest boots and refuses the start if invalid.
  - No `live` path was added. No secrets, keys, signatures or `process.env` reads appear in the diff.
- **`yaml` 2.9.0:** pinned exactly, with no dependencies and a lockfile integrity hash. It parses with `strict`, `uniqueKeys` and `maxAliasCount: 0`, under the core schema with no custom tags. The only other lockfile change is vite's optional peer resolution.
- **bookTicker allow-list:** only `/api/v3/ticker/bookTicker?symbol=<A-Z0-9>` passes the strict rebuild-and-compare check. The fixture keeps lower case, `symbols=`, extra parameters, a missing query, and `ticker/24hr` and `ticker/price` refused. Signed and order paths stay refused. The call uses the same limiter, makes no retries, has a 1 KiB body cap, and returns exact Decimal or UNKNOWN (`bid > 0`, `ask >= bid`).
- **Order state machine:** UNKNOWN can be left only through `reconcile`. Resubmitting an id returns the stored order, and the entry UNKNOWN recovery is tested.
