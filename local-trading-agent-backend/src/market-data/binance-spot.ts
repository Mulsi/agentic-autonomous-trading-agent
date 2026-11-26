import type { BoundedGetResult } from '../shared/bounded-fetch.js';
import {
  KLINES_MAX_LIMIT,
  bookTickerUrl,
  exchangeInfoUrl,
  klinesUrl,
  timeUrl,
} from './binance-spot-endpoints.js';
import { checkInterval, checkSymbol } from './binance-vision.js';
import { trailingFlatRun } from './data-health.js';
import {
  intervalMs,
  normalizeEpoch,
  type Candle,
  type KlineInterval,
} from './normalizer.js';
import {
  MAX_BOOK_TICKER_BODY_BYTES,
  MAX_EXCHANGE_INFO_BODY_BYTES,
  MAX_KLINES_BODY_BYTES,
  MAX_TIME_BODY_BYTES,
  REST_TIMEOUT_MS,
} from './rest-limits.js';
import type { RestHttpGet } from './rest-http.js';
import {
  parseBookTicker,
  parseExchangeInfo,
  parseKlinesPayload,
  parseServerTime,
  type BookTicker,
  type ExchangeInfo,
  type PayloadFailure,
} from './rest-payloads.js';
import {
  admit,
  initialRateLimitState,
  observe,
  parseSpotRestOptions,
  withExchangeLimit,
  type RateLimitState,
  type SpotRestOptions,
} from './rest-rate-limit.js';
import {
  validateKlines,
  type MissingRange,
  type OutlierOptions,
  type QuarantineRecord,
} from './validator.js';

// The read-only spot REST adapter (S1c). No Nest, database, environment or
// logging: the network goes through `RestHttpGet`, and both clocks come from
// `deps`. Neither clock ever decides whether a bar has closed: only the
// exchange's `serverTime`, minus `closeDelayMs`, does.
//
// Every answer is validated data or UNKNOWN with a reason. Nothing is retried
// (Rule 9), nothing is stored, and no UNKNOWN or error carries body text or a
// header value (Rule 11).

/** The response headers every GET asks for. */
const USED_WEIGHT = 'x-mbx-used-weight-1m';
const RETRY_AFTER = 'retry-after';
const PICK = { pickHeaders: [USED_WEIGHT, RETRY_AFTER] } as const;

export interface SpotRestDeps {
  readonly http: RestHttpGet;
  /** Times the limiter only. */
  readonly monotonicMs: () => number;
  /** Used only to report `clockOffsetMs`. */
  readonly wallClockMs: () => number;
}

export type UnknownReason =
  | 'weight_budget'
  | 'rate_limited'
  | 'ip_banned'
  | 'timeout'
  | 'network'
  | 'redirect'
  | 'too_large'
  | 'http_error'
  | PayloadFailure;

/** No data and no history: a reason, the HTTP status when one came, and when to ask again. */
export interface SpotRestUnknown {
  readonly status: 'UNKNOWN';
  readonly reason: UnknownReason;
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;
}

export type WeightSource = 'header' | 'none';

export interface ExchangeInfoOk extends ExchangeInfo {
  readonly status: 'OK';
  readonly weightSource: WeightSource;
}

export type ExchangeInfoResult = ExchangeInfoOk | SpotRestUnknown;

/**
 * A best bid and ask (M4). The exchange sends no time with it, so
 * `receivedAtMs` is the wall clock when the answer arrived.
 */
export interface BookTickerOk extends BookTicker {
  readonly status: 'OK';
  readonly receivedAtMs: number;
  readonly weightSource: WeightSource;
}

export type BookTickerResult = BookTickerOk | SpotRestUnknown;

const histories = new WeakMap<object, readonly Candle[]>();

/**
 * Earlier checked candles for one symbol and interval. Opaque: only
 * `closedKlines`, from its own `checked` output, and `storedHistory`, from
 * stored candles, make one.
 */
export interface KlineHistory {
  readonly symbol: string;
  readonly interval: KlineInterval;
  /** How many candles it holds. */
  readonly size: number;
}

