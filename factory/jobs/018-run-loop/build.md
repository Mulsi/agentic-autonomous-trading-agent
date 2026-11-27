# Build 018-run-loop (M6, lean)

Branch `factory/018-run-loop`, commits `22774c0` (M5 review fixes) and `c206bb0` (the loop, CLI, report and ops). Nothing pushed, `main` untouched. I did not create `config/trading.json`, install launchd, run caffeinate, run the real `claude` CLI, or touch the `trader` database.

## What changed

- **`trader` CLI** (`src/trader.ts`, `pnpm trader` = `node --env-file=../.env dist/trader.js`): `run`, `status`, `kill [--flatten]`, `resume`, `report [--date YYYY-MM-DD]`. It uses a plain argv parser (the M1 `parseFlags`) and adds no packages. Exit codes: 0 done, 1 failed, 2 usage or config error. On exit code 2 no connection opens.
- **Run loop** (`src/trader/loop.ts`): no Nest and no DB; every effect is injected.
  - **Startup:** `trader run` loads and checks `RISK_POLICY.yaml`, `config/market-data.json` and `config/trading.json` before it connects. It takes a Postgres advisory lock, so only one run can be active (D11). It loads the broker from its saved snapshot, or starts a fresh paper account at the policy's starting equity.
  - **Startup pauses:** if the identity is not VERIFIED or the stats are missing or unreadable, entries pause and the reason is logged and recorded. Stats are retried on every tick. `reconcile()` runs at startup.
  - **Each 15m close + `closeDelayMs`, exits phase:** `pollOnce` (M1), then bar exits through `monitor.onClosedBar`. BTC goes first so the emergency bar rule can fire, then each held asset. Each new bar is fed once. Then `broker.reconcile()`. On a mismatch the loop engages the kill switch (`kill_on_reconciliation_failure`) and blocks entries. Then the loop saves.
  - **Each 15m close, entries phase:** `evaluateAt(t)` (M2), then the candidates one at a time:
    1. Data health of the asset and BTC must be OK.
    2. No position may already be open on the asset.
    3. `evFor` must be KNOWN and > 0, or Claude is not called.
    4. `buildEntrySnapshot`, then `guard.decide`. Outside the window this is WAIT `outside_window` and no process starts.
    5. Only on BUY: a fresh quote, exchange filters and the stored bar checks, then `approveEntry`, then `broker.openPosition` with the approval passed unchanged.
    The entries phase is skipped when the startup pauses, a failed poll, an unclean ledger, a failed save, a broker pause or a kill switch that is not OFF block it. Candidates are still recorded, with `blocked:<reasons>`.
  - **Every `positionTickMs`:** `monitor.tick()`, then a pending `kill --flatten` request. At window open the loop runs `guard.preflightTonight()` once per night. At 08:05 Europe/Ljubljana it writes the daily report for the previous UTC day.
  - **Claude never blocks exits:** the broker lock is never held across a Claude call. A running entries phase never delays the next tick's exits. A tick that finds a previous entries phase still running skips its own entries.
  - **Errors:** they are logged by class name only and recorded as `error` events. A failed step blocks entries for the tick and never stops exits.
- **`config/trading.json`** (`src/trader/trading-config.ts`): checked with zod. The loader refuses any `SET_ME`, missing values and unknown keys. The keys are:
  - `emergency.btcBarDropFraction`: a decimal string fraction between 0 and 1. The loader turns it into the monitor's percent.
  - `emergency.spreadBlowoutBps`
  - `emergency.staleDataMs`: must be greater than `positionTickMs`.
  - `positionTickMs`
  - `liveStrategyVersion`: must equal the in-code `trend_continuation-m2-2`.

  `config/trading.example.json` is committed with placeholders only.
