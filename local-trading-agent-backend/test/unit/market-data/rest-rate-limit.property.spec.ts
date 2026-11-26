import fc from 'fast-check';
import {
  createSpotRest,
  type ClosedKlinesResult,
  type ExchangeInfoResult,
} from '../../../src/market-data/binance-spot.js';
import type { RestHttpGet } from '../../../src/market-data/rest-http.js';
import type { SpotRestOptions } from '../../../src/market-data/rest-rate-limit.js';
import {
  ANCHOR_MS,
  FIFTEEN_MINUTES_MS as STEP,
} from '../../fixtures/market-data/klines.js';
import {
  answer,
  exchangeInfoFixture,
  FakeClocks,
  restJsonRows,
  type Endpoint,
  type RestReply,
} from '../../fixtures/market-data/rest.js';

// S1c criterion 12. Generated operations, responses and monotonic clock steps
// drive one adapter. A model written from the spec predicts, before each
// operation, whether it may send a request at all, and after each response,
// what the limiter must believe. The fake counts every GET.

type Status = 200 | 400 | 418 | 429 | 500 | 'timeout' | 'network';
type HeaderValue = { kind: 'absent' } | { kind: 'value'; value: string };

interface GeneratedReply {
  readonly status: Status;
  readonly usedWeight: HeaderValue;
  readonly retryAfter: HeaderValue;
}

const header = (max: number) =>
  fc.oneof(
    fc.constant<HeaderValue>({ kind: 'absent' }),
    fc
      .integer({ min: 0, max })
      .map((value): HeaderValue => ({ kind: 'value', value: String(value) })),
    fc
      .constantFrom('1.5', 'abc', '', ' 5', '-1', '0x10', '1234567890', '1e3')
      .map((value): HeaderValue => ({ kind: 'value', value })),
  );

const replyArb = fc.record({
  status: fc.constantFrom<Status>(
    200,
    200,
    200,
    200,
    400,
    418,
    429,
    500,
    'timeout',
    'network',
  ),
  usedWeight: header(220),
  retryAfter: header(90),
});

const operation = fc.record({
  kind: fc.constantFrom('klines', 'klines', 'exchangeInfo'),
  advanceMs: fc.oneof(
    fc.integer({ min: 0, max: 2_000 }),
    fc.integer({ min: 0, max: 70_000 }),
    fc.constantFrom(0, 59_999, 60_000, 7_000, 1),
  ),
});

const scenario = fc
  .record({
    time: fc.integer({ min: 1, max: 3 }),
    klines: fc.integer({ min: 1, max: 5 }),
    exchangeInfo: fc.integer({ min: 1, max: 40 }),
    extra: fc.integer({ min: 0, max: 150 }),
    backoff: fc.integer({ min: 1, max: 90_000 }),
    exchangeLimit: fc.integer({ min: 1, max: 200 }),
    replies: fc.array(replyArb, { minLength: 1, maxLength: 60 }),
    operations: fc.array(operation, { minLength: 1, maxLength: 40 }),
  })
  .map((input) => ({
    ...input,
    options: {
      maxUsedWeight1m: input.time + input.klines + input.extra,
      weights: {
        time: input.time,
        exchangeInfo: input.exchangeInfo,
        klines: input.klines,
        // M4: not exercised by this model's operations.
        bookTicker: 2,
      },
      backoffWithoutRetryAfterMs: input.backoff,
      closeDelayMs: 1000,
    } satisfies SpotRestOptions,
  }));

const SERVER_TIME = ANCHOR_MS + 2 * 24 * 60 * 60 * 1000;
const READABLE = /^[0-9]{1,9}$/;

interface Served {
  readonly endpoint: Endpoint;
  readonly reply: GeneratedReply;
  readonly atMs: number;
}

/** Serves the generated replies in turn, with a valid body for each endpoint. */
class ScriptedRest implements RestHttpGet {
  readonly served: Served[] = [];
  private next = 0;

  constructor(
    private readonly replies: readonly GeneratedReply[],
    private readonly clock: () => number,
    private readonly exchangeLimit: number,
  ) {}

  get(
    url: string,
    limits: { maxBytes: number; timeoutMs: number },
    options: { pickHeaders: readonly string[] },
  ) {
    const path = url.split('?')[0] ?? '';
    const endpoint: Endpoint = path.endsWith('/time')
      ? 'time'
      : path.endsWith('/exchangeInfo')
        ? 'exchangeInfo'
        : 'klines';
    const reply = this.replies[
      this.next % this.replies.length
    ] as GeneratedReply;
    this.next += 1;
    this.served.push({ endpoint, reply, atMs: this.clock() });

    if (reply.status === 'timeout' || reply.status === 'network') {
      return Promise.resolve(answer({ fail: reply.status }, limits, options));
    }
    const headers: Record<string, string> = {};
    if (reply.usedWeight.kind === 'value') {
      headers['x-mbx-used-weight-1m'] = reply.usedWeight.value;
    }
    if (reply.retryAfter.kind === 'value') {
      headers['retry-after'] = reply.retryAfter.value;
    }
    const fixture = exchangeInfoFixture();
    const limitsList = fixture.rateLimits as Record<string, unknown>[];
    const body =
      endpoint === 'time'
        ? { serverTime: SERVER_TIME }
        : endpoint === 'exchangeInfo'
          ? {
              ...fixture,
              rateLimits: [
                { ...limitsList[0], limit: this.exchangeLimit },
                ...limitsList.slice(1),
              ],
            }
          : restJsonRows();
    const generated: RestReply = { status: reply.status, body, headers };
    return Promise.resolve(answer(generated, limits, options));
  }
}