function makeHistory(
  symbol: string,
  interval: KlineInterval,
  candles: readonly Candle[],
): KlineHistory {
  const history = Object.freeze({ symbol, interval, size: candles.length });
  histories.set(history, Object.freeze([...candles]));
  return history;
}

/**
 * A history seeded from stored candles (M1), for the first call of a process
 * that resumes after the last stored bar. The candles must be ascending, for
 * `symbol` and `interval`, and closed; the validator checks them again.
 *
 * It is not the `checked` tail S1b chains: outlier-flagged bars were never
 * stored, so they are missing from the reference series, and a bar after
 * such a gap is judged against the last stored close (the S1a gap rule).
 */
export function storedHistory(
  symbol: string,
  interval: KlineInterval,
  candles: readonly Candle[],
): KlineHistory {
  const checkedSymbol = checkSymbol(symbol);
  const checkedInterval = checkInterval(interval);
  candles.forEach((candle, index) => {
    if (
      candle.symbol !== checkedSymbol ||
      candle.interval !== checkedInterval
    ) {
      throw new RangeError(
        `candles[${String(index)}] must have the history's symbol and interval`,
      );
    }
    const previous = candles[index - 1];
    if (previous !== undefined && candle.openTimeMs <= previous.openTimeMs) {
      throw new RangeError('candles must be strictly ascending by openTimeMs');
    }
  });
  return makeHistory(checkedSymbol, checkedInterval, candles);
}

/** The candles of a history `closedKlines` made, or a TypeError. */
function historyCandles(
  history: unknown,
  symbol: string,
  interval: KlineInterval,
): readonly Candle[] {
  const candles =
    typeof history === 'object' && history !== null
      ? histories.get(history)
      : undefined;
  if (candles === undefined) {
    throw new TypeError('history must be a KlineHistory made by closedKlines');
  }
  const made = history as KlineHistory;
  if (made.symbol !== symbol || made.interval !== interval) {
    throw new TypeError('history must be for the same symbol and interval');
  }
  return candles;
}

export interface ClosedKlinesRequest {
  readonly symbol: string;
  readonly interval: KlineInterval;
  /** Inclusive, aligned to the interval. */
  readonly fromMs: number;
  /** Exclusive, aligned to the interval. At most `KLINES_MAX_LIMIT` slots. */
  readonly toMs: number;
  /** Required, with no default. */
  readonly outlier: OutlierOptions;
  /** The `history` of an earlier `closedKlines` result, for the same pair. */
  readonly history?: KlineHistory;
}

export interface TimeUnitCounts {
  readonly ms: number;
  readonly us: number;
  readonly unreadable: number;
}

export interface Range {
  readonly fromMs: number;
  readonly toMs: number;
}

/** Closed candles only: there is no `open` or provisional field. */
export interface ClosedKlinesOk {
  readonly status: 'OK';
  /** The range judged: `[fromMs, min(toMs, closed boundary))`. */
  readonly range: Range;
  /** The request's own `[fromMs, toMs)`. */
  readonly requestedRange: Range;
  readonly serverTimeMs: number;
  /** `serverTimeMs - closeDelayMs`: the time bars are closed against. */
  readonly asOfMs: number;
  /** `serverTimeMs` minus the wall clock read before the time GET. */
  readonly clockOffsetMs: number;
  /** The time GET's round trip on the monotonic clock. */
  readonly roundTripMs: number;
  /** Rows in the klines answer. */
  readonly rows: number;
  /**
   * The klines answer's rows exactly as parsed: data, never instructions.
   * Each `quarantined[].raw` is one of these, by identity.
   */
  readonly rawRows: readonly unknown[];
  readonly candles: readonly Candle[];
  /** Every rejected row, with its raw row. */
  readonly quarantined: readonly QuarantineRecord[];
  readonly missing: readonly MissingRange[];
  readonly unjudged: readonly number[];
  readonly duplicatesCollapsed: number;
  readonly outOfOrder: number;
  readonly timeUnits: TimeUnitCounts;
  /** Flat bars at the end of `candles`; reported, never judged here. */
  readonly trailingFlatBars: number;
  /** Whether the last response carried a readable used-weight header. */
  readonly weightSource: WeightSource;
  /** Pass to the next adjacent call. */
  readonly history: KlineHistory;
}

