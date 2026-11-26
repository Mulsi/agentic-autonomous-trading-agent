# M6 Run it: the trader loop, CLI, daily report and launchd (lean mode)

Read `factory/backlog.md` › Lean MVP path. Write few tests: one integration test of a full tick with fakes (candidate → EV → Claude fake → risk → paper fill → exit), plus a test that a reconciliation failure engages the kill switch. Register new spec files in `tests.json`. Do not edit `CLAUDE.md` or `factory/` (except `build.md`).

Follow `SLICE_1_PLAN.md` §5 S11 (minimal) and D11 and D14. The `CLAUDE.md` rules all hold. Wire together the pieces already on `main`: M1 poller, M2 `evaluateAt`, M3 `evFor` with `loadStats`, M4 risk engine, `approveEntry`, paper broker and position monitor, and M5 guard with the CLI provider and snapshot builder.

## Build

1. **`trader` CLI** (a plain argv parser is fine; add no package unless `nest-commander` is already present):
   - `trader run`
   - `trader status`: kill switch, identity, open positions, equity, today's entries per asset, Claude calls tonight, data health
   - `trader kill [--flatten]`
   - `trader resume`
   - `trader report [--date YYYY-MM-DD]`

   Add a `pnpm trader` script that uses `--env-file=../.env`.
2. **`trader run` loop** (one process, D11):
   - **Startup.** Load and validate `RISK_POLICY.yaml` and the configs. Check the identity. Load the stats for the live strategy version (`trend_continuation-m2-2`, D14 train book; configurable). Run `reconcile()`. If anything fails, stay paused with a logged reason. Exits still run.
   - **Each 15m close + `closeDelayMs`.** Poll closed bars (M1), then `evaluateAt(t)` (M2). For each candidate, in a strict sequence (never concurrently, per M4's review): compute EV; within the window, call the M5 guard (outside it the result is WAIT, by design); only on BUY run `approveEntry`; on approval, `broker.openPosition` with the approval result **passed unchanged**.
   - **Order.** Exits run before entries in every tick.
   - **Every `positionTickMs` (default 60 s).** Run the monitor `tick()`: bookTicker for held symbols only, exits and emergency rules. Run the monitor's bar exits on each 15m close.
   - **On a reconciliation mismatch,** engage the kill switch when the policy has `kill_on_reconciliation_failure` (M4 left this for M6).
   - **Claude window.** Run the M5 preflight once per night at window open.
   - **Errors.** Never crash the loop on a single error: log it scrubbed and continue. A failed step blocks entries (UNKNOWN), never exits.
3. **Emergency thresholds.** The monitor's three required values come from `config/trading.json`, zod-checked: BTC drop in one 15m bar, spread blowout in bps on a held asset, and held-asset data staleness in ms. Also `positionTickMs` and the live strategy version. Commit `config/trading.example.json` with `SET_ME` placeholders. The loader refuses placeholders.
4. **Daily report.** `reports/daily-YYYY-MM-DD.md`, generated from the database only, never from logs (S0c review). Contents: equity, P&L, drawdown, open positions, entries per asset, candidates, Claude decisions mix (BUY/WAIT/REJECT), risk rejections by check, exits by reason, fees and slippage, Claude calls against the cap, data-health incidents. Written at 08:05 Europe/Ljubljana, and on demand.
5. **launchd.** Commit `ops/launchd/com.local.trader.plist.example` with `KeepAlive` that runs `pnpm trader run` from the app folder, logs to `~/Library/Logs/trader/`, and runs `caffeinate -i` while the process runs. Add `ops/README.md` with install and uninstall commands. **Do not install it.**

## Done when

`pnpm test`, `pnpm lint` and `pnpm build` pass. `pnpm test:db` passes against the main Postgres on 127.0.0.1:55432, using throwaway `trader_test_*` only. `build.md` gives the exact commands to start, check and stop the trader.

## From the M5 review (fix in M6)

- **Escape `<` in the snapshot.** The snapshot's canonical JSON must escape `<` as `<`, so earlier Claude text, such as `earlier_reassessments[].reason`, can never close the prompt's data frame. Alternatively, pass only code-side reason codes back into later snapshots. Add one test.
- **Outer timeout.** When the guard's outer timeout fires after a process started, record `process_started=true`.
