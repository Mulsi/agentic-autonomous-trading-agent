import fc from 'fast-check';
import {
  canTransition,
  IllegalTransitionError,
  isTerminal,
  ORDER_STATES,
  transition,
  type OrderState,
} from '../../../src/execution/order-state.js';
import {
  PaperBroker,
  type EntryExitGeometry,
  type OpenRequest,
} from '../../../src/execution/paper-broker.js';
import type { ExitBar } from '../../../src/positions/exits.js';
import { PositionMonitor } from '../../../src/positions/monitor.js';
import type { KillSwitchState } from '../../../src/risk/checks.js';
import {
  entryClientOrderId,
  evaluateEntry,
  type EntryDecision,
} from '../../../src/risk/engine.js';
import {
  flatten,
  kill,
  resume,
  type KillSwitchStore,
} from '../../../src/risk/kill-switch.js';
import { Decimal } from '../../../src/shared/decimal.js';
import {
  brokerDeps,
  FakeClock,
  FakeQuotes,
  NOW_MS,
  POLICY,
  SYMBOL,
  passingInput,
} from '../../fixtures/risk.js';

// M4 S8 and S10: the §29 state machine, idempotent submission, UNKNOWN
// recovery through reconcile(), ledger mismatch pausing entries, the kill
// switch, and exits that run whatever the kill switch, data or identity say.

const MIN = 60_000;
const GEOMETRY: EntryExitGeometry = {
  atr1h: new Decimal('2'),
  trailAfterTp1AtrMultiple: new Decimal('1'),
  timeStopMs: 24 * 60 * MIN,
};
const THRESHOLDS = {
  btcBarDrawdownPct: new Decimal('3'),
  spreadBlowoutBps: new Decimal('50'),
  staleDataMs: 30 * MIN,
};

class MemoryKillSwitch implements KillSwitchStore {
  state: KillSwitchState = { status: 'OFF' };
  read(): Promise<KillSwitchState> {
    return Promise.resolve(this.state);
  }
  write(engaged: boolean, reason: string): Promise<void> {
    this.state = engaged ? { status: 'ENGAGED', reason } : { status: 'OFF' };
    return Promise.resolve();
  }
}

interface World {
  broker: PaperBroker;
  quotes: FakeQuotes;
  clock: FakeClock;
}

function world(): World {
  const quotes = new FakeQuotes()
    .set(SYMBOL, '99.99', '100')
    .set('SOLUSDT', '99.99', '100')
    .set('BTCUSDT', '59999', '60000');
  const clock = new FakeClock();
  const broker = PaperBroker.create(
    brokerDeps(quotes, clock),
    POLICY.sizing.paper_starting_equity_usdt,
  );
  return { broker, quotes, clock };
}

/** A risk_events uuid per test label (`e1` -> 00000001-...). */
function rid(label: string): string {
  return `${label.slice(1).padStart(8, '0')}-0000-4000-8000-000000000000`;
}

/** The client order id the broker derives for a label's approval. */
function cid(label: string): string {
  return entryClientOrderId(rid(label));
}

function requestFrom(
  decision: EntryDecision,
  label: string,
  geometry = GEOMETRY,
): OpenRequest {
  return {
    approval: { decision, riskEventId: rid(label) },
    geometry,
    stepSize: new Decimal('0.001'),
  };
}

/** Risk-approves and opens an entry on `symbol` at the fixture prices. */
async function enter(
  w: World,
  id: string,
  symbol = SYMBOL,
  geometry = GEOMETRY,
) {
  return w.broker.openPosition(entryRequest(w, id, symbol, geometry));
}

/** The risk-approved open request, so a test can submit it twice. */
function entryRequest(
  { broker }: World,
  id: string,
  symbol = SYMBOL,
  geometry = GEOMETRY,
): OpenRequest {
  const decision = evaluateEntry(
    passingInput({
      symbol,
      positions: broker.exposures(),
      unknownOrders: broker.unknownOrderCount(),
      ledger: broker.ledgerStatus(),
    }),
    POLICY,
  );
  if (decision.plan === undefined) throw new Error(decision.failed.join());
  return requestFrom(decision, id, geometry);
}

function bar(
  open: string,
  high: string,
  low: string,
  close: string,
  n = 0,
): ExitBar {
  return {
    openTimeMs: NOW_MS + n * 15 * MIN,
    closeMs: NOW_MS + (n + 1) * 15 * MIN,
    open: new Decimal(open),
    high: new Decimal(high),
    low: new Decimal(low),
    close: new Decimal(close),
  };
}

