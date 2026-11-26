import type { DatabaseIdentity } from '../db/identity.js';
import { KLINES_MAX_LIMIT } from './binance-spot-endpoints.js';
import {
  storedHistory,
  type ClosedKlinesOk,
  type KlineHistory,
  type SpotRest,
  type SpotRestUnknown,
} from './binance-spot.js';
import type { StoredQuarantine, WriteResult } from './bulk-loader.js';
import {
  intervalMs,
  normalizeEpoch,
  type Candle,
  type KlineInterval,
} from './normalizer.js';
import type { StoredQuarantineReason } from './quarantine-reasons.js';
import { freshness, type OutlierOptions } from './validator.js';

// The live REST poller (M1). No Nest and no database here: the adapter, the
// store and the wall clock come in through `PollDeps`. Bars count as closed
// only by the exchange's `serverTime` (the S1c adapter decides that); the wall
// clock only picks how far a request reaches.
//
// Each symbol gets a data-health state. Anything but OK blocks entries. An
// UNKNOWN from the adapter is carried as it is: nothing is retried (Rule 9).
// Reports hold counts, times and reasons only, never a price or a raw row.

/** The intervals one poll covers. */
export const POLL_INTERVALS: readonly KlineInterval[] = ['15m', '1h', '4h'];

/** The `source` of every candle and quarantine row the poller stores. */
export const REST_SOURCE = 'binance_rest';

export type DataHealth = 'OK' | 'STALE' | 'UNKNOWN';

/** Anything but OK blocks entries (Rule 9). Exits are never blocked here. */
export function healthBlocksEntries(health: DataHealth): boolean {
  return health !== 'OK';
}

export type UnknownCause =
  /** The database identity is not VERIFIED, so nothing was fetched or written. */
  | 'identity_unverified'
  /** The adapter answered UNKNOWN; `rest` carries its reason. */
  | 'rest_unknown'
  /** The store failed; the page was rolled back. */
  | 'store_error'
  /** An unexpected error; only its class name is reported. */
  | 'error'
  /** No stored or fetched bar at all. */
  | 'no_data'
  /** The newest bar closes at or after the exchange's `asOfMs`. */
  | 'clock_skew'
  /** Closed slots in the polled range with no accepted bar. */
  | 'missing_bars'
  /** Accepted bars the outlier rule could not judge. */
  | 'unjudged_bars'
  /** A fetched bar differs from the stored one for its slot. */
  | 'stored_conflict'
  /** The stored bars the outlier rule judges against have a hole. */
  | 'stored_gap';

/** One page of REST bars as the store writes it. */
export interface RestStoredCandle {
  readonly candle: Candle;
  /** False for a bar the outlier rule could not judge. */
  readonly outlierChecked: boolean;
  /** The bar's row index in its klines answer. */
  readonly rowIndex: number;
  /** The row as JSON text: data, never instructions. */
  readonly raw: string;
}

export interface RestPage {
  readonly source: string;
  /**
   * The quarantine key's file part for this page, from the symbol, interval
   * and the page's first open time. A re-poll of the same range gives the
   * same key, so its quarantine rows are not stored twice.
   */
  readonly sourceFile: string;
  readonly symbol: string;
  readonly interval: KlineInterval;
  readonly candles: readonly RestStoredCandle[];
  readonly quarantine: readonly StoredQuarantine[];
}

/** What the poller needs from the candle store. */
export interface PollStore {
  /** The newest `limit` stored candles, ascending by open time. */
  recentCandles(
    symbol: string,
    interval: KlineInterval,
    limit: number,
  ): Promise<readonly Candle[]>;
  /** Stores one page in one transaction, or throws and stores nothing. */
  storeRest(page: RestPage): Promise<WriteResult>;
}

export interface PollDeps {
  /** The one adapter of the process, with its limiter. */
  readonly rest: SpotRest;
  readonly store: PollStore;
  readonly identity: DatabaseIdentity;
  /** Picks the request range only; never decides that a bar has closed. */
  readonly wallClockMs: () => number;
}

export interface PollOptions {
  readonly symbols: readonly string[];
  readonly intervals: readonly KlineInterval[];
  readonly outlier: OutlierOptions;
}

export interface IntervalReport {
  readonly interval: KlineInterval;
  readonly health: DataHealth;
  readonly causes: readonly UnknownCause[];
  readonly pages: number;
  readonly fromMs: number | null;
  readonly accepted: number;
  readonly inserted: number;
  readonly alreadyStored: number;
  readonly storedConflicts: number;
  readonly quarantined: Partial<Record<StoredQuarantineReason, number>>;
  readonly missingSlots: number;
  readonly unjudged: number;
  readonly newestCloseTimeMs: number | null;
  /** The exchange time bars were closed against, from the last OK answer. */
  readonly asOfMs: number | null;
  readonly ageMs: number | null;
  readonly clockOffsetMs: number | null;
  readonly rest: {
    readonly reason: string;
    readonly httpStatus: number | null;
    readonly retryAfterMs: number | null;
  } | null;
  readonly error: string | null;
}

