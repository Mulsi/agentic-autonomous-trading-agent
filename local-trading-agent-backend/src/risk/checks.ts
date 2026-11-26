import { blocksEntries, type DatabaseIdentity } from '../db/identity.js';
import type { DataHealth } from '../market-data/poller.js';
import type { SymbolFilters } from '../market-data/rest-payloads.js';
import type { Regime } from '../regime/regime.js';
import { Decimal } from '../shared/decimal.js';
import { evaluateGate, GATE_RULES } from '../signals/gate.js';
import type { Signal } from '../signals/types.js';
import { evFor, type EvResult, type EvStatsRow } from '../stats/ev.js';
import { PAPER_COSTS } from '../stats/fill-model.js';
import {
  ALLOWED_REGIMES,
  type TradeGeometry,
} from '../strategy/trend-continuation.js';
import type { RiskPolicy } from './policy.js';

// The S7 hard checks (M4). Pure (D13): no Nest, no database, no clock. Each
// check returns `{check, value, limit, pass}` with value and limit as text,
// so `risk_events` stores them exactly. Anything missing or unreadable is
// UNKNOWN, and UNKNOWN fails its check. The engine (engine.ts) approves an
// entry only when every check in ENTRY_CHECKS ran and passed.

export const ENTRY_CHECKS = [
  'identity',
  'data_health',
  'candles_verified',
  'market_regime',
  'asset_regime',
  'spread',
  'gate',
  'ev',
  'reward_risk',
  'stop_geometry',
  'per_trade_risk',
  'asset_exposure',
  'total_exposure',
  'max_concurrent_positions',
  'one_position_per_asset',
  'daily_loss',
  'entry_counter',
  'cooldown',
  'no_unknown_orders',
  'reconciliation',
  'kill_switch',
  'exchange_filters',
  'cash',
] as const;

export type CheckName = (typeof ENTRY_CHECKS)[number];

export interface CheckResult {
  readonly check: CheckName;
  readonly value: string;
  readonly limit: string;
  readonly pass: boolean;
}

const UNKNOWN = 'UNKNOWN';
const BPS = new Decimal(10_000);
const HUNDRED = new Decimal(100);
const MINUTE_MS = 60_000;
/** Master §22: the rolling window is 24 hours. */
export const ENTRY_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Whether a stored bar behind an entry signal is verified (S3, S7a). */
export interface CandleVerification {
  readonly timeframe: string;
  readonly openTimeMs: number;
  /** `candles.outlier_checked`; false when the row is missing. */
  readonly outlierChecked: boolean;
  /** A `market_data_quarantine` row exists for the same slot. */
  readonly quarantined: boolean;
  /** The S1a validator listed the bar as `unjudged`. */
  readonly unjudged: boolean;
}

export interface Quote {
  readonly bid: Decimal;
  readonly ask: Decimal;
}

export interface OpenExposure {
  readonly symbol: string;
  /** Quantity times mark, in quote currency. */
  readonly notional: Decimal;
}

export type KillSwitchState =
  | { readonly status: 'OFF' }
  | { readonly status: 'ENGAGED'; readonly reason: string }
  | { readonly status: 'UNKNOWN' };

export interface LedgerStatus {
  readonly clean: boolean;
  readonly problems: readonly string[];
}

export interface AccountState {
  readonly equity: Decimal;
  readonly cash: Decimal;
  /** Equity at 00:00 UTC today (§8: the daily loss resets each UTC day). */
  readonly dayStartEquity: Decimal;
}

/** Everything one entry evaluation reads. Built by code, never by Claude. */
export interface EntryRiskInput {
  readonly nowMs: number;
  readonly symbol: string;
  readonly strategyVersion: string;
  readonly identity: DatabaseIdentity;
  /** The worst M1 data health of the asset and the market reference. */
  readonly dataHealth: DataHealth;
  readonly supportBars: readonly CandleVerification[];
  readonly marketRegime: Regime;
  readonly assetRegime: Regime;
  readonly quote: Quote | undefined;
  /** The candidate's raw signals: the gate runs again on these. */
  readonly signals: readonly Signal[];
  readonly stats: readonly EvStatsRow[];
  readonly geometry: Pick<TradeGeometry, 'stop' | 'tp1' | 'tp2' | 'atr1h'>;
  readonly filters: SymbolFilters | undefined;
  readonly account: AccountState;
  readonly positions: readonly OpenExposure[];
  /** Entries for this asset with entered_at > now - 24h. */
  readonly entriesLast24h: number;
  /** The last stop-out on this asset, if any. */
  readonly lastStopOutMs: number | undefined;
  readonly unknownOrders: number;
  readonly ledger: LedgerStatus;
  readonly killSwitch: KillSwitchState;
}

