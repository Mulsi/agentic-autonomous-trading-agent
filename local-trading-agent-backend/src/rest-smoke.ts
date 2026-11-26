import { BINANCE_SPOT_REST_ORIGIN } from './market-data/binance-spot-endpoints.js';
import {
  createSpotRest,
  type ClosedKlinesResult,
  type ExchangeInfoResult,
  type SpotRestUnknown,
} from './market-data/binance-spot.js';
import { restHttpGet, type RestHttpGet } from './market-data/rest-http.js';
import {
  parseSpotRestOptions,
  parseUsedWeight,
  type SpotRestOptions,
} from './market-data/rest-rate-limit.js';

// The REST smoke check (S1c, a [human] criterion): two calls, three public
// GETs, one JSON line. It builds no Nest context, reads no settings, opens no
// database connection and reads no environment variable. Every option is a
// required flag with no default; the values belong to the person running it.
//
// The line holds counts, times, statuses and request paths only: no price,
// volume, header value or body text (Rule 11).
//
// Exit codes: 0 when both answers are OK, 1 when either is UNKNOWN, 2 on a
// usage error, which makes no request.

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

/** The fixed check: BTCUSDT 15m on 2026-10-01 UTC, which has closed. */
export const SMOKE_SYMBOL = 'BTCUSDT';
export const SMOKE_INTERVAL = '15m';
export const SMOKE_FROM_MS = 1790812800000;
export const SMOKE_TO_MS = 1790899200000;
export const SMOKE_OUTLIER = { window: 4, maxRangeMultiple: 1000 } as const;