- **Daily report** (`src/trader/report.ts`, pure, and `report-store.ts`, read-only SQL): the file is `reports/daily-YYYY-MM-DD.md` for one UTC day, built from the database only. It covers equity and P&L, max intraday drawdown and drawdown from peak, open positions, entries per asset, candidates by outcome, and the Claude BUY/WAIT/REJECT mix with the WAIT reasons. It also covers Claude calls per night against the cap, risk rejections by check, exits by close reason and sell fills by order type, fees, slippage at the policy bps, data-health incidents, quarantined rows and loop errors.
- **`trader_events`** table (migration `0008_trader_events.sql`, from `pnpm db:generate`): startup, paused, tick, data_health, candidate, error, kill, flatten_requested, flatten_done, preflight, report, stopped. It lets the report and `status` avoid logs.
- **M5 review fixes:**
  - `canonicalJson` writes `<` and `>` as `<` and `>`, so earlier Claude text cannot close the `<snapshot>` frame.
  - `DecisionProvider.decide(snapshot, hooks?)` now takes an `onProcessStarted` hook, which `runCli` calls right after a spawn. The guard records `process_started=true` when its outer timeout, or a provider throw, ends a call after a process started.
- **launchd:** `ops/launchd/com.local.trader.plist.example` uses KeepAlive, `pnpm trader run` from the app folder, `caffeinate -i -w $$` for the life of the process, logs in `~/Library/Logs/trader/` and ThrottleInterval 60. `ops/README.md` has the install and uninstall commands. Nothing is installed.

## Commands

From `local-trading-agent-backend/` (after `pnpm build`):

```sh
pnpm trader run                 # start in the foreground; Ctrl-C (SIGINT) or SIGTERM stops it cleanly
pnpm trader status              # JSON: running, kill switch, identity, open positions, equity,
                                # entries per asset (24h), Claude calls tonight, data health, errors
pnpm trader kill                # engage the kill switch (entries stop; exits keep running)
pnpm trader kill --flatten      # also close every position (by the running loop on its next tick, or here)
pnpm trader resume              # clear the kill switch
pnpm trader report [--date YYYY-MM-DD]   # write reports/daily-<date>.md (UTC day; default today)
```

Under launchd, start with `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.local.trader.plist` and stop with `launchctl bootout gui/$(id -u)/com.local.trader`. The full steps are in `ops/README.md`.

## Before the first run (human or orchestrator)

1. Write `local-trading-agent-backend/config/trading.json` with the approved values:
   ```json
   {
     "emergency": { "btcBarDropFraction": "0.03", "spreadBlowoutBps": "50", "staleDataMs": 600000 },
     "positionTickMs": 60000,
     "liveStrategyVersion": "trend_continuation-m2-2"
   }
   ```
   `btcBarDropFraction` is a **fraction**: `"0.03"` means 3%. The loader multiplies it by 100 for the monitor, which works in percent.
2. Apply migration 0008 to the `trader` database: `pnpm db:migrate` with the app's `DATABASE_URL`, or `make db-up`.
3. Check that `strategy_stats` has D14 train rows for `trend_continuation-m2-2`. Without them, entries pause with `no_stats`.
4. `pnpm claude-preflight` should pass. If it fails, Claude is not called that night; exits still run.
5. Run `pnpm build`.

## Acceptance criteria and proof

