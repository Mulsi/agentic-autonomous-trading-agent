# M2 Features, regime, signals, gate and strategy (lean mode)

Lean mode: read `factory/backlog.md` › Lean MVP path. Write no broad unit tests. The one required test set is the D5 gate: ≥5 counted signals, ≥3 families, ≥2 groups, ≤2 counted per family; single-family combinations never pass; stale signals never count. Use one small table test and one fast-check property. Do not edit `progress.md`, `tests.json`, `CLAUDE.md` or `factory/`. Existing suites must still pass.

All logic is pure TypeScript functions with no Nest, DB, network, clock or env dependencies (D13), so M3's replay and the live loop share it. Money and prices are `Decimal`. No look-ahead: a value at bar *t* uses only closed bars ≤ *t*.

## Build (follow `SLICE_1_PLAN.md` §5 S2a, S2b, S3, S4, S5 and §6)

1. **`src/features/indicators.ts`**: EMA, SMA, ATR, RSI, MACD, ROC, ADX, Bollinger width, RVOL and session VWAP, over arrays of the S1a `Candle`. Build only what §6 needs.
2. **`src/features/structure.ts`**: swing highs and lows, higher low held, bullish BOS, and range bounds for `range_break`.
3. **`src/regime/`**: market regime from BTC, and asset regime, per §5 S3. UNKNOWN when data is insufficient. UNKNOWN blocks entries.
4. **`src/signals/`**:
   - The `Signal` object from §5 S4.
   - A registry, and the §6 catalogue signals that need only klines: every price-group signal, `taker_buy_pressure` (from kline taker-buy volume) and `breadth_supportive` (universe breadth).
   - The derivatives signals are stubbed as unavailable, so they never count.
   - Freshness and `valid_until`, the veto flags, and the D5 gate in `src/signals/gate.ts`.
5. **`src/strategy/trend-continuation.ts`** plus a scanner. Given candles for the universe at time *t*, produce candidates with:
   - the signal matrix and the gate result
   - entry reference, stop and targets per §5 S5 and §8 (ATR-based, as the plan says)
   - dedupe

   No EV here; EV is M3.
6. **One function** `evaluateAt(t, candlesBySymbol)` returns the candidates, so replay and live call the same code.

Where §5 or §6 gives no numeric threshold, put it in one exported `STRATEGY_PARAMS` constant, each value marked `provisional: true`. List them in `build.md` for the human. Never hide a number inside logic.

## Done when

`pnpm test`, `pnpm lint` and `pnpm build` pass. `build.md` lists every provisional parameter and any §6 signal that could not be built from klines.
