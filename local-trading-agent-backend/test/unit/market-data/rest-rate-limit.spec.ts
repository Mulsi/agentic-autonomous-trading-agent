import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  parseLiveConfig,
  readLiveConfig,
} from '../../../src/market-data/live-config.js';
import {
  admit,
  ceiling,
  initialRateLimitState,
  observe,
  parseRetryAfter,
  parseSpotRestOptions,
  parseUsedWeight,
  usedWeight,
  WEIGHT_WINDOW_MS,
  withExchangeLimit,
  type Observation,
  type RateLimitState,
} from '../../../src/market-data/rest-rate-limit.js';
import { appRoot, readAppFile } from '../../fixtures/repo.js';

// S1c criteria 8 to 11: the pure limiter.

const VALID = {
  maxUsedWeight1m: 100,
  weights: { time: 1, exchangeInfo: 20, klines: 2, bookTicker: 2 },
  backoffWithoutRetryAfterMs: 120_000,
  closeDelayMs: 1000,
};

/** VALID with `path` set to `value`, or removed when `value` is `remove`. */
function withField(path: string, value: unknown): unknown {
  const copy = structuredClone(VALID) as Record<string, unknown>;
  const keys = path.split('.');
  const parent = (keys.length === 2 ? copy[keys[0] as string] : copy) as Record<
    string,
    unknown
  >;
  const key = keys.at(-1) as string;
  if (value === REMOVE) delete parent[key];
  else parent[key] = value;
  return copy;
}
const REMOVE = Symbol('remove');

const FIELDS = [
  'maxUsedWeight1m',
  'weights.time',
  'weights.exchangeInfo',
  'weights.klines',
  'backoffWithoutRetryAfterMs',
  'closeDelayMs',
];

function expectThrowNaming(input: unknown, name: string): void {
  expect(() => parseSpotRestOptions(input)).toThrow(name);
}

describe('options are required (criterion 8)', () => {
  it('accepts a full set and returns it', () => {
    expect(parseSpotRestOptions(VALID)).toEqual(VALID);
  });

  it.each(FIELDS)('throws naming %s when it is left out', (field) => {
    expectThrowNaming(withField(field, REMOVE), field);
  });

  it('throws when weights is left out', () => {
    expectThrowNaming(withField('weights', REMOVE), 'weights');
  });

  it.each([
    ['extra', 'extra'],
    ['weights.extra', 'weights.extra'],
  ])('throws naming the unknown key %s', (path, name) => {
    expectThrowNaming(withField(path, 1), name);
  });

  it.each(
    FIELDS.flatMap((field) =>
      [0, -1, 1.5, '5', 2 ** 53, Number.NaN].map(
        (value) => [field, value] as const,
      ),
    ),
  )('throws naming %s for %j', (field, value) => {
    expectThrowNaming(withField(field, value), field);
  });

  it('throws naming closeDelayMs for 900 000', () => {
    expectThrowNaming(withField('closeDelayMs', 900_000), 'closeDelayMs');
    expect(parseSpotRestOptions(withField('closeDelayMs', 899_999))).toEqual(
      expect.objectContaining({ closeDelayMs: 899_999 }),
    );
  });

  it('throws naming maxUsedWeight1m below weights.time + weights.klines', () => {
    expectThrowNaming(withField('maxUsedWeight1m', 2), 'maxUsedWeight1m');
    expect(parseSpotRestOptions(withField('maxUsedWeight1m', 3))).toEqual(
      expect.objectContaining({ maxUsedWeight1m: 3 }),
    );
  });

  it.each([undefined, null, 'x', []])('throws for %j', (input) => {
    expect(() => parseSpotRestOptions(input)).toThrow(RangeError);
  });

  it.each([
    'src/market-data/rest-rate-limit.ts',
    'src/market-data/binance-spot.ts',
  ])('%s has no default, catch or ?? on any option', (path) => {
    const text = readAppFile(path);

    expect(text).not.toContain('.default(');
    expect(text).not.toContain('.catch(');
    for (const name of [
      'maxUsedWeight1m',
      'time',
      'exchangeInfo',
      'klines',
      'backoffWithoutRetryAfterMs',
      'closeDelayMs',
      'weights',
      'options',
    ]) {
      expect(text).not.toMatch(new RegExp(`\\b${name}\\b[^\\n;]*\\?\\?`));
    }
  });
});

