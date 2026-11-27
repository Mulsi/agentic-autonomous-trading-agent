import { randomUUID } from 'node:crypto';
import {
  validateDecision,
  type DecisionProvider,
} from '../../../src/claude/decision-provider.js';
import {
  DecisionGuard,
  type DecisionRecord,
} from '../../../src/claude/guard.js';
import type { EntrySnapshot } from '../../../src/claude/snapshot.js';
import type { PaperSnapshot } from '../../../src/execution/ledger.js';
import { PaperBroker } from '../../../src/execution/paper-broker.js';
import type { Candle } from '../../../src/market-data/normalizer.js';
import type { PollSummary } from '../../../src/market-data/poller.js';
import { PositionMonitor } from '../../../src/positions/monitor.js';
import type { KillSwitchState } from '../../../src/risk/checks.js';
import { evaluateEntry } from '../../../src/risk/engine.js';
import type { KillSwitchStore } from '../../../src/risk/kill-switch.js';
import { Decimal } from '../../../src/shared/decimal.js';
import type { SignalEvaluation } from '../../../src/signals/catalogue.js';
import { evaluateGate } from '../../../src/signals/gate.js';
import type { Candidate } from '../../../src/strategy/evaluate.js';
import { TraderLoop, type LoopDeps } from '../../../src/trader/loop.js';
import type { TraderEvent } from '../../../src/trader/trader-store.js';
import {
  buyFor,
  fixtureCandidate,
  IN_WINDOW_MS,
  OUT_OF_WINDOW_MS,
  STATS,
  testConfig,
} from '../../fixtures/claude.js';
import {
  brokerDeps,
  FakeClock,
  FakeQuotes,
  passingInput,
  POLICY,
  STRATEGY_VERSION,
} from '../../fixtures/risk.js';

// M6: the run loop with fakes for every effect. No database, no network, no
// real `claude`. Covers a full tick (candidate -> EV -> Claude fake -> risk
// -> paper fill -> exit), exits before entries, the kill switch on a
// reconciliation failure, no Claude call outside the window, and WAIT on
// any error.

const M15 = 15 * 60_000;
const ETH = 'ETHUSDT';
const SOL = 'SOLUSDT';
const BTC = 'BTCUSDT';

class MemoryKillSwitch implements KillSwitchStore {
  state: KillSwitchState = { status: 'OFF' };
  read(): Promise<KillSwitchState> {
    return Promise.resolve(this.state);
  }
  write(engaged: boolean, reason: string): Promise<void> {
    this.state = engaged ? { status: 'ENGAGED', reason } : { status: 'OFF' };
    return Promise.resolve();
  }
}

function candle(
  symbol: string,
  openTimeMs: number,
  [open, high, low, close]: readonly [string, string, string, string],
): Candle {
  const d = (v: string) => new Decimal(v);
  return {
    symbol,
    interval: '15m',
    openTimeMs,
    closeTimeMs: openTimeMs + M15 - 1,
    open: d(open),
    high: d(high),
    low: d(low),
    close: d(close),
    volume: d('10'),
    quoteVolume: d('1000'),
    takerBuyBaseVolume: d('5'),
    takerBuyQuoteVolume: d('500'),
    tradeCount: 10,
  };
}

/** The fixture candidate, with signals fresh at t. */
function candidateAt(t: number, symbol = ETH): Candidate {
  const base = fixtureCandidate();
  const signals: SignalEvaluation[] = base.signals.map((s) => ({
    ...s,
    ...(s.signal === undefined
      ? {}
      : {
          signal: {
            ...s.signal,
            asOfMs: t - 60_000,
            validUntilMs: t + M15,
          },
        }),
  }));
  const active = signals.flatMap((s) => (s.signal ? [s.signal] : []));
  return {
    ...base,
    symbol,
    asOfMs: t,
    signals,
    gate: evaluateGate(active, t),
  };
}

