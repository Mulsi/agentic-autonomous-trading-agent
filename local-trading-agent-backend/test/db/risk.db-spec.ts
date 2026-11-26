import { eq } from 'drizzle-orm';
import { Client } from 'pg';
import {
  connectDatabase,
  type DatabaseConnection,
} from '../../src/db/client.js';
import { riskEvents, tradeEntryCounter } from '../../src/db/schema.js';
import { ENTRY_WINDOW_MS } from '../../src/risk/checks.js';
import {
  approveEntry,
  countEntries,
  type ApprovalFacts,
} from '../../src/risk/entry-counter.js';
import {
  DrizzleKillSwitchStore,
  kill,
  resume,
} from '../../src/risk/kill-switch.js';
import type { EntryRiskInput } from '../../src/risk/checks.js';
import {
  composeUrl,
  createTestDatabase,
  dropTestDatabase,
  markerRows,
  newTestDatabaseName,
  runDbMigrate,
  testDatabaseUrl,
} from '../fixtures/db.js';
import { NOW_MS, POLICY, passingInput } from '../fixtures/risk.js';

// M4 S7b on throwaway trader_test_* databases: the 48-entry counter is taken
// inside the SERIALIZABLE approval transaction, at the rolling 24h boundary,
// under two concurrent approvals, and across a restart; the kill switch
// latches in the database and blocks approval; a wrong identity marker
// rejects.

let admin: Client;
let name: string;
let marker: string;
let connection: DatabaseConnection;

async function connect(): Promise<DatabaseConnection> {
  return connectDatabase({
    DATABASE_URL: testDatabaseUrl(name),
    TRADER_MODE: 'paper',
  });
}

beforeAll(async () => {
  admin = new Client({ connectionString: composeUrl('postgres') });
  await admin.connect();
  name = newTestDatabaseName();
  await createTestDatabase(admin, name);
  const result = await runDbMigrate(testDatabaseUrl(name));
  if (result.code !== 0) throw new Error(`migrate failed: ${result.stderr}`);
  const [row] = await markerRows(name);
  if (row === undefined) throw new Error('no marker');
  marker = row.marker;
  connection = await connect();
}, 60_000);

afterAll(async () => {
  await connection.close();
  await dropTestDatabase(admin, name);
  await admin.end();
});

function input(
  symbol: string,
  nowMs: number,
): Omit<EntryRiskInput, ApprovalFacts> {
  const { identity, killSwitch, entriesLast24h, ...rest } = passingInput({
    symbol,
    nowMs,
  });
  void identity;
  void killSwitch;
  void entriesLast24h;
  return rest;
}

/** Writes entry rows directly, each with its own risk event. */
async function seed(symbol: string, times: readonly number[]): Promise<void> {
  for (const at of times) {
    const [event] = await connection.db
      .insert(riskEvents)
      .values({
        symbol,
        kind: 'entry',
        evaluatedAtMs: at,
        approved: true,
        checkNames: [],
        checkValues: [],
        checkLimits: [],
        checkPasses: [],
      })
      .returning({ id: riskEvents.id });
    if (event === undefined) throw new Error('seed failed');
    await connection.db
      .insert(tradeEntryCounter)
      .values({ symbol, enteredAtMs: at, riskEventId: event.id });
  }
}