describe('header parsing (criterion 9)', () => {
  it.each(['0', '7', '999999999'])('reads %j', (value) => {
    expect(parseUsedWeight(value)).toBe(Number(value));
    expect(parseRetryAfter(value)).toBe(Number(value));
  });

  it.each([
    '',
    '-1',
    '1.5',
    '1e3',
    ' 5',
    '5 ',
    '0x10',
    '1234567890',
    'Wed, 21 Oct 2026 07:28:00 GMT',
    undefined,
  ])('treats %j as unreadable', (value) => {
    expect(parseUsedWeight(value)).toBeUndefined();
    expect(parseRetryAfter(value)).toBeUndefined();
  });
});

const BACKOFF = 120_000;
const T0 = 1_000_000;

const response = (
  status: number,
  usedWeight?: string,
  retryAfter?: string,
): Observation => ({ kind: 'response', status, usedWeight, retryAfter });

function reading(used: string, atMs = T0, max = 100): RateLimitState {
  return observe(initialRateLimitState(max), response(200, used), atMs, BACKOFF)
    .state;
}

describe('admission and window (criterion 10)', () => {
  it('admits cost 3 at used 97 under a ceiling of 100, and refuses it at 98', () => {
    expect(admit(reading('97'), 3, T0 + 10).admitted).toBe(true);

    expect(admit(reading('98'), 3, T0 + 10)).toEqual({
      admitted: false,
      reason: 'weight_budget',
      retryAfterMs: WEIGHT_WINDOW_MS - 10,
    });
  });

  it('adds an admitted cost to the count until the next reading', () => {
    const admitted = admit(reading('90'), 3, T0 + 1);

    expect(admitted.admitted && usedWeight(admitted.state, T0 + 1)).toBe(93);
  });

  it('a later readable header replaces the count, lower or higher', () => {
    let state = reading('50');
    state = observe(state, response(200, '10'), T0 + 5, BACKOFF).state;
    expect(usedWeight(state, T0 + 5)).toBe(10);
    state = observe(state, response(200, '99'), T0 + 6, BACKOFF).state;
    expect(usedWeight(state, T0 + 6)).toBe(99);
  });

  it('the count falls to 0 exactly 60 000 ms after the last reading', () => {
    const state = reading('100');

    expect(usedWeight(state, T0 + 59_999)).toBe(100);
    expect(admit(state, 1, T0 + 59_999)).toEqual({
      admitted: false,
      reason: 'weight_budget',
      retryAfterMs: 1,
    });
    expect(usedWeight(state, T0 + 60_000)).toBe(0);
    expect(admit(state, 100, T0 + 60_000).admitted).toBe(true);
  });

  it.each([
    ['a 2xx with no header', response(200)],
    ['a 2xx with an unreadable header', response(200, '1.5')],
    ['a timeout or network failure', { kind: 'failure' } satisfies Observation],
  ])('%s sets the count to the ceiling for 60 000 ms', (_, observation) => {
    const observed = observe(
      initialRateLimitState(100),
      observation,
      T0,
      BACKOFF,
    );

    expect(observed.weightSource).toBe('none');
    expect(usedWeight(observed.state, T0 + 59_999)).toBe(100);
    expect(admit(observed.state, 1, T0 + 59_999).admitted).toBe(false);
    expect(admit(observed.state, 1, T0 + 60_000).admitted).toBe(true);
  });

  it('a readable header is weightSource header', () => {
    expect(
      observe(initialRateLimitState(100), response(200, '3'), T0, BACKOFF)
        .weightSource,
    ).toBe('header');
  });

  it('the exchange limit lowers the ceiling but never raises it', () => {
    const state = initialRateLimitState(100);

    expect(ceiling(state)).toBe(100);
    expect(ceiling(withExchangeLimit(state, 50))).toBe(50);
    expect(ceiling(withExchangeLimit(state, 200))).toBe(100);
    expect(admit(withExchangeLimit(state, 50), 51, T0).admitted).toBe(false);
    expect(admit(withExchangeLimit(state, 50), 50, T0).admitted).toBe(true);
  });
});

