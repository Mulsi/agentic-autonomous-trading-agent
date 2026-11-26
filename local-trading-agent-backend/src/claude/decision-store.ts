import type { Database } from '../db/client.js';
import { claudeDecisions } from '../db/schema.js';
import type { DecisionRecord, DecisionRecorder } from './guard.js';

// The database side of the guard (M5): one `claude_decisions` row per guarded
// decision. Thin: no logic, bound parameters only.

export function claudeDecisionRow(record: DecisionRecord) {
  const m = record.meta;
  return {
    kind: record.kind,
    symbol: record.symbol,
    requestedAtMs: record.requestedAtMs,
    windowNight: record.windowNight,
    snapshotHash: record.snapshotHash,
    snapshotVersion: record.snapshotVersion,
    schemaVersion: record.schemaVersion,
    snapshot: record.snapshot,
    provider: m.provider,
    cliVersion: record.cliVersion,
    model: m.model,
    effort: m.effort,
    promptVersion: m.promptVersion,
    decision: record.decision,
    exitReason: record.exitReason,
    processStarted: m.processStarted,
    output: m.output,
    inputTokens: m.inputTokens,
    outputTokens: m.outputTokens,
    cacheReadTokens: m.cacheReadTokens,
    notionalCostUsd: m.notionalCostUsd,
    latencyMs: m.latencyMs,
  };
}

export function drizzleDecisionRecorder(db: Database): DecisionRecorder {
  return async (record) => {
    await db.insert(claudeDecisions).values(claudeDecisionRow(record));
  };
}
