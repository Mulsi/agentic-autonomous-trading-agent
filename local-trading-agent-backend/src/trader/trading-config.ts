import { z } from 'zod';
import { PLACEHOLDER } from '../market-data/live-config.js';
import type { EmergencyThresholds } from '../positions/monitor.js';
import { Decimal, parseNonNegativeDecimal } from '../shared/decimal.js';
import { STRATEGY_VERSION } from '../strategy/trend-continuation.js';

// `config/trading.json` (M6): the monitor's three emergency thresholds, the
// position tick and the live strategy version. A human writes the file;
// nothing here has a default (master Part II §13), and a `SET_ME` placeholder
// anywhere refuses the start. Pure: the caller passes the file's bytes.

export interface TradingConfig {
  readonly emergency: EmergencyThresholds;
  /** How often the monitor checks held positions against the live quote. */
  readonly positionTickMs: number;
  /** The strategy version whose train stats give EV (D14 book). */
  readonly liveStrategyVersion: string;
}

const MAX_CONFIG_BYTES = 16 * 1024;
const HUNDRED = new Decimal(100);

/** Refuses a placeholder anywhere in the document before any other check. */
function findPlaceholder(value: unknown, path: string[]): string | undefined {
  if (typeof value === 'string') {
    return value.includes(PLACEHOLDER) ? path.join('.') : undefined;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      const found = findPlaceholder(child, [...path, key]);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/** A plain decimal string, or a finite JSON number read through its text. */
const decimal = z.union([z.string(), z.number()]).transform((value, ctx) => {
  const parsed =
    typeof value === 'number'
      ? Number.isFinite(value)
        ? parseNonNegativeDecimal(String(value))
        : undefined
      : parseNonNegativeDecimal(value);
  if (parsed === undefined) {
    ctx.addIssue({ code: 'custom', message: 'must be a plain decimal >= 0' });
    return z.NEVER;
  }
  return parsed;
});

const integerMs = (min: number, max: number) =>
  z
    .number()
    .refine(
      (value) => Number.isSafeInteger(value) && value >= min && value <= max,
      { message: `must be an integer from ${String(min)} to ${String(max)}` },
    );

const schema = z
  .strictObject({
    emergency: z.strictObject({
      /** One closed BTC 15m bar's (open - low) / open, as a fraction. */
      btcBarDropFraction: decimal.refine(
        (value) => value.greaterThan(0) && value.lessThan(1),
        { message: 'must be a fraction above 0 and below 1 (0.03 is 3%)' },
      ),
      /** Held-asset spread, in basis points of the mid. */
      spreadBlowoutBps: decimal.refine(
        (value) => value.greaterThan(0) && value.lessThanOrEqualTo(10_000),
        { message: 'must be above 0 and at most 10000 bps' },
      ),
      /** No fresh price (closed bar or live quote) for a held asset. */
      staleDataMs: integerMs(1_000, 24 * 60 * 60 * 1000),
    }),
    positionTickMs: integerMs(1_000, 10 * 60 * 1000),
    liveStrategyVersion: z.string().refine((v) => v === STRATEGY_VERSION, {
      message: `must be ${STRATEGY_VERSION}: the only version whose parameters are in code`,
    }),
  })
  .superRefine((config, ctx) => {
    // A threshold at or under the tick would call every held price stale.
    if (config.emergency.staleDataMs <= config.positionTickMs) {
      ctx.addIssue({
        code: 'custom',
        path: ['emergency', 'staleDataMs'],
        message: 'must be greater than positionTickMs',
      });
    }
  });

/** Checks a parsed document. Throws a RangeError naming the first bad field. */
export function parseTradingConfig(input: unknown): TradingConfig {
  const placeholder = findPlaceholder(input, []);
  if (placeholder !== undefined) {
    throw new RangeError(
      `trading config ${placeholder} is a placeholder: a human must set it`,
    );
  }
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    const path = issue?.path.map(String).join('.') ?? '';
    throw new RangeError(
      `trading config ${path === '' ? '' : `${path} `}${issue?.message ?? 'is invalid'}`,
    );
  }
  const { emergency, positionTickMs, liveStrategyVersion } = parsed.data;
  return {
    emergency: {
      // The monitor takes percent; the file holds a fraction.
      btcBarDrawdownPct: emergency.btcBarDropFraction.times(HUNDRED),
      spreadBlowoutBps: emergency.spreadBlowoutBps,
      staleDataMs: emergency.staleDataMs,
    },
    positionTickMs,
    liveStrategyVersion,
  };
}

/** Reads and checks the file. Throws a RangeError on any fault. */
export function readTradingConfig(
  path: string,
  read: (path: string) => Uint8Array,
): TradingConfig {
  let bytes: Uint8Array;
  try {
    bytes = read(path);
  } catch {
    throw new RangeError('trading config file could not be read');
  }
  if (bytes.length > MAX_CONFIG_BYTES) {
    throw new RangeError('trading config file is too large');
  }
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new RangeError('trading config file is not valid UTF-8 JSON');
  }
  return parseTradingConfig(json);
}
