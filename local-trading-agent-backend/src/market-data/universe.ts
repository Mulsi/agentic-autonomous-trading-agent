import { checkSymbol } from './binance-vision.js';

// The D3 universe: a static list of spot USDT pairs (SLICE_1_PLAN.md D3). The
// startup liquidity check that drops symbols belongs to a later job. A command
// may run on a shorter list, but never on a symbol outside this one.

export const UNIVERSE = [
  'BTCUSDT',
  'ETHUSDT',
  'SOLUSDT',
  'BNBUSDT',
  'XRPUSDT',
  'DOGEUSDT',
  'ADAUSDT',
  'AVAXUSDT',
  'LINKUSDT',
  'DOTUSDT',
  'LTCUSDT',
  'BCHUSDT',
  'NEARUSDT',
  'SUIUSDT',
  'TRXUSDT',
] as const;

export type UniverseSymbol = (typeof UNIVERSE)[number];

export function isUniverseSymbol(value: unknown): value is UniverseSymbol {
  return (UNIVERSE as readonly unknown[]).includes(value);
}

/**
 * A `--symbols` value: a comma-separated, non-empty subset of the universe,
 * with no repeats, kept in the order given. Throws a RangeError otherwise.
 */
export function parseSymbols(text: string): UniverseSymbol[] {
  const symbols = text.split(',');
  const seen = new Set<string>();
  for (const symbol of symbols) {
    checkSymbol(symbol);
    if (!isUniverseSymbol(symbol)) {
      throw new RangeError(`--symbols: ${symbol} is not in the universe`);
    }
    if (seen.has(symbol)) {
      throw new RangeError(`--symbols: ${symbol} is repeated`);
    }
    seen.add(symbol);
  }
  return symbols as UniverseSymbol[];
}
