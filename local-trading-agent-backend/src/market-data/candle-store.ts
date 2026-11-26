import { and, asc, desc, eq, gte, inArray, lt } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { assets, candles, marketDataQuarantine } from '../db/schema.js';
import { Decimal } from '../shared/decimal.js';
import type { BulkFile } from './binance-vision.js';
import type { CsvLine } from './bulk-csv.js';
import {
  BULK_SOURCE,
  quarantineRow,
  storedRows,
  type CandleSink,
  type StoredQuarantine,
  type WriteResult,
} from './bulk-loader.js';
import type { Candle, KlineInterval } from './normalizer.js';
import type { PollStore, RestPage } from './poller.js';
import { parseQuarantinedKline } from './quarantined-kline.js';
import type { KlineBatch } from './validator.js';

// The one place under src/ that writes market data (S1b). Writes go only
// through the Drizzle query builder with bound parameters: no raw SQL, and a
// stored row is never changed or removed. Each bulk file and each REST page
// is one transaction.

/** The Drizzle transaction handle. */
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * Rows per insert statement. Postgres binds at most 65,535 parameters per
 * statement; a candle row binds 17 and a quarantine row 9, so 1,000 rows stay
 * well under it.
 */
export const INSERT_CHUNK_ROWS = 1000;

const EXCHANGE = 'binance';
const MARKET_TYPE = 'spot';
const QUOTE_ASSET = 'USDT';

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < items.length; at += INSERT_CHUNK_ROWS) {
    out.push(items.slice(at, at + INSERT_CHUNK_ROWS));
  }
  return out;
}

type StoredCandleRow = typeof candles.$inferSelect;

/** The ten market fields: the times by `===`, the rest by `Decimal.eq`. */
export function sameMarketFields(
  row: StoredCandleRow,
  candle: Candle,
): boolean {
  return (
    row.openTimeMs === candle.openTimeMs &&
    row.closeTimeMs === candle.closeTimeMs &&
    new Decimal(row.open).eq(candle.open) &&
    new Decimal(row.high).eq(candle.high) &&
    new Decimal(row.low).eq(candle.low) &&
    new Decimal(row.close).eq(candle.close) &&
    new Decimal(row.volume).eq(candle.volume) &&
    new Decimal(row.quoteVolume).eq(candle.quoteVolume) &&
    new Decimal(row.takerBuyBaseVolume).eq(candle.takerBuyBaseVolume) &&
    new Decimal(row.takerBuyQuoteVolume).eq(candle.takerBuyQuoteVolume) &&
    new Decimal(row.tradeCount.toString()).eq(candle.tradeCount)
  );
}

/** A stored row as a Candle: money back to Decimal from its exact string. */
function candleFromRow(
  symbol: string,
  interval: KlineInterval,
  row: StoredCandleRow,
): Candle {
  return {
    symbol,
    interval,
    openTimeMs: row.openTimeMs,
    closeTimeMs: row.closeTimeMs,
    open: new Decimal(row.open),
    high: new Decimal(row.high),
    low: new Decimal(row.low),
    close: new Decimal(row.close),
    volume: new Decimal(row.volume),
    quoteVolume: new Decimal(row.quoteVolume),
    takerBuyBaseVolume: new Decimal(row.takerBuyBaseVolume),
    takerBuyQuoteVolume: new Decimal(row.takerBuyQuoteVolume),
    tradeCount: Number(row.tradeCount),
  };
}

/** Where a batch of rows comes from, for the rows the store writes. */
interface Target {
  readonly symbol: string;
  readonly interval: KlineInterval;
  readonly source: string;
}

/** One candle to store, and its `stored_conflict` row if it differs. */
interface Incoming {
  readonly candle: Candle;
  readonly outlierChecked: boolean;
  readonly conflict: () => StoredQuarantine;
}

export class DrizzleCandleSink implements CandleSink, PollStore {
  constructor(private readonly db: Database) {}

  storeFile(
    file: BulkFile,
    batch: KlineBatch,
    lines: readonly CsvLine[],
  ): Promise<WriteResult> {
    const rows = storedRows(file, batch, lines);
    return this.storeRows(
      { symbol: file.symbol, interval: file.interval, source: BULK_SOURCE },
      rows.candles.map(({ candle, outlierChecked, line }) => ({
        candle,
        outlierChecked,
        conflict: () =>
          quarantineRow(file, line, 'stored_conflict', candle.openTimeMs),
      })),
      rows.quarantine,
    );
  }

