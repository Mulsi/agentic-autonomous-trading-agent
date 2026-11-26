import { readFileSync } from 'node:fs';
import type { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { BackfillModule } from './backfill.module.js';
import type { BackfillLogger } from './backfill.js';
import { BootConsoleLogger, printBootFailure } from './config/boot-output.js';
import { IDENTITY } from './db/db.module.js';
import { identityLogFields, type DatabaseIdentity } from './db/identity.js';
import { createSpotRest } from './market-data/binance-spot.js';
import { parseFlags } from './market-data/live-args.js';
import { readLiveConfig, type LiveConfig } from './market-data/live-config.js';
import { CANDLE_SINK } from './market-data/market-data.module.js';
import {
  POLL_INTERVALS,
  pollOnce,
  type PollStore,
} from './market-data/poller.js';
import { restHttpGet, type RestHttpGet } from './market-data/rest-http.js';
import { parseSymbols, UNIVERSE } from './market-data/universe.js';
import { runWithCorrelation } from './shared/correlation.js';

// One live poll (M1): closed 15m, 1h and 4h bars for every universe symbol,
// stored through the S1b candle store, then one JSON summary line on stdout
// with each symbol's data-health state. Writes need a VERIFIED identity.
//
// Exit codes: 0 when every symbol is OK, 1 when any is STALE or UNKNOWN or
// the boot failed, 2 on a usage or config error, which makes no request.

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

export const USAGE = [
  'usage: poll-once --config <market-data.json> [--symbols BTCUSDT,ETHUSDT,...]',
  'Symbols default to the whole D3 universe; an override must be a subset.',
].join('\n');

export interface PollContext {
  readonly identity: DatabaseIdentity;
  readonly store: PollStore;
  readonly logger: BackfillLogger;
  close(): Promise<void>;
}

export interface PollOnceDeps {
  readonly readConfig: (path: string) => LiveConfig;
  /** The network. Never constructed on a usage error. */
  readonly http: () => RestHttpGet;
  readonly monotonicMs: () => number;
  readonly wallClockMs: () => number;
  readonly openContext: () => Promise<PollContext>;
  readonly bootFailed: (error: unknown) => void;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

/** The error's class name only: a message could quote anything. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

export async function run(
  argv: readonly string[],
  deps: PollOnceDeps,
): Promise<number> {
  const flags = parseFlags(argv, {
    required: ['--config'],
    optional: ['--symbols'],
  });
  if (!flags.ok) {
    deps.stderr(`${flags.message}\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  let symbols: readonly string[];
  let config: LiveConfig;
  try {
    const list = flags.values['--symbols'];
    symbols = list === undefined ? UNIVERSE : parseSymbols(list);
    config = deps.readConfig(flags.values['--config'] as string);
  } catch (error) {
    if (!(error instanceof RangeError || error instanceof TypeError)) {
      throw error;
    }
    deps.stderr(`${error.message}\n${USAGE}\n`);
    return EXIT_USAGE;
  }

  let context: PollContext;
  try {
    context = await deps.openContext();
  } catch (error) {
    deps.bootFailed(error);
    return EXIT_FAILED;
  }
  try {
    const { identity, logger } = context;
    const line = { msg: 'Database identity', ...identityLogFields(identity) };
    if (identity.status === 'VERIFIED') logger.log(line, 'Database');
    else logger.warn(line, 'Database');
    try {
      const rest = createSpotRest(
        {
          http: deps.http(),
          monotonicMs: deps.monotonicMs,
          wallClockMs: deps.wallClockMs,
        },
        config.spotRest,
      );
      const summary = await pollOnce(
        { symbols, intervals: POLL_INTERVALS, outlier: config.outlier },
        {
          rest,
          store: context.store,
          identity,
          wallClockMs: deps.wallClockMs,
        },
      );
      deps.stdout(`${JSON.stringify({ msg: 'Poll summary', ...summary })}\n`);
      return summary.symbols.every((symbol) => symbol.health === 'OK')
        ? EXIT_OK
        : EXIT_FAILED;
    } catch (error) {
      logger.error({ msg: 'Poll failed', error: errorName(error) }, 'Poll');
      return EXIT_FAILED;
    }
  } finally {
    await context.close();
  }
}

/** The poll's context from a booted BackfillModule. */
export function pollContext(app: INestApplicationContext): PollContext {
  const logger = app.get(Logger);
  app.useLogger(logger);
  return {
    identity: app.get<DatabaseIdentity>(IDENTITY),
    store: app.get<PollStore>(CANDLE_SINK),
    logger,
    close: () => app.close(),
  };
}

export const productionDeps: PollOnceDeps = {
  readConfig: (path) => readLiveConfig(path, readFileSync),
  http: () => restHttpGet(),
  monotonicMs: () => Number(process.hrtime.bigint() / 1_000_000n),
  wallClockMs: Date.now,
  openContext: async () =>
    pollContext(
      await NestFactory.createApplicationContext(BackfillModule, {
        // Rethrow, so a failed boot reaches printBootFailure (D11).
        abortOnError: false,
        bufferLogs: true,
        logger: new BootConsoleLogger(),
      }),
    ),
  bootFailed: printBootFailure,
  stdout: (text) => {
    process.stdout.write(text);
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
