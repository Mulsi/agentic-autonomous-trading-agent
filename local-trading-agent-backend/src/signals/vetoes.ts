import { at } from '../features/indicators.js';
import { knownSwings } from '../features/structure.js';
import type { TimeframeFeatures } from '../features/timeframe.js';
import { STRATEGY_PARAMS } from '../strategy/params.js';

// §6 veto flags. Not signals: a raised veto blocks the candidate whatever the
// gate says. Pure (D13).
//
// Only bearish_divergence_1h can be computed from klines. The others need
// derivatives or order-book data and report `unavailable`, which does not
// block; spread is checked again by the risk engine (§8 max_spread_bps).

export type VetoStatus = 'raised' | 'clear' | 'unavailable';

export interface VetoResult {
  readonly name:
    | 'funding_extreme'
    | 'oi_spike_flat_price'
    | 'bearish_divergence_1h'
    | 'spread_too_wide';
  readonly status: VetoStatus;
  readonly reason?: string;
}

/**
 * Price made a higher swing high while RSI at that high was lower than at the
 * previous swing high, and the newer high is recent.
 */
export function bearishDivergence(h1: TimeframeFeatures): VetoStatus {
  const t = h1.bars.length - 1;
  const highs = knownSwings(h1.swings, 'high', t);
  const newer = highs[highs.length - 1];
  const older = highs[highs.length - 2];
  if (newer === undefined || older === undefined) return 'clear';
  if (t - newer.index > STRATEGY_PARAMS.divergenceMaxAgeBars.value) {
    return 'clear';
  }
  const rsiNewer = at(h1.rsi, newer.index);
  const rsiOlder = at(h1.rsi, older.index);
  if (!Number.isFinite(rsiNewer) || !Number.isFinite(rsiOlder)) return 'clear';
  return newer.price > older.price && rsiNewer < rsiOlder ? 'raised' : 'clear';
}

export function evaluateVetoes(h1: TimeframeFeatures): VetoResult[] {
  return [
    {
      name: 'funding_extreme',
      status: 'unavailable',
      reason: 'needs_derivatives_data',
    },
    {
      name: 'oi_spike_flat_price',
      status: 'unavailable',
      reason: 'needs_derivatives_data',
    },
    { name: 'bearish_divergence_1h', status: bearishDivergence(h1) },
    {
      name: 'spread_too_wide',
      status: 'unavailable',
      reason: 'needs_book_data',
    },
  ];
}