const result = (
  check: CheckName,
  value: string,
  limit: string,
  pass: boolean,
): CheckResult => ({ check, value, limit, pass });

/** Rounds down to a positive step: lot step for quantity, tick for price. */
export function floorToStep(value: Decimal, step: Decimal): Decimal {
  if (!step.greaterThan(0)) throw new RangeError('step must be > 0');
  return value.div(step).floor().times(step);
}

/**
 * Master §22: entries strictly after `nowMs - 24h` count. An entry exactly
 * 24 hours old has left the window; one 23:59:59.999 old has not. An entry
 * stamped after `nowMs` counts too (no upper bound), so a caller whose clock
 * runs behind can never see fewer entries than were made.
 */
export function countEntriesInWindow(
  enteredAtMs: readonly number[],
  nowMs: number,
): number {
  const from = nowMs - ENTRY_WINDOW_MS;
  return enteredAtMs.filter((at) => at > from).length;
}

/** The prices an entry would use: the expected fill and tick-rounded levels. */
export interface EntryPrices {
  /** Best ask plus paper slippage: the price the market buy expects to pay. */
  readonly entryPrice: Decimal;
  readonly stop: Decimal;
  readonly tp1: Decimal;
  readonly tp2: Decimal;
}

export function entryPrices(
  quote: Quote | undefined,
  geometry: EntryRiskInput['geometry'],
  filters: SymbolFilters | undefined,
  policy: RiskPolicy,
): EntryPrices | undefined {
  if (quote === undefined || filters === undefined) return undefined;
  const slip = policy.execution.paper_slippage_bps.div(BPS);
  return {
    entryPrice: quote.ask.times(slip.plus(1)),
    stop: floorToStep(geometry.stop, filters.tickSize),
    tp1: floorToStep(geometry.tp1, filters.tickSize),
    tp2: floorToStep(geometry.tp2, filters.tickSize),
  };
}

function sumNotional(positions: readonly OpenExposure[], symbol?: string) {
  return positions
    .filter((p) => symbol === undefined || p.symbol === symbol)
    .reduce((sum, p) => sum.plus(p.notional), new Decimal(0));
}

/**
 * Master §20: risk_amount = equity x risk_fraction, raw quantity =
 * risk_amount / (entry - stop), then reduced to fit asset exposure, total
 * exposure, cash (fee included) and the exchange's maxQty, and rounded down
 * to the lot step. Undefined when any input is unknown; never negative.
 */
export function sizeEntry(
  input: EntryRiskInput,
  prices: EntryPrices | undefined,
  policy: RiskPolicy,
): Decimal | undefined {
  const { filters, account } = input;
  if (prices === undefined || filters === undefined) return undefined;
  const distance = prices.entryPrice.minus(prices.stop);
  if (!distance.greaterThan(0) || !account.equity.greaterThan(0)) {
    return undefined;
  }
  const fee = policy.execution.paper_taker_fee_bps.div(BPS);
  const riskAmount = account.equity.times(
    policy.sizing.risk_fraction_per_trade,
  );
  const assetRoom = account.equity
    .times(policy.portfolio.max_asset_exposure_pct)
    .div(HUNDRED)
    .minus(sumNotional(input.positions, input.symbol));
  const totalRoom = account.equity
    .times(policy.portfolio.max_total_exposure_pct)
    .div(HUNDRED)
    .minus(sumNotional(input.positions));
  const quantity = Decimal.min(
    riskAmount.div(distance),
    assetRoom.div(prices.entryPrice),
    totalRoom.div(prices.entryPrice),
    account.cash.div(prices.entryPrice.times(fee.plus(1))),
    filters.maxQty,
  );
  return quantity.greaterThan(0)
    ? floorToStep(quantity, filters.stepSize)
    : new Decimal(0);
}

// --- The checks -----------------------------------------------------------

export function identityCheck(identity: DatabaseIdentity): CheckResult {
  const value =
    identity.status === 'VERIFIED' ? 'VERIFIED' : `UNKNOWN:${identity.reason}`;
  return result('identity', value, 'VERIFIED', !blocksEntries(identity));
}

