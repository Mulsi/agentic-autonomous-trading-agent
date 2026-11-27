import type { DecisionGuard } from '../claude/guard.js';
import {
  buildEntrySnapshot,
  type SnapshotStatsRow,
} from '../claude/snapshot.js';
import { windowNightAt, type WeeklyWindow } from '../claude/window.js';
import type { DatabaseIdentity } from '../db/identity.js';
import type { PaperSnapshot } from '../execution/ledger.js';
import type { PaperBroker, QuoteSource } from '../execution/paper-broker.js';
import type { Candle } from '../market-data/normalizer.js';
import {
  worstHealth,
  type DataHealth,
  type PollSummary,
} from '../market-data/poller.js';
import type { SymbolFilters } from '../market-data/rest-payloads.js';
import type { PositionMonitor } from '../positions/monitor.js';
import { MARKET_REFERENCE_SYMBOL } from '../regime/regime.js';
import type {
  CandleVerification,
  EntryRiskInput,
  KillSwitchState,
} from '../risk/checks.js';
import type { ApprovalResult } from '../risk/engine.js';
import type { ApprovalFacts } from '../risk/entry-counter.js';
import { flatten, kill, type KillSwitchStore } from '../risk/kill-switch.js';
import type { RiskPolicy } from '../risk/policy.js';
import { activeSignals } from '../signals/catalogue.js';
import { evFor } from '../stats/ev.js';
import { exitBar } from '../stats/replay.js';
import type {
  Candidate,
  EvaluationResult,
  SymbolCandles,
} from '../strategy/evaluate.js';
import {
  BAR_MS,
  barsToFeed,
  dueDailyReport,
  featuresAt,
  nextBarCloseMs,
  supportSlots,
} from './schedule.js';
import type { EventSink, TraderEvent } from './trader-store.js';

// The `trader run` loop (M6, D11): one process. No Nest and no database
// here: every effect comes in through `LoopDeps`, so the order of steps is
// testable with fakes.
//
// - Each 15m close + closeDelayMs: poll closed bars (M1), bar exits for held
//   assets and the BTC emergency bar, reconcile (a mismatch engages the kill
//   switch), save. Only then entries: evaluateAt (M2), and per candidate, one
//   at a time, EV from the stats (M3), the guard (M5: WAIT outside the D14
//   window, no process), and only on BUY the approval transaction (M4) and
//   the paper broker with that approval unchanged.
// - Every positionTickMs: the monitor tick (exits and emergency rules), a
//   flatten request from `trader kill --flatten`, the nightly preflight at
//   window open, and the daily report at 08:05 Europe/Ljubljana.
// - Exits never wait for Claude: the broker lock is never held across a
//   Claude call, and a running entries phase never delays the next bar's
//   exits. A failed step blocks entries (UNKNOWN) and never stops an exit.
// - Errors are logged by class name only and the loop goes on.

export interface LoopLogger {
  info(fields: Record<string, unknown>): void;
  warn(fields: Record<string, unknown>): void;
  error(fields: Record<string, unknown>): void;
}

