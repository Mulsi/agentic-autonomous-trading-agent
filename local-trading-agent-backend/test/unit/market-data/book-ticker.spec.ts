import { bookTickerUrl } from '../../../src/market-data/binance-spot-endpoints.js';
import { Decimal } from '../../../src/shared/decimal.js';
import { adapter, FakeRest } from '../../fixtures/market-data/rest.js';

// M4: the bookTicker client through the S1c adapter, on the fake HTTP layer
// (no network). Same limiter, no retries, and a bad quote is UNKNOWN.

describe('SpotRest.bookTicker', () => {
  it('reads the best bid and ask exactly, from one allowed URL', async () => {
    const { rest, http, clocks } = adapter(new FakeRest());

    const result = await rest.bookTicker('BTCUSDT');

    expect(result).toEqual({
      status: 'OK',
      symbol: 'BTCUSDT',
      bid: new Decimal('60000'),
      bidQty: new Decimal('1.5'),
      ask: new Decimal('60000.01'),
      askQty: new Decimal('2'),
      receivedAtMs: clocks.wall,
      weightSource: 'header',
    });
    expect(http.urls()).toEqual([bookTickerUrl('BTCUSDT')]);
  });

  it.each([
    ['a crossed book', { bidPrice: '2', askPrice: '1' }],
    ['a zero bid', { bidPrice: '0', askPrice: '1' }],
    ['a number price', { bidPrice: 1, askPrice: '2' }],
  ])('%s is UNKNOWN', async (_label, prices) => {
    const http = new FakeRest().queue('bookTicker', {
      status: 200,
      body: { symbol: 'BTCUSDT', bidQty: '1', askQty: '1', ...prices },
    });
    const { rest } = adapter(http);

    const result = await rest.bookTicker('BTCUSDT');

    expect(result.status).toBe('UNKNOWN');
  });

  it('a 500 is UNKNOWN with one request and no retry', async () => {
    const http = new FakeRest().queue('bookTicker', { status: 500 });
    const { rest } = adapter(http);

    expect(await rest.bookTicker('BTCUSDT')).toEqual({
      status: 'UNKNOWN',
      reason: 'http_error',
      httpStatus: 500,
    });
    expect(http.urls()).toHaveLength(1);
  });
});