export function dataHealthCheck(health: DataHealth): CheckResult {
  return result('data_health', health, 'OK', health === 'OK');
}

/**
 * Every bar behind the entry must be stored, outlier-checked, absent from
 * quarantine and judged. No bars at all is UNKNOWN.
 */
export function candlesVerifiedCheck(
  bars: readonly CandleVerification[],
): CheckResult {
  const verified = bars.filter(
    (bar) => bar.outlierChecked && !bar.quarantined && !bar.unjudged,
  ).length;
  return result(
    'candles_verified',
    `${String(verified)}/${String(bars.length)}`,
    'all verified, at least one',
    bars.length > 0 && verified === bars.length,
  );
}

function regimeCheck(
  check: 'market_regime' | 'asset_regime',
  regime: Regime,
): CheckResult {
  return result(
    check,
    regime,
    [...ALLOWED_REGIMES].join('|'),
    regime !== 'UNKNOWN' && ALLOWED_REGIMES.has(regime),
  );
}

export const marketRegimeCheck = (regime: Regime): CheckResult =>
  regimeCheck('market_regime', regime);
export const assetRegimeCheck = (regime: Regime): CheckResult =>
  regimeCheck('asset_regime', regime);

/** (ask - bid) / mid in basis points. */
export function spreadBps(quote: Quote): Decimal {
  const mid = quote.ask.plus(quote.bid).div(2);
  return quote.ask.minus(quote.bid).div(mid).times(BPS);
}

export function spreadCheck(
  quote: Quote | undefined,
  policy: RiskPolicy,
): CheckResult {
  const limit = policy.execution.max_spread_bps;
  if (
    quote === undefined ||
    !quote.bid.greaterThan(0) ||
    quote.ask.lessThan(quote.bid)
  ) {
    return result('spread', UNKNOWN, limit.toFixed(), false);
  }
  const bps = spreadBps(quote);
  return result(
    'spread',
    bps.toFixed(),
    limit.toFixed(),
    bps.lessThanOrEqualTo(limit),
  );
}

/** The D5 gate, run again on the raw signals; no upstream flag is read. */
export function gateCheck(
  signals: readonly Signal[],
  nowMs: number,
): CheckResult {
  const gate = evaluateGate(signals, nowMs);
  return result(
    'gate',
    `${String(gate.counted.length)} signals, ${String(gate.families.length)} families, ${String(gate.groups.length)} groups`,
    `>=${String(GATE_RULES.minSignals)} signals, >=${String(GATE_RULES.minFamilies)} families, >=${String(GATE_RULES.minGroups)} groups, <=${String(GATE_RULES.maxCountedPerFamily)} per family`,
    gate.passed,
  );
}

/** EV from the stats table (M3 evFor). Known and > 0, or it fails. */
export function evCheck(
  input: EntryRiskInput,
  prices: EntryPrices | undefined,
  quantity: Decimal | undefined,
  policy: RiskPolicy,
): { check: CheckResult; ev: EvResult | undefined } {
  // The stats were made with PAPER_COSTS; a policy with other costs makes
  // them describe a different trade.
  if (
    !policy.execution.paper_slippage_bps.eq(PAPER_COSTS.slippageBps) ||
    !policy.execution.paper_taker_fee_bps.eq(PAPER_COSTS.takerFeeBps)
  ) {
    return {
      check: result('ev', 'UNKNOWN:cost_model_mismatch', '> 0 R', false),
      ev: undefined,
    };
  }
  if (prices === undefined) {
    return { check: result('ev', UNKNOWN, '> 0 R', false), ev: undefined };
  }
  const ev = evFor(
    input.stats,
    input.strategyVersion,
    input.marketRegime,
    input.assetRegime,
    {
      entryReference: prices.entryPrice,
      riskPerUnit: prices.entryPrice.minus(prices.stop),
    },
    quantity ?? new Decimal(1),
  );
  if (ev.status === 'UNKNOWN') {
    return {
      check: result('ev', `UNKNOWN:${ev.reason}`, '> 0 R', false),
      ev,
    };
  }
  return {
    check: result(
      'ev',
      `${ev.evR.toFixed()} R`,
      '> 0 R',
      ev.evR.greaterThan(0),
    ),
    ev,
  };
}

