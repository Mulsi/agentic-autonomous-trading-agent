import type { Bar } from './bars.js';

// S2b minimal market structure. Pure (D13). A swing at bar i is confirmed
// only at bar i + right, and every query at bar t uses only swings confirmed
// by t, so nothing looks ahead.

export interface SwingPoint {
  readonly kind: 'high' | 'low';
  readonly index: number;
  readonly price: number;
  /** The first bar at which this swing is known. */
  readonly confirmedIndex: number;
}

/**
 * Pivot swings: a swing high is above the `left` previous highs and at least
 * the `right` following highs (lows mirror it). Ordered by index.
 */
export function swingPoints(
  bars: readonly Bar[],
  left: number,
  right: number,
): SwingPoint[] {
  const out: SwingPoint[] = [];
  for (let i = left; i + right < bars.length; i++) {
    const bar = bars[i] as Bar;
    let isHigh = true;
    let isLow = true;
    for (let j = i - left; j <= i + right && (isHigh || isLow); j++) {
      if (j === i) continue;
      const other = bars[j] as Bar;
      if (j < i ? other.high >= bar.high : other.high > bar.high)
        isHigh = false;
      if (j < i ? other.low <= bar.low : other.low < bar.low) isLow = false;
    }
    if (isHigh) {
      out.push({
        kind: 'high',
        index: i,
        price: bar.high,
        confirmedIndex: i + right,
      });
    }
    if (isLow) {
      out.push({
        kind: 'low',
        index: i,
        price: bar.low,
        confirmedIndex: i + right,
      });
    }
  }
  return out;
}

/** Swings of one kind known at bar `asOf`, oldest first. */
export function knownSwings(
  swings: readonly SwingPoint[],
  kind: SwingPoint['kind'],
  asOf: number,
): SwingPoint[] {
  return swings.filter((s) => s.kind === kind && s.confirmedIndex <= asOf);
}

export interface HigherLowHeld {
  readonly held: boolean;
  readonly lastLow?: SwingPoint;
  readonly priorLow?: SwingPoint;
}

/**
 * §6 higher_low_held at the last bar: the latest swing low is above the one
 * before it, and no bar since has traded below it.
 */
export function higherLowHeld(
  bars: readonly Bar[],
  swings: readonly SwingPoint[],
): HigherLowHeld {
  const t = bars.length - 1;
  const lows = knownSwings(swings, 'low', t);
  const lastLow = lows[lows.length - 1];
  const priorLow = lows[lows.length - 2];
  if (lastLow === undefined || priorLow === undefined) return { held: false };
  let held = lastLow.price > priorLow.price;
  for (let i = lastLow.index + 1; i <= t && held; i++) {
    if ((bars[i] as Bar).low < lastLow.price) held = false;
  }
  return { held, lastLow, priorLow };
}

/**
 * §6 bullish_bos at bar i: using swings known at i - 1, the last swing high is
 * a lower high, a higher low formed after it, and bar i closes above that
 * lower high while bar i - 1 did not. Returns the broken level, or undefined.
 */
export function bullishBosAt(
  bars: readonly Bar[],
  swings: readonly SwingPoint[],
  i: number,
): number | undefined {
  const bar = bars[i];
  const prev = bars[i - 1];
  if (bar === undefined || prev === undefined) return undefined;
  const highs = knownSwings(swings, 'high', i - 1);
  const lows = knownSwings(swings, 'low', i - 1);
  const lowerHigh = highs[highs.length - 1];
  const priorHigh = highs[highs.length - 2];
  const higherLow = lows[lows.length - 1];
  const priorLow = lows[lows.length - 2];
  if (!lowerHigh || !priorHigh || !higherLow || !priorLow) return undefined;
  if (lowerHigh.price >= priorHigh.price) return undefined;
  if (higherLow.index <= lowerHigh.index) return undefined;
  if (higherLow.price <= priorLow.price) return undefined;
  if (bar.close > lowerHigh.price && prev.close <= lowerHigh.price) {
    return lowerHigh.price;
  }
  return undefined;
}

export interface RangeBounds {
  readonly high: number;
  readonly low: number;
}

/** High and low of the `n` bars before bar i (bar i excluded). */
export function rangeBoundsBefore(
  bars: readonly Bar[],
  i: number,
  n: number,
): RangeBounds | undefined {
  if (i - n < 0 || i >= bars.length) return undefined;
  let high = Number.NEGATIVE_INFINITY;
  let low = Number.POSITIVE_INFINITY;
  for (let j = i - n; j < i; j++) {
    const bar = bars[j] as Bar;
    high = Math.max(high, bar.high);
    low = Math.min(low, bar.low);
  }
  return { high, low };
}
