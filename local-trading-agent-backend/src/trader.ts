import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { CliDecisionProvider } from './claude/cli-provider.js';
import { CLAUDE_DEFAULTS } from './claude/config.js';
import { drizzleDecisionRecorder } from './claude/decision-store.js';
import { DecisionGuard } from './claude/guard.js';
import { runPreflight } from './claude/preflight.js';
import { CLI_ENV_ALLOWLIST } from './claude/process.js';
import { windowNightAt } from './claude/window.js';
import { BootConsoleLogger, printBootFailure } from './config/boot-output.js';
import { readEnvironmentKeys, SETTINGS } from './config/config.module.js';
import type { Settings } from './config/settings.js';
import type { Database } from './db/client.js';
import { DATABASE, IDENTITY } from './db/db.module.js';
import { identityLogFields, type DatabaseIdentity } from './db/identity.js';
import {
  PaperBroker,
  type PaperBrokerDeps,
  type QuoteSource,
} from './execution/paper-broker.js';
import {
  loadPaperSnapshot,
  savePaperSnapshot,
} from './execution/paper-store.js';
import { createSpotRest, type SpotRest } from './market-data/binance-spot.js';
import { DrizzleCandleSink } from './market-data/candle-store.js';
import { parseFlags } from './market-data/live-args.js';
import { readLiveConfig, type LiveConfig } from './market-data/live-config.js';
import { POLL_INTERVALS, pollOnce } from './market-data/poller.js';
import { restHttpGet } from './market-data/rest-http.js';
import type { SymbolFilters } from './market-data/rest-payloads.js';
import { UNIVERSE } from './market-data/universe.js';
import { PositionMonitor } from './positions/monitor.js';
import { approveEntry, countEntries } from './risk/entry-counter.js';
import {
  DrizzleKillSwitchStore,
  flatten,
  kill,
  resume,
} from './risk/kill-switch.js';
import { loadRiskPolicy, type RiskPolicy } from './risk/policy.js';
import { runWithCorrelation } from './shared/correlation.js';
import { evaluateAt } from './strategy/evaluate.js';
import { STRATEGY_PARAMS } from './strategy/params.js';
import { errorName, TraderLoop, type LoopLogger } from './trader/loop.js';
import { renderDailyReport } from './trader/report.js';
import { readReportRows, readStatus } from './trader/report-store.js';
import { utcDate, utcDayRange } from './trader/schedule.js';
import {
  drizzleEventSink,
  latestFlattenRequest,
  loadSnapshotStats,
  supportBars,
  traderRunning,
  tryTraderLock,
} from './trader/trader-store.js';
import {
  readTradingConfig,
  type TradingConfig,
} from './trader/trading-config.js';
import { TraderModule } from './trader.module.js';

// The `trader` CLI (M6, S11 minimal). `pnpm trader <command>`:
//
//   run                     the loop (one process at a time, D11)
//   status                  kill switch, identity, positions, equity, entries,
//                           Claude calls tonight, data health (JSON)
//   kill [--flatten]        engage the kill switch; --flatten also closes
//                           every position (through the running loop if one
//                           runs, else here)
//   resume                  clear the kill switch
//   report [--date D]       write reports/daily-D.md for UTC day D (default
//                           today, so far) from the database only
//
// Exit codes: 0 done, 1 failed, 2 usage or config error (nothing opened).
// Paper only: TRADER_MODE accepts only `paper`, and no key is held.

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

export const USAGE = [
  'usage: trader run',
  '       trader status',
  '       trader kill [--flatten]',
  '       trader resume',
  '       trader report [--date YYYY-MM-DD]',
].join('\n');

/** src/ and dist/ are both one level under the app folder. */
const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
export const MARKET_CONFIG_PATH = join(APP_DIR, 'config', 'market-data.json');
export const TRADING_CONFIG_PATH = join(APP_DIR, 'config', 'trading.json');
export const REPORTS_DIR = join(APP_DIR, 'reports');

/** The wall clock, UTC epoch ms. */
const clock: () => number = Date.now;

/** How long `stop` waits for running steps on a signal. */
const STOP_GRACE_MS = 15_000;
/** exchangeInfo filters are refreshed after this long. */
const FILTERS_TTL_MS = 60 * 60_000;

interface Context {
  readonly app: INestApplicationContext;
  readonly logger: Logger;
  readonly db: Database;
  readonly identity: DatabaseIdentity;
  readonly settings: Settings;
}

