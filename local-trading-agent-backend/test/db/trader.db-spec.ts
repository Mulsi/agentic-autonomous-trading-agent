import { Client } from 'pg';
import {
  connectDatabase,
  type DatabaseConnection,
} from '../../src/db/client.js';
import {
  claudeDecisions,
  riskEvents,
  tradeEntryCounter,
} from '../../src/db/schema.js';
import { PaperBroker } from '../../src/execution/paper-broker.js';
import {
  loadPaperSnapshot,
  savePaperSnapshot,
} from '../../src/execution/paper-store.js';
import { DrizzleKillSwitchStore, kill } from '../../src/risk/kill-switch.js';
import { Decimal } from '../../src/shared/decimal.js';
import { renderDailyReport } from '../../src/trader/report.js';
import { readReportRows, readStatus } from '../../src/trader/report-store.js';
import {
  drizzleEventSink,
  latestFlattenRequest,
  traderRunning,
  tryTraderLock,
} from '../../src/trader/trader-store.js';
import {
  composeUrl,
  createTestDatabase,
  dropTestDatabase,
  newTestDatabaseName,
  runDbMigrate,
  testDatabaseUrl,
} from '../fixtures/db.js';
import { brokerDeps, FakeClock, FakeQuotes } from '../fixtures/risk.js';

// M6 on a throwaway trader_test_* database: migration 0008 trader_events,
// the flatten request, the one-run lock, and the daily report and status
// read from the database only.

const DAY = '2026-10-02';
const AT = Date.UTC(2026, 9, 2, 10, 0, 0);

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

describe('trader_events', () => {
  it('records events and finds the newest flatten request after a time', async () => {
    const events = drizzleEventSink(connection.db);
    await events({ atMs: AT, kind: 'flatten_requested', reason: 'manual' });
    await events({ atMs: AT + 5, kind: 'flatten_requested', reason: 'manual' });

    expect(await latestFlattenRequest(connection.db, AT - 1)).toBe(AT + 5);
    expect(await latestFlattenRequest(connection.db, AT + 5)).toBeUndefined();
  });

  it('refuses an unknown kind', async () => {
    await expect(
      drizzleEventSink(connection.db)({
        atMs: AT,
        kind: 'bogus' as 'tick',
        reason: 'x',
      }),
    ).rejects.toThrow();
  });
});

describe('one trader run at a time', () => {
  it('a second lock is refused while the first is held', async () => {
    const first = await tryTraderLock(connection.db);
    expect(first).toBeDefined();
    expect(await tryTraderLock(connection.db)).toBeUndefined();
    expect(await traderRunning(connection.db)).toBe(true);

    await first?.release();
    expect(await traderRunning(connection.db)).toBe(false);
  });
});

describe('the daily report and status come from the database', () => {
  it('renders equity, entries, candidates, Claude mix, rejections, exits, fees and data health', async () => {
    const db = connection.db;
    // A saved paper account at the starting equity.
    const quotes = new FakeQuotes().set('ETHUSDT', '99.99', '100');
    const clock = new FakeClock(AT);
    const broker = PaperBroker.create(
      brokerDeps(quotes, clock),
      new Decimal('10000'),
    );
    await savePaperSnapshot(db, broker.snapshot());
    expect(await loadPaperSnapshot(db)).toBeDefined();

    const [event] = await db
      .insert(riskEvents)
      .values([
        {
          symbol: 'ETHUSDT',
          kind: 'entry',
          evaluatedAtMs: AT,
          approved: true,
          checkNames: ['ev'],
          checkValues: ['0.1'],
          checkLimits: ['> 0'],
          checkPasses: [true],
        },
        {
          symbol: 'SOLUSDT',
          kind: 'entry',
          evaluatedAtMs: AT,
          approved: false,
          checkNames: ['spread', 'ev'],
          checkValues: ['20', '0.1'],
          checkLimits: ['<= 10', '> 0'],
          checkPasses: [false, true],
        },
      ])
      .returning({ id: riskEvents.id });
    await db.insert(tradeEntryCounter).values({
      symbol: 'ETHUSDT',
      enteredAtMs: AT,
      riskEventId: event?.id ?? '',
    });
    const decision = {
      kind: 'entry',
      requestedAtMs: AT,
      snapshotHash: 'h',
      snapshotVersion: 'snapshot.v1',
      schemaVersion: 'decision.v1',
      snapshot: '{}',
      provider: 'fake',
    };
    await db.insert(claudeDecisions).values([
      {
        ...decision,
        symbol: 'ETHUSDT',
        windowNight: '2026-10-01',
        decision: 'BUY',
        exitReason: 'ok',
        processStarted: true,
      },
      {
        ...decision,
        symbol: 'SOLUSDT',
        windowNight: null,
        decision: 'WAIT',
        exitReason: 'outside_window',
        processStarted: false,
      },
    ]);
    const events = drizzleEventSink(db);
    await events({
      atMs: AT,
      kind: 'candidate',
      symbol: 'ETHUSDT',
      reason: 'opened',
    });
    await events({
      atMs: AT,
      kind: 'candidate',
      symbol: 'SOLUSDT',
      reason: 'claude_WAIT:outside_window',
    });
    await events({
      atMs: AT,
      kind: 'data_health',
      symbol: 'XRPUSDT',
      reason: 'UNKNOWN:missing_bars',
    });
    await events({ atMs: AT, kind: 'tick', reason: 'ok:candidates=2' });

    const rows = await readReportRows(db, DAY, new Decimal('5'), {
      entry: 20,
      reassess: 10,
    });
    const text = renderDailyReport(rows, AT + 1);

    expect(text).toContain('# Daily report 2026-10-02 (UTC)');
    expect(text).toContain('| Equity at end | 10000.00 |');
    expect(text).toContain('| ETHUSDT | 1 |');
    expect(text).toContain('Total: 2.');
    expect(text).toContain('| claude_WAIT | 1 |');
    expect(text).toContain('| BUY | 1 |');
    expect(text).toContain('| outside_window | 1 |');
    expect(text).toContain('| 2026-10-01 | entry | 1 | 20 |');
    expect(text).toContain('Approved: 1. Rejected: 1.');
    expect(text).toContain('| spread | 1 |');
    expect(text).toContain('| XRPUSDT | UNKNOWN:missing_bars | 1 |');

    // Another day sees none of it.
    const other = await readReportRows(db, '2026-10-05', new Decimal('5'), {
      entry: 20,
      reassess: 10,
    });
    expect(other.candidateReasons).toEqual([]);
    expect(other.entrySymbols).toEqual([]);

    await kill(new DrizzleKillSwitchStore(db), 'manual_kill', AT);
    const status = await readStatus(db, AT + 60_000, undefined, {
      entry: 20,
      reassess: 10,
    });
    expect(status).toMatchObject({
      killSwitch: { status: 'ENGAGED', reason: 'manual_kill' },
      equity: { equity: '10000.00' },
      entriesLast24hPerAsset: { ETHUSDT: 1 },
      claudeCalls: { night: '2026-10-01', entry: 1, windowOpen: false },
      dataHealth: {
        incidentsAtLastTick: [
          { symbol: 'XRPUSDT', reason: 'UNKNOWN:missing_bars' },
        ],
      },
    });
  });
});
