import { CLAUDE_DEFAULTS } from './claude/config.js';
import { runPreflight, type PreflightResult } from './claude/preflight.js';
import { CLI_ENV_ALLOWLIST } from './claude/process.js';
import { readEnvironmentKeys } from './config/config.module.js';

// `pnpm claude-preflight` (M5): runs the nightly preflight once against the
// installed `claude` CLI and prints one JSON line. The human runs it to check
// their CLI. It reads no .env, opens no database, makes no Claude call, and
// prints no CLI output: only the verdict, the version and missing flags.
//
// Exit codes: 0 when every check passes, 1 otherwise.

function preflightLine(result: PreflightResult): string {
  return `${JSON.stringify({ claude_preflight: result })}\n`;
}

async function main(): Promise<void> {
  const result = await runPreflight({
    config: CLAUDE_DEFAULTS,
    parentEnv: readEnvironmentKeys(CLI_ENV_ALLOWLIST),
  });
  process.stdout.write(preflightLine(result));
  process.exitCode = result.ok ? 0 : 1;
}

await main();
