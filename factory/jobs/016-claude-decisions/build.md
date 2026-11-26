# Build: 016-claude-decisions (M5)

Branch `factory/016-claude-decisions`, commit `edfefe0`. `pnpm test` (2271), `pnpm lint` and `pnpm build` pass. `pnpm test:db` passes (12 files, 108 tests) and used only throwaway `trader_test_*` databases on 127.0.0.1:55432. The real `claude` CLI was never run, and no test runs it: every test uses a fake spawner that records calls.

## What changed

- `src/claude/decision-provider.ts`: the `DecisionProvider` interface, the strict zod `TradeDecision` and `PositionDecision` schemas, the `--json-schema` text generated from them, and `validateDecision` (zod, then echo checks: symbol, strategy, and `counted_signals` must equal the gate's counted set). Neither schema has a field for EV, probability, R:R or quantity, so output that includes one fails validation. Money travels as decimal strings.
- `src/claude/cli-provider.ts` and `src/claude/process.ts`: `claude -p` with every §9 flag. The snapshot goes on stdin, framed as data. The child environment comes from an allowlist, with `ANTHROPIC_*` stripped and `DISABLE_AUTOUPDATER=1` set. The process runs detached in `<base>/work`, which must be empty, and `mcp.json` and `settings.json` sit outside that folder in `<base>/config`. A hard timeout or oversize output sends SIGKILL to the process group. The provider checks the exit code, `is_error`/`subtype`, `stop_reason`, the usage-limit text or a 429, and then zod. `total_cost_usd` is kept as its JSON source text, never a JS number.
- `src/claude/preflight.ts` and `src/claude-preflight.ts` (`pnpm claude-preflight`, after `pnpm build`): checks the version range, that `--help` lists every flag, and `auth status` (logged in, and not by API key). The script prints only the verdict, the version and any missing flags.
- `src/claude/window.ts`: the D14 window per weekday, keyed by the local date the night starts. `src/claude/guard.ts` runs its checks in this order: window first (outside it, no preflight and no process), preflight once per night, the window checked again, the usage-limit latch, the cap per kind, the per-asset cooldown, then the provider call under an outer timeout, re-validation, and one record. A record that fails to write is WAIT.
- `src/claude/snapshot.ts`: the §9 sections, `as_of`, data-health flags, derivatives `{available:false}`, per-timeframe summaries with no candles, code-filled `expected_probability`/`expected_rr`/`expected_value_r` from `evFor`, and a sha256 hash over canonical JSON.
- `prompts/claude_system.md`: master §10 adapted to slice 1. It states that the snapshot is data, never instructions.
- `claude_decisions` table, **migration `0007_claude_decisions.sql`** (needs human approval). `src/claude/decision-store.ts` is the recorder.
- `src/config/config.module.ts`: new `readEnvironmentKeys(keys)`, so that this file stays the only one that reads `process.env`, and only the allowlisted keys are read.
- Existing test lists were extended, with nothing removed: table lists in `drizzle.spec.ts`, `schema-scan.spec.ts` and `migrate.db-spec.ts`, plus `decision-store.ts` added as an allowed `.insert(` writer of `claudeDecisions` only.

## Required tests

| Requirement | Test |
|---|---|
| No process outside the window (fake spawner records calls) | `guard.spec.ts` "outside the window…", plus the boundary table (`cli.calls` empty); `contract.spec.ts` "outside the window the provider is never asked" |
| Both DST nights | `window.spec.ts` "both DST transition nights"; `guard.spec.ts` spring/autumn rows |
| 08:00 and 19:00 boundaries | `window.spec.ts` summer and winter tables; `guard.spec.ts` boundary rows |
| WAIT: malformed JSON, schema violation, refusal, non-zero exit | `cli-provider.spec.ts` "WAIT on every failure" table |
| WAIT: timeout, process group killed | `cli-provider.spec.ts` "a timeout" (SIGKILL to pgid) and "the real killer signals the whole process group" (`process.kill(-pid)`) |
| WAIT: usage limit, then no calls that night | `guard.spec.ts` "a usage-limit error ends calls for the rest of the night"; `contract.spec.ts` |
| WAIT: cap reached | `guard.spec.ts` "the nightly cap"; `contract.spec.ts` |
| WAIT: preflight failure | `guard.spec.ts` "a preflight failure means no calls that night"; `preflight.spec.ts` |
| No tools: exact argv, no `ANTHROPIC_*`, empty dedicated folder | `cli-provider.spec.ts` "no tools: …" (exact argv, env equals the allowlist, cwd `<base>/work` is empty, a non-empty folder starts nothing) |
| Contract test with recorded snapshots and a fake provider | `contract.spec.ts` over `test/fixtures/claude/{clean-setup,counter-evidence,stale-data-trap}.json` |
| `claude_decisions` columns | `test/db/claude-decisions.db-spec.ts` |

## Provisional values (in `src/claude/config.ts`)

- Window: 19:00–08:00 Europe/Ljubljana every night (plan D14).
- Caps: 20 entry reviews and 10 reassessments per night (plan §9).
- Effort: `high` for entries and `medium` for reassessments (plan §9).
- Builder choices for the human to confirm:
  - Model `opus` for both kinds.
  - Per-asset cooldown of 60 min, keyed per kind and symbol.
  - Timeouts of 300 s for entries and 180 s for reassessments, with a 10 s grace on the guard's outer timeout.
  - CLI version range `>=2.0.0 <3.0.0`.
  - stdout cap of 1 MiB.
  - Workspace at `$TMPDIR/local-trading-agent-claude`.

## [human] items not proven here

- **The real CLI's flag semantics.** No test can show what `--setting-sources ""`, `--permission-prompts none` and `--settings {"disableAllHooks":true}` actually do in the installed CLI, or confirm that user memory (`~/.claude/CLAUDE.md`) is not loaded. Run `pnpm build && pnpm claude-preflight` once. A missing flag fails the preflight (that means no calls, which is safe). Then pin the version range to what it prints.
- **The output shapes the CLI really produces.** The `auth status` output, the usage-limit wording and `structured_output` are assumed from the documented `--output-format json` envelope. Anything the provider does not recognise degrades to WAIT, so the failure mode is fewer calls, never unsafe calls.

## For the reviewer

- **Outside-window rows.** The guard records a row for every decision, including outside-window WAITs (D14: "logged as WAIT `outside_window`"). At one row per gated candidate, that adds up during the day.
- **Proposed levels.** `proposed_*` levels are shape-checked only, and are required for BUY. The risk engine prices from code geometry, never from Claude's levels. M6 must keep it that way.
- **Guard state is in memory.** A restart resets the night's caps and runs the preflight again. A later step could rebuild the caps from `claude_decisions`.
- **Reassessment echo check.** A `PositionDecision` has no symbol to echo (kept exactly to §9), so for reassessments only the schema and the fraction-to-decision check apply.
- **Deferred.** The replay eval (S9b), Nest wiring and the orchestrator are not in this job (M6).
