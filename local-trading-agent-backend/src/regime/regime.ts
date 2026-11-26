import { at, ema, last, percentileRankAt } from '../features/indicators.js';
import type { TimeframeFeatures } from '../features/timeframe.js';
import { STRATEGY_PARAMS } from '../strategy/params.js';

// S3 market and asset regime. Pure (D13). Master §9 states. Any missing,
// stale or warming-up input gives UNKNOWN, and UNKNOWN blocks entries.
//
// LIQUIDITY_STRESS is never produced here: it needs spread and depth data,
// which arrive with S1e. Until then the risk engine's spread check (§8
// max_spread_bps) stands in for it.

export const REGIMES = [
  'STRONG_BULL',
  'WEAK_BULL',
  'RANGE',
  'WEAK_BEAR',
  'STRONG_BEAR',
  'HIGH_VOLATILITY',
  'LIQUIDITY_STRESS',
  'CRASH',
  'RECOVERY',
  'UNKNOWN',
] as const;

export type Regime = (typeof REGIMES)[number];

/** The BTC pair the market regime is read from. */
export const MARKET_REFERENCE_SYMBOL = 'BTCUSDT';

export interface RegimeResult {
  readonly regime: Regime;
  /** Why, in short codes, for logs and the snapshot. */
  readonly reasons: readonly string[];
}

export interface RegimeInputs {
  readonly h4: TimeframeFeatures;
  /** Market regime only: BTC daily features. */
  readonly d1?: TimeframeFeatures;
  /** Market regime only: fraction of the universe above 1H EMA50. */
  readonly breadth?: number;
}

const unknown = (reason: string): RegimeResult => ({
  regime: 'UNKNOWN',
  reasons: [reason],
});

function classify(inputs: RegimeInputs, market: boolean): RegimeResult {
  const P = STRATEGY_PARAMS;
  const h4 = inputs.h4;
  const t = h4.bars.length - 1;
  const close = last(h4.close);
  const emaMid = last(h4.emaMid);
  const emaSlow = last(h4.emaSlow);
  const slope = emaMid - at(h4.emaMid, t - P.emaSlopeBars.value);
  const crashBase = at(h4.close, t - P.crashLookback4hBars.value);
  const atrPct = h4.atr.map((a, i) => a / (h4.close[i] as number));
  const atrRank = percentileRankAt(
    atrPct,
    t,
    P.volPercentileLookback4hBars.value,
  );
  const volRank = percentileRankAt(
    h4.realizedVol,
    t,
    P.volPercentileLookback4hBars.value,
  );

  const needed = [close, emaMid, emaSlow, slope, crashBase, atrRank, volRank];
  if (!needed.every(Number.isFinite)) return unknown('warm_up_4h');

  let dailyAbove: boolean | undefined;
  if (market) {
    const d1 = inputs.d1;
    if (d1 === undefined) return unknown('missing_1d');
    const dClose = last(d1.close);
    const dEma = dailyEma(d1);
    if (!Number.isFinite(dClose) || !Number.isFinite(dEma)) {
      return unknown('warm_up_1d');
    }
    dailyAbove = dClose > dEma;
    if (inputs.breadth === undefined || !Number.isFinite(inputs.breadth)) {
      return unknown('breadth_unknown');
    }
  }

  if (close / crashBase - 1 <= -P.crashDropFraction.value) {
    return { regime: 'CRASH', reasons: ['crash_drop'] };
  }
  if (
    atrRank >= P.highVolPercentile.value &&
    volRank >= P.highVolPercentile.value
  ) {
    return { regime: 'HIGH_VOLATILITY', reasons: ['vol_percentile_high'] };
  }

  const bullStack = close > emaMid && emaMid > emaSlow;
  const bearStack = close < emaMid && emaMid < emaSlow;
  const strongBullContext = market
    ? dailyAbove === true &&
      (inputs.breadth as number) >= P.strongBullBreadth.value
    : true;
  const strongBearContext = market ? dailyAbove === false : true;

  if (bullStack && slope > 0 && strongBullContext) {
    return { regime: 'STRONG_BULL', reasons: ['bull_stack', 'slope_up'] };
  }
  if (close > emaSlow && emaMid > emaSlow) {
    return { regime: 'WEAK_BULL', reasons: ['above_ema_slow'] };
  }
  if (emaMid < emaSlow && close > emaMid && slope > 0) {
    return { regime: 'RECOVERY', reasons: ['reclaim_ema_mid', 'slope_up'] };
  }
  if (bearStack && slope < 0 && strongBearContext) {
    return { regime: 'STRONG_BEAR', reasons: ['bear_stack', 'slope_down'] };
  }
  if (close < emaSlow) {
    return { regime: 'WEAK_BEAR', reasons: ['below_ema_slow'] };
  }
  return { regime: 'RANGE', reasons: ['no_trend'] };
}

/** The daily EMA the market regime uses, at the last daily bar. */
function dailyEma(d1: TimeframeFeatures): number {
  return last(ema(d1.close, STRATEGY_PARAMS.dailyEmaPeriod.value));
}

/** Market regime from BTC 4H and 1D trend, breadth and volatility percentiles. */
export function marketRegime(inputs: RegimeInputs): RegimeResult {
  return classify(inputs, true);
}

/** Asset regime from the asset's own 4H trend and volatility. */
export function assetRegime(h4: TimeframeFeatures): RegimeResult {
  return classify({ h4 }, false);
}
