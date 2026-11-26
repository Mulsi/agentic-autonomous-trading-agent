import { asc } from 'drizzle-orm';
import { Client } from 'pg';
import { CliDecisionProvider } from '../../src/claude/cli-provider.js';
import { drizzleDecisionRecorder } from '../../src/claude/decision-store.js';
import { DecisionGuard } from '../../src/claude/guard.js';
import { snapshotHash } from '../../src/claude/snapshot.js';
import {
  connectDatabase,
  type DatabaseConnection,
} from '../../src/db/client.js';
import { claudeDecisions } from '../../src/db/schema.js';
import {
  answerBuy,
  entrySnapshot,
  fullCli,
  IN_WINDOW_MS,
  OUT_OF_WINDOW_MS,
  testConfig,
} from '../fixtures/claude.js';
import {
  composeUrl,
  createTestDatabase,
  dropTestDatabase,
  newTestDatabaseName,
  runDbMigrate,
  testDatabaseUrl,
} from '../fixtures/db.js';

// M5 on a throwaway trader_test_* database: the guard records one
// claude_decisions row per decision, a WAIT outside the window included, with
// the snapshot hash and version, CLI version, model, effort, prompt version,
// output, usage, latency, exit reason and window_night. The fake CLI answers;
// no real `claude` runs.

let admin: Client;
let name: string;
let connection: DatabaseConnection;

beforeAll(async () => {
  admin = new Client({ connectionString: composeUrl('postgres') });
  await admin.connect();
  name = newTestDatabaseName();
  await createTestDatabase(admin, name);
  const result = await runDbMigrate(testDatabaseUrl(name));
  if (result.code !== 0) throw new Error(`migrate failed: ${result.stderr}`);
  connection = await connectDatabase({
    DATABASE_URL: testDatabaseUrl(name),
    TRADER_MODE: 'paper',
  });
}, 60_000);

afterAll(async () => {
  await connection.close();
  await dropTestDatabase(admin, name);
  await admin.end();
});

it('records a decision and an outside-window WAIT', async () => {
  const config = testConfig();
  const cli = fullCli(answerBuy);
  const clock = { now: OUT_OF_WINDOW_MS };
  const guard = new DecisionGuard({
    config,
    provider: new CliDecisionProvider({
      config,
      parentEnv: {},
      spawner: cli.spawner,
      killGroup: cli.killGroup,
      monotonicMs: () => 0,
    }),
    preflight: () => Promise.resolve({ ok: true, cliVersion: '2.1.3' }),
    record: drizzleDecisionRecorder(connection.db),
    nowMs: () => clock.now,
  });
  const snapshot = entrySnapshot();

  await guard.decide(snapshot);
  clock.now = IN_WINDOW_MS;
  await guard.decide(snapshot);

  const rows = await connection.db
    .select()
    .from(claudeDecisions)
    .orderBy(asc(claudeDecisions.requestedAtMs));
  expect(rows).toHaveLength(2);
  const [outside, inside] = rows;
  expect(outside).toMatchObject({
    kind: 'entry',
    symbol: 'ETHUSDT',
    windowNight: null,
    decision: 'WAIT',
    exitReason: 'outside_window',
    processStarted: false,
    model: null,
    cliVersion: null,
  });
  expect(inside).toMatchObject({
    windowNight: '2026-10-02',
    snapshotHash: snapshotHash(snapshot),
    snapshotVersion: 'snapshot.v1',
    schemaVersion: 'decision.v1',
    provider: 'claude-cli',
    cliVersion: '2.1.3',
    model: 'opus',
    effort: 'high',
    decision: 'BUY',
    exitReason: 'ok',
    processStarted: true,
    inputTokens: 12000,
    outputTokens: 3000,
    cacheReadTokens: 8000,
    notionalCostUsd: '0.4213',
    latencyMs: 0,
  });
  expect(inside?.promptVersion).toMatch(/^claude_system:[0-9a-f]{12}$/);
  expect(JSON.parse(inside?.output ?? 'null')).toMatchObject({
    decision: 'BUY',
  });
  expect(JSON.parse(inside?.snapshot ?? 'null')).toEqual(
    JSON.parse(JSON.stringify(snapshot)),
  );
});

it('the table refuses a decision outside the enum', async () => {
  await expect(
    connection.db.$client.query(
      `insert into claude_decisions (kind, symbol, requested_at_ms, snapshot_hash,
        snapshot_version, schema_version, snapshot, provider, decision, exit_reason,
        process_started) values ('entry', 'ETHUSDT', 1, 'h', 'v', 'v', '{}', 'p',
        'SELL', 'ok', false)`,
    ),
  ).rejects.toThrow(/claude_decisions_decision/);
});