async function openContext(): Promise<Context> {
  const app = await NestFactory.createApplicationContext(TraderModule, {
    // Rethrow, so a failed boot reaches printBootFailure (D11).
    abortOnError: false,
    bufferLogs: true,
    logger: new BootConsoleLogger(),
  });
  const logger = app.get(Logger);
  app.useLogger(logger);
  const identity = app.get<DatabaseIdentity>(IDENTITY);
  const line = { msg: 'Database identity', ...identityLogFields(identity) };
  if (identity.status === 'VERIFIED') logger.log(line, 'Database');
  else logger.warn(line, 'Database');
  return {
    app,
    logger,
    db: app.get<Database>(DATABASE),
    identity,
    settings: app.get<Settings>(SETTINGS),
  };
}

function loopLogger(logger: Logger): LoopLogger {
  return {
    info: (fields) => logger.log(fields, 'Trader'),
    warn: (fields) => logger.warn(fields, 'Trader'),
    error: (fields) => logger.error(fields, 'Trader'),
  };
}

function spotRest(config: LiveConfig): SpotRest {
  return createSpotRest(
    {
      http: restHttpGet(),
      monotonicMs: () => Number(process.hrtime.bigint() / 1_000_000n),
      wallClockMs: Date.now,
    },
    config.spotRest,
  );
}

/** The live best bid and ask through the one adapter; anything else UNKNOWN. */
function quoteSource(rest: SpotRest): QuoteSource {
  return {
    bookTicker: async (symbol) => {
      const result = await rest.bookTicker(symbol);
      return result.status === 'OK'
        ? { status: 'OK', bid: result.bid, ask: result.ask }
        : { status: 'UNKNOWN' };
    },
  };
}

function brokerDeps(quotes: QuoteSource, policy: RiskPolicy): PaperBrokerDeps {
  return {
    quotes,
    clock: Date.now,
    costs: {
      slippageBps: policy.execution.paper_slippage_bps,
      takerFeeBps: policy.execution.paper_taker_fee_bps,
    },
  };
}

/** The stored broker, or a fresh paper account at the policy's equity. */
async function loadBroker(
  db: Database,
  quotes: QuoteSource,
  policy: RiskPolicy,
): Promise<PaperBroker> {
  const deps = brokerDeps(quotes, policy);
  const snapshot = await loadPaperSnapshot(db);
  return snapshot === undefined
    ? PaperBroker.create(deps, policy.sizing.paper_starting_equity_usdt)
    : PaperBroker.fromSnapshot(deps, snapshot);
}

/** Writes reports/daily-<date>.md; undefined when it exists and must stay. */
export async function writeReport(
  db: Database,
  date: string,
  policy: RiskPolicy,
  overwrite: boolean,
): Promise<string | undefined> {
  const path = join(REPORTS_DIR, `daily-${date}.md`);
  if (!overwrite && existsSync(path)) return undefined;
  const rows = await readReportRows(
    db,
    date,
    policy.execution.paper_slippage_bps,
    CLAUDE_DEFAULTS.caps,
  );
  mkdirSync(REPORTS_DIR, { recursive: true });
  writeFileSync(path, renderDailyReport(rows, clock()));
  return path;
}

interface Configs {
  readonly policy: RiskPolicy;
  readonly market: LiveConfig;
  readonly trading: TradingConfig;
}

/** Every file the loop needs, checked before any connection opens. */
function loadConfigs(): Configs {
  return {
    policy: loadRiskPolicy(),
    market: readLiveConfig(MARKET_CONFIG_PATH, readFileSync),
    trading: readTradingConfig(TRADING_CONFIG_PATH, readFileSync),
  };
}

function waitForSignal(): Promise<string> {
  return new Promise((resolve) => {
    const once = (signal: string) => () => resolve(signal);
    process.once('SIGINT', once('SIGINT'));
    process.once('SIGTERM', once('SIGTERM'));
  });
}

