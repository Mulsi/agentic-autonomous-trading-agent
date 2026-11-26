import fc from 'fast-check';
import {
  countEntriesInWindow,
  ENTRY_CHECKS,
  ENTRY_WINDOW_MS,
  type CheckName,
  type EntryRiskInput,
} from '../../../src/risk/checks.js';
import { evaluateEntry, evaluateExit } from '../../../src/risk/engine.js';
import { Decimal } from '../../../src/shared/decimal.js';
import {
  NOW_MS,
  PASSING_SIGNALS,
  POLICY,
  SYMBOL,
  passingInput,
} from '../../fixtures/risk.js';

// M4 S7: no input is approved when any hard check fails; UNKNOWN identity,
// data, order or regime blocks entries; unverified candles block entries;
// the 48-entry window boundary; exits are always approved.

type Mutation = readonly [
  label: string,
  expected: CheckName,
  change: (input: EntryRiskInput) => EntryRiskInput,
];

const bar = passingInput().supportBars[0];
if (bar === undefined) throw new Error('fixture has a support bar');

/** Each mutation breaks one hard check of the passing fixture. */
const MUTATIONS: readonly Mutation[] = [
  [
    'identity not configured',
    'identity',
    (i) => ({
      ...i,
      identity: { status: 'UNKNOWN', reason: 'not_configured' },
    }),
  ],
  [
    'identity mismatch',
    'identity',
    (i) => ({
      ...i,
      identity: { status: 'UNKNOWN', reason: 'mismatch', marker: 'other' },
    }),
  ],
  [
    'identity missing marker',
    'identity',
    (i) => ({
      ...i,
      identity: { status: 'UNKNOWN', reason: 'missing_marker' },
    }),
  ],
  ['data STALE', 'data_health', (i) => ({ ...i, dataHealth: 'STALE' })],
  ['data UNKNOWN', 'data_health', (i) => ({ ...i, dataHealth: 'UNKNOWN' })],
  [
    'outlier_checked false',
    'candles_verified',
    (i) => ({ ...i, supportBars: [{ ...bar, outlierChecked: false }] }),
  ],
  [
    'quarantine row for the slot',
    'candles_verified',
    (i) => ({ ...i, supportBars: [{ ...bar, quarantined: true }] }),
  ],
  [
    'only unjudged support',
    'candles_verified',
    (i) => ({ ...i, supportBars: [{ ...bar, unjudged: true }] }),
  ],
  ['no support bars', 'candles_verified', (i) => ({ ...i, supportBars: [] })],
  [
    'market regime UNKNOWN',
    'market_regime',
    (i) => ({ ...i, marketRegime: 'UNKNOWN' }),
  ],
  [
    'market regime RANGE',
    'market_regime',
    (i) => ({ ...i, marketRegime: 'RANGE' }),
  ],
  [
    'asset regime UNKNOWN',
    'asset_regime',
    (i) => ({ ...i, assetRegime: 'UNKNOWN' }),
  ],
  [
    'asset regime STRONG_BEAR',
    'asset_regime',
    (i) => ({ ...i, assetRegime: 'STRONG_BEAR' }),
  ],
  ['no quote', 'spread', (i) => ({ ...i, quote: undefined })],
  [
    'spread 100 bps',
    'spread',
    (i) => ({
      ...i,
      quote: { bid: new Decimal('99'), ask: new Decimal('100') },
    }),
  ],
  [
    '4 signals',
    'gate',
    (i) => ({ ...i, signals: PASSING_SIGNALS.slice(0, 4) }),
  ],
  [
    'price group only',
    'gate',
    (i) => ({
      ...i,
      signals: PASSING_SIGNALS.filter((s) => s.group === 'price'),
    }),
  ],
  [
    'stale signals',
    'gate',
    (i) => ({
      ...i,
      signals: PASSING_SIGNALS.map((s) => ({ ...s, validUntilMs: NOW_MS })),
    }),
  ],
  [
    'a bearish signal claimed as counted',
    'gate',
    (i) => ({
      ...i,
      signals: PASSING_SIGNALS.map((s, n) =>
        n === 4 ? { ...s, direction: 'bearish' as const } : s,
      ),
    }),
  ],
  [
    'thin stats bucket (29)',
    'ev',
    (i) => ({ ...i, stats: i.stats.map((r) => ({ ...r, n: 29 })) }),
  ],
  ['no stats bucket', 'ev', (i) => ({ ...i, stats: [] })],
  [
    'negative EV',
    'ev',
    (i) => ({
      ...i,
      stats: i.stats.map((r) => ({
        ...r,
        expectancyGrossR: new Decimal('0.01'),
      })),
    }),
  ],
  [
    'TP1 too close',
    'reward_risk',
    (i) => ({ ...i, geometry: { ...i.geometry, tp1: new Decimal('102') } }),
  ],
  [
    'stop too tight',
    'stop_geometry',
    (i) => ({ ...i, geometry: { ...i.geometry, stop: new Decimal('99') } }),
  ],
  [
    'stop above entry',
    'stop_geometry',
    (i) => ({ ...i, geometry: { ...i.geometry, stop: new Decimal('101') } }),
  ],
  [
    'asset exposure over 20%',
    'asset_exposure',
    (i) => ({
      ...i,
      positions: [{ symbol: SYMBOL, notional: new Decimal('2500') }],
    }),
  ],
  [
    'total exposure over 60%',
    'total_exposure',
    (i) => ({
      ...i,
      positions: [
        { symbol: 'BTCUSDT', notional: new Decimal('3300') },
        { symbol: 'SOLUSDT', notional: new Decimal('3300') },
      ],
    }),
  ],
  [
    '3 open positions',
    'max_concurrent_positions',
    (i) => ({
      ...i,
      positions: ['BTCUSDT', 'SOLUSDT', 'XRPUSDT'].map((symbol) => ({
        symbol,
        notional: new Decimal('10'),
      })),
    }),
  ],
  [
    'already holding the asset',
    'one_position_per_asset',
    (i) => ({
      ...i,
      positions: [{ symbol: SYMBOL, notional: new Decimal('10') }],
    }),
  ],
  [
    'daily loss 1.5%',
    'daily_loss',
    (i) => ({ ...i, account: { ...i.account, equity: new Decimal('9850') } }),
  ],
  ['48 entries in 24h', 'entry_counter', (i) => ({ ...i, entriesLast24h: 48 })],
  [
    'stopped out 119 min ago',
    'cooldown',
    (i) => ({ ...i, lastStopOutMs: NOW_MS - 119 * 60_000 }),
  ],
  [
    'an UNKNOWN order',
    'no_unknown_orders',
    (i) => ({ ...i, unknownOrders: 1 }),
  ],
  [
    'ledger mismatch',
    'reconciliation',
    (i) => ({ ...i, ledger: { clean: false, problems: ['cash'] } }),
  ],
  [
    'kill switch engaged',
    'kill_switch',
    (i) => ({ ...i, killSwitch: { status: 'ENGAGED', reason: 'test' } }),
  ],
  [
    'kill switch UNKNOWN',
    'kill_switch',
    (i) => ({ ...i, killSwitch: { status: 'UNKNOWN' } }),
  ],
  [
    'no exchange filters',
    'exchange_filters',
    (i) => ({ ...i, filters: undefined }),
  ],
  [
    'below min notional',
    'exchange_filters',
    (i) => ({
      ...i,
      filters:
        i.filters === undefined
          ? undefined
          : { ...i.filters, minNotional: new Decimal('1000000') },
    }),
  ],
  [
    'no cash',
    'exchange_filters',
    (i) => ({ ...i, account: { ...i.account, cash: new Decimal('0') } }),
  ],
];

