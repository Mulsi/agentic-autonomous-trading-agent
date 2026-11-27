import { hash } from 'node:crypto';
import type { DatabaseIdentity } from '../db/identity.js';
import type { PaperPosition } from '../execution/ledger.js';
import type { TimeframeFeatures } from '../features/timeframe.js';
import type { DataHealth } from '../market-data/poller.js';
import type { RegimeResult } from '../regime/regime.js';
import type {
  AccountState,
  KillSwitchState,
  OpenExposure,
} from '../risk/checks.js';
import type { Decimal } from '../shared/decimal.js';
import { evFor, type EvStatsRow } from '../stats/ev.js';
import type { Candidate } from '../strategy/evaluate.js';

// The S9 snapshot builder (M5). Pure (D13): no clock, no I/O. One compact,
// versioned JSON per candidate or position, with the §9 sections. Code builds
// every value here; nothing comes from Claude. No raw candles: each timeframe
// is summarized to its latest closed values. Money is a decimal string.
// Derivatives are marked unavailable in slice 1 (S1b2/S1c2 are deferred).

export const SNAPSHOT_VERSION = 'snapshot.v1';

/** The entries-per-asset ceiling (master §22), shown read-only. */
const ENTRY_LIMIT_24H = 48;

type Json =
  | string
  | number
  | boolean
  | null
  | readonly Json[]
  | { readonly [key: string]: Json };

export type SnapshotTimeframe = '15m' | '1h' | '4h';

export interface SnapshotHealth {
  readonly asset: DataHealth;
  readonly marketReference: DataHealth;
  readonly identity: DatabaseIdentity['status'];
  readonly ledgerClean: boolean;
  readonly unknownOrders: number;
}

export interface SnapshotPortfolio {
  readonly account: AccountState;
  readonly positions: readonly OpenExposure[];
  /** Entries for this asset in the rolling 24h (the 48-counter). */
  readonly entriesLast24h: number;
  readonly killSwitch: KillSwitchState;
}

/** A strategy_stats row with the fields the snapshot shows. */
export interface SnapshotStatsRow extends EvStatsRow {
  readonly winRate: Decimal;
  readonly avgWinR: Decimal | undefined;
  readonly avgLossR: Decimal | undefined;
}

export interface EntrySnapshotInput {
  readonly nowMs: number;
  readonly candidate: Candidate;
  readonly features: Partial<Record<SnapshotTimeframe, TimeframeFeatures>>;
  /** Fraction of fresh symbols above 1H EMA50; undefined when unknown. */
  readonly breadth: number | undefined;
  readonly stats: readonly SnapshotStatsRow[];
  readonly health: SnapshotHealth;
  readonly portfolio: SnapshotPortfolio;
}

export interface EarlierReassessment {
  readonly atMs: number;
  readonly decision: string;
  readonly reason: string;
}

export interface PositionSnapshotInput {
  readonly nowMs: number;
  readonly position: PaperPosition;
  readonly mark: Decimal | undefined;
  readonly marketRegime: RegimeResult;
  readonly assetRegime: RegimeResult;
  readonly features: Partial<Record<SnapshotTimeframe, TimeframeFeatures>>;
  readonly breadth: number | undefined;
  /** HEALTHY, WARNING, BAD or CRITICAL, from code (S10). */
  readonly thesisHealth: string;
  readonly earlier: readonly EarlierReassessment[];
  readonly health: SnapshotHealth;
  readonly portfolio: SnapshotPortfolio;
}

interface SnapshotBase {
  readonly snapshot_version: typeof SNAPSHOT_VERSION;
  readonly symbol: string;
  readonly as_of: string;
  readonly as_of_ms: number;
  readonly data_health: Json;
  readonly market_state: Json;
  readonly derivatives: Json;
  readonly regime: Json;
  readonly portfolio: Json;
}

export interface EntrySnapshot extends SnapshotBase {
  readonly kind: 'entry';
  readonly strategy: { readonly name: string; readonly version: string };
  readonly signals: {
    readonly matrix: Json;
    readonly gate: {
      readonly passed: boolean;
      readonly counted: readonly string[];
    } & {
      readonly [key: string]: Json;
    };
    readonly vetoes: Json;
  };
  readonly strategy_stats: Json;
  readonly geometry: Json;
}

export interface PositionSnapshot extends SnapshotBase {
  readonly kind: 'reassess';
  readonly position: Json;
}

export type Snapshot = EntrySnapshot | PositionSnapshot;

const finite = (value: number | undefined): number | null =>
  value !== undefined && Number.isFinite(value) ? value : null;

