import { and, desc, eq, gt, gte, inArray, lt } from 'drizzle-orm';
import type { SnapshotStatsRow } from '../claude/snapshot.js';
import type { Database } from '../db/client.js';
import {
  assets,
  candles,
  marketDataQuarantine,
  strategyStats,
  traderEvents,
} from '../db/schema.js';
import type { CandleVerification } from '../risk/checks.js';
import { Decimal } from '../shared/decimal.js';

// The database side of the run loop (M6). Thin: bound parameters only, no
// trading logic. The loop itself (loop.ts) takes these as plain functions.

export type TraderEventKind =
  | 'startup'
  | 'paused'
  | 'tick'
  | 'data_health'
  | 'candidate'
  | 'error'
  | 'kill'
  | 'flatten_requested'
  | 'flatten_done'
  | 'preflight'
  | 'report'
  | 'stopped';

/** One loop event. `reason` is a code-side reason code, never outside text. */
export interface TraderEvent {
  readonly atMs: number;
  readonly kind: TraderEventKind;
  readonly symbol?: string;
  readonly reason: string;
}

export type EventSink = (event: TraderEvent) => Promise<void>;

/** Longest reason code stored; anything longer is cut. */
const MAX_REASON_CHARS = 500;

export function drizzleEventSink(db: Database): EventSink {
  return async (event) => {
    await db.insert(traderEvents).values({
      atMs: event.atMs,
      kind: event.kind,
      symbol: event.symbol ?? null,
      reason: event.reason.slice(0, MAX_REASON_CHARS),
    });
  };
}

/** The newest `flatten_requested` after `afterMs`, if any. */
export async function latestFlattenRequest(
  db: Pick<Database, 'select'>,
  afterMs: number,
): Promise<number | undefined> {
  const [row] = await db
    .select({ atMs: traderEvents.atMs })
    .from(traderEvents)
    .where(
      and(
        eq(traderEvents.kind, 'flatten_requested'),
        gt(traderEvents.atMs, afterMs),
      ),
    )
    .orderBy(desc(traderEvents.atMs))
    .limit(1);
  return row?.atMs;
}

/** Every stats row of a version, with the fields the snapshot shows. */
export async function loadSnapshotStats(
  db: Pick<Database, 'select'>,
  strategyVersion: string,
): Promise<SnapshotStatsRow[]> {
  const rows = await db
    .select()
    .from(strategyStats)
    .where(eq(strategyStats.strategyVersion, strategyVersion));
  return rows.map((row) => ({
    strategyVersion: row.strategyVersion,
    split: row.split,
    windowFilter: row.windowFilter,
    marketRegime: row.marketRegime,
    assetRegime: row.assetRegime,
    n: row.n,
    expectancyGrossR: new Decimal(row.expectancyGrossR),
    expectancyR: new Decimal(row.expectancyR),
    costModelVersion: row.costModelVersion,
    winRate: new Decimal(row.winRate),
    avgWinR: row.avgWinR === null ? undefined : new Decimal(row.avgWinR),
    avgLossR: row.avgLossR === null ? undefined : new Decimal(row.avgLossR),
  }));
}

/**
 * The stored state of the bars behind an entry's signals (S3, S7a): each
 * bar's `outlier_checked` and whether a quarantine row names its slot. A
 * missing row is not verified.
 */
export async function supportBars(
  db: Pick<Database, 'select'>,
  symbol: string,
  wanted: readonly { timeframe: string; openTimeMs: number }[],
): Promise<CandleVerification[]> {
  const out: CandleVerification[] = [];
  for (const bar of wanted) {
    const [row] = await db
      .select({ outlierChecked: candles.outlierChecked })
      .from(candles)
      .innerJoin(assets, eq(assets.id, candles.assetId))
      .where(
        and(
          eq(assets.symbol, symbol),
          eq(candles.timeframe, bar.timeframe),
          eq(candles.openTimeMs, bar.openTimeMs),
        ),
      )
      .limit(1);
    const quarantined = await db
      .select({ reason: marketDataQuarantine.reason })
      .from(marketDataQuarantine)
      .where(
        and(
          eq(marketDataQuarantine.symbol, symbol),
          eq(marketDataQuarantine.timeframe, bar.timeframe),
          eq(marketDataQuarantine.openTimeMs, bar.openTimeMs),
        ),
      )
      .limit(1);
    out.push({
      timeframe: bar.timeframe,
      openTimeMs: bar.openTimeMs,
      outlierChecked: row?.outlierChecked ?? false,
      quarantined: quarantined.length > 0,
      // A stored bar the outlier rule could not judge has outlier_checked
      // false, so `unjudged` follows from the row.
      unjudged: row === undefined ? true : !row.outlierChecked,
    });
  }
  return out;
}

