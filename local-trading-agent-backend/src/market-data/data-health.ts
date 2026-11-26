import type { Candle } from './normalizer.js';

// Data-health signals (S1c). Pure. They report; they never judge: the
// threshold and the verdict for a flat run belong to S3 and S7a, because the
// plan gives no number.

/** True when open, high, low and close are equal by `Decimal.eq`. */
function isFlat(candle: Candle): boolean {
  return (
    candle.open.eq(candle.high) &&
    candle.open.eq(candle.low) &&
    candle.open.eq(candle.close)
  );
}

/**
 * How many bars at the end of `candles` are flat. A feed stuck on flat bars
 * still reads FRESH to `freshness`, so the caller reports this count.
 */
export function trailingFlatRun(candles: readonly Candle[]): number {
  let run = 0;
  for (let index = candles.length - 1; index >= 0; index -= 1) {
    if (!isFlat(candles[index] as Candle)) break;
    run += 1;
  }
  return run;
}
