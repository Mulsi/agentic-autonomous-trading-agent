import { z } from 'zod';
import { normalizeEpoch } from './normalizer.js';
import { MAX_FIELD_CHARS } from './rest-limits.js';

// Decoding of the three public spot REST answers (S1c). Pure: no I/O, clock
// or environment. A body is untrusted data: it is decoded as strict UTF-8,
// parsed as JSON inside a guard, and read through a schema. A failure is a
// reason, never a throw, and no reason carries body text (Rule 11).

export type PayloadFailure =
  | 'bad_encoding'
  | 'bad_json'
  | 'bad_shape'
  | 'bad_server_time'
  | 'symbol_mismatch'
  | 'too_many_rows'
  | 'field_too_long';

export type PayloadResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: PayloadFailure };

const fail = <T>(reason: PayloadFailure): PayloadResult<T> => ({
  ok: false,
  reason,
});

/** Strict UTF-8, then `JSON.parse`, each failure named. */
export function decodeJson(body: Uint8Array): PayloadResult<unknown> {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return fail('bad_encoding');
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return fail('bad_json');
  }
}

const timeSchema = z.object({ serverTime: z.unknown().optional() });

/**
 * `{ serverTime }` from `GET /api/v3/time`: an integer of epoch milliseconds
 * from 2017 on (D12). A string, a float, microseconds or anything else is
 * `bad_server_time`.
 */
export function parseServerTime(body: Uint8Array): PayloadResult<number> {
  const decoded = decodeJson(body);
  if (!decoded.ok) return decoded;
  const shape = timeSchema.safeParse(decoded.value);
  if (!shape.success) return fail('bad_shape');
  const { serverTime } = shape.data;
  if (typeof serverTime !== 'number') return fail('bad_server_time');
  const epoch = normalizeEpoch(serverTime);
  if (!epoch.ok || epoch.unit !== 'ms') return fail('bad_server_time');
  return { ok: true, value: epoch.ms };
}

const field = z.string().max(MAX_FIELD_CHARS);

/** Only the fields read here; zod strips the rest. */
const exchangeInfoSchema = z.object({
  rateLimits: z.array(
    z.object({
      rateLimitType: field,
      interval: field,
      intervalNum: z.number(),
      limit: z.number(),
    }),
  ),
  symbols: z.array(
    z.object({
      symbol: field,
      status: z.string().regex(/^[A-Z_]{1,32}$/),
      baseAsset: field.min(1),
      quoteAsset: field.min(1),
    }),
  ),
});

export interface ExchangeInfo {
  readonly symbol: string;
  readonly symbolStatus: string;
  readonly trading: boolean;
  readonly baseAsset: string;
  readonly quoteAsset: string;
  /** The exchange's own `REQUEST_WEIGHT` / `MINUTE` / `1` limit. */
  readonly requestWeightPerMinute: number;
}

/** A one-symbol `GET /api/v3/exchangeInfo` answer for `symbol`. */
export function parseExchangeInfo(
  body: Uint8Array,
  symbol: string,
): PayloadResult<ExchangeInfo> {
  const decoded = decodeJson(body);
  if (!decoded.ok) return decoded;
  const shape = exchangeInfoSchema.safeParse(decoded.value);
  if (!shape.success) return fail('bad_shape');
  const { rateLimits, symbols } = shape.data;

  const [entry, ...others] = symbols;
  if (entry === undefined || others.length > 0 || entry.symbol !== symbol) {
    return fail('symbol_mismatch');
  }

  const weights = rateLimits.filter(
    (limit) =>
      limit.rateLimitType === 'REQUEST_WEIGHT' &&
      limit.interval === 'MINUTE' &&
      limit.intervalNum === 1,
  );
  const weight = weights[0];
  if (
    weights.length !== 1 ||
    weight === undefined ||
    !Number.isSafeInteger(weight.limit) ||
    weight.limit < 1
  ) {
    return fail('bad_shape');
  }

  return {
    ok: true,
    value: {
      symbol: entry.symbol,
      symbolStatus: entry.status,
      trading: entry.status === 'TRADING',
      baseAsset: entry.baseAsset,
      quoteAsset: entry.quoteAsset,
      requestWeightPerMinute: weight.limit,
    },
  };
}

/**
 * The rows of a `GET /api/v3/klines` answer, unchanged, for `validateKlines`.
 * Only these reject the whole answer: a top level that is not an array, more
 * rows than `limit`, or any string element of any row longer than
 * `MAX_FIELD_CHARS`. Everything else about a row is row content, which the
 * validator quarantines.
 */
export function parseKlinesPayload(
  body: Uint8Array,
  limit: number,
): PayloadResult<readonly unknown[]> {
  const decoded = decodeJson(body);
  if (!decoded.ok) return decoded;
  const rows = decoded.value;
  if (!Array.isArray(rows)) return fail('bad_shape');
  if (rows.length > limit) return fail('too_many_rows');
  for (const row of rows as unknown[]) {
    if (!Array.isArray(row)) continue;
    for (const element of row as unknown[]) {
      if (typeof element === 'string' && element.length > MAX_FIELD_CHARS) {
        return fail('field_too_long');
      }
    }
  }
  return { ok: true, value: rows as unknown[] };
}
