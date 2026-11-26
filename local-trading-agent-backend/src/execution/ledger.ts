import type { PositionState } from '../positions/exits.js';
import { Decimal } from '../shared/decimal.js';
import type { LedgerStatus } from '../risk/checks.js';
import type { Fill, Order } from './exchange-adapter.js';
import { isOpen } from './order-state.js';

// The paper ledger and its reconciliation (S8b). Pure. Three invariants:
// cash plus positions at their marks equals the recorded equity; the fills of
// each position sum to its quantity; and no order is live without an open
// position to belong to. Any mismatch makes the ledger unclean, which pauses
// entries (risk check `reconciliation`). Exits are never paused.

export interface PaperPosition {
  /** The entry order's client order id. */
  readonly id: string;
  readonly symbol: string;
  readonly status: 'OPEN' | 'CLOSED';
  /** Base quantity still held. */
  readonly quantity: Decimal;
  readonly initialQuantity: Decimal;
  /** Entry cost per unit, the entry fee included. */
  readonly costPerUnit: Decimal;
  /** The lot step the exits round partial quantities to. */
  readonly stepSize: Decimal;
  /** M3 exits.ts state: levels, TP1 flag and remaining fraction. */
  readonly exit: PositionState;
  /** Bumped each time the resident orders are replaced. */
  readonly residentGeneration: number;
  readonly openedAtMs: number;
  readonly closedAtMs: number | undefined;
  readonly closeReason: string | undefined;
}

export interface PaperAccount {
  readonly startingCash: Decimal;
  readonly cash: Decimal;
  /** Cash plus open quantities at `marks`, as last recorded. */
  readonly equity: Decimal;
  readonly realizedPnl: Decimal;
  readonly feesPaid: Decimal;
  readonly marks: ReadonlyMap<string, Decimal>;
  /** 00:00 UTC of the day `dayStartEquity` belongs to. */
  readonly dayStartMs: number;
  readonly dayStartEquity: Decimal;
  readonly atMs: number;
}

export interface PaperSnapshot {
  readonly account: PaperAccount;
  readonly orders: readonly Order[];
  readonly fills: readonly Fill[];
  readonly positions: readonly PaperPosition[];
}

/** Cash plus each open position's quantity at its mark; undefined without a mark. */
export function equityAt(
  cash: Decimal,
  positions: readonly PaperPosition[],
  marks: ReadonlyMap<string, Decimal>,
): Decimal | undefined {
  let equity = cash;
  for (const position of positions) {
    if (position.status !== 'OPEN') continue;
    const mark = marks.get(position.symbol);
    if (mark === undefined) return undefined;
    equity = equity.plus(position.quantity.times(mark));
  }
  return equity;
}

export function reconcileLedger(snapshot: PaperSnapshot): LedgerStatus {
  const problems: string[] = [];
  const { account, orders, fills, positions } = snapshot;
  const orderById = new Map(orders.map((o) => [o.clientOrderId, o]));

  // 1. Cash from the starting balance and every fill.
  let cash = account.startingCash;
  for (const fill of fills) {
    const order = orderById.get(fill.clientOrderId);
    if (order === undefined) {
      problems.push(`fill ${fill.fillId} has no order`);
      continue;
    }
    if (order.side !== fill.side || order.symbol !== fill.symbol) {
      problems.push(`fill ${fill.fillId} does not match its order`);
    }
    const gross = fill.quantity.times(fill.price);
    cash =
      fill.side === 'BUY'
        ? cash.minus(gross).minus(fill.fee)
        : cash.plus(gross).minus(fill.fee);
  }
  if (!cash.eq(account.cash)) {
    problems.push(`cash ${account.cash.toFixed()} != fills ${cash.toFixed()}`);
  }

  // 2. Each position's fills sum to its quantity.
  const held = new Map<string, Decimal>();
  for (const fill of fills) {
    const positionId = orderById.get(fill.clientOrderId)?.positionId;
    if (positionId === undefined) {
      problems.push(`fill ${fill.fillId} belongs to no position`);
      continue;
    }
    const signed = fill.side === 'BUY' ? fill.quantity : fill.quantity.neg();
    held.set(positionId, (held.get(positionId) ?? new Decimal(0)).plus(signed));
  }
  const positionIds = new Set(positions.map((p) => p.id));
  for (const id of held.keys()) {
    if (!positionIds.has(id)) problems.push(`fills for unknown position ${id}`);
  }
  for (const position of positions) {
    const sum = held.get(position.id) ?? new Decimal(0);
    if (!sum.eq(position.quantity)) {
      problems.push(
        `position ${position.id} quantity ${position.quantity.toFixed()} != fills ${sum.toFixed()}`,
      );
    }
    if (position.status === 'OPEN' && !position.quantity.greaterThan(0)) {
      problems.push(`open position ${position.id} holds nothing`);
    }
    if (position.status === 'CLOSED' && !position.quantity.isZero()) {
      problems.push(`closed position ${position.id} still holds`);
    }
  }

  // 3. Cash plus positions equals equity.
  const equity = equityAt(account.cash, positions, account.marks);
  if (equity === undefined) problems.push('an open position has no mark');
  else if (!equity.eq(account.equity)) {
    problems.push(
      `equity ${account.equity.toFixed()} != cash plus positions ${equity.toFixed()}`,
    );
  }

  // 4. No orphan orders.
  const open = new Set(
    positions.filter((p) => p.status === 'OPEN').map((p) => p.id),
  );
  for (const order of orders) {
    if (!isOpen(order.state)) continue;
    if (order.positionId === undefined || !open.has(order.positionId)) {
      problems.push(`orphan order ${order.clientOrderId}`);
    }
  }

  return { clean: problems.length === 0, problems };
}
