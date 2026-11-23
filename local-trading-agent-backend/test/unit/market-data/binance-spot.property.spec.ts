import fc from 'fast-check';
import {
  type ClosedKlinesOk,
  type KlineHistory,
} from '../../../src/market-data/binance-spot.js';
import {
  INTERVAL_MS,
  type KlineInterval,
} from '../../../src/market-data/normalizer.js';
import {
  validateKlines,
  type QuarantineRecord,
} from '../../../src/market-data/validator.js';
import { ANCHOR_MS, msRow } from '../../fixtures/market-data/klines.js';
import { price } from '../../fixtures/market-data/bulk.js';
import {
  adapter,
  FakeClocks,
  FakeRest,
  testOptions,
} from '../../fixtures/market-data/rest.js';

// S1c criteria 15 and 21 (properties), over the fake RestHttpGet.

const INTERVALS: KlineInterval[] = ['15m', '1h', '4h', '1d'];
const DAY = INTERVAL_MS['1d'];

/** A plain valid row at `openTimeMs`, with prices from integer hundredths. */
function row(openTimeMs: number, stepMs: number, cents: number): unknown[] {
  return msRow(openTimeMs, stepMs, {
    open: price(cents),
    high: price(cents + 20),
    low: price(cents - 20),
    close: price(cents + 5),
  });
}

describe('closed by exchange time (criterion 15, property)', () => {
  const input = fc.record({
    interval: fc.constantFrom(...INTERVALS),
    fromSlot: fc.integer({ min: 0, max: 200 }),
    slots: fc.integer({ min: 1, max: 300 }),
    serverOffsetMs: fc.integer({ min: -2 * DAY, max: 400 * DAY }),
    closeDelayMs: fc.integer({ min: 1, max: INTERVAL_MS['15m'] - 1 }),
    formingBar: fc.boolean(),
  });

  it('never requests or returns a bar that has not closed by serverTime - closeDelayMs', async () => {
    await fc.assert(
      fc.asyncProperty(input, async (generated) => {
        const { interval, fromSlot, slots, closeDelayMs } = generated;
        const step = INTERVAL_MS[interval];
        const fromMs = ANCHOR_MS + fromSlot * step;
        const toMs = fromMs + slots * step;
        const serverTimeMs = fromMs + generated.serverOffsetMs;
        const asOfMs = serverTimeMs - closeDelayMs;
        const boundary = Math.floor(asOfMs / step) * step;

        const http = new FakeRest();
        http.serverTimeMs = serverTimeMs;
        // Bars well past the request, as an exchange would hold them.
        http.series = Array.from({ length: slots + 3 }, (_, index) =>
          row(fromMs + index * step, step, 6_000_000 + index),
        );
        if (generated.formingBar && boundary > fromMs && boundary < toMs) {
          // The server slips the forming bar in, in place of the last row.
          const original = http.defaultReply.bind(http);
          http.defaultReply = (endpoint, url) => {
            const reply = original(endpoint, url);
            if (endpoint !== 'klines' || !('body' in reply)) return reply;
            const rows = reply.body as unknown[][];
            return {
              ...reply,
              body: [...rows.slice(0, -1), row(boundary, step, 6_100_000)],
            };
          };
        }
        const { rest } = adapter(
          http,
          new FakeClocks(),
          testOptions({ closeDelayMs }),
        );

        const result = await rest.closedKlines({
          symbol: 'BTCUSDT',
          interval,
          fromMs,
          toMs,
          outlier: { window: 4, maxRangeMultiple: 1000 },
        });

        expect(result.status).toBe('OK');
        const ok = result as ClosedKlinesOk;
        for (const url of http.urls().slice(1)) {
          const endTime = Number(/&endTime=([0-9]+)&/.exec(url)?.[1]);
          expect(endTime).toBeLessThan(boundary);
        }
        for (const candle of ok.candles) {
          expect(candle.closeTimeMs).toBeLessThan(asOfMs);
        }
        expect(ok.range.toMs).toBeLessThanOrEqual(toMs);
        expect(ok.range.toMs).toBeLessThanOrEqual(Math.max(fromMs, boundary));
        expect(ok.requestedRange).toEqual({ fromMs, toMs });
        expect(ok.asOfMs).toBe(asOfMs);
        expect(http.requests.length).toBe(boundary > fromMs ? 2 : 1);
      }),
      { numRuns: 500 },
    );
  });
});

