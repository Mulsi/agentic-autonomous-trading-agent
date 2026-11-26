import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import type { BackfillLogger } from './backfill.js';
import { BootConsoleLogger, printBootFailure } from './config/boot-output.js';
import type { Database } from './db/client.js';
import { DATABASE, IDENTITY } from './db/db.module.js';
import { identityLogFields, type DatabaseIdentity } from './db/identity.js';
import { DrizzleCandleSink } from './market-data/candle-store.js';
import { parseFlags } from './market-data/live-args.js';
import { parseSymbols, UNIVERSE } from './market-data/universe.js';
import { ReplayModule } from './replay.module.js';
import { runWithCorrelation } from './shared/correlation.js';
import { renderReport } from './stats/report.js';
import {
  isSplitName,
  runReplay,
  SPLITS,
  type CandleSource,
  type ReplayResult,
} from './stats/replay.js';
import { claimTestRun, replaceStats } from './stats/stats-store.js';
import { statsRows, summarize } from './stats/stats.js';
import { parseTuning, type Tuning } from './stats/tuning.js';
import { STRATEGY_VERSION } from './strategy/trend-continuation.js';

// The replay command (M3, §5 S6). Reads stored 15m and 1h candles for the D3
// universe, replays one split, writes strategy_stats for it (both window
// filters) and a markdown report. Writes need a VERIFIED database identity.
// The test split needs --i-understand-test-runs-once, runs on the full
// universe only, and is recorded in replay_test_runs before any candle is
// read; a second test run for the same strategy version refuses.
//
// A --symbols run is a subset: it writes the report only, never stats.
//
// Tuning (job 017): --params <file.json> overrides some strategy and exit
// params for this replay only, and needs --strategy-version
// trend_continuation-tune-<n>, under which its stats are written. Either flag
// alone refuses, and neither is allowed on the test split. Live code never
// reads the override.
//
// Exit codes: 0 done, 1 refused or failed, 2 usage error.

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

export const TEST_CONSENT = '--i-understand-test-runs-once';

export const USAGE = [
  'usage: replay --split train|validation|test [--symbols BTCUSDT,ETHUSDT,...]',
  `              [--report-dir reports] [${TEST_CONSENT}]`,
  '              [--params <file.json> --strategy-version trend_continuation-tune-<n>]',
  `The test split needs ${TEST_CONSENT}, runs on the full universe and runs`,
  'once per strategy version. A --symbols run writes no strategy_stats.',
  '--params and --strategy-version go together and never with the test split.',
].join('\n');

export interface ReplayContext {
  readonly identity: DatabaseIdentity;
  readonly db: Database;
  readonly logger: BackfillLogger;
  close(): Promise<void>;
}

export interface ReplayDeps {
  readonly openContext: () => Promise<ReplayContext>;
  readonly bootFailed: (error: unknown) => void;
  readonly source: (db: Database) => CandleSource;
  readonly writeReport: (dir: string, name: string, text: string) => string;
  readonly stderr: (text: string) => void;
  /** Reads the --params file; defaults to a UTF-8 file read. */
  readonly readParams?: (path: string) => string;
}

const MAX_PARAMS_BYTES = 64 * 1024;

function readParamsFile(path: string): string {
  return readFileSync(path, 'utf8');
}

type TuningArg =
  | { readonly ok: true; readonly tuning: Tuning | undefined }
  | { readonly ok: false; readonly message: string };