function okSummary(symbols: readonly string[]): PollSummary {
  return {
    identity: 'VERIFIED',
    symbols: symbols.map((symbol) => ({
      symbol,
      health: 'OK',
      blocksEntries: false,
      intervals: [],
    })),
  };
}

interface WorldOptions {
  readonly startMs?: number;
  readonly snapshot?: PaperSnapshot;
  readonly provider?: DecisionProvider;
  readonly guard?: LoopDeps['guard'];
}

function world(options: WorldOptions = {}) {
  const clock = new FakeClock(options.startMs ?? IN_WINDOW_MS);
  const quotes = new FakeQuotes()
    .set(ETH, '99.99', '100')
    .set(SOL, '99.99', '100')
    .set(BTC, '59999', '60000');
  const deps = brokerDeps(quotes, clock);
  const broker =
    options.snapshot === undefined
      ? PaperBroker.create(deps, new Decimal('10000'))
      : PaperBroker.fromSnapshot(deps, options.snapshot);
  const monitor = new PositionMonitor({
    broker,
    quotes,
    thresholds: {
      btcBarDrawdownPct: new Decimal('3'),
      spreadBlowoutBps: new Decimal('50'),
      staleDataMs: 600_000,
    },
    clock: clock.read,
  });
  const killSwitch = new MemoryKillSwitch();
  const order: string[] = [];
  const events: TraderEvent[] = [];
  const records: DecisionRecord[] = [];
  const bars = new Map<string, Candle[]>();
  let candidates: Candidate[] = [];
  const approvals: { openPositions: number }[] = [];
  let providerCalls = 0;

  const provider: DecisionProvider = options.provider ?? {
    name: 'fake',
    decide: (snapshot) => {
      providerCalls += 1;
      order.push(`claude:${snapshot.symbol}`);
      return Promise.resolve({
        outcome: validateDecision(snapshot, buyFor(snapshot as EntrySnapshot)),
        meta: {
          provider: 'fake',
          model: null,
          effort: null,
          promptVersion: null,
          processStarted: true,
          latencyMs: 1,
          inputTokens: null,
          outputTokens: null,
          cacheReadTokens: null,
          notionalCostUsd: null,
          output: null,
        },
      });
    },
  };
  const guard =
    options.guard ??
    new DecisionGuard({
      config: testConfig(),
      provider,
      preflight: () => Promise.resolve({ ok: true, cliVersion: '2.1.0' }),
      record: (record) => {
        records.push(record);
        return Promise.resolve();
      },
      nowMs: clock.read,
    });

  const loopDeps: LoopDeps = {
    clock: clock.read,
    policy: POLICY,
    strategyVersion: STRATEGY_VERSION,
    identity: { status: 'VERIFIED', marker: 'fixture-marker' },
    symbols: [BTC, ETH, SOL],
    closeDelayMs: 2000,
    positionTickMs: 60_000,
    claudeWindow: testConfig().window,
    poll: () => {
      order.push('poll');
      return Promise.resolve(okSummary([BTC, ETH, SOL]));
    },
    loadCandles: () => Promise.resolve(new Map()),
    recentBars15m: (symbol) => {
      order.push(`bars:${symbol}`);
      return Promise.resolve(bars.get(symbol) ?? []);
    },
    evaluate: (t) => ({
      asOfMs: t,
      marketRegime: { regime: 'STRONG_BULL', reasons: [] },
      symbols: [],
      candidates,
    }),
    loadStats: () => Promise.resolve(STATS),
    quotes,
    filters: () => Promise.resolve(passingInput().filters),
    supportBars: (_symbol, wanted) =>
      Promise.resolve(
        wanted.map((w) => ({
          ...w,
          outlierChecked: true,
          quarantined: false,
          unjudged: false,
        })),
      ),
    entriesLast24h: () => Promise.resolve(0),
    broker,
    monitor,
    killSwitch,
    guard,
    approve: async (input) => {
      order.push(`approve:${input.symbol}`);
      approvals.push({ openPositions: broker.openPositions().length });
      const decision = evaluateEntry(
        {
          ...input,
          identity: { status: 'VERIFIED', marker: 'fixture-marker' },
          killSwitch: await killSwitch.read(),
          entriesLast24h: 0,
        },
        POLICY,
      );
      return { decision, riskEventId: randomUUID() };
    },
    saveBroker: () => Promise.resolve(),
    events: (event) => {
      events.push(event);
      return Promise.resolve();
    },
    latestFlattenRequest: () => Promise.resolve(undefined),
    writeDailyReport: () => Promise.resolve(undefined),
    log: {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  };
  const loop = new TraderLoop(loopDeps);
  return {
    clock,
    quotes,
    broker,
    killSwitch,
    loop,
    order,
    events,
    records,
    bars,
    approvals,
    setCandidates: (list: Candidate[]) => {
      candidates = list;
    },
    providerCalls: () => providerCalls,
    candidateReasons: () =>
      events.filter((e) => e.kind === 'candidate').map((e) => e.reason),
  };
}

/** Starts a world, opens one ETH position through a full tick at t. */
async function withOpenPosition(options: WorldOptions = {}) {
  const w = world(options);
  const t = w.clock.nowMs;
  await w.loop.startup();
  w.setCandidates([candidateAt(t)]);
  w.clock.nowMs = t + 2_000;
  await w.loop.onBarClose(t);
  return { ...w, t };
}

describe('a full tick (candidate -> EV -> Claude -> risk -> paper fill -> exit)', () => {
  it('opens on BUY through the recorded approval, then the stop bar exits', async () => {
    const w = await withOpenPosition();

    expect(w.providerCalls()).toBe(1);
    expect(w.records[0]?.decision).toBe('BUY');
    expect(w.candidateReasons()).toEqual(['opened']);
    const position = w.broker.positionFor(ETH);
    expect(position).toBeDefined();
    // Code geometry and quantity, never Claude's.
    expect(position?.exit.stop.toFixed()).toBe('96');
    expect(position?.exit.tp1.toFixed()).toBe('107');
    expect(w.broker.ledgerStatus().clean).toBe(true);

    // The next bar falls through the stop: exits.ts closes it.
    w.setCandidates([]);
    w.bars.set(ETH, [candle(ETH, w.t + M15, ['100', '100.5', '95', '95.5'])]);
    w.clock.nowMs = w.t + 2 * M15 + 2_000;
    await w.loop.onBarClose(w.t + 2 * M15);

    expect(w.broker.openPositions()).toEqual([]);
    expect(w.broker.snapshot().positions[0]?.closeReason).toBe('stop');
    expect(w.broker.ledgerStatus().clean).toBe(true);
  });

  it('EV unknown: no Claude call and no approval', async () => {
    const w = world();
    await w.loop.startup();
    const t = w.clock.nowMs;
    w.setCandidates([
      {
        ...candidateAt(t),
        marketRegime: { regime: 'WEAK_BULL', reasons: [] },
      },
    ]);
    await w.loop.onBarClose(t);

    expect(w.providerCalls()).toBe(0);
    expect(w.approvals).toEqual([]);
    expect(w.candidateReasons()).toEqual(['ev_unknown:no_bucket']);
  });
});

describe('exits run before entries in every tick', () => {
  it('the held stop closes before the next candidate reaches Claude or risk', async () => {
    const w = await withOpenPosition();
    w.order.length = 0;

    w.bars.set(ETH, [candle(ETH, w.t + M15, ['100', '100.5', '95', '95.5'])]);
    w.setCandidates([candidateAt(w.t + 2 * M15, SOL)]);
    w.clock.nowMs = w.t + 2 * M15 + 2_000;
    await w.loop.onBarClose(w.t + 2 * M15);

    expect(w.order).toEqual([
      'poll',
      `bars:${BTC}`,
      `bars:${ETH}`,
      `claude:${SOL}`,
      `approve:${SOL}`,
    ]);
    // When risk ran, the ETH position was already closed.
    expect(w.approvals.at(-1)).toEqual({ openPositions: 0 });
    expect(w.broker.snapshot().positions[0]?.closeReason).toBe('stop');
  });

  it('a Claude call that never ends does not hold back the position tick', async () => {
    let release: () => void = () => undefined;
    const hung: LoopDeps['guard'] = {
      decide: () =>
        new Promise((resolve, reject) => {
          release = () => reject(new Error('released'));
        }),
      preflightTonight: () => Promise.resolve(undefined),
    };
    const w = await withOpenPosition();
    // Swap in a fresh world with a hung guard and the same open position.
    const h = world({ snapshot: w.broker.snapshot(), guard: hung });
    h.clock.nowMs = w.clock.nowMs;
    await h.loop.startup();
    h.setCandidates([candidateAt(w.t + M15, SOL)]);
    const entries = h.loop.onBarClose(w.t + M15);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The resident stop fills on the position tick while Claude hangs.
    h.quotes.set(ETH, '95.9', '96');
    await h.loop.positionTick();
    expect(h.broker.openPositions()).toEqual([]);

    release();
    await entries;
    expect(h.candidateReasons()).toEqual(['claude_WAIT:guard_error']);
  });
});

describe('a reconciliation failure engages the kill switch', () => {
  it('at startup: kill switch ENGAGED, entries blocked, no Claude call, exits still run', async () => {
    const opened = await withOpenPosition();
    const snapshot = opened.broker.snapshot();
    // The ledger no longer matches the fills.
    const tampered: PaperSnapshot = {
      ...snapshot,
      account: {
        ...snapshot.account,
        cash: snapshot.account.cash.plus(1),
      },
    };
    const w = world({ snapshot: tampered });
    w.clock.nowMs = opened.clock.nowMs;
    await w.loop.startup();

    expect(w.killSwitch.state).toEqual({
      status: 'ENGAGED',
      reason: 'reconciliation_failure',
    });
    expect(w.events).toContainEqual(
      expect.objectContaining({
        kind: 'kill',
        reason: 'reconciliation_failure',
      }),
    );

    // Next tick: a candidate is blocked; the ETH stop bar still exits.
    const t = opened.t + 2 * M15;
    w.bars.set(ETH, [
      candle(ETH, opened.t + M15, ['100', '100.5', '95', '95.5']),
    ]);
    w.setCandidates([candidateAt(t, SOL)]);
    w.clock.nowMs = t + 2_000;
    await w.loop.onBarClose(t);

    expect(w.providerCalls()).toBe(0);
    expect(w.approvals).toEqual([]);
    expect(w.candidateReasons()[0]).toMatch(
      /^blocked:.*reconciliation.*kill_switch_engaged/,
    );
    expect(w.broker.openPositions()).toEqual([]);
  });
});

describe('Claude only inside the D14 window', () => {
  it('outside the window: WAIT outside_window, no provider call, no approval', async () => {
    const w = world({ startMs: OUT_OF_WINDOW_MS });
    await w.loop.startup();
    const t = w.clock.nowMs;
    w.setCandidates([candidateAt(t)]);
    await w.loop.onBarClose(t);

    expect(w.providerCalls()).toBe(0);
    expect(w.approvals).toEqual([]);
    expect(w.records).toHaveLength(1);
    expect(w.records[0]).toMatchObject({
      decision: 'WAIT',
      exitReason: 'outside_window',
    });
    expect(w.candidateReasons()).toEqual(['claude_WAIT:outside_window']);
    expect(w.broker.openPositions()).toEqual([]);
  });

  it('the preflight runs once at window open, never outside it', async () => {
    let preflights = 0;
    const w = world({ startMs: OUT_OF_WINDOW_MS });
    const guard = new DecisionGuard({
      config: testConfig(),
      provider: { name: 'unused', decide: () => Promise.reject(new Error()) },
      preflight: () => {
        preflights += 1;
        return Promise.resolve({ ok: true, cliVersion: '2.1.0' });
      },
      record: () => Promise.resolve(),
      nowMs: w.clock.read,
    });
    const h = world({ startMs: OUT_OF_WINDOW_MS, guard });
    await h.loop.positionTick();
    expect(preflights).toBe(0);

    h.clock.nowMs = IN_WINDOW_MS;
    w.clock.nowMs = IN_WINDOW_MS;
    await h.loop.positionTick();
    await h.loop.positionTick();
    expect(preflights).toBe(1);
    expect(h.events).toContainEqual(
      expect.objectContaining({ kind: 'preflight', reason: 'ok:2.1.0' }),
    );
  });
});

describe('WAIT on any error', () => {
  it('a provider that throws is WAIT provider_error: no approval, the loop goes on', async () => {
    const w = world({
      provider: {
        name: 'broken',
        decide: () => Promise.reject(new Error('boom')),
      },
    });
    await w.loop.startup();
    const t = w.clock.nowMs;
    w.setCandidates([candidateAt(t)]);
    await w.loop.onBarClose(t);

    expect(w.approvals).toEqual([]);
    expect(w.candidateReasons()).toEqual(['claude_WAIT:provider_error']);
    expect(w.broker.openPositions()).toEqual([]);
  });

  it('a REJECT or schema-violating answer opens nothing', async () => {
    const w = world({
      provider: {
        name: 'odd',
        decide: (snapshot) =>
          Promise.resolve({
            outcome: validateDecision(snapshot, {
              ...buyFor(snapshot as EntrySnapshot),
              expected_value: '9',
            }),
            meta: {
              provider: 'odd',
              model: null,
              effort: null,
              promptVersion: null,
              processStarted: true,
              latencyMs: null,
              inputTokens: null,
              outputTokens: null,
              cacheReadTokens: null,
              notionalCostUsd: null,
              output: null,
            },
          }),
      },
    });
    await w.loop.startup();
    const t = w.clock.nowMs;
    w.setCandidates([candidateAt(t)]);
    await w.loop.onBarClose(t);

    expect(w.approvals).toEqual([]);
    expect(w.candidateReasons()).toEqual(['claude_WAIT:schema_violation']);
  });

  it('a failed poll blocks entries for the tick and never throws', async () => {
    const w = world();
    await w.loop.startup();
    const t = w.clock.nowMs;
    w.setCandidates([candidateAt(t)]);
    const loop = new TraderLoop({
      ...(w.loop as unknown as { deps: LoopDeps }).deps,
      poll: () => Promise.reject(new Error('down')),
    });
    await loop.startup();
    await expect(loop.onBarClose(t)).resolves.toBeUndefined();

    expect(w.approvals).toEqual([]);
    expect(w.candidateReasons().at(-1)).toMatch(/^blocked:poll_failed/);
  });
});

describe('the monitor counts a live quote as a fresh price (M6)', () => {
  it('quotes every minute keep a held position open past 10 minutes; none for 10 minutes closes it', async () => {
    const w = await withOpenPosition();
    for (let minute = 1; minute <= 20; minute += 1) {
      w.clock.nowMs += 60_000;
      await w.loop.positionTick();
    }
    expect(w.broker.positionFor(ETH)).toBeDefined();

    // The quote source goes quiet: after 10 minutes the position is stale.
    w.quotes.down = true;
    for (let minute = 1; minute <= 11; minute += 1) {
      w.clock.nowMs += 60_000;
      await w.loop.positionTick();
    }
    // The close itself needs a quote; it comes back and the next tick sells.
    w.quotes.down = false;
    w.clock.nowMs += 60_000;
    await w.loop.positionTick();
    expect(w.broker.positionFor(ETH)).toBeUndefined();
    expect(w.broker.snapshot().positions[0]?.closeReason).toBe(
      'emergency_stale_data',
    );
  });
});