export interface LoopDeps {
  readonly clock: () => number;
  readonly policy: RiskPolicy;
  readonly strategyVersion: string;
  readonly identity: DatabaseIdentity;
  readonly symbols: readonly string[];
  readonly closeDelayMs: number;
  readonly positionTickMs: number;
  readonly claudeWindow: WeeklyWindow;
  /** M1: one poll of closed bars for every symbol. */
  readonly poll: () => Promise<PollSummary>;
  /** Stored closed candles for evaluateAt. */
  readonly loadCandles: (
    symbols: readonly string[],
  ) => Promise<ReadonlyMap<string, SymbolCandles>>;
  /** The newest few stored 15m candles of a symbol, ascending. */
  readonly recentBars15m: (symbol: string) => Promise<readonly Candle[]>;
  /** M2 evaluateAt. */
  readonly evaluate: (
    t: number,
    candles: ReadonlyMap<string, SymbolCandles>,
  ) => EvaluationResult;
  /** The live strategy version's stats rows (M3). */
  readonly loadStats: () => Promise<readonly SnapshotStatsRow[]>;
  readonly quotes: QuoteSource;
  readonly filters: (symbol: string) => Promise<SymbolFilters | undefined>;
  readonly supportBars: (
    symbol: string,
    wanted: readonly { timeframe: string; openTimeMs: number }[],
  ) => Promise<CandleVerification[]>;
  readonly entriesLast24h: (symbol: string, nowMs: number) => Promise<number>;
  readonly broker: PaperBroker;
  readonly monitor: PositionMonitor;
  readonly killSwitch: KillSwitchStore;
  readonly guard: Pick<DecisionGuard, 'decide' | 'preflightTonight'>;
  /** M4 approveEntry, bound to the database and the policy. */
  readonly approve: (
    input: Omit<EntryRiskInput, ApprovalFacts>,
  ) => Promise<ApprovalResult>;
  readonly saveBroker: (snapshot: PaperSnapshot) => Promise<void>;
  readonly events: EventSink;
  readonly latestFlattenRequest: (
    afterMs: number,
  ) => Promise<number | undefined>;
  /** Writes the report for a UTC date unless it exists; the path, if written. */
  readonly writeDailyReport: (date: string) => Promise<string | undefined>;
  readonly log: LoopLogger;
}

/** The error's class name only: a message could quote anything. */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** Runs async sections one after another. */
class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(section: () => Promise<T>): Promise<T> {
    const result = this.tail.then(section, section);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

interface TickState {
  readonly health: ReadonlyMap<string, DataHealth>;
  readonly pollOk: boolean;
  readonly ledgerClean: boolean;
}

export class TraderLoop {
  /** Identity problem at startup: blocks entries until a restart. */
  private identityPause: string | undefined;
  /** No stats, or unreadable: blocks entries; retried each tick. */
  private statsPause: string | undefined;
  private stats: readonly SnapshotStatsRow[] = [];
  private readonly lastFedOpenMs = new Map<string, number>();
  private readonly brokerLock = new Mutex();
  private entriesRunning = false;
  private positionRunning = false;
  private persistOk = true;
  private flattenHandledMs = 0;
  private preflightNight: string | undefined;
  private reportLocalDate: string | undefined;
  private barTimer: ReturnType<typeof setTimeout> | undefined;
  private positionTimer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void>[] = [];

  constructor(private readonly deps: LoopDeps) {}

  // --- Startup ---------------------------------------------------------------

  /** Identity, stats and reconcile. A failure pauses entries; exits go on. */
  async startup(): Promise<void> {
    const now = this.deps.clock();
    this.flattenHandledMs = now;
    const { identity } = this.deps;
    if (identity.status !== 'VERIFIED') {
      this.identityPause = `identity_${identity.reason}`;
    }
    await this.reloadStats();
    await this.brokerLock.run(async () => {
      await this.reconcile(now);
      await this.save();
    });
    for (const reason of this.pauseReasons()) {
      this.deps.log.warn({ msg: 'Entries paused', reason });
      await this.note({ atMs: now, kind: 'paused', reason });
    }
    await this.note({
      atMs: now,
      kind: 'startup',
      reason:
        this.pauseReasons().length === 0
          ? `ok:${this.deps.strategyVersion}`
          : `paused:${this.pauseReasons().join(',')}`,
    });
  }

  private async reloadStats(): Promise<void> {
    try {
      this.stats = await this.deps.loadStats();
      this.statsPause = this.stats.length === 0 ? 'no_stats' : undefined;
    } catch (error) {
      this.stats = [];
      this.statsPause = `stats_unavailable:${errorName(error)}`;
    }
  }

  /** Why entries are paused since startup; empty when they are not. */
  pauseReasons(): string[] {
    return [this.identityPause, this.statsPause].filter(
      (reason): reason is string => reason !== undefined,
    );
  }

