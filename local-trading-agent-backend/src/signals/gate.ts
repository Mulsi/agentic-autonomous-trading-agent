import {
  FAMILY_GROUP,
  isSignalFamily,
  type Signal,
  type SignalFamily,
} from './types.js';

// The D5 entry gate. Pure (D13). The numbers are hard rules (§8 `entry`), not
// parameters: the function takes no rule overrides, and the risk engine (M4)
// calls this same function to re-verify instead of trusting upstream.

export const GATE_RULES = Object.freeze({
  minSignals: 5,
  minFamilies: 3,
  minGroups: 2,
  maxCountedPerFamily: 2,
});

export type GateRejectReason =
  | 'duplicate_name'
  | 'unknown_family'
  | 'group_mismatch'
  | 'not_bullish'
  | 'bad_strength'
  | 'bad_time'
  | 'future'
  | 'stale';

export type GateFailure =
  'too_few_signals' | 'too_few_families' | 'too_few_groups';

export interface GateResult {
  readonly passed: boolean;
  /** Signals the gate counted, in input order. */
  readonly counted: readonly Signal[];
  /** Valid signals dropped by the per-family cap. */
  readonly capped: readonly Signal[];
  readonly rejected: readonly {
    readonly signal: Signal;
    readonly reason: GateRejectReason;
  }[];
  readonly families: readonly SignalFamily[];
  readonly groups: readonly string[];
  readonly failures: readonly GateFailure[];
}

function rejectReason(
  signal: Signal,
  nowMs: number,
  duplicated: ReadonlySet<string>,
): GateRejectReason | undefined {
  if (duplicated.has(signal.name)) return 'duplicate_name';
  if (!isSignalFamily(signal.family)) return 'unknown_family';
  // The group is re-derived from the family; a signal's own claim is not trusted.
  if (signal.group !== FAMILY_GROUP[signal.family]) return 'group_mismatch';
  if (signal.direction !== 'bullish') return 'not_bullish';
  if (
    !Number.isFinite(signal.strength) ||
    signal.strength < 0 ||
    signal.strength > 1
  ) {
    return 'bad_strength';
  }
  if (
    !Number.isFinite(signal.asOfMs) ||
    !Number.isFinite(signal.validUntilMs)
  ) {
    return 'bad_time';
  }
  if (signal.asOfMs > nowMs) return 'future';
  if (nowMs >= signal.validUntilMs) return 'stale';
  return undefined;
}

/**
 * Evaluates the long-entry gate at `nowMs`. A name that appears more than
 * once is malformed input, and none of its copies count. Within a family the
 * cap keeps the strongest signals, ties broken by name.
 */
export function evaluateGate(
  signals: readonly Signal[],
  nowMs: number,
): GateResult {
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  for (const signal of signals) {
    if (seen.has(signal.name)) duplicated.add(signal.name);
    seen.add(signal.name);
  }

  const rejected: { signal: Signal; reason: GateRejectReason }[] = [];
  const valid: Signal[] = [];
  for (const signal of signals) {
    const reason = rejectReason(signal, nowMs, duplicated);
    if (reason === undefined) valid.push(signal);
    else rejected.push({ signal, reason });
  }

  const kept = new Set<Signal>();
  const byFamily = new Map<SignalFamily, Signal[]>();
  for (const signal of valid) {
    const list = byFamily.get(signal.family) ?? [];
    list.push(signal);
    byFamily.set(signal.family, list);
  }
  for (const list of byFamily.values()) {
    const ranked = [...list].sort(
      (a, b) =>
        b.strength - a.strength ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    );
    for (const signal of ranked.slice(0, GATE_RULES.maxCountedPerFamily)) {
      kept.add(signal);
    }
  }

  const counted = valid.filter((signal) => kept.has(signal));
  const capped = valid.filter((signal) => !kept.has(signal));
  const families = [...new Set(counted.map((signal) => signal.family))];
  const groups = [
    ...new Set(counted.map((signal) => FAMILY_GROUP[signal.family])),
  ];

  const failures: GateFailure[] = [];
  if (counted.length < GATE_RULES.minSignals) failures.push('too_few_signals');
  if (families.length < GATE_RULES.minFamilies) {
    failures.push('too_few_families');
  }
  if (groups.length < GATE_RULES.minGroups) failures.push('too_few_groups');

  return {
    passed: failures.length === 0,
    counted,
    capped,
    rejected,
    families,
    groups,
    failures,
  };
}
