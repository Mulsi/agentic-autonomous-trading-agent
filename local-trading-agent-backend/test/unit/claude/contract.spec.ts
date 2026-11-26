import type { ClaudeConfig } from '../../../src/claude/config.js';
import {
  type CallMeta,
  type DecisionOutcome,
  type DecisionProvider,
  type ProviderResult,
} from '../../../src/claude/decision-provider.js';
import {
  DecisionGuard,
  type DecisionRecord,
} from '../../../src/claude/guard.js';
import type { PreflightResult } from '../../../src/claude/preflight.js';
import {
  snapshotHash,
  type EntrySnapshot,
} from '../../../src/claude/snapshot.js';
import {
  buyFor,
  IN_WINDOW_MS,
  OUT_OF_WINDOW_MS,
  testConfig,
} from '../../fixtures/claude.js';
import { readAppFile } from '../../fixtures/repo.js';

// M5 contract test: recorded snapshots through a fake provider (no CLI, no
// spawner). The window, preflight, caps, cooldown, usage-limit latch,
// timeout and re-validation all live in the guard, so any provider gets them.

const RECORDED = [
  'clean-setup',
  'counter-evidence',
  'stale-data-trap',
] as const;

function load(name: string): { hash: string; snapshot: EntrySnapshot } {
  return JSON.parse(readAppFile(`test/fixtures/claude/${name}.json`)) as {
    hash: string;
    snapshot: EntrySnapshot;
  };
}

const META: CallMeta = {
  provider: 'fake',
  model: 'fake-model',
  effort: 'high',
  promptVersion: 'fake',
  processStarted: true,
  latencyMs: 5,
  inputTokens: 1,
  outputTokens: 1,
  cacheReadTokens: 0,
  notionalCostUsd: '0.01',
  output: null,
};

type Script = (snapshot: EntrySnapshot) => Promise<ProviderResult>;

class FakeProvider implements DecisionProvider {
  readonly name = 'fake';
  readonly seen: string[] = [];
  constructor(public script: Script) {}
  decide(snapshot: EntrySnapshot): Promise<ProviderResult> {
    this.seen.push(snapshot.symbol);
    return this.script(snapshot);
  }
}

const answer = (outcome: DecisionOutcome): Promise<ProviderResult> =>
  Promise.resolve({ outcome, meta: META });

const buy: Script = (s) =>
  answer({ status: 'decision', kind: 'entry', decision: buyFor(s) });

function guardWith(
  script: Script,
  options: {
    nowMs?: number;
    preflight?: PreflightResult;
    config?: Partial<ClaudeConfig>;
  } = {},
) {
  const provider = new FakeProvider(script);
  const records: DecisionRecord[] = [];
  const clock = { now: options.nowMs ?? IN_WINDOW_MS };
  const guard = new DecisionGuard({
    config: testConfig(options.config),
    provider,
    preflight: () =>
      Promise.resolve(options.preflight ?? { ok: true, cliVersion: '2.1.3' }),
    record: (r) => {
      records.push(r);
      return Promise.resolve();
    },
    nowMs: () => clock.now,
  });
  return { guard, provider, records, clock };
}