/** Loop events of some kinds in [fromMs, toMs). */
export async function eventsBetween(
  db: Pick<Database, 'select'>,
  kinds: readonly TraderEventKind[],
  fromMs: number,
  toMs: number,
): Promise<TraderEvent[]> {
  const rows = await db
    .select({
      atMs: traderEvents.atMs,
      kind: traderEvents.kind,
      symbol: traderEvents.symbol,
      reason: traderEvents.reason,
    })
    .from(traderEvents)
    .where(
      and(
        inArray(traderEvents.kind, [...kinds]),
        gte(traderEvents.atMs, fromMs),
        lt(traderEvents.atMs, toMs),
      ),
    )
    .orderBy(traderEvents.atMs);
  return rows.map((row) => ({
    atMs: row.atMs,
    kind: row.kind as TraderEventKind,
    ...(row.symbol === null ? {} : { symbol: row.symbol }),
    reason: row.reason,
  }));
}

/**
 * One `trader run` at a time (D11): a session advisory lock on a dedicated
 * connection, held for the life of the process. `kill --flatten` and
 * `status` use it to tell whether a loop is running.
 */
export const TRADER_LOCK_KEY = '6202611260180001';

export interface TraderLock {
  /** False once the lock's connection broke: the lock is gone. */
  held(): boolean;
  /**
   * Resolves once the lock is found lost: its connection errored or ended,
   * or a check found this session no longer holds it (a Postgres restart
   * drops every session lock). It never resolves after release().
   */
  readonly lost: Promise<void>;
  release(): Promise<void>;
}

/** How often a held lock re-checks that its session still owns it. */
export const TRADER_LOCK_CHECK_MS = 10_000;

export async function tryTraderLock(
  db: Database,
  checkMs: number = TRADER_LOCK_CHECK_MS,
): Promise<TraderLock | undefined> {
  const client = await db.$client.connect();
  let broken = false;
  let released = false;
  let markLost: () => void = () => undefined;
  const lost = new Promise<void>((resolve) => {
    markLost = resolve;
  });
  const breakLock = () => {
    broken = true;
    if (!released) markLost();
  };
  // A checked-out client needs an error listener, or a lost connection
  // would crash the process.
  client.on('error', breakLock);
  client.on('end', breakLock);
  let locked: boolean;
  try {
    const result = await client.query<{ locked: boolean }>(
      'select pg_try_advisory_lock($1::bigint) as locked',
      [TRADER_LOCK_KEY],
    );
    locked = result.rows[0]?.locked === true;
  } catch {
    locked = false;
  }
  if (!locked) {
    released = true;
    client.release(broken);
    return undefined;
  }
  // The connection can come back after a restart with the lock gone, and an
  // idle socket may never report the drop: ask the server directly.
  let checking = false;
  const check = setInterval(() => {
    if (checking || broken || released) return;
    checking = true;
    client
      .query<{ owned: boolean }>(
        `select exists (select 1 from pg_locks
           where locktype = 'advisory' and granted and pid = pg_backend_pid()
             and ((classid::bigint << 32) | objid::bigint) = $1::bigint) as owned`,
        [TRADER_LOCK_KEY],
      )
      .then(
        (result) => {
          if (result.rows[0]?.owned !== true) breakLock();
        },
        breakLock,
      )
      .finally(() => {
        checking = false;
      });
  }, checkMs);
  check.unref();
  return {
    held: () => !broken,
    lost,
    release: async () => {
      released = true;
      clearInterval(check);
      try {
        if (!broken) {
          await client.query('select pg_advisory_unlock($1::bigint)', [
            TRADER_LOCK_KEY,
          ]);
        }
      } finally {
        client.release(broken);
      }
    },
  };
}

/** Whether another process holds the run lock right now. */
export async function traderRunning(db: Database): Promise<boolean> {
  const lock = await tryTraderLock(db);
  if (lock === undefined) return true;
  await lock.release();
  return false;
}