| Criterion | Proof |
|---|---|
| `pnpm test`, `pnpm lint`, `pnpm build` pass | 71 files, 2303 tests pass; lint clean; build clean |
| `pnpm test:db` passes on throwaway `trader_test_*` only | 13 files, 112 tests pass against 127.0.0.1:55432 |
| Full tick with fakes: candidate, EV, Claude fake, risk, paper fill, exit | `test/unit/trader/loop.spec.ts`, "opens on BUY through the recorded approval, then the stop bar exits" |
| Exits before entries | loop.spec "the held stop closes before the next candidate reaches Claude or risk" (call order, and no open position when risk ran); "a Claude call that never ends does not hold back the position tick" |
| Reconciliation failure engages the kill switch | loop.spec "at startup: kill switch ENGAGED, entries blocked, no Claude call, exits still run" |
| No Claude call outside the window | loop.spec "outside the window: WAIT outside_window, no provider call, no approval"; "the preflight runs once at window open, never outside it"; guard.spec "preflightTonight" |
| WAIT on any error | loop.spec "WAIT on any error" (provider throws, schema violation, failed poll); EV unknown makes no call |
| Placeholder thresholds refused | `test/unit/trader/trading-config.spec.ts` (the example file and each `SET_ME`, missing values, ranges, version) |
| Snapshot escapes `<` | `test/unit/claude/snapshot.spec.ts` "escapes < and > so earlier Claude text can never close <snapshot>" |
| Outer timeout records `process_started` | `test/unit/claude/guard.spec.ts` "the outer timeout (M5 review, fixed in M6)" (three tests) |
| Report from DB only; status; flatten request; one-run lock | `test/db/trader.db-spec.ts` |
| launchd example and docs, not installed | `ops/launchd/com.local.trader.plist.example` (`plutil -lint` OK) and `ops/README.md` |

I registered the new specs in `tests.json`: loop.spec, trading-config.spec and trader.db-spec. I also extended the guard and snapshot entries.

## Not proven here ([human])

- **No real run:** a live `trader run` against Binance and the real `claude` CLI was not done (no network, no real CLI in tests). The first live start, launchd install and caffeinate behaviour need the human.
- **Untested CLI wiring:** the `src/trader.ts` wiring (Nest boot, SpotRest, `CliDecisionProvider`, kill/flatten with no loop running) has no automated test. Only the usage, refused-config and invalid-date paths were run by hand, with no DB or network.

## Review closely

1. **Change to M4 safety code: `src/positions/monitor.ts`.** The stale-data rule now measures time since the last fresh price, which is the last closed bar *or* the last OK live quote. Before, it used the last closed bar only. With the approved 600000 ms (10 min) threshold and 15m bars, the old rule would have emergency-closed every held position about 10 minutes into each bar. The human's wording, "no fresh price for a held asset", matches the new rule. Tested in loop.spec "the monitor counts a live quote as a fresh price".
2. **Units of the BTC threshold.** The monitor's `btcBarDrawdownPct` is in percent, and the approval gives `"0.03"`. The config key is named `btcBarDropFraction`, accepts only values between 0 and 1, and is multiplied by 100. If someone wrote `3` thinking "percent", the loader would refuse it instead of silently using 300%.
3. **New migration 0008 (`trader_events`).** The report must come from the DB only and must cover candidates and data-health incidents, and no table held them. I extended the schema allow-list tests (`drizzle.spec`, `schema-scan.spec`, `migrate.db-spec`) for the one new table and its writer `src/trader/trader-store.ts`. No test was removed or skipped.
4. **Config failures refuse the start; they do not pause it.** An invalid or missing policy, market config or trading config makes `trader run` exit with code 2 before any connection. Without those files there are no thresholds or rate limits, so exits cannot run safely either. Identity, stats and reconcile failures pause entries while exits keep running. Under launchd, `ThrottleInterval` spaces the restarts.
5. **`kill --flatten` while a loop runs.** The CLI engages the kill switch at once and records `flatten_requested`. The loop flattens on its next position tick, at most `positionTickMs` later, so two brokers never write the same paper state. With no loop running, the CLI flattens by itself under the run lock.
6. **Live strategy version.** It is configurable but must equal the in-code `trend_continuation-m2-2`, because only that version's parameters are in code. A tuned version would need its tuning params wired in.
7. **Restarts.** Bars missed while the process was down are not replayed into `exits.ts`. After a restart only the newest bar is fed, and the live-quote tick covers the stops in between. The guard's nightly counters are in memory (M5 design), so a restart resets them for the night.
8. **Report day.** The report covers one UTC day ("UTC everywhere"). At 08:05 local the loop writes the report for the UTC day that just ended. The night's Claude calls are grouped by `window_night`.
