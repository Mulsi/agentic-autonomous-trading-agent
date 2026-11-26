import {
  exchangeInfoUrl,
  klinesUrl,
  timeUrl,
} from '../../../src/market-data/binance-spot-endpoints.js';
import {
  createSpotRest,
  type ClosedKlinesOk,
  type ClosedKlinesRequest,
  type ClosedKlinesResult,
  type KlineHistory,
} from '../../../src/market-data/binance-spot.js';
import {
  normalizeKlineRow,
  type Candle,
} from '../../../src/market-data/normalizer.js';
import {
  MAX_EXCHANGE_INFO_BODY_BYTES,
  MAX_KLINES_BODY_BYTES,
  MAX_TIME_BODY_BYTES,
  REST_TIMEOUT_MS,
} from '../../../src/market-data/rest-limits.js';
import {
  validateKlines,
  type KlineBatch,
} from '../../../src/market-data/validator.js';
import { Decimal } from '../../../src/shared/decimal.js';
import {
  ANCHOR_MS,
  bulkCsvRows,
  candleView,
  FIFTEEN_MINUTES_MS as STEP,
} from '../../fixtures/market-data/klines.js';
import {
  adapter,
  exchangeInfoFixture,
  FakeClocks,
  FakeRest,
  HOSTILE,
  restJsonRows,
  testOptions,
  type RestReply,
} from '../../fixtures/market-data/rest.js';

// S1c criteria 13, 14 and 16 to 23: the adapter over a fake RestHttpGet and
// fake clocks. validateKlines is wrapped in a spy that records each call.

vi.mock(import('../../../src/market-data/validator.js'), async (original) => {
  const actual = await original();
  return { ...actual, validateKlines: vi.fn(actual.validateKlines) };
});

const validateCalls = (): {
  rows: readonly unknown[];
  history: readonly Candle[] | undefined;
  batch: KlineBatch;
}[] =>
  vi.mocked(validateKlines).mock.calls.map((call, index) => ({
    rows: call[0],
    history: call[1].history,
    batch: vi.mocked(validateKlines).mock.results[index]?.value as KlineBatch,
  }));

beforeEach(() => {
  vi.mocked(validateKlines).mockClear();
});

const OUTLIER = { window: 4, maxRangeMultiple: 1000 };
const EIGHT: ClosedKlinesRequest = {
  symbol: 'BTCUSDT',
  interval: '15m',
  fromMs: ANCHOR_MS,
  toMs: ANCHOR_MS + 8 * STEP,
  outlier: OUTLIER,
};
const EIGHT_URL = klinesUrl({
  symbol: 'BTCUSDT',
  interval: '15m',
  startTime: ANCHOR_MS,
  endTime: ANCHOR_MS + 8 * STEP - 1,
  limit: 8,
});

function ok(result: ClosedKlinesResult): ClosedKlinesOk {
  if (result.status !== 'OK') {
    throw new Error(`expected OK, got ${JSON.stringify(result)}`);
  }
  return result;
}

const INVALID_UTF8 = new Uint8Array([0x5b, 0xff, 0xfe, 0x5d]);

describe('time first, then klines, with no retry (criterion 13)', () => {
  it('a successful call makes exactly two GETs: time, then klines', async () => {
    const { rest, http } = adapter(new FakeRest());

    const result = ok(await rest.closedKlines(EIGHT));

    expect(http.urls()).toEqual([timeUrl(), EIGHT_URL]);
    expect(result.candles).toHaveLength(8);
  });

  it.each<[string, RestReply, string]>([
    ['a 429', { status: 429, headers: { 'retry-after': '7' } }, 'rate_limited'],
    ['a 418', { status: 418, headers: { 'retry-after': '7' } }, 'ip_banned'],
    ['a 500', { status: 500 }, 'http_error'],
    ['a timeout', { fail: 'timeout' }, 'timeout'],
    ['a network failure', { fail: 'network' }, 'network'],
    ['a redirect', { fail: 'redirect' }, 'redirect'],
    [
      'a body over MAX_TIME_BODY_BYTES',
      { status: 200, body: ' '.repeat(MAX_TIME_BODY_BYTES + 1) },
      'too_large',
    ],
    ['invalid UTF-8', { status: 200, body: INVALID_UTF8 }, 'bad_encoding'],
    ['a body that is not JSON', { status: 200, body: 'not json' }, 'bad_json'],
    [
      'a serverTime string',
      { status: 200, body: { serverTime: '1790812800000' } },
      'bad_server_time',
    ],
    [
      'a float serverTime',
      { status: 200, body: { serverTime: 1790812800000.5 } },
      'bad_server_time',
    ],
    [
      'a serverTime in µs',
      { status: 200, body: { serverTime: 1790812800000000 } },
      'bad_server_time',
    ],
    [
      'a serverTime before 2017',
      { status: 200, body: { serverTime: 1400000000000 } },
      'bad_server_time',
    ],
    ['a missing serverTime', { status: 200, body: {} }, 'bad_server_time'],
    ['a JSON array', { status: 200, body: [1] }, 'bad_shape'],
  ])('%s from time gives UNKNOWN after one GET', async (_, reply, reason) => {
    const http = new FakeRest().queue('time', reply);
    const { rest } = adapter(http);

    const result = await rest.closedKlines(EIGHT);

    expect(result).toEqual(
      expect.objectContaining({ status: 'UNKNOWN', reason }),
    );
    expect(result).not.toHaveProperty('candles');
    expect(result).not.toHaveProperty('history');
    expect(http.endpoints()).toEqual(['time']);
    expect(validateKlines).not.toHaveBeenCalled();
  });

  it.each<[string, RestReply, string]>([
    ['a 429', { status: 429, headers: { 'retry-after': '7' } }, 'rate_limited'],
    ['a 418', { status: 418, headers: { 'retry-after': '7' } }, 'ip_banned'],
    ['a 500', { status: 500 }, 'http_error'],
    ['a 404', { status: 404 }, 'http_error'],
    ['a timeout', { fail: 'timeout' }, 'timeout'],
    ['a network failure', { fail: 'network' }, 'network'],
    ['a redirect', { fail: 'redirect' }, 'redirect'],
    ['invalid UTF-8', { status: 200, body: INVALID_UTF8 }, 'bad_encoding'],
    ['not JSON', { status: 200, body: '[[' }, 'bad_json'],
    ['a JSON object', { status: 200, body: { rows: [] } }, 'bad_shape'],
  ])(
    '%s from klines gives UNKNOWN after two GETs',
    async (_, reply, reason) => {
      const http = new FakeRest().queue('klines', reply);
      const { rest } = adapter(http);

      const result = await rest.closedKlines(EIGHT);

      expect(result).toEqual(
        expect.objectContaining({ status: 'UNKNOWN', reason }),
      );
      expect(http.endpoints()).toEqual(['time', 'klines']);
    },
  );

  it('a time answer with no weight header counts the window as full, so klines is never requested', async () => {
    const http = new FakeRest().queue('time', {
      status: 200,
      body: { serverTime: new FakeRest().serverTimeMs },
    });
    const { rest } = adapter(http);

    expect(await rest.closedKlines(EIGHT)).toEqual(
      expect.objectContaining({ status: 'UNKNOWN', reason: 'weight_budget' }),
    );
    expect(http.endpoints()).toEqual(['time']);
  });
});