  /** Stores one REST page (M1), with the same rules as a bulk file. */
  storeRest(page: RestPage): Promise<WriteResult> {
    return this.storeRows(
      { symbol: page.symbol, interval: page.interval, source: page.source },
      page.candles.map(({ candle, outlierChecked, rowIndex, raw }) => ({
        candle,
        outlierChecked,
        conflict: (): StoredQuarantine => ({
          source: page.source,
          sourceFile: page.sourceFile,
          rowIndex,
          symbol: page.symbol,
          timeframe: page.interval,
          reason: 'stored_conflict',
          openTimeMs: candle.openTimeMs,
          raw,
        }),
      })),
      page.quarantine,
    );
  }

  /** The newest `limit` stored candles, ascending by open time. */
  async recentCandles(
    symbol: string,
    interval: KlineInterval,
    limit: number,
  ): Promise<Candle[]> {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError('limit must be an integer >= 1');
    }
    const rows = await this.db
      .select({ candle: candles })
      .from(candles)
      .innerJoin(assets, eq(candles.assetId, assets.id))
      .where(
        and(
          eq(assets.exchange, EXCHANGE),
          eq(assets.marketType, MARKET_TYPE),
          eq(assets.symbol, symbol),
          eq(candles.timeframe, interval),
        ),
      )
      .orderBy(desc(candles.openTimeMs))
      .limit(limit);
    return rows
      .reverse()
      .map(({ candle: row }) => candleFromRow(symbol, interval, row));
  }

  /**
   * Stored candles with `fromMs <= open_time_ms < toMs`, ascending by open
   * time. Read-only (M3 replay).
   */
  async candlesBetween(
    symbol: string,
    interval: KlineInterval,
    fromMs: number,
    toMs: number,
  ): Promise<Candle[]> {
    const rows = await this.db
      .select({ candle: candles })
      .from(candles)
      .innerJoin(assets, eq(candles.assetId, assets.id))
      .where(
        and(
          eq(assets.exchange, EXCHANGE),
          eq(assets.marketType, MARKET_TYPE),
          eq(assets.symbol, symbol),
          eq(candles.timeframe, interval),
          gte(candles.openTimeMs, fromMs),
          lt(candles.openTimeMs, toMs),
        ),
      )
      .orderBy(asc(candles.openTimeMs));
    return rows.map(({ candle: row }) => candleFromRow(symbol, interval, row));
  }

  /**
   * Candles quarantined as `outlier` with `fromMs <= open_time_ms < toMs`,
   * re-parsed from their raw line, one per open time (the earliest
   * quarantined that parses), ascending. Read-only (M3.1 replay exits).
   */
  async outlierCandlesBetween(
    symbol: string,
    interval: KlineInterval,
    fromMs: number,
    toMs: number,
  ): Promise<Candle[]> {
    const rows = await this.db
      .select({
        openTimeMs: marketDataQuarantine.openTimeMs,
        raw: marketDataQuarantine.raw,
      })
      .from(marketDataQuarantine)
      .where(
        and(
          eq(marketDataQuarantine.symbol, symbol),
          eq(marketDataQuarantine.timeframe, interval),
          eq(marketDataQuarantine.reason, 'outlier'),
          gte(marketDataQuarantine.openTimeMs, fromMs),
          lt(marketDataQuarantine.openTimeMs, toMs),
        ),
      )
      .orderBy(
        asc(marketDataQuarantine.openTimeMs),
        asc(marketDataQuarantine.quarantinedAt),
        asc(marketDataQuarantine.sourceFile),
        asc(marketDataQuarantine.rowIndex),
      );
    const out = new Map<number, Candle>();
    for (const row of rows) {
      if (row.openTimeMs === null || out.has(row.openTimeMs)) continue;
      const candle = parseQuarantinedKline(row.raw, symbol, interval);
      if (candle?.openTimeMs === row.openTimeMs)
        out.set(row.openTimeMs, candle);
    }
    return [...out.values()];
  }

  private storeRows(
    target: Target,
    incoming: readonly Incoming[],
    quarantine: readonly StoredQuarantine[],
  ): Promise<WriteResult> {
    return this.db.transaction(async (tx) => {
      const assetId = await this.assetId(tx, target.symbol);
      const insertedTimes = await this.insertCandles(
        tx,
        assetId,
        target,
        incoming,
      );
      const notInserted = incoming.filter(
        ({ candle }) => !insertedTimes.has(candle.openTimeMs),
      );
      const conflicts = await this.conflicts(tx, assetId, target, notInserted);
      await this.insertQuarantine(tx, [...quarantine, ...conflicts]);
      return {
        inserted: insertedTimes.size,
        alreadyStored: notInserted.length - conflicts.length,
        storedConflicts: conflicts.length,
      };
    });
  }

  /** Inserts the asset if it is absent, then reads its id. */
  protected async assetId(tx: Transaction, symbol: string): Promise<string> {
    await tx
      .insert(assets)
      .values({
        exchange: EXCHANGE,
        marketType: MARKET_TYPE,
        symbol,
        baseAsset: symbol.slice(0, -QUOTE_ASSET.length),
        quoteAsset: QUOTE_ASSET,
      })
      .onConflictDoNothing();
    const found = await tx
      .select({ id: assets.id })
      .from(assets)
      .where(
        and(
          eq(assets.exchange, EXCHANGE),
          eq(assets.marketType, MARKET_TYPE),
          eq(assets.symbol, symbol),
        ),
      );
    const [asset] = found;
    if (found.length !== 1 || asset === undefined) {
      throw new Error('Expected exactly one asset row');
    }
    return asset.id;
  }

  /** The open times of the candles this call inserted. */
  protected async insertCandles(
    tx: Transaction,
    assetId: string,
    target: Target,
    stored: readonly Incoming[],
  ): Promise<Set<number>> {
    const inserted = new Set<number>();
    for (const chunk of chunks(stored)) {
      const returned = await tx
        .insert(candles)
        .values(
          chunk.map(({ candle, outlierChecked }) => ({
            assetId,
            timeframe: target.interval,
            openTimeMs: candle.openTimeMs,
            closeTimeMs: candle.closeTimeMs,
            open: candle.open.toFixed(),
            high: candle.high.toFixed(),
            low: candle.low.toFixed(),
            close: candle.close.toFixed(),
            volume: candle.volume.toFixed(),
            quoteVolume: candle.quoteVolume.toFixed(),
            takerBuyBaseVolume: candle.takerBuyBaseVolume.toFixed(),
            takerBuyQuoteVolume: candle.takerBuyQuoteVolume.toFixed(),
            tradeCount: BigInt(candle.tradeCount),
            isClosed: true,
            outlierChecked,
            source: target.source,
          })),
        )
        .onConflictDoNothing()
        .returning({ openTimeMs: candles.openTimeMs });
      for (const row of returned) inserted.add(row.openTimeMs);
    }
    return inserted;
  }

  /**
   * Compares each candle that was already stored with the stored row. A
   * difference quarantines the incoming row as `stored_conflict`; the stored
   * row is never changed, `outlier_checked` included.
   */
  protected async conflicts(
    tx: Transaction,
    assetId: string,
    target: Target,
    notInserted: readonly Incoming[],
  ): Promise<StoredQuarantine[]> {
    const found: StoredQuarantine[] = [];
    for (const chunk of chunks(notInserted)) {
      const storedRowsFound = await tx
        .select()
        .from(candles)
        .where(
          and(
            eq(candles.assetId, assetId),
            eq(candles.timeframe, target.interval),
            inArray(
              candles.openTimeMs,
              chunk.map(({ candle }) => candle.openTimeMs),
            ),
          ),
        );
      const byTime = new Map(
        storedRowsFound.map((row) => [row.openTimeMs, row]),
      );
      for (const { candle, conflict } of chunk) {
        const row = byTime.get(candle.openTimeMs);
        if (row === undefined) {
          // Not inserted and not stored: the database changed under us.
          throw new Error('A candle was neither inserted nor stored');
        }
        if (!sameMarketFields(row, candle)) found.push(conflict());
      }
    }
    return found;
  }

  /** Appends the quarantine rows; a row already recorded stays as it is. */
  protected async insertQuarantine(
    tx: Transaction,
    rows: readonly StoredQuarantine[],
  ): Promise<void> {
    for (const chunk of chunks(rows)) {
      await tx
        .insert(marketDataQuarantine)
        .values(
          chunk.map((row) => ({
            source: row.source,
            sourceFile: row.sourceFile,
            rowIndex: row.rowIndex,
            symbol: row.symbol,
            timeframe: row.timeframe,
            reason: row.reason,
            openTimeMs: row.openTimeMs,
            raw: row.raw,
          })),
        )
        .onConflictDoNothing();
    }
  }
}