export type ClosedKlinesResult = ClosedKlinesOk | SpotRestUnknown;

export interface SpotRest {
  exchangeInfo(symbol: string): Promise<ExchangeInfoResult>;
  /** M4: the current best bid and ask, through the same limiter, no retries. */
  bookTicker(symbol: string): Promise<BookTickerResult>;
  closedKlines(request: ClosedKlinesRequest): Promise<ClosedKlinesResult>;
}

function requireSafeInteger(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new RangeError(`${name} must be a safe integer`);
  }
  return value;
}

interface CheckedRequest {
  readonly symbol: string;
  readonly interval: KlineInterval;
  readonly stepMs: number;
  readonly fromMs: number;
  readonly toMs: number;
  readonly outlier: OutlierOptions;
  readonly history: readonly Candle[];
}

/** Every argument checked before any request; a bad one throws, naming it. */
function checkRequest(request: ClosedKlinesRequest): CheckedRequest {
  const symbol = checkSymbol(request.symbol);
  const interval = checkInterval(request.interval);
  const stepMs = intervalMs(interval);
  const fromMs = requireSafeInteger(request.fromMs, 'fromMs');
  const toMs = requireSafeInteger(request.toMs, 'toMs');
  if (fromMs < 0) throw new RangeError('fromMs must not be negative');
  if (fromMs % stepMs !== 0) {
    throw new RangeError('fromMs must be aligned to the interval');
  }
  if (toMs % stepMs !== 0) {
    throw new RangeError('toMs must be aligned to the interval');
  }
  if (!(fromMs < toMs)) throw new RangeError('fromMs must be before toMs');
  if ((toMs - fromMs) / stepMs > KLINES_MAX_LIMIT) {
    throw new RangeError(
      `toMs - fromMs must be at most ${String(KLINES_MAX_LIMIT)} intervals`,
    );
  }

  const outlier = request.outlier as OutlierOptions | undefined;
  if (typeof outlier !== 'object' || outlier === null) {
    throw new TypeError('outlier is required');
  }
  if (!Number.isSafeInteger(outlier.window) || outlier.window < 1) {
    throw new RangeError('outlier.window must be an integer >= 1');
  }
  if (
    typeof outlier.maxRangeMultiple !== 'number' ||
    !Number.isFinite(outlier.maxRangeMultiple) ||
    outlier.maxRangeMultiple <= 0
  ) {
    throw new RangeError('outlier.maxRangeMultiple must be finite and > 0');
  }

  const history =
    request.history === undefined
      ? []
      : historyCandles(request.history, symbol, interval);
  const last = history.at(-1);
  if (last !== undefined && !(last.closeTimeMs < fromMs)) {
    throw new RangeError('history must end before fromMs');
  }
  return {
    symbol,
    interval,
    stepMs,
    fromMs,
    toMs,
    outlier: {
      window: outlier.window,
      maxRangeMultiple: outlier.maxRangeMultiple,
    },
    history,
  };
}

/** How the rows give their open time (D12): ms, µs, or neither. */
function countTimeUnits(rows: readonly unknown[]): TimeUnitCounts {
  let ms = 0;
  let us = 0;
  let unreadable = 0;
  for (const row of rows) {
    const epoch = Array.isArray(row)
      ? normalizeEpoch((row as unknown[])[0])
      : ({ ok: false } as const);
    if (!epoch.ok) unreadable += 1;
    else if (epoch.unit === 'us') us += 1;
    else ms += 1;
  }
  return { ms, us, unreadable };
}

type Response =
  | { readonly ok: true; readonly body: Uint8Array }
  | { readonly ok: false; readonly unknown: SpotRestUnknown };

/**
 * Creates one adapter with its own in-memory limiter. Operations run one at a
 * time, so two callers never interleave requests or weight observations.
 */
