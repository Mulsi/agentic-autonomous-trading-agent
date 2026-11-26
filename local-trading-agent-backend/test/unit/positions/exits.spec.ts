import {
  EXIT_PARAMS,
  openPosition,
  updateOnBar,
  type ExitBar,
  type PositionState,
} from '../../../src/positions/exits.js';
import { Decimal } from '../../../src/shared/decimal.js';
import { PAPER_COSTS, settleTrade } from '../../../src/stats/fill-model.js';

// M3 item 1: deterministic exits over 15m bars. Entry 100, stop 95 (1R = 5),
// TP1 107.5 (1.5R), TP2 115 (3R), trail 2 x ATR 2 = 4, time stop 96 bars.

const M15 = 15 * 60 * 1000;
const T0 = Date.UTC(2026, 0, 5, 12);
const d = (value: number | string): Decimal => new Decimal(value);

const GEOMETRY = {
  stop: d(95),
  tp1: d('107.5'),
  tp2: d(115),
  atr1h: d(2),
  trailAfterTp1AtrMultiple: d(2),
  timeStopMs: 96 * M15,
};

function bar(
  index: number,
  open: number,
  high: number,
  low: number,
  close: number,
): ExitBar {
  const openTimeMs = T0 + index * M15;
  return {
    openTimeMs,
    closeMs: openTimeMs + M15,
    open: d(open),
    high: d(high),
    low: d(low),
    close: d(close),
  };
}

const fresh = (): PositionState => openPosition(d(100), T0, GEOMETRY);

describe('exits: stop first when one bar touches both stop and target', () => {
  it('closes everything at the stop and fills no target', () => {
    const update = updateOnBar(fresh(), bar(0, 100, 116, 94, 110));

    expect(update.closed).toBe(true);
    expect(update.fills).toHaveLength(1);
    expect(update.fills[0]).toMatchObject({ reason: 'stop', gap: false });
    expect(update.fills[0]?.rawPrice.eq(95)).toBe(true);
    expect(update.fills[0]?.fraction.eq(1)).toBe(true);
  });

  it('after TP1, a bar touching the trailed stop and TP2 exits at the stop', () => {
    const afterTp1 = updateOnBar(fresh(), bar(0, 100, 108, 99, 107)).state;
    // Next stop: max(95, breakeven 100, 108 - 4 = 104) = 104.
    expect(afterTp1.stop.eq(104)).toBe(true);

    const update = updateOnBar(afterTp1, bar(1, 107, 116, 103, 110));

    expect(update.fills.map((f) => f.reason)).toEqual(['trail']);
    expect(update.fills[0]?.rawPrice.eq(104)).toBe(true);
    expect(update.fills[0]?.fraction.eq('0.5')).toBe(true);
  });
});

describe('exits: a gap through the stop fills at the open', () => {
  it('fills the whole position at the open, below the stop', () => {
    const update = updateOnBar(fresh(), bar(0, 93, 96, 90, 95));

    expect(update.fills).toHaveLength(1);
    expect(update.fills[0]).toMatchObject({ reason: 'stop', gap: true });
    expect(update.fills[0]?.rawPrice.eq(93)).toBe(true);
  });

  it('the gap loss is worse than one R after costs', () => {
    const fill = updateOnBar(fresh(), bar(0, 93, 96, 90, 95)).fills[0];
    const outcome = settleTrade(
      d(100),
      d(95),
      [{ fraction: d(1), rawPrice: fill?.rawPrice as Decimal }],
      PAPER_COSTS,
    );
    expect(outcome.grossR.eq('-1.4')).toBe(true);
    expect(outcome.netR.lessThan(outcome.grossR)).toBe(true);
  });
});

describe('exits: TP1, TP2, trail and time stop', () => {
  it('TP1 closes the partial fraction and moves the stop for the next bar only', () => {
    const update = updateOnBar(fresh(), bar(0, 100, 108, 99, 107));

    expect(update.closed).toBe(false);
    expect(update.fills).toHaveLength(1);
    expect(update.fills[0]?.reason).toBe('tp1');
    expect(update.fills[0]?.rawPrice.eq('107.5')).toBe(true);
    expect(
      update.fills[0]?.fraction.eq(EXIT_PARAMS.tp1ExitFraction.value),
    ).toBe(true);
    expect(update.state.remaining.eq('0.5')).toBe(true);
    expect(update.state.tp1Filled).toBe(true);
    expect(update.state.stop.eq(104)).toBe(true);
  });

  it('TP2 closes the rest', () => {
    const afterTp1 = updateOnBar(fresh(), bar(0, 100, 108, 99, 107)).state;
    const update = updateOnBar(afterTp1, bar(1, 107, 115.5, 105, 115));

    expect(update.closed).toBe(true);
    expect(update.fills.map((f) => f.reason)).toEqual(['tp2']);
    expect(update.fills[0]?.rawPrice.eq(115)).toBe(true);
    expect(update.fills[0]?.fraction.eq('0.5')).toBe(true);
  });

  it('both targets fill in one bar that reaches TP2 without touching the stop', () => {
    const update = updateOnBar(fresh(), bar(0, 100, 116, 99, 115));

    expect(update.fills.map((f) => f.reason)).toEqual(['tp1', 'tp2']);
    expect(update.closed).toBe(true);
  });

  it('the trail ratchets up from the highest high since TP1 and never down', () => {
    let state = updateOnBar(fresh(), bar(0, 100, 108, 99, 107)).state;
    state = updateOnBar(state, bar(1, 107, 112, 106, 111)).state;
    expect(state.stop.eq(108)).toBe(true);
    state = updateOnBar(state, bar(2, 111, 111, 109, 110)).state;
    expect(state.stop.eq(108)).toBe(true);

    const update = updateOnBar(state, bar(3, 110, 110, 107, 107));
    expect(update.fills.map((f) => f.reason)).toEqual(['trail']);
    expect(update.fills[0]?.rawPrice.eq(108)).toBe(true);
  });

  it('the time stop closes at the close of the bar that reaches it', () => {
    let state = fresh();
    for (let i = 0; i < 95; i++) {
      const update = updateOnBar(state, bar(i, 100, 101, 99, 100));
      expect(update.closed).toBe(false);
      state = update.state;
    }
    const update = updateOnBar(state, bar(95, 100, 101, 99, 100.5));

    expect(update.closed).toBe(true);
    expect(update.fills).toHaveLength(1);
    expect(update.fills[0]?.reason).toBe('time_stop');
    expect(update.fills[0]?.rawPrice.eq('100.5')).toBe(true);
    expect(update.fills[0]?.atMs).toBe(T0 + 96 * M15);
  });

  it('a full TP1 + TP2 trade settles to the expected R before and after costs', () => {
    const update = updateOnBar(fresh(), bar(0, 100, 116, 99, 115));
    const outcome = settleTrade(d(100), d(95), update.fills, PAPER_COSTS);

    // 0.5 x 1.5R + 0.5 x 3R = 2.25R gross.
    expect(outcome.grossR.eq('2.25')).toBe(true);
    expect(outcome.netR.lessThan('2.25')).toBe(true);
    expect(outcome.costs.greaterThan(0)).toBe(true);
  });
});
