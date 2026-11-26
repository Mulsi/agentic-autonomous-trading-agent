import fc from 'fast-check';
import { evaluateGate, GATE_RULES } from '../../../src/signals/gate.js';
import {
  FAMILY_GROUP,
  SIGNAL_FAMILIES,
  type Signal,
  type SignalFamily,
} from '../../../src/signals/types.js';

// D5 entry gate: >=5 counted signals, >=3 families, >=2 groups, <=2 counted
// per family. Single-family combinations never pass; stale signals never count.

const NOW = 1_780_000_000_000;
const HOUR = 3_600_000;

function sig(
  name: string,
  family: SignalFamily,
  overrides: Partial<Signal> = {},
): Signal {
  return {
    name,
    family,
    group: FAMILY_GROUP[family],
    direction: 'bullish',
    strength: 1,
    value: null,
    timeframe: '1h',
    asOfMs: NOW - HOUR,
    validUntilMs: NOW + HOUR,
    version: '1',
    ...overrides,
  };
}

const PASSING: Signal[] = [
  sig('a', 'trend'),
  sig('b', 'structure'),
  sig('c', 'momentum'),
  sig('d', 'volume'),
  sig('e', 'order_flow'),
];

describe('GATE_RULES', () => {
  it('holds the D5 numbers and is frozen', () => {
    expect(GATE_RULES).toEqual({
      minSignals: 5,
      minFamilies: 3,
      minGroups: 2,
      maxCountedPerFamily: 2,
    });
    expect(Object.isFrozen(GATE_RULES)).toBe(true);
  });
});

describe('evaluateGate table', () => {
  it.each<[string, Signal[], boolean]>([
    ['5 signals, 5 families, 2 groups', PASSING, true],
    [
      '5 signals, 3 families, 2 groups (2+2+1)',
      [
        sig('a', 'trend'),
        sig('b', 'trend'),
        sig('c', 'structure'),
        sig('d', 'structure'),
        sig('e', 'breadth'),
      ],
      true,
    ],
    ['4 signals', PASSING.slice(0, 4), false],
    [
      '5 signals, 5 families, price group only',
      [
        sig('a', 'trend'),
        sig('b', 'structure'),
        sig('c', 'momentum'),
        sig('d', 'volume'),
        sig('e', 'breakout'),
      ],
      false,
    ],
    [
      '6 signals but only 2 families',
      [
        sig('a', 'trend'),
        sig('b', 'trend'),
        sig('c', 'trend'),
        sig('d', 'order_flow'),
        sig('e', 'order_flow'),
        sig('f', 'order_flow'),
      ],
      false,
    ],
    [
      'family cap: 3 trend count as 2, leaving 4',
      [
        sig('a', 'trend'),
        sig('b', 'trend'),
        sig('c', 'trend'),
        sig('d', 'structure'),
        sig('e', 'order_flow'),
      ],
      false,
    ],
    [
      'one family, ten signals',
      Array.from({ length: 10 }, (_, i) => sig(`t${i}`, 'trend')),
      false,
    ],
    [
      'one stale signal',
      [...PASSING.slice(0, 4), sig('e', 'order_flow', { validUntilMs: NOW })],
      false,
    ],
    [
      'one signal from the future',
      [...PASSING.slice(0, 4), sig('e', 'order_flow', { asOfMs: NOW + 1 })],
      false,
    ],
    [
      'one bearish signal',
      [
        ...PASSING.slice(0, 4),
        sig('e', 'order_flow', { direction: 'bearish' }),
      ],
      false,
    ],
    [
      'one signal claims the wrong group',
      [...PASSING.slice(0, 4), sig('e', 'trend', { group: 'flow' })],
      false,
    ],
    [
      'a duplicated name never counts',
      [...PASSING.slice(0, 4), sig('a', 'breadth')],
      false,
    ],
    [
      'strength out of range',
      [
        ...PASSING.slice(0, 4),
        sig('e', 'order_flow', { strength: Number.NaN }),
      ],
      false,
    ],
  ])('%s -> passed %s', (_label, signals, passed) => {
    expect(evaluateGate(signals, NOW).passed).toBe(passed);
  });

  it('records counted, capped and rejected signals with reasons', () => {
    const result = evaluateGate(
      [
        sig('a', 'trend', { strength: 0.2 }),
        sig('b', 'trend', { strength: 0.9 }),
        sig('c', 'trend', { strength: 0.5 }),
        sig('d', 'structure', { validUntilMs: NOW - 1 }),
      ],
      NOW,
    );

    expect(result.counted.map((s) => s.name)).toEqual(['b', 'c']);
    expect(result.capped.map((s) => s.name)).toEqual(['a']);
    expect(result.rejected.map((r) => [r.signal.name, r.reason])).toEqual([
      ['d', 'stale'],
    ]);
    expect(result.failures).toEqual([
      'too_few_signals',
      'too_few_families',
      'too_few_groups',
    ]);
  });
});

describe('evaluateGate properties', () => {
  const familyArb = fc.constantFrom(...SIGNAL_FAMILIES);
  const signalArb = fc
    .record({
      name: fc.constantFrom('s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'),
      family: familyArb,
      bearish: fc.boolean(),
      strength: fc.double({ min: 0, max: 1, noNaN: true }),
      asOffset: fc.integer({ min: -10 * HOUR, max: HOUR }),
      validOffset: fc.integer({ min: -HOUR, max: 10 * HOUR }),
    })
    .map((r): Signal =>
      sig(r.name, r.family, {
        direction: r.bearish ? 'bearish' : 'bullish',
        strength: r.strength,
        asOfMs: NOW + r.asOffset,
        validUntilMs: NOW + r.validOffset,
      }),
    );

  it('the D5 invariants hold over any signal set', () => {
    fc.assert(
      fc.property(fc.array(signalArb, { maxLength: 20 }), (signals) => {
        const result = evaluateGate(signals, NOW);
        const families = new Set(result.counted.map((s) => s.family));
        const groups = new Set(
          result.counted.map((s) => FAMILY_GROUP[s.family]),
        );

        for (const s of result.counted) {
          // Stale or future signals never count.
          expect(s.validUntilMs).toBeGreaterThan(NOW);
          expect(s.asOfMs).toBeLessThanOrEqual(NOW);
          expect(s.direction).toBe('bullish');
        }
        for (const family of families) {
          expect(
            result.counted.filter((s) => s.family === family).length,
          ).toBeLessThanOrEqual(2);
        }
        expect(result.passed).toBe(
          result.counted.length >= 5 && families.size >= 3 && groups.size >= 2,
        );
      }),
    );
  });

  it('no combination from one family ever passes', () => {
    fc.assert(
      fc.property(
        familyArb,
        fc.array(signalArb, { maxLength: 20 }),
        (family, signals) => {
          const same = signals.map((s) => ({
            ...s,
            family,
            group: FAMILY_GROUP[family],
          }));
          expect(evaluateGate(same, NOW).passed).toBe(false);
        },
      ),
    );
  });

  it('making any counted signal stale never turns a fail into a pass', () => {
    fc.assert(
      fc.property(
        fc.array(signalArb, { maxLength: 20 }),
        fc.nat(),
        (signals, pick) => {
          if (signals.length === 0) return;
          const index = pick % signals.length;
          const staled = signals.map((s, i) =>
            i === index ? { ...s, validUntilMs: NOW } : s,
          );
          if (!evaluateGate(signals, NOW).passed) {
            expect(evaluateGate(staled, NOW).passed).toBe(false);
          }
        },
      ),
    );
  });
});
