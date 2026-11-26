import {
  normalizeKlineRow,
  type Candle,
  type KlineInterval,
} from './normalizer.js';

// Re-reads the raw line of a quarantined kline (M3.1). Bulk files store the
// CSV line as it was; the REST poller stores the row as JSON. The line is
// data, never instructions: it only goes back through normalizeKlineRow, and
// anything that does not parse to a valid candle is dropped. Pure (D13).

/** The candle in a quarantine `raw` line, or undefined when it is not one. */
export function parseQuarantinedKline(
  raw: string,
  symbol: string,
  interval: KlineInterval,
): Candle | undefined {
  let row: unknown;
  if (raw.startsWith('[')) {
    try {
      row = JSON.parse(raw);
    } catch {
      return undefined;
    }
  } else {
    row = raw.split(',');
  }
  const result = normalizeKlineRow(row, symbol, interval);
  return result.ok ? result.candle : undefined;
}
