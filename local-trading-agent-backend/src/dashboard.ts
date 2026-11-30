import { readFileSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { CLAUDE_DEFAULTS } from './claude/config.js';
import { windowNightAt } from './claude/window.js';
import { readTradingConfig } from './trader/trading-config.js';
import { TRADER_LOCK_KEY } from './trader/trader-store.js';

// `pnpm dashboard [--port 8788]`: a read-only status page for the paper
// trader, on 127.0.0.1 only. It is a viewer, not part of the trading path:
// every session runs with default_transaction_read_only, there is no write
// route, and only GET / and GET /api/status exist. Claude output is shown as
// text by the page (textContent), never as HTML.

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const PAGE_PATH = join(APP_DIR, 'dashboard', 'index.html');
const STATS_MIN_SAMPLES = 30;
const DAY_MS = 86_400_000;

function portFromArgs(argv: readonly string[]): number {
  const i = argv.indexOf('--port');
  if (i === -1) return 8788;
  const port = Number(argv[i + 1]);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    process.stderr.write('usage: dashboard [--port 1024-65535]\n');
    process.exit(2);
  }
  return port;
}

const databaseUrl = process.env.DATABASE_URL;
if (databaseUrl === undefined || databaseUrl === '') {
  process.stderr.write('DATABASE_URL is not set\n');
  process.exit(2);
}
const port = portFromArgs(process.argv.slice(2));

const pool = new Pool({
  connectionString: databaseUrl,
  max: 2,
  connectionTimeoutMillis: 5_000,
  application_name: 'local-trading-agent-dashboard',
  options: '-c default_transaction_read_only=on -c statement_timeout=5000',
});

type Row = Record<string, unknown>;
async function q(text: string, values: unknown[] = []): Promise<Row[]> {
  return (await pool.query(text, values)).rows as Row[];
}

function liveStrategyVersion(): string | null {
  try {
    return readTradingConfig(
      join(APP_DIR, 'config', 'trading.json'),
      readFileSync,
    ).liveStrategyVersion;
  } catch {
    return null;
  }
}

/** The `reason` Claude gave, from the stored CLI output, if it parses. */
function claudeReason(output: unknown): string | null {
  if (typeof output !== 'string') return null;
  try {
    const parsed = JSON.parse(output) as Record<string, unknown>;
    const structured = (parsed.structured_output ?? parsed) as Record<
      string,
      unknown
    >;
    return typeof structured.reason === 'string' ? structured.reason : null;
  } catch {
    return null;
  }
}

