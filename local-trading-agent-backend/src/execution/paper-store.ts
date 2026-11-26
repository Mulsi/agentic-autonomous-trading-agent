import { asc, desc } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { fills, orders, paperAccount, positions } from '../db/schema.js';
import { Decimal } from '../shared/decimal.js';
import type { Fill, Order, OrderSide, OrderType } from './exchange-adapter.js';
import type { PaperPosition, PaperSnapshot } from './ledger.js';
import type { OrderState } from './order-state.js';

// The database side of the paper broker (S8): orders, fills, positions and
// paper_account. Thin: it saves and loads a PaperSnapshot. Orders and
// positions are upserted by key, fills are append-only, and each save adds
// one paper_account row for the snapshot's moment. Money is numeric text.

const money = (value: Decimal): string => value.toFixed();
const maybe = (value: Decimal | undefined): string | null =>
  value === undefined ? null : value.toFixed();
const dec = (value: string): Decimal => new Decimal(value);
const decOrUndefined = (value: string | null): Decimal | undefined =>
  value === null ? undefined : new Decimal(value);

/** Saves a snapshot in one transaction. */
export async function savePaperSnapshot(
  db: Database,
  snapshot: PaperSnapshot,
): Promise<void> {
  const { account } = snapshot;
  await db.transaction(async (tx) => {
    for (const order of snapshot.orders) {
      const row = {
        clientOrderId: order.clientOrderId,
        symbol: order.symbol,
        side: order.side,
        type: order.type,
        quantity: money(order.quantity),
        triggerPrice: maybe(order.triggerPrice),
        filledQuantity: money(order.filledQuantity),
        state: order.state,
        positionId: order.positionId ?? null,
        reason: order.reason ?? null,
        createdAtMs: order.createdAtMs,
        updatedAtMs: order.updatedAtMs,
      };
      await tx
        .insert(orders)
        .values(row)
        .onConflictDoUpdate({ target: orders.clientOrderId, set: row });
    }
    if (snapshot.fills.length > 0) {
      await tx
        .insert(fills)
        .values(
          snapshot.fills.map((fill) => ({
            fillId: fill.fillId,
            clientOrderId: fill.clientOrderId,
            symbol: fill.symbol,
            side: fill.side,
            quantity: money(fill.quantity),
            price: money(fill.price),
            fee: money(fill.fee),
            atMs: fill.atMs,
          })),
        )
        .onConflictDoNothing();
    }
    for (const position of snapshot.positions) {
      const { exit } = position;
      const row = {
        id: position.id,
        symbol: position.symbol,
        status: position.status,
        quantity: money(position.quantity),
        initialQuantity: money(position.initialQuantity),
        costPerUnit: money(position.costPerUnit),
        stepSize: money(position.stepSize),
        mark: maybe(account.marks.get(position.symbol)),
        entryPrice: money(exit.entryPrice),
        entryTimeMs: exit.entryTimeMs,
        initialStop: money(exit.initialStop),
        stop: money(exit.stop),
        tp1: money(exit.tp1),
        tp2: money(exit.tp2),
        trailDistance: money(exit.trailDistance),
        timeStopAtMs: exit.timeStopAtMs,
        remaining: money(exit.remaining),
        tp1Filled: exit.tp1Filled,
        highWater: maybe(exit.highWater),
        residentGeneration: position.residentGeneration,
        openedAtMs: position.openedAtMs,
        closedAtMs: position.closedAtMs ?? null,
        closeReason: position.closeReason ?? null,
      };
      await tx
        .insert(positions)
        .values(row)
        .onConflictDoUpdate({ target: positions.id, set: row });
    }
    const accountRow = {
      atMs: account.atMs,
      startingCash: money(account.startingCash),
      cash: money(account.cash),
      equity: money(account.equity),
      realizedPnl: money(account.realizedPnl),
      feesPaid: money(account.feesPaid),
      dayStartMs: account.dayStartMs,
      dayStartEquity: money(account.dayStartEquity),
    };
    await tx
      .insert(paperAccount)
      .values(accountRow)
      .onConflictDoUpdate({ target: paperAccount.atMs, set: accountRow });
  });
}

/** The last saved snapshot, or undefined before the first save. */
export async function loadPaperSnapshot(
  db: Database,
): Promise<PaperSnapshot | undefined> {
  const [account] = await db
    .select()
    .from(paperAccount)
    .orderBy(desc(paperAccount.atMs))
    .limit(1);
  if (account === undefined) return undefined;
  const orderRows = await db.select().from(orders);
  const fillRows = await db.select().from(fills).orderBy(asc(fills.atMs));
  const positionRows = await db.select().from(positions);

  const marks = new Map<string, Decimal>();
  const loadedPositions: PaperPosition[] = positionRows.map((row) => {
    if (row.status === 'OPEN' && row.mark !== null) {
      marks.set(row.symbol, dec(row.mark));
    }
    return {
      id: row.id,
      symbol: row.symbol,
      status: row.status === 'OPEN' ? 'OPEN' : 'CLOSED',
      quantity: dec(row.quantity),
      initialQuantity: dec(row.initialQuantity),
      costPerUnit: dec(row.costPerUnit),
      stepSize: dec(row.stepSize),
      exit: {
        entryPrice: dec(row.entryPrice),
        entryTimeMs: row.entryTimeMs,
        initialStop: dec(row.initialStop),
        stop: dec(row.stop),
        tp1: dec(row.tp1),
        tp2: dec(row.tp2),
        trailDistance: dec(row.trailDistance),
        timeStopAtMs: row.timeStopAtMs,
        remaining: dec(row.remaining),
        tp1Filled: row.tp1Filled,
        highWater: decOrUndefined(row.highWater),
      },
      residentGeneration: row.residentGeneration,
      openedAtMs: row.openedAtMs,
      closedAtMs: row.closedAtMs ?? undefined,
      closeReason: row.closeReason ?? undefined,
    };
  });

  return {
    account: {
      startingCash: dec(account.startingCash),
      cash: dec(account.cash),
      equity: dec(account.equity),
      realizedPnl: dec(account.realizedPnl),
      feesPaid: dec(account.feesPaid),
      marks,
      dayStartMs: account.dayStartMs,
      dayStartEquity: dec(account.dayStartEquity),
      atMs: account.atMs,
    },
    orders: orderRows.map((row): Order => ({
      clientOrderId: row.clientOrderId,
      symbol: row.symbol,
      side: row.side as OrderSide,
      type: row.type as OrderType,
      quantity: dec(row.quantity),
      triggerPrice: decOrUndefined(row.triggerPrice),
      filledQuantity: dec(row.filledQuantity),
      state: row.state as OrderState,
      positionId: row.positionId ?? undefined,
      reason: row.reason ?? undefined,
      createdAtMs: row.createdAtMs,
      updatedAtMs: row.updatedAtMs,
    })),
    fills: fillRows.map((row): Fill => ({
      fillId: row.fillId,
      clientOrderId: row.clientOrderId,
      symbol: row.symbol,
      side: row.side as OrderSide,
      quantity: dec(row.quantity),
      price: dec(row.price),
      fee: dec(row.fee),
      atMs: row.atMs,
    })),
    positions: loadedPositions,
  };
}
