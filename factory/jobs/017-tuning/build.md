# Build: 017-tuning

Branch `factory/017-tuning`, commit `60af0dd`.

The study results were meant for `report.md`, but the harness blocked me from writing it: subagents may not write report files. The full text is in the hand-back message to the orchestrator. Summary: no edge found, and no default should change.

## What changed

- `src/stats/tuning.ts` (new). It holds the strict zod schema for the `--params` file, `parseTuning(raw, strategyVersion)` and `passesTuning(candidate, tuning)`. All of it is pure.
- `src/replay.ts` gains `--params <file.json>` and `--strategy-version <name>`:
  - The two flags are required together. Either one alone is a usage error (exit 2).
  - The version must match `trend_continuation-tune-<n>` and must not equal `STRATEGY_VERSION`.
  - Neither flag is allowed with `--split test` (usage error).
  - The file is read through an optional `readParams` dep, is capped at 64 KiB and must be JSON.
  - When the flags are given, stats and the report are written under the tuning version.
- `src/stats/replay.ts`: `ReplayOptions.tuning` is optional. When given:
  - its params go to `evaluateAt`, and its exit params go to `updateOnBar`;
  - `passesTuning` filters candidates before either book sees them;
  - `ReplayResult.tuningFiltered` counts the dropped candidates.
- `src/strategy/evaluate.ts`: `evaluateAt` gains an optional third argument `{ params, strategyVersion }`, used for the setup and geometry only.
- `src/strategy/trend-continuation.ts`: `trendContinuationSetup` and `trendContinuationGeometry` take an optional trailing `P` that defaults to `STRATEGY_PARAMS`.
- `src/positions/exits.ts`: `updateOnBar` takes an optional `exitParams` that defaults to `EXIT_PARAMS`. The new `ExitParams` type is exported.
- `src/stats/report.ts`: `renderReport` takes an optional `tuning`. When it is given, the report adds the override JSON, the count of filtered candidates and a per-entry-year d14 table. A run without the flags produces the same report as before.
- Test `test/unit/stats/tuning.spec.ts`, registered in `tests.json` (M5).

Live callers (the scanner, the paper broker, the risk engine) pass nothing, so they still read `STRATEGY_PARAMS` and `EXIT_PARAMS`. The defaults did not change.

## Acceptance criteria

| Criterion | Proof |
|---|---|
| `--params` is a partial override, checked by zod against the known keys | `TUNING_SCHEMA` is a `strictObject(...).partial()`. `test/unit/stats/tuning.spec.ts` shows an unknown key refuses, both in `parseTuning` and in the CLI (exit 2 before the database opens). |
| `--params` without a new version name refuses | `tuningArg` in `src/replay.ts`. Not covered by a test, because the spec allows only the one test. |
| Default behaviour unchanged | Every new argument is optional and defaults to the live constants. The full suite passes (2147 tests). There is also a runtime check: an empty override `{}` (`tune-0`) against the default on a 5-symbol train subset (BTC, ETH, SOL, BNB, XRP) gave identical report bodies. A subset run writes no stats. |
| Live code reads the defaults only | Callers outside `src/stats/replay.ts` and `src/replay.ts` are unchanged. Run `grep -rn "tuning" src` to confirm. |
| One new test, registered in `tests.json` | `test/unit/stats/tuning.spec.ts`. |
| `pnpm test`, `pnpm lint`, `pnpm build` | All pass. |

## Reviewer notes

- **Restricted key set.** "Known keys" means a restricted set of 10 `STRATEGY_PARAMS` keys, both `EXIT_PARAMS` keys, and 5 filters that only narrow.
  - The 10 strategy keys are the setup, geometry, targets, trail and time stop keys that the replay actually threads.
  - The filters are `allowedMarketRegimes` and `allowedAssetRegimes` (each a subset of `ALLOWED_REGIMES`), `minCountedSignals` (at least 5), `minFamilies` (at least 3) and `maxEntryAboveSwingLowAtr`.
  - Any other `STRATEGY_PARAMS` key refuses, rather than being accepted and silently doing nothing. Those keys are the features, regime, signals, history and dedupe keys, which are read straight from the frozen constant in many modules.
  - Spec variants (a) and (e) needed the regime and counted-signal filters, because those values are not in `STRATEGY_PARAMS`. They cannot loosen the D5 gate or widen the allowed regimes.
- **Signal strength.** "Stricter signal strength" (spec variant e) is not available: every signal's strength is fixed at 1 until S6, so only more counted signals or families can be required.
- **Overwrites.** A tuning run on train or validation replaces that version's `strategy_stats` rows through the existing `replaceStats`, which deletes and re-inserts for the same (version, split).