async function runLoop(context: Context, configs: Configs): Promise<number> {
  const { db, logger, identity, settings } = context;
  const { policy, market, trading } = configs;
  const lock = await tryTraderLock(db);
  if (lock === undefined) {
    logger.error(
      { msg: 'Another trader run holds the lock; refusing to start' },
      'Trader',
    );
    return EXIT_FAILED;
  }
  try {
    const rest = spotRest(market);
    const quotes = quoteSource(rest);
    const broker = await loadBroker(db, quotes, policy);
    const monitor = new PositionMonitor({
      broker,
      quotes,
      thresholds: trading.emergency,
      clock: Date.now,
    });
    const parentEnv = readEnvironmentKeys(CLI_ENV_ALLOWLIST);
    const config = CLAUDE_DEFAULTS;
    const guard = new DecisionGuard({
      config,
      provider: new CliDecisionProvider({ config, parentEnv }),
      preflight: () => runPreflight({ config, parentEnv }),
      record: drizzleDecisionRecorder(db),
      nowMs: Date.now,
    });
    const sink = new DrizzleCandleSink(db);
    const filterCache = new Map<
      string,
      { atMs: number; filters: SymbolFilters }
    >();
    const killSwitch = new DrizzleKillSwitchStore(db);

    const loop = new TraderLoop({
      clock: Date.now,
      policy,
      strategyVersion: trading.liveStrategyVersion,
      identity,
      symbols: UNIVERSE,
      closeDelayMs: market.spotRest.closeDelayMs,
      positionTickMs: trading.positionTickMs,
      claudeWindow: config.window,
      poll: () =>
        pollOnce(
          {
            symbols: UNIVERSE,
            intervals: POLL_INTERVALS,
            outlier: market.outlier,
          },
          { rest, store: sink, identity, wallClockMs: Date.now },
        ),
      loadCandles: async (symbols) => {
        const out = new Map<
          string,
          {
            '15m': Awaited<ReturnType<typeof sink.recentCandles>>;
            '1h': Awaited<ReturnType<typeof sink.recentCandles>>;
          }
        >();
        for (const symbol of symbols) {
          out.set(symbol, {
            '15m': await sink.recentCandles(
              symbol,
              '15m',
              STRATEGY_PARAMS.history15mBars.value + 16,
            ),
            '1h': await sink.recentCandles(
              symbol,
              '1h',
              STRATEGY_PARAMS.history1hBars.value + 8,
            ),
          });
        }
        return out;
      },
      recentBars15m: (symbol) => sink.recentCandles(symbol, '15m', 8),
      evaluate: (t, candles) =>
        evaluateAt(t, candles, {
          params: STRATEGY_PARAMS,
          strategyVersion: trading.liveStrategyVersion,
        }),
      loadStats: () => loadSnapshotStats(db, trading.liveStrategyVersion),
      quotes,
      filters: async (symbol) => {
        const cached = filterCache.get(symbol);
        if (cached !== undefined && clock() - cached.atMs < FILTERS_TTL_MS) {
          return cached.filters;
        }
        const info = await rest.exchangeInfo(symbol);
        if (info.status !== 'OK' || !info.trading) return undefined;
        if (info.filters === undefined) return undefined;
        filterCache.set(symbol, { atMs: clock(), filters: info.filters });
        return info.filters;
      },
      supportBars: (symbol, wanted) => supportBars(db, symbol, wanted),
      entriesLast24h: (symbol, nowMs) => countEntries(db, symbol, nowMs),
      broker,
      monitor,
      killSwitch,
      guard,
      approve: (input) =>
        approveEntry(db, settings.DATABASE_IDENTITY, input, policy),
      saveBroker: (snapshot) => savePaperSnapshot(db, snapshot),
      events: drizzleEventSink(db),
      latestFlattenRequest: (afterMs) => latestFlattenRequest(db, afterMs),
      writeDailyReport: (date) => writeReport(db, date, policy, false),
      log: loopLogger(logger),
    });

    await loop.startup();
    loop.start();
    logger.log(
      {
        msg: 'Trader running',
        mode: settings.TRADER_MODE,
        strategyVersion: trading.liveStrategyVersion,
        paused: loop.pauseReasons(),
      },
      'Trader',
    );
    const signal = await Promise.race([
      waitForSignal(),
      lock.lost.then(() => 'lock_lost' as const),
    ]);
    if (signal === 'lock_lost') {
      // Another `trader run` may take the lock now, so this one must not
      // keep trading: stop and exit nonzero (launchd restarts it, and the
      // new process has to win the lock again before it trades).
      logger.error(
        { msg: 'Run lock lost; stopping so a single trader runs' },
        'Trader',
      );
      await loop.stop(STOP_GRACE_MS).catch(() => undefined);
      return EXIT_FAILED;
    }
    logger.log({ msg: 'Trader stopping', signal }, 'Trader');
    await loop.stop(STOP_GRACE_MS);
    return EXIT_OK;
  } finally {
    await lock.release().catch(() => undefined);
  }
}