describe('429 and 418 (criterion 11)', () => {
  it.each([
    [429, 'rate_limited'],
    [418, 'ip_banned'],
  ] as const)(
    'a %d with Retry-After 7 blocks every operation for exactly 7 000 ms',
    (status, reason) => {
      const state = observe(
        initialRateLimitState(100),
        response(status, '1', '7'),
        T0,
        BACKOFF,
      ).state;

      expect(admit(state, 1, T0 + 6_999)).toEqual({
        admitted: false,
        reason,
        retryAfterMs: 1,
      });
      expect(admit(state, 1, T0)).toEqual({
        admitted: false,
        reason,
        retryAfterMs: 7_000,
      });
      expect(admit(state, 1, T0 + 7_000).admitted).toBe(true);
    },
  );

  it.each([undefined, 'soon', '1.5', 'Wed, 21 Oct 2026 07:28:00 GMT'])(
    'an unreadable Retry-After (%j) blocks for backoffWithoutRetryAfterMs',
    (retryAfter) => {
      const state = observe(
        initialRateLimitState(100),
        response(429, '1', retryAfter),
        T0,
        BACKOFF,
      ).state;

      expect(admit(state, 1, T0 + BACKOFF - 1)).toEqual({
        admitted: false,
        reason: 'rate_limited',
        retryAfterMs: 1,
      });
      expect(admit(state, 1, T0 + BACKOFF).admitted).toBe(true);
    },
  );

  it('a second 429 with a shorter Retry-After does not shorten the block', () => {
    let state = observe(
      initialRateLimitState(100),
      response(429, '1', '60'),
      T0,
      BACKOFF,
    ).state;
    state = observe(state, response(429, '1', '2'), T0 + 1_000, BACKOFF).state;

    expect(admit(state, 1, T0 + 59_999)).toEqual({
      admitted: false,
      reason: 'rate_limited',
      retryAfterMs: 1,
    });
    expect(admit(state, 1, T0 + 60_000).admitted).toBe(true);
  });

  it('a later 418 extends a 429 block and takes its reason', () => {
    let state = observe(
      initialRateLimitState(100),
      response(429, '1', '5'),
      T0,
      BACKOFF,
    ).state;
    state = observe(state, response(418, '1', '30'), T0 + 1, BACKOFF).state;

    expect(admit(state, 1, T0 + 10_000)).toEqual(
      expect.objectContaining({ admitted: false, reason: 'ip_banned' }),
    );
  });

  it('a block wins over the weight budget', () => {
    const state = observe(
      initialRateLimitState(100),
      response(429, '100', '7'),
      T0,
      BACKOFF,
    ).state;

    expect(admit(state, 1, T0 + 1)).toEqual(
      expect.objectContaining({ reason: 'rate_limited' }),
    );
  });

  it('other statuses set no block', () => {
    for (const status of [200, 400, 403, 451, 500, 503]) {
      const state = observe(
        initialRateLimitState(100),
        response(status, '1', '7'),
        T0,
        BACKOFF,
      ).state;
      expect(state.block).toBeUndefined();
      expect(admit(state, 1, T0).admitted).toBe(true);
    }
  });
});

// M1: the committed example carries Binance's published weights, and the
// loader refuses to run while an outlier value is still a placeholder.

const EXAMPLE = join(appRoot, 'config/market-data.example.json');

function example(): { outlier: Record<string, unknown> } {
  return JSON.parse(readFileSync(EXAMPLE, 'utf8')) as {
    outlier: Record<string, unknown>;
  };
}

describe('the market-data config (M1)', () => {
  it('refuses the committed example while its outlier values are placeholders', () => {
    expect(() => readLiveConfig(EXAMPLE, readFileSync)).toThrow(
      'config outlier.window is a placeholder: a human must set it',
    );
    const halfSet = example();
    halfSet.outlier.window = 20;
    expect(() => parseLiveConfig(halfSet)).toThrow(
      'config outlier.maxRangeMultiple is a placeholder',
    );
  });

  it('accepts the example once a human sets the outlier values', () => {
    const set = example();
    set.outlier = { window: 20, maxRangeMultiple: 8 };

    expect(parseLiveConfig(set)).toEqual({
      spotRest: {
        maxUsedWeight1m: 6000,
        weights: { time: 1, exchangeInfo: 20, klines: 2, bookTicker: 2 },
        backoffWithoutRetryAfterMs: 120000,
        closeDelayMs: 2000,
      },
      outlier: { window: 20, maxRangeMultiple: 8 },
    });
  });

  it('refuses a multiple below 1', () => {
    const set = example();
    set.outlier = { window: 20, maxRangeMultiple: 0.5 };

    expect(() => parseLiveConfig(set)).toThrow(
      'config outlier.maxRangeMultiple must be a finite number >= 1',
    );
  });
});
