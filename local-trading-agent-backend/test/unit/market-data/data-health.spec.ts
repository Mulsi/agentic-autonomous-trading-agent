import { trailingFlatRun } from '../../../src/market-data/data-health.js';
import {
  normalizeKlineRow,
  type Candle,
} from '../../../src/market-data/normalizer.js';
import {
  ANCHOR_MS,
  FIFTEEN_MINUTES_MS as STEP,
  msRow,
} from '../../fixtures/market-data/klines.js';
import {
  adapter,
  FakeRest,
  flatRows,
} from '../../fixtures/market-data/rest.js';
import { listAppFiles, readAppFile } from '../../fixtures/repo.js';

// S1c criterion 22: a trailing flat run is reported, never judged.

function candle(row: unknown[]): Candle {
  const result = normalizeKlineRow(row, 'BTCUSDT', '15m');
  if (!result.ok) throw new Error(`fixture row rejected: ${result.reason}`);
  return result.candle;
}

const flat = (slot: number, price = '60000.00000000'): Candle =>
  candle(
    msRow(ANCHOR_MS + slot * STEP, STEP, {
      open: price,
      high: price,
      low: price,
      close: price,
    }),
  );

const normal = (slot: number): Candle =>
  candle(
    msRow(ANCHOR_MS + slot * STEP, STEP, {
      open: '60000.00000000',
      high: '60010.00000000',
      low: '59990.00000000',
      close: '60005.00000000',
    }),
  );

describe('trailingFlatRun (criterion 22)', () => {
  it('is 0 for an empty list', () => {
    expect(trailingFlatRun([])).toBe(0);
  });

  it('counts three flat bars at the end after a normal bar', () => {
    expect(trailingFlatRun([normal(0), flat(1), flat(2), flat(3)])).toBe(3);
  });

  it('is 0 when the last bar is not flat', () => {
    expect(trailingFlatRun([flat(0), flat(1), normal(2)])).toBe(0);
  });

  it('compares by Decimal.eq, so trailing zeros do not matter', () => {
    const mixed = candle(
      msRow(ANCHOR_MS, STEP, {
        open: '60000',
        high: '60000.0',
        low: '60000.00000000',
        close: '60000.000',
      }),
    );

    expect(trailingFlatRun([mixed])).toBe(1);
  });

  it('a flat bar at a different price still counts', () => {
    expect(trailingFlatRun([flat(0), flat(1, '61000.00000000')])).toBe(2);
  });

  it('closedKlines over 6 flat fixture bars reports 6, and accepts them', async () => {
    const http = new FakeRest();
    http.series = flatRows();
    const { rest } = adapter(http);

    const result = await rest.closedKlines({
      symbol: 'BTCUSDT',
      interval: '15m',
      fromMs: ANCHOR_MS,
      toMs: ANCHOR_MS + 6 * STEP,
      outlier: { window: 4, maxRangeMultiple: 1000 },
    });

    expect(result).toEqual(
      expect.objectContaining({ status: 'OK', trailingFlatBars: 6 }),
    );
    if (result.status !== 'OK') throw new Error('expected OK');
    expect(result.candles).toHaveLength(6);
    expect(result.quarantined).toEqual([]);
    expect(result.missing).toEqual([]);
  });
});

describe('no flat-run threshold in src/ (criterion 22)', () => {
  const COMPARISON =
    /[<>]=?\s*-?[0-9]|[0-9]\s*[<>]|[=!]==?\s*-?[0-9]|[0-9]\s*[=!]==?|\.(?:gt|gte|lt|lte|eq)\(\s*[0-9]/;
  const names = /trailingFlat(?:Bars|Run)/;

  it('the pattern catches a planted threshold', () => {
    for (const line of [
      'if (result.trailingFlatBars > 8) return',
      'trailingFlatRun(candles) >= 12',
      '4 <= trailingFlatBars',
      'trailingFlatBars === 96',
    ]) {
      expect(COMPARISON.test(line)).toBe(true);
    }
    expect(COMPARISON.test('trailingFlatBars: 0,')).toBe(false);
  });

  it('no line under src/ that names it compares it with a number', () => {
    const offenders = listAppFiles('src').flatMap((path) =>
      readAppFile(path)
        .split('\n')
        .filter((line) => names.test(line) && COMPARISON.test(line))
        .map((line) => `${path}: ${line.trim()}`),
    );

    expect(offenders).toEqual([]);
  });

  it('names it only in data-health.ts, binance-spot.ts and rest-smoke.ts', () => {
    const files = listAppFiles('src').filter((path) =>
      names.test(readAppFile(path)),
    );

    expect(files.sort()).toEqual([
      'src/market-data/binance-spot.ts',
      'src/market-data/data-health.ts',
      'src/rest-smoke.ts',
    ]);
  });
});