/** The limiter as the spec describes it, kept by the test. */
class Model {
  reading = 0;
  readingAtMs: number | undefined;
  blockUntilMs = Number.NEGATIVE_INFINITY;
  blockReason: 'rate_limited' | 'ip_banned' | undefined;
  exchangeLimit: number | undefined;

  constructor(private readonly options: SpotRestOptions) {}

  ceiling(): number {
    return this.exchangeLimit === undefined
      ? this.options.maxUsedWeight1m
      : Math.min(this.options.maxUsedWeight1m, this.exchangeLimit);
  }

  used(nowMs: number): number {
    return this.readingAtMs !== undefined && nowMs - this.readingAtMs < 60_000
      ? this.reading
      : 0;
  }

  /** The refusal reason at `nowMs` for `cost`, or undefined when admitted. */
  refusal(cost: number, nowMs: number): string | undefined {
    if (nowMs < this.blockUntilMs) return this.blockReason;
    if (this.used(nowMs) + cost > this.ceiling()) return 'weight_budget';
    return undefined;
  }

  observe(served: Served, exchangeLimit: number): void {
    const { reply, atMs } = served;
    const failed = reply.status === 'timeout' || reply.status === 'network';
    const weight =
      !failed &&
      reply.usedWeight.kind === 'value' &&
      READABLE.test(reply.usedWeight.value)
        ? Number(reply.usedWeight.value)
        : undefined;
    this.reading = weight ?? this.ceiling();
    this.readingAtMs = atMs;
    if (reply.status === 429 || reply.status === 418) {
      const seconds =
        reply.retryAfter.kind === 'value' &&
        READABLE.test(reply.retryAfter.value)
          ? Number(reply.retryAfter.value)
          : undefined;
      const until =
        atMs +
        (seconds === undefined
          ? this.options.backoffWithoutRetryAfterMs
          : seconds * 1000);
      if (until > this.blockUntilMs) {
        this.blockUntilMs = until;
        this.blockReason = reply.status === 429 ? 'rate_limited' : 'ip_banned';
      }
    }
    if (served.endpoint === 'exchangeInfo' && reply.status === 200) {
      this.exchangeLimit = exchangeLimit;
    }
  }
}

const EIGHT = {
  symbol: 'BTCUSDT',
  interval: '15m' as const,
  fromMs: ANCHOR_MS,
  toMs: ANCHOR_MS + 8 * STEP,
  outlier: { window: 4, maxRangeMultiple: 1000 },
};

describe('the limiter never sends what the spec forbids (criterion 12, property)', () => {
  it('admits exactly what the model admits, never during a block, and never retries', async () => {
    let refusals = 0;
    let blocked = 0;
    await fc.assert(
      fc.asyncProperty(scenario, async (input) => {
        const clocks = new FakeClocks();
        const http = new ScriptedRest(
          input.replies,
          clocks.monotonicMs,
          input.exchangeLimit,
        );
        const rest = createSpotRest(
          {
            http,
            monotonicMs: clocks.monotonicMs,
            wallClockMs: clocks.wallClockMs,
          },
          input.options,
        );
        const model = new Model(input.options);
        const { weights } = input.options;
        let expectedGets = 0;

        for (const op of input.operations) {
          clocks.advance(op.advanceMs);
          const now = clocks.monotonic;
          const cost =
            op.kind === 'klines'
              ? weights.time + weights.klines
              : weights.exchangeInfo;
          const refusal = model.refusal(cost, now);
          const before = http.served.length;

          const result: ClosedKlinesResult | ExchangeInfoResult =
            op.kind === 'klines'
              ? await rest.closedKlines(EIGHT)
              : await rest.exchangeInfo('BTCUSDT');
          const made = http.served.slice(before);

          // Nothing is sent while blocked or over budget.
          if (refusal !== undefined) {
            refusals += 1;
            if (refusal !== 'weight_budget') blocked += 1;
            expect(made).toEqual([]);
            expect(result).toEqual(
              expect.objectContaining({ status: 'UNKNOWN', reason: refusal }),
            );
            continue;
          }

          const [first, second, ...rest_] = made;
          expect(rest_).toEqual([]);
          expect(first?.endpoint).toBe(
            op.kind === 'klines' ? 'time' : 'exchangeInfo',
          );
          expect((first as Served).atMs).toBeGreaterThanOrEqual(
            model.blockUntilMs,
          );
          model.observe(first as Served, input.exchangeLimit);
          expectedGets += 1;

          if (op.kind === 'exchangeInfo') {
            expect(second).toBeUndefined();
            continue;
          }
          // Klines only after a good time answer, and only within budget.
          const klinesAllowed =
            first?.reply.status === 200 &&
            model.refusal(weights.klines, now) === undefined;
          if (!klinesAllowed) {
            expect(second).toBeUndefined();
            expect(result.status).toBe('UNKNOWN');
            continue;
          }
          expect(second?.endpoint).toBe('klines');
          model.observe(second as Served, input.exchangeLimit);
          expectedGets += 1;
          expect(result.status).toBe(
            second?.reply.status === 200 ? 'OK' : 'UNKNOWN',
          );
        }

        expect(http.served).toHaveLength(expectedGets);
      }),
      { numRuns: 600 },
    );
    // The generators reach both kinds of refusal.
    expect(refusals).toBeGreaterThan(0);
    expect(blocked).toBeGreaterThan(0);
  });
});