describe('the master §29 order state machine', () => {
  it.each([
    ['PROPOSED', 'RISK_CHECK'],
    ['RISK_CHECK', 'APPROVED'],
    ['RISK_CHECK', 'REJECTED'],
    ['APPROVED', 'SUBMITTING'],
    ['SUBMITTING', 'ACKNOWLEDGED'],
    ['SUBMITTING', 'UNKNOWN'],
    ['ACKNOWLEDGED', 'PARTIALLY_FILLED'],
    ['PARTIALLY_FILLED', 'FILLED'],
    ['FILLED', 'POSITION_ACTIVE'],
    ['ACKNOWLEDGED', 'CANCEL_REQUESTED'],
    ['CANCEL_REQUESTED', 'CANCELLED'],
    ['ACKNOWLEDGED', 'EXPIRED'],
    ['SUBMITTING', 'FAILED'],
  ] as const)('%s -> %s is legal', (from, to) => {
    expect(transition(from, to)).toBe(to);
  });

  it.each([
    ['PROPOSED', 'FILLED'],
    ['FILLED', 'ACKNOWLEDGED'],
    ['POSITION_ACTIVE', 'CANCELLED'],
    ['CANCELLED', 'ACKNOWLEDGED'],
    ['REJECTED', 'APPROVED'],
    ['SUBMITTING', 'POSITION_ACTIVE'],
    ['UNKNOWN', 'FILLED'],
    ['UNKNOWN', 'SUBMITTING'],
  ] as const)('%s -> %s is illegal', (from, to) => {
    expect(() => transition(from, to)).toThrow(IllegalTransitionError);
  });

  it('terminal states have no move, and UNKNOWN leaves only through reconciliation', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ORDER_STATES),
        fc.constantFrom(...ORDER_STATES),
        (from: OrderState, to: OrderState) => {
          if (isTerminal(from)) expect(canTransition(from, to)).toBe(false);
          if (from === 'UNKNOWN') {
            expect(canTransition(from, to, 'normal')).toBe(false);
            if (to === 'SUBMITTING' || to === 'UNKNOWN') {
              expect(canTransition(from, to, 'reconcile')).toBe(false);
            }
          }
        },
      ),
    );
  });

  it('an entry goes to POSITION_ACTIVE with a resident stop and two targets', async () => {
    const w = world();
    const order = await enter(w, 'e1');

    expect(order.state).toBe('POSITION_ACTIVE');
    const resting = await w.broker.getOpenOrders(SYMBOL);
    expect(
      resting.map((o) => [o.type, o.state, o.triggerPrice?.toFixed()]),
    ).toEqual([
      ['STOP', 'ACKNOWLEDGED', '96'],
      ['TARGET', 'ACKNOWLEDGED', '107'],
      ['TARGET', 'ACKNOWLEDGED', '112'],
    ]);
    expect(w.broker.ledgerStatus()).toEqual({ clean: true, problems: [] });
  });
});

describe('idempotent client order ids', () => {
  it('resubmitting an id returns the first order and fills nothing more', async () => {
    const w = world();
    const request = entryRequest(w, 'e1');
    const first = await w.broker.openPosition(request);
    const cash = (await w.broker.getBalances()).cash;

    const again = await w.broker.openPosition(request);

    expect(again).toBe(first);
    expect(await w.broker.getFills(cid('e1'))).toHaveLength(1);
    expect((await w.broker.getBalances()).cash.eq(cash)).toBe(true);
    expect(
      await w.broker.submitOrder({
        clientOrderId: cid('e1'),
        symbol: SYMBOL,
        side: 'BUY',
        type: 'MARKET',
        quantity: new Decimal('1'),
      }),
    ).toBe(first);
  });
});

