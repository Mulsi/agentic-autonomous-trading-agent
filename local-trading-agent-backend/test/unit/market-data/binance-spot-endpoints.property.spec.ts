import fc from 'fast-check';
import {
  BINANCE_SPOT_REST_ORIGIN as ORIGIN,
  KLINES_MAX_LIMIT,
  exchangeInfoUrl,
  isAllowedRestUrl,
  klinesUrl,
  timeUrl,
} from '../../../src/market-data/binance-spot-endpoints.js';
import type { KlineInterval } from '../../../src/market-data/normalizer.js';

// S1c criterion 4. The oracle here parses a URL its own way, loosely, and
// asks the builders to reproduce it byte for byte.

const RUNS = { numRuns: 600 };

const symbol = fc
  .stringMatching(/^[A-Z0-9]{1,20}$/)
  .map((base) => `${base}USDT`);
const interval = fc.constantFrom<KlineInterval>('15m', '1h', '4h', '1d');
const time = fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER });
const klinesQuery = fc
  .record({
    symbol,
    interval,
    a: time,
    b: time,
    limit: fc.integer({ min: 1, max: KLINES_MAX_LIMIT }),
  })
  .map(({ a, b, ...rest }) => ({
    ...rest,
    startTime: Math.min(a, b),
    endTime: Math.max(a, b),
  }));

const allowedUrl = fc.oneof(
  fc.constant(timeUrl()),
  symbol.map((value) => exchangeInfoUrl(value)),
  klinesQuery.map((query) => klinesUrl(query)),
);

/** The builder's output for the parts of `url`, or undefined. */
function reproduced(url: string): string | undefined {
  const attempt = (build: () => string): string | undefined => {
    try {
      return build();
    } catch {
      return undefined;
    }
  };
  if (url === timeUrl()) return url;
  const [head, query, ...extra] = url.split('?');
  if (query === undefined || extra.length > 0) return undefined;
  const values = new Map<string, string>();
  const names: string[] = [];
  for (const pair of query.split('&')) {
    const at = pair.indexOf('=');
    if (at === -1) return undefined;
    names.push(pair.slice(0, at));
    values.set(pair.slice(0, at), pair.slice(at + 1));
  }
  if (head === `${ORIGIN}/api/v3/exchangeInfo` && names.length === 1) {
    return attempt(() => exchangeInfoUrl(values.get('symbol')));
  }
  if (head === `${ORIGIN}/api/v3/klines` && names.length === 5) {
    return attempt(() =>
      klinesUrl({
        symbol: values.get('symbol') as string,
        interval: values.get('interval') as KlineInterval,
        startTime: Number(values.get('startTime')),
        endTime: Number(values.get('endTime')),
        limit: Number(values.get('limit')),
      }),
    );
  }
  return undefined;
}

const PRINTABLE = fc.constantFrom(
  ...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/?&=.:%#@-_+ '.split(
    '',
  ),
);

/** An allowed URL with one character inserted, deleted or changed. */
const mutated = fc
  .record({
    url: allowedUrl,
    kind: fc.constantFrom('insert', 'delete', 'change'),
    at: fc.nat(),
    char: PRINTABLE,
  })
  .map(({ url, kind, at, char }) => {
    const index = at % (url.length + (kind === 'insert' ? 1 : 0));
    if (kind === 'insert') return url.slice(0, index) + char + url.slice(index);
    if (kind === 'delete') return url.slice(0, index) + url.slice(index + 1);
    return url.slice(0, index) + char + url.slice(index + 1);
  });

describe('the allow-list grammar (criterion 4, property)', () => {
  it('allows every URL a builder makes from valid arguments', () => {
    fc.assert(
      fc.property(allowedUrl, (url) => {
        expect(isAllowedRestUrl(url)).toBe(true);
      }),
      RUNS,
    );
  });

  it('allows an arbitrary string only when a builder reproduces it', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          fc.string().map((tail) => `${ORIGIN}${tail}`),
          fc.string().map((tail) => `${ORIGIN}/api/v3/${tail}`),
          fc.string().map((tail) => `${ORIGIN}/api/v3/klines?${tail}`),
        ),
        (url) => {
          if (isAllowedRestUrl(url)) expect(reproduced(url)).toBe(url);
        },
      ),
      RUNS,
    );
  });

  it('allows a one-character mutation only when a builder reproduces it', () => {
    let allowed = 0;
    fc.assert(
      fc.property(mutated, (url) => {
        const verdict = isAllowedRestUrl(url);
        expect(verdict).toBe(reproduced(url) === url);
        if (verdict) allowed += 1;
      }),
      { numRuns: 2000 },
    );
    // Some mutations (a digit changed in a time) stay valid URLs.
    expect(allowed).toBeGreaterThan(0);
  });
});
