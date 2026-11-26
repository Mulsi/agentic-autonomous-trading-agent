import {
  anchoredVwap,
  at,
  last,
  percentileRankAt,
} from '../features/indicators.js';
import {
  bullishBosAt,
  higherLowHeld,
  knownSwings,
  rangeBoundsBefore,
} from '../features/structure.js';
import type { TimeframeFeatures } from '../features/timeframe.js';
import type { Regime } from '../regime/regime.js';
import { STRATEGY_PARAMS } from '../strategy/params.js';
import {
  FAMILY_GROUP,
  type Signal,
  type SignalFamily,
  type SignalGroup,
  type SignalTimeframe,
} from './types.js';

// The §6 catalogue and its registry. Pure (D13). Every signal reads only the
// bars handed in, which end at the last bar closed by t, so nothing looks
// ahead. The derivatives signals are registered but unavailable: they need
// S1b2/S1c2 data, and an unavailable signal never reaches the gate.

export const SIGNAL_VERSION = 'm2-1';

/** What one signal sees at time t. */
export interface SignalContext {
  readonly t: number;
  readonly symbol: string;
  readonly isReference: boolean;
  readonly m15: TimeframeFeatures;
  readonly h1: TimeframeFeatures;
  readonly h4: TimeframeFeatures;
  /** BTC 1H, aligned bar for bar with `h1`; undefined when BTC is unusable. */
  readonly btcH1?: TimeframeFeatures;
  /** Fraction of the universe above 1H EMA50; undefined when unknown. */
  readonly breadth?: number;
  readonly marketRegime: Regime;
}

export type SignalStatus = 'active' | 'inactive' | 'unavailable';

/** One row of the signal matrix. */
export interface SignalEvaluation {
  readonly name: string;
  readonly family: SignalFamily;
  readonly group: SignalGroup;
  readonly timeframe: SignalTimeframe;
  readonly status: SignalStatus;
  readonly signal?: Signal;
  readonly reason?: string;
}

export interface SignalDefinition {
  readonly name: string;
  readonly family: SignalFamily;
  readonly timeframe: SignalTimeframe;
  readonly evaluate: (ctx: SignalContext) => SignalEvaluation;
}

type Hit = { readonly index: number; readonly value: number | null };

function row(
  def: Pick<SignalDefinition, 'name' | 'family' | 'timeframe'>,
  status: SignalStatus,
  reason?: string,
  signal?: Signal,
): SignalEvaluation {
  return {
    name: def.name,
    family: def.family,
    group: FAMILY_GROUP[def.family],
    timeframe: def.timeframe,
    status,
    ...(reason === undefined ? {} : { reason }),
    ...(signal === undefined ? {} : { signal }),
  };
}

function active(
  def: Pick<SignalDefinition, 'name' | 'family' | 'timeframe'>,
  tf: TimeframeFeatures,
  hit: Hit,
  validityBars: number,
): SignalEvaluation {
  const bar = tf.bars[hit.index];
  if (bar === undefined) return row(def, 'inactive', 'no_bar');
  const signal: Signal = {
    name: def.name,
    family: def.family,
    group: FAMILY_GROUP[def.family],
    direction: 'bullish',
    strength: 1,
    value: hit.value,
    timeframe: def.timeframe,
    asOfMs: bar.closeMs,
    validUntilMs: bar.closeMs + validityBars * tf.intervalMs,
    version: SIGNAL_VERSION,
  };
  return row(def, 'active', undefined, signal);
}

/** A condition that holds at the last bar; valid until the next bar closes. */
function stateSignal(
  def: Omit<SignalDefinition, 'evaluate'>,
  pick: (ctx: SignalContext) => TimeframeFeatures,
  test: (ctx: SignalContext, tf: TimeframeFeatures) => number | null | false,
): SignalDefinition {
  return {
    ...def,
    evaluate: (ctx) => {
      const tf = pick(ctx);
      const value = test(ctx, tf);
      if (value === false) return row(def, 'inactive');
      return active(def, tf, { index: tf.bars.length - 1, value }, 1);
    },
  };
}

/** An event on some recent bar; valid for `validityBars` after that bar. */
function eventSignal(
  def: Omit<SignalDefinition, 'evaluate'>,
  pick: (ctx: SignalContext) => TimeframeFeatures,
  validityBars: () => number,
  test: (tf: TimeframeFeatures, i: number) => number | null | false,
): SignalDefinition {
  return {
    ...def,
    evaluate: (ctx) => {
      const tf = pick(ctx);
      const n = validityBars();
      const lastIndex = tf.bars.length - 1;
      for (let i = lastIndex; i > lastIndex - n && i > 0; i--) {
        const value = test(tf, i);
        if (value !== false) return active(def, tf, { index: i, value }, n);
      }
      return row(def, 'inactive');
    },
  };
}