async function killCommand(
  context: Context,
  withFlatten: boolean,
): Promise<number> {
  const { db } = context;
  const store = new DrizzleKillSwitchStore(db);
  const now = clock();
  const events = drizzleEventSink(db);
  if (!withFlatten) {
    const state = await kill(store, 'manual_kill', now);
    await events({ atMs: now, kind: 'kill', reason: 'manual_kill' });
    process.stdout.write(`${JSON.stringify({ killSwitch: state })}\n`);
    return EXIT_OK;
  }

  const lock = await tryTraderLock(db);
  if (lock === undefined) {
    // A loop runs: it owns the broker, so it closes the positions.
    const state = await kill(store, 'manual_kill_flatten', now);
    await events({ atMs: now, kind: 'flatten_requested', reason: 'manual' });
    process.stdout.write(
      `${JSON.stringify({ killSwitch: state, flatten: 'requested: the running loop closes every position on its next position tick' })}\n`,
    );
    return EXIT_OK;
  }
  try {
    const market = readLiveConfig(MARKET_CONFIG_PATH, readFileSync);
    const policy = loadRiskPolicy();
    const broker = await loadBroker(db, quoteSource(spotRest(market)), policy);
    const report = await flatten(store, broker, 'manual_kill_flatten', now);
    await savePaperSnapshot(db, broker.snapshot());
    const filled = report.closed.filter((o) => o?.state === 'FILLED').length;
    await events({
      atMs: now,
      kind: 'flatten_done',
      reason: `closed=${String(filled)}/${String(report.closed.length)}:kill=${String(report.killEngaged)}`,
    });
    process.stdout.write(
      `${JSON.stringify({
        killSwitch: report.killEngaged ? 'ENGAGED' : 'WRITE_FAILED',
        positionsClosed: filled,
        positionsOpenBefore: report.closed.length,
        stillOpen: broker.openPositions().map((p) => p.symbol),
      })}\n`,
    );
    return report.killEngaged && broker.openPositions().length === 0
      ? EXIT_OK
      : EXIT_FAILED;
  } finally {
    await lock.release().catch(() => undefined);
  }
}

export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  const usage = (message: string): number => {
    process.stderr.write(`${message}\n${USAGE}\n`);
    return EXIT_USAGE;
  };
  const spec =
    command === 'kill'
      ? { required: [], switches: ['--flatten'] }
      : command === 'report'
        ? { required: [], optional: ['--date'] }
        : { required: [] };
  if (
    command === undefined ||
    !['run', 'status', 'kill', 'resume', 'report'].includes(command)
  ) {
    return usage('a command is required');
  }
  const flags = parseFlags(rest, spec);
  if (!flags.ok) return usage(flags.message);
  const date = flags.values['--date'] ?? utcDate(clock());
  try {
    utcDayRange(date);
  } catch (error) {
    return usage(`--date: ${(error as Error).message}`);
  }

  // The loop's files are checked before any connection opens.
  let configs: Configs | undefined;
  if (command === 'run') {
    try {
      configs = loadConfigs();
    } catch (error) {
      process.stderr.write(
        `trader run refused: ${error instanceof Error ? error.message : 'invalid config'}\n`,
      );
      return EXIT_USAGE;
    }
  }

  let context: Context;
  try {
    context = await openContext();
  } catch (error) {
    printBootFailure(error);
    return EXIT_FAILED;
  }
  try {
    switch (command) {
      case 'run':
        return await runLoop(context, configs as Configs);
      case 'status': {
        const now = clock();
        const status = await readStatus(
          context.db,
          now,
          windowNightAt(now, CLAUDE_DEFAULTS.window),
          CLAUDE_DEFAULTS.caps,
        );
        const running = await traderRunning(context.db);
        process.stdout.write(
          `${JSON.stringify(
            {
              running,
              identity: identityLogFields(context.identity),
              ...status,
            },
            null,
            2,
          )}\n`,
        );
        return EXIT_OK;
      }
      case 'kill':
        return await killCommand(context, flags.switches.has('--flatten'));
      case 'resume': {
        const state = await resume(
          new DrizzleKillSwitchStore(context.db),
          'manual_resume',
          clock(),
        );
        process.stdout.write(`${JSON.stringify({ killSwitch: state })}\n`);
        return EXIT_OK;
      }
      default: {
        const path = await writeReport(
          context.db,
          date,
          loadRiskPolicy(),
          true,
        );
        process.stdout.write(`${JSON.stringify({ report: path })}\n`);
        return EXIT_OK;
      }
    }
  } catch (error) {
    context.logger.error(
      { msg: 'trader command failed', command, error: errorName(error) },
      'Trader',
    );
    return EXIT_FAILED;
  } finally {
    await context.app.close();
  }
}

if (import.meta.main) {
  process.exitCode = await runWithCorrelation(() =>
    main(process.argv.slice(2)),
  );
}