  // --- Scheduling ------------------------------------------------------------

  start(): void {
    this.scheduleBar();
    this.positionTimer = setInterval(() => {
      this.track(this.positionTick());
    }, this.deps.positionTickMs);
  }

  /** Stops the timers and waits for running steps, up to `graceMs`. */
  async stop(graceMs: number): Promise<void> {
    if (this.barTimer !== undefined) clearTimeout(this.barTimer);
    if (this.positionTimer !== undefined) clearInterval(this.positionTimer);
    this.barTimer = undefined;
    this.positionTimer = undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(this.running),
      new Promise((resolve) => {
        timer = setTimeout(resolve, graceMs);
      }),
    ]);
    clearTimeout(timer);
    await this.brokerLock.run(() => this.save());
    await this.note({ atMs: this.deps.clock(), kind: 'stopped', reason: 'ok' });
  }

  private scheduleBar(): void {
    const now = this.deps.clock();
    const close = nextBarCloseMs(now, this.deps.closeDelayMs);
    const delay = Math.max(0, close + this.deps.closeDelayMs - now);
    this.barTimer = setTimeout(() => {
      this.scheduleBar();
      this.track(this.onBarClose(close));
    }, delay);
  }

  private track(step: Promise<void>): void {
    const tracked = step.catch((error: unknown) => {
      this.deps.log.error({ msg: 'Loop step failed', error: errorName(error) });
    });
    this.running.push(tracked);
    void tracked.finally(() => {
      this.running = this.running.filter((step) => step !== tracked);
    });
  }

  // --- The 15m tick ----------------------------------------------------------

  /** One 15m close: exits first, then entries. Never throws. */
  async onBarClose(t: number): Promise<void> {
    const tick = await this.exitsPhase(t);
    if (this.entriesRunning) {
      await this.note({
        atMs: this.deps.clock(),
        kind: 'tick',
        reason: 'entries_skipped:previous_entries_running',
      });
      return;
    }
    this.entriesRunning = true;
    try {
      await this.entriesPhase(t, tick);
    } catch (error) {
      await this.fail('entries', error);
    } finally {
      this.entriesRunning = false;
    }
  }

  private async exitsPhase(t: number): Promise<TickState> {
    let summary: PollSummary | undefined;
    try {
      summary = await this.deps.poll();
    } catch (error) {
      await this.fail('poll', error);
    }
    const health = new Map<string, DataHealth>();
    for (const report of summary?.symbols ?? []) {
      health.set(report.symbol, report.health);
      if (report.health !== 'OK') {
        const causes = [
          ...new Set(report.intervals.flatMap((i) => i.causes)),
        ].join(',');
        await this.note({
          atMs: this.deps.clock(),
          kind: 'data_health',
          symbol: report.symbol,
          reason: `${report.health}:${causes}`,
        });
      }
    }

    let ledgerClean = false;
    await this.brokerLock.run(async () => {
      await this.barExits(t);
      ledgerClean = await this.reconcile(this.deps.clock());
      await this.save();
    });
    return { health, pollOk: summary !== undefined, ledgerClean };
  }

  /** exits.ts on each new closed bar of a held asset, BTC always first. */
  private async barExits(t: number): Promise<void> {
    const held = this.deps.broker.openPositions().map((p) => p.symbol);
    const symbols = [
      MARKET_REFERENCE_SYMBOL,
      ...new Set(held.filter((s) => s !== MARKET_REFERENCE_SYMBOL)),
    ];
    for (const symbol of symbols) {
      try {
        const bars = barsToFeed(
          await this.deps.recentBars15m(symbol),
          t,
          this.lastFedOpenMs.get(symbol),
        );
        for (const bar of bars) {
          const actions = await this.deps.monitor.onClosedBar(
            symbol,
            exitBar(bar),
          );
          this.lastFedOpenMs.set(symbol, bar.openTimeMs);
          for (const action of actions) this.logExit(action);
        }
      } catch (error) {
        await this.fail(`bar_exits:${symbol}`, error);
      }
    }
  }

  /**
   * Master §30 reconcile. A ledger mismatch engages the kill switch when the
   * policy says so (it always does: the key is a literal true) and blocks
   * entries; exits go on.
   */
  private async reconcile(nowMs: number): Promise<boolean> {
    let clean: boolean;
    let problems: readonly string[] = [];
    try {
      const report = this.deps.broker.reconcile();
      clean = report.ledger.clean;
      problems = report.ledger.problems;
    } catch (error) {
      await this.fail('reconcile', error);
      clean = false;
    }
    if (clean) return true;
    this.deps.log.error({ msg: 'Reconciliation failed', problems });
    if (this.deps.policy.safety.kill_on_reconciliation_failure) {
      try {
        const state = await this.deps.killSwitch.read();
        if (state.status !== 'ENGAGED') {
          await kill(this.deps.killSwitch, 'reconciliation_failure', nowMs);
          await this.note({
            atMs: nowMs,
            kind: 'kill',
            reason: 'reconciliation_failure',
          });
        }
      } catch (error) {
        await this.fail('kill', error);
      }
    }
    return false;
  }

  private async entriesPhase(t: number, tick: TickState): Promise<void> {
    if (this.statsPause !== undefined) await this.reloadStats();
    const blocks = this.pauseReasons();
    if (!tick.pollOk) blocks.push('poll_failed');
    if (!tick.ledgerClean) blocks.push('reconciliation');
    if (!this.persistOk) blocks.push('persist_failed');
    if (this.deps.broker.entriesPaused()) blocks.push('broker_paused');
    const killState = await this.deps.killSwitch.read();
    if (killState.status !== 'OFF') {
      blocks.push(`kill_switch_${killState.status.toLowerCase()}`);
    }

    let candles: ReadonlyMap<string, SymbolCandles>;
    let evaluation: EvaluationResult;
    try {
      candles = await this.deps.loadCandles(this.deps.symbols);
      evaluation = this.deps.evaluate(t, candles);
    } catch (error) {
      await this.fail('evaluate', error);
      return;
    }
    await this.note({
      atMs: this.deps.clock(),
      kind: 'tick',
      reason:
        blocks.length === 0
          ? `ok:candidates=${String(evaluation.candidates.length)}`
          : `entries_blocked:${blocks.join(',')}:candidates=${String(evaluation.candidates.length)}`,
    });

    let stopped: string | undefined =
      blocks.length === 0 ? undefined : `blocked:${blocks.join(',')}`;
    // One candidate at a time, never concurrently (M4 review).
    for (const candidate of evaluation.candidates) {
      if (stopped === undefined && this.deps.clock() >= t + BAR_MS) {
        stopped = 'stale_tick';
      }
      let reason: string;
      if (stopped !== undefined) {
        reason = stopped;
      } else {
        try {
          reason = await this.considerCandidate(
            t,
            candidate,
            evaluation,
            tick,
            candles,
            killState,
          );
        } catch (error) {
          // A failed step is UNKNOWN: no more entries this tick.
          reason = `error:${errorName(error)}`;
          stopped = 'after_error';
          await this.fail(`candidate:${candidate.symbol}`, error);
        }
      }
      await this.note({
        atMs: this.deps.clock(),
        kind: 'candidate',
        symbol: candidate.symbol,
        reason,
      });
    }
  }

  /** One candidate: EV, the guard, and only on BUY the risk engine. */
  private async considerCandidate(
    t: number,
    candidate: Candidate,
    evaluation: EvaluationResult,
    tick: TickState,
    candles: ReadonlyMap<string, SymbolCandles>,
    killSwitch: KillSwitchState,
  ): Promise<string> {
    const { deps } = this;
    const { broker } = deps;
    const symbol = candidate.symbol;
    const assetHealth = tick.health.get(symbol) ?? 'UNKNOWN';
    const referenceHealth =
      tick.health.get(MARKET_REFERENCE_SYMBOL) ?? 'UNKNOWN';
    const dataHealth = worstHealth([assetHealth, referenceHealth]);
    if (dataHealth !== 'OK') return `data_${dataHealth}`;
    if (broker.positionFor(symbol) !== undefined) return 'position_open';

    // EV from code, from the stats table. Unknown or not positive: no call.
    const ev = evFor(
      this.stats,
      deps.strategyVersion,
      candidate.marketRegime.regime,
      candidate.assetRegime.regime,
      candidate.geometry,
    );
    if (ev.status !== 'KNOWN') return `ev_unknown:${ev.reason}`;
    if (!ev.evR.greaterThan(0)) return 'ev_not_positive';

    const now = deps.clock();
    const snapshot = buildEntrySnapshot({
      nowMs: now,
      candidate,
      features: featuresAt(candles.get(symbol), t),
      breadth: evaluation.breadth,
      stats: this.stats,
      health: {
        asset: assetHealth,
        marketReference: referenceHealth,
        identity: deps.identity.status,
        ledgerClean: broker.ledgerStatus().clean,
        unknownOrders: broker.unknownOrderCount(),
      },
      portfolio: {
        account: broker.accountState(now),
        positions: broker.exposures(),
        entriesLast24h: await deps.entriesLast24h(symbol, now),
        killSwitch,
      },
    });

    // The guard decides WAIT outside the window without starting anything.
    // Every failure is WAIT.
    let outcome;
    try {
      outcome = (await deps.guard.decide(snapshot)).outcome;
    } catch (error) {
      deps.log.error({ msg: 'Guard failed', error: errorName(error) });
      return 'claude_WAIT:guard_error';
    }
    if (outcome.status === 'wait') return `claude_WAIT:${outcome.reason}`;
    if (outcome.kind !== 'entry') return 'claude_WAIT:wrong_kind';
    if (outcome.decision.decision !== 'BUY') {
      return `claude_${outcome.decision.decision}`;
    }

    // Claude proposed. Code disposes: code geometry, code EV, code quantity.
    return this.brokerLock.run(async () => {
      const nowMs = deps.clock();
      const quote = await deps.quotes.bookTicker(symbol);
      const filters = await deps.filters(symbol);
      const approval = await deps.approve({
        nowMs,
        symbol,
        strategyVersion: deps.strategyVersion,
        dataHealth,
        supportBars: await deps.supportBars(symbol, supportSlots(t)),
        marketRegime: candidate.marketRegime.regime,
        assetRegime: candidate.assetRegime.regime,
        quote:
          quote.status === 'OK'
            ? { bid: quote.bid, ask: quote.ask }
            : undefined,
        signals: activeSignals(candidate.signals),
        stats: this.stats,
        geometry: candidate.geometry,
        filters,
        account: broker.accountState(nowMs),
        positions: broker.exposures(),
        lastStopOutMs: broker.lastStopOutMs(symbol),
        unknownOrders: broker.unknownOrderCount(),
        ledger: broker.ledgerStatus(),
      });
      if (!approval.decision.approved) {
        return `risk_rejected:${approval.decision.failed.join(',')}`;
      }
      if (approval.riskEventId === undefined || filters === undefined) {
        return 'risk_unrecorded';
      }
      // The approval goes to the broker unchanged.
      const order = await broker.openPosition({
        approval,
        geometry: {
          atr1h: candidate.geometry.atr1h,
          trailAfterTp1AtrMultiple: candidate.geometry.trailAfterTp1AtrMultiple,
          timeStopMs: candidate.geometry.timeStopMs,
        },
        stepSize: filters.stepSize,
      });
      await this.save();
      this.deps.log.info({
        msg: 'Entry',
        symbol,
        state: order.state,
        reason: order.reason ?? null,
      });
      return order.state === 'POSITION_ACTIVE'
        ? 'opened'
        : `open_${order.state}:${order.reason ?? 'none'}`;
    });
  }

  // --- The position tick -----------------------------------------------------

  /** Exits and emergency rules, a flatten request, then the nightly jobs. */
  async positionTick(): Promise<void> {
    if (this.positionRunning) return;
    this.positionRunning = true;
    try {
      await this.brokerLock.run(async () => {
        try {
          const report = await this.deps.monitor.tick();
          for (const action of report.actions) this.logExit(action);
          for (const failure of report.errors) {
            await this.fail('position_tick', failure.error);
          }
        } catch (error) {
          await this.fail('position_tick', error);
        }
        await this.flattenIfRequested();
        await this.save();
      });
      await this.nightly(this.deps.clock());
    } finally {
      this.positionRunning = false;
    }
  }

  private async flattenIfRequested(): Promise<void> {
    let requested: number | undefined;
    try {
      requested = await this.deps.latestFlattenRequest(this.flattenHandledMs);
    } catch (error) {
      await this.fail('flatten_request', error);
      return;
    }
    if (requested === undefined) return;
    this.flattenHandledMs = requested;
    const now = this.deps.clock();
    const report = await flatten(
      this.deps.killSwitch,
      this.deps.broker,
      'kill_flatten',
      now,
    );
    const filled = report.closed.filter((o) => o?.state === 'FILLED').length;
    await this.note({
      atMs: now,
      kind: 'flatten_done',
      reason: `closed=${String(filled)}/${String(report.closed.length)}:kill=${String(report.killEngaged)}`,
    });
  }

  private async nightly(now: number): Promise<void> {
    const night = windowNightAt(now, this.deps.claudeWindow);
    if (night !== undefined && night !== this.preflightNight) {
      this.preflightNight = night;
      try {
        const run = await this.deps.guard.preflightTonight();
        if (run !== undefined) {
          const { result } = run;
          await this.note({
            atMs: now,
            kind: 'preflight',
            reason: result.ok
              ? `ok:${result.cliVersion}`
              : `failed:${result.reason}`,
          });
        }
      } catch (error) {
        await this.fail('preflight', error);
      }
    }

    const due = dueDailyReport(now);
    if (due !== undefined && due.localDate !== this.reportLocalDate) {
      this.reportLocalDate = due.localDate;
      try {
        const path = await this.deps.writeDailyReport(due.reportDate);
        if (path !== undefined) {
          await this.note({
            atMs: now,
            kind: 'report',
            reason: due.reportDate,
          });
        }
      } catch (error) {
        await this.fail('report', error);
      }
    }
  }

  // --- Helpers ---------------------------------------------------------------

  private logExit(action: {
    positionId: string;
    filled: boolean;
    decision: { reason: string; symbol: string };
  }): void {
    this.deps.log.info({
      msg: 'Exit',
      symbol: action.decision.symbol,
      reason: action.decision.reason,
      filled: action.filled,
    });
  }

  /** Saves the broker. A failed save blocks entries until one succeeds. */
  private async save(): Promise<void> {
    try {
      await this.deps.saveBroker(this.deps.broker.snapshot());
      this.persistOk = true;
    } catch (error) {
      this.persistOk = false;
      this.deps.log.error({ msg: 'Save failed', error: errorName(error) });
    }
  }

  private async fail(step: string, error: unknown): Promise<void> {
    this.deps.log.error({ msg: 'Step failed', step, error: errorName(error) });
    await this.note({
      atMs: this.deps.clock(),
      kind: 'error',
      reason: `${step}:${errorName(error)}`,
    });
  }

  /** Records an event; a failed write is logged and never stops the loop. */
  private async note(event: TraderEvent): Promise<void> {
    try {
      await this.deps.events(event);
    } catch (error) {
      this.deps.log.warn({
        msg: 'Event not recorded',
        kind: event.kind,
        error: errorName(error),
      });
    }
  }
}
