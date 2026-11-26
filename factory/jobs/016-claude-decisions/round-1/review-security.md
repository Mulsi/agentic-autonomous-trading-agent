VERDICT: PASS

Combined safety review (lean mode), round 1, of `factory/016-claude-decisions` at `edfefe0` against `main`. I read the diff only and did not rerun any suite.

## Checked, no defect

- **Tool boundary.** `lockdownArgs` (cli-provider.ts:43-76) passes every §9 flag: `--tools ""`, `--strict-mcp-config` plus an empty `--mcp-config`, `--permission-mode dontAsk`, `--permission-prompts none`, `--setting-sources ""`, `--settings` (`disableAllHooks`), `--system-prompt-file`, `--output-format json --json-schema`, `--model`/`--effort` from zod-validated config, and `--no-session-persistence`. No prompt goes in argv; the snapshot goes on stdin. `shell: false`, `detached: true`. The test pins the exact argv.
- **Environment.** `childEnvironment` (process.ts:38-51) builds the child environment from an explicit allowlist and strips `ANTHROPIC_*` twice. Nothing in the diff reads `process.env` except `readEnvironmentKeys`. `src/claude/**` holds no credential. The `sk-ant-must-never-pass` value in the tests is a fake placeholder that proves the stripping.
- **Workspace and timeout.** The process runs in `<base>/work`, and the run is refused unless that folder is empty. The config files live outside it. On a timeout or oversize output, `runCli` settles first and then sends SIGKILL to `-pid` (the process group). The guard also has an outer timeout.
- **Numbers stay with code.** The strict zod schemas have no EV, probability, R:R or quantity field, so any extra key fails validation. Money is a decimal string. The guard checks the provider's output again (guard.ts:205-208) with the echo check of symbol, strategy and the exact counted set, and the fraction must fit the decision. The snapshot's `expected_*` fields come from `evFor` and the stats rows. Proposed levels are only shape-checked, and the risk engine prices from code geometry. M6 must keep it that way, as build.md says.
- **D14 window.** `windowNightAt` runs before preflight, before the caps and before any spawn, and it runs again after preflight. Local time comes from `Intl` in Europe/Ljubljana, so both DST nights are right. Start is inclusive and end is exclusive. The cap and cooldown checks and their increments run with no `await` between them, so two concurrent calls cannot both get past the cap.
- **WAIT fallbacks.** WAIT covers a timeout, oversize output, a spawn error, a non-zero exit or signal, malformed output, `is_error` or a subtype other than success, a refusal or missing `structured_output`, a schema violation, an echo mismatch, a usage limit (it also latches the rest of the night), a preflight failure (also when the preflight throws), the cap, the cooldown, a provider throw and a failed record write. Preflight rejects API-key auth and fails closed when the auth output is unrecognized.
- **Network and dependencies.** No new dependency and no new network endpoint. The only outside process is the `claude` CLI.
- **Protected `config.module.ts`.** `readEnvironmentKeys` is additive and reads only the keys it is given. Its only caller passes `CLI_ENV_ALLOWLIST`. This file is still the single place that reads `process.env`. Acceptable.
- **Migration 0007.** It only adds things: one `CREATE TABLE` with CHECK constraints and one index, with no drops or alters and no role or grant changes. The journal entry is appended. `decision-store.ts` writes only `claudeDecisions` through drizzle bound parameters, and the insert-allowlist test pins that. The test-list edits only add entries.
- **Prompt.** `claude_system.md` states that the snapshot is data, never instructions, and it forbids EV, probability and quantity output.

## Non-blocking notes

1. **Claude's own text goes back into later snapshots.** In snapshot.ts:356-360, `earlier_reassessments[].reason` is earlier Claude output of up to 2000 characters. It comes back as data in the next reassessment snapshot. `canonicalJson` does not escape `<`, so a `reason` that contains `</snapshot>` would close the data frame in `userPrompt` (cli-provider.ts:79-87) early. The impact is bounded, because output is schema-validated and exits only reduce risk. Fix it in M6 by escaping `<` as `<` in the user prompt, or by passing only code-side reason codes back.
2. **Outer timeout record.** When the guard's outer timeout fires (guard.ts:202), the row is written with `noCall` meta (`process_started=false`, null model), but a process did start. This affects only the audit trail. Record the call settings instead.
3. **Workspace mode.** `mkdirSync(..., { mode: 0o700 })` does not tighten a folder that already exists. macOS gives each user their own `TMPDIR`, which limits the risk. Consider `chmod` or an ownership check if this ever runs on a shared `/tmp`.
4. **[human] user memory.** `HOME` is passed so the CLI can find the login. Whether `~/.claude/CLAUDE.md` still loads under `--setting-sources ""` is unproven. build.md already flags this for the `pnpm claude-preflight` check.

## Findings

None blocking.
