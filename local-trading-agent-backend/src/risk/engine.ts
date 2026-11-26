import type { Decimal } from '../shared/decimal.js';
import type { EvResult } from '../stats/ev.js';
import {
  assetExposureCheck,
  assetRegimeCheck,
  candlesVerifiedCheck,
  cashCheck,
  cooldownCheck,
  dailyLossCheck,
  dataHealthCheck,
  ENTRY_CHECKS,
  entryCounterCheck,
  entryPrices,
  evCheck,
  exchangeFiltersCheck,
  gateCheck,
  identityCheck,
  killSwitchCheck,
  marketRegimeCheck,
  maxConcurrentCheck,
  onePositionCheck,
  perTradeRiskCheck,
  reconciliationCheck,
  rewardRiskCheck,
  sizeEntry,
  spreadCheck,
  stopGeometryCheck,
  totalExposureCheck,
  unknownOrdersCheck,
  type CheckName,
  type CheckResult,
  type EntryRiskInput,
} from './checks.js';
import type { RiskPolicy } from './policy.js';

// The S7 risk engine (M4). Pure (D13). Code disposes: an entry is approved
// only when every hard check ran and passed, and the quantity is the
// engine's (master §20), never anyone else's. Exits skip the entry checks
// entirely and are always approved: no kill switch, UNKNOWN state, stale data
// or Claude outage can hold one back.

/** What an approved entry may do: buy `quantity` and rest these levels. */
export interface EntryPlan {
  readonly quantity: Decimal;
  /** The ask the plan was priced on, and the expected fill after slippage. */
  readonly quoteAsk: Decimal;
  readonly expectedEntryPrice: Decimal;
  readonly stop: Decimal;
  readonly tp1: Decimal;
  readonly tp2: Decimal;
  readonly ev: Extract<EvResult, { status: 'KNOWN' }>;
}

export interface EntryDecision {
  readonly kind: 'entry';
  readonly symbol: string;
  readonly atMs: number;
  readonly approved: boolean;
  readonly checks: readonly CheckResult[];
  readonly failed: readonly CheckName[];
  /** Present only when approved. */
  readonly plan?: EntryPlan;
}

/**
 * An evaluation the approval transaction recorded (src/risk/entry-counter.ts).
 * `riskEventId` is the `risk_events` row; it is undefined when nothing could
 * be written, and such a result never opens a position.
 */
export interface ApprovalResult {
  readonly decision: EntryDecision;
  readonly riskEventId: string | undefined;
  /** The database error behind a rejection, when there was one. */
  readonly error?: unknown;
}

const RISK_EVENT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The entry's client order id, derived from its risk event: `e` plus 23 hex
 * digits (24 characters, so resident and exit ids stay within 36). Throws on
 * anything but a risk_events uuid.
 */
export function entryClientOrderId(riskEventId: string): string {
  if (!RISK_EVENT_ID.test(riskEventId)) {
    throw new RangeError('riskEventId must be a risk_events uuid');
  }
  return `e${riskEventId.replaceAll('-', '').slice(0, 23)}`;
}

export function evaluateEntry(
  input: EntryRiskInput,
  policy: RiskPolicy,
): EntryDecision {
  const prices = entryPrices(
    input.quote,
    input.geometry,
    input.filters,
    policy,
  );
  const quantity = sizeEntry(input, prices, policy);
  const ev = evCheck(input, prices, quantity, policy);

  const checks: CheckResult[] = [
    identityCheck(input.identity),
    dataHealthCheck(input.dataHealth),
    candlesVerifiedCheck(input.supportBars),
    marketRegimeCheck(input.marketRegime),
    assetRegimeCheck(input.assetRegime),
    spreadCheck(input.quote, policy),
    gateCheck(input.signals, input.nowMs),
    ev.check,
    rewardRiskCheck(prices, policy),
    stopGeometryCheck(prices, input.geometry.atr1h, policy),
    perTradeRiskCheck(input, prices, quantity, policy),
    assetExposureCheck(input, prices, quantity, policy),
    totalExposureCheck(input, prices, quantity, policy),
    maxConcurrentCheck(input.positions, policy),
    onePositionCheck(input),
    dailyLossCheck(input.account, policy),
    entryCounterCheck(input.entriesLast24h, policy),
    cooldownCheck(input.lastStopOutMs, input.nowMs, policy),
    unknownOrdersCheck(input.unknownOrders),
    reconciliationCheck(input.ledger),
    killSwitchCheck(input.killSwitch),
    exchangeFiltersCheck(prices, quantity, input.filters),
    cashCheck(input.account, prices, quantity, policy),
  ];

  const failed = checks.filter((c) => !c.pass).map((c) => c.check);
  const ran = new Set(checks.map((c) => c.check));
  const approved =
    failed.length === 0 &&
    ENTRY_CHECKS.every((name) => ran.has(name)) &&
    prices !== undefined &&
    quantity !== undefined &&
    quantity.greaterThan(0) &&
    ev.ev?.status === 'KNOWN';

  const base = {
    kind: 'entry' as const,
    symbol: input.symbol,
    atMs: input.nowMs,
    checks,
    failed,
  };
  if (!approved || input.quote === undefined || ev.ev?.status !== 'KNOWN') {
    return { ...base, approved: false };
  }
  return {
    ...base,
    approved: true,
    plan: {
      quantity,
      quoteAsk: input.quote.ask,
      expectedEntryPrice: prices.entryPrice,
      stop: prices.stop,
      tp1: prices.tp1,
      tp2: prices.tp2,
      ev: ev.ev,
    },
  };
}

export type ExitReasonCode =
  | 'stop'
  | 'trail'
  | 'tp1'
  | 'tp2'
  | 'time_stop'
  | 'emergency_btc_drawdown'
  | 'emergency_spread'
  | 'emergency_stale_data'
  | 'kill_flatten'
  | 'manual';

export interface ExitRequest {
  readonly symbol: string;
  readonly reason: ExitReasonCode;
  readonly atMs: number;
}

export interface ExitDecision {
  readonly kind: 'exit';
  readonly symbol: string;
  readonly reason: ExitReasonCode;
  readonly atMs: number;
  readonly approved: true;
  /** Exits run no entry check (Rule 6). */
  readonly checks: readonly [];
}

/**
 * Exits are asymmetric (Rule 6): always approved, with no entry check. The
 * parameters take no kill switch, identity, data health, regime or Claude
 * state, so none of them can block an exit.
 */
export function evaluateExit(request: ExitRequest): ExitDecision {
  return {
    kind: 'exit',
    symbol: request.symbol,
    reason: request.reason,
    atMs: request.atMs,
    approved: true,
    checks: [],
  };
}