describe('closed by exchange time, never by the local clock (criterion 14)', () => {
  const SERVER_TIME = 1790813700500;

  it('with closeDelayMs 1 000 the range is empty and klines is not requested', async () => {
    const http = new FakeRest();
    http.serverTimeMs = SERVER_TIME;
    const { rest } = adapter(
      http,
      new FakeClocks(),
      testOptions({ closeDelayMs: 1000 }),
    );

    const result = ok(await rest.closedKlines(EIGHT));

    expect(result.asOfMs).toBe(1790813699500);
    expect(result.range).toEqual({ fromMs: ANCHOR_MS, toMs: ANCHOR_MS });
    expect(result.requestedRange).toEqual({
      fromMs: EIGHT.fromMs,
      toMs: EIGHT.toMs,
    });
    expect(result.rows).toBe(0);
    expect(result.candles).toEqual([]);
    expect(result.missing).toEqual([]);
    expect(http.endpoints()).toEqual(['time']);
    expect(validateKlines).not.toHaveBeenCalled();
  });

  it('with closeDelayMs 200 one slot is closed and requested', async () => {
    const http = new FakeRest();
    http.serverTimeMs = SERVER_TIME;
    const { rest } = adapter(
      http,
      new FakeClocks(),
      testOptions({ closeDelayMs: 200 }),
    );

    const result = ok(await rest.closedKlines(EIGHT));

    expect(http.urls()[1]).toMatch(/&endTime=1790813699999&limit=1$/);
    expect(result.range).toEqual({ fromMs: ANCHOR_MS, toMs: 1790813700000 });
    expect(result.candles.map((candle) => candle.openTimeMs)).toEqual([
      ANCHOR_MS,
    ]);
  });

  const HOUR = 60 * 60 * 1000;
  const DAY = 24 * HOUR;

  it.each([HOUR, -HOUR, DAY, -DAY])(
    'moving the wall and monotonic clocks by %d ms changes neither the URL nor the accepted set',
    async (offset) => {
      const run = async (shift: number) => {
        const http = new FakeRest();
        http.serverTimeMs = ANCHOR_MS + 5 * STEP + 700;
        const clocks = new FakeClocks();
        clocks.advance(shift);
        const { rest } = adapter(
          http,
          clocks,
          testOptions({ closeDelayMs: 200 }),
        );
        const result = ok(await rest.closedKlines(EIGHT));
        return {
          urls: http.urls(),
          accepted: result.candles.map(candleView),
          range: result.range,
          asOfMs: result.asOfMs,
          clockOffsetMs: result.clockOffsetMs,
        };
      };

      const base = await run(0);
      const moved = await run(offset);

      expect(moved.urls).toEqual(base.urls);
      expect(moved.accepted).toEqual(base.accepted);
      expect(moved.accepted).toHaveLength(5);
      expect(moved.range).toEqual(base.range);
      expect(moved.asOfMs).toBe(base.asOfMs);
      // Only the reported offset moves with the wall clock.
      expect(moved.clockOffsetMs).toBe(base.clockOffsetMs - offset);
    },
  );

  it('reports clockOffsetMs from the wall clock read before the time GET, and the round trip', async () => {
    const clocks = new FakeClocks();
    const http = new FakeRest();
    http.serverTimeMs = clocks.wall + 1234;
    const { rest } = adapter(http, clocks);

    const result = ok(await rest.closedKlines(EIGHT));

    expect(result.serverTimeMs).toBe(clocks.wall + 1234);
    expect(result.clockOffsetMs).toBe(1234);
    expect(result.roundTripMs).toBe(0);
  });
});