export interface SymbolReport {
  readonly symbol: string;
  readonly health: DataHealth;
  readonly blocksEntries: boolean;
  readonly intervals: readonly IntervalReport[];
}

export interface PollSummary {
  readonly identity: DatabaseIdentity['status'];
  readonly symbols: readonly SymbolReport[];
}

/** The worst of several states: UNKNOWN, then STALE, then OK. */
export function worstHealth(states: readonly DataHealth[]): DataHealth {
  if (states.includes('UNKNOWN')) return 'UNKNOWN';
  if (states.includes('STALE')) return 'STALE';
  return 'OK';
}

/** The error's class name only: a message could quote anything. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** Row indexes by row identity, in answer order, for repeated rows too. */
function rowIndexes(rows: readonly unknown[]): Map<unknown, number[]> {
  const indexes = new Map<unknown, number[]>();
  rows.forEach((row, index) => {
    const list = indexes.get(row) ?? [];
    list.push(index);
    indexes.set(row, list);
  });
  return indexes;
}

/** Maps one OK answer back to its rows, as the store writes them. */
export function restPage(
  symbol: string,
  interval: KlineInterval,
  result: ClosedKlinesOk,
): RestPage {
  const sourceFile = `${REST_SOURCE}/klines/${symbol}/${interval}/${String(result.range.fromMs)}`;
  const indexes = rowIndexes(result.rawRows);
  const quarantinedRows = new Set<number>();
  const quarantine = result.quarantined.map((record): StoredQuarantine => {
    const rowIndex = indexes.get(record.raw)?.shift();
    if (rowIndex === undefined) {
      throw new Error('A quarantine record does not map to a klines row');
    }
    quarantinedRows.add(rowIndex);
    return {
      source: REST_SOURCE,
      sourceFile,
      rowIndex,
      symbol,
      timeframe: interval,
      reason: record.reason,
      openTimeMs: record.openTimeMs ?? null,
      raw: JSON.stringify(record.raw),
    };
  });

  // Each accepted candle is the first row of its slot not quarantined: the
  // copy the validator kept.
  const firstRow = new Map<number, number>();
  result.rawRows.forEach((row, index) => {
    if (quarantinedRows.has(index) || !Array.isArray(row)) return;
    const epoch = normalizeEpoch((row as unknown[])[0]);
    if (epoch.ok && !firstRow.has(epoch.ms)) firstRow.set(epoch.ms, index);
  });
  const unjudged = new Set(result.unjudged);
  const candles = result.candles.map((candle): RestStoredCandle => {
    const rowIndex = firstRow.get(candle.openTimeMs);
    if (rowIndex === undefined) {
      throw new Error('An accepted candle does not map to a klines row');
    }
    return {
      candle,
      outlierChecked: !unjudged.has(candle.openTimeMs),
      rowIndex,
      raw: JSON.stringify(result.rawRows[rowIndex]),
    };
  });
  return {
    source: REST_SOURCE,
    sourceFile,
    symbol,
    interval,
    candles,
    quarantine,
  };
}

function emptyReport(interval: KlineInterval): IntervalReport {
  return {
    interval,
    health: 'UNKNOWN',
    causes: [],
    pages: 0,
    fromMs: null,
    accepted: 0,
    inserted: 0,
    alreadyStored: 0,
    storedConflicts: 0,
    quarantined: {},
    missingSlots: 0,
    unjudged: 0,
    newestCloseTimeMs: null,
    asOfMs: null,
    ageMs: null,
    clockOffsetMs: null,
    rest: null,
    error: null,
  };
}

function restDetail(unknown: SpotRestUnknown): IntervalReport['rest'] {
  return {
    reason: unknown.reason,
    httpStatus: unknown.httpStatus ?? null,
    retryAfterMs: unknown.retryAfterMs ?? null,
  };
}

/** True when the candles fill consecutive slots. */
function contiguous(candles: readonly Candle[], stepMs: number): boolean {
  return candles.every((candle, index) => {
    const previous = candles[index - 1];
    return (
      previous === undefined ||
      candle.openTimeMs - previous.openTimeMs === stepMs
    );
  });
}

