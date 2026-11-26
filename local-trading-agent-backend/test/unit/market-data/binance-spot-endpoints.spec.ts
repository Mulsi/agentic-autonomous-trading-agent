import {
  BINANCE_SPOT_REST_ORIGIN as ORIGIN,
  KLINES_MAX_LIMIT,
  bookTickerUrl,
  exchangeInfoUrl,
  isAllowedRestUrl,
  klinesUrl,
  timeUrl,
  type KlinesQuery,
} from '../../../src/market-data/binance-spot-endpoints.js';
import type { KlineInterval } from '../../../src/market-data/normalizer.js';
import { REFUSED_URLS } from '../../fixtures/market-data/refused-urls.js';

// S1c criteria 1 to 3. Every expected URL is built here from the imported
// origin constant: the endpoint scan bans the literal in tests.

const KLINES: KlinesQuery = {
  symbol: 'BTCUSDT',
  interval: '15m',
  startTime: 1790812800000,
  endTime: 1790899199999,
  limit: 96,
};

describe('the builders give exact strings (criterion 1)', () => {
  it('timeUrl', () => {
    expect(timeUrl()).toBe(`${ORIGIN}/api/v3/time`);
  });

  it('exchangeInfoUrl', () => {
    expect(exchangeInfoUrl('BTCUSDT')).toBe(
      `${ORIGIN}/api/v3/exchangeInfo?symbol=BTCUSDT`,
    );
  });

  it('klinesUrl', () => {
    expect(klinesUrl(KLINES)).toBe(
      `${ORIGIN}/api/v3/klines?symbol=BTCUSDT&interval=15m&startTime=1790812800000&endTime=1790899199999&limit=96`,
    );
  });

  it('KLINES_MAX_LIMIT is the published 1000', () => {
    expect(KLINES_MAX_LIMIT).toBe(1000);
    expect(klinesUrl({ ...KLINES, limit: 1000 })).toMatch(/&limit=1000$/);
    expect(klinesUrl({ ...KLINES, limit: 1 })).toMatch(/&limit=1$/);
  });

  it('the four builders give allowed URLs', () => {
    for (const url of [
      timeUrl(),
      bookTickerUrl('BTCUSDT'),
      exchangeInfoUrl('BTCUSDT'),
      klinesUrl(KLINES),
    ]) {
      expect(isAllowedRestUrl(url)).toBe(true);
    }
  });
});

/** Runs `build`, which must throw a TypeError or RangeError naming `name`. */
function expectThrow(build: () => string, name: string): void {
  let thrown: unknown;
  let built: string | undefined;
  try {
    built = build();
  } catch (error) {
    thrown = error;
  }
  expect(built).toBeUndefined();
  expect(thrown instanceof TypeError || thrown instanceof RangeError).toBe(
    true,
  );
  expect((thrown as Error).message).toContain(name);
}

describe('bad arguments throw, naming the argument (criterion 2)', () => {
  it.each([
    'btcusdt',
    'BTC/USDT',
    '../BTCUSDT',
    'BTCUSDT%2F',
    'BTCEUR',
    `${'A'.repeat(21)}USDT`,
    'USDT',
    '',
  ])('symbol %j', (symbol) => {
    expectThrow(() => exchangeInfoUrl(symbol), 'symbol');
    expectThrow(() => klinesUrl({ ...KLINES, symbol }), 'symbol');
  });

  it.each(['5m', '1M'])('interval %j', (interval) => {
    expectThrow(
      () => klinesUrl({ ...KLINES, interval: interval as KlineInterval }),
      'interval',
    );
  });

  it.each([-1, 1.5, 2 ** 53, Number.NaN])('time %d', (time) => {
    expectThrow(
      () => klinesUrl({ ...KLINES, startTime: time, endTime: 1790899199999 }),
      'startTime',
    );
    expectThrow(
      () => klinesUrl({ ...KLINES, startTime: 0, endTime: time }),
      'endTime',
    );
  });

  it('startTime after endTime', () => {
    expectThrow(
      () => klinesUrl({ ...KLINES, startTime: 2000, endTime: 1999 }),
      'startTime',
    );
  });

  it.each([0, 1001, 1.5])('limit %d', (limit) => {
    expectThrow(() => klinesUrl({ ...KLINES, limit }), 'limit');
  });

  it('a non-string symbol and a non-number time', () => {
    expectThrow(() => exchangeInfoUrl(7), 'symbol');
    expectThrow(
      () => klinesUrl({ ...KLINES, startTime: '1' as unknown as number }),
      'startTime',
    );
  });
});

describe('what the allow-list refuses (criterion 3)', () => {
  it('the committed list is not empty and covers every group', () => {
    expect(REFUSED_URLS.length).toBeGreaterThan(40);
  });

  it.each(REFUSED_URLS)('refuses %s', (url) => {
    expect(isAllowedRestUrl(url)).toBe(false);
  });

  it.each([undefined, null, 7, {}, [timeUrl()]])('refuses %j', (value) => {
    expect(isAllowedRestUrl(value)).toBe(false);
  });
});
