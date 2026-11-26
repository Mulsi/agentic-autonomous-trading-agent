import { readFileSync } from 'node:fs';
import {
  loadRiskPolicy,
  parseRiskPolicyText,
  RISK_POLICY_PATH,
  RiskPolicyError,
} from '../../../src/risk/policy.js';
import { readRepoFile } from '../../fixtures/repo.js';

// S7a: RISK_POLICY.yaml holds the §8 values verbatim; a missing or invalid
// policy refuses the start.

const text = readFileSync(RISK_POLICY_PATH, 'utf8');

describe('RISK_POLICY.yaml', () => {
  it('is the §8 YAML block of SLICE_1_PLAN.md, verbatim', () => {
    const plan = readRepoFile('SLICE_1_PLAN.md');
    const section = plan.split('## 8. `RISK_POLICY.yaml`')[1] ?? '';
    const block = /```yaml\n([\s\S]*?)```/.exec(section)?.[1];

    expect(block).toBeDefined();
    expect(text).toBe(block);
  });

  it('loads, with the hard values and provisional numbers', () => {
    const policy = loadRiskPolicy();

    expect(policy.system.max_entries_per_asset_rolling_24h).toBe(48);
    expect(policy.entry.minimum_signals).toBe(5);
    expect(policy.sizing.risk_fraction_per_trade.toFixed()).toBe('0.0025');
    expect(policy.provisional).toBe(true);
  });

  it('refuses a missing file', () => {
    expect(() => loadRiskPolicy('/nonexistent/RISK_POLICY.yaml')).toThrow(
      RiskPolicyError,
    );
  });

  it.each([
    ['live mode', text.replace('mode: paper', 'mode: live'), 'system.mode'],
    [
      'a looser 48-entry limit',
      text.replace('rolling_24h: 48', 'rolling_24h: 96'),
      'system.max_entries_per_asset_rolling_24h',
    ],
    [
      'a looser gate',
      text.replace('minimum_signals: 5', 'minimum_signals: 4'),
      'entry.minimum_signals',
    ],
    [
      'an unknown key',
      text.replace('provisional: true ', 'extra: 1\nprovisional: true '),
      'the top level',
    ],
    [
      'a missing key',
      text.replace(/^ {2}max_spread_bps:.*$/m, ''),
      'execution.max_spread_bps',
    ],
    ['invalid YAML', `${text}\n  : [`, 'not valid YAML'],
  ])('refuses %s', (_label, changed, where) => {
    expect(() => parseRiskPolicyText(changed)).toThrow(where);
  });
});
