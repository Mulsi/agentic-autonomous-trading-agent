import { Decimal } from '../shared/decimal.js';
import { stopTouch, targetTouch, type PriceBar } from '../stats/fill-model.js';
import type { Param } from '../strategy/params.js';
import type { TradeGeometry } from '../strategy/trend-continuation.js';

// Deterministic exits for a long position (§5 S10a, M3): initial stop, TP1
// (partial), TP2, an ATR trail after TP1, and the time stop. One update per
// closed 15m bar. Shared by the S6 replay and M4's paper broker (D13). Pure.
//
// Per bar, in this order:
// 1. The stop in force at the bar's open. A bar that opens at or below it
//    gapped through and fills at the open. If the stop is touched, the whole
//    remainder exits there and no target fills in that bar, even when the bar
//    also reached a target: the conservative intrabar tie-break, stop first.
// 2. TP1 closes `tp1ExitFraction` of the initial quantity; TP2 closes the
//    rest. A bar that opens at or above a target fills at the open.
// 3. The time stop closes whatever remains at the bar's close once the bar
//    closes at or after `timeStopAtMs`.
// 4. Level changes (breakeven after TP1, the ATR trail from the highest high
//    since TP1) are computed at the bar's close and take effect from the next
//    bar, so no bar is judged against a level its own path set.

function builder<T>(value: T): Param<T> {
  return Object.freeze({ value, provisional: true, source: 'builder' });
}

/** §8 and §5 S10a give no number for these; provisional builder values. */
export const EXIT_PARAMS = Object.freeze({
  /** Share of the initial quantity TP1 closes. */
  tp1ExitFraction: builder('0.5'),
  /** After TP1, the stop moves up to the raw entry price. */
  breakevenAfterTp1: builder(true),
});

export interface ExitParams {
  readonly tp1ExitFraction: Param<string>;
  readonly breakevenAfterTp1: Param<boolean>;
}

export type ExitReason =
  'stop' | 'trail' | 'tp1' | 'tp2' | 'time_stop' | 'end_of_data';

export interface ExitBar extends PriceBar {
  readonly openTimeMs: number;
  /** Exclusive end of the bar. */
  readonly closeMs: number;
  readonly close: Decimal;
}

export interface ExitFill {
  readonly reason: ExitReason;
  /** Fraction of the initial quantity. */
  readonly fraction: Decimal;
  /** Raw price before costs (the fill model adds them). */
  readonly rawPrice: Decimal;
  readonly atMs: number;
  /** True when the bar opened past the level and filled at the open. */
  readonly gap: boolean;
}

export interface PositionState {
  /** Raw entry price: the breakeven level. */
  readonly entryPrice: Decimal;
  /** When the entry filled (the entry bar's open). */
  readonly entryTimeMs: number;
  readonly initialStop: Decimal;
  /** The stop in force from the next bar on. */
  readonly stop: Decimal;
  readonly tp1: Decimal;
  readonly tp2: Decimal;
  /** Trail distance below the highest high since TP1: ATR x multiple. */
  readonly trailDistance: Decimal;
  readonly timeStopAtMs: number;
  /** Fraction of the initial quantity still open. */
  readonly remaining: Decimal;
  readonly tp1Filled: boolean;
  /** Highest high since TP1 filled; undefined before. */
  readonly highWater: Decimal | undefined;
}

export interface BarUpdate {
  readonly state: PositionState;
  readonly fills: readonly ExitFill[];
  readonly closed: boolean;
}

export type ExitGeometry = Pick<
  TradeGeometry,
  'stop' | 'tp1' | 'tp2' | 'atr1h' | 'trailAfterTp1AtrMultiple' | 'timeStopMs'
>;

