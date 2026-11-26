# M4 Risk engine and paper execution (lean mode, safety milestone)

Read `factory/backlog.md` › Lean MVP path. This is a safety milestone, so the focused tests below are required, and one combined review follows the build. Write no broad tests beyond them. Register new spec files in `tests.json`. Do not edit `CLAUDE.md` or `factory/` (except `build.md`). Existing suites must still pass.

Follow `SLICE_1_PLAN.md` §5 S7, S8 and S10 (deterministic exits and emergency rules only; thesis health is deferred), §8 for every number, master §20 for quantity and master §29 for the order states. Pure check functions have no Nest or DB dependencies (D13); the DB-bound parts are thin. Money is `Decimal`. `TRADER_MODE` stays `paper`, and `live` is not implemented.

## Build

1. **`RISK_POLICY.yaml`** at the app root, with the §8 provisional values verbatim. Write a zod loader (`src/risk/policy.ts`). An invalid or missing policy refuses the start. Add a YAML parser only if Node has none; if you must, add the smallest well-known one (`yaml`), exactly pinned, and say so in `build.md`.
2. **Risk engine** (`src/risk/checks.ts`, `src/risk/engine.ts`): every S7 check, as pure functions returning `{check, value, limit, pass}`.
   - The checks: data healthy (M1 data health plus a VERIFIED DB identity via `blocksEntries`); market and asset regime allowed; spread ≤ max; the gate re-verified independently from the candidate's raw signals (call M2's gate, never trust a flag); EV known and > 0 (M3 `evFor`); R:R ≥ min at the actual entry price; valid stop geometry; per-trade risk; total and per-asset exposure; max concurrent positions; daily loss limit; the 48-entry rolling counter; cooldown after a stop-out; no UNKNOWN orders; clean ledger reconciliation; kill switch off.
   - Unverified candles block entries: `outlier_checked = false`, a quarantine row for the slot, or only `unjudged` support (backlog S3/S7a notes).
   - Approval only when **every** check passes.
   - Quantity per master §20, rounded down to the exchange lot step and tick and checked against min notional. Get the filters from S1c `exchangeInfo`, extending its parsed fields if needed.
   - **Exits skip entry checks and are always allowed.**
3. **48-entry counter and kill switch** (`src/risk/entry-counter.ts`, `src/risk/kill-switch.ts`): the count is taken inside the same DB transaction that records the approval (`SERIALIZABLE`, or a row lock per asset). The kill switch is a DB flag that latches; `kill` and `resume` functions come now, the CLI later. Kill blocks entries. `flatten` closes positions through the broker.
4. **Persistence**, with tables via `pnpm db:generate` and a committed migration (the human approves at merge): `positions`, `orders`, `fills`, `paper_account` (equity and cash ledger), `risk_events` (one row per evaluation, every check's value, limit and result), `kill_switch`, and the entry log the counter reads. Follow the schema-scan conventions.
5. **Paper broker** (`src/execution/paper-broker.ts`) behind an `ExchangeAdapter` interface (S8).
   - Entry: a market fill at the current best ask from REST `GET /api/v3/ticker/bookTicker?symbol=`, plus slippage and fee. Add that one URL to the S1c allow-list builder, unauthenticated and read-only, with the same limiter and no retries.
   - Resident stop and target orders.
   - An idempotent `client_order_id`.
   - The master §29 order state machine, including UNKNOWN. UNKNOWN blocks entries until `reconcile()` clears it.
   - Ledger reconciliation: cash plus positions equals equity, the sum of fills equals the position quantity, and no orphan orders. A mismatch pauses entries.
6. **Position monitor** (`src/positions/monitor.ts`): for open positions, apply M3's `exits.ts` on each closed 15m bar. Between bars, check the current bookTicker bid against the resident stop and targets at a caller-given interval. Add the S10 emergency rules: a BTC drawdown in one 15m bar, a spread blowout, stale data on a held asset, and kill with flatten. Every exit works with no Claude.

## Required focused tests

- A fast-check property: no input is approved when any hard check fails.
- 48-counter: the rolling 24h boundary (23:59:59.999 against 24:00), two concurrent approvals for the same asset at 47 (exactly one passes; a db test), and survival across a restart.
- Kill switch: it latches, it blocks entries, it never blocks exits, and flatten closes everything.
- UNKNOWN identity, data, order or regime blocks entries.
- Exits are allowed while the kill switch is on, data is UNKNOWN, or the identity is UNKNOWN.
- The state machine: legal and illegal transitions, an idempotent resubmit, and UNKNOWN recovery through `reconcile()`.
- A ledger mismatch pauses entries.

## Done when

`pnpm test`, `pnpm lint` and `pnpm build` pass. `pnpm test:db` and `pnpm test:e2e` pass against the main Postgres on 127.0.0.1:55432 (throwaway `trader_test_*` only). `build.md` lists every provisional value and the migration's tables.