async function status(): Promise<Record<string, unknown>> {
  const now = Date.now();
  const lockHigh = BigInt(TRADER_LOCK_KEY) >> 32n;
  const lockLow = BigInt(TRADER_LOCK_KEY) & 0xffffffffn;
  const strategyVersion = liveStrategyVersion();
  const night = windowNightAt(now, CLAUDE_DEFAULTS.window) ?? null;

  const [
    running,
    identity,
    kill,
    account,
    curve,
    openPositions,
    closed,
    fills,
    decisions,
    risk,
    events,
    entries,
    health,
    stats,
    calls,
  ] = await Promise.all([
    q(
      `select exists (select 1 from pg_locks where locktype = 'advisory'
         and granted and classid::bigint = $1 and objid::bigint = $2) as running`,
      [lockHigh.toString(), lockLow.toString()],
    ),
    q('select marker::text as marker from database_identity limit 1'),
    q('select engaged, reason, changed_at_ms from kill_switch limit 1'),
    q('select * from paper_account order by at_ms desc limit 1'),
    q(
      `select distinct on (at_ms / 900000) at_ms, equity from paper_account
       where at_ms > $1 order by at_ms / 900000, at_ms desc`,
      [now - 14 * DAY_MS],
    ),
    q(`select * from positions where status = 'OPEN' order by opened_at_ms`),
    q(
      `select p.id, p.symbol, p.entry_price, p.initial_stop, p.initial_quantity,
              p.opened_at_ms, p.closed_at_ms, p.close_reason,
              coalesce(sum(case when f.side = 'SELL' then f.quantity * f.price
                                else -f.quantity * f.price end) - sum(f.fee), 0) as pnl
       from positions p
       left join orders o on o.position_id = p.id
       left join fills f on f.client_order_id = o.client_order_id
       where p.status <> 'OPEN'
       group by p.id order by p.closed_at_ms desc nulls last limit 50`,
    ),
    q('select * from fills order by at_ms desc limit 30'),
    q(
      `select requested_at_ms, kind, symbol, decision, exit_reason, process_started,
              model, latency_ms, input_tokens, output_tokens, notional_cost_usd, output
       from claude_decisions order by requested_at_ms desc limit 30`,
    ),
    q(
      `select symbol, kind, evaluated_at_ms, approved, quantity,
              array(select n from unnest(check_names, check_passes) as t(n, ok)
                    where not ok) as failed
       from risk_events order by evaluated_at_ms desc limit 30`,
    ),
    q(
      `select at_ms, kind, symbol, reason from trader_events
       where kind <> 'data_health' order by at_ms desc limit 60`,
    ),
    q(
      `select symbol, count(*)::int as n from trade_entry_counter
       where entered_at_ms > $1 group by symbol`,
      [now - DAY_MS],
    ),
    q(
      `with latest as (
         select distinct on (c.asset_id) c.asset_id, c.open_time_ms, c.close
         from candles c
         where c.timeframe = '15m' and c.open_time_ms > $1
         order by c.asset_id, c.open_time_ms desc),
       last_tick as (select max(at_ms) as t from trader_events where kind = 'tick')
       select a.symbol, l.open_time_ms as last_open_ms, l.close as last_close,
              (select reason from trader_events e, last_tick
               where e.kind = 'data_health' and e.symbol = a.symbol
                 and e.at_ms > last_tick.t - 900000 order by e.at_ms desc limit 1)
                as incident
       from latest l join assets a on a.id = l.asset_id order by a.symbol`,
      [now - 3 * DAY_MS],
    ),
    strategyVersion === null
      ? Promise.resolve([])
      : q(
          `select market_regime, asset_regime, n, win_rate, expectancy_r
           from strategy_stats where strategy_version = $1 and split = 'train'
             and window_filter = 'd14' order by n desc`,
          [strategyVersion],
        ),
    q(
      `select kind, count(*)::int as n from claude_decisions
       where window_night = $1 and process_started group by kind`,
      [night ?? ''],
    ),
  ]);

  const expectedMarker = process.env.DATABASE_IDENTITY;
  const marker = identity[0]?.marker;
  const lastTick = events.find((e) => e.kind === 'tick') ?? null;

  return {
    at: now,
    running: running[0]?.running === true,
    mode: process.env.TRADER_MODE ?? null,
    identity:
      marker === undefined
        ? 'MISSING'
        : expectedMarker === marker
          ? 'VERIFIED'
          : 'MISMATCH',
    strategyVersion,
    killSwitch: kill[0] ?? null,
    account: account[0] ?? null,
    equityCurve: curve,
    openPositions,
    closedPositions: closed,
    fills,
    claude: {
      windowOpen: night !== null,
      night,
      caps: CLAUDE_DEFAULTS.caps,
      calls: Object.fromEntries(calls.map((c) => [String(c.kind), c.n])),
      decisions: decisions.map(({ output, ...rest }) => ({
        ...rest,
        reason: claudeReason(output),
      })),
    },
    riskEvents: risk,
    events,
    lastTick,
    entriesLast24h: Object.fromEntries(entries.map((e) => [e.symbol, e.n])),
    dataHealth: health,
    stats: stats.map((s) => ({
      ...s,
      known: Number(s.n) >= STATS_MIN_SAMPLES,
    })),
    statsMinSamples: STATS_MIN_SAMPLES,
  };
}

function allowedHost(req: IncomingMessage): boolean {
  // Refuse other Host headers (DNS rebinding): only this machine's names.
  const host = req.headers.host ?? '';
  return (
    host === `127.0.0.1:${String(port)}` || host === `localhost:${String(port)}`
  );
}

function send(res: ServerResponse, code: number, type: string, body: string) {
  res.writeHead(code, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy':
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'",
  });
  res.end(body);
}

const server = createServer((req, res) => {
  if (!allowedHost(req)) return send(res, 403, 'text/plain', 'forbidden\n');
  if (req.method !== 'GET') return send(res, 405, 'text/plain', 'GET only\n');
  if (req.url === '/' || req.url === '/index.html') {
    return send(
      res,
      200,
      'text/html; charset=utf-8',
      readFileSync(PAGE_PATH, 'utf8'),
    );
  }
  if (req.url === '/api/status') {
    status().then(
      (body) => send(res, 200, 'application/json', JSON.stringify(body)),
      (error: unknown) => {
        const name = error instanceof Error ? error.name : 'Error';
        send(res, 503, 'application/json', JSON.stringify({ error: name }));
      },
    );
    return;
  }
  send(res, 404, 'text/plain', 'not found\n');
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(
    `dashboard on http://127.0.0.1:${String(port)}/ (read-only)\n`,
  );
});

const stop = () => {
  server.close();
  void pool.end().finally(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
