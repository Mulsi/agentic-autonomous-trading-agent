import {
  exchangeInfoUrl,
  isAllowedRestUrl,
  klinesUrl,
  timeUrl,
} from '../../../src/market-data/binance-spot-endpoints.js';
import { restHttpGet } from '../../../src/market-data/rest-http.js';
import { boundedGet } from '../../../src/shared/bounded-fetch.js';
import { REFUSED_URLS } from '../../fixtures/market-data/refused-urls.js';

// S1c criterion 5: the production RestHttpGet refuses every other URL before
// get or fetch runs. Nothing here reaches the network.

const limits = { maxBytes: 1024, timeoutMs: 5000 };
const options = { pickHeaders: ['x-mbx-used-weight-1m', 'retry-after'] };

describe('the production RestHttpGet (criterion 5)', () => {
  it.each(REFUSED_URLS)(
    'refuses %s without calling get or fetch',
    async (url) => {
      const get = vi.fn(boundedGet);
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      try {
        await expect(
          restHttpGet(get).get(url, limits, options),
        ).rejects.toThrow(RangeError);
        expect(get).not.toHaveBeenCalled();
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(isAllowedRestUrl(url)).toBe(false);
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );

  it('the refusal names no part of the URL', async () => {
    const url = `${timeUrl()}?raw-sentinel-7f3a`;
    const error = await restHttpGet(vi.fn(boundedGet))
      .get(url, limits, options)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message).not.toContain('raw-sentinel');
  });

  it.each([
    timeUrl(),
    exchangeInfoUrl('BTCUSDT'),
    klinesUrl({
      symbol: 'BTCUSDT',
      interval: '15m',
      startTime: 1790812800000,
      endTime: 1790899199999,
      limit: 96,
    }),
  ])(
    'passes %s to get with its limits and pick list unchanged',
    async (url) => {
      const get = vi.fn(() =>
        Promise.resolve({ ok: false as const, reason: 'network' as const }),
      );

      expect(await restHttpGet(get).get(url, limits, options)).toEqual({
        ok: false,
        reason: 'network',
      });
      expect(get).toHaveBeenCalledTimes(1);
      expect(get).toHaveBeenCalledWith(url, limits, options);
      const [, passedLimits, passedOptions] = get.mock.calls[0] as unknown as [
        string,
        typeof limits,
        typeof options,
      ];
      expect(passedLimits).toBe(limits);
      expect(passedOptions).toBe(options);
    },
  );
});