export interface SmokeDeps {
  /** The network. Never constructed on a usage error. */
  readonly http: () => RestHttpGet;
  readonly monotonicMs: () => number;
  readonly wallClockMs: () => number;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const FLAGS = {
  '--max-used-weight-1m': 'maxUsedWeight1m',
  '--weight-time': 'weights.time',
  '--weight-exchange-info': 'weights.exchangeInfo',
  '--weight-klines': 'weights.klines',
  '--backoff-without-retry-after-ms': 'backoffWithoutRetryAfterMs',
  '--close-delay-ms': 'closeDelayMs',
} as const;
type Flag = keyof typeof FLAGS;
const FLAG_NAMES = Object.keys(FLAGS) as Flag[];

export const USAGE = [
  'usage: rest-smoke --max-used-weight-1m <n> --weight-time <n>',
  '                  --weight-exchange-info <n> --weight-klines <n>',
  '                  --backoff-without-retry-after-ms <n> --close-delay-ms <n>',
  'Every flag is required and takes a positive integer.',
].join('\n');

const POSITIVE_INTEGER = /^[1-9][0-9]{0,15}$/;

type ArgsResult =
  | { readonly ok: true; readonly options: SpotRestOptions }
  | { readonly ok: false; readonly message: string };

const usage = (message: string): ArgsResult => ({
  ok: false,
  message: `${message}\n${USAGE}`,
});

/** Parses the six flags. Missing, unknown, repeated or invalid ones name the flag. */
export function parseSmokeArgs(argv: readonly string[]): ArgsResult {
  const values: Partial<Record<Flag, number>> = {};
  for (let at = 0; at < argv.length; at += 2) {
    const token = argv[at] as string;
    if (!(FLAG_NAMES as readonly string[]).includes(token)) {
      return usage(`unknown argument: ${JSON.stringify(token.slice(0, 64))}`);
    }
    const flag = token as Flag;
    if (values[flag] !== undefined) return usage(`${flag} is repeated`);
    const value = argv[at + 1];
    if (value === undefined || !POSITIVE_INTEGER.test(value)) {
      return usage(`${flag} must be a positive integer`);
    }
    const number = Number(value);
    if (!Number.isSafeInteger(number)) {
      return usage(`${flag} must be a safe integer`);
    }
    values[flag] = number;
  }
  const missing = FLAG_NAMES.filter((flag) => values[flag] === undefined);
  if (missing.length > 0) return usage(`missing ${missing.join(', ')}`);

  try {
    return {
      ok: true,
      options: parseSpotRestOptions({
        maxUsedWeight1m: values['--max-used-weight-1m'],
        weights: {
          time: values['--weight-time'],
          exchangeInfo: values['--weight-exchange-info'],
          klines: values['--weight-klines'],
        },
        backoffWithoutRetryAfterMs: values['--backoff-without-retry-after-ms'],
        closeDelayMs: values['--close-delay-ms'],
      }),
    };
  } catch (error) {
    // The options error names a field; the usage error names its flag.
    const message = error instanceof Error ? error.message : '';
    const flag = FLAG_NAMES.find((name) =>
      message.startsWith(`${FLAGS[name]}:`),
    );
    return usage(
      flag === undefined
        ? 'invalid options'
        : `${flag}${message.slice(FLAGS[flag].length)}`,
    );
  }
}

interface RequestRecord {
  readonly path: string;
  readonly httpStatus: number | null;
  readonly failure: string | null;
  /** The used weight the response reported, read as a number, or null. */
  readonly usedWeight1m: number | null;
}

/** Wraps the network to record each request's path, status and used weight. */
function recording(http: RestHttpGet, records: RequestRecord[]): RestHttpGet {
  return {
    async get(url, limits, options) {
      const path = url.startsWith(BINANCE_SPOT_REST_ORIGIN)
        ? url.slice(BINANCE_SPOT_REST_ORIGIN.length)
        : 'not-allowed';
      const result = await http.get(url, limits, options);
      records.push(
        result.ok
          ? {
              path,
              httpStatus: result.status,
              failure: null,
              usedWeight1m:
                parseUsedWeight(result.headers?.['x-mbx-used-weight-1m']) ??
                null,
            }
          : {
              path,
              httpStatus: null,
              failure: result.reason,
              usedWeight1m: null,
            },
      );
      return result;
    },
  };
}

function unknownSummary(result: SpotRestUnknown): object {
  return {
    status: result.status,
    reason: result.reason,
    httpStatus: result.httpStatus ?? null,
    retryAfterMs: result.retryAfterMs ?? null,
  };
}

function exchangeInfoSummary(result: ExchangeInfoResult): object {
  if (result.status !== 'OK') return unknownSummary(result);
  return {
    status: result.status,
    symbol: result.symbol,
    symbolStatus: result.symbolStatus,
    trading: result.trading,
    requestWeightPerMinute: result.requestWeightPerMinute,
    weightSource: result.weightSource,
  };
}

function klinesSummary(result: ClosedKlinesResult): object {
  if (result.status !== 'OK') return unknownSummary(result);
  const quarantined: Record<string, number> = {};
  for (const record of result.quarantined) {
    quarantined[record.reason] = (quarantined[record.reason] ?? 0) + 1;
  }
  const first = result.candles[0];
  const last = result.candles.at(-1);
  return {
    status: result.status,
    range: result.range,
    requestedRange: result.requestedRange,
    serverTimeMs: result.serverTimeMs,
    asOfMs: result.asOfMs,
    clockOffsetMs: result.clockOffsetMs,
    roundTripMs: result.roundTripMs,
    rows: result.rows,
    accepted: result.candles.length,
    quarantined,
    missing: result.missing,
    unjudged: result.unjudged.length,
    duplicatesCollapsed: result.duplicatesCollapsed,
    outOfOrder: result.outOfOrder,
    timeUnits: result.timeUnits,
    firstOpenTimeMs: first?.openTimeMs ?? null,
    lastOpenTimeMs: last?.openTimeMs ?? null,
    lastCloseTimeMs: last?.closeTimeMs ?? null,
    trailingFlatBars: result.trailingFlatBars,
    weightSource: result.weightSource,
  };
}

/** The error's class name only: a message could quote anything. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** Runs the check for `argv` (without node and the script) and returns the exit code. */
export async function run(
  argv: readonly string[],
  deps: SmokeDeps,
): Promise<number> {
  const parsed = parseSmokeArgs(argv);
  if (!parsed.ok) {
    deps.stderr(`${parsed.message}\n`);
    return EXIT_USAGE;
  }
  const requests: RequestRecord[] = [];
  try {
    const rest = createSpotRest(
      {
        http: recording(deps.http(), requests),
        monotonicMs: deps.monotonicMs,
        wallClockMs: deps.wallClockMs,
      },
      parsed.options,
    );
    const exchangeInfo = await rest.exchangeInfo(SMOKE_SYMBOL);
    const klines = await rest.closedKlines({
      symbol: SMOKE_SYMBOL,
      interval: SMOKE_INTERVAL,
      fromMs: SMOKE_FROM_MS,
      toMs: SMOKE_TO_MS,
      outlier: SMOKE_OUTLIER,
    });
    deps.stdout(
      `${JSON.stringify({
        requests,
        exchangeInfo: exchangeInfoSummary(exchangeInfo),
        klines: klinesSummary(klines),
      })}\n`,
    );
    return exchangeInfo.status === 'OK' && klines.status === 'OK'
      ? EXIT_OK
      : EXIT_FAILED;
  } catch (error) {
    deps.stderr(`REST smoke check failed: ${errorName(error)}\n`);
    return EXIT_FAILED;
  }
}

export const productionDeps: SmokeDeps = {
  http: () => restHttpGet(),
  monotonicMs: () => Number(process.hrtime.bigint() / 1_000_000n),
  wallClockMs: Date.now,
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

if (import.meta.main) {
  process.exitCode = await run(process.argv.slice(2), productionDeps);
}