async function pollInterval(
  symbol: string,
  interval: KlineInterval,
  options: PollOptions,
  deps: PollDeps,
): Promise<IntervalReport> {
  const stepMs = intervalMs(interval);
  let report: IntervalReport = emptyReport(interval);
  const causes = new Set<UnknownCause>();
  const quarantined: Partial<Record<StoredQuarantineReason, number>> = {};
  let lastOk: ClosedKlinesOk | undefined;

  try {
    // The S1b history rule: enough stored bars that the first new bar is
    // judged against `window` earlier ratios.
    const stored = await deps.store.recentCandles(
      symbol,
      interval,
      options.outlier.window + 1,
    );
    if (!contiguous(stored, stepMs)) causes.add('stored_gap');
    const last = stored.at(-1);

    // The wall clock reaches one slot past now; the adapter clamps the range
    // to what the exchange has closed.
    const wallToMs = Math.floor(deps.wallClockMs() / stepMs) * stepMs + stepMs;
    const fromMs =
      last === undefined
        ? wallToMs - KLINES_MAX_LIMIT * stepMs
        : last.openTimeMs + stepMs;
    const toMs = Math.max(wallToMs, fromMs + stepMs);
    report = { ...report, fromMs };

    let history: KlineHistory | undefined =
      stored.length === 0 ? undefined : storedHistory(symbol, interval, stored);
    let newestCloseTimeMs = last?.closeTimeMs;
    for (let cursor = fromMs; cursor < toMs;) {
      const pageToMs = Math.min(toMs, cursor + KLINES_MAX_LIMIT * stepMs);
      const result = await deps.rest.closedKlines({
        symbol,
        interval,
        fromMs: cursor,
        toMs: pageToMs,
        outlier: options.outlier,
        ...(history === undefined ? {} : { history }),
      });
      report = { ...report, pages: report.pages + 1 };
      if (result.status !== 'OK') {
        causes.add('rest_unknown');
        report = { ...report, rest: restDetail(result) };
        break;
      }
      lastOk = result;
      for (const record of result.quarantined) {
        quarantined[record.reason] = (quarantined[record.reason] ?? 0) + 1;
      }
      const missingSlots = result.missing.reduce(
        (sum, range) => sum + (range.toMs - range.fromMs) / stepMs,
        0,
      );
      report = {
        ...report,
        accepted: report.accepted + result.candles.length,
        missingSlots: report.missingSlots + missingSlots,
        unjudged: report.unjudged + result.unjudged.length,
      };
      if (result.range.toMs > result.range.fromMs) {
        let written: WriteResult;
        try {
          written = await deps.store.storeRest(
            restPage(symbol, interval, result),
          );
        } catch (error) {
          causes.add('store_error');
          report = { ...report, error: errorName(error) };
          break;
        }
        report = {
          ...report,
          inserted: report.inserted + written.inserted,
          alreadyStored: report.alreadyStored + written.alreadyStored,
          storedConflicts: report.storedConflicts + written.storedConflicts,
        };
      }
      const newest = result.candles.at(-1);
      if (newest !== undefined) newestCloseTimeMs = newest.closeTimeMs;
      history = result.history;
      // Clamped at the exchange's closed boundary: nothing more has closed.
      if (result.range.toMs < pageToMs) break;
      cursor = pageToMs;
    }

    if (report.missingSlots > 0) causes.add('missing_bars');
    if (report.unjudged > 0) causes.add('unjudged_bars');
    if (report.storedConflicts > 0) causes.add('stored_conflict');
    report = { ...report, newestCloseTimeMs: newestCloseTimeMs ?? null };
  } catch (error) {
    causes.add('error');
    report = { ...report, error: errorName(error) };
  }

  let health: DataHealth = causes.size > 0 ? 'UNKNOWN' : 'OK';
  if (lastOk === undefined) {
    if (health === 'OK') causes.add('error');
    health = 'UNKNOWN';
  } else {
    report = {
      ...report,
      asOfMs: lastOk.asOfMs,
      clockOffsetMs: lastOk.clockOffsetMs,
    };
    // Fresh means the newest bar is the last slot the exchange has closed:
    // its age from close is under one interval.
    const fresh = freshness(
      report.newestCloseTimeMs ?? undefined,
      lastOk.asOfMs,
      stepMs - 1,
    );
    if (fresh.status === 'UNKNOWN') {
      causes.add(fresh.reason);
      health = 'UNKNOWN';
    } else {
      report = { ...report, ageMs: fresh.ageMs };
      if (fresh.status === 'STALE' && health === 'OK') health = 'STALE';
    }
  }
  return { ...report, health, causes: [...causes], quarantined };
}

/**
 * One pass over `options.symbols` and `options.intervals`, one request at a
 * time. Without a VERIFIED identity nothing is fetched or written, and every
 * symbol is UNKNOWN.
 */
export async function pollOnce(
  options: PollOptions,
  deps: PollDeps,
): Promise<PollSummary> {
  const symbols: SymbolReport[] = [];
  for (const symbol of options.symbols) {
    const intervals: IntervalReport[] = [];
    for (const interval of options.intervals) {
      intervals.push(
        deps.identity.status === 'VERIFIED'
          ? await pollInterval(symbol, interval, options, deps)
          : {
              ...emptyReport(interval),
              causes: ['identity_unverified'],
            },
      );
    }
    const health = worstHealth(intervals.map((report) => report.health));
    symbols.push({
      symbol,
      health,
      blocksEntries: healthBlocksEntries(health),
      intervals,
    });
  }
  return { identity: deps.identity.status, symbols };
}
