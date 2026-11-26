import type { DatabaseIdentity } from '../../../src/db/identity.js';
import { createSpotRest } from '../../../src/market-data/binance-spot.js';
import type { WriteResult } from '../../../src/market-data/bulk-loader.js';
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
  pollOnce,
  type PollStore,
  type RestPage,
} from '../../../src/market-data/poller.js';
import {
  adapter,
  dayRestRows,
  FakeClocks,
  FakeRest,
  flatRows,
  TEST_OPTIONS,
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

// M1 safety: bars count as closed by exchange time only, and UNKNOWN, stale
// or missing data blocks entries. No network: the fake REST layer serves the
// committed 2026-10-01 day.

const DAY_START = Date.UTC(2026, 9, 1);
const OUTLIER = { window: 4, maxRangeMultiple: 1000 };
const VERIFIED: DatabaseIdentity = { status: 'VERIFIED', marker: 'm' };

class MemoryStore implements PollStore {
  readonly pages: RestPage[] = [];
  constructor(public stored: Candle[]) {}

  recentCandles(_s: string, _i: string, limit: number): Promise<Candle[]> {
    return Promise.resolve(this.stored.slice(-limit));
  }

  storeRest(page: RestPage): Promise<WriteResult> {
    this.pages.push(page);
    this.stored.push(...page.candles.map(({ candle }) => candle));
    return Promise.resolve({
      inserted: page.candles.length,
      alreadyStored: 0,
      storedConflicts: 0,
    });
  }
}

function setup(serverTimeMs: number, wallMs: number, identity = VERIFIED) {
  const rows = dayRestRows();
  const http = new FakeRest();
  http.series = rows;
  http.serverTimeMs = serverTimeMs;
  const clocks = new FakeClocks();
  clocks.wall = wallMs;
  const store = new MemoryStore(rows.slice(0, 5).map((row) => candle(row)));
  const rest = createSpotRest(
    { http, monotonicMs: clocks.monotonicMs, wallClockMs: clocks.wallClockMs },
    TEST_OPTIONS,
  );
  const poll = () =>
    pollOnce(
      { symbols: ['BTCUSDT'], intervals: ['15m'], outlier: OUTLIER },
      { rest, store, identity, wallClockMs: clocks.wallClockMs },
    );
  return { http, store, poll, rows };
}

/** Exchange time a few seconds into bar 40, so bars 0 to 39 have closed. */
const SERVER_MS = DAY_START + 40 * STEP + 5_000;

describe('pollOnce (M1)', () => {
  it('stores only bars closed by exchange time, even with the wall clock far ahead', async () => {
    const { store, poll } = setup(SERVER_MS, DAY_START + 3 * 24 * 3600_000);

    const summary = await poll();

    const times = store.stored.map((bar) => bar.openTimeMs);
    expect(times[0]).toBe(DAY_START);
    expect(times.at(-1)).toBe(DAY_START + 39 * STEP);
    expect(store.stored.every((bar) => bar.closeTimeMs < SERVER_MS)).toBe(true);
    expect(summary.symbols[0]).toMatchObject({
      symbol: 'BTCUSDT',
      health: 'OK',
      blocksEntries: false,
    });
    expect(summary.symbols[0]?.intervals[0]).toMatchObject({
      fromMs: DAY_START + 5 * STEP,
      accepted: 35,
      missingSlots: 0,
      unjudged: 0,
      ageMs: 4_000,
    });
  });

  it('is STALE and blocks entries when the newest closed bar was not fetched', async () => {
    // The wall clock lags the exchange, so the request stops at bar 20.
    const { store, poll } = setup(SERVER_MS, DAY_START + 20 * STEP + 1);

    const summary = await poll();

    expect(store.stored.at(-1)?.openTimeMs).toBe(DAY_START + 20 * STEP);
    expect(summary.symbols[0]).toMatchObject({
      health: 'STALE',
      blocksEntries: true,
    });
  });

  it('is UNKNOWN and blocks entries on a missing closed bar', async () => {
    const { http, poll, rows } = setup(SERVER_MS, SERVER_MS);
    http.series = rows.filter((_, index) => index !== 30);

    const summary = await poll();

    expect(summary.symbols[0]).toMatchObject({
      health: 'UNKNOWN',
      blocksEntries: true,
    });
    expect(summary.symbols[0]?.intervals[0]?.causes).toContain('missing_bars');
  });

  it('carries an adapter UNKNOWN without retrying or storing', async () => {
    const { http, store, poll } = setup(SERVER_MS, SERVER_MS);
    http.queue('time', { status: 429, headers: { 'Retry-After': '30' } });

    const summary = await poll();

    expect(http.endpoints()).toEqual(['time']);
    expect(store.pages).toEqual([]);
    expect(summary.symbols[0]).toMatchObject({
      health: 'UNKNOWN',
      blocksEntries: true,
    });
    expect(summary.symbols[0]?.intervals[0]).toMatchObject({
      causes: ['rest_unknown'],
      rest: { reason: 'rate_limited', httpStatus: 429 },
    });
  });

  it('fetches and writes nothing without a VERIFIED identity', async () => {
    const { http, store, poll } = setup(SERVER_MS, SERVER_MS, {
      status: 'UNKNOWN',
      reason: 'mismatch',
    });

    const summary = await poll();

    expect(http.requests).toEqual([]);
    expect(store.pages).toEqual([]);
    expect(summary.symbols[0]).toMatchObject({
      health: 'UNKNOWN',
      blocksEntries: true,
    });
  });
});