describe('no provisional copy in a batch (criterion 16)', () => {
  it('the OK type has no open field', () => {
    expectTypeOf<ClosedKlinesOk>().not.toHaveProperty('open');
    expectTypeOf<ClosedKlinesOk>().toHaveProperty('candles');
  });

  it("validateKlines's open output is not returned", async () => {
    const { rest } = adapter(new FakeRest());

    const result = ok(await rest.closedKlines(EIGHT));

    expect(result).not.toHaveProperty('open');
    expect(result).not.toHaveProperty('checked');
    expect(validateCalls()[0]?.batch.open).toEqual([]);
  });

  const BOUNDARY = ANCHOR_MS + 3 * STEP;
  const forming = (openTimeMs: number): unknown[] => [
    openTimeMs,
    '60100.00000000',
    '60100.00000000',
    '60100.00000000',
    '60100.00000000',
    '1.00000000',
    openTimeMs + STEP - 1,
    '60100.00000000',
    1,
    '0.50000000',
    '30050.00000000',
    '0',
  ];

  it.each([
    ['at the boundary', BOUNDARY, 'outside_range'],
    ['after asOfMs', BOUNDARY + STEP, 'future_bar'],
  ])(
    'a forming bar %s is quarantined, never a candle, and no slot appears twice',
    async (_, openTimeMs, reason) => {
      const rows = restJsonRows();
      const http = new FakeRest().queue('klines', {
        status: 200,
        body: [rows[1], rows[2], forming(openTimeMs)],
        headers: { 'x-mbx-used-weight-1m': '3' },
      });
      http.serverTimeMs = BOUNDARY + 500;
      const { rest } = adapter(
        http,
        new FakeClocks(),
        testOptions({ closeDelayMs: 200 }),
      );

      const result = ok(await rest.closedKlines(EIGHT));

      expect(http.urls()[1]).toMatch(/&limit=3$/);
      expect(result.range.toMs).toBe(BOUNDARY);
      expect(result.quarantined.map((record) => record.reason)).toEqual([
        reason,
      ]);
      expect(result.quarantined[0]?.openTimeMs).toBe(openTimeMs);
      const accepted = result.candles.map((candle) => candle.openTimeMs);
      expect(accepted).not.toContain(openTimeMs);
      expect(accepted).toEqual([ANCHOR_MS + STEP, ANCHOR_MS + 2 * STEP]);
      expect(result.missing).toEqual([
        { fromMs: ANCHOR_MS, toMs: ANCHOR_MS + STEP },
      ]);
      const slots = [
        ...accepted,
        ...result.quarantined.map((record) => record.openTimeMs),
        ...result.missing.map((range) => range.fromMs),
      ];
      expect(new Set(slots).size).toBe(slots.length);
    },
  );

  it('calls validateKlines exactly once, with exactly the rows of the one klines answer', async () => {
    const served = restJsonRows();
    const http = new FakeRest().queue('klines', {
      status: 200,
      body: served,
      headers: { 'x-mbx-used-weight-1m': '3' },
    });
    const { rest } = adapter(http);

    await rest.closedKlines(EIGHT);

    expect(validateKlines).toHaveBeenCalledTimes(1);
    expect(validateCalls()[0]?.rows).toEqual(served);
  });
});

describe('REST rows are the S1a row shape (criterion 17)', () => {
  it('the 8-row REST fixture gives the candles of the bulk CSV fixture', async () => {
    const { rest } = adapter(new FakeRest());

    const result = ok(await rest.closedKlines(EIGHT));
    const bulk = bulkCsvRows().map((fields) => {
      const row = normalizeKlineRow(fields, 'BTCUSDT', '15m');
      if (!row.ok) throw new Error('bulk fixture row rejected');
      return row.candle;
    });

    expect(result.candles).toHaveLength(8);
    result.candles.forEach((candle, index) => {
      const expected = bulk[index] as Candle;
      expect(candle.openTimeMs === expected.openTimeMs).toBe(true);
      expect(candle.closeTimeMs === expected.closeTimeMs).toBe(true);
      expect(candle.tradeCount === expected.tradeCount).toBe(true);
      for (const key of [
        'open',
        'high',
        'low',
        'close',
        'volume',
        'quoteVolume',
        'takerBuyBaseVolume',
        'takerBuyQuoteVolume',
      ] as const) {
        expect(candle[key].eq(expected[key])).toBe(true);
      }
    });
    expect(result.timeUnits).toEqual({ ms: 8, us: 0, unreadable: 0 });
    expect(result.rows).toBe(
      result.candles.length +
        result.quarantined.length +
        result.duplicatesCollapsed,
    );
    expect(result.missing).toEqual([]);
    expect(result.unjudged).toHaveLength(5);
    expect(result.weightSource).toBe('header');
  });

  it('counts every row once with a duplicate and a bad row', async () => {
    const rows = restJsonRows();
    const http = new FakeRest().queue('klines', {
      status: 200,
      body: [rows[0], rows[0], rows[1], ['broken'], rows[3]],
      headers: { 'x-mbx-used-weight-1m': '3' },
    });
    const { rest } = adapter(http);

    const result = ok(await rest.closedKlines(EIGHT));

    expect(result.rows).toBe(5);
    expect(result.duplicatesCollapsed).toBe(1);
    expect(result.quarantined.map((record) => record.reason)).toEqual([
      'malformed_row',
    ]);
    expect(result.timeUnits).toEqual({ ms: 4, us: 0, unreadable: 1 });
    expect(result.rows).toBe(
      result.candles.length +
        result.quarantined.length +
        result.duplicatesCollapsed,
    );
  });
});

