import { Decimal } from '../../../src/shared/decimal.js';
import { EV_PARAMS, evFor, type EvStatsRow } from '../../../src/stats/ev.js';
import {
  PAPER_COSTS,
  roundTripFraction,
} from '../../../src/stats/fill-model.js';

// M3 item 5: EV by code from the D14-filtered train stats. Below
// stats_min_samples the bucket is thin and EV is UNKNOWN (D6).

const VERSION = 'trend_continuation-m2-1';
const GEOMETRY = {
  entryReference: new Decimal(100),
  riskPerUnit: new Decimal(5),
};

function row(n: number, overrides: Partial<EvStatsRow> = {}): EvStatsRow {
  return {
    strategyVersion: VERSION,
    split: 'train',
    windowFilter: 'd14',
    marketRegime: 'WEAK_BULL',
    assetRegime: 'STRONG_BULL',
    n,
    expectancyGrossR: new Decimal('0.4'),
    expectancyR: new Decimal('0.3'),
    costModelVersion: PAPER_COSTS.version,
    ...overrides,
  };
}

const ev = (stats: EvStatsRow[]) =>
  evFor(stats, VERSION, 'WEAK_BULL', 'STRONG_BULL', GEOMETRY);

describe('evFor', () => {
  it('stats_min_samples is the §8 value 30', () => {
    expect(EV_PARAMS.statsMinSamples.value).toBe(30);
  });

  it.each([0, 1, 29])('a bucket with %i trades is UNKNOWN (thin)', (n) => {
    expect(ev([row(n)])).toEqual({
      status: 'UNKNOWN',
      reason: 'thin_bucket',
      n,
    });
  });

  it("a bucket with 30 trades is KNOWN, net of this geometry's costs", () => {
    const result = ev([row(30)]);
    const costR = roundTripFraction(PAPER_COSTS).times(100).div(5);

    expect(result.status).toBe('KNOWN');
    if (result.status !== 'KNOWN') return;
    expect(result.evR.eq(new Decimal('0.4').minus(costR))).toBe(true);
    expect(result.evQuote.eq(result.evR.times(5))).toBe(true);
    expect(result.source).toBe(`stats:${VERSION}`);
  });

  it('only the D14-filtered train bucket counts', () => {
    expect(ev([row(500, { windowFilter: 'all' })]).status).toBe('UNKNOWN');
    expect(ev([row(500, { split: 'validation' })]).status).toBe('UNKNOWN');
    expect(ev([row(500, { strategyVersion: 'other' })]).status).toBe('UNKNOWN');
  });

  it('an UNKNOWN regime or a different cost model is UNKNOWN', () => {
    expect(
      evFor([row(500)], VERSION, 'UNKNOWN', 'STRONG_BULL', GEOMETRY),
    ).toMatchObject({ status: 'UNKNOWN', reason: 'unknown_regime' });
    expect(ev([row(500, { costModelVersion: 'old' })])).toMatchObject({
      status: 'UNKNOWN',
      reason: 'cost_model_mismatch',
    });
  });
});