describe('the passing fixture', () => {
  it('passes every hard check and gets the engine quantity', () => {
    const decision = evaluateEntry(passingInput(), POLICY);

    expect(decision.failed).toEqual([]);
    expect(decision.approved).toBe(true);
    expect(decision.checks.map((c) => c.check)).toEqual([...ENTRY_CHECKS]);
    // Master §20: 10000 x 0.0025 / (100.05 - 96), down to the 0.001 lot step.
    expect(decision.plan?.quantity.toFixed()).toBe('6.172');
    expect(decision.plan?.expectedEntryPrice.toFixed()).toBe('100.05');
  });
});

describe('each hard check rejects on its own', () => {
  it.each(MUTATIONS)('%s fails %s', (_label, expected, change) => {
    const decision = evaluateEntry(change(passingInput()), POLICY);

    expect(decision.approved).toBe(false);
    expect(decision.plan).toBeUndefined();
    expect(decision.failed).toContain(expected);
  });
});

describe('property: no input is approved when any hard check fails', () => {
  it('any non-empty set of failures is rejected', () => {
    fc.assert(
      fc.property(
        fc.subarray([...MUTATIONS], { minLength: 1 }),
        (mutations) => {
          const input = mutations.reduce(
            (acc, [, , change]) => change(acc),
            passingInput(),
          );
          const decision = evaluateEntry(input, POLICY);
          expect(decision.approved).toBe(false);
          expect(decision.failed.length).toBeGreaterThan(0);
        },
      ),
    );
  });

  it('approved implies every check ran and passed, for arbitrary inputs', () => {
    const decimal = fc
      .integer({ min: 0, max: 2_000_000 })
      .map((n) => new Decimal(n).div(100));
    fc.assert(
      fc.property(
        fc.record({
          bid: decimal,
          ask: decimal,
          stop: decimal,
          tp1: decimal,
          tp2: decimal,
          atr: decimal,
          equity: decimal,
          cash: decimal,
          dayStart: decimal,
          entries: fc.integer({ min: 0, max: 60 }),
          unknown: fc.integer({ min: 0, max: 2 }),
          n: fc.integer({ min: 0, max: 60 }),
          gross: fc
            .integer({ min: -100, max: 100 })
            .map((x) => new Decimal(x).div(100)),
          health: fc.constantFrom(
            'OK' as const,
            'STALE' as const,
            'UNKNOWN' as const,
          ),
          regime: fc.constantFrom(
            'STRONG_BULL' as const,
            'RANGE' as const,
            'UNKNOWN' as const,
          ),
          kill: fc.constantFrom('OFF' as const, 'UNKNOWN' as const),
          clean: fc.boolean(),
          signals: fc.subarray([...PASSING_SIGNALS]),
        }),
        (r) => {
          const base = passingInput();
          const decision = evaluateEntry(
            {
              ...base,
              quote: { bid: r.bid, ask: r.ask },
              geometry: { stop: r.stop, tp1: r.tp1, tp2: r.tp2, atr1h: r.atr },
              account: {
                equity: r.equity,
                cash: r.cash,
                dayStartEquity: r.dayStart,
              },
              entriesLast24h: r.entries,
              unknownOrders: r.unknown,
              stats: base.stats.map((s) => ({
                ...s,
                n: r.n,
                expectancyGrossR: r.gross,
              })),
              dataHealth: r.health,
              marketRegime: r.regime,
              killSwitch: { status: r.kill },
              ledger: { clean: r.clean, problems: r.clean ? [] : ['x'] },
              signals: r.signals,
            },
            POLICY,
          );
          const allPassed =
            decision.checks.every((c) => c.pass) &&
            ENTRY_CHECKS.every((name) =>
              decision.checks.some((c) => c.check === name),
            );
          if (!allPassed) expect(decision.approved).toBe(false);
          if (decision.approved) {
            expect(decision.plan?.quantity.greaterThan(0)).toBe(true);
          }
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe('UNKNOWN identity, data, order or regime blocks entries', () => {
  it.each([
    ['identity', { identity: { status: 'UNKNOWN', reason: 'unreadable' } }],
    ['data', { dataHealth: 'UNKNOWN' }],
    ['order', { unknownOrders: 1 }],
    ['market regime', { marketRegime: 'UNKNOWN' }],
    ['asset regime', { assetRegime: 'UNKNOWN' }],
  ] as const)('UNKNOWN %s rejects', (_label, override) => {
    expect(evaluateEntry(passingInput(override), POLICY).approved).toBe(false);
  });
});

describe('the rolling 24h entry window (master §22)', () => {
  it('an entry 23:59:59.999 old counts; one exactly 24:00 old does not', () => {
    expect(countEntriesInWindow([NOW_MS - ENTRY_WINDOW_MS + 1], NOW_MS)).toBe(
      1,
    );
    expect(countEntriesInWindow([NOW_MS - ENTRY_WINDOW_MS], NOW_MS)).toBe(0);
    // Round 2 (B1): an entry stamped after nowMs still counts.
    expect(countEntriesInWindow([NOW_MS + 5_000], NOW_MS)).toBe(1);
  });

  it('47 entries allow one more; 48 reject', () => {
    expect(
      evaluateEntry(passingInput({ entriesLast24h: 47 }), POLICY).approved,
    ).toBe(true);
    expect(
      evaluateEntry(passingInput({ entriesLast24h: 48 }), POLICY).failed,
    ).toEqual(['entry_counter']);
  });
});

describe('exits skip entry checks and are always allowed', () => {
  it('evaluateExit approves with no checks', () => {
    const decision = evaluateExit({
      symbol: SYMBOL,
      reason: 'stop',
      atMs: NOW_MS,
    });

    expect(decision.approved).toBe(true);
    expect(decision.checks).toEqual([]);
  });
});
