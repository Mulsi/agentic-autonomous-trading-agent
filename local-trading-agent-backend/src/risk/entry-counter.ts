import { and, count, eq, gt, lte } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { decideIdentity } from '../db/identity.js';
import { markerReadFromRows } from '../db/marker-rows.js';
import {
  databaseIdentity,
  riskEvents,
  tradeEntryCounter,
} from '../db/schema.js';
import { ENTRY_WINDOW_MS, type EntryRiskInput } from './checks.js';
import { evaluateEntry, type EntryDecision } from './engine.js';
import { readKillSwitch } from './kill-switch.js';
import type { RiskPolicy } from './policy.js';

// The 48-entry counter and the risk approval transaction (S7b, D8). The thin
// database side of the pure engine. One SERIALIZABLE transaction reads the
// identity marker, the kill switch and the asset's entries in the last 24h
// from one snapshot, runs evaluateEntry, writes the risk event, and on
// approval writes the entry row. Two approvals for the same asset at 47 can
// not both commit: Postgres aborts one with a serialization failure, which
// is a rejection here (never retried blindly).

/** What the approval transaction itself reads; the caller supplies the rest. */
export type ApprovalFacts = 'identity' | 'killSwitch' | 'entriesLast24h';

export interface ApprovalResult {
  readonly decision: EntryDecision;
  /** The risk_events row, when one was written. */
  readonly riskEventId: string | undefined;
}

const SERIALIZATION_FAILURE = '40001';

function sqlstate(error: unknown): unknown {
  let current: unknown = error;
  // Drizzle wraps driver errors; the SQLSTATE sits on the cause.
  for (
    let depth = 0;
    depth < 3 && typeof current === 'object' && current !== null;
    depth++
  ) {
    if ('code' in current && typeof current.code === 'string')
      return current.code;
    current = 'cause' in current ? current.cause : undefined;
  }
  return undefined;
}

/** Entries for `symbol` in (nowMs - 24h, nowMs]. */
export async function countEntries(
  db: Pick<Database, 'select'>,
  symbol: string,
  nowMs: number,
): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(tradeEntryCounter)
    .where(
      and(
        eq(tradeEntryCounter.symbol, symbol),
        gt(tradeEntryCounter.enteredAtMs, nowMs - ENTRY_WINDOW_MS),
        lte(tradeEntryCounter.enteredAtMs, nowMs),
      ),
    );
  return row?.n ?? 0;
}

/** The risk_events row for a decision. */
function eventRow(decision: EntryDecision) {
  return {
    symbol: decision.symbol,
    kind: 'entry',
    evaluatedAtMs: decision.atMs,
    approved: decision.approved,
    checkNames: decision.checks.map((c) => c.check),
    checkValues: decision.checks.map((c) => c.value),
    checkLimits: decision.checks.map((c) => c.limit),
    checkPasses: decision.checks.map((c) => c.pass),
    quantity: decision.plan?.quantity.toFixed() ?? null,
  };
}

/**
 * Evaluates one entry with the counter, the kill switch and the identity
 * marker read inside the approving transaction. Any database error, a
 * serialization conflict included, is a rejection.
 */
export async function approveEntry(
  db: Database,
  expectedIdentity: string | undefined,
  input: Omit<EntryRiskInput, ApprovalFacts>,
  policy: RiskPolicy,
): Promise<ApprovalResult> {
  try {
    return await db.transaction(
      async (tx) => {
        const markers = await tx
          .select({ marker: databaseIdentity.marker })
          .from(databaseIdentity);
        const identity = decideIdentity(
          expectedIdentity,
          markerReadFromRows(markers),
        );
        const killSwitch = await readKillSwitch(tx);
        const entriesLast24h = await countEntries(
          tx,
          input.symbol,
          input.nowMs,
        );
        const decision = evaluateEntry(
          { ...input, identity, killSwitch, entriesLast24h },
          policy,
        );
        const [event] = await tx
          .insert(riskEvents)
          .values(eventRow(decision))
          .returning({ id: riskEvents.id });
        if (event === undefined) throw new Error('risk event not written');
        if (decision.approved) {
          await tx.insert(tradeEntryCounter).values({
            symbol: input.symbol,
            enteredAtMs: input.nowMs,
            riskEventId: event.id,
          });
        }
        return { decision, riskEventId: event.id };
      },
      { isolationLevel: 'serializable' },
    );
  } catch (error) {
    const reason =
      sqlstate(error) === SERIALIZATION_FAILURE
        ? 'serialization_conflict'
        : 'database_error';
    const decision = rejectedFor(input, reason, policy);
    // Still one risk event per evaluation, when the database takes it.
    let riskEventId: string | undefined;
    try {
      const [event] = await db
        .insert(riskEvents)
        .values(eventRow(decision))
        .returning({ id: riskEvents.id });
      riskEventId = event?.id;
    } catch {
      riskEventId = undefined;
    }
    return { decision, riskEventId };
  }
}

/** A rejection when the transaction could not run: the counter is UNKNOWN. */
function rejectedFor(
  input: Omit<EntryRiskInput, ApprovalFacts>,
  reason: string,
  policy: RiskPolicy,
): EntryDecision {
  return {
    kind: 'entry',
    symbol: input.symbol,
    atMs: input.nowMs,
    approved: false,
    checks: [
      {
        check: 'entry_counter',
        value: `UNKNOWN:${reason}`,
        limit: `< ${String(policy.system.max_entries_per_asset_rolling_24h)}`,
        pass: false,
      },
    ],
    failed: ['entry_counter'],
  };
}

/** For logs and reports: an entry's client order id from its risk event. */
export function entryClientOrderId(riskEventId: string): string {
  return `e${riskEventId.replaceAll('-', '').slice(0, 23)}`;
}
