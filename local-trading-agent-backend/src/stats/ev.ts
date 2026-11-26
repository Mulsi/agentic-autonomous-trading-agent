import type { Regime } from '../regime/regime.js';
import { Decimal } from '../shared/decimal.js';
import type { Param } from '../strategy/params.js';
import type { TradeGeometry } from '../strategy/trend-continuation.js';
import {
  PAPER_COSTS,
  roundTripFraction,
  type CostModel,
} from './fill-model.js';

// EV by code (D6, §5 S6, M3). EV comes only from the D14-filtered train
// stats for the strategy version and the exact (market regime, asset regime)
// bucket. A missing bucket, a bucket below stats_min_samples, an UNKNOWN
// regime, a cost model other than the one the stats were made with, or bad
// geometry gives UNKNOWN, which the risk engine rejects. Pure: the caller
// loads the stats rows and passes them in.

const statsMinSamples: Param<number> = Object.freeze({
  value: 30,
  provisional: true,
  source: 'plan',
});

export const EV_PARAMS = Object.freeze({
  /** §8 entry.stats_min_samples. */
  statsMinSamples,
});

/** The fields of a strategy_stats row EV reads. */
export interface EvStatsRow {
  readonly strategyVersion: string;
  readonly split: string;
  readonly windowFilter: string;
  readonly marketRegime: string;
  readonly assetRegime: string;
  readonly n: number;
  /** Mean gross R per trade: before fees, slippage and spread. */
  readonly expectancyGrossR: Decimal;
  /** Mean net R per trade over the bucket's own trades. */
  readonly expectancyR: Decimal;
  readonly costModelVersion: string;
}

export type EvUnknownReason =
  | 'unknown_regime'
  | 'no_bucket'
  | 'thin_bucket'
  | 'cost_model_mismatch'
  | 'bad_geometry';

export type EvResult =
  | {
      readonly status: 'UNKNOWN';
      readonly reason: EvUnknownReason;
      readonly n: number;
    }
  | {
      readonly status: 'KNOWN';
      /** Net EV per trade in R, for this geometry's cost share. */
      readonly evR: Decimal;
      /** Net EV in quote currency for `quantity` units. */
      readonly evQuote: Decimal;
      readonly n: number;
      /** For trade_intents.ev_source (§7). */
      readonly source: string;
      readonly provisional: true;
    };

export type EvGeometry = Pick<TradeGeometry, 'entryReference' | 'riskPerUnit'>;

/**
 * EV for a setup: the bucket's gross expectancy in R minus this geometry's
 * round-trip costs in R (fees, slippage and spread on the entry price, over
 * the stop distance), so a tight stop pays a larger cost share. In quote:
 * evR x riskPerUnit x quantity.
 */
export function evFor(
  stats: readonly EvStatsRow[],
  strategyVersion: string,
  marketRegime: Regime,
  assetRegime: Regime,
  geometry: EvGeometry,
  quantity: Decimal = new Decimal(1),
  costs: CostModel = PAPER_COSTS,
): EvResult {
  if (marketRegime === 'UNKNOWN' || assetRegime === 'UNKNOWN') {
    return { status: 'UNKNOWN', reason: 'unknown_regime', n: 0 };
  }
  const row = stats.find(
    (r) =>
      r.strategyVersion === strategyVersion &&
      r.split === 'train' &&
      r.windowFilter === 'd14' &&
      r.marketRegime === marketRegime &&
      r.assetRegime === assetRegime,
  );
  if (row === undefined) {
    return { status: 'UNKNOWN', reason: 'no_bucket', n: 0 };
  }
  if (!(row.n >= EV_PARAMS.statsMinSamples.value)) {
    return { status: 'UNKNOWN', reason: 'thin_bucket', n: row.n };
  }
  if (row.costModelVersion !== costs.version) {
    return { status: 'UNKNOWN', reason: 'cost_model_mismatch', n: row.n };
  }
  if (
    !geometry.riskPerUnit.greaterThan(0) ||
    !geometry.entryReference.greaterThan(0) ||
    quantity.isNegative()
  ) {
    return { status: 'UNKNOWN', reason: 'bad_geometry', n: row.n };
  }
  const costR = roundTripFraction(costs)
    .times(geometry.entryReference)
    .div(geometry.riskPerUnit);
  const evR = row.expectancyGrossR.minus(costR);
  return {
    status: 'KNOWN',
    evR,
    evQuote: evR.times(geometry.riskPerUnit).times(quantity),
    n: row.n,
    source: `stats:${strategyVersion}`,
    provisional: true,
  };
}
