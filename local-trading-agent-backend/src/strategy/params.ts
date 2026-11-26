// Every tunable number used by features, regime, signals and the
// trend_continuation strategy (M2). Pure data (D13).
//
// All values are provisional: none has been fit on a train split yet. `source`
// says where the number came from: `plan` means SLICE_1_PLAN.md §5, §6 or §8
// names it; `builder` means the plan gives no number and the M2 builder chose
// a conventional default for the human to confirm or replace.
//
// The D5 gate numbers are NOT here: they are hard rules and live, frozen, in
// src/signals/gate.ts.

export interface Param<T> {
  readonly value: T;
  readonly provisional: true;
  readonly source: 'plan' | 'builder';
}

function plan<T>(value: T): Param<T> {
  return Object.freeze({ value, provisional: true, source: 'plan' });
}

function builder<T>(value: T): Param<T> {
  return Object.freeze({ value, provisional: true, source: 'builder' });
}

export const STRATEGY_PARAMS = Object.freeze({
  // Moving averages (§6 sketches).
  emaFast: plan(20),
  emaMid: plan(50),
  emaSlow: plan(200),
  /** EMA50 slope is EMA50[t] - EMA50[t - n], in bars of its own timeframe. */
  emaSlopeBars: builder(6),
  /** BTC 1D trend filter for the market regime. */
  dailyEmaPeriod: builder(20),

  // Oscillators.
  rsiPeriod: builder(14),
  rsiMidline: plan(50),
  macdFast: builder(12),
  macdSlow: builder(26),
  macdSignal: builder(9),
  atrPeriod: builder(14),

  // Volatility compression (§6 vol_expansion_from_compression).
  bbPeriod: builder(20),
  bbStdDev: builder(2),
  /** Bars of BB width history the percentile rank is taken over. */
  bbPercentileLookback: builder(100),
  /** Rank at or below this is the low-percentile (compression) zone. */
  bbLowPercentile: builder(0.2),

  // Volume.
  /** RVOL = volume / mean volume of the previous n bars. */
  rvolLookback: builder(20),
  /** §6 says "train-percentile"; a fixed ratio stands in until S6. */
  rvolThreshold: builder(1.5),

  // Structure.
  /** A swing point needs this many bars on each side with a less extreme value. */
  swingLeftBars: builder(3),
  swingRightBars: builder(3),
  /** §6 range_break: "N-bar range high". */
  rangeBars: builder(20),
  /** §6 vwap_reclaim: closes above the anchored VWAP needed to "hold". */
  vwapHoldBars: builder(2),

  // Relative strength (§6 rs_vs_btc, 1H).
  rsRocBars: builder(24),
  rsRisingBars: builder(4),

  // Order flow (§6 taker_buy_pressure, 15M).
  takerWindowBars: builder(4),
  /** §6 says "train-percentile"; a fixed ratio stands in until S6. */
  takerBuyRatioMin: builder(0.55),
  cvdSlopeBars: builder(8),

  // Breadth (§6 breadth_supportive, 1H).
  breadthMinFraction: builder(0.6),
  /** Fewer fresh symbols than this and breadth is unknown. */
  breadthMinSymbols: builder(5),

  // Signal freshness: an event signal stays valid this many bars after its bar.
  eventValidity15mBars: builder(4),
  eventValidity1hBars: builder(2),
  /** bearish_divergence_1h looks at swing highs no older than this. */
  divergenceMaxAgeBars: builder(24),

  // Regime (§5 S3).
  /** 4H bars the CRASH drop is measured over (6 x 4H = 24h). */
  crashLookback4hBars: builder(6),
  /** BTC close falls by at least this fraction over the lookback: CRASH. */
  crashDropFraction: builder(0.1),
  /** 4H bars the realized-vol and ATR percentiles are ranked over (30 days). */
  volPercentileLookback4hBars: builder(180),
  /** Both percentiles at or above this: HIGH_VOLATILITY. */
  highVolPercentile: builder(0.9),
  /** STRONG_BULL also needs breadth at or above this. */
  strongBullBreadth: builder(0.6),

  // History window evaluateAt reads, so live and replay see identical input.
  history15mBars: builder(300),
  history1hBars: builder(1200),
  /**
   * M3.1 gap tolerance: the lookback may miss slots (quarantined outliers),
   * but never one of the most recent bars, and at most this fraction of the
   * span. Spec values, provisional until fit.
   */
  recentComplete15mBars: builder(4),
  recentComplete1hBars: builder(2),
  maxLookbackGapFraction: builder(0.02),

  // trend_continuation setup (§5 S5).
  pullbackLookback1hBars: builder(12),
  /** A 1H low within this many ATRs of EMA20, EMA50 or session VWAP is a touch. */
  pullbackTouchAtr: builder(0.25),
  /** 15M resumption: close above the highest high of the previous n bars. */
  resumption15mBars: builder(3),

  // Geometry (§5 S5, §8 sizing).
  stopAtrMin: plan(0.8),
  stopAtrMax: plan(3.0),
  /** The stop sits this many ATRs below the swing low. */
  stopBufferAtr: builder(0.1),
  /** §8 min_reward_risk_tp1 is 1.5; TP1 sits there. */
  tp1R: plan(1.5),
  tp2R: builder(3.0),
  trailAtrMultiple: builder(2.0),
  timeStop15mBars: builder(96),

  // Dedupe (§5 S5: "price moved > x·ATR").
  dedupeMoveAtr: builder(0.5),
  /** A remembered setup is forgotten after this many 15M bars. */
  dedupeMemory15mBars: builder(16),
});

export type StrategyParams = typeof STRATEGY_PARAMS;