describe('payload caps (criterion 18)', () => {
  const PICK = { pickHeaders: ['x-mbx-used-weight-1m', 'retry-after'] };

  it('each GET passes its endpoint cap, REST_TIMEOUT_MS and the pick list', async () => {
    const { rest, http } = adapter(new FakeRest());

    await rest.exchangeInfo('BTCUSDT');
    await rest.closedKlines(EIGHT);

    expect(
      http.requests.map(({ url, limits, options }) => ({
        url,
        limits,
        options,
      })),
    ).toEqual([
      {
        url: exchangeInfoUrl('BTCUSDT'),
        limits: {
          maxBytes: MAX_EXCHANGE_INFO_BODY_BYTES,
          timeoutMs: REST_TIMEOUT_MS,
        },
        options: PICK,
      },
      {
        url: timeUrl(),
        limits: { maxBytes: MAX_TIME_BODY_BYTES, timeoutMs: REST_TIMEOUT_MS },
        options: PICK,
      },
      {
        url: EIGHT_URL,
        limits: { maxBytes: MAX_KLINES_BODY_BYTES, timeoutMs: REST_TIMEOUT_MS },
        options: PICK,
      },
    ]);
    expect([
      MAX_TIME_BODY_BYTES,
      MAX_EXCHANGE_INFO_BODY_BYTES,
      MAX_KLINES_BODY_BYTES,
      REST_TIMEOUT_MS,
    ]).toEqual([1024, 256 * 1024, 1024 * 1024, 10_000]);
  });

  const rows = restJsonRows();
  const longField = (length: number): unknown[] => {
    const row = [...(rows[0] as unknown[])];
    row[5] = '1'.repeat(length - 9) + '.00000000';
    return row;
  };

  it.each<[string, unknown, string]>([
    [
      'a body over MAX_KLINES_BODY_BYTES',
      ' '.repeat(MAX_KLINES_BODY_BYTES + 1),
      'too_large',
    ],
    ['invalid UTF-8', INVALID_UTF8, 'bad_encoding'],
    ['not JSON', '[1,', 'bad_json'],
    ['a JSON object', { 0: rows[0] }, 'bad_shape'],
    ['limit + 1 rows', [...rows, rows[0]], 'too_many_rows'],
    ['a 65-character string field', [rows[0], longField(65)], 'field_too_long'],
  ])('%s rejects the whole answer', async (_, body, reason) => {
    const http = new FakeRest().queue('klines', {
      status: 200,
      body,
      headers: { 'x-mbx-used-weight-1m': '3' },
    });
    const { rest } = adapter(http);

    const result = await rest.closedKlines(EIGHT);

    expect(result).toEqual({ status: 'UNKNOWN', reason });
    expect(validateKlines).not.toHaveBeenCalled();
  });

  it('a 64-character decimal field reaches validateKlines', async () => {
    const row = [...(rows[0] as unknown[])];
    row[4] = `60100.${'0'.repeat(58)}`;
    expect((row[4] as string).length).toBe(64);
    const http = new FakeRest().queue('klines', {
      status: 200,
      body: [row, ...rows.slice(1)],
      headers: { 'x-mbx-used-weight-1m': '3' },
    });
    const { rest } = adapter(http);

    const result = ok(await rest.closedKlines(EIGHT));

    expect(validateKlines).toHaveBeenCalledTimes(1);
    expect(result.candles[0]?.close.eq('60100.25')).toBe(false);
    expect(result.candles[0]?.close.eq('60100')).toBe(true);
  });

  it('a 64-character volume is read exactly by the S1a rules', async () => {
    const row = longField(64);
    const http = new FakeRest().queue('klines', {
      status: 200,
      body: [row, ...rows.slice(1)],
      headers: { 'x-mbx-used-weight-1m': '3' },
    });
    const { rest } = adapter(http);

    const result = ok(await rest.closedKlines(EIGHT));

    expect(validateKlines).toHaveBeenCalledTimes(1);
    expect(result.candles).toHaveLength(8);
    expect(result.candles[0]?.volume.toFixed()).toBe('1'.repeat(55));
  });

  it('a price given as a JSON number is quarantined bad_number', async () => {
    const row = [...(rows[0] as unknown[])];
    row[1] = 60000.01;
    const http = new FakeRest().queue('klines', {
      status: 200,
      body: [row, ...rows.slice(1)],
      headers: { 'x-mbx-used-weight-1m': '3' },
    });
    const { rest } = adapter(http);

    const result = ok(await rest.closedKlines(EIGHT));

    expect(result.quarantined).toEqual([
      { reason: 'bad_number', raw: row, openTimeMs: ANCHOR_MS },
    ]);
    expect(result.candles).toHaveLength(7);
  });
});