function unavailable(
  name: string,
  timeframe: SignalTimeframe,
): SignalDefinition {
  const def = { name, family: 'derivatives' as const, timeframe };
  return {
    ...def,
    evaluate: () => row(def, 'unavailable', 'needs_derivatives_data'),
  };
}

const P = STRATEGY_PARAMS;
const m15 = (ctx: SignalContext): TimeframeFeatures => ctx.m15;
const h1 = (ctx: SignalContext): TimeframeFeatures => ctx.h1;
const h4 = (ctx: SignalContext): TimeframeFeatures => ctx.h4;
const valid15m = (): number => P.eventValidity15mBars.value;
const valid1h = (): number => P.eventValidity1hBars.value;

/** True when every value is a finite number. */
function finite(...values: number[]): boolean {
  return values.every(Number.isFinite);
}

/** §6 htf_uptrend: close > EMA200, EMA50 > EMA200, EMA50 slope > 0 (4H). */
export function htfUptrend(tf: TimeframeFeatures): number | false {
  const t = tf.bars.length - 1;
  const close = last(tf.close);
  const mid = last(tf.emaMid);
  const slow = last(tf.emaSlow);
  const slope = mid - at(tf.emaMid, t - P.emaSlopeBars.value);
  if (!finite(close, mid, slow, slope)) return false;
  return close > slow && mid > slow && slope > 0 ? close / slow - 1 : false;
}

const BEARISH_CONTEXT: ReadonlySet<Regime> = new Set<Regime>([
  'WEAK_BEAR',
  'STRONG_BEAR',
  'CRASH',
  'LIQUIDITY_STRESS',
  'UNKNOWN',
]);

export const SIGNAL_REGISTRY: readonly SignalDefinition[] = Object.freeze([
  stateSignal(
    { name: 'htf_uptrend', family: 'trend', timeframe: '4h' },
    h4,
    (_ctx, tf) => htfUptrend(tf),
  ),
  stateSignal(
    { name: 'ema_alignment', family: 'trend', timeframe: '1h' },
    h1,
    (_ctx, tf) => {
      const close = last(tf.close);
      const fast = last(tf.emaFast);
      const mid = last(tf.emaMid);
      if (!finite(close, fast, mid)) return false;
      return fast > mid && close > mid ? close / mid - 1 : false;
    },
  ),
  stateSignal(
    { name: 'higher_low_held', family: 'structure', timeframe: '1h' },
    h1,
    (_ctx, tf) => {
      const result = higherLowHeld(tf.bars, tf.swings);
      if (!result.held || !result.lastLow || !result.priorLow) return false;
      return result.lastLow.price / result.priorLow.price - 1;
    },
  ),
  eventSignal(
    { name: 'bullish_bos', family: 'structure', timeframe: '15m' },
    m15,
    valid15m,
    (tf, i) => bullishBosAt(tf.bars, tf.swings, i) ?? false,
  ),
  eventSignal(
    { name: 'momentum_resumption', family: 'momentum', timeframe: '15m' },
    m15,
    valid15m,
    (tf, i) => {
      const now = at(tf.rsi, i);
      const before = at(tf.rsi, i - 1);
      const hist = at(tf.macd.histogram, i);
      const histBefore = at(tf.macd.histogram, i - 1);
      if (!finite(now, before, hist, histBefore)) return false;
      const mid = P.rsiMidline.value;
      return before <= mid && now > mid && hist > histBefore ? now : false;
    },
  ),
  eventSignal(
    { name: 'rvol_demand', family: 'volume', timeframe: '15m' },
    m15,
    valid15m,
    (tf, i) => {
      const bar = tf.bars[i];
      const value = at(tf.rvol, i);
      if (bar === undefined || !finite(value)) return false;
      return value >= P.rvolThreshold.value && bar.close > bar.open
        ? value
        : false;
    },
  ),
  eventSignal(
    {
      name: 'vol_expansion_from_compression',
      family: 'volatility',
      timeframe: '1h',
    },
    h1,
    valid1h,
    (tf, i) => {
      const lookback = P.bbPercentileLookback.value;
      const rank = percentileRankAt(tf.bbWidth, i, lookback);
      const rankBefore = percentileRankAt(tf.bbWidth, i - 1, lookback);
      const middle = at(tf.bbMiddle, i);
      if (!finite(rank, rankBefore, middle)) return false;
      const zone = P.bbLowPercentile.value;
      // Expansion on the bullish side: the close is above the band middle.
      return rankBefore <= zone && rank > zone && at(tf.close, i) > middle
        ? rank
        : false;
    },
  ),
  eventSignal(
    { name: 'range_break', family: 'breakout', timeframe: '1h' },
    h1,
    valid1h,
    (tf, i) => {
      const range = rangeBoundsBefore(tf.bars, i, P.rangeBars.value);
      const volume = at(tf.rvol, i);
      if (range === undefined || !finite(volume)) return false;
      return at(tf.close, i) > range.high && volume >= P.rvolThreshold.value
        ? range.high
        : false;
    },
  ),
  stateSignal(
    { name: 'vwap_reclaim', family: 'vwap_profile', timeframe: '15m' },
    m15,
    (_ctx, tf) => vwapReclaim(tf),
  ),
  stateSignal(
    { name: 'rs_vs_btc', family: 'relative_strength', timeframe: '1h' },
    h1,
    (ctx, tf) => {
      const btc = ctx.btcH1;
      if (ctx.isReference || btc === undefined) return false;
      if (btc.bars.length !== tf.bars.length) return false;
      const t = tf.bars.length - 1;
      const back = t - P.rsRisingBars.value;
      if (btc.bars[t]?.closeMs !== tf.bars[t]?.closeMs) return false;
      const rs = at(tf.roc, t) - at(btc.roc, t);
      const rsBefore = at(tf.roc, back) - at(btc.roc, back);
      if (!finite(rs, rsBefore)) return false;
      return rs > 0 && rs > rsBefore ? rs : false;
    },
  ),
  stateSignal(
    { name: 'taker_buy_pressure', family: 'order_flow', timeframe: '15m' },
    m15,
    (_ctx, tf) => takerBuyPressure(tf),
  ),
  unavailable('funding_not_crowded', '8h'),
  unavailable('oi_confirms_price', '1h'),
  unavailable('basis_healthy', '1h'),
  stateSignal(
    { name: 'breadth_supportive', family: 'breadth', timeframe: '1h' },
    h1,
    (ctx) => {
      const breadth = ctx.breadth;
      if (breadth === undefined || !finite(breadth)) return false;
      return breadth >= P.breadthMinFraction.value &&
        !BEARISH_CONTEXT.has(ctx.marketRegime)
        ? breadth
        : false;
    },
  ),
]);

