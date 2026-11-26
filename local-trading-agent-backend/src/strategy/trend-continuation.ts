import type { Bar } from '../features/bars.js';
import { at, last } from '../features/indicators.js';
import { knownSwings } from '../features/structure.js';
import type { TimeframeFeatures } from '../features/timeframe.js';
import { INTERVAL_MS, type Candle } from '../market-data/normalizer.js';
import type { Regime } from '../regime/regime.js';
import { htfUptrend } from '../signals/catalogue.js';
import { Decimal } from '../shared/decimal.js';
import { STRATEGY_PARAMS, type StrategyParams } from './params.js';

// §5 S5 trend_continuation: pullback-and-resume inside an established
// higher-timeframe uptrend. Setup and geometry only; no EV (M3). Pure (D13).

export const STRATEGY_NAME = 'trend_continuation';
export const STRATEGY_VERSION = 'trend_continuation-m2-2';

/** §5 S5 allowed regimes. Both the market and the asset must be in this set. */
export const ALLOWED_REGIMES: ReadonlySet<Regime> = new Set<Regime>([
  'STRONG_BULL',
  'WEAK_BULL',
  'RECOVERY',
]);

export type SetupFailure =
  'no_htf_uptrend' | 'no_pullback' | 'below_ema_mid' | 'no_resumption';

export interface SetupResult {
  readonly present: boolean;
  readonly failures: readonly SetupFailure[];
}

/**
 * 4H uptrend, a 1H pullback to EMA20, EMA50 or session VWAP within the
 * lookback with the 1H close still above EMA50, and a 15M resumption close
 * above the highs of the previous bars.
 */
export function trendContinuationSetup(
  m15: TimeframeFeatures,
  h1: TimeframeFeatures,
  h4: TimeframeFeatures,
  P: StrategyParams = STRATEGY_PARAMS,
): SetupResult {
  const failures: SetupFailure[] = [];

  if (htfUptrend(h4) === false) failures.push('no_htf_uptrend');

  const t1 = h1.bars.length - 1;
  let touched = false;
  for (let j = t1; j > t1 - P.pullbackLookback1hBars.value && j >= 0; j--) {
    const low = (h1.bars[j] as Bar).low;
    const tolerance = P.pullbackTouchAtr.value * at(h1.atr, j);
    if (!Number.isFinite(tolerance)) continue;
    for (const level of [at(h1.emaFast, j), at(h1.emaMid, j), at(h1.vwap, j)]) {
      if (Number.isFinite(level) && low <= level + tolerance) touched = true;
    }
  }
  if (!touched) failures.push('no_pullback');
  const mid = last(h1.emaMid);
  if (!(Number.isFinite(mid) && last(h1.close) > mid)) {
    failures.push('below_ema_mid');
  }

  const t15 = m15.bars.length - 1;
  const n = P.resumption15mBars.value;
  let priorHigh = Number.NEGATIVE_INFINITY;
  for (let j = t15 - n; j < t15; j++) {
    const bar = m15.bars[j];
    if (bar === undefined) {
      priorHigh = Number.NaN;
      break;
    }
    priorHigh = Math.max(priorHigh, bar.high);
  }
  if (!(last(m15.close) > priorHigh)) failures.push('no_resumption');

  return { present: failures.length === 0, failures };
}

export interface TradeGeometry {
  readonly entryReference: Decimal;
  /** The structural low the stop is placed under. */
  readonly swingLow: Decimal;
  readonly atr1h: Decimal;
  readonly stop: Decimal;
  /** Which §8 ATR bound, if any, moved the stop off the structure. */
  readonly stopBound: 'none' | 'min_atr' | 'max_atr';
  readonly riskPerUnit: Decimal;
  readonly tp1: Decimal;
  readonly tp2: Decimal;
  readonly tp2AdjustedToStructure: boolean;
  readonly trailAfterTp1AtrMultiple: Decimal;
  readonly timeStopMs: number;
}

/**
 * §5 S5 and §8 geometry. Entry reference is the last closed 15M close. The
 * stop sits below the pullback's 1H low, bounded to [stop_atr_min,
 * stop_atr_max] x ATR(1H). TP1 and TP2 are R multiples; TP2 moves down to a
 * known 1H swing high between TP1 and TP2 (resistance). Prices are not yet
 * rounded to tick size; the risk engine and broker own that (M4).
 */
export function trendContinuationGeometry(
  candles15m: readonly Candle[],
  candles1h: readonly Candle[],
  h1: TimeframeFeatures,
  P: StrategyParams = STRATEGY_PARAMS,
): TradeGeometry | undefined {
  const lastCandle = candles15m[candles15m.length - 1];
  const atrNumber = last(h1.atr);
  if (lastCandle === undefined || !(atrNumber > 0)) return undefined;

  const entry = lastCandle.close;
  const atr1h = new Decimal(atrNumber);
  const window = candles1h.slice(-P.pullbackLookback1hBars.value);
  if (window.length === 0) return undefined;
  const swingLow = Decimal.min(...window.map((candle) => candle.low));

  const structural = entry
    .minus(swingLow)
    .plus(atr1h.times(P.stopBufferAtr.value));
  const minDistance = atr1h.times(P.stopAtrMin.value);
  const maxDistance = atr1h.times(P.stopAtrMax.value);
  let distance = structural;
  let stopBound: TradeGeometry['stopBound'] = 'none';
  if (distance.lessThan(minDistance)) {
    distance = minDistance;
    stopBound = 'min_atr';
  } else if (distance.greaterThan(maxDistance)) {
    distance = maxDistance;
    stopBound = 'max_atr';
  }
  const stop = entry.minus(distance);
  if (!stop.greaterThan(0)) return undefined;

  const tp1 = entry.plus(distance.times(P.tp1R.value));
  let tp2 = entry.plus(distance.times(P.tp2R.value));
  let tp2AdjustedToStructure = false;
  const t1 = h1.bars.length - 1;
  const resistance = knownSwings(h1.swings, 'high', t1)
    .map((swing) => candles1h[swing.index]?.high)
    .filter(
      (high): high is Decimal =>
        high !== undefined && high.greaterThan(tp1) && high.lessThan(tp2),
    );
  if (resistance.length > 0) {
    tp2 = Decimal.min(...resistance);
    tp2AdjustedToStructure = true;
  }

  return {
    entryReference: entry,
    swingLow,
    atr1h,
    stop,
    stopBound,
    riskPerUnit: distance,
    tp1,
    tp2,
    tp2AdjustedToStructure,
    trailAfterTp1AtrMultiple: new Decimal(P.trailAtrMultiple.value),
    timeStopMs: P.timeStop15mBars.value * INTERVAL_MS['15m'],
  };
}