describe('exchangeInfo (criterion 19)', () => {
  const answer = (body: unknown, weight = '20'): RestReply => ({
    status: 200,
    body,
    headers: { 'x-mbx-used-weight-1m': weight },
  });
  const fixture = exchangeInfoFixture;
  const withSymbols = (symbols: unknown[]): Record<string, unknown> => ({
    ...fixture(),
    symbols,
  });
  const firstSymbol = (): Record<string, unknown> =>
    (fixture().symbols as Record<string, unknown>[])[0] as Record<
      string,
      unknown
    >;

  it('the committed fixture gives OK', async () => {
    const { rest, http } = adapter(new FakeRest());

    expect(await rest.exchangeInfo('BTCUSDT')).toEqual({
      status: 'OK',
      symbol: 'BTCUSDT',
      symbolStatus: 'TRADING',
      trading: true,
      baseAsset: 'BTC',
      quoteAsset: 'USDT',
      requestWeightPerMinute: 6000,
      // M4: the order filters, exact.
      filters: {
        tickSize: new Decimal('0.01'),
        stepSize: new Decimal('0.00001'),
        minQty: new Decimal('0.00001'),
        maxQty: new Decimal('9000'),
        minNotional: new Decimal('5'),
      },
      weightSource: 'header',
    });
    expect(http.urls()).toEqual([exchangeInfoUrl('BTCUSDT')]);
  });

  it('a status of BREAK gives trading false', async () => {
    const http = new FakeRest().queue(
      'exchangeInfo',
      answer(withSymbols([{ ...firstSymbol(), status: 'BREAK' }])),
    );
    const { rest } = adapter(http);

    expect(await rest.exchangeInfo('BTCUSDT')).toEqual(
      expect.objectContaining({
        status: 'OK',
        symbolStatus: 'BREAK',
        trading: false,
      }),
    );
  });

  it.each([
    ['zero symbols', []],
    ['two symbols', [firstSymbol(), { ...firstSymbol(), symbol: 'ETHUSDT' }]],
    ['a different symbol', [{ ...firstSymbol(), symbol: 'ETHUSDT' }]],
  ])('%s gives UNKNOWN symbol_mismatch', async (_, symbols) => {
    const http = new FakeRest().queue(
      'exchangeInfo',
      answer(withSymbols(symbols)),
    );
    const { rest } = adapter(http);

    expect(await rest.exchangeInfo('BTCUSDT')).toEqual({
      status: 'UNKNOWN',
      reason: 'symbol_mismatch',
    });
  });

  const limits = (): Record<string, unknown>[] =>
    fixture().rateLimits as Record<string, unknown>[];

  it.each([
    [
      'no REQUEST_WEIGHT / MINUTE / 1 entry',
      { ...fixture(), rateLimits: limits().slice(1) },
    ],
    [
      'a REQUEST_WEIGHT entry per 5 minutes only',
      {
        ...fixture(),
        rateLimits: [{ ...limits()[0], intervalNum: 5 }, ...limits().slice(1)],
      },
    ],
    [
      'two REQUEST_WEIGHT / MINUTE / 1 entries',
      { ...fixture(), rateLimits: [limits()[0], ...limits()] },
    ],
    [
      'a non-integer limit',
      {
        ...fixture(),
        rateLimits: [{ ...limits()[0], limit: 6000.5 }, ...limits().slice(1)],
      },
    ],
    [
      'a zero limit',
      {
        ...fixture(),
        rateLimits: [{ ...limits()[0], limit: 0 }, ...limits().slice(1)],
      },
    ],
    [
      'a lower-case status',
      withSymbols([{ ...firstSymbol(), status: 'trading' }]),
    ],
    [
      'a status of 33 characters',
      withSymbols([{ ...firstSymbol(), status: 'A'.repeat(33) }]),
    ],
    ['no rateLimits', { symbols: fixture().symbols }],
    ['a JSON array', []],
  ])('%s gives UNKNOWN bad_shape', async (_, body) => {
    const http = new FakeRest().queue('exchangeInfo', answer(body));
    const { rest } = adapter(http);

    expect(await rest.exchangeInfo('BTCUSDT')).toEqual({
      status: 'UNKNOWN',
      reason: 'bad_shape',
    });
  });

  const withLimit = (limit: number): Record<string, unknown> => ({
    ...fixture(),
    rateLimits: [{ ...limits()[0], limit }, ...limits().slice(1)],
  });

  it('an answer of 50 lowers a ceiling of 100 to 50', async () => {
    const http = new FakeRest().queue(
      'exchangeInfo',
      answer(withLimit(50), '48'),
    );
    const { rest } = adapter(
      http,
      new FakeClocks(),
      testOptions({ maxUsedWeight1m: 100 }),
    );

    expect(await rest.exchangeInfo('BTCUSDT')).toEqual(
      expect.objectContaining({ requestWeightPerMinute: 50 }),
    );
    // 48 + 3 > 50, though it would pass under 100.
    expect(await rest.closedKlines(EIGHT)).toEqual(
      expect.objectContaining({ status: 'UNKNOWN', reason: 'weight_budget' }),
    );
    expect(http.endpoints()).toEqual(['exchangeInfo']);
  });

  it('an answer of 200 leaves a ceiling of 100 at 100', async () => {
    const http = new FakeRest().queue(
      'exchangeInfo',
      answer(withLimit(200), '97'),
    );
    const { rest } = adapter(
      http,
      new FakeClocks(),
      testOptions({ maxUsedWeight1m: 100 }),
    );

    await rest.exchangeInfo('BTCUSDT');
    // 97 + 3 = 100 is admitted; 98 + 3 would not be.
    ok(await rest.closedKlines(EIGHT));
    expect(http.endpoints()).toEqual(['exchangeInfo', 'time', 'klines']);
  });

  it('a failed exchangeInfo does not change the ceiling', async () => {
    const http = new FakeRest().queue(
      'exchangeInfo',
      answer({ ...withLimit(10), symbols: [] }, '40'),
    );
    const { rest } = adapter(
      http,
      new FakeClocks(),
      testOptions({ maxUsedWeight1m: 100 }),
    );

    await rest.exchangeInfo('BTCUSDT');
    ok(await rest.closedKlines(EIGHT));
  });

  it('is refused as weight_budget before any GET when its weight does not fit', async () => {
    const http = new FakeRest();
    http.usedWeight = '5990';
    const { rest } = adapter(http);

    // 5990 + 3 fits; 5990 + 20 does not.
    ok(await rest.closedKlines(EIGHT));
    const before = http.requests.length;

    expect(await rest.exchangeInfo('BTCUSDT')).toEqual(
      expect.objectContaining({ status: 'UNKNOWN', reason: 'weight_budget' }),
    );
    expect(http.requests).toHaveLength(before);
  });
});