/**
 * §6 vwap_reclaim: VWAP anchored at the latest known swing low; a recent bar
 * closed back above it from at-or-below, and every close since holds above.
 */
function vwapReclaim(tf: TimeframeFeatures): number | false {
  const t = tf.bars.length - 1;
  const lows = knownSwings(tf.swings, 'low', t);
  const anchor = lows[lows.length - 1];
  if (anchor === undefined) return false;
  const vwap = anchoredVwap(tf.bars, anchor.index);
  const hold = P.vwapHoldBars.value;
  const earliest = Math.max(anchor.index + 1, t - hold - valid15m() + 1);
  for (let j = t - hold + 1; j >= earliest; j--) {
    const reclaimed =
      at(tf.close, j - 1) <= at(vwap, j - 1) && at(tf.close, j) > at(vwap, j);
    if (!reclaimed) continue;
    for (let k = j; k <= t; k++) {
      if (!(at(tf.close, k) > at(vwap, k))) return false;
    }
    return last(vwap);
  }
  return false;
}

/** §6 taker_buy_pressure: taker-buy ratio high and CVD-proxy slope > 0. */
function takerBuyPressure(tf: TimeframeFeatures): number | false {
  const t = tf.bars.length - 1;
  let taker = 0;
  let volume = 0;
  for (let i = t - P.takerWindowBars.value + 1; i <= t; i++) {
    const bar = tf.bars[i];
    if (bar === undefined) return false;
    taker += bar.takerBuyBaseVolume;
    volume += bar.volume;
  }
  if (!(volume > 0)) return false;
  const ratio = taker / volume;
  // CVD proxy: cumulative 2 * taker_buy - volume; its slope over n bars is
  // the sum of the per-bar deltas.
  let slope = 0;
  for (let i = t - P.cvdSlopeBars.value + 1; i <= t; i++) {
    const bar = tf.bars[i];
    if (bar === undefined) return false;
    slope += 2 * bar.takerBuyBaseVolume - bar.volume;
  }
  return ratio >= P.takerBuyRatioMin.value && slope > 0 ? ratio : false;
}

/** Evaluates every registered signal: the signal matrix. */
export function evaluateSignals(ctx: SignalContext): SignalEvaluation[] {
  return SIGNAL_REGISTRY.map((def) => def.evaluate(ctx));
}

/** The active signals of a matrix, ready for the gate. */
export function activeSignals(matrix: readonly SignalEvaluation[]): Signal[] {
  return matrix.flatMap((evaluation) =>
    evaluation.signal === undefined ? [] : [evaluation.signal],
  );
}
