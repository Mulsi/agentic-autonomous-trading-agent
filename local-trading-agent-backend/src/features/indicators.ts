import type { Bar } from './bars.js';

// S2a indicators over numeric series (D2: numbers are allowed for indicator
// math on validated prices). Pure (D13). Each output has the input's length;
// index i uses only inputs 0..i, so nothing looks ahead. NaN marks warm-up and
// any value that is undefined (for example a zero denominator).
//
// Built for the §6 catalogue and the S3 regime. ADX is not built: no §6
// signal and no regime rule here uses it.

export type Series = readonly number[];

/** series[i], or NaN when i is out of range. */
export function at(series: Series, index: number): number {
  return index >= 0 && index < series.length
    ? (series[index] as number)
    : Number.NaN;
}

export function last(series: Series): number {
  return at(series, series.length - 1);
}

/** Simple moving average. A NaN input restarts the warm-up. */
export function sma(values: Series, period: number): number[] {
  const out = new Array<number>(values.length).fill(Number.NaN);
  let sum = 0;
  let run = 0;
  for (let i = 0; i < values.length; i++) {
    const value = values[i] as number;
    if (!Number.isFinite(value)) {
      sum = 0;
      run = 0;
      continue;
    }
    sum += value;
    run++;
    if (run > period) {
      sum -= values[i - period] as number;
      run = period;
    }
    if (run === period) out[i] = sum / period;
  }
  return out;
}

/**
 * Smoothing seeded with the SMA of the first `period` finite values, then
 * prev + alpha * (x - prev). A NaN input after the seed restarts the warm-up.
 */
function smoothed(values: Series, period: number, alpha: number): number[] {
  const out = new Array<number>(values.length).fill(Number.NaN);
  let prev = Number.NaN;
  let seedSum = 0;
  let seedCount = 0;
  for (let i = 0; i < values.length; i++) {
    const value = values[i] as number;
    if (!Number.isFinite(value)) {
      prev = Number.NaN;
      seedSum = 0;
      seedCount = 0;
      continue;
    }
    if (Number.isFinite(prev)) {
      prev = prev + alpha * (value - prev);
      out[i] = prev;
      continue;
    }
    seedSum += value;
    seedCount++;
    if (seedCount === period) {
      prev = seedSum / period;
      out[i] = prev;
    }
  }
  return out;
}

export function ema(values: Series, period: number): number[] {
  return smoothed(values, period, 2 / (period + 1));
}

/** Wilder's moving average (RMA). */
export function wilder(values: Series, period: number): number[] {
  return smoothed(values, period, 1 / period);
}

export function closes(bars: readonly Bar[]): number[] {
  return bars.map((bar) => bar.close);
}

export function volumes(bars: readonly Bar[]): number[] {
  return bars.map((bar) => bar.volume);
}

export function trueRange(bars: readonly Bar[]): number[] {
  return bars.map((bar, i) => {
    const prev = bars[i - 1];
    if (prev === undefined) return bar.high - bar.low;
    return Math.max(
      bar.high - bar.low,
      Math.abs(bar.high - prev.close),
      Math.abs(bar.low - prev.close),
    );
  });
}

/** ATR with Wilder smoothing. */
export function atr(bars: readonly Bar[], period: number): number[] {
  return wilder(trueRange(bars), period);
}

/** Wilder RSI in [0, 100]. */
export function rsi(values: Series, period: number): number[] {
  const gains = values.map((value, i) =>
    i === 0 ? Number.NaN : Math.max(value - (values[i - 1] as number), 0),
  );
  const losses = values.map((value, i) =>
    i === 0 ? Number.NaN : Math.max((values[i - 1] as number) - value, 0),
  );
  const avgGain = wilder(gains, period);
  const avgLoss = wilder(losses, period);
  return avgGain.map((gain, i) => {
    const loss = avgLoss[i] as number;
    if (!Number.isFinite(gain) || !Number.isFinite(loss)) return Number.NaN;
    if (loss === 0) return gain === 0 ? 50 : 100;
    return 100 - 100 / (1 + gain / loss);
  });
}

