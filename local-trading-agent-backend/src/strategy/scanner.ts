import { INTERVAL_MS } from '../market-data/normalizer.js';
import type { Decimal } from '../shared/decimal.js';
import {
  evaluateAt,
  type Candidate,
  type EvaluationResult,
  type SymbolCandles,
} from './evaluate.js';
import { STRATEGY_PARAMS } from './params.js';

// The S5 scanner: evaluateAt plus dedupe. Pure (D13); the caller keeps the
// dedupe state between 15M closes and passes it back in.

export interface DedupeEntry {
  readonly signalSetKey: string;
  readonly entryReference: Decimal;
  readonly atr1h: Decimal;
  readonly sentAtMs: number;
}

export type DedupeState = ReadonlyMap<string, DedupeEntry>;

export const EMPTY_DEDUPE_STATE: DedupeState = new Map();

export interface DedupeResult {
  readonly emitted: readonly Candidate[];
  readonly suppressed: readonly Candidate[];
  readonly state: DedupeState;
}

/**
 * §5 S5 dedupe: a setup is re-sent only on a later bar with a new counted
 * signal set, or after price moved more than dedupeMoveAtr x ATR(1H) from the
 * last sent entry reference. Memory older than dedupeMemory15mBars is dropped.
 */
export function dedupeCandidates(
  candidates: readonly Candidate[],
  previous: DedupeState,
  nowMs: number,
): DedupeResult {
  const P = STRATEGY_PARAMS;
  const memoryMs = P.dedupeMemory15mBars.value * INTERVAL_MS['15m'];
  const state = new Map<string, DedupeEntry>();
  for (const [symbol, entry] of previous) {
    if (nowMs - entry.sentAtMs < memoryMs) state.set(symbol, entry);
  }

  const emitted: Candidate[] = [];
  const suppressed: Candidate[] = [];
  for (const candidate of candidates) {
    const prior = state.get(candidate.symbol);
    const geometry = candidate.geometry;
    const changed =
      prior === undefined ||
      (candidate.asOfMs > prior.sentAtMs &&
        candidate.signalSetKey !== prior.signalSetKey) ||
      geometry.entryReference
        .minus(prior.entryReference)
        .abs()
        .greaterThan(prior.atr1h.times(P.dedupeMoveAtr.value));
    if (!changed) {
      suppressed.push(candidate);
      continue;
    }
    emitted.push(candidate);
    state.set(candidate.symbol, {
      signalSetKey: candidate.signalSetKey,
      entryReference: geometry.entryReference,
      atr1h: geometry.atr1h,
      sentAtMs: candidate.asOfMs,
    });
  }
  return { emitted, suppressed, state };
}

export interface ScanResult extends DedupeResult {
  readonly evaluation: EvaluationResult;
}

/** One scan at a 15M close: evaluate the universe, then dedupe. */
export function scan(
  t: number,
  candlesBySymbol: ReadonlyMap<string, SymbolCandles>,
  previous: DedupeState,
): ScanResult {
  const evaluation = evaluateAt(t, candlesBySymbol);
  return {
    evaluation,
    ...dedupeCandidates(evaluation.candidates, previous, t),
  };
}
