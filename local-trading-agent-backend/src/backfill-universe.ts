import { readFileSync } from 'node:fs';
import {
  productionDeps as backfillDeps,
  type BackfillContext,
} from './backfill.js';
import { identityLogFields } from './db/identity.js';
import { checkInterval, periodRange } from './market-data/binance-vision.js';
import {
  loadKlines,
  planFiles,
  type FileSummary,
  type LoadRequest,
} from './market-data/bulk-loader.js';
import { parseFlags } from './market-data/live-args.js';
import { readLiveConfig, type LiveConfig } from './market-data/live-config.js';
import type { KlineInterval } from './market-data/normalizer.js';
import { parseSymbols, UNIVERSE } from './market-data/universe.js';
import type { HttpGet } from './market-data/vision-http.js';
import { runWithCorrelation } from './shared/correlation.js';

// The universe backfill (M1): the S1b loader for every universe symbol and
// each given interval, over monthly files from `--from` to the last closed
// month, then daily files for the current month up to yesterday (UTC). The
// outlier values come from the config file. Resumable: the S1b store skips
// rows it already holds. A dry run opens no database and writes nothing.
//
// Exit codes: 0 when every file loaded, 1 when any file failed or the write
// was refused, 2 on a usage or config error, which makes no request.

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

export const USAGE = [
  'usage: backfill-universe --config <market-data.json> --from <YYYY-MM>',
  '                         --intervals <15m,1h,4h,...>',
  '                         [--symbols BTCUSDT,ETHUSDT,...] [--dry-run]',
  'Monthly files run from --from to the last closed month, then daily files',
  'for the current month up to yesterday, UTC.',
].join('\n');

