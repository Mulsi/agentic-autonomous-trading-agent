# ops

Operational examples for running the paper trader on this Mac (M6). Nothing
here is installed by the build. Slice 1 is paper only: no keys, no real
orders.

## Before the first run

1. Postgres is up and migrated: `make db-up` from the repo root. Migration
   `0008_trader_events` must be applied to the `trader` database.
2. `local-trading-agent-backend/config/trading.json` exists with the approved
   values (copy `config/trading.example.json`; every `SET_ME` must go, or
   `trader run` refuses to start).
3. The live strategy version has D14 train stats in `strategy_stats` (`pnpm
   replay ...`). Without them EV is UNKNOWN and every entry is refused.
4. `pnpm claude-preflight` passes (CLI version, lockdown flags, a login that
   is not an API key). A failing preflight only means no Claude calls that
   night; exits run regardless.
5. `pnpm build` in the app folder (`pnpm trader` runs `dist/trader.js`).

## Commands (from `local-trading-agent-backend/`)

```sh
pnpm trader run                     # the loop, in the foreground; Ctrl-C stops it cleanly
pnpm trader status                  # JSON: running, kill switch, identity, positions, equity,
                                    # entries per asset (24h), Claude calls tonight, data health
pnpm trader kill                    # engage the kill switch: no new entries; exits keep running
pnpm trader kill --flatten          # also close every position (by the running loop, or here)
pnpm trader resume                  # clear the kill switch
pnpm trader report [--date YYYY-MM-DD]   # reports/daily-<date>.md for that UTC day
```

The loop writes the daily report for the previous UTC day by itself at 08:05
Europe/Ljubljana. Only one `trader run` can hold the database lock at a time.

## launchd (optional, by hand)

`launchd/com.local.trader.plist.example` keeps `pnpm trader run` alive and
runs `caffeinate -s` for as long as the trader process lives: the Mac stays
awake on the charger and sleeps as usual on battery. Closing a MacBook lid
still sleeps it unless an external display is attached. Logs go to
`~/Library/Logs/trader/`.

Install:

```sh
mkdir -p ~/Library/Logs/trader
sed -e "s|__REPO__|$PWD|" \
    -e "s|__HOME__|$HOME|" \
    -e "s|__NODE_BIN_DIR__|$(dirname "$(command -v node)")|" \
    -e "s|__PNPM_BIN_DIR__|$(dirname "$(command -v pnpm)")|" \
    -e "s|__CLAUDE_BIN_DIR__|$(dirname "$(command -v claude)")|" \
    ops/launchd/com.local.trader.plist.example \
    > ~/Library/LaunchAgents/com.local.trader.plist   # run from the repo root
plutil -lint ~/Library/LaunchAgents/com.local.trader.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.local.trader.plist
launchctl print gui/$(id -u)/com.local.trader | head -20
```

Postgres must be up when the agent starts. `docker-compose.yml` sets
`restart: unless-stopped`, so the container comes back with Docker Desktop;
turn on Docker Desktop's "Start Docker Desktop when you sign in". Until the
database answers, the trader exits and launchd retries every 60 s.

Stop and uninstall:

```sh
launchctl bootout gui/$(id -u)/com.local.trader     # SIGTERM: the loop saves and exits
rm ~/Library/LaunchAgents/com.local.trader.plist
```

While the agent is installed, a manual `pnpm trader run` is refused (the lock
is held); use `status`, `kill`, `resume` and `report` alongside it freely.
