import { checkInterval, checkSymbol } from './binance-vision.js';
import type { KlineInterval } from './normalizer.js';

// The public spot REST endpoints (S1c). Pure: no I/O, clock or environment.
// The app may reach exactly four paths on one origin, with fixed query
// parameters, and nothing else: no signed, account, order or withdrawal
// endpoint can be built here. Every argument is validated before a URL is
// built, and a URL is only ever a join of validated segments.

/** The one REST origin, and the only file under `src/` that names its host. */
export const BINANCE_SPOT_REST_ORIGIN = 'https://api.binance.com';

/**
 * Binance's published maximum for `limit` on `GET /api/v3/klines` (Binance
 * Spot API documentation, Market Data endpoints, "Kline/Candlestick data":
 * "limit: Default 500; max 1000").
 */
export const KLINES_MAX_LIMIT = 1000;

const TIME_PATH = '/api/v3/time';
const EXCHANGE_INFO_PATH = '/api/v3/exchangeInfo';
const KLINES_PATH = '/api/v3/klines';
const BOOK_TICKER_PATH = '/api/v3/ticker/bookTicker';

export interface KlinesQuery {
  readonly symbol: string;
  readonly interval: KlineInterval;
  /** Epoch ms, inclusive. */
  readonly startTime: number;
  /** Epoch ms, inclusive. */
  readonly endTime: number;
  readonly limit: number;
}

function checkTime(value: unknown, name: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    Object.is(value, -0)
  ) {
    throw new RangeError(`${name} must be a safe non-negative integer`);
  }
  return value;
}

function checkLimit(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > KLINES_MAX_LIMIT
  ) {
    throw new RangeError(
      `limit must be an integer from 1 to ${KLINES_MAX_LIMIT}`,
    );
  }
  return value;
}

/** `GET /api/v3/time`. */
export function timeUrl(): string {
  return `${BINANCE_SPOT_REST_ORIGIN}${TIME_PATH}`;
}

/** `GET /api/v3/exchangeInfo` for one symbol. */
export function exchangeInfoUrl(symbol: unknown): string {
  const checked = checkSymbol(symbol);
  return `${BINANCE_SPOT_REST_ORIGIN}${EXCHANGE_INFO_PATH}?symbol=${checked}`;
}

/** `GET /api/v3/ticker/bookTicker` for one symbol (M4 paper fills). */
export function bookTickerUrl(symbol: unknown): string {
  const checked = checkSymbol(symbol);
  return `${BINANCE_SPOT_REST_ORIGIN}${BOOK_TICKER_PATH}?symbol=${checked}`;
}

/** `GET /api/v3/klines`, with the five parameters in this exact order. */
export function klinesUrl(query: KlinesQuery): string {
  const symbol = checkSymbol(query.symbol);
  const interval = checkInterval(query.interval);
  const startTime = checkTime(query.startTime, 'startTime');
  const endTime = checkTime(query.endTime, 'endTime');
  if (startTime > endTime) {
    throw new RangeError('startTime must not be after endTime');
  }
  const limit = checkLimit(query.limit);
  return (
    `${BINANCE_SPOT_REST_ORIGIN}${KLINES_PATH}?symbol=${symbol}` +
    `&interval=${interval}&startTime=${String(startTime)}` +
    `&endTime=${String(endTime)}&limit=${String(limit)}`
  );
}

/** The strict grammar of the URLs with a query; values are rebuilt. */
const EXCHANGE_INFO_QUERY = /^symbol=([A-Z0-9]{1,64})$/;
const BOOK_TICKER_QUERY = EXCHANGE_INFO_QUERY;
const KLINES_QUERY =
  /^symbol=([A-Z0-9]{1,64})&interval=([0-9a-z]{1,4})&startTime=([0-9]{1,16})&endTime=([0-9]{1,16})&limit=([0-9]{1,4})$/;

/** The URL a builder makes from the parts of `url`, or undefined. */
function rebuild(url: string): string | undefined {
  const prefix = `${BINANCE_SPOT_REST_ORIGIN}/api/v3/`;
  if (!url.startsWith(prefix)) return undefined;
  const rest = url.slice(prefix.length);
  const mark = rest.indexOf('?');
  const path = mark === -1 ? rest : rest.slice(0, mark);
  const query = mark === -1 ? undefined : rest.slice(mark + 1);

  if (path === 'time' && query === undefined) return timeUrl();
  if (path === 'exchangeInfo' && query !== undefined) {
    const match = EXCHANGE_INFO_QUERY.exec(query);
    return match === null ? undefined : exchangeInfoUrl(match[1]);
  }
  if (path === 'ticker/bookTicker' && query !== undefined) {
    const match = BOOK_TICKER_QUERY.exec(query);
    return match === null ? undefined : bookTickerUrl(match[1]);
  }
  if (path === 'klines' && query !== undefined) {
    const match = KLINES_QUERY.exec(query);
    if (match === null) return undefined;
    return klinesUrl({
      symbol: match[1] as string,
      interval: match[2] as KlineInterval,
      startTime: Number(match[3]),
      endTime: Number(match[4]),
      limit: Number(match[5]),
    });
  }
  return undefined;
}

/**
 * True only for a string one of the four builders could have produced, byte
 * for byte: the parts are parsed by a strict grammar, rebuilt by the builder,
 * and compared. Anything else, including any other scheme, host, port,
 * user-info, path, case, parameter, order, escape or fragment, is false.
 */
export function isAllowedRestUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  try {
    return rebuild(url) === url;
  } catch {
    return false;
  }
}
