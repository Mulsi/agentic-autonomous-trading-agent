# Human approval, 2026-11-26

The user approved M5 (migration 0007, the config.module.ts change, provisional Claude settings) and these M6 emergency thresholds:

| Key | Value |
|---|---|
| BTC drop within one closed 15m bar | 3% (`"0.03"`) |
| Spread blowout on a held asset | 50 bps |
| No fresh price for a held asset | 600000 ms (10 min) |
| positionTickMs | 60000 |
| Live strategy version | `trend_continuation-m2-2` |

`config/trading.example.json` keeps `SET_ME` placeholders. The orchestrator writes the real `config/trading.json` with these values after merge; the builder does not.