describe('UNKNOWN blocks entries until reconcile() clears it', () => {
  it('a lost acknowledgement of an executed entry is recovered, not retried', async () => {
    const w = world();
    const request = entryRequest(w, 'e1');
    w.broker.injectUnknownOnNextMarketOrder('executed');

    const lost = await w.broker.openPosition(request);
    expect(lost.state).toBe('UNKNOWN');
    expect(w.broker.entriesPaused()).toBe(true);
    // The engine rejects; the broker refuses on its own too.
    expect(
      evaluateEntry(
        passingInput({ symbol: 'SOLUSDT', unknownOrders: 1 }),
        POLICY,
      ).failed,
    ).toContain('no_unknown_orders');
    const decision = evaluateEntry(passingInput({ symbol: 'SOLUSDT' }), POLICY);
    const refused = await w.broker.openPosition(requestFrom(decision, 'e2'));
    expect(refused.state).toBe('REJECTED');
    expect(refused.reason).toBe('entries_paused');
    // Resubmitting the UNKNOWN id is not a retry: the same order comes back.
    expect(await w.broker.openPosition(request)).toEqual(lost);
    expect(await w.broker.getFills(cid('e1'))).toEqual([]);

    const report = w.broker.reconcile();

    expect(report.resolved).toEqual([
      { clientOrderId: cid('e1'), to: 'POSITION_ACTIVE' },
    ]);
    expect(report.ledger.clean).toBe(true);
    expect(w.broker.entriesPaused()).toBe(false);
    expect(w.broker.positionFor(SYMBOL)?.quantity.toFixed()).toBe('6.172');
    expect(await w.broker.getOpenOrders(SYMBOL)).toHaveLength(3);
  });

  it('an order the venue never saw reconciles to FAILED with nothing held', async () => {
    const w = world();
    w.broker.injectUnknownOnNextMarketOrder('not_executed');
    await enter(w, 'e1');

    expect(w.broker.reconcile().resolved).toEqual([
      { clientOrderId: cid('e1'), to: 'FAILED' },
    ]);
    expect(w.broker.openPositions()).toEqual([]);
    expect((await w.broker.getBalances()).cash.toFixed()).toBe('10000');
    expect(w.broker.entriesPaused()).toBe(false);
  });
});

describe('a ledger mismatch pauses entries', () => {
  it('cash that does not match the fills makes the ledger unclean', async () => {
    const w = world();
    await enter(w, 'e1');
    const snapshot = w.broker.snapshot();
    const tampered = PaperBroker.fromSnapshot(brokerDeps(w.quotes, w.clock), {
      ...snapshot,
      account: { ...snapshot.account, cash: snapshot.account.cash.plus(1) },
    });

    expect(tampered.ledgerStatus().clean).toBe(false);
    expect(tampered.entriesPaused()).toBe(true);
    expect(
      evaluateEntry(
        passingInput({ symbol: 'SOLUSDT', ledger: tampered.ledgerStatus() }),
        POLICY,
      ).failed,
    ).toContain('reconciliation');
    const decision = evaluateEntry(passingInput({ symbol: 'SOLUSDT' }), POLICY);
    const refused = await tampered.openPosition(requestFrom(decision, 'e2'));
    expect(refused.reason).toBe('entries_paused');

    // Exits are not paused.
    await tampered.onQuote(SYMBOL, new Decimal('95'), NOW_MS + MIN);
    expect(tampered.openPositions()).toEqual([]);
  });

  it('a position whose fills do not sum to its quantity is a mismatch', async () => {
    const w = world();
    await enter(w, 'e1');
    const snapshot = w.broker.snapshot();
    const tampered = PaperBroker.fromSnapshot(brokerDeps(w.quotes, w.clock), {
      ...snapshot,
      positions: snapshot.positions.map((p) => ({
        ...p,
        quantity: p.quantity.plus(1),
      })),
    });

    expect(tampered.ledgerStatus().problems.join()).toContain('!= fills');
    expect(tampered.entriesPaused()).toBe(true);
  });
});

describe('the kill switch', () => {
  it('latches: a second kill keeps the first reason, and only resume clears it', async () => {
    const store = new MemoryKillSwitch();

    await kill(store, 'first', NOW_MS);
    await kill(store, 'second', NOW_MS + 1);
    expect(await store.read()).toEqual({ status: 'ENGAGED', reason: 'first' });

    await resume(store, 'checked', NOW_MS + 2);
    expect(await store.read()).toEqual({ status: 'OFF' });
  });

  it('blocks entries', async () => {
    const store = new MemoryKillSwitch();
    await kill(store, 'test', NOW_MS);

    const decision = evaluateEntry(
      passingInput({ killSwitch: await store.read() }),
      POLICY,
    );

    expect(decision.approved).toBe(false);
    expect(decision.failed).toEqual(['kill_switch']);
  });

  it('flatten engages the switch and closes every position through the broker', async () => {
    const w = world();
    await enter(w, 'e1');
    await enter(w, 'e2', 'SOLUSDT');
    const store = new MemoryKillSwitch();

    const report = await flatten(store, w.broker, 'operator', NOW_MS + MIN);

    expect(report.killEngaged).toBe(true);
    expect(report.closed.map((o) => o?.state)).toEqual(['FILLED', 'FILLED']);
    expect(w.broker.openPositions()).toEqual([]);
    expect(await w.broker.getOpenOrders()).toEqual([]);
    expect((await store.read()).status).toBe('ENGAGED');
    expect(w.broker.ledgerStatus().clean).toBe(true);
    expect((await w.broker.getBalances()).holdings.size).toBe(0);
  });
});

