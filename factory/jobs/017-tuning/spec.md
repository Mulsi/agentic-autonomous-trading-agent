# Tuning study for trend_continuation on the train split (lean mode)

## Goal

Find whether any small set of parameter changes gives `trend_continuation` a positive, robust edge on the **train split** (2022-01 → 2024-06, D14-filtered book). Then sanity-check **only the single best variant** once on the **validation split**. Never run the test split.

## Baseline

`trend_continuation-m2-2`, D14 book on train: 1,937 trades, win rate 39.9%, −0.174R per trade, PF 0.70. The report is `local-trading-agent-backend/reports/replay-trend_continuation-m2-2-train.md`.

| Bucket (market/asset) | Trades | R per trade |
|---|---|---|
| WEAK_BULL/STRONG_BULL | 340 | +0.018 |
| STRONG_BULL/STRONG_BULL | 1,433 | −0.197 |
| RECOVERY/STRONG_BULL | 140 | −0.396 |

Exits were 857 stop, 557 time stop, 551 TP1, 297 TP2 and 226 trail. Average win was about 1.0R.

## Code change (small, in the worktree)

1. `pnpm replay` gains `--params <file.json>`, a partial override of `STRATEGY_PARAMS` and the exit params, validated by zod against the known keys, and `--strategy-version <name>`.
   - Both are required together: a params override without a new version name refuses.
   - The default behaviour is unchanged.
   - Live code reads the defaults only. The override exists in the replay CLI alone.
2. Write no new tests beyond one that checks an unknown param key refuses. Register it in `tests.json`.

## Study (run against the main `trader` database on 127.0.0.1:55432)

- **What the replay may write.** It may write `strategy_stats` rows for new strategy versions named `trend_continuation-tune-<n>`, and nothing else.
- **What you must not do.** Never run `--split test`. Never write any other table. Never migrate or drop anything.
- **How to run.** Run variants in the background, at most 3 concurrently.
- **Variant budget.** At most **8 variants on train**, chosen to address the baseline's weaknesses, for example:
  - (a) exclude STRONG_BULL and RECOVERY markets
  - (b) require a deeper pullback or entry closer to support
  - (c) a wider TP1 and TP2 or a longer time stop
  - (d) a tighter or looser stop multiple
  - (e) stricter signal strength or more counted signals required

  Combine only the changes that helped.
- **Keep it robust.** Prefer variants that improve expectancy across several symbols and both years. Reject variants whose improvement comes from fewer than 150 trades or from one symbol.
- **Validation.** Run the single best train variant once on `--split validation`.

## Deliverable

`factory/jobs/017-tuning/report.md` containing:
- a table of every variant (params changed, trades, win rate, expectancy R, PF, max DD R) on train
- the chosen variant's validation result
- a clear recommendation: adopt it as the new default params, or "no edge found"

Commit the code change on the branch. Do **not** change the default `STRATEGY_PARAMS`; the human decides.
