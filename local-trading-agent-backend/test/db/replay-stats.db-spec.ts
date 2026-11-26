import { count } from 'drizzle-orm';
import { Client } from 'pg';
import {
  connectDatabase,
  type DatabaseConnection,
} from '../../src/db/client.js';
import {
  assets,
  candles,
  replayTestRuns,
  strategyStats,
} from '../../src/db/schema.js';
import { DrizzleCandleSink } from '../../src/market-data/candle-store.js';
import {
  EXIT_FAILED,
  EXIT_OK,
  run,
  TEST_CONSENT,
  type ReplayDeps,
} from '../../src/replay.js';
import { Decimal } from '../../src/shared/decimal.js';
import { PAPER_COSTS } from '../../src/stats/fill-model.js';
import {
  claimTestRun,
  loadStats,
  replaceStats,
} from '../../src/stats/stats-store.js';
import type { StatsRow } from '../../src/stats/stats.js';
import {
  composeUrl,
  createTestDatabase,
  dropTestDatabase,
  newTestDatabaseName,
  runDbMigrate,
  testDatabaseUrl,
} from '../fixtures/db.js';

// M3 on throwaway trader_test_* databases: the test split runs once per
// strategy version, and strategy_stats round-trips exactly.

let admin: Client;
let name: string;
let connection: DatabaseConnection;

beforeAll(async () => {
  admin = new Client({ connectionString: composeUrl('postgres') });
  await admin.connect();
  name = newTestDatabaseName();
  await createTestDatabase(admin, name);
  const result = await runDbMigrate(testDatabaseUrl(name));
  if (result.code !== 0) throw new Error(`migrate failed: ${result.stderr}`);
  connection = await connectDatabase({
    DATABASE_URL: testDatabaseUrl(name),
    TRADER_MODE: 'paper',
  });
}, 60_000);

afterAll(async () => {
  await connection.close();
  await dropTestDatabase(admin, name);
  await admin.end();
});

function deps(reports: string[]): ReplayDeps {
  const quiet = { log: () => {}, warn: () => {}, error: () => {} };
  return {
    openContext: () =>
      Promise.resolve({
        identity: { status: 'VERIFIED', marker: 'fixture' },
        db: connection.db,
        logger: quiet,
        close: () => Promise.resolve(),
      }),
    bootFailed: () => {},
    // No stored candles: every step is data_unknown, and nothing trades.
    source: () => ({
      candlesBetween: () => Promise.resolve([]),
      outlierCandlesBetween: () => Promise.resolve([]),
    }),
    writeReport: (_dir, file) => {
      reports.push(file);
      return file;
    },
    stderr: () => {},
  };
}

describe('the test split runs once per strategy version', () => {
  it('claimTestRun records a version once and refuses it after', async () => {
    expect(await claimTestRun(connection.db, 'fixture-version')).toBe(true);
    expect(await claimTestRun(connection.db, 'fixture-version')).toBe(false);
    expect(await claimTestRun(connection.db, 'other-version')).toBe(true);
  });

  it('a second `replay --split test` refuses, and writes no report', async () => {
    const reports: string[] = [];
    const argv = ['--split', 'test', TEST_CONSENT];

    expect(await run(argv, deps(reports))).toBe(EXIT_OK);
    expect(reports).toHaveLength(1);
    expect(await run(argv, deps(reports))).toBe(EXIT_FAILED);
    expect(reports).toHaveLength(1);

    const [runs] = await connection.db
      .select({ n: count() })
      .from(replayTestRuns);
    expect(runs?.n).toBe(3);
  }, 120_000);
});

describe('strategy_stats', () => {
  const row = (n: number, assetRegime: StatsRow['assetRegime']): StatsRow => ({
    strategyVersion: 'v-stats',
    split: 'train',
    windowFilter: 'd14',
    marketRegime: 'WEAK_BULL',
    assetRegime,
    n,
    wins: 1,
    winRate: new Decimal(1).div(n),
    avgWinR: new Decimal('2.123456789012345678'),
    avgLossR: undefined,
    expectancyR: new Decimal('-0.1'),
    expectancyGrossR: new Decimal('0.05'),
    totalR: new Decimal('-0.1').times(n),
    costModelVersion: PAPER_COSTS.version,
    slippageBps: PAPER_COSTS.slippageBps,
    takerFeeBps: PAPER_COSTS.takerFeeBps,
    halfSpreadBps: PAPER_COSTS.halfSpreadBps,
    dataFromMs: Date.UTC(2022, 0, 1),
    dataToMs: Date.UTC(2024, 6, 1),
    provisional: true,
  });

  it('replaces the rows of a version and split, and reads them back exactly', async () => {
    await replaceStats(connection.db, 'v-stats', 'train', [
      row(3, 'STRONG_BULL'),
      row(40, 'RECOVERY'),
    ]);
    await replaceStats(connection.db, 'v-stats', 'train', [
      row(41, 'RECOVERY'),
    ]);

    const loaded = await loadStats(connection.db, 'v-stats');
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({
      assetRegime: 'RECOVERY',
      n: 41,
      costModelVersion: PAPER_COSTS.version,
    });
    expect(loaded[0]?.expectancyGrossR.eq('0.05')).toBe(true);

    const [stored] = await connection.db.select().from(strategyStats);
    expect(stored?.avgWinR).toBe('2.123456789012345678');
    expect(stored?.avgLossR).toBeNull();
    expect(stored?.provisional).toBe(true);
  });
});

describe('the replay reads candles by range (candlesBetween)', () => {
  it('returns fromMs <= open time < toMs for one symbol and interval, ascending, as Decimal', async () => {
    const [asset] = await connection.db
      .insert(assets)
      .values({
        exchange: 'binance',
        marketType: 'spot',
        symbol: 'ETHUSDT',
        baseAsset: 'ETH',
        quoteAsset: 'USDT',
      })
      .returning({ id: assets.id });
    const M15 = 15 * 60 * 1000;
    const base = Date.UTC(2024, 0, 1);
    const row = (i: number, timeframe: string) => ({
      assetId: asset?.id as string,
      timeframe,
      openTimeMs: base + i * M15,
      closeTimeMs: base + (i + 1) * M15 - 1,
      open: `100.${String(i)}`,
      high: '101.123456789012345678901',
      low: '99',
      close: '100.5',
      volume: '1',
      quoteVolume: '100',
      takerBuyBaseVolume: '0.5',
      takerBuyQuoteVolume: '50',
      tradeCount: 3n,
      isClosed: true,
      outlierChecked: true,
      source: 'fixture',
    });
    await connection.db
      .insert(candles)
      .values([3, 0, 2, 1].map((i) => row(i, '15m')).concat([row(1, '1h')]));

    const got = await new DrizzleCandleSink(connection.db).candlesBetween(
      'ETHUSDT',
      '15m',
      base + M15,
      base + 3 * M15,
    );

    expect(got.map((c) => c.openTimeMs)).toEqual([base + M15, base + 2 * M15]);
    expect(got[0]?.open.eq('100.1')).toBe(true);
    expect(got[0]?.high.toFixed()).toBe('101.123456789012345678901');
    expect(got[0]?.interval).toBe('15m');
    expect(got[0]?.symbol).toBe('ETHUSDT');
  });
});