function tuningArg(
  paramsPath: string | undefined,
  version: string | undefined,
  read: (path: string) => string,
): TuningArg {
  if (paramsPath === undefined && version === undefined) {
    return { ok: true, tuning: undefined };
  }
  if (paramsPath === undefined || version === undefined) {
    return {
      ok: false,
      message: '--params and --strategy-version must be given together',
    };
  }
  let text: string;
  try {
    text = read(paramsPath);
  } catch (error) {
    return { ok: false, message: `cannot read --params: ${errorName(error)}` };
  }
  if (text.length > MAX_PARAMS_BYTES) {
    return { ok: false, message: '--params file is too large' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, message: '--params is not valid JSON' };
  }
  const parsed = parseTuning(raw, version);
  return parsed.ok
    ? { ok: true, tuning: parsed.tuning }
    : { ok: false, message: parsed.message };
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function bookLine(result: ReplayResult, book: 'all' | 'd14'): object {
  const s = summarize(result.books[book].trades);
  return {
    trades: s.trades,
    winRate: s.winRate?.toFixed(4) ?? null,
    expectancyR: s.expectancyR?.toFixed(4) ?? null,
    totalR: s.totalR.toFixed(2),
  };
}

export async function run(
  argv: readonly string[],
  deps: ReplayDeps,
): Promise<number> {
  const flags = parseFlags(argv, {
    required: ['--split'],
    optional: ['--symbols', '--report-dir', '--params', '--strategy-version'],
    switches: [TEST_CONSENT],
  });
  if (!flags.ok) {
    deps.stderr(`${flags.message}\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const split = flags.values['--split'];
  if (!isSplitName(split)) {
    deps.stderr(`--split must be train, validation or test\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const list = flags.values['--symbols'];
  const consent = flags.switches.has(TEST_CONSENT);
  if (split === 'test' && !consent) {
    deps.stderr(`the test split needs ${TEST_CONSENT}\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  if (split !== 'test' && consent) {
    deps.stderr(`${TEST_CONSENT} is only for the test split\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  if (split === 'test' && list !== undefined) {
    deps.stderr(`the test split runs on the full universe only\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const paramsPath = flags.values['--params'];
  const versionFlag = flags.values['--strategy-version'];
  if (
    split === 'test' &&
    (paramsPath !== undefined || versionFlag !== undefined)
  ) {
    deps.stderr(`a tuning override never runs on the test split\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const tuningResult = tuningArg(
    paramsPath,
    versionFlag,
    deps.readParams ?? readParamsFile,
  );
  if (!tuningResult.ok) {
    deps.stderr(`${tuningResult.message}\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const tuning = tuningResult.tuning;
  const strategyVersion = tuning?.strategyVersion ?? STRATEGY_VERSION;
  let symbols: readonly string[];
  try {
    symbols = list === undefined ? UNIVERSE : parseSymbols(list);
  } catch (error) {
    if (!(error instanceof RangeError || error instanceof TypeError)) {
      throw error;
    }
    deps.stderr(`${error.message}\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const subset = list !== undefined;
  const reportDir = flags.values['--report-dir'] ?? 'reports';

  let context: ReplayContext;
  try {
    context = await deps.openContext();
  } catch (error) {
    deps.bootFailed(error);
    return EXIT_FAILED;
  }
  try {
    const { identity, logger, db } = context;
    const line = { msg: 'Database identity', ...identityLogFields(identity) };
    if (identity.status !== 'VERIFIED') {
      logger.warn(line, 'Database');
      logger.error(
        { msg: 'Replay refused: database identity is not VERIFIED' },
        'Replay',
      );
      return EXIT_FAILED;
    }
    logger.log(line, 'Database');
    try {
      if (split === 'test' && !(await claimTestRun(db, strategyVersion))) {
        logger.error(
          {
            msg: 'Replay refused: the test split already ran for this strategy version',
            strategyVersion,
          },
          'Replay',
        );
        return EXIT_FAILED;
      }
      const range = SPLITS[split];
      logger.log(
        {
          msg: 'Replay start',
          strategyVersion,
          split,
          fromMs: range.fromMs,
          toMs: range.toMs,
          symbols: symbols.length,
        },
        'Replay',
      );
      const result = await runReplay(
        {
          split,
          range,
          symbols,
          strategyVersion,
          ...(tuning === undefined ? {} : { tuning }),
          onChunk: (doneToMs) =>
            logger.log({ msg: 'Replay progress', doneToMs }, 'Replay'),
        },
        deps.source(db),
      );
      if (!subset) {
        await replaceStats(
          db,
          strategyVersion,
          split,
          statsRows(result, split),
        );
      }
      const name = `replay-${strategyVersion}-${split}${subset ? '-subset' : ''}.md`;
      const path = deps.writeReport(
        reportDir,
        name,
        renderReport(result, !subset, tuning),
      );
      logger.log(
        {
          msg: 'Replay done',
          strategyVersion,
          split,
          statsWritten: !subset,
          report: path,
          d14: bookLine(result, 'd14'),
          all: bookLine(result, 'all'),
        },
        'Replay',
      );
      return EXIT_OK;
    } catch (error) {
      logger.error({ msg: 'Replay failed', error: errorName(error) }, 'Replay');
      return EXIT_FAILED;
    }
  } finally {
    await context.close();
  }
}

export function replayContext(app: INestApplicationContext): ReplayContext {
  const logger = app.get(Logger);
  app.useLogger(logger);
  return {
    identity: app.get<DatabaseIdentity>(IDENTITY),
    db: app.get<Database>(DATABASE),
    logger,
    close: () => app.close(),
  };
}

export const productionDeps: ReplayDeps = {
  openContext: async () =>
    replayContext(
      await NestFactory.createApplicationContext(ReplayModule, {
        abortOnError: false,
        bufferLogs: true,
        logger: new BootConsoleLogger(),
      }),
    ),
  bootFailed: printBootFailure,
  source: (db) => new DrizzleCandleSink(db),
  writeReport: (dir, name, text) => {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(path, text);
    return path;
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

if (import.meta.main) {
  process.exitCode = await runWithCorrelation(() =>
    run(process.argv.slice(2), productionDeps),
  );
}
