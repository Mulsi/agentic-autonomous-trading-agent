import { z } from 'zod';
import { Decimal } from '../shared/decimal.js';
import type { EntrySnapshot, Snapshot } from './snapshot.js';

// The DecisionProvider interface and the decision schemas (D9, §9, M5).
// Claude proposes, code disposes: a decision is only a proposal, and the risk
// engine checks it with code geometry, code EV and code quantity. Claude never
// sets `expected_probability`, `expected_rr` or `expected_value`; the strict
// schemas refuse those keys, and code fills them from the stats table (the
// snapshot's `strategy_stats`). Pure: no I/O.

export const DECISION_SCHEMA_VERSION = 'decision.v1';

const text = (max = 2_000) => z.string().min(1).max(max);

/** A non-negative decimal string, e.g. "101.25". Money never travels as a number. */
const decimalString = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,15})(\.[0-9]{1,18})?$/);

export const tradeDecisionSchema = z
  .object({
    decision: z.enum(['BUY', 'WAIT', 'REJECT']),
    symbol: z.string().regex(/^[A-Z0-9]{2,20}$/),
    strategy: z.string().regex(/^[a-z0-9_]{1,64}$/),
    /** Echoed from the snapshot's gate, never invented. */
    counted_signals: z.array(z.string().max(64)).max(32),
    thesis: text(),
    counter_thesis: text(),
    scenarios: z
      .object({ bull: text(), base: text(), bear: text(), crash: text() })
      .strict(),
    /** May be "none". */
    catalyst: text(500),
    invalidation: text(),
    /** Bounded by strategy geometry and validated by risk; null unless BUY. */
    proposed_entry: decimalString.nullable(),
    proposed_stop: decimalString.nullable(),
    proposed_tp1: decimalString.nullable(),
    proposed_tp2: decimalString.nullable(),
    expected_duration: text(200),
    why_this_could_fail: text(),
    data_concerns: z.array(text(500)).max(20),
  })
  .strict();

export type TradeDecision = z.infer<typeof tradeDecisionSchema>;

export const positionDecisionSchema = z
  .object({
    decision: z.enum(['HOLD', 'REDUCE', 'CLOSE']),
    /** Fraction of the open quantity to sell: 0 for HOLD, 1 for CLOSE. */
    fraction: decimalString,
    reason: text(),
    /** Which thesis element failed; "none" for HOLD. */
    failed_thesis_element: text(500),
  })
  .strict();

export type PositionDecision = z.infer<typeof positionDecisionSchema>;

/** The JSON schema handed to `--json-schema`, generated from the zod schema. */
export function jsonSchemaFor(kind: Snapshot['kind']): string {
  return JSON.stringify(
    z.toJSONSchema(
      kind === 'entry' ? tradeDecisionSchema : positionDecisionSchema,
    ),
  );
}

export type WaitReason =
  // Before any process: the guard.
  | 'outside_window'
  | 'preflight_failed'
  | 'usage_limit_tonight'
  | 'cap_reached'
  | 'cooldown'
  // The call itself.
  | 'spawn_error'
  | 'workspace_not_empty'
  | 'timeout'
  | 'output_too_large'
  | 'non_zero_exit'
  | 'malformed_output'
  | 'cli_error'
  | 'usage_limit'
  | 'refusal'
  | 'schema_violation'
  | 'echo_mismatch'
  | 'provider_error'
  | 'record_failed';

export type DecisionOutcome =
  | {
      readonly status: 'decision';
      readonly kind: 'entry';
      readonly decision: TradeDecision;
    }
  | {
      readonly status: 'decision';
      readonly kind: 'reassess';
      readonly decision: PositionDecision;
    }
  | { readonly status: 'wait'; readonly reason: WaitReason };

/** What a provider reports about one call, for `claude_decisions`. */
export interface CallMeta {
  readonly provider: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly promptVersion: string | null;
  readonly processStarted: boolean;
  readonly latencyMs: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  /** The CLI's notional estimate as its JSON source text; nothing is billed. */
  readonly notionalCostUsd: string | null;
  /** The structured output as text, capped; null when there was none. */
  readonly output: string | null;
}

export interface ProviderResult {
  readonly outcome: DecisionOutcome;
  readonly meta: CallMeta;
}

/**
 * D9: code talks to Claude only through this. One snapshot in, one decision
 * or WAIT out. The window, caps, cooldown, re-validation and recording live
 * in the guard (guard.ts), outside any provider.
 */
export interface DecisionProvider {
  readonly name: string;
  decide(snapshot: Snapshot, hooks?: DecideHooks): Promise<ProviderResult>;
}

/** Calls a provider makes back to the guard while a decision runs. */
export interface DecideHooks {
  /**
   * Called once a process has started, so the guard can record
   * `process_started` even when its outer timeout ends the wait first.
   */
  readonly onProcessStarted?: () => void;
}

export const wait = (reason: WaitReason): DecisionOutcome => ({
  status: 'wait',
  reason,
});

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return (
    left.size === a.length &&
    left.size === right.size &&
    [...left].every((item) => right.has(item))
  );
}

function entryEchoMatches(snapshot: EntrySnapshot, d: TradeDecision): boolean {
  return (
    d.symbol === snapshot.symbol &&
    d.strategy === snapshot.strategy.name &&
    sameSet(d.counted_signals, snapshot.signals.gate.counted)
  );
}

function buyHasLevels(d: TradeDecision): boolean {
  return (
    d.decision !== 'BUY' ||
    (d.proposed_entry !== null &&
      d.proposed_stop !== null &&
      d.proposed_tp1 !== null &&
      d.proposed_tp2 !== null)
  );
}

function fractionFits(d: PositionDecision): boolean {
  const f = new Decimal(d.fraction);
  if (d.decision === 'HOLD') return f.isZero();
  if (d.decision === 'CLOSE') return f.eq(1);
  return f.greaterThan(0) && f.lessThan(1);
}

/**
 * Never trusts the output: zod with the strict schema for the snapshot's
 * kind, then the echo checks. Anything else is WAIT.
 */
export function validateDecision(
  snapshot: Snapshot,
  output: unknown,
): DecisionOutcome {
  if (snapshot.kind === 'entry') {
    const parsed = tradeDecisionSchema.safeParse(output);
    if (!parsed.success || !buyHasLevels(parsed.data)) {
      return wait('schema_violation');
    }
    if (!entryEchoMatches(snapshot, parsed.data)) return wait('echo_mismatch');
    return { status: 'decision', kind: 'entry', decision: parsed.data };
  }
  const parsed = positionDecisionSchema.safeParse(output);
  if (!parsed.success || !fractionFits(parsed.data)) {
    return wait('schema_violation');
  }
  return { status: 'decision', kind: 'reassess', decision: parsed.data };
}