describe('the 48-entry counter', () => {
  it('counts 23:59:59.999 old entries and drops 24:00 old ones', async () => {
    const symbol = 'BOUNDUSDT';
    const edge = NOW_MS - ENTRY_WINDOW_MS;
    await seed(symbol, [edge, ...Array.from({ length: 47 }, () => edge + 1)]);

    expect(await countEntries(connection.db, symbol, NOW_MS)).toBe(47);

    const first = await approveEntry(
      connection.db,
      marker,
      input(symbol, NOW_MS),
      POLICY,
    );
    expect(first.decision.approved).toBe(true);

    const second = await approveEntry(
      connection.db,
      marker,
      input(symbol, NOW_MS),
      POLICY,
    );
    expect(second.decision.approved).toBe(false);
    expect(second.decision.failed).toEqual(['entry_counter']);
    expect(
      second.decision.checks.find((c) => c.check === 'entry_counter')?.value,
    ).toBe('48');

    // One millisecond later the 47 seeded entries are exactly 24h old.
    expect(await countEntries(connection.db, symbol, NOW_MS + 1)).toBe(1);
    const later = await approveEntry(
      connection.db,
      marker,
      input(symbol, NOW_MS + 1),
      POLICY,
    );
    expect(later.decision.approved).toBe(true);
  });

  it('two concurrent approvals at 47 for the same asset: exactly one passes', async () => {
    for (const symbol of ['RACEAUSDT', 'RACEBUSDT', 'RACECUSDT']) {
      await seed(
        symbol,
        Array.from({ length: 47 }, (_, i) => NOW_MS - 1000 - i),
      );

      const results = await Promise.all([
        approveEntry(connection.db, marker, input(symbol, NOW_MS), POLICY),
        approveEntry(connection.db, marker, input(symbol, NOW_MS), POLICY),
      ]);

      expect(results.filter((r) => r.decision.approved)).toHaveLength(1);
      expect(await countEntries(connection.db, symbol, NOW_MS)).toBe(48);
    }
  });

  it('B1: an approval stamped later counts for a caller whose nowMs is earlier', async () => {
    const symbol = 'SKEWUSDT';
    await seed(
      symbol,
      Array.from({ length: 47 }, (_, i) => NOW_MS - 1000 - i),
    );

    const later = await approveEntry(
      connection.db,
      marker,
      input(symbol, NOW_MS + 5_000),
      POLICY,
    );
    expect(later.decision.approved).toBe(true);

    const earlier = await approveEntry(
      connection.db,
      marker,
      input(symbol, NOW_MS),
      POLICY,
    );
    expect(earlier.decision.failed).toEqual(['entry_counter']);
    expect(await countEntries(connection.db, symbol, NOW_MS)).toBe(48);
  });

  it('B1: two concurrent approvals at 47 with different nowMs: exactly one passes', async () => {
    for (const symbol of ['SKEWAUSDT', 'SKEWBUSDT', 'SKEWCUSDT']) {
      await seed(
        symbol,
        Array.from({ length: 47 }, (_, i) => NOW_MS - 1000 - i),
      );

      const results = await Promise.all([
        approveEntry(
          connection.db,
          marker,
          input(symbol, NOW_MS + 5_000),
          POLICY,
        ),
        approveEntry(connection.db, marker, input(symbol, NOW_MS), POLICY),
      ]);

      expect(results.filter((r) => r.decision.approved)).toHaveLength(1);
      expect(await countEntries(connection.db, symbol, NOW_MS)).toBe(48);
    }
  });

  it('survives a restart: a new connection reads the same count and still rejects', async () => {
    const symbol = 'RESTARTUSDT';
    await seed(
      symbol,
      Array.from({ length: 48 }, (_, i) => NOW_MS - 5000 - i),
    );
    await connection.close();
    connection = await connect();

    expect(await countEntries(connection.db, symbol, NOW_MS)).toBe(48);
    const result = await approveEntry(
      connection.db,
      marker,
      input(symbol, NOW_MS),
      POLICY,
    );
    expect(result.decision.failed).toEqual(['entry_counter']);
  });

  it('writes one risk_events row per evaluation with every check', async () => {
    const result = await approveEntry(
      connection.db,
      marker,
      input('AUDITUSDT', NOW_MS),
      POLICY,
    );
    const [row] = await connection.db
      .select()
      .from(riskEvents)
      .where(eq(riskEvents.id, result.riskEventId ?? ''));

    expect(row?.approved).toBe(true);
    expect(row?.checkNames).toEqual(result.decision.checks.map((c) => c.check));
    expect(row?.checkPasses.every(Boolean)).toBe(true);
    expect(row?.quantity).toBe(result.decision.plan?.quantity.toFixed());
  });
});

describe('identity and kill switch inside the approval transaction', () => {
  it('a wrong identity marker rejects', async () => {
    const result = await approveEntry(
      connection.db,
      '00000000-0000-4000-8000-000000000000',
      input('IDUSDT', NOW_MS),
      POLICY,
    );

    expect(result.decision.failed).toEqual(['identity']);
  });

  it('the kill switch latches in the database, blocks approval across a restart, and resume clears it', async () => {
    await kill(new DrizzleKillSwitchStore(connection.db), 'db test', NOW_MS);
    await kill(new DrizzleKillSwitchStore(connection.db), 'second', NOW_MS + 1);
    await connection.close();
    connection = await connect();
    const store = new DrizzleKillSwitchStore(connection.db);

    expect(await store.read()).toEqual({
      status: 'ENGAGED',
      reason: 'db test',
    });
    const blocked = await approveEntry(
      connection.db,
      marker,
      input('KILLUSDT', NOW_MS),
      POLICY,
    );
    expect(blocked.decision.failed).toEqual(['kill_switch']);

    await resume(store, 'checked', NOW_MS + 2);
    const open = await approveEntry(
      connection.db,
      marker,
      input('KILLUSDT', NOW_MS),
      POLICY,
    );
    expect(open.decision.approved).toBe(true);
  });
});
