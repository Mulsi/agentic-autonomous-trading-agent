import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { CLAUDE_DEFAULTS, type ClaudeConfig } from '../../src/claude/config.js';
import { REQUIRED_FLAGS } from '../../src/claude/preflight.js';
import type { TradeDecision } from '../../src/claude/decision-provider.js';
import type {
  GroupKiller,
  SpawnedProcess,
  SpawnOptions,
  Spawner,
} from '../../src/claude/process.js';
import {
  buildEntrySnapshot,
  type EntrySnapshot,
  type SnapshotStatsRow,
} from '../../src/claude/snapshot.js';
import { Decimal } from '../../src/shared/decimal.js';
import type { SignalEvaluation } from '../../src/signals/catalogue.js';
import { evaluateGate } from '../../src/signals/gate.js';
import { PAPER_COSTS } from '../../src/stats/fill-model.js';
import type { Candidate } from '../../src/strategy/evaluate.js';
import { NOW_MS, PASSING_SIGNALS, STRATEGY_VERSION, SYMBOL } from './risk.js';

// M5 fixtures: a fake spawner that records every call and never starts a
// process, a config pointing at a throwaway folder, and one entry snapshot.
// No test here runs the real `claude` CLI.

/** 2026-10-02 20:00 Europe/Ljubljana (CEST, UTC+2): inside the window. */
export const IN_WINDOW_MS = Date.UTC(2026, 9, 2, 18, 0, 0);
/** 2026-10-02 12:00 Europe/Ljubljana: outside the window. */
export const OUT_OF_WINDOW_MS = Date.UTC(2026, 9, 2, 10, 0, 0);

export function testConfig(
  overrides: Partial<ClaudeConfig> = {},
): ClaudeConfig {
  return {
    ...CLAUDE_DEFAULTS,
    baseDir: mkdtempSync(join(tmpdir(), 'lta-claude-test-')),
    ...overrides,
  };
}

export interface SpawnCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: SpawnOptions;
  stdin: string;
}

/** What the fake child does once spawned. */
export type Behaviour =
  | {
      readonly kind: 'exit';
      readonly code: number;
      readonly stdout?: string;
      readonly stderr?: string;
    }
  | { readonly kind: 'hang' }
  | { readonly kind: 'error' };

export interface FakeCli {
  readonly spawner: Spawner;
  readonly killGroup: GroupKiller;
  readonly calls: SpawnCall[];
  readonly kills: { pgid: number; signal: NodeJS.Signals }[];
}

const FAKE_PID = 4242;

/** `next(call)` picks the behaviour for each spawn, e.g. by argv. */
export function fakeCli(next: (call: SpawnCall) => Behaviour): FakeCli {
  const calls: SpawnCall[] = [];
  const kills: { pgid: number; signal: NodeJS.Signals }[] = [];
  const live = new Map<number, EventEmitter>();

  const spawner: Spawner = (command, args, options) => {
    const call: SpawnCall = { command, args: [...args], options, stdin: '' };
    calls.push(call);
    const child = new EventEmitter();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new Writable({
      write(chunk: Buffer, _enc, done) {
        call.stdin += chunk.toString('utf8');
        done();
      },
    });
    live.set(FAKE_PID, child);
    // Chosen after stdin is written, so a behaviour can read the prompt.
    setImmediate(() => {
      const behaviour = next(call);
      if (behaviour.kind === 'error') {
        child.emit('error', new Error('spawn ENOENT'));
        return;
      }
      if (behaviour.kind === 'hang') return;
      stdout.end(behaviour.stdout ?? '');
      stderr.end(behaviour.stderr ?? '');
      setImmediate(() => child.emit('close', behaviour.code, null));
    });
    const spawned: SpawnedProcess = Object.assign(child, {
      pid: FAKE_PID,
      stdout,
      stderr,
      stdin,
    });
    return spawned;
  };

  const killGroup: GroupKiller = (pgid, signal) => {
    kills.push({ pgid, signal });
    live.get(-pgid)?.emit('close', null, signal);
    live.get(pgid)?.emit('close', null, signal);
  };

  return { spawner, killGroup, calls, kills };
}

/** `claude --help` listing every required flag. */
export const HELP_TEXT = [
  'Usage: claude [options] [command] [prompt]',
  '  -p, --print  Print response and exit',
  ...REQUIRED_FLAGS.filter((f) => f !== '--print').map(
    (f) => `  ${f} <value>  ...`,
  ),
].join('\n');

/** The symbol of the snapshot on stdin. */
export const promptSymbol = (call: SpawnCall): string =>
  /"symbol":"([A-Z0-9]+)"/.exec(call.stdin)?.[1] ?? '';

