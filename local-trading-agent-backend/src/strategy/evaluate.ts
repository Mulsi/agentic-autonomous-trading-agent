import { aggregateBars, candleCloseMs, toBar } from '../features/bars.js';
import { last } from '../features/indicators.js';
import {
  computeTimeframeFeatures,
  type TimeframeFeatures,
} from '../features/timeframe.js';
import {
  INTERVAL_MS,
  type Candle,
  type KlineInterval,
} from '../market-data/normalizer.js';
import {
  assetRegime,
  MARKET_REFERENCE_SYMBOL,
  marketRegime,
  type RegimeResult,
} from '../regime/regime.js';
import {
  activeSignals,
  evaluateSignals,
  type SignalEvaluation,
} from '../signals/catalogue.js';
import { evaluateGate, type GateResult } from '../signals/gate.js';
import { evaluateVetoes, type VetoResult } from '../signals/vetoes.js';
import { STRATEGY_PARAMS, type StrategyParams } from './params.js';
import {
  ALLOWED_REGIMES,
  STRATEGY_NAME,
  STRATEGY_VERSION,
  trendContinuationGeometry,
  trendContinuationSetup,
  type SetupResult,
  type TradeGeometry,
} from './trend-continuation.js';

// evaluateAt: the one entry point replay (M3) and the live loop (M6) both
// call. Pure (D13): no clock, no I/O; `t` is passed in. Only candles closed
// at or before t are read, and only a fixed-length tail of them, so the same
// t and the same stored candles give the same result in replay and live.

/** Closed candles for one symbol, oldest first. 4H and 1D are built from 1H. */
export interface SymbolCandles {
  readonly '15m': readonly Candle[];
  readonly '1h': readonly Candle[];
}

export type DataProblem =
  'insufficient_history' | 'bad_input' | 'gap' | 'recent_gap' | 'stale';

export type SymbolStatus =
  | 'candidate'
  | 'data_unknown'
  | 'regime_blocked'
  | 'gate_failed'
  | 'vetoed'
  | 'no_setup'
  | 'no_geometry';

export interface SymbolEvaluation {
  readonly symbol: string;
  readonly status: SymbolStatus;
  readonly reasons: readonly string[];
  readonly assetRegime?: RegimeResult;
  readonly signals?: readonly SignalEvaluation[];
  readonly gate?: GateResult;
  readonly vetoes?: readonly VetoResult[];
  readonly setup?: SetupResult;
}

export interface Candidate {
  readonly strategy: typeof STRATEGY_NAME;
  readonly strategyVersion: string;
  readonly symbol: string;
  readonly asOfMs: number;
  readonly marketRegime: RegimeResult;
  readonly assetRegime: RegimeResult;
  /** The signal matrix: every registered signal and its status. */
  readonly signals: readonly SignalEvaluation[];
  readonly gate: GateResult;
  readonly vetoes: readonly VetoResult[];
  readonly geometry: TradeGeometry;
  /** Sorted names of the counted signals, for dedupe. */
  readonly signalSetKey: string;
}

export interface EvaluationResult {
  readonly asOfMs: number;
  readonly marketRegime: RegimeResult;
  /** Fraction of fresh symbols above 1H EMA50; undefined when unknown. */
  readonly breadth?: number;
  readonly symbols: readonly SymbolEvaluation[];
  readonly candidates: readonly Candidate[];
}

interface Prepared {
  readonly symbol: string;
  readonly candles15m: readonly Candle[];
  readonly candles1h: readonly Candle[];
  readonly m15: TimeframeFeatures;
  readonly h1: TimeframeFeatures;
  readonly h4: TimeframeFeatures;
}

type TailResult =
  | { readonly ok: true; readonly tail: readonly Candle[] }
  | { readonly ok: false; readonly reason: DataProblem };