describe('rate limits end to end (criterion 20)', () => {
  it.each([
    [429, 'rate_limited'],
    [418, 'ip_banned'],
  ] as const)(
    'a klines %d with Retry-After 7 blocks for exactly 7 000 ms',
    async (status, reason) => {
      const http = new FakeRest().queue('klines', {
        status,
        headers: { 'retry-after': '7', 'x-mbx-used-weight-1m': '10' },
      });
      const { rest, clocks } = adapter(http);

      expect(await rest.closedKlines(EIGHT)).toEqual({
        status: 'UNKNOWN',
        reason,
        httpStatus: status,
        retryAfterMs: 7000,
      });
      expect(http.requests).toHaveLength(2);

      clocks.advance(6_999);
      expect(await rest.closedKlines(EIGHT)).toEqual({
        status: 'UNKNOWN',
        reason,
        retryAfterMs: 1,
      });
      expect(await rest.exchangeInfo('BTCUSDT')).toEqual(
        expect.objectContaining({ status: 'UNKNOWN', reason }),
      );
      expect(http.requests).toHaveLength(2);

      clocks.advance(1);
      ok(await rest.closedKlines(EIGHT));
      expect(http.endpoints()).toEqual(['time', 'klines', 'time', 'klines']);
    },
  );

  it('a time answer of 5999 against 6000 refuses the next call before any GET', async () => {
    const http = new FakeRest().queue('time', {
      status: 200,
      body: { serverTime: new FakeRest().serverTimeMs },
      headers: { 'x-mbx-used-weight-1m': '5999' },
    });
    const { rest, clocks } = adapter(http);

    // The klines GET (weight 2) no longer fits after this answer either.
    expect(await rest.closedKlines(EIGHT)).toEqual(
      expect.objectContaining({ status: 'UNKNOWN', reason: 'weight_budget' }),
    );
    expect(http.endpoints()).toEqual(['time']);

    clocks.advance(10);
    expect(await rest.closedKlines(EIGHT)).toEqual({
      status: 'UNKNOWN',
      reason: 'weight_budget',
      retryAfterMs: 60_000 - 10,
    });
    expect(http.endpoints()).toEqual(['time']);
  });

  it('a 200 klines answer with no weight header returns data, then waits out the window', async () => {
    const http = new FakeRest().queue('klines', {
      status: 200,
      body: restJsonRows(),
    });
    const { rest, clocks } = adapter(http);

    const result = ok(await rest.closedKlines(EIGHT));
    expect(result.weightSource).toBe('none');
    expect(result.candles).toHaveLength(8);

    clocks.advance(59_999);
    expect(await rest.closedKlines(EIGHT)).toEqual({
      status: 'UNKNOWN',
      reason: 'weight_budget',
      retryAfterMs: 1,
    });
    expect(http.requests).toHaveLength(2);

    clocks.advance(1);
    ok(await rest.closedKlines(EIGHT));
    expect(http.requests).toHaveLength(4);
  });

  it('a 500 gives http_error with its status after exactly two GETs', async () => {
    const http = new FakeRest().queue('klines', { status: 500 });
    const { rest } = adapter(http);

    expect(await rest.closedKlines(EIGHT)).toEqual({
      status: 'UNKNOWN',
      reason: 'http_error',
      httpStatus: 500,
    });
    expect(http.requests).toHaveLength(2);
  });

  it('two concurrent calls never interleave their GETs', async () => {
    const http = new FakeRest();
    const { rest } = adapter(http);

    const [first, second, third] = await Promise.all([
      rest.closedKlines(EIGHT),
      rest.closedKlines(EIGHT),
      rest.exchangeInfo('BTCUSDT'),
    ]);

    expect(http.endpoints()).toEqual([
      'time',
      'klines',
      'time',
      'klines',
      'exchangeInfo',
    ]);
    expect([first.status, second.status, third.status]).toEqual([
      'OK',
      'OK',
      'OK',
    ]);
  });

  it('an operation that throws inside the queue does not stop it', async () => {
    const http = new FakeRest();
    const original = http.get.bind(http);
    let calls = 0;
    http.get = (url, limits, options) => {
      calls += 1;
      return calls === 1
        ? Promise.reject(new RangeError('refused'))
        : original(url, limits, options);
    };
    const { rest } = adapter(http);

    const results = await Promise.allSettled([
      rest.closedKlines(EIGHT),
      rest.closedKlines(EIGHT),
    ]);

    expect(results.map((result) => result.status)).toEqual([
      'rejected',
      'fulfilled',
    ]);
    expect(http.endpoints()).toEqual(['time', 'klines']);
  });

  it('an argument error rejects before the queue and leaves it running', async () => {
    const http = new FakeRest();
    const { rest } = adapter(http);

    const results = await Promise.allSettled([
      rest.closedKlines(EIGHT),
      rest.closedKlines({ ...EIGHT, fromMs: EIGHT.fromMs + 1 }),
      rest.closedKlines(EIGHT),
    ]);

    expect(results.map((result) => result.status)).toEqual([
      'fulfilled',
      'rejected',
      'fulfilled',
    ]);
    expect(http.endpoints()).toEqual(['time', 'klines', 'time', 'klines']);
  });
});

