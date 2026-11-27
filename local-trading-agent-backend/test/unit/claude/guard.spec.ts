import { CliDecisionProvider } from '../../../src/claude/cli-provider.js';
import type { ClaudeConfig } from '../../../src/claude/config.js';
import type { DecisionProvider } from '../../../src/claude/decision-provider.js';
import {
  DecisionGuard,
  type DecisionRecord,
} from '../../../src/claude/guard.js';
import { runPreflight } from '../../../src/claude/preflight.js';
import {
  answerBuy,
  buyFor,
  entrySnapshot,
  envelope,
  fakeCli,
  fullCli,
  HELP_TEXT,
  IN_WINDOW_MS,
  OUT_OF_WINDOW_MS,
  testConfig,
  type Behaviour,
  type FakeCli,
  type SpawnCall,
} from '../../fixtures/claude.js';

// M5: the guard with the real CLI provider and the real preflight on a fake
// spawner that records every process start. No real `claude` runs.

function setup(
  options: {
    answer?: (call: SpawnCall) => Behaviour;
    cli?: FakeCli;
    config?: Partial<ClaudeConfig>;
    startMs?: number;
  } = {},
) {
  const snapshot = entrySnapshot();
  const config = testConfig(options.config);
  const cli = options.cli ?? fullCli(options.answer ?? answerBuy);
  const provider = new CliDecisionProvider({
    config,
    parentEnv: { PATH: '/bin', HOME: '/h' },
    spawner: cli.spawner,
    killGroup: cli.killGroup,
  });
  const records: DecisionRecord[] = [];
  const clock = { now: options.startMs ?? IN_WINDOW_MS };
  const guard = new DecisionGuard({
    config,
    provider,
    preflight: () =>
      runPreflight({
        config,
        parentEnv: {},
        spawner: cli.spawner,
        killGroup: cli.killGroup,
      }),
    record: (record) => {
      records.push(record);
      return Promise.resolve();
    },
    nowMs: () => clock.now,
  });
  const promptCalls = () => cli.calls.filter((c) => c.args[0] === '-p');
  return { snapshot, config, cli, guard, records, clock, promptCalls };
}

describe('the window comes first', () => {
  it('outside the window: WAIT outside_window and no process at all', async () => {
    const { guard, cli, records, snapshot } = setup({
      startMs: OUT_OF_WINDOW_MS,
    });
    const result = await guard.decide(snapshot);

    expect(result.outcome).toEqual({
      status: 'wait',
      reason: 'outside_window',
    });
    expect(cli.calls).toEqual([]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      decision: 'WAIT',
      exitReason: 'outside_window',
      windowNight: null,
      meta: { processStarted: false },
    });
  });

  it.each([
    // 2026-10-02 CEST: 19:00 local = 17:00Z, 08:00 local = 06:00Z next day.
    ['18:59:59.999 local', Date.UTC(2026, 9, 2, 16, 59, 59, 999), false],
    ['19:00 local', Date.UTC(2026, 9, 2, 17, 0, 0), true],
    ['07:59:59.999 local', Date.UTC(2026, 9, 3, 5, 59, 59, 999), true],
    ['08:00 local', Date.UTC(2026, 9, 3, 6, 0, 0), false],
    // Spring-forward night: closes at 08:00 CEST = 06:00Z.
    ['spring 06:00Z', Date.UTC(2026, 2, 29, 6, 0, 0), false],
    ['spring 05:59:59.999Z', Date.UTC(2026, 2, 29, 5, 59, 59, 999), true],
    // Fall-back night: closes at 08:00 CET = 07:00Z.
    ['autumn 06:30Z', Date.UTC(2026, 9, 25, 6, 30, 0), true],
    ['autumn 07:00Z', Date.UTC(2026, 9, 25, 7, 0, 0), false],
  ])('%s: a process starts only inside', async (_name, ms, inside) => {
    const { guard, promptCalls, cli, snapshot } = setup({ startMs: ms });
    const result = await guard.decide(snapshot);

    expect(promptCalls()).toHaveLength(inside ? 1 : 0);
    if (!inside) {
      expect(cli.calls).toEqual([]);
      expect(result.outcome).toEqual({
        status: 'wait',
        reason: 'outside_window',
      });
    } else {
      expect(result.outcome).toMatchObject({ status: 'decision' });
    }
  });
});