const lastOf = (series: readonly number[]): number | null =>
  finite(series[series.length - 1]);

/** The latest closed values of one timeframe; no candles. */
export function summarizeTimeframe(f: TimeframeFeatures): Json {
  const lastSwing = (kind: 'high' | 'low'): number | null => {
    for (let i = f.swings.length - 1; i >= 0; i -= 1) {
      const swing = f.swings[i];
      if (swing !== undefined && swing.kind === kind)
        return finite(swing.price);
    }
    return null;
  };
  const lastBar = f.bars[f.bars.length - 1];
  return {
    bars_used: f.bars.length,
    last_close_ms: lastBar === undefined ? null : lastBar.closeMs,
    close: lastOf(f.close),
    ema_fast: lastOf(f.emaFast),
    ema_mid: lastOf(f.emaMid),
    ema_slow: lastOf(f.emaSlow),
    atr: lastOf(f.atr),
    rsi: lastOf(f.rsi),
    macd_histogram: lastOf(f.macd.histogram),
    bb_width: lastOf(f.bbWidth),
    rvol: lastOf(f.rvol),
    session_vwap: lastOf(f.vwap),
    roc: lastOf(f.roc),
    realized_vol: lastOf(f.realizedVol),
    last_swing_high: lastSwing('high'),
    last_swing_low: lastSwing('low'),
  };
}

function marketState(
  features: Partial<Record<SnapshotTimeframe, TimeframeFeatures>>,
): Json {
  const out: Record<string, Json> = {};
  for (const tf of ['15m', '1h', '4h'] as const) {
    const f = features[tf];
    out[tf] = f === undefined ? null : summarizeTimeframe(f);
  }
  return out;
}

function healthJson(h: SnapshotHealth): Json {
  return {
    asset: h.asset,
    market_reference: h.marketReference,
    identity: h.identity,
    ledger_clean: h.ledgerClean,
    unknown_orders: h.unknownOrders,
  };
}

function regimeJson(
  market: RegimeResult,
  asset: RegimeResult,
  breadth: number | undefined,
): Json {
  return {
    market: { regime: market.regime, reasons: [...market.reasons] },
    asset: { regime: asset.regime, reasons: [...asset.reasons] },
    breadth: finite(breadth),
  };
}

function portfolioJson(p: SnapshotPortfolio): Json {
  const exposure = p.positions.reduce(
    (sum, position) => sum.plus(position.notional),
    p.account.equity.minus(p.account.equity),
  );
  return {
    equity: p.account.equity.toFixed(),
    cash: p.account.cash.toFixed(),
    day_start_equity: p.account.dayStartEquity.toFixed(),
    daily_pnl: p.account.equity.minus(p.account.dayStartEquity).toFixed(),
    total_exposure: exposure.toFixed(),
    open_positions: p.positions.map((position) => ({
      symbol: position.symbol,
      notional: position.notional.toFixed(),
    })),
    entries_last_24h_this_asset: p.entriesLast24h,
    entries_limit_24h: ENTRY_LIMIT_24H,
    kill_switch: p.killSwitch.status,
  };
}

const DERIVATIVES_UNAVAILABLE: Json = {
  available: false,
  reason: 'not_in_slice_1_data',
};

const iso = (ms: number): string => new Date(ms).toISOString();