/** (TP1 - entry) / (entry - stop) at the expected fill price. */
export function rewardRiskCheck(
  prices: EntryPrices | undefined,
  policy: RiskPolicy,
): CheckResult {
  const limit = policy.entry.min_reward_risk_tp1;
  if (prices === undefined) {
    return result('reward_risk', UNKNOWN, limit.toFixed(), false);
  }
  const risk = prices.entryPrice.minus(prices.stop);
  if (!risk.greaterThan(0)) {
    return result('reward_risk', 'no risk distance', limit.toFixed(), false);
  }
  const rr = prices.tp1.minus(prices.entryPrice).div(risk);
  return result(
    'reward_risk',
    rr.toFixed(),
    limit.toFixed(),
    rr.greaterThanOrEqualTo(limit),
  );
}

/**
 * 0 < stop < entry < TP1 <= TP2, and the stop distance at the expected fill
 * within [stop_atr_min, stop_atr_max] x ATR(1H).
 */
export function stopGeometryCheck(
  prices: EntryPrices | undefined,
  atr: Decimal,
  policy: RiskPolicy,
): CheckResult {
  const { stop_atr_min: min, stop_atr_max: max } = policy.sizing;
  const limit = `0 < stop < entry < tp1 <= tp2; ${min.toFixed()}..${max.toFixed()} ATR`;
  if (prices === undefined || !atr.greaterThan(0)) {
    return result('stop_geometry', UNKNOWN, limit, false);
  }
  const { entryPrice, stop, tp1, tp2 } = prices;
  const ordered =
    stop.greaterThan(0) &&
    entryPrice.greaterThan(stop) &&
    tp1.greaterThan(entryPrice) &&
    tp2.greaterThanOrEqualTo(tp1);
  const atrs = entryPrice.minus(stop).div(atr);
  return result(
    'stop_geometry',
    `${ordered ? 'ordered' : 'not ordered'}; ${atrs.toFixed()} ATR`,
    limit,
    ordered && atrs.greaterThanOrEqualTo(min) && atrs.lessThanOrEqualTo(max),
  );
}

export function perTradeRiskCheck(
  input: EntryRiskInput,
  prices: EntryPrices | undefined,
  quantity: Decimal | undefined,
  policy: RiskPolicy,
): CheckResult {
  const limit = input.account.equity.times(
    policy.sizing.risk_fraction_per_trade,
  );
  if (prices === undefined || quantity === undefined) {
    return result('per_trade_risk', UNKNOWN, limit.toFixed(), false);
  }
  const risk = quantity.times(prices.entryPrice.minus(prices.stop));
  return result(
    'per_trade_risk',
    risk.toFixed(),
    limit.toFixed(),
    risk.greaterThanOrEqualTo(0) && risk.lessThanOrEqualTo(limit),
  );
}

function exposureCheck(
  check: 'asset_exposure' | 'total_exposure',
  input: EntryRiskInput,
  prices: EntryPrices | undefined,
  quantity: Decimal | undefined,
  pct: Decimal,
): CheckResult {
  const limit = input.account.equity.times(pct).div(HUNDRED);
  if (prices === undefined || quantity === undefined) {
    return result(check, UNKNOWN, limit.toFixed(), false);
  }
  const existing = sumNotional(
    input.positions,
    check === 'asset_exposure' ? input.symbol : undefined,
  );
  const after = existing.plus(quantity.times(prices.entryPrice));
  return result(
    check,
    after.toFixed(),
    limit.toFixed(),
    after.lessThanOrEqualTo(limit),
  );
}

export const assetExposureCheck = (
  input: EntryRiskInput,
  prices: EntryPrices | undefined,
  quantity: Decimal | undefined,
  policy: RiskPolicy,
): CheckResult =>
  exposureCheck(
    'asset_exposure',
    input,
    prices,
    quantity,
    policy.portfolio.max_asset_exposure_pct,
  );

export const totalExposureCheck = (
  input: EntryRiskInput,
  prices: EntryPrices | undefined,
  quantity: Decimal | undefined,
  policy: RiskPolicy,
): CheckResult =>
  exposureCheck(
    'total_exposure',
    input,
    prices,
    quantity,
    policy.portfolio.max_total_exposure_pct,
  );

export function maxConcurrentCheck(
  positions: readonly OpenExposure[],
  policy: RiskPolicy,
): CheckResult {
  const max = policy.portfolio.max_concurrent_positions;
  return result(
    'max_concurrent_positions',
    String(positions.length),
    `< ${String(max)}`,
    positions.length < max,
  );
}