/** A new position at `entryPrice`, filled at `entryTimeMs`. */
export function openPosition(
  entryPrice: Decimal,
  entryTimeMs: number,
  geometry: ExitGeometry,
): PositionState {
  if (!entryPrice.greaterThan(geometry.stop)) {
    throw new RangeError('the entry must be above the stop');
  }
  if (!geometry.tp1.greaterThan(geometry.stop)) {
    throw new RangeError('TP1 must be above the stop');
  }
  if (geometry.tp2.lessThan(geometry.tp1)) {
    throw new RangeError('TP2 must not be below TP1');
  }
  return {
    entryPrice,
    entryTimeMs,
    initialStop: geometry.stop,
    stop: geometry.stop,
    tp1: geometry.tp1,
    tp2: geometry.tp2,
    trailDistance: geometry.atr1h.times(geometry.trailAfterTp1AtrMultiple),
    timeStopAtMs: entryTimeMs + geometry.timeStopMs,
    remaining: new Decimal(1),
    tp1Filled: false,
    highWater: undefined,
  };
}

/**
 * One closed 15m bar against an open position. Live callers use the default
 * EXIT_PARAMS; only the replay's tuning override passes others.
 */
export function updateOnBar(
  state: PositionState,
  bar: ExitBar,
  exitParams: ExitParams = EXIT_PARAMS,
): BarUpdate {
  if (bar.openTimeMs < state.entryTimeMs) {
    throw new RangeError('the bar opened before the entry');
  }
  if (!state.remaining.greaterThan(0)) {
    throw new RangeError('the position is already closed');
  }

  // 1. Stop first.
  const stopRaw = stopTouch(bar, state.stop);
  if (stopRaw !== undefined) {
    return {
      state: { ...state, remaining: new Decimal(0) },
      fills: [
        {
          reason: state.tp1Filled ? 'trail' : 'stop',
          fraction: state.remaining,
          rawPrice: stopRaw,
          atMs: bar.closeMs,
          gap: bar.open.lessThanOrEqualTo(state.stop),
        },
      ],
      closed: true,
    };
  }

  // 2. Targets.
  const fills: ExitFill[] = [];
  let remaining = state.remaining;
  let tp1Filled = state.tp1Filled;
  if (!tp1Filled) {
    const raw = targetTouch(bar, state.tp1);
    if (raw !== undefined) {
      const fraction = Decimal.min(
        remaining,
        new Decimal(exitParams.tp1ExitFraction.value),
      );
      fills.push({
        reason: 'tp1',
        fraction,
        rawPrice: raw,
        atMs: bar.closeMs,
        gap: bar.open.greaterThanOrEqualTo(state.tp1),
      });
      remaining = remaining.minus(fraction);
      tp1Filled = true;
    }
  }
  if (tp1Filled && remaining.greaterThan(0)) {
    const raw = targetTouch(bar, state.tp2);
    if (raw !== undefined) {
      fills.push({
        reason: 'tp2',
        fraction: remaining,
        rawPrice: raw,
        atMs: bar.closeMs,
        gap: bar.open.greaterThanOrEqualTo(state.tp2),
      });
      remaining = new Decimal(0);
    }
  }

  // 3. Time stop at the close.
  if (remaining.greaterThan(0) && bar.closeMs >= state.timeStopAtMs) {
    fills.push({
      reason: 'time_stop',
      fraction: remaining,
      rawPrice: bar.close,
      atMs: bar.closeMs,
      gap: false,
    });
    remaining = new Decimal(0);
  }

  if (!remaining.greaterThan(0)) {
    return {
      state: { ...state, remaining, tp1Filled },
      fills,
      closed: true,
    };
  }

  // 4. Levels for the next bar.
  let stop = state.stop;
  let highWater = state.highWater;
  if (tp1Filled) {
    highWater =
      highWater === undefined ? bar.high : Decimal.max(highWater, bar.high);
    if (exitParams.breakevenAfterTp1.value) {
      stop = Decimal.max(stop, state.entryPrice);
    }
    stop = Decimal.max(stop, highWater.minus(state.trailDistance));
  }
  return {
    state: { ...state, stop, remaining, tp1Filled, highWater },
    fills,
    closed: false,
  };
}

/** Closes the remainder at `rawPrice` (end of data; M4 emergency closes). */
export function closePosition(
  state: PositionState,
  rawPrice: Decimal,
  atMs: number,
  reason: ExitReason,
): BarUpdate {
  return {
    state: { ...state, remaining: new Decimal(0) },
    fills: [{ reason, fraction: state.remaining, rawPrice, atMs, gap: false }],
    closed: true,
  };
}
