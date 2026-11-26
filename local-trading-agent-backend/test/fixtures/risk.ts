import type {
  BrokerQuote,
  PaperBrokerDeps,
  QuoteSource,
} from '../../src/execution/paper-broker.js';
import type { EntryRiskInput } from '../../src/risk/checks.js';
import { loadRiskPolicy, type RiskPolicy } from '../../src/risk/policy.js';
import { Decimal } from '../../src/shared/decimal.js';
import {
  FAMILY_GROUP,
  type Signal,
  type SignalFamily,
} from '../../src/signals/types.js';
import { PAPER_COSTS } from '../../src/stats/fill-model.js';

// M4 fixtures: one entry that passes every hard check, built from the
// committed RISK_POLICY.yaml, plus a fake quote source. No network.

export const POLICY: RiskPolicy = loadRiskPolicy();

/** 2026-10-02 12:00 UTC. */
export const NOW_MS = Date.UTC(2026, 9, 2, 12, 0, 0);
export const SYMBOL = 'ETHUSDT';
export const STRATEGY_VERSION = 'trend_continuation-m2-1';

function signal(name: string, family: SignalFamily): Signal {
  return {
    name,
    family,
    group: FAMILY_GROUP[family],
    direction: 'bullish',
    strength: 1,
    value: null,
    timeframe: '15m',
    asOfMs: NOW_MS - 60_000,
    validUntilMs: NOW_MS + 15 * 60_000,
    version: 'fixture-1',
  };
}

/** 5 counted signals, 4 families, 2 groups (price and flow). */
export const PASSING_SIGNALS: readonly Signal[] = [
  signal('trend_a', 'trend'),
  signal('trend_b', 'trend'),
  signal('momentum_a', 'momentum'),
  signal('structure_a', 'structure'),
  signal('flow_a', 'order_flow'),
];

/**
 * Ask 100, bid 99.99 (1 bps). Expected fill 100.05 after 5 bps slippage.
 * Stop 96 (2.025 ATR at ATR 2), TP1 107 (R:R 1.73), TP2 112.
 */
export function passingInput(
  overrides: Partial<EntryRiskInput> = {},
): EntryRiskInput {
  return {
    nowMs: NOW_MS,
    symbol: SYMBOL,
    strategyVersion: STRATEGY_VERSION,
    identity: { status: 'VERIFIED', marker: 'fixture-marker' },
    dataHealth: 'OK',
    supportBars: [
      {
        timeframe: '15m',
        openTimeMs: NOW_MS - 15 * 60_000,
        outlierChecked: true,
        quarantined: false,
        unjudged: false,
      },
    ],
    marketRegime: 'STRONG_BULL',
    assetRegime: 'WEAK_BULL',
    quote: { bid: new Decimal('99.99'), ask: new Decimal('100') },
    signals: PASSING_SIGNALS,
    stats: [
      {
        strategyVersion: STRATEGY_VERSION,
        split: 'train',
        windowFilter: 'd14',
        marketRegime: 'STRONG_BULL',
        assetRegime: 'WEAK_BULL',
        n: 50,
        expectancyGrossR: new Decimal('0.5'),
        expectancyR: new Decimal('0.4'),
        costModelVersion: PAPER_COSTS.version,
      },
    ],
    geometry: {
      stop: new Decimal('96'),
      tp1: new Decimal('107'),
      tp2: new Decimal('112'),
      atr1h: new Decimal('2'),
    },
    filters: {
      tickSize: new Decimal('0.01'),
      stepSize: new Decimal('0.001'),
      minQty: new Decimal('0.001'),
      maxQty: new Decimal('9000'),
      minNotional: new Decimal('5'),
    },
    account: {
      equity: new Decimal('10000'),
      cash: new Decimal('10000'),
      dayStartEquity: new Decimal('10000'),
    },
    positions: [],
    entriesLast24h: 0,
    lastStopOutMs: undefined,
    unknownOrders: 0,
    ledger: { clean: true, problems: [] },
    killSwitch: { status: 'OFF' },
    ...overrides,
  };
}

/** A quote source a test moves by hand. `down` makes every call UNKNOWN. */
export class FakeQuotes implements QuoteSource {
  readonly quotes = new Map<string, { bid: Decimal; ask: Decimal }>();
  down = false;
  calls = 0;

  set(symbol: string, bid: string, ask: string): this {
    this.quotes.set(symbol, { bid: new Decimal(bid), ask: new Decimal(ask) });
    return this;
  }

  bookTicker(
    symbol: string,
  ): Promise<BrokerQuote | { readonly status: 'UNKNOWN' }> {
    this.calls += 1;
    const quote = this.quotes.get(symbol);
    if (this.down || quote === undefined) {
      return Promise.resolve({ status: 'UNKNOWN' });
    }
    return Promise.resolve({ status: 'OK', ...quote });
  }
}

/** A hand-moved clock. */
export class FakeClock {
  constructor(public nowMs: number = NOW_MS) {}
  readonly read = (): number => this.nowMs;
}

export function brokerDeps(
  quotes: FakeQuotes,
  clock: FakeClock,
): PaperBrokerDeps {
  return {
    quotes,
    clock: clock.read,
    costs: {
      slippageBps: POLICY.execution.paper_slippage_bps,
      takerFeeBps: POLICY.execution.paper_taker_fee_bps,
    },
  };
}