describe('WAIT from the guard', () => {
  it('a preflight failure means no calls that night, then the next night retries', async () => {
    let version = '9.9.9 (Claude Code)';
    const snapshot = entrySnapshot();
    const cli = fakeCli((call) => {
      if (call.args[0] === '--version')
        return { kind: 'exit', code: 0, stdout: version };
      if (call.args[0] === '--help')
        return { kind: 'exit', code: 0, stdout: HELP_TEXT };
      if (call.args[0] === 'auth')
        return { kind: 'exit', code: 0, stdout: '{"loggedIn":true}' };
      return { kind: 'exit', code: 0, stdout: envelope(buyFor(snapshot)) };
    });
    const { guard, clock, promptCalls, records } = setup({ cli });

    expect((await guard.decide(snapshot)).outcome).toEqual({
      status: 'wait',
      reason: 'preflight_failed',
    });
    clock.now += 2 * 3_600_000;
    expect((await guard.decide(entrySnapshot('BTCUSDT'))).outcome).toEqual({
      status: 'wait',
      reason: 'preflight_failed',
    });
    expect(promptCalls()).toEqual([]);
    // The preflight ran once that night, not per call.
    expect(cli.calls.filter((c) => c.args[0] === '--version')).toHaveLength(1);
    expect(records.map((r) => r.cliVersion)).toEqual(['9.9.9', '9.9.9']);

    version = '2.1.3 (Claude Code)';
    clock.now = IN_WINDOW_MS + 24 * 3_600_000;
    expect((await guard.decide(snapshot)).outcome).toMatchObject({
      status: 'decision',
    });
    expect(promptCalls()).toHaveLength(1);
  });

  it('a usage-limit error ends calls for the rest of the night', async () => {
    let limited = true;
    const { guard, clock, promptCalls, snapshot } = setup({
      answer: (call) =>
        limited
          ? {
              kind: 'exit',
              code: 1,
              stdout: '',
              stderr:
                'Claude usage limit reached. Your limit will reset at 3am.',
            }
          : answerBuy(call),
    });

    expect((await guard.decide(snapshot)).outcome).toEqual({
      status: 'wait',
      reason: 'usage_limit',
    });
    limited = false;
    clock.now += 3 * 3_600_000;
    expect((await guard.decide(entrySnapshot('BTCUSDT'))).outcome).toEqual({
      status: 'wait',
      reason: 'usage_limit_tonight',
    });
    expect(promptCalls()).toHaveLength(1);

    // The next night starts fresh.
    clock.now = IN_WINDOW_MS + 24 * 3_600_000;
    expect((await guard.decide(snapshot)).outcome).toMatchObject({
      status: 'decision',
    });
    expect(promptCalls()).toHaveLength(2);
  });

  it('the nightly cap: the call after the cap is WAIT and starts nothing', async () => {
    const { guard, clock, promptCalls } = setup({
      config: { caps: { entry: 2, reassess: 10 }, cooldownMs: 0 },
    });
    clock.now += 1;
    await guard.decide(entrySnapshot('AAAUSDT'));
    await guard.decide(entrySnapshot('BBBUSDT'));
    const third = await guard.decide(entrySnapshot('CCCUSDT'));

    expect(third.outcome).toEqual({ status: 'wait', reason: 'cap_reached' });
    expect(promptCalls()).toHaveLength(2);
  });

  it('the default caps are 20 entry reviews and 10 reassessments (provisional)', () => {
    expect(testConfig().caps).toEqual({ entry: 20, reassess: 10 });
  });

  it('the per-asset cooldown', async () => {
    const { guard, clock, config, promptCalls, snapshot } = setup();
    await guard.decide(snapshot);
    clock.now += config.cooldownMs - 1;
    expect((await guard.decide(snapshot)).outcome).toEqual({
      status: 'wait',
      reason: 'cooldown',
    });
    expect(
      (await guard.decide(entrySnapshot('BTCUSDT'))).outcome,
    ).toMatchObject({
      status: 'decision',
    });
    clock.now += 1;
    expect((await guard.decide(snapshot)).outcome).toMatchObject({
      status: 'decision',
    });
    expect(promptCalls()).toHaveLength(3);
  });

  it('a failed record is WAIT: an unrecorded decision is never acted on', async () => {
    const { config, cli, snapshot } = setup();
    const guard = new DecisionGuard({
      config,
      provider: new CliDecisionProvider({
        config,
        parentEnv: {},
        spawner: cli.spawner,
        killGroup: cli.killGroup,
      }),
      preflight: () => Promise.resolve({ ok: true, cliVersion: '2.1.3' }),
      record: () => Promise.reject(new Error('db down')),
      nowMs: () => IN_WINDOW_MS,
    });
    expect((await guard.decide(snapshot)).outcome).toEqual({
      status: 'wait',
      reason: 'record_failed',
    });
  });
});

