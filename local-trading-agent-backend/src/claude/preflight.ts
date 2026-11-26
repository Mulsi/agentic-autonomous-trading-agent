import type { ClaudeConfig } from './config.js';
import {
  childEnvironment,
  killProcessGroup,
  nodeSpawner,
  prepareWorkspace,
  runCli,
  type GroupKiller,
  type RunResult,
  type Spawner,
} from './process.js';

// The nightly preflight (§9, M5): `claude --version` is inside the pinned
// range, `claude --help` lists every lockdown flag, and `claude auth status`
// reports a login that is not an API key. Any failure means no Claude call
// that night (the guard turns it into WAIT `preflight_failed`). The auth
// output is read for its verdict only and never stored or printed.

/** Every flag the CLI provider passes; `--help` must list each one. */
export const REQUIRED_FLAGS = [
  '--print',
  '--tools',
  '--strict-mcp-config',
  '--mcp-config',
  '--permission-mode',
  '--permission-prompts',
  '--setting-sources',
  '--settings',
  '--system-prompt-file',
  '--output-format',
  '--json-schema',
  '--model',
  '--effort',
  '--no-session-persistence',
] as const;

const PREFLIGHT_TIMEOUT_MS = 30_000;
const PREFLIGHT_MAX_OUTPUT = 256 * 1024;

export type PreflightFailure =
  | 'workspace_not_empty'
  | 'version_unreadable'
  | 'version_out_of_range'
  | 'missing_flags'
  | 'not_logged_in'
  | 'api_key_auth'
  | 'command_failed';

export type PreflightResult =
  | { readonly ok: true; readonly cliVersion: string }
  | {
      readonly ok: false;
      readonly reason: PreflightFailure;
      readonly cliVersion: string | null;
      /** Missing flags, or the command that failed. Never CLI output. */
      readonly detail: readonly string[];
    };

type Semver = readonly [number, number, number];

function parseSemver(text: string): Semver | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compare(a: Semver, b: Semver): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return (a[i] as number) - (b[i] as number);
  }
  return 0;
}

/** The first x.y.z in `claude --version` output, e.g. "2.1.3 (Claude Code)". */
export function readCliVersion(stdout: string): string | undefined {
  const match = /^\s*(\d+\.\d+\.\d+)(?=[\s(]|$)/.exec(stdout);
  return match?.[1];
}

export function versionInRange(
  version: string,
  range: ClaudeConfig['cliVersion'],
): boolean {
  const v = parseSemver(version);
  const min = parseSemver(range.min);
  const max = parseSemver(range.maxExclusive);
  if (v === undefined || min === undefined || max === undefined) return false;
  return compare(v, min) >= 0 && compare(v, max) < 0;
}

export function missingFlags(help: string): string[] {
  return REQUIRED_FLAGS.filter(
    (flag) => !new RegExp(`(^|[\\s,])${flag}(?=[\\s,=<\\[]|$)`, 'm').test(help),
  );
}

const API_KEY_AUTH = /api[\s_-]?key/i;

/** The verdict of `claude auth status`: JSON `loggedIn`, or plain text. */
export function authVerdict(
  stdout: string,
): 'logged_in' | 'not_logged_in' | 'api_key_auth' {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (parsed !== null && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>;
      if (record.loggedIn !== true) return 'not_logged_in';
      const method = record.authMethod;
      if (typeof method === 'string' && API_KEY_AUTH.test(method)) {
        return 'api_key_auth';
      }
      return 'logged_in';
    }
  } catch {
    // Plain text below.
  }
  if (/not\s+logged\s+in|logged\s+out/i.test(stdout)) return 'not_logged_in';
  if (API_KEY_AUTH.test(stdout)) return 'api_key_auth';
  if (/logged\s+in/i.test(stdout)) return 'logged_in';
  return 'not_logged_in';
}

export interface PreflightDeps {
  readonly config: ClaudeConfig;
  readonly parentEnv: Readonly<Record<string, string | undefined>>;
  readonly spawner?: Spawner;
  readonly killGroup?: GroupKiller;
}

const fail = (
  reason: PreflightFailure,
  cliVersion: string | null,
  detail: readonly string[] = [],
): PreflightResult => ({ ok: false, reason, cliVersion, detail });

/** Runs the three checks in order and stops at the first failure. */
export async function runPreflight(
  deps: PreflightDeps,
): Promise<PreflightResult> {
  const workspace = prepareWorkspace(deps.config.baseDir);
  if (workspace === undefined) return fail('workspace_not_empty', null);
  const env = childEnvironment(deps.parentEnv);
  const run = (args: readonly string[]): Promise<RunResult> =>
    runCli({
      spawner: deps.spawner ?? nodeSpawner,
      killGroup: deps.killGroup ?? killProcessGroup,
      args,
      cwd: workspace.workDir,
      env,
      stdin: '',
      timeoutMs: PREFLIGHT_TIMEOUT_MS,
      maxOutputBytes: PREFLIGHT_MAX_OUTPUT,
    });
  const ok = (r: RunResult): r is Extract<RunResult, { kind: 'exited' }> =>
    r.kind === 'exited' && r.code === 0 && r.signal === null;

  const versionRun = await run(['--version']);
  if (!ok(versionRun)) return fail('command_failed', null, ['--version']);
  const version = readCliVersion(versionRun.stdout);
  if (version === undefined) return fail('version_unreadable', null);
  if (!versionInRange(version, deps.config.cliVersion)) {
    return fail('version_out_of_range', version, [
      `>=${deps.config.cliVersion.min} <${deps.config.cliVersion.maxExclusive}`,
    ]);
  }

  const helpRun = await run(['--help']);
  if (!ok(helpRun)) return fail('command_failed', version, ['--help']);
  const missing = missingFlags(helpRun.stdout);
  if (missing.length > 0) return fail('missing_flags', version, missing);

  const authRun = await run(['auth', 'status']);
  if (authRun.kind !== 'exited') {
    return fail('command_failed', version, ['auth status']);
  }
  const verdict =
    authRun.code === 0 ? authVerdict(authRun.stdout) : 'not_logged_in';
  if (verdict !== 'logged_in') return fail(verdict, version);

  return { ok: true, cliVersion: version };
}
