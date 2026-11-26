# DB and e2e suites, run by the orchestrator

`build.md` skipped these suites. The builder believed `make db-up` would pull, but the pinned reference does resolve locally: `docker image inspect postgres:16.15@sha256:f9a7b9eb…657` succeeds, so S0g's `make db-up` passes `--pull never`.

At `4cb1f50`, from the worktree, on 2026-11-23:

- `make db-up`: exit 0, no "Pulling" line, migrations applied.
- `pnpm build`: exit 0.
- `pnpm test:db`: 9 files, 93 tests passed.
- `pnpm test:e2e`: 2 files, 41 tests passed.
- Teardown with `docker compose --env-file /dev/null --file docker-compose.yml down --volumes` removed only `010-rest-adapters_pgdata` and `010-rest-adapters_default`.
