import type { SnapshotTimeframe } from '../claude/snapshot.js';
import { localDate } from '../claude/window.js';
import { aggregateBars, candleCloseMs, toBar } from '../features/bars.js';
import {
  computeTimeframeFeatures,
  type TimeframeFeatures,
} from '../features/timeframe.js';
import { INTERVAL_MS, type Candle } from '../market-data/normalizer.js';
import { localMinutes } from '../shared/nightly-window.js';
import type { SymbolCandles } from '../strategy/evaluate.js';
import { STRATEGY_PARAMS } from '../strategy/params.js';

// Pure helpers for the run loop (M6, D13): no clock, no I/O.

export const BAR_MS = INTERVAL_MS['15m'];
const DAY_MS = 24 * 60 * 60 * 1000;

/** The daily report is written at 08:05 in this zone (D14's zone). */
export const REPORT_TIME_ZONE = 'Europe/Ljubljana';
export const REPORT_LOCAL_MINUTES = 8 * 60 + 5;

/**
 * The next 15m close whose tick (close + closeDelayMs) is still ahead of
 * `nowMs`. The loop wakes at the returned close plus the delay.
 */
export function nextBarCloseMs(nowMs: number, closeDelayMs: number): number {
  return Math.floor((nowMs - closeDelayMs) / BAR_MS) * BAR_MS + BAR_MS;
}

/** The UTC calendar date of an instant, YYYY-MM-DD. */
export function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** [00:00, 24:00) UTC of a YYYY-MM-DD date. Throws on anything else. */
export function utcDayRange(date: string): { fromMs: number; toMs: number } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new RangeError('date must be YYYY-MM-DD');
  }
  const fromMs = Date.parse(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(fromMs) || utcDate(fromMs) !== date) {
    throw new RangeError('date must be a real calendar date');
  }
  return { fromMs, toMs: fromMs + DAY_MS };
}

/**
 * At or after 08:05 local, the report for the UTC day that ended before it
 * is due, once per local date. Returns that local date and the report date.
 */
export function dueDailyReport(
  nowMs: number,
): { localDate: string; reportDate: string } | undefined {
  if (localMinutes(nowMs, REPORT_TIME_ZONE) < REPORT_LOCAL_MINUTES) {
    return undefined;
  }
  return {
    localDate: localDate(nowMs, REPORT_TIME_ZONE),
    reportDate: utcDate(nowMs - DAY_MS),
  };
}

/** The slots behind every feature at t: the last closed 15m and 1h bars. */
export function supportSlots(
  t: number,
): { timeframe: '15m' | '1h'; openTimeMs: number }[] {
  return (['15m', '1h'] as const).map((timeframe) => {
    const step = INTERVAL_MS[timeframe];
    return { timeframe, openTimeMs: t - (t % step) - step };
  });
}

/** The newest stored 15m bars a position has not been shown yet. */
export function barsToFeed(
  bars: readonly Candle[],
  t: number,
  lastFedOpenMs: number | undefined,
): Candle[] {
  const closed = bars.filter((bar) => candleCloseMs(bar) <= t);
  if (lastFedOpenMs === undefined) return closed.slice(-1);
  return closed.filter((bar) => bar.openTimeMs > lastFedOpenMs);
}

/** The features evaluateAt saw at t, for the snapshot (closed bars <= t). */
export function featuresAt(
  candles: SymbolCandles | undefined,
  t: number,
): Partial<Record<SnapshotTimeframe, TimeframeFeatures>> {
  if (candles === undefined) return {};
  const P = STRATEGY_PARAMS;
  const m15 = candles['15m']
    .filter((c) => candleCloseMs(c) <= t)
    .slice(-P.history15mBars.value);
  const h1 = candles['1h']
    .filter((c) => candleCloseMs(c) <= t)
    .slice(-P.history1hBars.value);
  const out: Partial<Record<SnapshotTimeframe, TimeframeFeatures>> = {};
  if (m15.length > 0) {
    out['15m'] = computeTimeframeFeatures(m15.map(toBar), INTERVAL_MS['15m']);
  }
  if (h1.length > 0) {
    const bars1h = h1.map(toBar);
    out['1h'] = computeTimeframeFeatures(bars1h, INTERVAL_MS['1h']);
    out['4h'] = computeTimeframeFeatures(
      aggregateBars(bars1h, INTERVAL_MS['1h'], INTERVAL_MS['4h']),
      INTERVAL_MS['4h'],
    );
  }
  return out;
}
