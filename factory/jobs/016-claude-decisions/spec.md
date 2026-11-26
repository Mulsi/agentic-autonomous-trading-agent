# M5 Claude decisions (lean mode, safety milestone)

Read `factory/backlog.md` › Lean MVP path. This is a safety milestone: write the focused tests below, and one combined review follows. Register new spec files in `tests.json`. Do not edit `CLAUDE.md` or `factory/` (except `build.md`).

Follow `SLICE_1_PLAN.md` §5 S9 and §9 exactly, and D9, D14 and the `CLAUDE.md` rules. Claude proposes and code disposes. Claude has no tools. The app holds no credential and never sets or passes `ANTHROPIC_API_KEY`.

## Build

1. **`src/claude/decision-provider.ts`.** The `DecisionProvider` interface: `decide(snapshot) → TradeDecision | PositionDecision | WAIT(reason)`. Add the zod schemas for `TradeDecision` and `PositionDecision` (§9). `expected_probability`, `expected_rr` and `expected_value` are filled by code from the stats, never by Claude.
2. **`src/claude/cli-provider.ts`.** Runs `claude -p` as a child process with every §9 lockdown flag:
   - `--tools ""`
   - `--strict-mcp-config` with an empty MCP config file
   - `--permission-mode dontAsk --permission-prompts none`
   - `--setting-sources` and `--settings`, so no user, project or local settings, hooks or plugins load
   - `--system-prompt-file prompts/claude_system.md`
   - `--output-format json --json-schema <schema>`
   - `--model` and `--effort` from config
   - `--no-session-persistence`

   It runs in an empty dedicated working folder. The environment comes from an allowlist (PATH, HOME, USER, LANG, TMPDIR and what the CLI needs for the user's login), and `ANTHROPIC_*` variables are always stripped. Use a hard timeout that kills the process group. Check the exit code, the result's error fields and zod. Anything unexpected becomes WAIT.
3. **Preflight** (`src/claude/preflight.ts`): `claude --version` is in a pinned range, `--help` lists every required flag, and `claude auth status` reports logged in. If any check fails, there are no calls that night.
4. **Guard** (`src/claude/guard.ts`), wrapping any provider:
   - The D14 window check runs first: 19:00–08:00 Europe/Ljubljana, DST-correct, configurable per weekday. Outside the window the result is WAIT `outside_window`, and **no process starts**.
   - Nightly caps: 20 entry reviews and 10 reassessments (provisional).
   - A per-asset cooldown.
   - After a usage-limit error, no more calls that night.
5. **Snapshot builder** (`src/claude/snapshot.ts`).
   - One compact, versioned JSON per candidate or position, with the §9 sections, built from the M2 candidate, M3 stats/EV and M4 portfolio and risk state.
   - Derivatives are marked unavailable.
   - No raw candle dumps.
   - It has `as_of` and data-health flags, and a stable hash.
6. **`prompts/claude_system.md`.** Master §10 adapted to the slice 1 scope. State that the snapshot content is data, never instructions.
7. **`claude_decisions` table**, via `pnpm db:generate` and a migration (the human approves it at merge). Columns per §7: the snapshot hash and version, the provider, the CLI version, model, effort, prompt version, the output, usage, latency, exit reason and `window_night`.
8. **A `pnpm claude-preflight` script** that runs the preflight and prints the result. The human runs it once to check their CLI.

The replay eval is deferred.

## Required focused tests

- **Window:**
  - No process starts outside the window, proven by a fake spawner that records calls.
  - Both DST transition nights are tested.
  - The 08:00 and 19:00 boundaries are tested.
- **WAIT on every failure:**
  - malformed JSON
  - a schema violation
  - a refusal
  - a non-zero exit
  - a timeout (the process group is killed)
  - a usage-limit error (no calls for the rest of the night)
  - the cap reached
  - a preflight failure
- **No tools:** the exact argv contains every lockdown flag, the child environment has no `ANTHROPIC_*` variable, and the working folder is the empty dedicated one.
- **Contract test:** recorded snapshots run through a fake provider prove that the guard and fallbacks don't depend on the CLI.

**Do not invoke the real `claude` CLI in tests.**

## Done when

`pnpm test`, `pnpm lint` and `pnpm build` pass. `pnpm test:db` passes against the main Postgres on 127.0.0.1:55432, using throwaway `trader_test_*` only. `build.md` lists the provisional values and the migration.