describe.each(RECORDED)('recorded snapshot %s', (name) => {
  const { hash, snapshot } = load(name);

  it('hashes to the recorded input hash after a JSON round trip', () => {
    expect(snapshotHash(snapshot)).toBe(hash);
  });

  it('outside the window the provider is never asked', async () => {
    const { guard, provider, records } = guardWith(buy, {
      nowMs: OUT_OF_WINDOW_MS,
    });
    expect((await guard.decide(snapshot)).outcome).toEqual({
      status: 'wait',
      reason: 'outside_window',
    });
    expect(provider.seen).toEqual([]);
    expect(records[0]).toMatchObject({
      snapshotHash: hash,
      exitReason: 'outside_window',
    });
  });

  it('a failed preflight: the provider is never asked', async () => {
    const { guard, provider } = guardWith(buy, {
      preflight: {
        ok: false,
        reason: 'not_logged_in',
        cliVersion: '2.1.3',
        detail: [],
      },
    });
    expect((await guard.decide(snapshot)).outcome).toEqual({
      status: 'wait',
      reason: 'preflight_failed',
    });
    expect(provider.seen).toEqual([]);
  });

  it('a valid decision passes and is recorded with the snapshot hash', async () => {
    const { guard, records } = guardWith(buy);
    const result = await guard.decide(snapshot);
    expect(result.outcome).toMatchObject({
      status: 'decision',
      decision: { decision: 'BUY' },
    });
    expect(records[0]).toMatchObject({
      snapshotHash: hash,
      snapshotVersion: 'snapshot.v1',
      windowNight: '2026-10-02',
      cliVersion: '2.1.3',
      decision: 'BUY',
      exitReason: 'ok',
    });
  });

  it.each<[string, Script, string]>([
    [
      'a provider that throws',
      () => Promise.reject(new Error('boom')),
      'provider_error',
    ],
    [
      'a provider that lets EV through',
      (s) =>
        answer({
          status: 'decision',
          kind: 'entry',
          decision: { ...buyFor(s), expected_value: '9' } as never,
        }),
      'schema_violation',
    ],
    [
      'a provider that invents signals',
      (s) =>
        answer({
          status: 'decision',
          kind: 'entry',
          decision: {
            ...buyFor(s),
            counted_signals: ['x', 'y', 'z', 'v', 'w'],
          },
        }),
      'echo_mismatch',
    ],
    [
      'a provider that answers for another symbol',
      (s) =>
        answer({
          status: 'decision',
          kind: 'entry',
          decision: { ...buyFor(s), symbol: 'XRPUSDT' },
        }),
      'echo_mismatch',
    ],
    [
      'a BUY without levels',
      (s) =>
        answer({
          status: 'decision',
          kind: 'entry',
          decision: { ...buyFor(s), proposed_stop: null },
        }),
      'schema_violation',
    ],
    [
      'a position decision for an entry snapshot',
      () =>
        answer({
          status: 'decision',
          kind: 'reassess',
          decision: {
            decision: 'CLOSE',
            fraction: '1',
            reason: 'x',
            failed_thesis_element: 'x',
          },
        }),
      'schema_violation',
    ],
    [
      'a provider WAIT',
      () => answer({ status: 'wait', reason: 'refusal' }),
      'refusal',
    ],
  ])('%s is WAIT', async (_name, script, reason) => {
    const { guard } = guardWith(script);
    expect((await guard.decide(snapshot)).outcome).toEqual({
      status: 'wait',
      reason,
    });
  });

  it('a usage limit stops the provider for the rest of the night', async () => {
    const { guard, provider, clock } = guardWith(() =>
      answer({ status: 'wait', reason: 'usage_limit' }),
    );
    await guard.decide(snapshot);
    clock.now += 2 * 3_600_000;
    expect((await guard.decide(snapshot)).outcome).toEqual({
      status: 'wait',
      reason: 'usage_limit_tonight',
    });
    expect(provider.seen).toHaveLength(1);
  });

  it('the cap and the cooldown stop the provider', async () => {
    const capped = guardWith(buy, {
      config: { caps: { entry: 1, reassess: 1 }, cooldownMs: 0 },
    });
    await capped.guard.decide(snapshot);
    expect((await capped.guard.decide(snapshot)).outcome).toEqual({
      status: 'wait',
      reason: 'cap_reached',
    });
    expect(capped.provider.seen).toHaveLength(1);

    const cooled = guardWith(buy);
    await cooled.guard.decide(snapshot);
    expect((await cooled.guard.decide(snapshot)).outcome).toEqual({
      status: 'wait',
      reason: 'cooldown',
    });
    expect(cooled.provider.seen).toHaveLength(1);
  });

  describe('a hanging provider', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('is WAIT timeout after the outer timeout', async () => {
      const { guard } = guardWith(
        () => new Promise<ProviderResult>(() => undefined),
      );
      const pending = guard.decide(snapshot);
      await vi.advanceTimersByTimeAsync(
        testConfig().calls.entry.timeoutMs + 10_000,
      );
      expect((await pending).outcome).toEqual({
        status: 'wait',
        reason: 'timeout',
      });
    });
  });
});

it('the recorded files are the snapshots the builder makes (no raw candles)', () => {
  for (const name of RECORDED) {
    const text = readAppFile(`test/fixtures/claude/${name}.json`);
    expect(text).not.toMatch(/"(open|high|low|volume)"\s*:/);
  }
});