describe('the outer timeout (M5 review, fixed in M6)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** A provider that never answers, after starting a process or not. */
  function hungGuard(starts: boolean) {
    const config = testConfig();
    const records: DecisionRecord[] = [];
    const provider: DecisionProvider = {
      name: 'hung',
      decide: (_snapshot, hooks) => {
        if (starts) hooks?.onProcessStarted?.();
        return new Promise(() => undefined);
      },
    };
    const guard = new DecisionGuard({
      config,
      provider,
      preflight: () => Promise.resolve({ ok: true, cliVersion: '2.1.0' }),
      record: (record) => {
        records.push(record);
        return Promise.resolve();
      },
      nowMs: () => IN_WINDOW_MS,
    });
    return { config, guard, records };
  }

  it('records process_started=true when a process had started', async () => {
    const { config, guard, records } = hungGuard(true);
    const pending = guard.decide(entrySnapshot());
    await vi.advanceTimersByTimeAsync(config.calls.entry.timeoutMs + 10_000);
    const result = await pending;

    expect(result.outcome).toEqual({ status: 'wait', reason: 'timeout' });
    expect(records).toHaveLength(1);
    expect(records[0]?.exitReason).toBe('timeout');
    expect(records[0]?.meta.processStarted).toBe(true);
  });

  it('records process_started=false when none had started', async () => {
    const { config, guard, records } = hungGuard(false);
    const pending = guard.decide(entrySnapshot());
    await vi.advanceTimersByTimeAsync(config.calls.entry.timeoutMs + 10_000);
    await pending;

    expect(records[0]?.meta.processStarted).toBe(false);
  });

  it('the CLI provider reports the start through the hook', async () => {
    vi.useRealTimers();
    const config = testConfig();
    const cli = fullCli(answerBuy);
    const provider = new CliDecisionProvider({
      config,
      parentEnv: { PATH: '/bin', HOME: '/h' },
      spawner: cli.spawner,
      killGroup: cli.killGroup,
    });
    let started = 0;
    await provider.decide(entrySnapshot(), {
      onProcessStarted: () => {
        started += 1;
      },
    });
    expect(started).toBe(1);
  });
});

describe('preflightTonight (M6: once per night at window open)', () => {
  it('runs the preflight once in the window, and never outside it', async () => {
    const { guard, cli, clock, snapshot, promptCalls } = setup({
      startMs: OUT_OF_WINDOW_MS,
    });
    expect(await guard.preflightTonight()).toBeUndefined();
    expect(cli.calls).toEqual([]);

    clock.now = IN_WINDOW_MS;
    const first = await guard.preflightTonight();
    expect(first?.result.ok).toBe(true);
    const preflightCalls = cli.calls.length;
    expect(preflightCalls).toBeGreaterThan(0);

    // A second check and the first decision reuse tonight's result.
    await guard.preflightTonight();
    await guard.decide(snapshot);
    expect(cli.calls.length - promptCalls().length).toBe(preflightCalls);
  });
});
