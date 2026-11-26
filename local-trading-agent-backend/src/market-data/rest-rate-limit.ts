import { z } from 'zod';
import { INTERVAL_MS } from './normalizer.js';

// The spot REST weight limiter (S1c). Pure: state in, state out, and the
// monotonic clock is passed in. Every value is a required option with no
// default (master Part II §13): the plan gives none, so the job that wires
// the adapter takes them from config and a human sets them.
//
// When anything is in doubt the limiter waits: a response with no readable
// weight header, a timeout or a network failure counts the window as full.

/**
 * `X-MBX-USED-WEIGHT-1M` names a one-minute window (Binance Spot API
 * documentation, "LIMITS"). A count read from the header holds for this long
 * on the monotonic clock, which never resets sooner than Binance does.
 */
export const WEIGHT_WINDOW_MS = 60_000;

export interface SpotRestWeights {
  readonly time: number;
  readonly exchangeInfo: number;
  readonly klines: number;
  /**
   * M4: `GET /api/v3/ticker/bookTicker` for one symbol. Optional, so callers
   * that never ask for a quote (the S1c smoke check) need not set it; without
   * it `bookTicker()` throws before any request.
   */
  readonly bookTicker?: number;
}

export interface SpotRestOptions {
  /** The highest used weight this app allows itself in the window. */
  readonly maxUsedWeight1m: number;
  /** The published request weight of each endpoint. */
  readonly weights: SpotRestWeights;
  /** How long a 429 or 418 blocks when its `Retry-After` is unreadable. */
  readonly backoffWithoutRetryAfterMs: number;
  /** How long after `serverTime` passes a close time the bar counts as final. */
  readonly closeDelayMs: number;
}

const positive = z
  .number()
  .refine((value) => Number.isSafeInteger(value) && value >= 1, {
    message: 'must be a safe integer >= 1',
  });

const optionsSchema = z
  .strictObject({
    maxUsedWeight1m: positive,
    weights: z.strictObject({
      time: positive,
      exchangeInfo: positive,
      klines: positive,
      bookTicker: positive.optional(),
    }),
    backoffWithoutRetryAfterMs: positive,
    closeDelayMs: positive.refine((value) => value < INTERVAL_MS['15m'], {
      message: `must be below ${String(INTERVAL_MS['15m'])}`,
    }),
  })
  .superRefine((options, context) => {
    const costliest = options.weights.time + options.weights.klines;
    if (options.maxUsedWeight1m < costliest) {
      context.addIssue({
        code: 'custom',
        path: ['maxUsedWeight1m'],
        message: 'must be at least weights.time + weights.klines',
      });
    }
  });

/** A field path, or the unknown key's name when it is a plain identifier. */
function issueField(issue: z.core.$ZodIssue): string {
  const path = issue.path.map(String).join('.');
  if (issue.code === 'unrecognized_keys') {
    const [key] = issue.keys;
    const name =
      key !== undefined && /^[A-Za-z0-9_]{1,64}$/.test(key) ? key : 'a key';
    return `unknown option ${path === '' ? name : `${path}.${name}`}`;
  }
  return path === '' ? 'options' : path;
}

/**
 * Reads the adapter options. Every field is required. A missing, unknown or
 * invalid field throws a RangeError naming it.
 */
export function parseSpotRestOptions(input: unknown): SpotRestOptions {
  const parsed = optionsSchema.safeParse(input);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    if (issue === undefined) throw new RangeError('options are invalid');
    const field = issueField(issue);
    if (issue.code === 'unrecognized_keys') throw new RangeError(field);
    throw new RangeError(`${field}: ${issue.message}`);
  }
  return parsed.data;
}

/** A header value the limiter reads: 1 to 9 ASCII digits, nothing else. */
const HEADER_NUMBER = /^[0-9]{1,9}$/;

function parseHeaderNumber(value: string | undefined): number | undefined {
  return value !== undefined && HEADER_NUMBER.test(value)
    ? Number(value)
    : undefined;
}

/** `x-mbx-used-weight-1m`, or undefined when unreadable. */
export function parseUsedWeight(value: string | undefined): number | undefined {
  return parseHeaderNumber(value);
}

/** `retry-after` in whole seconds, or undefined when unreadable. */
export function parseRetryAfter(value: string | undefined): number | undefined {
  return parseHeaderNumber(value);
}

export type BlockReason = 'rate_limited' | 'ip_banned';

export interface RateLimitState {
  readonly maxUsedWeight1m: number;
  /** `REQUEST_WEIGHT` per minute from an `exchangeInfo` answer, once seen. */
  readonly exchangeLimit: number | undefined;
  /** The weight counted as used in the window that started at `usedAtMs`. */
  readonly used: number;
  /** The monotonic time of the last reading; undefined before the first. */
  readonly usedAtMs: number | undefined;
  readonly block:
    { readonly untilMs: number; readonly reason: BlockReason } | undefined;
}

