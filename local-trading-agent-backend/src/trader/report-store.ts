import { and, count, desc, eq, gt, gte, lt, max, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import {
  claudeDecisions,
  fills,
  marketDataQuarantine,
  orders,
  paperAccount,
  positions,
  riskEvents,
  tradeEntryCounter,
  traderEvents,
} from '../db/schema.js';
import { ENTRY_WINDOW_MS } from '../risk/checks.js';
import { readKillSwitch } from '../risk/kill-switch.js';
import { Decimal } from '../shared/decimal.js';
import type {
  ReportAccountRow,
  ReportPositionRow,
  ReportRows,
} from './report.js';
import { utcDayRange } from './schedule.js';
import { eventsBetween } from './trader-store.js';

// Read-only queries behind the daily report and `trader status` (M6). The
// database is the only source; logs are never read.

const dec = (value: string): Decimal => new Decimal(value);

type AccountRow = typeof paperAccount.$inferSelect;
const accountRow = (row: AccountRow): ReportAccountRow => ({
  atMs: row.atMs,
  equity: dec(row.equity),
  cash: dec(row.cash),
  realizedPnl: dec(row.realizedPnl),
  feesPaid: dec(row.feesPaid),
});

async function allPositions(
  db: Pick<Database, 'select'>,
): Promise<ReportPositionRow[]> {
  const rows = await db.select().from(positions);
  return rows.map((row) => ({
    id: row.id,
    symbol: row.symbol,
    status: row.status,
    quantity: dec(row.quantity),
    costPerUnit: dec(row.costPerUnit),
    mark: row.mark === null ? undefined : dec(row.mark),
    stop: dec(row.stop),
    openedAtMs: row.openedAtMs,
    closedAtMs: row.closedAtMs ?? undefined,
    closeReason: row.closeReason ?? undefined,
  }));
}

export async function readReportRows(
  db: Pick<Database, 'select'>,
  date: string,
  slippageBps: Decimal,
  claudeCaps: { entry: number; reassess: number },
): Promise<ReportRows> {
  const { fromMs, toMs } = utcDayRange(date);

  const [before] = await db
    .select()
    .from(paperAccount)
    .where(lt(paperAccount.atMs, fromMs))
    .orderBy(desc(paperAccount.atMs))
    .limit(1);
  const inDay = await db
    .select()
    .from(paperAccount)
    .where(and(gte(paperAccount.atMs, fromMs), lt(paperAccount.atMs, toMs)))
    .orderBy(paperAccount.atMs);
  const [peak] = await db
    .select({ peak: max(sql<string>`${paperAccount.equity}::numeric`) })
    .from(paperAccount)
    .where(lt(paperAccount.atMs, toMs));

  const entries = await db
    .select({ symbol: tradeEntryCounter.symbol })
    .from(tradeEntryCounter)
    .where(
      and(
        gte(tradeEntryCounter.enteredAtMs, fromMs),
        lt(tradeEntryCounter.enteredAtMs, toMs),
      ),
    );

  const claude = await db
    .select({
      kind: claudeDecisions.kind,
      decision: claudeDecisions.decision,
      exitReason: claudeDecisions.exitReason,
      windowNight: claudeDecisions.windowNight,
      processStarted: claudeDecisions.processStarted,
    })
    .from(claudeDecisions)
    .where(
      and(
        gte(claudeDecisions.requestedAtMs, fromMs),
        lt(claudeDecisions.requestedAtMs, toMs),
      ),
    );

  const risk = await db
    .select({
      approved: riskEvents.approved,
      checkNames: riskEvents.checkNames,
      checkPasses: riskEvents.checkPasses,
    })
    .from(riskEvents)
    .where(
      and(
        eq(riskEvents.kind, 'entry'),
        gte(riskEvents.evaluatedAtMs, fromMs),
        lt(riskEvents.evaluatedAtMs, toMs),
      ),
    );

  const fillRows = await db
    .select({
      side: fills.side,
      orderType: orders.type,
      quantity: fills.quantity,
      price: fills.price,
      fee: fills.fee,
    })
    .from(fills)
    .innerJoin(orders, eq(orders.clientOrderId, fills.clientOrderId))
    .where(and(gte(fills.atMs, fromMs), lt(fills.atMs, toMs)));

  const quarantined = await db
    .select({ reason: marketDataQuarantine.reason, count: count() })
    .from(marketDataQuarantine)
    .where(
      and(
        gte(marketDataQuarantine.quarantinedAt, new Date(fromMs)),
        lt(marketDataQuarantine.quarantinedAt, new Date(toMs)),
      ),
    )
    .groupBy(marketDataQuarantine.reason);

  const events = await eventsBetween(
    db,
    ['candidate', 'data_health', 'error'],
    fromMs,
    toMs,
  );

  return {
    date,
    fromMs,
    toMs,
    accountBefore: before === undefined ? undefined : accountRow(before),
    accountRows: inDay.map(accountRow),
    peakEquity:
      peak?.peak === null || peak?.peak === undefined
        ? undefined
        : dec(peak.peak),
    positions: await allPositions(db),
    entrySymbols: entries.map((e) => e.symbol),
    candidateReasons: events
      .filter((e) => e.kind === 'candidate')
      .map((e) => e.reason),
    claude,
    claudeCaps,
    riskEvents: risk,
    fills: fillRows.map((f) => ({
      side: f.side,
      orderType: f.orderType,
      quantity: dec(f.quantity),
      price: dec(f.price),
      fee: dec(f.fee),
    })),
    slippageBps,
    dataHealth: events
      .filter((e) => e.kind === 'data_health')
      .map((e) => ({ symbol: e.symbol, reason: e.reason })),
    quarantined: quarantined.map((q) => ({ reason: q.reason, count: q.count })),
    errors: events
      .filter((e) => e.kind === 'error')
      .map((e) => e.reason.split(':')[0] ?? e.reason),
  };
}

/** `trader status`: everything from the database, as plain JSON data. */
export async function readStatus(
  db: Pick<Database, 'select'>,
  nowMs: number,
  night: string | undefined,
  claudeCaps: { entry: number; reassess: number },
): Promise<Record<string, unknown>> {
  const killSwitch = await readKillSwitch(db);
  const [account] = await db
    .select()
    .from(paperAccount)
    .orderBy(desc(paperAccount.atMs))
    .limit(1);
  const open = (await allPositions(db)).filter((p) => p.status === 'OPEN');
  const entries = await db
    .select({ symbol: tradeEntryCounter.symbol, n: count() })
    .from(tradeEntryCounter)
    .where(gt(tradeEntryCounter.enteredAtMs, nowMs - ENTRY_WINDOW_MS))
    .groupBy(tradeEntryCounter.symbol);

  // Tonight, or the most recent night when the window is closed.
  let shownNight = night;
  if (shownNight === undefined) {
    const [last] = await db
      .select({ night: max(claudeDecisions.windowNight) })
      .from(claudeDecisions);
    shownNight = last?.night ?? undefined;
  }
  const calls =
    shownNight === undefined
      ? []
      : await db
          .select({ kind: claudeDecisions.kind, n: count() })
          .from(claudeDecisions)
          .where(
            and(
              eq(claudeDecisions.windowNight, shownNight),
              eq(claudeDecisions.processStarted, true),
            ),
          )
          .groupBy(claudeDecisions.kind);

  const latest = async (kind: 'tick' | 'startup' | 'stopped') => {
    const [row] = await db
      .select({ atMs: traderEvents.atMs, reason: traderEvents.reason })
      .from(traderEvents)
      .where(eq(traderEvents.kind, kind))
      .orderBy(desc(traderEvents.atMs))
      .limit(1);
    return row === undefined
      ? null
      : { at: new Date(row.atMs).toISOString(), reason: row.reason };
  };
  const lastTick = await latest('tick');
  const tickMs = lastTick === null ? nowMs : Date.parse(lastTick.at);
  const health = await eventsBetween(
    db,
    ['data_health'],
    tickMs - 15 * 60_000,
    nowMs + 1,
  );
  const errors = await eventsBetween(
    db,
    ['error'],
    nowMs - ENTRY_WINDOW_MS,
    nowMs + 1,
  );

  return {
    at: new Date(nowMs).toISOString(),
    killSwitch,
    equity:
      account === undefined
        ? null
        : {
            at: new Date(account.atMs).toISOString(),
            equity: dec(account.equity).toFixed(2),
            cash: dec(account.cash).toFixed(2),
            dayStartEquity: dec(account.dayStartEquity).toFixed(2),
            realizedPnl: dec(account.realizedPnl).toFixed(2),
          },
    openPositions: open.map((p) => ({
      symbol: p.symbol,
      quantity: p.quantity.toFixed(),
      costPerUnit: p.costPerUnit.toFixed(),
      mark: p.mark?.toFixed() ?? null,
      stop: p.stop.toFixed(),
      openedAt: new Date(p.openedAtMs).toISOString(),
    })),
    entriesLast24hPerAsset: Object.fromEntries(
      entries.map((e) => [e.symbol, e.n]),
    ),
    claudeCalls: {
      night: shownNight ?? null,
      windowOpen: night !== undefined,
      entry: calls.find((c) => c.kind === 'entry')?.n ?? 0,
      reassess: calls.find((c) => c.kind === 'reassess')?.n ?? 0,
      caps: claudeCaps,
    },
    dataHealth: {
      lastTick,
      incidentsAtLastTick: health.map((h) => ({
        symbol: h.symbol ?? null,
        reason: h.reason,
      })),
    },
    lastStartup: await latest('startup'),
    lastStopped: await latest('stopped'),
    errorsLast24h: errors.length,
  };
}
