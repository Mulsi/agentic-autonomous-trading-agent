# 012-signals build (M2, lean)

Branch `factory/012-signals`, commit `b62b2f4`. `pnpm lint` and `pnpm build` pass. `pnpm test` passes 1984 of 1985 tests. The one failure is explained under **Blocker**.

## What changed (all under `local-trading-agent-backend/`)

- `src/features/bars.ts`: numeric view of `Candle` (cached per candle) and complete-group aggregation of 1h into 4h and 1d.
- `src/features/indicators.ts`: EMA, SMA, Wilder ATR, RSI, MACD, ROC, Bollinger width, RVOL, session VWAP, anchored VWAP, percentile rank and realized vol.
- `src/features/structure.ts`: swings (confirmed only `right` bars later), higher low held, bullish BOS, and range bounds.
- `src/features/timeframe.ts`: computes every series once per timeframe.
- `src/regime/regime.ts`: market regime (BTC 4H trend, BTC 1D EMA, breadth, ATR and realized-vol percentiles) and asset regime (own 4H). Missing or warming-up input gives UNKNOWN.
- `src/signals/`:
  - `types.ts`: the `Signal` object and the D5 family-to-group table.
  - `catalogue.ts`: the registry and the §6 signals.
  - `vetoes.ts`: the veto flags.
  - `gate.ts`: the D5 gate. `GATE_RULES` is frozen and takes no overrides. The group is re-derived from the family. Duplicated names never count.
- `src/strategy/`:
  - `params.ts`: `STRATEGY_PARAMS`.
  - `trend-continuation.ts`: setup and geometry.
  - `evaluate.ts`: `evaluateAt(t, candlesBySymbol)`.
  - `scanner.ts`: dedupe and `scan`.
- `evaluateAt` takes only 15m and 1h candles and builds 4H and 1D from 1h, because M1 polls only 15m and 1h. It reads only candles closed by `t`, and only a fixed-length tail of them, so replay and live see identical input. A short history, a gap, a wrong symbol or interval, or a missing last bar makes the symbol `data_unknown`. A missing BTC makes the market regime UNKNOWN, which blocks every symbol.

## Tests

- `test/unit/signals/gate.spec.ts` (D5, required):
  - a 15-row table test.
  - fast-check properties: the counted set obeys every D5 rule; stale or future signals never count; no single-family combination passes; making a signal stale never turns a fail into a pass.
- `test/unit/signals/evaluate.spec.ts` (small smoke test on a synthetic universe):
  - the result is deterministic.
  - candles after `t` change nothing (no look-ahead).
  - a stale symbol is `data_unknown`.
  - without BTC, the regime is UNKNOWN and there are no candidates.
  - derivatives signals are never counted.
  - an import scan confirms the M2 modules are pure (D13).

## Blocker: `tests.json`

`test/unit/tooling/repo-files.spec.ts` › "lists every spec file exactly once" fails because the two new spec files are not in `tests.json`. The spec forbids me to edit `tests.json`, and there is no legitimate way to add tests without tripping this check, so I left it red. Add these two entries to `tests.json` and the suite goes green:

```json
{ "file": "local-trading-agent-backend/test/unit/signals/gate.spec.ts", "milestone": "M2", "covers": "D5 gate: table test and fast-check properties (>=5 counted, >=3 families, >=2 groups, <=2 per family; single-family never passes; stale or future signals never count; group re-derived from family; duplicated names never count)", "status": "passing" },
{ "file": "local-trading-agent-backend/test/unit/signals/evaluate.spec.ts", "milestone": "M2", "covers": "evaluateAt on a synthetic universe: deterministic, invariant to candles after t, stale symbol is data_unknown, missing BTC gives UNKNOWN regime and no candidates, derivatives never counted; M2 modules import only pure code (D13)", "status": "passing" }
```

## §6 signals not built from klines

`funding_not_crowded`, `oi_confirms_price` and `basis_healthy` are registered but always `unavailable`. They need S1b2/S1c2 data.

Veto flags: `funding_extreme`, `oi_spike_flat_price` and `spread_too_wide` are `unavailable` and do not block. Only `bearish_divergence_1h` is computed, and when raised it vetoes the candidate. Spread is checked again at M4 (§8 `max_spread_bps`).

Not built: LIQUIDITY_STRESS (needs book data, S1e), ADX (nothing in §6 uses it), and HH/LH labels and CHoCH beyond what BOS needs.

## Provisional parameters (`src/strategy/params.ts`, all `provisional: true`)

**From the plan:** `emaFast` 20, `emaMid` 50, `emaSlow` 200, `rsiMidline` 50, `stopAtrMin` 0.8, `stopAtrMax` 3.0, `tp1R` 1.5.

**Builder's choice, for the human to confirm:**

| Area | Parameters |
|---|---|
| Trend | `emaSlopeBars` 6, `dailyEmaPeriod` 20 |
| Indicator periods | `rsiPeriod` 14, `macdFast` 12, `macdSlow` 26, `macdSignal` 9, `atrPeriod` 14 |
| Bollinger | `bbPeriod` 20, `bbStdDev` 2, `bbPercentileLookback` 100, `bbLowPercentile` 0.2 |
| Volume | `rvolLookback` 20, `rvolThreshold` 1.5 (stands in for §6's train-percentile) |
| Structure | `swingLeftBars` 3, `swingRightBars` 3, `rangeBars` 20, `vwapHoldBars` 2 |
| Relative strength | `rsRocBars` 24, `rsRisingBars` 4 |
| Order flow | `takerWindowBars` 4, `takerBuyRatioMin` 0.55 (stands in for train-percentile), `cvdSlopeBars` 8 |
| Breadth | `breadthMinFraction` 0.6, `breadthMinSymbols` 5 |
| Freshness | `eventValidity15mBars` 4, `eventValidity1hBars` 2, `divergenceMaxAgeBars` 24 |
| Regime | `crashLookback4hBars` 6, `crashDropFraction` 0.10, `volPercentileLookback4hBars` 180, `highVolPercentile` 0.9, `strongBullBreadth` 0.6 |
| History | `history15mBars` 300, `history1hBars` 1200 (about 50 days of 1h; the live loop must load this much) |
| Setup | `pullbackLookback1hBars` 12, `pullbackTouchAtr` 0.25, `resumption15mBars` 3 |
| Geometry | `stopBufferAtr` 0.1, `tp2R` 3.0, `trailAtrMultiple` 2.0, `timeStop15mBars` 96 |
| Dedupe | `dedupeMoveAtr` 0.5, `dedupeMemory15mBars` 16 |

## For the reviewer

- **Signal strength is a placeholder.** It is always 1, because S4's training-period normalization needs S6. It only breaks ties at the family cap.
- **Stops are clamped to the ATR bounds.** A stop below the 12h pullback low is clamped into [0.8, 3.0]×ATR(1h). When clamped to the 3×ATR maximum, the stop sits above the structure (`stopBound: 'max_atr'`). The plan says "bounded", so I clamped rather than rejected. This happened often on synthetic uptrends.
- **Prices are not rounded to tick size.** M4 must do that.
- **Both regimes must be allowed.** A candidate needs both the market and the asset regime in {STRONG_BULL, WEAK_BULL, RECOVERY}. That is stricter than market-only.
- **Breadth is often the second group.** On synthetic data, `breadth_supportive` was often the only non-price group in a passing gate. This is as the lean path intends (flow and context supply the second group).
- **Speed.** About 3 ms per `evaluateAt` for 5 symbols. M3 replay over years × 15 symbols may want incremental features later.
