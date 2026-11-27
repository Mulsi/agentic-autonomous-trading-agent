import { Decimal } from '../shared/decimal.js';

// The daily report (M6, S11 minimal). Pure (D13): the caller reads the rows
// from the database (report-store.ts) and passes them in; nothing here reads
// a log (S0c review). One UTC day per report. Money stays Decimal and is
// printed with toFixed.

export interface ReportAccountRow {
  readonly atMs: number;
  readonly equity: Decimal;
  readonly cash: Decimal;
  readonly realizedPnl: Decimal;
  readonly feesPaid: Decimal;
}

export interface ReportPositionRow {
  readonly id: string;
  readonly symbol: string;
  readonly status: string;
  readonly quantity: Decimal;
  readonly costPerUnit: Decimal;
  readonly mark: Decimal | undefined;
  readonly stop: Decimal;
  readonly openedAtMs: number;
  readonly closedAtMs: number | undefined;
  readonly closeReason: string | undefined;
}

export interface ReportFillRow {
  readonly side: string;
  /** The order type: MARKET and STOP fills carry slippage, TARGET does not. */
  readonly orderType: string;
  readonly quantity: Decimal;
  readonly price: Decimal;
  readonly fee: Decimal;
}

export interface ReportRows {
  readonly date: string;
  readonly fromMs: number;
  readonly toMs: number;
  /** The last account row before the day, if any. */
  readonly accountBefore: ReportAccountRow | undefined;
  /** Account rows inside the day, ascending. */
  readonly accountRows: readonly ReportAccountRow[];
  /** The highest equity ever saved up to the end of the day. */
  readonly peakEquity: Decimal | undefined;
  readonly positions: readonly ReportPositionRow[];
  readonly entrySymbols: readonly string[];
  readonly candidateReasons: readonly string[];
  readonly claude: readonly {
    readonly kind: string;
    readonly decision: string;
    readonly exitReason: string;
    readonly windowNight: string | null;
    readonly processStarted: boolean;
  }[];
  readonly claudeCaps: { readonly entry: number; readonly reassess: number };
  readonly riskEvents: readonly {
    readonly approved: boolean;
    readonly checkNames: readonly string[];
    readonly checkPasses: readonly boolean[];
  }[];
  readonly fills: readonly ReportFillRow[];
  /** paper_slippage_bps from the policy, to price the slippage paid. */
  readonly slippageBps: Decimal;
  readonly dataHealth: readonly {
    symbol: string | undefined;
    reason: string;
  }[];
  readonly quarantined: readonly { reason: string; count: number }[];
  readonly errors: readonly string[];
}

const BPS = new Decimal(10_000);
const ZERO = new Decimal(0);

