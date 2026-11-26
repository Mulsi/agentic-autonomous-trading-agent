import type {
  Candle,
  KlineInterval,
} from '../../../src/market-data/normalizer.js';
import { inNightlyWindow } from '../../../src/shared/nightly-window.js';
import {
  runReplay,
  type CandleSource,
  type ReplayResult,
} from '../../../src/stats/replay.js';
import type { SymbolCandles } from '../../../src/strategy/evaluate.js';
import { STRATEGY_PARAMS } from '../../../src/strategy/params.js';
import { STRATEGY_VERSION } from '../../../src/strategy/trend-continuation.js';
import {
  H1,
  M15,
  syntheticUniverse,
} from '../../fixtures/synthetic-candles.js';

// M3: no look-ahead in the replay. A signal at t (its bar closes at t) fills
// at the open of the next bar, the one that opens at t, never at the signal
// bar; and the decision does not read that next bar.

const START = Date.UTC(2026, 0, 1);
const WARM_HOURS = STRATEGY_PARAMS.history1hBars.value + 10;
const SYMBOLS = ['ADAUSDT', 'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT'];
const RANGE = {
  fromMs: START + WARM_HOURS * H1,
  toMs: START + (WARM_HOURS + 36) * H1,
};
const DATA = syntheticUniverse(SYMBOLS, START, WARM_HOURS + 40);

function source(
  data: ReadonlyMap<string, SymbolCandles>,
  outliers: readonly Candle[] = [],
): CandleSource {
  const inRange = (c: Candle, fromMs: number, toMs: number): boolean =>
    c.openTimeMs >= fromMs && c.openTimeMs < toMs;
  return {
    candlesBetween: (symbol, interval: KlineInterval, fromMs, toMs) => {
      const all = data.get(symbol)?.[interval as '15m' | '1h'] ?? [];
      return Promise.resolve(all.filter((c) => inRange(c, fromMs, toMs)));
    },
    outlierCandlesBetween: (symbol, interval, fromMs, toMs) =>
      Promise.resolve(
        outliers.filter(
          (c) =>
            c.symbol === symbol &&
            c.interval === interval &&
            inRange(c, fromMs, toMs),
        ),
      ),
  };
}

const replay = (
  data: ReadonlyMap<string, SymbolCandles>,
  outliers: readonly Candle[] = [],
): Promise<ReplayResult> =>
  runReplay(
    {
      split: 'custom',
      range: RANGE,
      symbols: SYMBOLS,
      strategyVersion: STRATEGY_VERSION,
      chunkMs: 12 * H1,
    },
    source(data, outliers),
  );

function candleAt(
  data: ReadonlyMap<string, SymbolCandles>,
  symbol: string,
  openTimeMs: number,
): Candle {
  const found = data
    .get(symbol)
    ?.['15m'].find((c) => c.openTimeMs === openTimeMs);
  if (found === undefined) throw new Error('no candle');
  return found;
}