export function initialRateLimitState(maxUsedWeight1m: number): RateLimitState {
  return {
    maxUsedWeight1m,
    exchangeLimit: undefined,
    used: 0,
    usedAtMs: undefined,
    block: undefined,
  };
}

/** `min(maxUsedWeight1m, requestWeightPerMinute)` once the exchange named one. */
export function ceiling(state: RateLimitState): number {
  return state.exchangeLimit === undefined
    ? state.maxUsedWeight1m
    : Math.min(state.maxUsedWeight1m, state.exchangeLimit);
}

function windowOpen(state: RateLimitState, nowMs: number): boolean {
  return (
    state.usedAtMs !== undefined && nowMs - state.usedAtMs < WEIGHT_WINDOW_MS
  );
}

/** The weight counted as used at `nowMs`: 0 once the window has passed. */
export function usedWeight(state: RateLimitState, nowMs: number): number {
  return windowOpen(state, nowMs) ? state.used : 0;
}

export type Admission =
  | { readonly admitted: true; readonly state: RateLimitState }
  | {
      readonly admitted: false;
      readonly reason: 'weight_budget' | BlockReason;
      readonly retryAfterMs: number;
    };

/**
 * Admits a cost before its request goes out, or refuses it: with the block's
 * reason while a block is active, else with `weight_budget` when
 * `used + cost > ceiling`. Equality is admitted. An admitted cost is added to
 * the count until the next reading replaces it.
 */
export function admit(
  state: RateLimitState,
  cost: number,
  nowMs: number,
): Admission {
  if (state.block !== undefined && nowMs < state.block.untilMs) {
    return {
      admitted: false,
      reason: state.block.reason,
      retryAfterMs: state.block.untilMs - nowMs,
    };
  }
  const open = windowOpen(state, nowMs);
  const used = open ? state.used : 0;
  if (used + cost > ceiling(state)) {
    return {
      admitted: false,
      reason: 'weight_budget',
      // A cost above the ceiling on its own is never admitted; it is refused
      // again after each window.
      retryAfterMs: open
        ? (state.usedAtMs as number) + WEIGHT_WINDOW_MS - nowMs
        : WEIGHT_WINDOW_MS,
    };
  }
  return {
    admitted: true,
    state: {
      ...state,
      used: used + cost,
      usedAtMs: open ? state.usedAtMs : nowMs,
    },
  };
}

/** What came back for one request that went out. */
export type Observation =
  | {
      readonly kind: 'response';
      readonly status: number;
      readonly usedWeight: string | undefined;
      readonly retryAfter: string | undefined;
    }
  /** A timeout, network failure, redirect or refused body: no headers. */
  | { readonly kind: 'failure' };

export interface Observed {
  readonly state: RateLimitState;
  readonly weightSource: 'header' | 'none';
}

/**
 * Updates the state after every response, whatever its status. A readable
 * used-weight header replaces the count; anything else counts the window as
 * full. A 429 or 418 blocks every operation until `Retry-After` seconds have
 * passed, or `backoffWithoutRetryAfterMs`; a new block never shortens one.
 */
export function observe(
  state: RateLimitState,
  observation: Observation,
  nowMs: number,
  backoffWithoutRetryAfterMs: number,
): Observed {
  const reading =
    observation.kind === 'response'
      ? parseUsedWeight(observation.usedWeight)
      : undefined;
  let next: RateLimitState = {
    ...state,
    used: reading ?? ceiling(state),
    usedAtMs: nowMs,
  };
  if (
    observation.kind === 'response' &&
    (observation.status === 429 || observation.status === 418)
  ) {
    const seconds = parseRetryAfter(observation.retryAfter);
    const untilMs =
      nowMs +
      (seconds === undefined ? backoffWithoutRetryAfterMs : seconds * 1000);
    const reason: BlockReason =
      observation.status === 429 ? 'rate_limited' : 'ip_banned';
    const current = state.block;
    next = {
      ...next,
      block:
        current !== undefined && current.untilMs >= untilMs
          ? current
          : { untilMs, reason },
    };
  }
  return {
    state: next,
    weightSource: reading === undefined ? 'none' : 'header',
  };
}

/** Records the exchange's own `REQUEST_WEIGHT` limit from `exchangeInfo`. */
export function withExchangeLimit(
  state: RateLimitState,
  requestWeightPerMinute: number,
): RateLimitState {
  return { ...state, exchangeLimit: requestWeightPerMinute };
}
