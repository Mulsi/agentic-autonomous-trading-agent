import {
  parseTradingConfig,
  readTradingConfig,
} from '../../../src/trader/trading-config.js';
import { readAppFile } from '../../fixtures/repo.js';

// M6: config/trading.json. The committed example holds SET_ME placeholders
// and is refused; no value has a default.

const valid = {
  emergency: {
    btcBarDropFraction: '0.03',
    spreadBlowoutBps: '50',
    staleDataMs: 600_000,
  },
  positionTickMs: 60_000,
  liveStrategyVersion: 'trend_continuation-m2-2',
};

const bytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));

describe('the trading config', () => {
  it('refuses the committed example: every value is a placeholder', () => {
    const example = readAppFile('config/trading.example.json');
    expect(example).toContain('SET_ME');
    expect(() =>
      readTradingConfig('x', () => new TextEncoder().encode(example)),
    ).toThrow(/placeholder: a human must set it/);
  });

  it.each([
    ['emergency', 'btcBarDropFraction'],
    ['emergency', 'spreadBlowoutBps'],
    ['emergency', 'staleDataMs'],
    [undefined, 'positionTickMs'],
    [undefined, 'liveStrategyVersion'],
  ])('refuses a placeholder left in %s.%s', (group, key) => {
    const doc = structuredClone(valid) as Record<string, unknown>;
    const target = (group === undefined ? doc : doc[group]) as Record<
      string,
      unknown
    >;
    target[key] = 'SET_ME';
    expect(() => parseTradingConfig(doc)).toThrow(/placeholder/);
  });

  it('refuses a missing value: there are no defaults', () => {
    const { positionTickMs: _omit, ...rest } = valid;
    void _omit;
    expect(() => parseTradingConfig(rest)).toThrow(/positionTickMs/);
  });

  it('reads the approved values, the BTC drop as a fraction turned into percent', () => {
    const config = readTradingConfig('x', () => bytes(valid));
    expect(config.emergency.btcBarDrawdownPct.toFixed()).toBe('3');
    expect(config.emergency.spreadBlowoutBps.toFixed()).toBe('50');
    expect(config.emergency.staleDataMs).toBe(600_000);
    expect(config.positionTickMs).toBe(60_000);
    expect(config.liveStrategyVersion).toBe('trend_continuation-m2-2');
  });

  it.each([
    ['a BTC drop of 3 (300%) read as a fraction', { btcBarDropFraction: '3' }],
    ['a zero spread threshold', { spreadBlowoutBps: '0' }],
    ['staleness at or under the tick', { staleDataMs: 60_000 }],
  ])('refuses %s', (_label, change) => {
    expect(() =>
      parseTradingConfig({
        ...valid,
        emergency: { ...valid.emergency, ...change },
      }),
    ).toThrow(RangeError);
  });

  it('refuses a strategy version whose parameters are not in code', () => {
    expect(() =>
      parseTradingConfig({
        ...valid,
        liveStrategyVersion: 'trend_continuation-tune-x',
      }),
    ).toThrow(/liveStrategyVersion/);
  });

  it('refuses unknown keys', () => {
    expect(() => parseTradingConfig({ ...valid, extra: 1 })).toThrow(
      RangeError,
    );
  });
});