describe('replay: no look-ahead', () => {
  let baseline: ReplayResult;
  beforeAll(async () => {
    baseline = await replay(DATA);
  });

  it('opens trades on this fixture', () => {
    expect(baseline.books.all.trades.length).toBeGreaterThan(0);
  });

  it('every entry fills at the open of the bar that opens at the signal close', () => {
    for (const book of [baseline.books.all, baseline.books.d14]) {
      for (const trade of book.trades) {
        expect(trade.entryTimeMs).toBe(trade.signalCloseMs);
        const entryBar = candleAt(DATA, trade.symbol, trade.signalCloseMs);
        expect(trade.entryRawPrice.eq(entryBar.open)).toBe(true);
        for (const fill of trade.exits) {
          expect(fill.atMs).toBeGreaterThan(trade.entryTimeMs);
        }
      }
    }
  });

  it('a gap on the entry bar moves the fill to the new open, not the signal close, and leaves the signal unchanged', async () => {
    const first = baseline.books.all.trades[0];
    if (first === undefined) throw new Error('no trade');
    const signalBar = candleAt(DATA, first.symbol, first.signalCloseMs - M15);
    const entryBar = candleAt(DATA, first.symbol, first.signalCloseMs);
    const gapped = entryBar.open.times('1.003');
    const changed = new Map(DATA);
    const series = DATA.get(first.symbol) as SymbolCandles;
    changed.set(first.symbol, {
      ...series,
      '15m': series['15m'].map((c) =>
        c === entryBar
          ? {
              ...c,
              open: gapped,
              high: c.high.greaterThan(gapped) ? c.high : gapped,
            }
          : c,
      ),
    });

    const result = await replay(changed);
    const trade = result.books.all.trades.find(
      (t) =>
        t.symbol === first.symbol && t.signalCloseMs === first.signalCloseMs,
    );

    expect(trade).toBeDefined();
    expect(trade?.entryRawPrice.eq(gapped)).toBe(true);
    expect(trade?.entryRawPrice.eq(signalBar.close)).toBe(false);
    expect(trade?.marketRegime).toBe(first.marketRegime);
    expect(trade?.assetRegime).toBe(first.assetRegime);
  });

  it('M3.1: with a position open, a quarantined crash bar that crosses the stop triggers the stop', async () => {
    const trade = baseline.books.all.trades.find(
      (t) =>
        t.exits[0] !== undefined && t.exits[0].atMs > t.entryTimeMs + 2 * M15,
    );
    if (trade === undefined) throw new Error('no trade open for two bars');
    // The bar after the entry bar: stored history loses it, quarantine
    // holds it as an outlier whose low crashes through the stop.
    const stored = candleAt(DATA, trade.symbol, trade.entryTimeMs + M15);
    const crash: Candle = { ...stored, low: trade.stop.times('0.9') };
    const changed = new Map(DATA);
    const series = DATA.get(trade.symbol) as SymbolCandles;
    changed.set(trade.symbol, {
      ...series,
      '15m': series['15m'].filter((c) => c !== stored),
    });

    const result = await replay(changed, [crash]);
    const after = result.books.all.trades.find(
      (t) => t.symbol === trade.symbol && t.entryTimeMs === trade.entryTimeMs,
    );

    expect(after?.exits).toHaveLength(1);
    expect(after?.exitReason).toBe('stop');
    expect(after?.exitTimeMs).toBe(stored.openTimeMs + M15);
    expect(after?.exits[0]?.rawPrice.eq(trade.stop)).toBe(true);
    expect(result.books.all.exitsFromQuarantinedBar).toBeGreaterThanOrEqual(1);
    expect(result.books.all.quarantinedBarsWhileOpen).toBeGreaterThanOrEqual(1);
  });

  it('records the D14 window flag, and the d14 book trades only in-window signals', () => {
    for (const trade of baseline.books.all.trades) {
      expect(trade.inWindow).toBe(inNightlyWindow(trade.signalCloseMs));
    }
    for (const trade of baseline.books.d14.trades) {
      expect(trade.inWindow).toBe(true);
    }
  });
});

describe('D14 window, Europe/Ljubljana, DST-correct', () => {
  it.each([
    ['winter 19:00 CET', Date.UTC(2026, 0, 15, 18, 0), true],
    ['winter 18:45 CET', Date.UTC(2026, 0, 15, 17, 45), false],
    ['winter 07:45 CET', Date.UTC(2026, 0, 15, 6, 45), true],
    ['winter 08:00 CET', Date.UTC(2026, 0, 15, 7, 0), false],
    ['summer 19:00 CEST', Date.UTC(2026, 6, 15, 17, 0), true],
    ['summer 18:45 CEST', Date.UTC(2026, 6, 15, 16, 45), false],
    ['summer 08:00 CEST', Date.UTC(2026, 6, 15, 6, 0), false],
    ['summer 07:45 CEST', Date.UTC(2026, 6, 15, 5, 45), true],
  ])('%s is inside: %s', (_label, ms, inside) => {
    expect(inNightlyWindow(ms)).toBe(inside);
  });
});
