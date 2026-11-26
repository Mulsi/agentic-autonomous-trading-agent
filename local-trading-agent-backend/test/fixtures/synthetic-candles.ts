import type { Candle } from '../../src/market-data/normalizer.js';
import { Decimal } from '../../src/shared/decimal.js';
import type { SymbolCandles } from '../../src/strategy/evaluate.js';

// A deterministic synthetic universe of 15m candles with their 1h
// aggregates, drifting up so trend_continuation finds candidates. Each 15m
// bar opens at the previous close. Same generator as the M2 evaluate spec.

export const M15 = 15 * 60 * 1000;
export const H1 = 4 * M15;

/** Deterministic LCG in [0, 1). */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const dec = (value: number): Decimal => new Decimal(value.toFixed(6));

export function syntheticUniverse(
  symbols: readonly string[],
  startMs: number,
  hours: number,
): Map<string, SymbolCandles> {
  const out = new Map<string, SymbolCandles>();
  symbols.forEach((symbol, s) => {
    const random = rng(s + 1);
    let price = 100 * (s + 1);
    const m15: Candle[] = [];
    for (let i = 0; i < hours * 4; i++) {
      const open = price;
      price *= Math.exp(0.0004 + 0.004 * (random() - 0.5));
      const close = price;
      const volume = 100 + 100 * random();
      const taker = volume * (0.4 + 0.2 * random());
      const openTimeMs = startMs + i * M15;
      m15.push({
        symbol,
        interval: '15m',
        openTimeMs,
        closeTimeMs: openTimeMs + M15 - 1,
        open: dec(open),
        high: dec(Math.max(open, close) * (1 + 0.002 * random())),
        low: dec(Math.min(open, close) * (1 - 0.002 * random())),
        close: dec(close),
        volume: dec(volume),
        quoteVolume: dec(volume * close),
        takerBuyBaseVolume: dec(taker),
        takerBuyQuoteVolume: dec(taker * close),
        tradeCount: 10,
      });
    }
    const h1: Candle[] = [];
    for (let i = 0; i < m15.length; i += 4) {
      const group = m15.slice(i, i + 4);
      const first = group[0] as Candle;
      const sum = (pick: (c: Candle) => Decimal): Decimal =>
        group.reduce((acc, c) => acc.plus(pick(c)), new Decimal(0));
      h1.push({
        ...first,
        interval: '1h',
        closeTimeMs: first.openTimeMs + H1 - 1,
        high: Decimal.max(...group.map((c) => c.high)),
        low: Decimal.min(...group.map((c) => c.low)),
        close: (group[3] as Candle).close,
        volume: sum((c) => c.volume),
        quoteVolume: sum((c) => c.quoteVolume),
        takerBuyBaseVolume: sum((c) => c.takerBuyBaseVolume),
        takerBuyQuoteVolume: sum((c) => c.takerBuyQuoteVolume),
      });
    }
    out.set(symbol, { '15m': m15, '1h': h1 });
  });
  return out;
}