/** A CLI that passes the preflight and answers `-p` with `answer(call)`. */
export function fullCli(answer: (call: SpawnCall) => Behaviour): FakeCli {
  return fakeCli((call) => {
    if (call.args[0] === '--version') {
      return { kind: 'exit', code: 0, stdout: '2.1.3 (Claude Code)\n' };
    }
    if (call.args[0] === '--help')
      return { kind: 'exit', code: 0, stdout: HELP_TEXT };
    if (call.args[0] === 'auth') {
      return {
        kind: 'exit',
        code: 0,
        stdout: '{"loggedIn":true,"authMethod":"claude.ai"}',
      };
    }
    return answer(call);
  });
}

/** Answers every `-p` call with a valid BUY for the snapshot it was given. */
export const answerBuy = (call: SpawnCall): Behaviour => ({
  kind: 'exit',
  code: 0,
  stdout: envelope(buyFor(entrySnapshot(promptSymbol(call)))),
});

/** A CLI `--output-format json` result envelope. */
export function envelope(
  structured: unknown,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: '',
    structured_output: structured,
    usage: {
      input_tokens: 12000,
      output_tokens: 3000,
      cache_read_input_tokens: 8000,
    },
    total_cost_usd: 0.4213,
    ...extra,
  });
}

export const STATS: SnapshotStatsRow[] = [
  {
    strategyVersion: STRATEGY_VERSION,
    split: 'train',
    windowFilter: 'd14',
    marketRegime: 'STRONG_BULL',
    assetRegime: 'WEAK_BULL',
    n: 50,
    winRate: new Decimal('0.52'),
    avgWinR: new Decimal('1.4'),
    avgLossR: new Decimal('-1'),
    expectancyGrossR: new Decimal('0.5'),
    expectancyR: new Decimal('0.4'),
    costModelVersion: PAPER_COSTS.version,
  },
];

export function fixtureCandidate(): Candidate {
  const gate = evaluateGate(PASSING_SIGNALS, NOW_MS);
  const signals: SignalEvaluation[] = PASSING_SIGNALS.map((signal) => ({
    name: signal.name,
    family: signal.family,
    group: signal.group,
    timeframe: signal.timeframe,
    status: 'active',
    signal,
  }));
  return {
    strategy: 'trend_continuation',
    strategyVersion: STRATEGY_VERSION,
    symbol: SYMBOL,
    asOfMs: NOW_MS,
    marketRegime: { regime: 'STRONG_BULL', reasons: ['fixture'] },
    assetRegime: { regime: 'WEAK_BULL', reasons: ['fixture'] },
    signals,
    gate,
    vetoes: [],
    geometry: {
      entryReference: new Decimal('100'),
      swingLow: new Decimal('96.5'),
      atr1h: new Decimal('2'),
      stop: new Decimal('96'),
      stopBound: 'none',
      riskPerUnit: new Decimal('4'),
      tp1: new Decimal('107'),
      tp2: new Decimal('112'),
      tp2AdjustedToStructure: false,
      trailAfterTp1AtrMultiple: new Decimal('2'),
      timeStopMs: 48 * 3_600_000,
    },
    signalSetKey: PASSING_SIGNALS.map((s) => s.name)
      .sort()
      .join(','),
  };
}

export function entrySnapshot(symbol = SYMBOL): EntrySnapshot {
  return buildEntrySnapshot({
    nowMs: NOW_MS,
    candidate: { ...fixtureCandidate(), symbol },
    features: {},
    breadth: 0.6,
    stats: STATS,
    health: {
      asset: 'OK',
      marketReference: 'OK',
      identity: 'VERIFIED',
      ledgerClean: true,
      unknownOrders: 0,
    },
    portfolio: {
      account: {
        equity: new Decimal('10000'),
        cash: new Decimal('10000'),
        dayStartEquity: new Decimal('10000'),
      },
      positions: [],
      entriesLast24h: 0,
      killSwitch: { status: 'OFF' },
    },
  });
}

/** A valid BUY that echoes the snapshot. */
export function buyFor(snapshot: EntrySnapshot): TradeDecision {
  return {
    decision: 'BUY',
    symbol: snapshot.symbol,
    strategy: snapshot.strategy.name,
    counted_signals: [...snapshot.signals.gate.counted],
    thesis: 'Pullback held EMA50 and resumed.',
    counter_thesis: 'Breadth could roll over.',
    scenarios: {
      bull: 'TP2',
      base: 'TP1',
      bear: 'stop',
      crash: 'gap below stop',
    },
    catalyst: 'none',
    invalidation: '1H close below the swing low.',
    proposed_entry: '100',
    proposed_stop: '96',
    proposed_tp1: '107',
    proposed_tp2: '112',
    expected_duration: '12h',
    why_this_could_fail: 'Momentum fades into resistance.',
    data_concerns: [],
  };
}
