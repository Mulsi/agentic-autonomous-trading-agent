import { STRATEGY_PARAMS } from '../strategy/params.js';
import type { Bar } from './bars.js';
import {
  atr,
  bollingerWidth,
  closes,
  ema,
  macd,
  realizedVol,
  roc,
  rsi,
  rvol,
  sessionVwap,
  sma,
  volumes,
  type Macd,
} from './indicators.js';
import { swingPoints, type SwingPoint } from './structure.js';

// Every series the regime, signals and strategy read for one timeframe,
// computed once per evaluation. Pure (D13).

export interface TimeframeFeatures {
  readonly bars: readonly Bar[];
  readonly intervalMs: number;
  readonly close: number[];
  readonly emaFast: number[];
  readonly emaMid: number[];
  readonly emaSlow: number[];
  readonly atr: number[];
  readonly rsi: number[];
  readonly macd: Macd;
  readonly bbMiddle: number[];
  readonly bbWidth: number[];
  readonly rvol: number[];
  readonly vwap: number[];
  readonly roc: number[];
  readonly realizedVol: number[];
  readonly swings: SwingPoint[];
}

export function computeTimeframeFeatures(
  bars: readonly Bar[],
  intervalMs: number,
): TimeframeFeatures {
  const P = STRATEGY_PARAMS;
  const close = closes(bars);
  return {
    bars,
    intervalMs,
    close,
    emaFast: ema(close, P.emaFast.value),
    emaMid: ema(close, P.emaMid.value),
    emaSlow: ema(close, P.emaSlow.value),
    atr: atr(bars, P.atrPeriod.value),
    rsi: rsi(close, P.rsiPeriod.value),
    macd: macd(close, P.macdFast.value, P.macdSlow.value, P.macdSignal.value),
    bbMiddle: sma(close, P.bbPeriod.value),
    bbWidth: bollingerWidth(close, P.bbPeriod.value, P.bbStdDev.value),
    rvol: rvol(volumes(bars), P.rvolLookback.value),
    vwap: sessionVwap(bars),
    roc: roc(close, P.rsRocBars.value),
    realizedVol: realizedVol(close, P.atrPeriod.value),
    swings: swingPoints(bars, P.swingLeftBars.value, P.swingRightBars.value),
  };
}