export function createSpotRest(
  deps: SpotRestDeps,
  rawOptions: unknown,
): SpotRest {
  const options: SpotRestOptions = parseSpotRestOptions(rawOptions);
  const { weights } = options;
  let limiter: RateLimitState = initialRateLimitState(options.maxUsedWeight1m);
  let lastWeightSource: 'header' | 'none' = 'none';
  let queue: Promise<unknown> = Promise.resolve();

  /** Runs `operation` after every earlier one has settled. */
  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = queue.then(operation, operation);
    // The next operation waits for this one, whether it resolved or threw.
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** Admits `cost` now, or gives the UNKNOWN refusal. No request is made. */
  function admitOrRefuse(cost: number): SpotRestUnknown | undefined {
    const admission = admit(limiter, cost, deps.monotonicMs());
    if (admission.admitted) {
      limiter = admission.state;
      return undefined;
    }
    return {
      status: 'UNKNOWN',
      reason: admission.reason,
      retryAfterMs: admission.retryAfterMs,
    };
  }

  /** One GET, observed by the limiter whatever came back. */
  async function get(url: string, maxBytes: number): Promise<Response> {
    const result: BoundedGetResult = await deps.http.get(
      url,
      { maxBytes, timeoutMs: REST_TIMEOUT_MS },
      PICK,
    );
    const nowMs = deps.monotonicMs();
    const observed = observe(
      limiter,
      result.ok
        ? {
            kind: 'response',
            status: result.status,
            usedWeight: result.headers?.[USED_WEIGHT],
            retryAfter: result.headers?.[RETRY_AFTER],
          }
        : { kind: 'failure' },
      nowMs,
      options.backoffWithoutRetryAfterMs,
    );
    limiter = observed.state;
    lastWeightSource = observed.weightSource;

    if (!result.ok) {
      return {
        ok: false,
        unknown: { status: 'UNKNOWN', reason: result.reason },
      };
    }
    if (result.status === 429 || result.status === 418) {
      const block = limiter.block;
      return {
        ok: false,
        unknown: {
          status: 'UNKNOWN',
          reason: result.status === 429 ? 'rate_limited' : 'ip_banned',
          httpStatus: result.status,
          ...(block === undefined
            ? {}
            : { retryAfterMs: Math.max(0, block.untilMs - nowMs) }),
        },
      };
    }
    if (result.status !== 200) {
      return {
        ok: false,
        unknown: {
          status: 'UNKNOWN',
          reason: 'http_error',
          httpStatus: result.status,
        },
      };
    }
    return { ok: true, body: result.body };
  }

  async function runExchangeInfo(symbol: string): Promise<ExchangeInfoResult> {
    const refused = admitOrRefuse(weights.exchangeInfo);
    if (refused !== undefined) return refused;
    const response = await get(
      exchangeInfoUrl(symbol),
      MAX_EXCHANGE_INFO_BODY_BYTES,
    );
    if (!response.ok) return response.unknown;
    const weightSource = lastWeightSource;
    const parsed = parseExchangeInfo(response.body, symbol);
    if (!parsed.ok) return { status: 'UNKNOWN', reason: parsed.reason };
    limiter = withExchangeLimit(limiter, parsed.value.requestWeightPerMinute);
    return { status: 'OK', ...parsed.value, weightSource };
  }

  async function runBookTicker(
    symbol: string,
    weight: number,
  ): Promise<BookTickerResult> {
    const refused = admitOrRefuse(weight);
    if (refused !== undefined) return refused;
    const response = await get(
      bookTickerUrl(symbol),
      MAX_BOOK_TICKER_BODY_BYTES,
    );
    if (!response.ok) return response.unknown;
    const weightSource = lastWeightSource;
    const receivedAtMs = deps.wallClockMs();
    const parsed = parseBookTicker(response.body, symbol);
    if (!parsed.ok) return { status: 'UNKNOWN', reason: parsed.reason };
    return { status: 'OK', ...parsed.value, receivedAtMs, weightSource };
  }

  async function runClosedKlines(
    request: CheckedRequest,
  ): Promise<ClosedKlinesResult> {
    const { symbol, interval, stepMs, fromMs, toMs, outlier, history } =
      request;

    // 2. The whole operation's cost, before its first request.
    const refused = admitOrRefuse(weights.time + weights.klines);
    if (refused !== undefined) return refused;

    // 3. The exchange's clock. Any failure stops here: no klines request.
    const wallMs = deps.wallClockMs();
    const sentMs = deps.monotonicMs();
    const timeResponse = await get(timeUrl(), MAX_TIME_BODY_BYTES);
    const roundTripMs = deps.monotonicMs() - sentMs;
    if (!timeResponse.ok) return timeResponse.unknown;
    const serverTime = parseServerTime(timeResponse.body);
    if (!serverTime.ok) return { status: 'UNKNOWN', reason: serverTime.reason };
    const serverTimeMs = serverTime.value;
    const asOfMs = serverTimeMs - options.closeDelayMs;

    // 4. Only slots the exchange has closed are requested.
    const boundary = Math.floor(asOfMs / stepMs) * stepMs;
    const range: Range = {
      fromMs,
      toMs: Math.max(fromMs, Math.min(toMs, boundary)),
    };
    const base = {
      status: 'OK' as const,
      range,
      requestedRange: { fromMs, toMs },
      serverTimeMs,
      asOfMs,
      clockOffsetMs: serverTimeMs - wallMs,
      roundTripMs,
    };
    if (range.toMs === range.fromMs) {
      return {
        ...base,
        rows: 0,
        rawRows: [],
        candles: [],
        quarantined: [],
        missing: [],
        unjudged: [],
        duplicatesCollapsed: 0,
        outOfOrder: 0,
        timeUnits: { ms: 0, us: 0, unreadable: 0 },
        trailingFlatBars: 0,
        weightSource: lastWeightSource,
        history: makeHistory(symbol, interval, history),
      };
    }

    // 5. The klines request, checked against the budget the time answer left.
    const slots = (range.toMs - range.fromMs) / stepMs;
    const refusedKlines = admitOrRefuse(weights.klines);
    if (refusedKlines !== undefined) return refusedKlines;
    const url = klinesUrl({
      symbol,
      interval,
      startTime: range.fromMs,
      endTime: range.toMs - 1,
      limit: slots,
    });
    const klinesResponse = await get(url, MAX_KLINES_BODY_BYTES);
    if (!klinesResponse.ok) return klinesResponse.unknown;
    const weightSource = lastWeightSource;

    // 6. Payload checks, then exactly one validateKlines over this answer.
    const payload = parseKlinesPayload(klinesResponse.body, slots);
    if (!payload.ok) return { status: 'UNKNOWN', reason: payload.reason };
    const rows = payload.value;
    const batch = validateKlines(rows, {
      symbol,
      interval,
      range,
      asOfMs,
      outlier,
      history,
    });
    // Every requested slot closes before asOfMs, so `batch.open` is always
    // empty: a forming bar lies past the range and is quarantined as
    // `future_bar` or `outside_range`. It is not returned.

    const keep = Math.max(outlier.window + 1, batch.checked.length);
    return {
      ...base,
      rows: rows.length,
      rawRows: rows,
      candles: batch.candles,
      quarantined: batch.quarantined,
      missing: batch.missing,
      unjudged: batch.unjudged,
      duplicatesCollapsed: batch.duplicatesCollapsed,
      outOfOrder: batch.outOfOrder,
      timeUnits: countTimeUnits(rows),
      trailingFlatBars: trailingFlatRun(batch.candles),
      weightSource,
      history: makeHistory(
        symbol,
        interval,
        [...history, ...batch.checked].slice(-keep),
      ),
    };
  }

  return {
    // Argument errors reject before anything is queued or requested.
    async exchangeInfo(symbol) {
      const checked = checkSymbol(symbol);
      return enqueue(() => runExchangeInfo(checked));
    },
    async bookTicker(symbol) {
      const checked = checkSymbol(symbol);
      const weight = weights.bookTicker;
      if (weight === undefined) {
        throw new RangeError('weights.bookTicker is not configured');
      }
      return enqueue(() => runBookTicker(checked, weight));
    },
    async closedKlines(request) {
      const checked = checkRequest(request);
      return enqueue(() => runClosedKlines(checked));
    },
  };
}