export interface BackfillUniverseDeps {
  readonly readConfig: (path: string) => LiveConfig;
  readonly clock: () => number;
  readonly dryRunHttp: () => HttpGet;
  readonly openContext: () => Promise<BackfillContext>;
  readonly bootFailed: (error: unknown) => void;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const pad = (value: number): string => String(value).padStart(2, '0');

function parseIntervals(text: string): KlineInterval[] {
  const intervals = text.split(',').map((value) => checkInterval(value));
  if (new Set(intervals).size !== intervals.length) {
    throw new RangeError('--intervals has a repeated interval');
  }
  return intervals;
}

/**
 * The monthly and daily spans for `from` at `asOfMs`: months up to the last
 * closed one, then the current month's days up to yesterday. Either may be
 * absent. Throws a RangeError when `from` is after the current month.
 */
export function backfillSpans(
  from: string,
  asOfMs: number,
): { period: 'monthly' | 'daily'; from: string; to: string }[] {
  const now = new Date(asOfMs);
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  const day = now.getUTCDate();
  const current = `${String(year)}-${pad(month)}`;
  const fromStart = periodRange('monthly', from, '--from').fromMs;
  const currentStart = Date.UTC(year, month - 1, 1);
  if (fromStart > currentStart) {
    throw new RangeError('--from must not be after the current month');
  }
  const spans: { period: 'monthly' | 'daily'; from: string; to: string }[] = [];
  if (fromStart < currentStart) {
    const last = new Date(Date.UTC(year, month - 2, 1));
    spans.push({
      period: 'monthly',
      from,
      to: `${String(last.getUTCFullYear())}-${pad(last.getUTCMonth() + 1)}`,
    });
  }
  if (day > 1) {
    spans.push({
      period: 'daily',
      from: `${current}-01`,
      to: `${current}-${pad(day - 1)}`,
    });
  }
  return spans;
}

function exitCode(summaries: readonly FileSummary[]): number {
  return summaries.every((summary) => summary.status === 'loaded')
    ? EXIT_OK
    : EXIT_FAILED;
}

/** The error's class name only: a message could quote anything. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

export async function run(
  argv: readonly string[],
  deps: BackfillUniverseDeps,
): Promise<number> {
  const flags = parseFlags(argv, {
    required: ['--config', '--from', '--intervals'],
    optional: ['--symbols'],
    switches: ['--dry-run'],
  });
  if (!flags.ok) {
    deps.stderr(`${flags.message}\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const dryRun = flags.switches.has('--dry-run');
  const requests: LoadRequest[] = [];
  try {
    const list = flags.values['--symbols'];
    const symbols = list === undefined ? UNIVERSE : parseSymbols(list);
    const intervals = parseIntervals(flags.values['--intervals'] as string);
    const config = deps.readConfig(flags.values['--config'] as string);
    const asOfMs = deps.clock();
    const spans = backfillSpans(flags.values['--from'] as string, asOfMs);
    for (const symbol of symbols) {
      for (const interval of intervals) {
        for (const span of spans) {
          const request: LoadRequest = {
            symbol,
            interval,
            ...span,
            asOfMs,
            outlier: config.outlier,
            dryRun,
          };
          // Every file is planned, and checked closed, before any request.
          planFiles(request);
          requests.push(request);
        }
      }
    }
  } catch (error) {
    if (!(error instanceof RangeError || error instanceof TypeError)) {
      throw error;
    }
    deps.stderr(`${error.message}\n${USAGE}\n`);
    return EXIT_USAGE;
  }

  const summaries: FileSummary[] = [];
  if (dryRun) {
    try {
      const http = deps.dryRunHttp();
      for (const request of requests) {
        summaries.push(
          ...(await loadKlines(request, {
            http,
            sink: null,
            report: (summary) => deps.stdout(`${JSON.stringify(summary)}\n`),
          })),
        );
      }
      return exitCode(summaries);
    } catch (error) {
      deps.stderr(`Backfill failed: ${errorName(error)}\n`);
      return EXIT_FAILED;
    }
  }

  let context: BackfillContext;
  try {
    context = await deps.openContext();
  } catch (error) {
    deps.bootFailed(error);
    return EXIT_FAILED;
  }
  try {
    const { identity, logger } = context;
    const line = { msg: 'Database identity', ...identityLogFields(identity) };
    if (identity.status !== 'VERIFIED') {
      // Rule 9: never write to a database that may be a stand-in.
      logger.warn(line, 'Database');
      logger.error(
        { msg: 'Backfill refused: database identity is not VERIFIED' },
        'Backfill',
      );
      return EXIT_FAILED;
    }
    logger.log(line, 'Database');
    try {
      for (const request of requests) {
        summaries.push(
          ...(await loadKlines(request, {
            http: context.http,
            sink: context.sink,
            report: (summary) => {
              const fileLine = { msg: 'Backfill file', ...summary };
              if (summary.status === 'loaded') logger.log(fileLine, 'Backfill');
              else logger.warn(fileLine, 'Backfill');
            },
          })),
        );
      }
      logger.log(
        {
          msg: 'Backfill universe done',
          files: summaries.length,
          loaded: summaries.filter((summary) => summary.status === 'loaded')
            .length,
          inserted: summaries.reduce(
            (sum, summary) => sum + summary.inserted,
            0,
          ),
        },
        'Backfill',
      );
      return exitCode(summaries);
    } catch (error) {
      logger.error(
        { msg: 'Backfill failed', error: errorName(error) },
        'Backfill',
      );
      return EXIT_FAILED;
    }
  } finally {
    await context.close();
  }
}

export const productionDeps: BackfillUniverseDeps = {
  readConfig: (path) => readLiveConfig(path, readFileSync),
  clock: backfillDeps.clock,
  dryRunHttp: backfillDeps.dryRunHttp,
  openContext: backfillDeps.openContext,
  bootFailed: backfillDeps.bootFailed,
  stdout: backfillDeps.stdout,
  stderr: backfillDeps.stderr,
};

if (import.meta.main) {
  process.exitCode = await runWithCorrelation(() =>
    run(process.argv.slice(2), productionDeps),
  );
}
