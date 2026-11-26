// Input-safety bounds for the spot REST adapter (S1c). Each is sized well
// above the largest expected answer. They bound what an untrusted answer can
// make the process hold, as the S1b limits do. They are not trading or risk
// limits, so master Part II §13 does not apply to them.

/** `GET /api/v3/time`: `{"serverTime":…}` is about 30 bytes. 1 KiB. */
export const MAX_TIME_BODY_BYTES = 1024;

/** `GET /api/v3/exchangeInfo` for one symbol is a few KiB. 256 KiB. */
export const MAX_EXCHANGE_INFO_BODY_BYTES = 256 * 1024;

/** `GET /api/v3/ticker/bookTicker` for one symbol is about 150 bytes. 1 KiB. */
export const MAX_BOOK_TICKER_BODY_BYTES = 1024;

/** `GET /api/v3/klines`: 1,000 rows of about 200 bytes. 1 MiB. */
export const MAX_KLINES_BODY_BYTES = 1024 * 1024;

/**
 * The longest string accepted in a kline row, and in any `exchangeInfo` field
 * the adapter reads. Binance decimals are about 15 characters. 64.
 */
export const MAX_FIELD_CHARS = 64;

/** One GET gives up after this long, body included. 10 seconds. */
export const REST_TIMEOUT_MS = 10_000;
