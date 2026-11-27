import type { ClaudeConfig } from './config.js';
import {
  DECISION_SCHEMA_VERSION,
  validateDecision,
  wait,
  type CallMeta,
  type DecisionOutcome,
  type DecisionProvider,
  type ProviderResult,
  type WaitReason,
} from './decision-provider.js';
import type { PreflightResult } from './preflight.js';
import { canonicalJson, snapshotHash, type Snapshot } from './snapshot.js';
import { windowNightAt } from './window.js';

// The guard around any DecisionProvider (D9, D14, §9, M5). In order: the D14
// window (outside it nothing else runs and no process starts), the nightly
// preflight, the usage-limit latch, the nightly cap per kind, the per-asset
// cooldown. Then one provider call under an outer timeout, the output
// re-validated with zod and the echo checks, and one `claude_decisions`
// record. Every failure is WAIT. The state lives in memory: a restart starts
// the night's counters again, and runs the preflight again.

/** Extra time the guard allows past the provider's own hard timeout. */
const OUTER_TIMEOUT_GRACE_MS = 10_000;

export interface DecisionRecord {
  readonly kind: Snapshot['kind'];
  readonly symbol: string;
  readonly requestedAtMs: number;
  /** The local date the night started on; null outside the window. */
  readonly windowNight: string | null;
  readonly snapshotHash: string;
  readonly snapshotVersion: string;
  readonly schemaVersion: string;
  readonly snapshot: string;
  readonly cliVersion: string | null;
  /** BUY, WAIT, REJECT, HOLD, REDUCE or CLOSE, after the guard. */
  readonly decision: string;
  /** `ok`, or the WAIT reason. */
  readonly exitReason: 'ok' | WaitReason;
  readonly meta: CallMeta;
}

export type DecisionRecorder = (record: DecisionRecord) => Promise<void>;

export interface GuardDeps {
  readonly config: ClaudeConfig;
  readonly provider: DecisionProvider;
  /** Run at most once per night, before its first call. */
  readonly preflight: () => Promise<PreflightResult>;
  readonly record: DecisionRecorder;
  readonly nowMs: () => number;
}

export interface GuardResult {
  readonly outcome: DecisionOutcome;
  readonly record: DecisionRecord;
}

interface NightState {
  readonly night: string;
  preflight: Promise<PreflightResult> | undefined;
  usageLimited: boolean;
  readonly calls: Record<Snapshot['kind'], number>;
  /** Last call time per `${kind}:${symbol}`. */
  readonly lastCallMs: Map<string, number>;
}

const noCall = (provider: string): CallMeta => ({
  provider,
  model: null,
  effort: null,
  promptVersion: null,
  processStarted: false,
  latencyMs: null,
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  notionalCostUsd: null,
  output: null,
});

type Timed =
  | { readonly timedOut: true }
  | { readonly timedOut: false; readonly result: ProviderResult };

function withTimeout(
  call: Promise<ProviderResult>,
  ms: number,
): Promise<Timed> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<Timed>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), ms);
  });
  return Promise.race([
    call.then((result): Timed => ({ timedOut: false, result })),
    timeout,
  ]).finally(() => clearTimeout(timer));
}

export class DecisionGuard {
  private state: NightState | undefined;

  constructor(private readonly deps: GuardDeps) {}

  /** The current night's counters, for the daily report. */
  usage():
    | { night: string; entry: number; reassess: number; usageLimited: boolean }
    | undefined {
    const s = this.state;
    return s === undefined
      ? undefined
      : {
          night: s.night,
          entry: s.calls.entry,
          reassess: s.calls.reassess,
          usageLimited: s.usageLimited,
        };
  }