/** D8: one position per asset, no pyramiding. */
export function onePositionCheck(input: EntryRiskInput): CheckResult {
  const open = input.positions.filter((p) => p.symbol === input.symbol).length;
  return result('one_position_per_asset', String(open), '0', open === 0);
}

/** Loss since 00:00 UTC as a percentage of that day's starting equity. */
export function dailyLossCheck(
  account: AccountState,
  policy: RiskPolicy,
): CheckResult {
  const limit = policy.portfolio.daily_loss_limit_pct;
  if (!account.dayStartEquity.greaterThan(0)) {
    return result('daily_loss', UNKNOWN, `< ${limit.toFixed()}%`, false);
  }
  const lossPct = account.dayStartEquity
    .minus(account.equity)
    .div(account.dayStartEquity)
    .times(HUNDRED);
  return result(
    'daily_loss',
    `${lossPct.toFixed()}%`,
    `< ${limit.toFixed()}%`,
    lossPct.lessThan(limit),
  );
}

export function entryCounterCheck(
  entriesLast24h: number,
  policy: RiskPolicy,
): CheckResult {
  const max = policy.system.max_entries_per_asset_rolling_24h;
  return result(
    'entry_counter',
    String(entriesLast24h),
    `< ${String(max)}`,
    Number.isSafeInteger(entriesLast24h) &&
      entriesLast24h >= 0 &&
      entriesLast24h < max,
  );
}

export function cooldownCheck(
  lastStopOutMs: number | undefined,
  nowMs: number,
  policy: RiskPolicy,
): CheckResult {
  const minutes = policy.portfolio.cooldown_after_stop_minutes;
  const limit = `>= ${String(minutes)} min since stop-out`;
  if (lastStopOutMs === undefined) {
    return result('cooldown', 'no stop-out', limit, true);
  }
  const elapsed = nowMs - lastStopOutMs;
  return result(
    'cooldown',
    `${String(elapsed / MINUTE_MS)} min`,
    limit,
    elapsed >= minutes * MINUTE_MS,
  );
}

export function unknownOrdersCheck(unknownOrders: number): CheckResult {
  return result(
    'no_unknown_orders',
    String(unknownOrders),
    '0',
    unknownOrders === 0,
  );
}

export function reconciliationCheck(ledger: LedgerStatus): CheckResult {
  return result(
    'reconciliation',
    ledger.clean ? 'clean' : ledger.problems.join('; ') || 'mismatch',
    'clean',
    ledger.clean,
  );
}

export function killSwitchCheck(state: KillSwitchState): CheckResult {
  return result('kill_switch', state.status, 'OFF', state.status === 'OFF');
}

export function exchangeFiltersCheck(
  prices: EntryPrices | undefined,
  quantity: Decimal | undefined,
  filters: SymbolFilters | undefined,
): CheckResult {
  if (filters === undefined || prices === undefined || quantity === undefined) {
    return result(
      'exchange_filters',
      UNKNOWN,
      'minQty, maxQty, minNotional',
      false,
    );
  }
  const notional = quantity.times(prices.entryPrice);
  return result(
    'exchange_filters',
    `qty ${quantity.toFixed()}, notional ${notional.toFixed()}`,
    `qty ${filters.minQty.toFixed()}..${filters.maxQty.toFixed()}, notional >= ${filters.minNotional.toFixed()}`,
    quantity.greaterThan(0) &&
      quantity.greaterThanOrEqualTo(filters.minQty) &&
      quantity.lessThanOrEqualTo(filters.maxQty) &&
      notional.greaterThanOrEqualTo(filters.minNotional),
  );
}

export function cashCheck(
  account: AccountState,
  prices: EntryPrices | undefined,
  quantity: Decimal | undefined,
  policy: RiskPolicy,
): CheckResult {
  if (prices === undefined || quantity === undefined) {
    return result('cash', UNKNOWN, account.cash.toFixed(), false);
  }
  const fee = policy.execution.paper_taker_fee_bps.div(BPS);
  const cost = quantity.times(prices.entryPrice).times(fee.plus(1));
  return result(
    'cash',
    cost.toFixed(),
    account.cash.toFixed(),
    cost.lessThanOrEqualTo(account.cash),
  );
}
