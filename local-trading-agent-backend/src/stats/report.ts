import type { Decimal } from '../shared/decimal.js';
import { EV_PARAMS } from './ev.js';
import type { BookName, ReplayResult, TradeRecord } from './replay.js';
import { byRegime, summarize, type Summary } from './stats.js';
import type { Tuning } from './tuning.js';

// The replay report (M3), as markdown. Pure: the CLI writes the file.

const iso = (ms: number): string => new Date(ms).toISOString();

function fmt(value: Decimal | undefined, digits = 3): string {
  return value === undefined ? 'n/a' : value.toFixed(digits);
}

function pct(value: Decimal | undefined): string {
  return value === undefined ? 'n/a' : `${value.times(100).toFixed(1)}%`;
}

function summaryCells(s: Summary): string {
  return `${String(s.trades)} | ${pct(s.winRate)} | ${fmt(s.expectancyR)} | ${fmt(s.totalR, 2)} | ${fmt(s.maxDrawdownR, 2)} | ${fmt(s.profitFactor, 2)}`;
}

function groupTable(
  label: string,
  groups: readonly [string, readonly TradeRecord[]][],
): string[] {
  const lines = [
    `| ${label} | trades | win rate | avg win R | avg loss R | expectancy R | total R | max DD R | profit factor |`,
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const [key, trades] of groups) {
    const s = summarize(trades);
    lines.push(
      `| ${key} | ${String(s.trades)} | ${pct(s.winRate)} | ${fmt(s.avgWinR)} | ${fmt(s.avgLossR)} | ${fmt(s.expectancyR)} | ${fmt(s.totalR, 2)} | ${fmt(s.maxDrawdownR, 2)} | ${fmt(s.profitFactor, 2)} |`,
    );
  }
  if (groups.length === 0) lines.push('| (none) | 0 | | | | | | | |');
  return lines;
}

function bySymbol(trades: readonly TradeRecord[]): [string, TradeRecord[]][] {
  const groups = new Map<string, TradeRecord[]>();
  for (const trade of trades) {
    const group = groups.get(trade.symbol) ?? [];
    group.push(trade);
    groups.set(trade.symbol, group);
  }
  return [...groups].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function exitReasons(trades: readonly TradeRecord[]): string {
  const counts = new Map<string, number>();
  for (const trade of trades) {
    for (const fill of trade.exits) {
      counts.set(fill.reason, (counts.get(fill.reason) ?? 0) + 1);
    }
  }
  return [...counts]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([reason, count]) => `${reason} ${String(count)}`)
    .join(', ');
}

