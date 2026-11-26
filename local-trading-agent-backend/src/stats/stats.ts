import type { Regime } from '../regime/regime.js';
import { Decimal } from '../shared/decimal.js';
import type { CostModel } from './fill-model.js';
import type {
  BookName,
  ReplayResult,
  SplitName,
  TradeRecord,
} from './replay.js';

// Trade statistics for the report and the strategy_stats rows (S6b, M3).
// Pure. A win is a trade with net R above zero.

export interface Summary {
  readonly trades: number;
  readonly wins: number;
  /** undefined when there are no trades. */
  readonly winRate: Decimal | undefined;
  readonly avgWinR: Decimal | undefined;
  readonly avgLossR: Decimal | undefined;
  readonly expectancyR: Decimal | undefined;
  readonly expectancyGrossR: Decimal | undefined;
  readonly totalR: Decimal;
  /** Largest peak-to-trough fall of cumulative net R, in exit order. */
  readonly maxDrawdownR: Decimal;
  /** Sum of winning R over the absolute sum of losing R; undefined without losses. */
  readonly profitFactor: Decimal | undefined;
}

const ZERO = new Decimal(0);

function sum(values: readonly Decimal[]): Decimal {
  return values.reduce((acc, value) => acc.plus(value), ZERO);
}

function mean(values: readonly Decimal[]): Decimal | undefined {
  return values.length === 0 ? undefined : sum(values).div(values.length);
}

/** Trades in exit order (then entry time, then symbol), for drawdown. */
export function exitOrder(trades: readonly TradeRecord[]): TradeRecord[] {
  return [...trades].sort(
    (a, b) =>
      a.exitTimeMs - b.exitTimeMs ||
      a.entryTimeMs - b.entryTimeMs ||
      (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0),
  );
}

export function summarize(trades: readonly TradeRecord[]): Summary {
  const net = trades.map((trade) => trade.netR);
  const wins = net.filter((r) => r.greaterThan(0));
  const losses = net.filter((r) => !r.greaterThan(0));
  const totalR = sum(net);

  let cumulative = ZERO;
  let peak = ZERO;
  let maxDrawdownR = ZERO;
  for (const trade of exitOrder(trades)) {
    cumulative = cumulative.plus(trade.netR);
    peak = Decimal.max(peak, cumulative);
    maxDrawdownR = Decimal.max(maxDrawdownR, peak.minus(cumulative));
  }

  const lossSum = sum(losses).abs();
  return {
    trades: trades.length,
    wins: wins.length,
    winRate:
      trades.length === 0
        ? undefined
        : new Decimal(wins.length).div(trades.length),
    avgWinR: mean(wins),
    avgLossR: mean(losses),
    expectancyR: mean(net),
    expectancyGrossR: mean(trades.map((trade) => trade.grossR)),
    totalR,
    maxDrawdownR,
    profitFactor: lossSum.isZero() ? undefined : sum(wins).div(lossSum),
  };
}

/** One strategy_stats row, before it is written. */
export interface StatsRow {
  readonly strategyVersion: string;
  readonly split: SplitName;
  readonly windowFilter: BookName;
  readonly marketRegime: Regime;
  readonly assetRegime: Regime;
  readonly n: number;
  readonly wins: number;
  readonly winRate: Decimal;
  readonly avgWinR: Decimal | undefined;
  readonly avgLossR: Decimal | undefined;
  readonly expectancyR: Decimal;
  readonly expectancyGrossR: Decimal;
  readonly totalR: Decimal;
  readonly costModelVersion: string;
  readonly slippageBps: Decimal;
  readonly takerFeeBps: Decimal;
  readonly halfSpreadBps: Decimal;
  readonly dataFromMs: number;
  readonly dataToMs: number;
  readonly provisional: true;
}

/** Groups trades by (market regime, asset regime), sorted by key. */
export function byRegime(
  trades: readonly TradeRecord[],
): [string, TradeRecord[]][] {
  const groups = new Map<string, TradeRecord[]>();
  for (const trade of trades) {
    const key = `${trade.marketRegime}/${trade.assetRegime}`;
    const group = groups.get(key) ?? [];
    group.push(trade);
    groups.set(key, group);
  }
  return [...groups].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The strategy_stats rows for both books of one replay. */
export function statsRows(result: ReplayResult, split: SplitName): StatsRow[] {
  const costs: CostModel = result.costs;
  const rows: StatsRow[] = [];
  for (const windowFilter of ['all', 'd14'] as const) {
    for (const [, trades] of byRegime(result.books[windowFilter].trades)) {
      const first = trades[0] as TradeRecord;
      const summary = summarize(trades);
      rows.push({
        strategyVersion: result.strategyVersion,
        split,
        windowFilter,
        marketRegime: first.marketRegime,
        assetRegime: first.assetRegime,
        n: summary.trades,
        wins: summary.wins,
        winRate: summary.winRate as Decimal,
        avgWinR: summary.avgWinR,
        avgLossR: summary.avgLossR,
        expectancyR: summary.expectancyR as Decimal,
        expectancyGrossR: summary.expectancyGrossR as Decimal,
        totalR: summary.totalR,
        costModelVersion: costs.version,
        slippageBps: costs.slippageBps,
        takerFeeBps: costs.takerFeeBps,
        halfSpreadBps: costs.halfSpreadBps,
        dataFromMs: result.range.fromMs,
        dataToMs: result.range.toMs,
        provisional: true,
      });
    }
  }
  return rows;
}
