import { z } from 'zod';
import type { OutlierOptions } from './validator.js';
import {
  parseSpotRestOptions,
  type SpotRestOptions,
} from './rest-rate-limit.js';

// The market-data config for the live commands (M1): the S1c limiter values
// and the validator's outlier values, from one JSON file a human writes. The
// path comes from `--config`. Nothing has a default (master Part II §13), and
// a placeholder left in place refuses the run.

export interface LiveConfig {
  readonly spotRest: SpotRestOptions;
  readonly outlier: OutlierOptions;
}

/** Any string containing this is a value the human has not set yet. */
export const PLACEHOLDER = 'SET_ME';

/** The largest config file read. The file is small and local. */
const MAX_CONFIG_BYTES = 64 * 1024;

const placeholderAware = <T extends z.ZodType>(schema: T) =>
  z.unknown().superRefine((value, context) => {
    if (typeof value === 'string' && value.includes(PLACEHOLDER)) {
      context.addIssue({
        code: 'custom',
        message: 'is a placeholder: a human must set it',
      });
      return;
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      context.addIssue({
        code: 'custom',
        message: parsed.error.issues[0]?.message ?? 'is invalid',
      });
    }
  }) as unknown as T;

const schema = z.strictObject({
  spotRest: z.unknown(),
  outlier: z.strictObject({
    window: placeholderAware(
      z.number().refine((value) => Number.isSafeInteger(value) && value >= 1, {
        message: 'must be an integer >= 1',
      }),
    ),
    maxRangeMultiple: placeholderAware(
      z.number().refine((value) => Number.isFinite(value) && value >= 1, {
        message: 'must be a finite number >= 1',
      }),
    ),
  }),
});

/**
 * Checks a parsed config object. Throws a RangeError naming the first bad
 * field, a placeholder included. The limiter values go through the S1c
 * option parser unchanged.
 */
export function parseLiveConfig(input: unknown): LiveConfig {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    const path = issue?.path.map(String).join('.') ?? '';
    throw new RangeError(
      `config ${path === '' ? '' : `${path} `}${issue?.message ?? 'is invalid'}`,
    );
  }
  let spotRest: SpotRestOptions;
  try {
    spotRest = parseSpotRestOptions(parsed.data.spotRest);
  } catch (error) {
    throw new RangeError(
      `config spotRest ${error instanceof Error ? error.message : 'is invalid'}`,
      { cause: error },
    );
  }
  return {
    spotRest,
    outlier: {
      window: parsed.data.outlier.window,
      maxRangeMultiple: parsed.data.outlier.maxRangeMultiple,
    },
  };
}

/**
 * Reads and checks the config file at `path`. The command passes the file
 * read, so this module touches no disk. Throws a RangeError on any fault.
 */
export function readLiveConfig(
  path: string,
  read: (path: string) => Uint8Array,
): LiveConfig {
  let bytes: Uint8Array;
  try {
    bytes = read(path);
  } catch {
    throw new RangeError('config file could not be read');
  }
  if (bytes.length > MAX_CONFIG_BYTES) {
    throw new RangeError('config file is too large');
  }
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new RangeError('config file is not valid UTF-8 JSON');
  }
  return parseLiveConfig(json);
}