export function buildEntrySnapshot(input: EntrySnapshotInput): EntrySnapshot {
  const c = input.candidate;
  const g = c.geometry;
  const ev = evFor(
    input.stats,
    c.strategyVersion,
    c.marketRegime.regime,
    c.assetRegime.regime,
    g,
  );
  const bucket = input.stats.find(
    (r) =>
      r.strategyVersion === c.strategyVersion &&
      r.split === 'train' &&
      r.windowFilter === 'd14' &&
      r.marketRegime === c.marketRegime.regime &&
      r.assetRegime === c.assetRegime.regime,
  );
  const known = ev.status === 'KNOWN';
  const rr = g.riskPerUnit.greaterThan(0)
    ? g.tp1.minus(g.entryReference).div(g.riskPerUnit).toFixed(4)
    : null;

  return {
    snapshot_version: SNAPSHOT_VERSION,
    kind: 'entry',
    symbol: c.symbol,
    as_of: iso(input.nowMs),
    as_of_ms: input.nowMs,
    data_health: healthJson(input.health),
    market_state: marketState(input.features),
    signals: {
      matrix: c.signals.map((s) => ({
        name: s.name,
        family: s.family,
        group: s.group,
        timeframe: s.timeframe,
        status: s.status,
        strength: finite(s.signal?.strength),
        as_of: s.signal === undefined ? null : iso(s.signal.asOfMs),
        valid_until: s.signal === undefined ? null : iso(s.signal.validUntilMs),
        reason: s.reason ?? null,
      })),
      gate: {
        passed: c.gate.passed,
        counted: c.gate.counted.map((s) => s.name),
        capped: c.gate.capped.map((s) => s.name),
        families: [...c.gate.families],
        groups: [...c.gate.groups],
        failures: [...c.gate.failures],
      },
      vetoes: c.vetoes.map((v) => ({
        name: v.name,
        status: v.status,
        reason: v.reason ?? null,
      })),
    },
    derivatives: DERIVATIVES_UNAVAILABLE,
    regime: regimeJson(c.marketRegime, c.assetRegime, input.breadth),
    strategy: { name: c.strategy, version: c.strategyVersion },
    geometry: {
      entry_reference: g.entryReference.toFixed(),
      swing_low: g.swingLow.toFixed(),
      atr_1h: g.atr1h.toFixed(),
      stop: g.stop.toFixed(),
      stop_bound: g.stopBound,
      risk_per_unit: g.riskPerUnit.toFixed(),
      tp1: g.tp1.toFixed(),
      tp2: g.tp2.toFixed(),
    },
    // Filled by code from the stats table (master rule 13), never by Claude.
    strategy_stats: {
      provisional: true,
      bucket:
        bucket === undefined
          ? null
          : {
              market_regime: bucket.marketRegime,
              asset_regime: bucket.assetRegime,
              n: bucket.n,
              win_rate: bucket.winRate.toFixed(),
              avg_win_r: bucket.avgWinR?.toFixed() ?? null,
              avg_loss_r: bucket.avgLossR?.toFixed() ?? null,
              expectancy_r: bucket.expectancyR.toFixed(),
              cost_model_version: bucket.costModelVersion,
            },
      ev_status: ev.status,
      ev_unknown_reason: known ? null : ev.reason,
      ev_source: known ? ev.source : null,
      expected_probability: known && bucket ? bucket.winRate.toFixed() : null,
      expected_rr: rr,
      expected_value_r: known ? ev.evR.toFixed() : null,
    },
    portfolio: portfolioJson(input.portfolio),
  };
}

export function buildPositionSnapshot(
  input: PositionSnapshotInput,
): PositionSnapshot {
  const p = input.position;
  const e = p.exit;
  return {
    snapshot_version: SNAPSHOT_VERSION,
    kind: 'reassess',
    symbol: p.symbol,
    as_of: iso(input.nowMs),
    as_of_ms: input.nowMs,
    data_health: healthJson(input.health),
    market_state: marketState(input.features),
    derivatives: DERIVATIVES_UNAVAILABLE,
    regime: regimeJson(input.marketRegime, input.assetRegime, input.breadth),
    portfolio: portfolioJson(input.portfolio),
    position: {
      id: p.id,
      status: p.status,
      quantity: p.quantity.toFixed(),
      initial_quantity: p.initialQuantity.toFixed(),
      cost_per_unit: p.costPerUnit.toFixed(),
      mark: input.mark?.toFixed() ?? null,
      opened_at: iso(p.openedAtMs),
      entry_price: e.entryPrice.toFixed(),
      initial_stop: e.initialStop.toFixed(),
      stop: e.stop.toFixed(),
      tp1: e.tp1.toFixed(),
      tp2: e.tp2.toFixed(),
      tp1_filled: e.tp1Filled,
      remaining_fraction: e.remaining.toFixed(),
      time_stop_at: iso(e.timeStopAtMs),
      thesis_health: input.thesisHealth,
      earlier_reassessments: input.earlier.map((r) => ({
        at: iso(r.atMs),
        decision: r.decision,
        reason: r.reason,
      })),
    },
  };
}

/**
 * JSON with object keys sorted at every level: the same data, the same text.
 * `<` and `>` are written as `\u003c` and `\u003e` (M5 review): the JSON
 * decodes to the same data, but no string inside it, such as an earlier
 * reassessment's reason, can close or open the prompt's `<snapshot>` frame.
 */
export function canonicalJson(value: unknown): string {
  const text = JSON.stringify(value, (_key, v: unknown) => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return v;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(v).sort()) {
      sorted[key] = (v as Record<string, unknown>)[key];
    }
    return sorted;
  });
  // `<` and `>` occur only inside JSON strings, so this never changes data.
  return text.replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
}

/** The decision's input hash: sha256 of the canonical JSON, hex. */
export function snapshotHash(snapshot: Snapshot): string {
  return hash('sha256', canonicalJson(snapshot), 'hex');
}