function tally(items: readonly string[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** The leading code of a reason, e.g. `claude_WAIT` of `claude_WAIT:cooldown`. */
const head = (reason: string): string => reason.split(':')[0] ?? reason;

function table(header: readonly string[], rows: readonly string[][]): string[] {
  if (rows.length === 0) return ['None.'];
  return [
    `| ${header.join(' | ')} |`,
    `|${header.map(() => '---').join('|')}|`,
    ...rows.map((row) => `| ${row.join(' | ')} |`),
  ];
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** Largest fall from a running peak, as a fraction of that peak. */
export function maxDrawdown(
  start: Decimal | undefined,
  equities: readonly Decimal[],
): Decimal {
  let peak = start;
  let worst = ZERO;
  for (const equity of equities) {
    if (peak === undefined || equity.greaterThan(peak)) peak = equity;
    if (peak.greaterThan(0)) {
      const drop = peak.minus(equity).div(peak);
      if (drop.greaterThan(worst)) worst = drop;
    }
  }
  return worst;
}

/** Slippage paid on one fill at the paper slippage rate. */
export function fillSlippage(
  fill: ReportFillRow,
  slippageBps: Decimal,
): Decimal {
  if (fill.orderType === 'TARGET') return ZERO;
  const s = slippageBps.div(BPS);
  const notional = fill.quantity.times(fill.price);
  // BUY paid ask x (1 + s); a market or stop SELL got bid x (1 - s).
  return fill.side === 'BUY'
    ? notional.times(s).div(s.plus(1))
    : notional.times(s).div(new Decimal(1).minus(s));
}

const pct = (fraction: Decimal): string => `${fraction.times(100).toFixed(2)}%`;

export function renderDailyReport(
  rows: ReportRows,
  generatedAtMs: number,
): string {
  const lines: string[] = [];
  const startRow = rows.accountBefore ?? rows.accountRows[0];
  const endRow = rows.accountRows.at(-1) ?? rows.accountBefore;

  lines.push(`# Daily report ${rows.date} (UTC)`);
  lines.push('');
  lines.push(
    `Period ${iso(rows.fromMs)} to ${iso(rows.toMs)}. Generated ${iso(generatedAtMs)} from the database only. Paper trading; every number is provisional.`,
  );

  lines.push('', '## Equity and P&L', '');
  if (startRow === undefined || endRow === undefined) {
    lines.push('No paper account saved yet.');
  } else {
    const pnl = endRow.equity.minus(startRow.equity);
    const realized = endRow.realizedPnl.minus(startRow.realizedPnl);
    const dayDd = maxDrawdown(
      startRow.equity,
      rows.accountRows.map((r) => r.equity),
    );
    const peak = rows.peakEquity ?? endRow.equity;
    const fromPeak = peak.greaterThan(0)
      ? Decimal.max(ZERO, peak.minus(endRow.equity).div(peak))
      : ZERO;
    lines.push(
      ...table(
        ['Measure', 'Value (USDT)'],
        [
          ['Equity at start', startRow.equity.toFixed(2)],
          ['Equity at end', endRow.equity.toFixed(2)],
          ['P&L (equity change)', pnl.toFixed(2)],
          ['Realized P&L', realized.toFixed(2)],
          ['Cash at end', endRow.cash.toFixed(2)],
          ['Max drawdown in the day', pct(dayDd)],
          ['Drawdown from peak at end', pct(fromPeak)],
        ],
      ),
    );
  }

  lines.push('', '## Open positions at end of day', '');
  const open = rows.positions.filter(
    (p) =>
      p.openedAtMs < rows.toMs &&
      (p.closedAtMs === undefined || p.closedAtMs >= rows.toMs),
  );
  lines.push(
    ...table(
      ['Symbol', 'Quantity now', 'Cost/unit', 'Mark', 'Stop', 'Opened'],
      open.map((p) => [
        p.symbol,
        p.quantity.toFixed(),
        p.costPerUnit.toFixed(4),
        p.mark?.toFixed(4) ?? 'unknown',
        p.stop.toFixed(4),
        iso(p.openedAtMs),
      ]),
    ),
  );

  lines.push('', '## Entries per asset', '');
  lines.push(
    ...table(
      ['Symbol', 'Entries'],
      tally(rows.entrySymbols).map(([s, n]) => [s, String(n)]),
    ),
  );

  lines.push('', '## Candidates', '');
  lines.push(`Total: ${String(rows.candidateReasons.length)}.`, '');
  lines.push(
    ...table(
      ['Outcome', 'Count'],
      tally(rows.candidateReasons.map(head)).map(([r, n]) => [r, String(n)]),
    ),
  );

  const entryDecisions = rows.claude.filter((c) => c.kind === 'entry');
  lines.push('', '## Claude decisions (entry reviews)', '');
  lines.push(
    ...table(
      ['Decision', 'Count'],
      ['BUY', 'WAIT', 'REJECT'].map((d) => [
        d,
        String(entryDecisions.filter((c) => c.decision === d).length),
      ]),
    ),
  );
  const waits = entryDecisions
    .filter((c) => c.decision === 'WAIT')
    .map((c) => c.exitReason);
  if (waits.length > 0) {
    lines.push('', 'WAIT reasons:', '');
    lines.push(
      ...table(
        ['Reason', 'Count'],
        tally(waits).map(([r, n]) => [r, String(n)]),
      ),
    );
  }

  lines.push('', '## Claude calls against the nightly cap', '');
  const started = rows.claude.filter(
    (c) => c.processStarted && c.windowNight !== null,
  );
  const nights = tally(started.map((c) => `${c.windowNight ?? ''} ${c.kind}`));
  lines.push(
    ...table(
      ['Night', 'Kind', 'Calls', 'Cap'],
      nights.map(([key, n]) => {
        const [night = '', kind = ''] = key.split(' ');
        const cap =
          kind === 'reassess'
            ? rows.claudeCaps.reassess
            : rows.claudeCaps.entry;
        return [night, kind, String(n), String(cap)];
      }),
    ),
  );

  lines.push('', '## Risk rejections by check', '');
  const rejected = rows.riskEvents.filter((e) => !e.approved);
  lines.push(
    `Approved: ${String(rows.riskEvents.length - rejected.length)}. Rejected: ${String(rejected.length)}.`,
    '',
  );
  lines.push(
    ...table(
      ['Check', 'Failures'],
      tally(
        rejected.flatMap((e) =>
          e.checkNames.filter((_, i) => e.checkPasses[i] === false),
        ),
      ).map(([c, n]) => [c, String(n)]),
    ),
  );

  lines.push('', '## Exits by reason', '');
  const closed = rows.positions.filter(
    (p) =>
      p.closedAtMs !== undefined &&
      p.closedAtMs >= rows.fromMs &&
      p.closedAtMs < rows.toMs,
  );
  lines.push(
    ...table(
      ['Position close reason', 'Count'],
      tally(closed.map((p) => p.closeReason ?? 'unknown')).map(([r, n]) => [
        r,
        String(n),
      ]),
    ),
  );
  const sells = rows.fills.filter((f) => f.side === 'SELL');
  lines.push(
    '',
    'Sell fills by order type (TARGET includes TP1 partials):',
    '',
  );
  lines.push(
    ...table(
      ['Order type', 'Fills'],
      tally(sells.map((f) => f.orderType)).map(([t, n]) => [t, String(n)]),
    ),
  );

  lines.push('', '## Fees and slippage', '');
  const fees = rows.fills.reduce((sum, f) => sum.plus(f.fee), ZERO);
  const slippage = rows.fills.reduce(
    (sum, f) => sum.plus(fillSlippage(f, rows.slippageBps)),
    ZERO,
  );
  lines.push(
    ...table(
      ['Measure', 'Value'],
      [
        ['Fills', String(rows.fills.length)],
        ['Fees (USDT)', fees.toFixed(4)],
        [
          `Slippage at ${rows.slippageBps.toFixed()} bps (USDT)`,
          slippage.toFixed(4),
        ],
      ],
    ),
  );

  lines.push('', '## Data-health incidents', '');
  lines.push(
    ...table(
      ['Symbol', 'State and causes', 'Ticks'],
      tally(
        rows.dataHealth.map((d) => `${d.symbol ?? '-'}\u0000${d.reason}`),
      ).map(([key, n]) => {
        const [symbol = '', reason = ''] = key.split('\u0000');
        return [symbol, reason, String(n)];
      }),
    ),
  );
  if (rows.quarantined.length > 0) {
    lines.push('', 'Quarantined rows stored in the day:', '');
    lines.push(
      ...table(
        ['Reason', 'Rows'],
        rows.quarantined.map((q) => [q.reason, String(q.count)]),
      ),
    );
  }

  lines.push('', '## Loop errors', '');
  lines.push(
    ...table(
      ['Step', 'Count'],
      tally(rows.errors).map(([e, n]) => [e, String(n)]),
    ),
  );
  lines.push('');
  return lines.join('\n');
}