describe('arguments are checked before any GET', () => {
  it.each<
    [string, Partial<ClosedKlinesRequest> | Record<string, unknown>, string]
  >([
    ['a bad symbol', { symbol: 'btcusdt' }, 'symbol'],
    ['an unknown interval', { interval: '5m' }, 'interval'],
    ['an unaligned fromMs', { fromMs: ANCHOR_MS + 1 }, 'fromMs'],
    ['an unaligned toMs', { toMs: ANCHOR_MS + 8 * STEP + 1 }, 'toMs'],
    ['fromMs equal to toMs', { toMs: ANCHOR_MS }, 'fromMs'],
    [
      'fromMs after toMs',
      { fromMs: ANCHOR_MS + STEP, toMs: ANCHOR_MS },
      'fromMs',
    ],
    ['more than 1000 slots', { toMs: ANCHOR_MS + 1001 * STEP }, 'toMs'],
    ['a float fromMs', { fromMs: 1.5 }, 'fromMs'],
    ['no outlier', { outlier: undefined }, 'outlier'],
    [
      'an outlier window of 0',
      { outlier: { window: 0, maxRangeMultiple: 5 } },
      'outlier.window',
    ],
    [
      'an outlier multiple of 0',
      { outlier: { window: 4, maxRangeMultiple: 0 } },
      'outlier.maxRangeMultiple',
    ],
  ])('%s throws naming it', async (_, change, name) => {
    const http = new FakeRest();
    const { rest } = adapter(http);

    await expect(rest.closedKlines({ ...EIGHT, ...change })).rejects.toThrow(
      name,
    );
    expect(http.requests).toEqual([]);
  });

  it('accepts exactly 1000 slots', async () => {
    const http = new FakeRest();
    http.serverTimeMs = ANCHOR_MS + 2000 * STEP;
    const { rest } = adapter(http);

    ok(await rest.closedKlines({ ...EIGHT, toMs: ANCHOR_MS + 1000 * STEP }));
    expect(http.urls()[1]).toMatch(/&limit=1000$/);
  });

  it('exchangeInfo checks its symbol before any GET', async () => {
    const http = new FakeRest();
    const { rest } = adapter(http);

    await expect(rest.exchangeInfo('BTC/USDT')).rejects.toThrow('symbol');
    expect(http.requests).toEqual([]);
  });

  it('createSpotRest parses its options', () => {
    expect(() =>
      createSpotRest(
        {
          http: new FakeRest(),
          monotonicMs: () => 0,
          wallClockMs: () => 0,
        },
        { ...testOptions(), closeDelayMs: undefined },
      ),
    ).toThrow('closeDelayMs');
  });
});

describe("only the adapter's own history (criterion 21)", () => {
  const FIRST: ClosedKlinesRequest = { ...EIGHT, toMs: ANCHOR_MS + 4 * STEP };
  const SECOND: ClosedKlinesRequest = {
    ...EIGHT,
    fromMs: ANCHOR_MS + 4 * STEP,
  };

  async function firstHistory(
    rest: Awaited<ReturnType<typeof adapter>>['rest'],
    request: ClosedKlinesRequest = FIRST,
  ): Promise<KlineHistory> {
    return ok(await rest.closedKlines(request)).history;
  }

  it('a plain Candle[] throws a TypeError before any GET', async () => {
    const { rest, http } = adapter(new FakeRest());
    const candles = ok(await rest.closedKlines(FIRST)).candles;
    const before = http.requests.length;

    await expect(
      rest.closedKlines({
        ...SECOND,
        history: candles as unknown as KlineHistory,
      }),
    ).rejects.toThrow(TypeError);
    expect(http.requests).toHaveLength(before);
  });

  it('a spread copy throws a TypeError before any GET', async () => {
    const { rest, http } = adapter(new FakeRest());
    const history = await firstHistory(rest);
    const before = http.requests.length;

    await expect(
      rest.closedKlines({ ...SECOND, history: { ...history } }),
    ).rejects.toThrow(TypeError);
    expect(http.requests).toHaveLength(before);
  });

  it.each([
    ['another symbol', { symbol: 'ETHUSDT' }],
    [
      'another interval',
      {
        interval: '1h' as const,
        fromMs: ANCHOR_MS - 4 * 4 * STEP,
        toMs: ANCHOR_MS,
      },
    ],
  ])(
    'a history for %s throws a TypeError before any GET',
    async (_, change) => {
      const { rest, http } = adapter(new FakeRest());
      const history = await firstHistory(rest, { ...FIRST, ...change });
      const before = http.requests.length;

      await expect(rest.closedKlines({ ...SECOND, history })).rejects.toThrow(
        TypeError,
      );
      expect(http.requests).toHaveLength(before);
    },
  );

  it('a history that does not end before fromMs throws before any GET', async () => {
    const { rest, http } = adapter(new FakeRest());
    const history = await firstHistory(rest);
    const before = http.requests.length;

    await expect(rest.closedKlines({ ...FIRST, history })).rejects.toThrow(
      'history',
    );
    expect(http.requests).toHaveLength(before);
  });

  it('an UNKNOWN has no history, and the earlier history still works', async () => {
    const http = new FakeRest();
    const { rest } = adapter(http);
    const history = await firstHistory(rest);
    const firstChecked = validateCalls()[0]?.batch.checked;
    http.queue('time', {
      status: 500,
      headers: { 'x-mbx-used-weight-1m': '2' },
    });

    const failed = await rest.closedKlines({ ...SECOND, history });
    expect(failed).toEqual({
      status: 'UNKNOWN',
      reason: 'http_error',
      httpStatus: 500,
    });
    expect(failed).not.toHaveProperty('history');

    const result = ok(await rest.closedKlines({ ...SECOND, history }));
    expect(validateCalls()[1]?.history).toEqual(firstChecked);
    expect(result.candles).toHaveLength(4);
    // Window 4 needs 5 earlier bars: the history gives 4, so only the first
    // bar of this call is unjudged, as in one batch over all eight.
    expect(result.unjudged).toEqual([ANCHOR_MS + 4 * STEP]);
  });

  it('the history holds the last max(window + 1, checked) candles, bound to its pair', async () => {
    const { rest } = adapter(new FakeRest());

    const history = await firstHistory(rest);

    expect(history).toEqual({ symbol: 'BTCUSDT', interval: '15m', size: 4 });
    expect(Object.isFrozen(history)).toBe(true);
  });
});

