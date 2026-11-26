# Tuning study: trend_continuation (job 017)

**Recommendation: no edge found.** Do not change the default `STRATEGY_PARAMS`.

None of the 8 train variants has positive expectancy. The best two are flat at about −0.005R. The one validation run is slightly positive, but that result is within noise, comes from a single half-year, and the unfiltered book of the same run loses money.

(Text written by the 017 builder; saved by the orchestrator because subagents may not write report files.)

## How the study ran
- **Code:** branch `factory/017-tuning`, commit `60af0dd`. The replay gains `--params` and `--strategy-version`; see `build.md`.
- **Data:** the main `trader` DB, full 15-symbol universe.
- **Book:** every figure below is from the D14-filtered book, net of the cost model `paper-costs-m3-1`.
- **What was written:** only `strategy_stats` rows for `tune-1` to `-8` (train) and `tune-1` (validation). No test split, no migration.
- **Equivalence check:** an empty override `{}` on a 5-symbol train subset gave a report identical to the default run.
- **Full reports:** were in the 017 worktree (gitignored) and went with it at merge; rerun `pnpm replay --params` to regenerate. They include per-regime, per-symbol and per-year tables.

## Train results (2022-01 → 2024-06, d14 book)

| Variant | Params changed | Trades | Win rate | Exp. R (net) | Exp. R (gross) | PF | Max DD R | Symbols > 0 |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| baseline m2-2 | none | 1937 | 39.9% | −0.174 | −0.005 | 0.70 | 357.06 | 1/15 |
| tune-1 (a) | `allowedMarketRegimes: [WEAK_BULL]` | 390 | 48.2% | **−0.005** | +0.154 | 0.99 | 40.74 | 9/15 |
| tune-2 (b) | `pullbackTouchAtr: 0`, `maxEntryAboveSwingLowAtr: 1.5` | 595 | 38.5% | −0.334 | −0.044 | 0.57 | 199.55 | 1/15 |
| tune-3 (c) | `tp1R: 2`, `tp2R: 4`, `timeStop15mBars: 192` | 1530 | 35.6% | −0.159 | +0.004 | 0.77 | 264.31 | 2/15 |
| tune-4 (d) | `stopAtrMin: 1.5`, `stopBufferAtr: 0.3` | 1881 | 39.7% | −0.163 | −0.010 | 0.71 | 324.79 | 1/15 |
| tune-5 (e) | `minCountedSignals: 6` | 1492 | 38.9% | −0.186 | −0.019 | 0.69 | 297.85 | 1/15 |
| tune-6 | a + c + d | 353 | 38.5% | −0.037 | +0.109 | 0.94 | 40.23 | 5/15 |
| tune-7 | a + c | 359 | 37.9% | −0.061 | +0.097 | 0.91 | 47.02 | 6/15 |
| tune-8 | a + d | 386 | 46.9% | **−0.004** | +0.143 | 0.99 | 42.51 | 7/15 |

### Per entry year (d14)

| Variant | 2022 | 2023 | 2024 (H1) |
|---|---|---|---|
| tune-1 | 87 trades, +0.236 | 202 trades, −0.114 | 101 trades, +0.005 |
| tune-8 | 87 trades, +0.198 | 201 trades, −0.100 | 98 trades, +0.012 |
| tune-6 | 79 trades, +0.099 | 186 trades, −0.089 | 88 trades, −0.051 |
| tune-3 | 332 trades, −0.153 | 856 trades, −0.151 | 342 trades, −0.185 |
| tune-4 | 410 trades, −0.146 | 1060 trades, −0.162 | 411 trades, −0.182 |
| tune-5 | 343 trades, −0.135 | 826 trades, −0.189 | 323 trades, −0.235 |

### What the variants show
- **(a) Market regime is the only lever with signal.** Dropping the STRONG_BULL and RECOVERY markets lifts gross expectancy from −0.005 to +0.154R. The ~0.16R per-trade cost drag then takes it back to breakeven. It is still negative in 2023, the year with the most trades, so it fails the "both years" robustness test.
- **(b) A deeper pullback, closer to support, hurts badly** (−0.334R). Those entries get small structural stops, which are clamped to `stopAtrMin`. Costs then become a much larger share of R: average loss is −1.26R.
- **(c) Wider targets and a longer time stop barely move the result** (+0.015R), and they hurt when combined with (a): tune-7 is worse than tune-1.
- **(d) A looser stop barely moves the result** (+0.011R). The structural stop is usually wider than 1.5 ATR already, so the cost drag only falls from 0.169 to 0.153R. With (a) on top it is neutral: tune-8 is the same as tune-1.
- **(e) Six counted signals instead of five makes it slightly worse** (−0.186R). Signal strength cannot be tightened, because it is fixed at 1 until S6.
- **Costs dominate.** Gross expectancy is between −0.04 and +0.15R across all variants, and costs are about 0.15–0.17R per trade.

## Validation (single run)

**The choice of tune-1.** tune-1 and tune-8 tie on train: −0.005 vs −0.004R, far below the ~0.05R standard error. tune-1 was chosen because it changes one parameter instead of three and has the lower drawdown. Only this one validation run was made.

`trend_continuation-tune-1`, validation (2024-07 → 2025-06), d14 book:

| Trades | Win rate | Exp. R (net) | Exp. R (gross) | PF | Max DD R |
|---:|---:|---:|---:|---:|---:|
| 200 | 48.5% | +0.056 | +0.218 | 1.11 | 26.05 |

- **Per entry year:** 2024-H2 has 134 trades at +0.221R. 2025-H1 has 66 trades at −0.279R (PF 0.58).
- **Per symbol:** 9 of 15 are positive, but every symbol has 25 trades or fewer.
- **Unfiltered (all) book, same run:** 312 trades at −0.078R, PF 0.86.
- **Noise:** the standard error is about 0.07R, so +0.056R is not distinguishable from zero, and the gain comes from one half-year.

## Recommendation

**No edge found.** Do not adopt any variant as the new default params:
- No train variant is positive. The best is −0.004R.
- The only meaningful improvement, the WEAK_BULL-only market filter, is negative in 2023 on train and in 2025-H1 on validation.
- The positive validation figure is within one standard error and is not matched by the unfiltered book.

Directions for the human to consider, none of them adopted:
- The gross edge exists only in WEAK_BULL markets. Narrowing `ALLOWED_REGIMES` to WEAK_BULL is the only change worth a hypothesis.
- The cost drag of about 0.16R per trade is the main obstacle. Wider R in price terms, or a cheaper fee assumption, would matter more than any target or stop tweak tried here.
- All figures carry survivorship bias (W5) and are optimistic.

The test split was not run. `tune-1`'s single test run is still available, but there is no basis to spend it.
