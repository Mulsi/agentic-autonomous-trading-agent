import type { Candle } from '../../../src/market-data/normalizer.js';
import { Decimal } from '../../../src/shared/decimal.js';
import {
  evaluateAt,
  type SymbolCandles,
} from '../../../src/strategy/evaluate.js';
import { STRATEGY_PARAMS } from '../../../src/strategy/params.js';
import { listAppFiles, readAppFile } from '../../fixtures/repo.js';

// M2 smoke test over a synthetic universe: evaluateAt is deterministic, reads
// nothing after t, and UNKNOWN (stale data, missing BTC) blocks candidates.

const M15 = 15 * 60 * 1000;
const H1 = 4 * M15;
const START = Date.UTC(2026, 0, 1);
const HOURS = STRATEGY_PARAMS.history1hBars.value + 60;
const SYMBOLS = ['ADAUSDT', 'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT'];

/** Deterministic LCG in [0, 1). */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const dec = (value: number): Decimal => new Decimal(value.toFixed(6));

function universe(): Map<string, SymbolCandles> {
  const out = new Map<string, SymbolCandles>();
  SYMBOLS.forEach((symbol, s) => {
    const random = rng(s + 1);
    let price = 100 * (s + 1);
    const m15: Candle[] = [];
    for (let i = 0; i < HOURS * 4; i++) {
      const open = price;
      price *= Math.exp(0.0004 + 0.004 * (random() - 0.5));
      const close = price;
      const volume = 100 + 100 * random();
      const taker = volume * (0.4 + 0.2 * random());
      const openTimeMs = START + i * M15;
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

/** Only candles closed at or before t. */
function upTo(
  data: ReadonlyMap<string, SymbolCandles>,
  t: number,
): Map<string, SymbolCandles> {
  const closed = (c: Candle): boolean => c.closeTimeMs + 1 <= t;
  return new Map(
    [...data].map(([symbol, c]) => [
      symbol,
      { '15m': c['15m'].filter(closed), '1h': c['1h'].filter(closed) },
    ]),
  );
}

const DATA = universe();
const T = START + (HOURS - 20) * H1 + 2 * M15;

describe('evaluateAt', () => {
  it('evaluates every symbol and is deterministic', () => {
    const first = evaluateAt(T, upTo(DATA, T));
    const second = evaluateAt(T, upTo(DATA, T));

    expect(first.symbols.map((s) => s.symbol)).toEqual(SYMBOLS);
    expect(first.marketRegime.regime).not.toBe('UNKNOWN');
    expect(JSON.stringify(second)).toEqual(JSON.stringify(first));
  });

  it('candles after t change nothing (no look-ahead)', () => {
    for (const t of [T, T + M15, T + H1 - M15, T + 3 * H1]) {
      expect(JSON.stringify(evaluateAt(t, DATA))).toEqual(
        JSON.stringify(evaluateAt(t, upTo(DATA, t))),
      );
    }
  });

  it('a symbol whose last bar is missing is UNKNOWN and never a candidate', () => {
    const data = upTo(DATA, T);
    const ada = data.get('ADAUSDT') as SymbolCandles;
    data.set('ADAUSDT', { ...ada, '15m': ada['15m'].slice(0, -1) });

    const result = evaluateAt(T, data);

    expect(result.symbols.find((s) => s.symbol === 'ADAUSDT')).toMatchObject({
      status: 'data_unknown',
      reasons: ['15m_stale'],
    });
    expect(result.candidates.map((c) => c.symbol)).not.toContain('ADAUSDT');
  });

  it('M3.1 gap tolerance: one missing slot deep in the lookback still evaluates; one in the last 4x15m is data_unknown', () => {
    const data = upTo(DATA, T);
    const ada = data.get('ADAUSDT') as SymbolCandles;
    const m15 = ada['15m'];
    const deep = m15.length - 150;
    data.set('ADAUSDT', {
      ...ada,
      '15m': m15.filter((_, i) => i !== deep),
    });
    const tolerant = evaluateAt(T, data).symbols.find(
      (s) => s.symbol === 'ADAUSDT',
    );
    expect(tolerant?.status).not.toBe('data_unknown');
    expect(tolerant?.signals).toBeDefined();

    data.set('ADAUSDT', {
      ...ada,
      '15m': m15.filter((_, i) => i !== m15.length - 3),
    });
    expect(
      evaluateAt(T, data).symbols.find((s) => s.symbol === 'ADAUSDT'),
    ).toMatchObject({ status: 'data_unknown', reasons: ['15m_recent_gap'] });
  });

  it('without BTC the market regime is UNKNOWN and nothing is a candidate', () => {
    const data = upTo(DATA, T);
    data.delete('BTCUSDT');

    const result = evaluateAt(T, data);

    expect(result.marketRegime.regime).toBe('UNKNOWN');
    expect(result.candidates).toEqual([]);
    for (const s of result.symbols) {
      expect(s.status).toBe('regime_blocked');
    }
  });

  it('the derivatives signals are unavailable and never reach the gate', () => {
    const result = evaluateAt(T, upTo(DATA, T));
    for (const s of result.symbols) {
      const derivatives = (s.signals ?? []).filter(
        (row) => row.family === 'derivatives',
      );
      expect(derivatives.map((row) => row.status)).toEqual([
        'unavailable',
        'unavailable',
        'unavailable',
      ]);
      expect(
        (s.gate?.counted ?? []).filter((x) => x.family === 'derivatives'),
      ).toEqual([]);
    }
  });
});

describe('D13: the M2 modules are pure', () => {
  const files = ['src/features', 'src/regime', 'src/signals', 'src/strategy']
    .flatMap((dir) => listAppFiles(dir))
    .filter((file) => file.endsWith('.ts'));

  it.each(files)('%s imports only decimal.js and pure modules', (file) => {
    const text = readAppFile(file);
    const specifiers = [...text.matchAll(/\bfrom\s+'([^']+)'/g)].map(
      (m) => m[1] as string,
    );
    const allowed = (spec: string): boolean =>
      spec === 'decimal.js' ||
      spec.startsWith('./') ||
      spec === '../market-data/normalizer.js' ||
      spec.startsWith('../features/') ||
      spec.startsWith('../regime/') ||
      spec.startsWith('../signals/') ||
      spec.startsWith('../strategy/') ||
      spec === '../shared/decimal.js';
    expect(specifiers.filter((spec) => !allowed(spec))).toEqual([]);
    for (const needle of [
      'Date.now',
      'new Date',
      'Math.random',
      'process.env',
    ]) {
      expect(text).not.toContain(needle);
    }
  });
});
