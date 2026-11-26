import { and, eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { replayTestRuns, strategyStats } from '../db/schema.js';
import { Decimal } from '../shared/decimal.js';
import type { EvStatsRow } from './ev.js';
import type { SplitName } from './replay.js';
import type { StatsRow } from './stats.js';

// The database side of the stats (M3): strategy_stats and replay_test_runs.
// The replay reads candles through DrizzleCandleSink.candlesBetween and
// writes only these two tables.

/**
 * Records that the test split ran for `strategyVersion`. Returns false, and
 * writes nothing, when it already ran: the test split runs once per version.
 */
export async function claimTestRun(
  db: Database,
  strategyVersion: string,
): Promise<boolean> {
  const inserted = await db
    .insert(replayTestRuns)
    .values({ strategyVersion })
    .onConflictDoNothing()
    .returning({ strategyVersion: replayTestRuns.strategyVersion });
  return inserted.length === 1;
}

/** Replaces every row of (strategyVersion, split) in one transaction. */
export async function replaceStats(
  db: Database,
  strategyVersion: string,
  split: SplitName,
  rows: readonly StatsRow[],
): Promise<void> {
  if (
    rows.some((r) => r.strategyVersion !== strategyVersion || r.split !== split)
  ) {
    throw new RangeError('every row must belong to the version and split');
  }
  await db.transaction(async (tx) => {
    await tx
      .delete(strategyStats)
      .where(
        and(
          eq(strategyStats.strategyVersion, strategyVersion),
          eq(strategyStats.split, split),
        ),
      );
    if (rows.length === 0) return;
    await tx.insert(strategyStats).values(
      rows.map((r) => ({
        strategyVersion: r.strategyVersion,
        split: r.split,
        windowFilter: r.windowFilter,
        marketRegime: r.marketRegime,
        assetRegime: r.assetRegime,
        n: r.n,
        wins: r.wins,
        winRate: r.winRate.toFixed(),
        avgWinR: r.avgWinR?.toFixed() ?? null,
        avgLossR: r.avgLossR?.toFixed() ?? null,
        expectancyR: r.expectancyR.toFixed(),
        expectancyGrossR: r.expectancyGrossR.toFixed(),
        totalR: r.totalR.toFixed(),
        costModelVersion: r.costModelVersion,
        slippageBps: r.slippageBps.toFixed(),
        takerFeeBps: r.takerFeeBps.toFixed(),
        halfSpreadBps: r.halfSpreadBps.toFixed(),
        dataFromMs: r.dataFromMs,
        dataToMs: r.dataToMs,
        provisional: true,
      })),
    );
  });
}

/** Every stats row of a strategy version, for evFor. */
export async function loadStats(
  db: Database,
  strategyVersion: string,
): Promise<EvStatsRow[]> {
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
  }));
}
