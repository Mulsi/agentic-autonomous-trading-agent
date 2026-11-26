import {
  authVerdict,
  missingFlags,
  readCliVersion,
  runPreflight,
  versionInRange,
} from '../../../src/claude/preflight.js';
import {
  fakeCli,
  HELP_TEXT,
  testConfig,
  type Behaviour,
} from '../../fixtures/claude.js';

// M5 preflight on a fake spawner: version range, required flags, login.

const ok = (stdout: string): Behaviour => ({ kind: 'exit', code: 0, stdout });

function run(answers: {
  version?: Behaviour;
  help?: Behaviour;
  auth?: Behaviour;
}) {
  const cli = fakeCli((call) => {
    if (call.args[0] === '--version')
      return answers.version ?? ok('2.1.3 (Claude Code)\n');
    if (call.args[0] === '--help') return answers.help ?? ok(HELP_TEXT);
    return answers.auth ?? ok('{"loggedIn":true,"authMethod":"claude.ai"}');
  });
  return {
    cli,
    result: runPreflight({
      config: testConfig(),
      parentEnv: { ANTHROPIC_API_KEY: 'x', PATH: '/bin' },
      spawner: cli.spawner,
      killGroup: cli.killGroup,
    }),
  };
}

describe('runPreflight', () => {
  it('passes with a pinned version, every flag and a login', async () => {
    const { cli, result } = run({});
    expect(await result).toEqual({ ok: true, cliVersion: '2.1.3' });
    expect(cli.calls.map((c) => c.args)).toEqual([
      ['--version'],
      ['--help'],
      ['auth', 'status'],
    ]);
    for (const call of cli.calls) {
      expect(
        Object.keys(call.options.env).some((k) => /^anthropic_/i.test(k)),
      ).toBe(false);
    }
  });

  it.each<[string, Parameters<typeof run>[0], string]>([
    [
      'a version below the range',
      { version: ok('1.0.99 (Claude Code)') },
      'version_out_of_range',
    ],
    [
      'a version at the exclusive max',
      { version: ok('3.0.0 (Claude Code)') },
      'version_out_of_range',
    ],
    [
      'an unreadable version',
      { version: ok('Claude Code') },
      'version_unreadable',
    ],
    ['a missing CLI', { version: { kind: 'error' } }, 'command_failed'],
    [
      'a missing flag',
      {
        help: ok(HELP_TEXT.replace('--permission-prompts', '--permission-xx')),
      },
      'missing_flags',
    ],
    ['logged out', { auth: ok('{"loggedIn":false}') }, 'not_logged_in'],
    [
      'auth status failing',
      { auth: { kind: 'exit', code: 1, stdout: '' } },
      'not_logged_in',
    ],
    [
      'an API-key login',
      { auth: ok('{"loggedIn":true,"authMethod":"api_key"}') },
      'api_key_auth',
    ],
  ])('fails on %s', async (_name, answers, reason) => {
    expect(await run(answers).result).toMatchObject({ ok: false, reason });
  });

  it('names the missing flags, and nothing from the CLI output', async () => {
    const result = await run({ help: ok('-p, --print\n--model <m>') }).result;
    expect(result).toMatchObject({ ok: false, reason: 'missing_flags' });
    if (!result.ok) expect(result.detail).not.toContain('--model');
  });
});

describe('the parsers', () => {
  it('reads the version and checks the range', () => {
    expect(readCliVersion('2.1.3 (Claude Code)')).toBe('2.1.3');
    expect(readCliVersion('v2.1.3')).toBeUndefined();
    expect(
      versionInRange('2.0.0', { min: '2.0.0', maxExclusive: '3.0.0' }),
    ).toBe(true);
    expect(
      versionInRange('2.10.0', { min: '2.9.0', maxExclusive: '3.0.0' }),
    ).toBe(true);
  });

  it('does not take --settings from --setting-sources', () => {
    expect(missingFlags('--setting-sources <s>')).toContain('--settings');
  });

  it('reads plain-text auth status', () => {
    expect(authVerdict('Logged in as someone')).toBe('logged_in');
    expect(authVerdict('Not logged in')).toBe('not_logged_in');
    expect(authVerdict('Logged in using API key')).toBe('api_key_auth');
    expect(authVerdict('')).toBe('not_logged_in');
  });
});
