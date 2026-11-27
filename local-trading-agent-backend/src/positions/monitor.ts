import type { PaperPosition } from '../execution/ledger.js';
import type { PaperBroker, QuoteSource } from '../execution/paper-broker.js';
import { MARKET_REFERENCE_SYMBOL } from '../regime/regime.js';
import { spreadBps } from '../risk/checks.js';
import {
  evaluateExit,
  type ExitDecision,
  type ExitReasonCode,
} from '../risk/engine.js';
import { Decimal } from '../shared/decimal.js';
import type { ExitBar } from './exits.js';

// The S10 position monitor (M4): deterministic exits and the emergency
// rules, with no Claude anywhere. No Nest and no database: the broker,
// quotes and clock come in. It never asks about the kill switch, data
// health, identity or UNKNOWN orders, because exits are always allowed.
//
// - On each closed 15m bar: M3's exits.ts through the broker.
// - Between bars, at the caller's interval: the live bid against the
//   resident stop and targets.
// - Emergency rules: a BTC 15m bar that falls too far closes everything; a
//   spread blowout or stale data on a held asset closes that position.
//   Kill with flatten lives in src/risk/kill-switch.ts.

/**
 * The emergency thresholds. The plan gives no numbers (§5 S10: "beyond
 * threshold"), so they have no defaults: the caller passes them from config a
 * human sets, and the job that wires the monitor (M6) must ask for them.
 */
export interface EmergencyThresholds {
  /** (open - low) / open of one BTC 15m bar, in percent. */
  readonly btcBarDrawdownPct: Decimal;
  /** Held-asset spread, in basis points of the mid. */
  readonly spreadBlowoutBps: Decimal;
  /**
   * Time since the held asset's last fresh price: its last closed bar, or
   * the last OK live quote the monitor read for it (M6: a 15m bar alone is
   * older than a 10-minute threshold for most of every bar).
   */
  readonly staleDataMs: number;
}

export function checkEmergencyThresholds(
  thresholds: EmergencyThresholds,
): EmergencyThresholds {
  if (
    !(thresholds.btcBarDrawdownPct instanceof Decimal) ||
    !thresholds.btcBarDrawdownPct.greaterThan(0) ||
    !(thresholds.spreadBlowoutBps instanceof Decimal) ||
    !thresholds.spreadBlowoutBps.greaterThan(0) ||
    !Number.isSafeInteger(thresholds.staleDataMs) ||
    thresholds.staleDataMs <= 0
  ) {
    throw new RangeError('every emergency threshold is required and > 0');
  }
  return thresholds;
}

/** (open - low) / open x 100: how far one bar fell from its open. */
export function barDrawdownPct(bar: Pick<ExitBar, 'open' | 'low'>): Decimal {
  if (!bar.open.greaterThan(0)) return new Decimal(0);
  return bar.open.minus(bar.low).div(bar.open).times(100);
}

export interface MonitorDeps {
  readonly broker: PaperBroker;
  readonly quotes: QuoteSource;
  readonly thresholds: EmergencyThresholds;
  readonly clock: () => number;
}

export interface ExitAction {
  readonly decision: ExitDecision;
  readonly positionId: string;
  readonly filled: boolean;
}

export interface TickReport {
  readonly actions: readonly ExitAction[];
  /** Positions whose check threw this tick; the others still ran. */
  readonly errors: readonly { positionId: string; error: unknown }[];
}

export class PositionMonitor {
  private readonly lastBarCloseMs = new Map<string, number>();
  /** When the last OK quote for each symbol arrived (the monitor's clock). */
  private readonly lastQuoteMs = new Map<string, number>();
  private readonly thresholds: EmergencyThresholds;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: MonitorDeps) {
    this.thresholds = checkEmergencyThresholds(deps.thresholds);
  }

  /**
   * A closed 15m bar. Held assets run exits.ts; a BTC bar that fell at least
   * `btcBarDrawdownPct` closes every position.
   */
  async onClosedBar(symbol: string, bar: ExitBar): Promise<ExitAction[]> {
    this.lastBarCloseMs.set(symbol, bar.closeMs);
    await this.deps.broker.onBar(symbol, bar);
    if (
      symbol === MARKET_REFERENCE_SYMBOL &&
      barDrawdownPct(bar).greaterThanOrEqualTo(
        this.thresholds.btcBarDrawdownPct,
      )
    ) {
      const actions: ExitAction[] = [];
      for (const position of this.deps.broker.openPositions()) {
        actions.push(
          await this.close(
            position.id,
            position.symbol,
            'emergency_btc_drawdown',
          ),
        );
      }
      return actions;
    }
    return [];
  }

  /**
   * One between-bar check of every open position: stale data, then the
   * live quote for a spread blowout, then the resident stop and targets.
   * Each position is checked on its own: an error on one (a throwing quote,
   * say) is reported and never skips the exits of the others.
   */
  async tick(): Promise<TickReport> {
    const now = this.deps.clock();
    const actions: ExitAction[] = [];
    const errors: { positionId: string; error: unknown }[] = [];
    for (const position of this.deps.broker.openPositions()) {
      try {
        const action = await this.checkPosition(position, now);
        if (action !== undefined) actions.push(action);
      } catch (error) {
        errors.push({ positionId: position.id, error });
      }
    }
    return { actions, errors };
  }

  private async checkPosition(
    position: PaperPosition,
    now: number,
  ): Promise<ExitAction | undefined> {
    const lastData = Math.max(
      this.lastBarCloseMs.get(position.symbol) ?? position.openedAtMs,
      this.lastQuoteMs.get(position.symbol) ?? Number.NEGATIVE_INFINITY,
    );
    if (now - lastData > this.thresholds.staleDataMs) {
      return this.close(position.id, position.symbol, 'emergency_stale_data');
    }
    const quote = await this.deps.quotes.bookTicker(position.symbol);
    if (quote.status !== 'OK') return undefined;
    this.lastQuoteMs.set(position.symbol, now);
    if (
      spreadBps(quote).greaterThanOrEqualTo(this.thresholds.spreadBlowoutBps)
    ) {
      return this.close(position.id, position.symbol, 'emergency_spread');
    }
    await this.deps.broker.onQuote(position.symbol, quote.bid, now);
    return undefined;
  }

  /** Runs `tick` every `intervalMs` until `stop`. Errors go to `onError`. */
  start(intervalMs: number, onError: (error: unknown) => void): void {
    if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) {
      throw new RangeError('intervalMs must be a positive integer');
    }
    this.stop();
    let running = false;
    this.timer = setInterval(() => {
      if (running) return;
      running = true;
      this.tick()
        .then((report) => {
          for (const failure of report.errors) onError(failure.error);
        })
        .catch(onError)
        .finally(() => {
          running = false;
        });
    }, intervalMs);
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  private async close(
    positionId: string,
    symbol: string,
    reason: ExitReasonCode,
  ): Promise<ExitAction> {
    const atMs = this.deps.clock();
    const decision = evaluateExit({ symbol, reason, atMs });
    const order = await this.deps.broker.closePosition(
      positionId,
      reason,
      atMs,
    );
    return { decision, positionId, filled: order?.state === 'FILLED' };
  }
}