function byYear(trades: readonly TradeRecord[]): [string, TradeRecord[]][] {
  const groups = new Map<string, TradeRecord[]>();
  for (const trade of trades) {
    const year = String(new Date(trade.entryTimeMs).getUTCFullYear());
    const group = groups.get(year) ?? [];
    group.push(trade);
    groups.set(year, group);
  }
  return [...groups].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The tuning sections: the override, filtered candidates, and per year. */
function tuningLines(result: ReplayResult, tuning: Tuning): string[] {
  return [
    '',
    '## Tuning override (replay only)',
    '',
    'Parameters changed from the defaults (STRATEGY_PARAMS, EXIT_PARAMS, and replay-only candidate filters):',
    '',
    '```json',
    JSON.stringify(tuning.override, null, 2),
    '```',
    '',
    `Candidates dropped by the tuning filters: ${String(result.tuningFiltered)}.`,
    '',
    '## Per entry year, d14',
    '',
    ...groupTable('year (UTC)', byYear(result.books.d14.trades)),
  ];
}

const BOOK_TITLE: Record<BookName, string> = {
  d14: 'D14-filtered (signal bar closed 19:00-08:00 Europe/Ljubljana; what live trades)',
  all: 'Unfiltered (every candidate, around the clock)',
};

export function renderReport(
  result: ReplayResult,
  statsWritten: boolean,
  tuning?: Tuning,
): string {
  const lines: string[] = [];
  const c = result.costs;
  lines.push(
    `# Replay ${result.strategyVersion}, ${result.split} split`,
    '',
    '**PROVISIONAL.** Paper-only baseline statistics (D6, §5 S6). Not for live use.',
    '',
    `- Range: ${iso(result.range.fromMs)} to ${iso(result.range.toMs)} (signal bars closing in the range; open positions closed at the end)`,
    `- Symbols (${String(result.symbols.length)}): ${result.symbols.join(', ')}`,
    `- 15m steps: ${String(result.steps)}; candidates from evaluateAt: ${String(result.candidates)}`,
    `- Symbol evaluations by status: ${Object.entries(result.statusCounts)
      .map(([status, count]) => `${status} ${String(count)}`)
      .join(', ')}`,
    `- strategy_stats written: ${statsWritten ? 'yes' : 'no'}`,
    '',
    "> **Survivorship bias.** The universe is today's liquid list projected backward, so coins that faded or were delisted are missing and these numbers are optimistic. W5 fixes this; until then every figure here is PROVISIONAL.",
    '',
    '## Overall',
    '',
    '| book | trades | win rate | expectancy R | total R | max DD R | profit factor |',
    '|---|---:|---:|---:|---:|---:|---:|',
  );
  for (const book of ['d14', 'all'] as const) {
    lines.push(
      `| ${book} | ${summaryCells(summarize(result.books[book].trades))} |`,
    );
  }

  lines.push(
    '',
    '## D14-filtered against unfiltered',
    '',
    'Each book is its own simulation over the same evaluations: the filtered book never opens a position from a signal outside the window, so its positions do not block later in-window signals.',
    '',
  );
  for (const book of ['d14', 'all'] as const) {
    const r = result.books[book];
    lines.push(
      `- **${book}**: ${BOOK_TITLE[book]}. Exit fills: ${exitReasons(r.trades) || 'none'}. Skipped candidates: ${Object.entries(
        r.skips,
      )
        .map(([reason, count]) => `${reason} ${String(count)}`)
        .join(
          ', ',
        )}. Missing 15m bars while a position was open: ${String(r.missingBarsWhileOpen)} with no candle at all, ${String(r.quarantinedBarsWhileOpen)} managed from a quarantined outlier candle. Exit fills from a quarantined candle: ${String(r.exitsFromQuarantinedBar)}.`,
    );
  }

  for (const book of ['d14', 'all'] as const) {
    lines.push(
      '',
      `## Per regime bucket, ${book}`,
      '',
      `EV needs at least ${String(EV_PARAMS.statsMinSamples.value)} trades in a D14 train bucket (stats_min_samples); smaller buckets are UNKNOWN.`,
      '',
      ...groupTable('market/asset regime', byRegime(result.books[book].trades)),
    );
  }

  for (const book of ['d14', 'all'] as const) {
    lines.push(
      '',
      `## Per symbol, ${book}`,
      '',
      ...groupTable('symbol', bySymbol(result.books[book].trades)),
    );
  }

  if (tuning !== undefined) lines.push(...tuningLines(result, tuning));

  lines.push(
    '',
    '## Cost assumptions',
    '',
    `- Cost model: ${c.version} (provisional)`,
    `- Slippage: ${c.slippageBps.toFixed()} bps per side (§8 paper_slippage_bps)`,
    `- Taker fee: ${c.takerFeeBps.toFixed()} bps per fill (§8 paper_taker_fee_bps)`,
    `- Half spread: ${c.halfSpreadBps.toFixed()} bps per side (builder value; §8 has none)`,
    '- Entry at the next 15m open plus slippage and half spread; exits at the stop or target, or the open on a gap, minus the same; the fee on every fill. Stop first when a bar touches both stop and target.',
    '- R is the raw entry minus the initial stop. Net R includes all costs.',
    '',
  );
  return lines.join('\n');
}
