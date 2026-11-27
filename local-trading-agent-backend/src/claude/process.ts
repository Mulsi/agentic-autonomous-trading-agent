import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The child-process plumbing the CLI provider and the preflight share (M5):
// the environment allowlist, the dedicated empty working folder, and one run
// with a hard timeout that kills the whole process group. The spawner and the
// killer are injected, so tests never start the real `claude` CLI.

export const CLAUDE_COMMAND = 'claude';

/**
 * The only parent variables the child sees: what a shell and the CLI need to
 * find the user's own login (HOME, USER and CLAUDE_CONFIG_DIR locate it). No
 * credential is on this list, and no ANTHROPIC_* variable ever passes.
 */
export const CLI_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'CLAUDE_CONFIG_DIR',
] as const;

/** Set by code: keeps the pinned CLI version fixed through the night. */
const FIXED_ENV: Readonly<Record<string, string>> = Object.freeze({
  DISABLE_AUTOUPDATER: '1',
});

const isAnthropicKey = (key: string): boolean =>
  key.toUpperCase().startsWith('ANTHROPIC_');

/** The child's environment: allowlisted parent keys plus the fixed ones. */
export function childEnvironment(
  parent: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of CLI_ENV_ALLOWLIST) {
    const value = parent[key];
    if (typeof value === 'string' && !isAnthropicKey(key)) env[key] = value;
  }
  for (const [key, value] of Object.entries(FIXED_ENV)) env[key] = value;
  for (const key of Object.keys(env)) {
    if (isAnthropicKey(key)) delete env[key];
  }
  return env;
}

export interface Workspace {
  /** The empty working folder every call runs in. */
  readonly workDir: string;
  /** The empty MCP config: no servers. */
  readonly mcpConfigPath: string;
  /** The settings file: no hooks. */
  readonly settingsPath: string;
}

export const EMPTY_MCP_CONFIG = '{"mcpServers":{}}\n';
export const LOCKED_SETTINGS = '{"disableAllHooks":true}\n';

/**
 * Creates `<base>/work` and `<base>/config`, writes the two config files
 * outside the working folder, and returns undefined if `work` is not empty.
 */
export function prepareWorkspace(baseDir: string): Workspace | undefined {
  const workDir = join(baseDir, 'work');
  const configDir = join(baseDir, 'config');
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  if (readdirSync(workDir).length !== 0) return undefined;
  const mcpConfigPath = join(configDir, 'mcp.json');
  const settingsPath = join(configDir, 'settings.json');
  writeFileSync(mcpConfigPath, EMPTY_MCP_CONFIG, { mode: 0o600 });
  writeFileSync(settingsPath, LOCKED_SETTINGS, { mode: 0o600 });
  return { workDir, mcpConfigPath, settingsPath };
}

/** The slice of a ChildProcess the runner uses. */
export interface SpawnedProcess {
  readonly pid?: number | undefined;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  readonly stdin: NodeJS.WritableStream | null;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(
    event: 'close',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
}

export interface SpawnOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** Always true: the child leads its own process group. */
  readonly detached: true;
}

export type Spawner = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => SpawnedProcess;

/** Sends `signal` to process group `pgid`. */
export type GroupKiller = (pgid: number, signal: NodeJS.Signals) => void;

/** Never runs a shell: argv goes to the program as it is. */
export const nodeSpawner: Spawner = (command, args, options) =>
  spawn(command, [...args], {
    cwd: options.cwd,
    env: { ...options.env },
    detached: options.detached,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

export const killProcessGroup: GroupKiller = (pgid, signal) => {
  process.kill(-pgid, signal);
};

export type RunResult =
  | {
      readonly kind: 'exited';
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly stdout: string;
      readonly stderr: string;
    }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'spawn_error' };

export interface RunOptions {
  readonly spawner: Spawner;
  readonly killGroup: GroupKiller;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stdin: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  /** Called once, right after the spawner returned a process. */
  readonly onSpawned?: () => void;
}

/**
 * One run of the CLI. On the timeout or an oversize output the whole process
 * group gets SIGKILL and the run ends at once; nothing is retried.
 */
export function runCli(options: RunOptions): Promise<RunResult> {
  return new Promise((resolve) => {
    let spawned: SpawnedProcess;
    try {
      spawned = options.spawner(CLAUDE_COMMAND, options.args, {
        cwd: options.cwd,
        env: options.env,
        detached: true,
      });
    } catch {
      resolve({ kind: 'spawn_error' });
      return;
    }
    try {
      options.onSpawned?.();
    } catch {
      // A hook never stops the run or its timeout.
    }

    let settled = false;
    const finish = (result: RunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const kill = (): void => {
      const pid = spawned.pid;
      if (pid === undefined) return;
      try {
        options.killGroup(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    };

    // The verdict is settled before the kill, so the close it causes is ignored.
    const timer = setTimeout(() => {
      finish({ kind: 'timeout' });
      kill();
    }, options.timeoutMs);

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let bytes = 0;
    const collect =
      (into: Buffer[]) =>
      (chunk: Buffer | string): void => {
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        bytes += buffer.length;
        if (bytes > options.maxOutputBytes) {
          finish({ kind: 'too_large' });
          kill();
          return;
        }
        into.push(buffer);
      };
    spawned.stdout?.on('data', collect(out));
    spawned.stderr?.on('data', collect(err));
    spawned.once('error', () => {
      finish({ kind: 'spawn_error' });
      kill();
    });
    spawned.once('close', (code, signal) => {
      finish({
        kind: 'exited',
        code,
        signal,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
    if (spawned.stdin !== null) {
      spawned.stdin.on('error', () => undefined);
      spawned.stdin.end(options.stdin);
    }
  });
}
