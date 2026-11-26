import { Decimal } from '../shared/decimal.js';

// The S6 fill model (M3), shared by the replay and EV (D13). Long only.
// Entry: the next 15m bar's open, plus slippage and half the spread, plus the
// taker fee. Exit: the stop or target price, or the bar's open when the bar
// gaps past it, minus slippage and half the spread, minus the taker fee.
// Pure: Decimal in, Decimal out.

export interface CostModel {
  readonly version: string;
  /** §8 execution.paper_slippage_bps, per side. */
  readonly slippageBps: Decimal;
  /** §8 execution.paper_taker_fee_bps, per side, on every fill. */
  readonly takerFeeBps: Decimal;
  /**
   * Half the bid-ask spread, per side. §8 has no paper spread (only
   * max_spread_bps 10), so this is a provisional builder value.
   */
  readonly halfSpreadBps: Decimal;
  readonly provisional: true;
}

export const PAPER_COSTS: CostModel = Object.freeze({
  version: 'paper-costs-m3-1',
  slippageBps: new Decimal(5),
  takerFeeBps: new Decimal(10),
  halfSpreadBps: new Decimal(1),
  provisional: true,
});

const BPS = new Decimal(10_000);

/** Adverse price move per side, as a fraction: slippage plus half spread. */
export function adverseFraction(costs: CostModel): Decimal {
  return costs.slippageBps.plus(costs.halfSpreadBps).div(BPS);
}

export function feeFraction(costs: CostModel): Decimal {
  return costs.takerFeeBps.div(BPS);
}

/** Round-trip cost as a fraction of the entry price (both sides, all costs). */
export function roundTripFraction(costs: CostModel): Decimal {
  return adverseFraction(costs).plus(feeFraction(costs)).times(2);
}

/** The OHLC a fill decision reads. */
export interface PriceBar {
  readonly open: Decimal;
  readonly high: Decimal;
  readonly low: Decimal;
}

/**
 * The raw price a resting sell stop fills at in this bar, or undefined when
 * the bar does not reach it. A bar that opens at or below the stop gapped
 * through it and fills at the open.
 */
export function stopTouch(bar: PriceBar, stop: Decimal): Decimal | undefined {
  if (bar.open.lessThanOrEqualTo(stop)) return bar.open;
  if (bar.low.lessThanOrEqualTo(stop)) return stop;
  return undefined;
}

/**
 * The raw price a resting sell limit (a target) fills at in this bar, or
 * undefined. A bar that opens at or above the target fills at the open.
 */
export function targetTouch(
  bar: PriceBar,
  target: Decimal,
): Decimal | undefined {
  if (bar.open.greaterThanOrEqualTo(target)) return bar.open;
  if (bar.high.greaterThanOrEqualTo(target)) return target;
  return undefined;
}

/** The price paid per unit on entry, before the fee. */
export function entryPrice(rawOpen: Decimal, costs: CostModel): Decimal {
  return rawOpen.times(new Decimal(1).plus(adverseFraction(costs)));
}

/** The price received per unit on exit, before the fee. */
export function exitPrice(raw: Decimal, costs: CostModel): Decimal {
  return raw.times(new Decimal(1).minus(adverseFraction(costs)));
}

export interface ExitPart {
  /** Fraction of the initial quantity this fill closes. */
  readonly fraction: Decimal;
  /** Raw price (stop, target, open or close), before costs. */
  readonly rawPrice: Decimal;
}

export interface TradeOutcome {
  /** Per unit of initial quantity, in quote currency. */
  readonly grossPnl: Decimal;
  readonly netPnl: Decimal;
  readonly costs: Decimal;
  /** Raw entry minus the initial stop: one R per unit. */
  readonly riskPerUnit: Decimal;
  readonly grossR: Decimal;
  readonly netR: Decimal;
}

/**
 * Settles one trade per unit of initial quantity. R is measured against the
 * raw entry minus the initial stop. The exit fractions must sum to 1.
 */
export function settleTrade(
  rawEntry: Decimal,
  initialStop: Decimal,
  exits: readonly ExitPart[],
  costs: CostModel,
): TradeOutcome {
  const riskPerUnit = rawEntry.minus(initialStop);
  if (!riskPerUnit.greaterThan(0)) {
    throw new RangeError('the entry must be above the initial stop');
  }
  const total = exits.reduce((sum, e) => sum.plus(e.fraction), new Decimal(0));
  if (!total.eq(1)) throw new RangeError('exit fractions must sum to 1');

  const fee = feeFraction(costs);
  const paid = entryPrice(rawEntry, costs);
  let grossPnl = new Decimal(0);
  let netPnl = paid.times(fee).plus(paid).negated();
  for (const exit of exits) {
    grossPnl = grossPnl.plus(
      exit.rawPrice.minus(rawEntry).times(exit.fraction),
    );
    const received = exitPrice(exit.rawPrice, costs).times(exit.fraction);
    netPnl = netPnl.plus(received).minus(received.times(fee));
  }
  return {
    grossPnl,
    netPnl,
    costs: grossPnl.minus(netPnl),
    riskPerUnit,
    grossR: grossPnl.div(riskPerUnit),
    netR: netPnl.div(riskPerUnit),
  };
}
