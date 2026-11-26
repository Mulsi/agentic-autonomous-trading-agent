import { INTERVAL_MS, type Candle } from '../market-data/normalizer.js';

// Numeric views of validated candles, for indicator math only (D2 allows JS
// numbers for indicator math on validated prices). Money stays Decimal in the
// Candle; geometry (entry, stop, targets) reads it from there. Pure (D13).

/** One bar as plain numbers. `closeMs` is the exclusive end of the bar. */
export interface Bar {
  readonly openTimeMs: number;
  readonly closeMs: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly quoteVolume: number;
  readonly takerBuyBaseVolume: number;
}

/** The exclusive end of a candle: the instant it closes. */
export function candleCloseMs(candle: Candle): number {
  return candle.openTimeMs + INTERVAL_MS[candle.interval];
}

// Candles are immutable, so their numeric view is computed once. This keeps a
// replay that calls evaluateAt bar after bar over the same arrays cheap.
const barCache = new WeakMap<Candle, Bar>();

export function toBar(candle: Candle): Bar {
  const cached = barCache.get(candle);
  if (cached !== undefined) return cached;
  const bar: Bar = Object.freeze({
    openTimeMs: candle.openTimeMs,
    closeMs: candleCloseMs(candle),
    open: candle.open.toNumber(),
    high: candle.high.toNumber(),
    low: candle.low.toNumber(),
    close: candle.close.toNumber(),
    volume: candle.volume.toNumber(),
    quoteVolume: candle.quoteVolume.toNumber(),
    takerBuyBaseVolume: candle.takerBuyBaseVolume.toNumber(),
  });
  barCache.set(candle, bar);
  return bar;
}

/**
 * Aggregates contiguous bars into bars of `periodMs`, aligned to UTC epoch
 * multiples (Binance 4h and 1d bars align the same way). Only complete groups
 * are emitted: a group missing any constituent bar is dropped, never filled.
 */
export function aggregateBars(
  bars: readonly Bar[],
  sourceMs: number,
  periodMs: number,
): Bar[] {
  const perGroup = periodMs / sourceMs;
  const out: Bar[] = [];
  let group: Bar[] = [];
  const flush = (): void => {
    const first = group[0];
    const last = group[group.length - 1];
    if (
      group.length === perGroup &&
      first &&
      last &&
      first.openTimeMs % periodMs === 0 &&
      last.openTimeMs === first.openTimeMs + periodMs - sourceMs
    ) {
      out.push({
        openTimeMs: first.openTimeMs,
        closeMs: first.openTimeMs + periodMs,
        open: first.open,
        high: Math.max(...group.map((b) => b.high)),
        low: Math.min(...group.map((b) => b.low)),
        close: last.close,
        volume: group.reduce((sum, b) => sum + b.volume, 0),
        quoteVolume: group.reduce((sum, b) => sum + b.quoteVolume, 0),
        takerBuyBaseVolume: group.reduce(
          (sum, b) => sum + b.takerBuyBaseVolume,
          0,
        ),
      });
    }
    group = [];
  };
  for (const bar of bars) {
    const start = bar.openTimeMs - (bar.openTimeMs % periodMs);
    const current = group[0];
    if (
      current &&
      current.openTimeMs - (current.openTimeMs % periodMs) !== start
    ) {
      flush();
    }
    group.push(bar);
  }
  flush();
  return out;
}