describe('chained calls equal one batch (criterion 21, property)', () => {
  type Kind = 'normal' | 'spike' | 'missing' | 'malformed' | 'flat';
  const series = fc.record({
    interval: fc.constantFrom<KlineInterval>('15m', '1h'),
    window: fc.integer({ min: 1, max: 12 }),
    multiple: fc.integer({ min: 1, max: 8 }),
    bars: fc.array(
      fc.record({
        kind: fc.constantFrom<Kind>(
          'normal',
          'normal',
          'normal',
          'spike',
          'missing',
          'malformed',
          'flat',
        ),
        move: fc.integer({ min: -300, max: 300 }),
        range: fc.integer({ min: 1, max: 200 }),
      }),
      { minLength: 2, maxLength: 80 },
    ),
    cuts: fc.array(fc.integer({ min: 1, max: 79 }), { maxLength: 6 }),
  });

  function rowsFor(
    bars: readonly { kind: Kind; move: number; range: number }[],
    stepMs: number,
  ): unknown[][] {
    const rows: unknown[][] = [];
    let close = 6_000_000;
    bars.forEach((bar, slot) => {
      const open = close;
      close = open + bar.move;
      const openTimeMs = ANCHOR_MS + slot * stepMs;
      if (bar.kind === 'missing') return;
      if (bar.kind === 'malformed') {
        rows.push(
          msRow(
            openTimeMs,
            stepMs,
            {
              open: price(open),
              high: price(open),
              low: price(open),
              close: price(open),
            },
            { 1: 'broken' },
          ),
        );
        return;
      }
      if (bar.kind === 'flat') {
        close = open;
        rows.push(
          msRow(openTimeMs, stepMs, {
            open: price(open),
            high: price(open),
            low: price(open),
            close: price(open),
          }),
        );
        return;
      }
      const extra = bar.kind === 'spike' ? 50_000 : 0;
      rows.push(
        msRow(openTimeMs, stepMs, {
          open: price(open),
          close: price(close),
          high: price(Math.max(open, close) + bar.range + extra),
          low: price(Math.min(open, close) - bar.range),
        }),
      );
    });
    return rows;
  }

  const outliers = (records: readonly QuarantineRecord[]): number[] =>
    records
      .filter((record) => record.reason === 'outlier')
      .map((record) => record.openTimeMs as number);

  it('accepts, flags and leaves unjudged the same bars as one validateKlines', async () => {
    await fc.assert(
      fc.asyncProperty(
        series,
        async ({ interval, window, multiple, bars, cuts }) => {
          const step = INTERVAL_MS[interval];
          const rows = rowsFor(bars, step);
          const toSlot = bars.length;
          const http = new FakeRest();
          http.series = rows;
          http.serverTimeMs = ANCHOR_MS + 500 * DAY;
          const options = testOptions({ closeDelayMs: 1000 });
          const { rest } = adapter(http, new FakeClocks(), options);
          const outlier = { window, maxRangeMultiple: multiple };

          const edges = [
            ...new Set([0, ...cuts.filter((cut) => cut < toSlot), toSlot]),
          ].sort((a, b) => a - b);
          const chained: ClosedKlinesOk[] = [];
          let history: KlineHistory | undefined;
          for (let index = 1; index < edges.length; index += 1) {
            const result = await rest.closedKlines({
              symbol: 'BTCUSDT',
              interval,
              fromMs: ANCHOR_MS + (edges[index - 1] as number) * step,
              toMs: ANCHOR_MS + (edges[index] as number) * step,
              outlier,
              ...(history === undefined ? {} : { history }),
            });
            expect(result.status).toBe('OK');
            const ok = result as ClosedKlinesOk;
            chained.push(ok);
            history = ok.history;
          }

          const whole = validateKlines(rows, {
            symbol: 'BTCUSDT',
            interval,
            range: { fromMs: ANCHOR_MS, toMs: ANCHOR_MS + toSlot * step },
            asOfMs: http.serverTimeMs - options.closeDelayMs,
            outlier,
          });

          expect(
            chained.flatMap((ok) =>
              ok.candles.map((candle) => candle.openTimeMs),
            ),
          ).toEqual(whole.candles.map((candle) => candle.openTimeMs));
          expect(chained.flatMap((ok) => outliers(ok.quarantined))).toEqual(
            outliers(whole.quarantined),
          );
          expect(chained.flatMap((ok) => ok.unjudged)).toEqual(whole.unjudged);
        },
      ),
      { numRuns: 250 },
    );
  });
});