export interface Macd {
  readonly line: number[];
  readonly signal: number[];
  readonly histogram: number[];
}

export function macd(
  values: Series,
  fast: number,
  slow: number,
  signalPeriod: number,
): Macd {
  const fastEma = ema(values, fast);
  const slowEma = ema(values, slow);
  const line = fastEma.map((f, i) => f - (slowEma[i] as number));
  const signal = ema(line, signalPeriod);
  const histogram = line.map((l, i) => l - (signal[i] as number));
  return { line, signal, histogram };
}

/** Rate of change: v[i] / v[i - n] - 1. */
export function roc(values: Series, n: number): number[] {
  return values.map((value, i) => {
    const base = at(values, i - n);
    return base > 0 ? value / base - 1 : Number.NaN;
  });
}

/** Population standard deviation over a trailing window. */
export function rollingStdDev(values: Series, period: number): number[] {
  const mean = sma(values, period);
  return values.map((_, i) => {
    const m = mean[i] as number;
    if (!Number.isFinite(m)) return Number.NaN;
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const d = (values[j] as number) - m;
      sum += d * d;
    }
    return Math.sqrt(sum / period);
  });
}

/** Bollinger band width: (upper - lower) / middle = 2k * sd / mean. */
export function bollingerWidth(
  values: Series,
  period: number,
  k: number,
): number[] {
  const mean = sma(values, period);
  const sd = rollingStdDev(values, period);
  return mean.map((m, i) =>
    m > 0 ? (2 * k * (sd[i] as number)) / m : Number.NaN,
  );
}

/** Relative volume: v[i] / mean of the previous `lookback` volumes. */
export function rvol(values: Series, lookback: number): number[] {
  const mean = sma(values, lookback);
  return values.map((value, i) => {
    const base = at(mean, i - 1);
    return base > 0 ? value / base : Number.NaN;
  });
}

function typicalPrice(bar: Bar): number {
  return (bar.high + bar.low + bar.close) / 3;
}

/** VWAP that resets at each UTC day boundary. */
export function sessionVwap(bars: readonly Bar[]): number[] {
  const day = 24 * 60 * 60 * 1000;
  let session = Number.NaN;
  let pv = 0;
  let vol = 0;
  return bars.map((bar) => {
    const start = bar.openTimeMs - (bar.openTimeMs % day);
    if (start !== session) {
      session = start;
      pv = 0;
      vol = 0;
    }
    pv += typicalPrice(bar) * bar.volume;
    vol += bar.volume;
    return vol > 0 ? pv / vol : Number.NaN;
  });
}

/** VWAP anchored at `anchor` (inclusive); NaN before it. */
export function anchoredVwap(bars: readonly Bar[], anchor: number): number[] {
  let pv = 0;
  let vol = 0;
  return bars.map((bar, i) => {
    if (i < anchor) return Number.NaN;
    pv += typicalPrice(bar) * bar.volume;
    vol += bar.volume;
    return vol > 0 ? pv / vol : Number.NaN;
  });
}

/**
 * Fraction of the `lookback` finite values before index i that are strictly
 * below series[i]. NaN when the window is not full.
 */
export function percentileRankAt(
  series: Series,
  index: number,
  lookback: number,
): number {
  const value = at(series, index);
  if (!Number.isFinite(value) || index - lookback < 0) return Number.NaN;
  let below = 0;
  for (let j = index - lookback; j < index; j++) {
    const other = series[j] as number;
    if (!Number.isFinite(other)) return Number.NaN;
    if (other < value) below++;
  }
  return below / lookback;
}

/** Standard deviation of log returns over a trailing window. */
export function realizedVol(values: Series, period: number): number[] {
  const returns = values.map((value, i) => {
    const prev = at(values, i - 1);
    return prev > 0 && value > 0 ? Math.log(value / prev) : Number.NaN;
  });
  return rollingStdDev(returns, period);
}