/** Index of the first candle that closes after t (candles sorted). */
function closedCount(candles: readonly Candle[], t: number): number {
  let lo = 0;
  let hi = candles.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (candleCloseMs(candles[mid] as Candle) <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The lookback of `length` slots ending at the latest slot closed by t. Slots
 * may be missing (M3.1), within two limits: none of the most recent
 * `recentBars` slots, and at most `maxLookbackGapFraction` of the span. The
 * candles present are returned as they are: a missing bar is never filled.
 */
function closedTail(
  candles: readonly Candle[],
  symbol: string,
  interval: KlineInterval,
  t: number,
  length: number,
  recentBars: number,
): TailResult {
  const end = closedCount(candles, t);
  if (end === 0) return { ok: false, reason: 'insufficient_history' };
  const step = INTERVAL_MS[interval];
  const lastSlotOpen = t - (t % step) - step;
  const windowStart = lastSlotOpen - (length - 1) * step;
  let start = end;
  while (start > 0 && (candles[start - 1] as Candle).openTimeMs >= windowStart)
    start--;
  const tail = candles.slice(start, end);
  for (let i = 0; i < tail.length; i++) {
    const candle = tail[i] as Candle;
    if (
      candle.symbol !== symbol ||
      candle.interval !== interval ||
      candle.openTimeMs % step !== 0
    ) {
      return { ok: false, reason: 'bad_input' };
    }
    const prev = tail[i - 1];
    if (prev !== undefined && candle.openTimeMs <= prev.openTimeMs) {
      return { ok: false, reason: 'bad_input' };
    }
  }
  const lastCandle = tail[tail.length - 1];
  if (
    lastCandle === undefined ||
    candleCloseMs(lastCandle) !== t - (t % step)
  ) {
    return { ok: false, reason: 'stale' };
  }
  // Sorted, unique and aligned, so the last `recentBars` slots are all
  // present exactly when the candle `recentBars - 1` from the end opens there.
  const recent = tail[tail.length - recentBars];
  if (
    recent === undefined ||
    recent.openTimeMs !== lastSlotOpen - (recentBars - 1) * step
  ) {
    return { ok: false, reason: 'recent_gap' };
  }
  const maxMissing = Math.floor(
    STRATEGY_PARAMS.maxLookbackGapFraction.value * length,
  );
  if (length - tail.length > maxMissing) {
    const first = candles[0] as Candle;
    return {
      ok: false,
      reason: first.openTimeMs > windowStart ? 'insufficient_history' : 'gap',
    };
  }
  return { ok: true, tail };
}

type PrepareResult =
  | { readonly ok: true; readonly data: Prepared }
  | { readonly ok: false; readonly reason: string };

function prepare(
  symbol: string,
  candles: SymbolCandles,
  t: number,
): PrepareResult {
  const P = STRATEGY_PARAMS;
  const t15 = closedTail(
    candles['15m'],
    symbol,
    '15m',
    t,
    P.history15mBars.value,
    P.recentComplete15mBars.value,
  );
  if (!t15.ok) return { ok: false, reason: `15m_${t15.reason}` };
  const t1h = closedTail(
    candles['1h'],
    symbol,
    '1h',
    t,
    P.history1hBars.value,
    P.recentComplete1hBars.value,
  );
  if (!t1h.ok) return { ok: false, reason: `1h_${t1h.reason}` };

  const bars1h = t1h.tail.map(toBar);
  const bars4h = aggregateBars(bars1h, INTERVAL_MS['1h'], INTERVAL_MS['4h']);
  return {
    ok: true,
    data: {
      symbol,
      candles15m: t15.tail,
      candles1h: t1h.tail,
      m15: computeTimeframeFeatures(t15.tail.map(toBar), INTERVAL_MS['15m']),
      h1: computeTimeframeFeatures(bars1h, INTERVAL_MS['1h']),
      h4: computeTimeframeFeatures(bars4h, INTERVAL_MS['4h']),
    },
  };
}

function breadthOf(prepared: readonly Prepared[]): number | undefined {
  let counted = 0;
  let above = 0;
  for (const data of prepared) {
    const close = last(data.h1.close);
    const mid = last(data.h1.emaMid);
    if (!Number.isFinite(close) || !Number.isFinite(mid)) continue;
    counted++;
    if (close > mid) above++;
  }
  if (counted < STRATEGY_PARAMS.breadthMinSymbols.value) return undefined;
  return above / counted;
}

function referenceRegime(
  reference: Prepared | undefined,
  referenceProblem: string | undefined,
  breadth: number | undefined,
): RegimeResult {
  if (reference === undefined) {
    return {
      regime: 'UNKNOWN',
      reasons: [`reference_${referenceProblem ?? 'missing'}`],
    };
  }
  const bars1d = aggregateBars(
    reference.h1.bars,
    INTERVAL_MS['1h'],
    INTERVAL_MS['1d'],
  );
  return marketRegime({
    h4: reference.h4,
    d1: computeTimeframeFeatures(bars1d, INTERVAL_MS['1d']),
    ...(breadth === undefined ? {} : { breadth }),
  });
}

/**
 * Strategy parameters for the setup and geometry only. Live callers pass
 * nothing and get STRATEGY_PARAMS; the replay's tuning override (job 017) is
 * the only other source.
 */
export interface EvaluateOptions {
  readonly params: StrategyParams;
  readonly strategyVersion: string;
}

/**
 * Evaluates the universe at time t (UTC epoch ms, normally a 15M close).
 * Returns every symbol's evaluation and the trend_continuation candidates:
 * gate passed, setup present, no veto, both regimes allowed, geometry valid.
 */
export function evaluateAt(
  t: number,
  candlesBySymbol: ReadonlyMap<string, SymbolCandles>,
  options?: EvaluateOptions,
): EvaluationResult {
  const params = options?.params ?? STRATEGY_PARAMS;
  const strategyVersion = options?.strategyVersion ?? STRATEGY_VERSION;
  const symbols = [...candlesBySymbol.keys()].sort();
  const prepared = new Map<string, Prepared>();
  const problems = new Map<string, string>();
  for (const symbol of symbols) {
    const result = prepare(
      symbol,
      candlesBySymbol.get(symbol) as SymbolCandles,
      t,
    );
    if (result.ok) prepared.set(symbol, result.data);
    else problems.set(symbol, result.reason);
  }

  const breadth = breadthOf([...prepared.values()]);
  const reference = prepared.get(MARKET_REFERENCE_SYMBOL);
  const market = referenceRegime(
    reference,
    problems.get(MARKET_REFERENCE_SYMBOL),
    breadth,
  );

  const evaluations: SymbolEvaluation[] = [];
  const candidates: Candidate[] = [];
  for (const symbol of symbols) {
    const data = prepared.get(symbol);
    if (data === undefined) {
      evaluations.push({
        symbol,
        status: 'data_unknown',
        reasons: [problems.get(symbol) ?? 'missing'],
      });
      continue;
    }

    const asset = assetRegime(data.h4);
    const signals = evaluateSignals({
      t,
      symbol,
      isReference: symbol === MARKET_REFERENCE_SYMBOL,
      m15: data.m15,
      h1: data.h1,
      h4: data.h4,
      ...(reference === undefined ? {} : { btcH1: reference.h1 }),
      ...(breadth === undefined ? {} : { breadth }),
      marketRegime: market.regime,
    });
    const gate = evaluateGate(activeSignals(signals), t);
    const vetoes = evaluateVetoes(data.h1);
    const setup = trendContinuationSetup(data.m15, data.h1, data.h4, params);
    const base = { symbol, assetRegime: asset, signals, gate, vetoes, setup };

    const regimeReasons = [
      ...(ALLOWED_REGIMES.has(market.regime)
        ? []
        : [`market_${market.regime}`]),
      ...(ALLOWED_REGIMES.has(asset.regime) ? [] : [`asset_${asset.regime}`]),
    ];
    const raised = vetoes.filter((veto) => veto.status === 'raised');
    if (regimeReasons.length > 0) {
      evaluations.push({
        ...base,
        status: 'regime_blocked',
        reasons: regimeReasons,
      });
      continue;
    }
    if (!gate.passed) {
      evaluations.push({
        ...base,
        status: 'gate_failed',
        reasons: gate.failures,
      });
      continue;
    }
    if (raised.length > 0) {
      evaluations.push({
        ...base,
        status: 'vetoed',
        reasons: raised.map((veto) => veto.name),
      });
      continue;
    }
    if (!setup.present) {
      evaluations.push({
        ...base,
        status: 'no_setup',
        reasons: setup.failures,
      });
      continue;
    }
    const geometry = trendContinuationGeometry(
      data.candles15m,
      data.candles1h,
      data.h1,
      params,
    );
    if (geometry === undefined) {
      evaluations.push({
        ...base,
        status: 'no_geometry',
        reasons: ['no_geometry'],
      });
      continue;
    }

    evaluations.push({ ...base, status: 'candidate', reasons: [] });
    candidates.push({
      strategy: STRATEGY_NAME,
      strategyVersion,
      symbol,
      asOfMs: t,
      marketRegime: market,
      assetRegime: asset,
      signals,
      gate,
      vetoes,
      geometry,
      signalSetKey: gate.counted
        .map((signal) => signal.name)
        .sort()
        .join(','),
    });
  }

  return {
    asOfMs: t,
    marketRegime: market,
    ...(breadth === undefined ? {} : { breadth }),
    symbols: evaluations,
    candidates,
  };
}