describe('exits are allowed while the kill switch is on, data is UNKNOWN or the identity is UNKNOWN', () => {
  /** A held position, then kill on, an UNKNOWN order, and entries refused for identity and data. */
  async function hostile(geometry = GEOMETRY) {
    const w = world();
    await enter(w, 'e1', SYMBOL, geometry);
    const store = new MemoryKillSwitch();
    await kill(store, 'test', NOW_MS);
    w.broker.injectUnknownOnNextMarketOrder('not_executed');
    await enter(w, 'e2', 'SOLUSDT');
    expect(w.broker.unknownOrderCount()).toBe(1);
    expect(
      evaluateEntry(
        passingInput({
          symbol: 'XRPUSDT',
          killSwitch: await store.read(),
          dataHealth: 'UNKNOWN',
          identity: { status: 'UNKNOWN', reason: 'mismatch' },
        }),
        POLICY,
      ).failed,
    ).toEqual(['identity', 'data_health', 'kill_switch']);
    const monitor = new PositionMonitor({
      broker: w.broker,
      quotes: w.quotes,
      thresholds: THRESHOLDS,
      clock: w.clock.read,
    });
    return { ...w, monitor };
  }

  it('the resident stop fills between bars', async () => {
    const h = await hostile();
    h.quotes.set(SYMBOL, '95.9', '96');

    await h.monitor.tick();

    expect(h.broker.openPositions()).toEqual([]);
    const position = h.broker
      .snapshot()
      .positions.find((p) => p.id === cid('e1'));
    expect(position?.closeReason).toBe('stop');
  });

  it('exits.ts runs on the closed bar: stop first when a bar touches stop and TP1', async () => {
    const h = await hostile();

    await h.monitor.onClosedBar(SYMBOL, bar('100', '108', '95', '100'));

    expect(h.broker.openPositions()).toEqual([]);
    expect(h.broker.snapshot().positions[0]?.closeReason).toBe('stop');
  });

  it('TP1 then the time stop, with no Claude anywhere', async () => {
    const h = await hostile({ ...GEOMETRY, timeStopMs: 30 * MIN });

    await h.monitor.onClosedBar(SYMBOL, bar('100', '107.5', '99', '107'));
    expect(h.broker.positionFor(SYMBOL)?.quantity.toFixed()).toBe('3.086');
    await h.monitor.onClosedBar(SYMBOL, bar('107', '107.2', '106', '106.5', 1));

    expect(h.broker.openPositions()).toEqual([]);
    expect(h.broker.snapshot().positions[0]?.closeReason).toBe('time_stop');
    expect(h.broker.ledgerStatus().clean).toBe(true);
  });

  it.each([
    ['a BTC bar that falls 3%', 'emergency_btc_drawdown'],
    ['a spread blowout', 'emergency_spread'],
    ['stale data on the held asset', 'emergency_stale_data'],
  ])('%s closes the position (%s)', async (_label, reason) => {
    const h = await hostile();
    if (reason === 'emergency_btc_drawdown') {
      await h.monitor.onClosedBar(
        'BTCUSDT',
        bar('60000', '60000', '58200', '58500'),
      );
    } else if (reason === 'emergency_spread') {
      h.quotes.set(SYMBOL, '99', '100');
      await h.monitor.tick();
    } else {
      h.clock.nowMs += 31 * MIN;
      await h.monitor.tick();
    }

    expect(h.broker.openPositions()).toEqual([]);
    expect(h.broker.snapshot().positions[0]?.closeReason).toBe(reason);
  });
});