describe('external content is data (criterion 23)', () => {
  const contains = (text: string): string[] =>
    HOSTILE.filter(
      (hostile) =>
        text.includes(hostile) ||
        text.includes(JSON.stringify(hostile).slice(1, -1)),
    );

  it('hostile kline fields are quarantined with their raw row intact', async () => {
    const served = restJsonRows();
    const planted = HOSTILE.slice(0, 6).map((text, index) => {
      const row = [...(served[index] as unknown[])];
      row[5] = text;
      return row;
    });
    const http = new FakeRest().queue('klines', {
      status: 200,
      body: [...planted, ...served.slice(6)],
      headers: { 'x-mbx-used-weight-1m': '3' },
    });
    const { rest } = adapter(http);

    const result = ok(await rest.closedKlines(EIGHT));

    expect(result.quarantined).toHaveLength(6);
    result.quarantined.forEach((record, index) => {
      expect(record.reason).toBe('bad_number');
      expect(record.raw).toEqual(planted[index]);
    });
  });

  const unknowns: [string, (http: FakeRest) => void][] = [
    ...HOSTILE.map((text): [string, (http: FakeRest) => void] => [
      `exchangeInfo status ${JSON.stringify(text)}`,
      (http) => {
        const body = exchangeInfoFixture();
        const symbols = body.symbols as Record<string, unknown>[];
        http.queue('exchangeInfo', {
          status: 200,
          body: { ...body, symbols: [{ ...symbols[0], status: text }] },
          headers: { 'x-mbx-used-weight-1m': '20' },
        });
      },
    ]),
    ...HOSTILE.map((text): [string, (http: FakeRest) => void] => [
      `an error body and headers ${JSON.stringify(text)}`,
      (http) => {
        http.queue('exchangeInfo', {
          status: 429,
          body: text,
          headers: { 'x-mbx-used-weight-1m': text, 'retry-after': text },
        });
      },
    ]),
    ...HOSTILE.map((text): [string, (http: FakeRest) => void] => [
      `a 200 body ${JSON.stringify(text)}`,
      (http) => {
        http.queue('exchangeInfo', { status: 200, body: text });
        http.queue('time', { status: 200, body: text });
        http.queue('klines', { status: 200, body: text });
      },
    ]),
    ...HOSTILE.map((text): [string, (http: FakeRest) => void] => [
      `a 418 with headers ${JSON.stringify(text)}`,
      (http) => {
        http.queue('time', {
          status: 418,
          body: text,
          headers: { 'x-mbx-used-weight-1m': text, 'retry-after': text },
        });
      },
    ]),
  ];

  it.each(unknowns)('%s: no UNKNOWN result carries it', async (_, plant) => {
    const http = new FakeRest();
    plant(http);
    const { rest } = adapter(http);

    const info = await rest.exchangeInfo('BTCUSDT');
    const klines = await rest.closedKlines(EIGHT);
    const results = [info, klines].filter((result) => result.status !== 'OK');

    expect(results.length).toBeGreaterThan(0);
    for (const result of results) {
      expect(contains(JSON.stringify(result))).toEqual([]);
    }
  });

  it('a 429 with hostile headers blocks for backoffWithoutRetryAfterMs', async () => {
    const http = new FakeRest().queue('time', {
      status: 429,
      headers: { 'retry-after': HOSTILE[5] as string },
    });
    const { rest } = adapter(http);

    expect(await rest.closedKlines(EIGHT)).toEqual({
      status: 'UNKNOWN',
      reason: 'rate_limited',
      httpStatus: 429,
      retryAfterMs: testOptions().backoffWithoutRetryAfterMs,
    });
  });

  it.each(HOSTILE)('no thrown error quotes %j', async (text) => {
    const { rest } = adapter(new FakeRest());
    const errors = await Promise.all([
      rest.exchangeInfo(text).catch((error: unknown) => error),
      rest
        .closedKlines({ ...EIGHT, symbol: text })
        .catch((error: unknown) => error),
      rest
        .closedKlines({ ...EIGHT, interval: text as '15m' })
        .catch((error: unknown) => error),
    ]);

    for (const error of errors) {
      expect(error).toBeInstanceOf(Error);
      expect(contains(String((error as Error).message))).toEqual([]);
      expect(contains(JSON.stringify(error))).toEqual([]);
    }
  });

  it('the helper finds a planted string, raw or JSON-escaped', () => {
    expect(contains(JSON.stringify({ x: HOSTILE[2] }))).toEqual([HOSTILE[2]]);
    expect(contains(`x${HOSTILE[5] as string}`)).toEqual([HOSTILE[5]]);
  });
});