  async decide(snapshot: Snapshot): Promise<GuardResult> {
    const { config, provider } = this.deps;
    const requestedAtMs = this.deps.nowMs();
    const night = windowNightAt(requestedAtMs, config.window);
    let cliVersion: string | null = null;

    const finish = async (
      outcome: DecisionOutcome,
      meta: CallMeta,
    ): Promise<GuardResult> => {
      const record: DecisionRecord = {
        kind: snapshot.kind,
        symbol: snapshot.symbol,
        requestedAtMs,
        windowNight: night ?? null,
        snapshotHash: snapshotHash(snapshot),
        snapshotVersion: snapshot.snapshot_version,
        schemaVersion: DECISION_SCHEMA_VERSION,
        snapshot: canonicalJson(snapshot),
        cliVersion,
        decision:
          outcome.status === 'wait' ? 'WAIT' : outcome.decision.decision,
        exitReason: outcome.status === 'wait' ? outcome.reason : 'ok',
        meta,
      };
      try {
        await this.deps.record(record);
        return { outcome, record };
      } catch {
        // An unrecorded decision is never acted on.
        const failed = wait('record_failed');
        return {
          outcome: failed,
          record: { ...record, decision: 'WAIT', exitReason: 'record_failed' },
        };
      }
    };
    const skip = (reason: WaitReason) =>
      finish(wait(reason), noCall(provider.name));

    // D14 first: outside the window nothing else runs.
    if (night === undefined) return skip('outside_window');

    const state = this.nightState(night);
    const preflight = await this.preflightFor(state);
    cliVersion = preflight.cliVersion;
    if (!preflight.ok) return skip('preflight_failed');
    // The preflight may have taken time; the window is checked again.
    if (windowNightAt(this.deps.nowMs(), config.window) !== night) {
      return skip('outside_window');
    }
    if (state.usageLimited) return skip('usage_limit_tonight');
    if (state.calls[snapshot.kind] >= config.caps[snapshot.kind]) {
      return skip('cap_reached');
    }
    const assetKey = `${snapshot.kind}:${snapshot.symbol}`;
    const last = state.lastCallMs.get(assetKey);
    if (last !== undefined && requestedAtMs - last < config.cooldownMs) {
      return skip('cooldown');
    }

    // Reserved before the call: a failed call still uses the budget.
    state.calls[snapshot.kind] += 1;
    state.lastCallMs.set(assetKey, requestedAtMs);

    // Set by the provider once a process exists, so a WAIT the guard itself
    // decides (outer timeout, a throw) still records that one started.
    let processStarted = false;
    const hooks = {
      onProcessStarted: () => {
        processStarted = true;
      },
    };
    const guardWait = (reason: WaitReason) =>
      finish(wait(reason), { ...noCall(provider.name), processStarted });
    let timed: Timed;
    try {
      timed = await withTimeout(
        provider.decide(snapshot, hooks),
        config.calls[snapshot.kind].timeoutMs + OUTER_TIMEOUT_GRACE_MS,
      );
    } catch {
      return guardWait('provider_error');
    }
    if (timed.timedOut) return guardWait('timeout');

    const { result } = timed;
    const outcome: DecisionOutcome =
      result.outcome.status === 'decision'
        ? validateDecision(snapshot, result.outcome.decision)
        : result.outcome;
    if (outcome.status === 'wait' && outcome.reason === 'usage_limit') {
      state.usageLimited = true;
    }
    return finish(outcome, result.meta);
  }

  /**
   * Runs tonight's preflight now, if the window is open and it has not run
   * yet (M6: once per night at window open). Later calls tonight reuse the
   * result. Undefined outside the window, where nothing runs.
   */
  async preflightTonight(): Promise<
    { readonly night: string; readonly result: PreflightResult } | undefined
  > {
    const night = windowNightAt(this.deps.nowMs(), this.deps.config.window);
    if (night === undefined) return undefined;
    const result = await this.preflightFor(this.nightState(night));
    return { night, result };
  }

  /** The night's one preflight; a throw is a failed preflight. */
  private preflightFor(state: NightState): Promise<PreflightResult> {
    state.preflight ??= this.deps.preflight().catch((): PreflightResult => ({
      ok: false,
      reason: 'command_failed',
      cliVersion: null,
      detail: ['preflight threw'],
    }));
    return state.preflight;
  }

  private nightState(night: string): NightState {
    if (this.state?.night !== night) {
      this.state = {
        night,
        preflight: undefined,
        usageLimited: false,
        calls: { entry: 0, reassess: 0 },
        lastCallMs: new Map(),
      };
    }
    return this.state;
  }
}