describe('round 2: entries only at the approved price, through a recorded approval', () => {
  it('B2: an ask that rose after approval is refused, and nothing fills', async () => {
    const w = world();
    const request = entryRequest(w, 'e1');
    w.quotes.set(SYMBOL, '100', '100.01');

    const order = await w.broker.openPosition(request);

    expect(order.state).toBe('REJECTED');
    expect(order.reason).toBe('price_moved');
    expect(await w.broker.getFills()).toEqual([]);
    expect((await w.broker.getBalances()).cash.toFixed()).toBe('10000');
    expect(w.broker.openPositions()).toEqual([]);
  });

  it('submitOrder refuses a buy, and openPosition refuses an unapproved or unrecorded plan', async () => {
    const w = world();
    const rejected = evaluateEntry(
      passingInput({ entriesLast24h: 48 }),
      POLICY,
    );
    const approved = evaluateEntry(passingInput(), POLICY);

    await expect(
      w.broker.submitOrder({
        clientOrderId: 'buy1',
        symbol: SYMBOL,
        side: 'BUY',
        type: 'MARKET',
        quantity: new Decimal('1'),
      }),
    ).rejects.toThrow('openPosition');
    await expect(
      w.broker.openPosition(requestFrom(rejected, 'e1')),
    ).rejects.toThrow('approved plan');
    await expect(
      w.broker.openPosition({
        ...requestFrom(approved, 'e1'),
        approval: { decision: approved, riskEventId: undefined },
      }),
    ).rejects.toThrow('recorded risk event');
    expect(await w.broker.getFills()).toEqual([]);
  });
});

describe('round 2: exits reconcile an UNKNOWN order first and never sell twice', () => {
  it('B3: an UNKNOWN sell that executed is settled, not re-sent', async () => {
    const w = world();
    await enter(w, 'e1');
    const monitor = new PositionMonitor({
      broker: w.broker,
      quotes: w.quotes,
      thresholds: THRESHOLDS,
      clock: w.clock.read,
    });
    w.clock.nowMs += 31 * MIN;
    w.broker.injectUnknownOnNextMarketOrder('executed');

    await monitor.tick();
    expect(w.broker.unknownOrderCount()).toBe(1);
    expect(w.broker.positionFor(SYMBOL)?.quantity.toFixed()).toBe('6.172');

    await monitor.tick();
    await w.broker.onQuote(SYMBOL, new Decimal('90'), w.clock.nowMs);
    w.broker.reconcile();

    const sells = (await w.broker.getFills()).filter((f) => f.side === 'SELL');
    expect(sells).toHaveLength(1);
    expect(sells[0]?.quantity.toFixed()).toBe('6.172');
    const position = w.broker.snapshot().positions[0];
    expect(position?.status).toBe('CLOSED');
    expect(position?.quantity.isZero()).toBe(true);
    expect(w.broker.unknownOrderCount()).toBe(0);
    expect(w.broker.ledgerStatus()).toEqual({ clean: true, problems: [] });
  });
});

describe('round 2: flatten and the monitor keep exiting through failures', () => {
  it('B4: flatten closes every position when the kill switch write fails, and reports it', async () => {
    const w = world();
    await enter(w, 'e1');
    await enter(w, 'e2', 'SOLUSDT');
    const broken: KillSwitchStore = {
      read: () => Promise.resolve({ status: 'OFF' }),
      write: () => Promise.reject(new Error('database down')),
    };

    const report = await flatten(broken, w.broker, 'operator', NOW_MS + MIN);

    expect(report.killEngaged).toBe(false);
    expect(report.killError).toBeInstanceOf(Error);
    expect(report.closed.map((o) => o?.state)).toEqual(['FILLED', 'FILLED']);
    expect(w.broker.openPositions()).toEqual([]);
  });

  it('one throwing quote does not skip the exits of the other positions', async () => {
    const w = world();
    await enter(w, 'e1');
    await enter(w, 'e2', 'SOLUSDT');
    const throwing = {
      bookTicker: (symbol: string) =>
        symbol === SYMBOL
          ? Promise.reject(new Error('weights.bookTicker is not configured'))
          : w.quotes.bookTicker(symbol),
    };
    const monitor = new PositionMonitor({
      broker: w.broker,
      quotes: throwing,
      thresholds: THRESHOLDS,
      clock: w.clock.read,
    });
    w.quotes.set('SOLUSDT', '95.9', '96');

    const report = await monitor.tick();

    expect(report.errors.map((e) => e.positionId)).toEqual([cid('e1')]);
    expect(w.broker.positionFor('SOLUSDT')).toBeUndefined();
    expect(w.broker.positionFor(SYMBOL)).toBeDefined();
  });
});
