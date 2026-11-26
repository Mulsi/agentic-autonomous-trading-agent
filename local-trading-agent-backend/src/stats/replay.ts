import {
  closePosition,
  openPosition,
  updateOnBar,
  type ExitBar,
  type ExitFill,
  type ExitReason,
  type PositionState,
} from '../positions/exits.js';
import {
  INTERVAL_MS,
  type Candle,
  type KlineInterval,
} from '../market-data/normalizer.js';
import type { Regime } from '../regime/regime.js';
import type { Decimal } from '../shared/decimal.js';
import {
  inNightlyWindow,
  type NightlyWindow,
} from '../shared/nightly-window.js';
import {
  evaluateAt,
  type Candidate,
  type SymbolCandles,
  type SymbolStatus,
} from '../strategy/evaluate.js';
import { STRATEGY_PARAMS } from '../strategy/params.js';
import type { TradeGeometry } from '../strategy/trend-continuation.js';
import { PAPER_COSTS, settleTrade, type CostModel } from './fill-model.js';
import { passesTuning, type Tuning } from './tuning.js';

// The S6 replay (M3). Walks time in 15m steps, calls M2's evaluateAt (the
// live code, D13) at each close, and runs two simulated books from the same
// evaluations: `all` enters on every candidate, `d14` only on candidates
// whose signal bar closed inside the D14 window, as live would. Positions are
// managed around the clock by exits.ts.
//
// No look-ahead: evaluateAt at t reads only candles closed at or before t; an
// entry decided at t fills at the open of the bar that opens at t, and that
// bar is first read at t + 15m. One position per symbol (§11.1), and at most
// MAX_ENTRIES_PER_ASSET_24H entries per symbol in any rolling 24h.
//
// The engine does no I/O itself: candles come through a CandleSource.

const M15 = INTERVAL_MS['15m'];
const DAY_MS = INTERVAL_MS['1d'];

/** Hard ceiling (§8 system.max_entries_per_asset_rolling_24h). */
export const MAX_ENTRIES_PER_ASSET_24H = 48;

export type SplitName = 'train' | 'validation' | 'test';

export interface TimeRange {
  /** Inclusive, UTC epoch ms. */
  readonly fromMs: number;
  /** Exclusive, UTC epoch ms. */
  readonly toMs: number;
}

/** §5 S6 splits, by month, UTC. */
export const SPLITS: Readonly<Record<SplitName, TimeRange>> = Object.freeze({
  train: { fromMs: Date.UTC(2022, 0, 1), toMs: Date.UTC(2024, 6, 1) },
  validation: { fromMs: Date.UTC(2024, 6, 1), toMs: Date.UTC(2025, 6, 1) },
  test: { fromMs: Date.UTC(2025, 6, 1), toMs: Date.UTC(2026, 9, 1) },
});

export function isSplitName(value: unknown): value is SplitName {
  return value === 'train' || value === 'validation' || value === 'test';
}

export type BookName = 'all' | 'd14';
export const BOOKS: readonly BookName[] = ['all', 'd14'];

/** Reads stored candles with fromMs <= open time < toMs, ascending. */
export interface CandleSource {
  candlesBetween(
    symbol: string,
    interval: KlineInterval,
    fromMs: number,
    toMs: number,
  ): Promise<Candle[]>;
  /**
   * Candles quarantined as outliers, re-parsed, with fromMs <= open time <
   * toMs, ascending. Used only for exits on a slot with no stored candle.
   */
  outlierCandlesBetween(
    symbol: string,
    interval: KlineInterval,
    fromMs: number,
    toMs: number,
  ): Promise<Candle[]>;
}

export interface TradeRecord {
  readonly book: BookName;
  readonly strategyVersion: string;
  readonly symbol: string;
  readonly marketRegime: Regime;
  readonly assetRegime: Regime;
  /** Close of the signal bar: the evaluateAt time. */
  readonly signalCloseMs: number;
  /** Whether the signal bar closed inside the D14 window. */
  readonly inWindow: boolean;
  /** The entry bar's open time (equals signalCloseMs). */
  readonly entryTimeMs: number;
  readonly entryRawPrice: Decimal;
  readonly stop: Decimal;
  readonly tp1: Decimal;
  readonly tp2: Decimal;
  readonly exits: readonly ExitFill[];
  readonly exitTimeMs: number;
  readonly exitReason: ExitReason;
  readonly grossR: Decimal;
  readonly netR: Decimal;
}

export type SkipReason =
  | 'position_open'
  | 'entry_cap'
  | 'outside_window'
  | 'entry_bar_missing'
  | 'entry_at_or_below_stop';

export interface BookResult {
  readonly trades: readonly TradeRecord[];
  readonly skips: Readonly<Record<SkipReason, number>>;
  /**
   * Bars an open position had neither a stored nor a quarantined 15m candle
   * for (managed on the next one).
   */
  readonly missingBarsWhileOpen: number;
  /** Missing bars an open position was managed over from a quarantined candle. */
  readonly quarantinedBarsWhileOpen: number;
  /** Exit fills that came from a quarantined candle. */
  readonly exitsFromQuarantinedBar: number;
}

export interface ReplayResult {
  readonly strategyVersion: string;
  readonly split: SplitName | 'custom';
  readonly range: TimeRange;
  readonly symbols: readonly string[];
  readonly costs: CostModel;
  readonly steps: number;
  readonly candidates: number;
  readonly statusCounts: Readonly<Record<SymbolStatus, number>>;
  /** Candidates dropped by the tuning filters (0 without tuning). */
  readonly tuningFiltered: number;
  readonly books: Readonly<Record<BookName, BookResult>>;
}

export interface ReplayOptions {
  readonly split: SplitName | 'custom';
  readonly range: TimeRange;
  readonly symbols: readonly string[];
  readonly strategyVersion: string;
  readonly costs?: CostModel;
  readonly window?: NightlyWindow;
  /** Candles are loaded this many ms at a time. Default 30 days. */
  readonly chunkMs?: number;
  readonly onChunk?: (doneToMs: number) => void;
  /**
   * Replay-only parameter override (job 017). Its strategyVersion must equal
   * `strategyVersion`. Absent: the live defaults.
   */
  readonly tuning?: Tuning;
}

/** History loaded before each step: evaluateAt's 1h tail plus a margin. */
export const WARMUP_MS = (STRATEGY_PARAMS.history1hBars.value + 48) * 3_600_000;

interface PendingEntry {
  readonly candidate: Candidate;
  readonly inWindow: boolean;
}

interface OpenTrade {
  readonly candidate: Candidate;
  readonly inWindow: boolean;
  readonly entryTimeMs: number;
  state: PositionState;
  readonly fills: ExitFill[];
}

export function exitBar(candle: Candle): ExitBar {
  return {
    openTimeMs: candle.openTimeMs,
    closeMs: candle.openTimeMs + INTERVAL_MS[candle.interval],
    open: candle.open,
    high: candle.high,
    low: candle.low,
    close: candle.close,
  };
}

function emptySkips(): Record<SkipReason, number> {
  return {
    position_open: 0,
    entry_cap: 0,
    outside_window: 0,
    entry_bar_missing: 0,
    entry_at_or_below_stop: 0,
  };
}

/** One simulated book: positions, pending entries and the entry counter. */
class Book {
  readonly trades: TradeRecord[] = [];
  readonly skips = emptySkips();
  missingBarsWhileOpen = 0;
  quarantinedBarsWhileOpen = 0;
  exitsFromQuarantinedBar = 0;
  /** Per symbol: at most one pending entry or one open trade (§11.1). */
  private readonly pending = new Map<string, PendingEntry | undefined>();
  private readonly open = new Map<string, OpenTrade | undefined>();
  private readonly entries = new Map<string, number[]>();

  constructor(
    readonly name: BookName,
    private readonly strategyVersion: string,
    private readonly costs: CostModel,
    private readonly tuning: Tuning | undefined,
  ) {}

  /**
   * The 15m bar that closed at t, or undefined when none is stored. A
   * quarantined outlier candle for the same slot is used for exits only, when
   * no stored bar exists: never for an entry fill.
   */
  onBar(symbol: string, bar: Candle | undefined, quarantined?: Candle): void {
    const pending = this.pending.get(symbol);
    if (pending !== undefined) {
      this.pending.set(symbol, undefined);
      this.fill(symbol, pending, bar);
    }
    const trade = this.open.get(symbol);
    if (trade === undefined) return;
    const exitSource = bar ?? quarantined;
    if (exitSource === undefined) {
      this.missingBarsWhileOpen++;
      return;
    }
    const update = updateOnBar(
      trade.state,
      exitBar(exitSource),
      this.tuning?.exitParams,
    );
    trade.state = update.state;
    trade.fills.push(...update.fills);
    if (bar === undefined) {
      this.quarantinedBarsWhileOpen++;
      this.exitsFromQuarantinedBar += update.fills.length;
    }
    if (update.closed) this.settle(symbol, trade);
  }

  /** A candidate decided at t (its signal bar closed at t). */
  onCandidate(candidate: Candidate, t: number, inWindow: boolean): void {
    const symbol = candidate.symbol;
    if (this.name === 'd14' && !inWindow) {
      this.skips.outside_window++;
      return;
    }
    if (
      this.open.get(symbol) !== undefined ||
      this.pending.get(symbol) !== undefined
    ) {
      this.skips.position_open++;
      return;
    }
    // Rolling 24h ceiling, counted at the decision, as the live risk
    // approval counts it (D8). Times within (t - 24h, t] count.
    const recent = (this.entries.get(symbol) ?? []).filter(
      (ms) => ms > t - DAY_MS,
    );
    if (recent.length >= MAX_ENTRIES_PER_ASSET_24H) {
      this.entries.set(symbol, recent);
      this.skips.entry_cap++;
      return;
    }
    recent.push(t);
    this.entries.set(symbol, recent);
    this.pending.set(symbol, { candidate, inWindow });
  }

  /** Closes every open position at the symbol's last known close. */
  finish(lastBars: ReadonlyMap<string, Candle>): void {
    this.pending.clear();
    for (const [symbol, trade] of [...this.open]) {
      if (trade === undefined) continue;
      const last = lastBars.get(symbol);
      if (last === undefined) continue;
      const bar = exitBar(last);
      const update = closePosition(
        trade.state,
        bar.close,
        bar.closeMs,
        'end_of_data',
      );
      trade.state = update.state;
      trade.fills.push(...update.fills);
      this.settle(symbol, trade);
    }
  }

  result(): BookResult {
    return {
      trades: this.trades,
      skips: { ...this.skips },
      missingBarsWhileOpen: this.missingBarsWhileOpen,
      quarantinedBarsWhileOpen: this.quarantinedBarsWhileOpen,
      exitsFromQuarantinedBar: this.exitsFromQuarantinedBar,
    };
  }

  private fill(
    symbol: string,
    pending: PendingEntry,
    bar: Candle | undefined,
  ): void {
    const geometry: TradeGeometry = pending.candidate.geometry;
    // The entry bar must be the one that opens at the signal close.
    if (bar === undefined || bar.openTimeMs !== pending.candidate.asOfMs) {
      this.skips.entry_bar_missing++;
      return;
    }
    if (bar.open.lessThanOrEqualTo(geometry.stop)) {
      this.skips.entry_at_or_below_stop++;
      return;
    }
    this.open.set(symbol, {
      candidate: pending.candidate,
      inWindow: pending.inWindow,
      entryTimeMs: bar.openTimeMs,
      state: openPosition(bar.open, bar.openTimeMs, geometry),
      fills: [],
    });
  }

  private settle(symbol: string, trade: OpenTrade): void {
    this.open.set(symbol, undefined);
    const outcome = settleTrade(
      trade.state.entryPrice,
      trade.state.initialStop,
      trade.fills,
      this.costs,
    );
    const last = trade.fills[trade.fills.length - 1] as ExitFill;
    this.trades.push({
      book: this.name,
      strategyVersion: this.strategyVersion,
      symbol,
      marketRegime: trade.candidate.marketRegime.regime,
      assetRegime: trade.candidate.assetRegime.regime,
      signalCloseMs: trade.candidate.asOfMs,
      inWindow: trade.inWindow,
      entryTimeMs: trade.entryTimeMs,
      entryRawPrice: trade.state.entryPrice,
      stop: trade.state.initialStop,
      tp1: trade.state.tp1,
      tp2: trade.state.tp2,
      exits: trade.fills,
      exitTimeMs: last.atMs,
      exitReason: last.reason,
      grossR: outcome.grossR,
      netR: outcome.netR,
    });
  }
}

interface Buffer {
  m15: Candle[];
  h1: Candle[];
  byOpen15m: Map<number, Candle>;
  /** Quarantined outlier 15m candles by open time, for exits only. */
  outliers15m: Map<number, Candle>;
}

function emptyStatusCounts(): Record<SymbolStatus, number> {
  return {
    candidate: 0,
    data_unknown: 0,
    regime_blocked: 0,
    gate_failed: 0,
    vetoed: 0,
    no_setup: 0,
    no_geometry: 0,
  };
}

async function loadChunk(
  source: CandleSource,
  symbols: readonly string[],
  buffers: Map<string, Buffer>,
  fromMs: number,
  toMs: number,
  keepFromMs: number,
): Promise<void> {
  for (const symbol of symbols) {
    const m15 = await source.candlesBetween(symbol, '15m', fromMs, toMs);
    const h1 = await source.candlesBetween(symbol, '1h', fromMs, toMs);
    const outliers = await source.outlierCandlesBetween(
      symbol,
      '15m',
      fromMs,
      toMs,
    );
    const old = buffers.get(symbol);
    const keep = (c: Candle): boolean => c.openTimeMs >= keepFromMs;
    const next: Buffer = {
      m15: [...(old?.m15.filter(keep) ?? []), ...m15],
      h1: [...(old?.h1.filter(keep) ?? []), ...h1],
      byOpen15m: new Map(),
      outliers15m: new Map(),
    };
    for (const candle of [...(old?.outliers15m.values() ?? []), ...outliers]) {
      if (keep(candle)) next.outliers15m.set(candle.openTimeMs, candle);
    }
    for (const candle of next.m15)
      next.byOpen15m.set(candle.openTimeMs, candle);
    buffers.set(symbol, next);
  }
}

/**
 * Replays `range`: steps t from fromMs + 15m to toMs. Signals are taken for
 * t < toMs; positions still open after the bar closing at toMs are closed at
 * that bar's close (`end_of_data`).
 */
export async function runReplay(
  options: ReplayOptions,
  source: CandleSource,
): Promise<ReplayResult> {
  const { range, symbols } = options;
  if (range.fromMs % M15 !== 0 || range.toMs % M15 !== 0) {
    throw new RangeError('the range must align to 15m');
  }
  if (range.toMs <= range.fromMs) throw new RangeError('empty range');
  const costs = options.costs ?? PAPER_COSTS;
  const chunkMs = options.chunkMs ?? 30 * DAY_MS;
  const tuning = options.tuning;
  if (
    tuning !== undefined &&
    tuning.strategyVersion !== options.strategyVersion
  ) {
    throw new RangeError('the tuning is for another strategy version');
  }
  const books = {
    all: new Book('all', options.strategyVersion, costs, tuning),
    d14: new Book('d14', options.strategyVersion, costs, tuning),
  };
  let tuningFiltered = 0;
  const statusCounts = emptyStatusCounts();
  const buffers = new Map<string, Buffer>();
  const lastBars = new Map<string, Candle>();
  let steps = 0;
  let candidates = 0;

  let loadedToMs = range.fromMs;
  await loadChunk(
    source,
    symbols,
    buffers,
    range.fromMs - WARMUP_MS,
    loadedToMs,
    range.fromMs - WARMUP_MS,
  );

  for (let t = range.fromMs + M15; t <= range.toMs; t += M15) {
    if (t > loadedToMs) {
      const to = Math.min(loadedToMs + chunkMs, range.toMs);
      await loadChunk(
        source,
        symbols,
        buffers,
        loadedToMs,
        to,
        loadedToMs - WARMUP_MS,
      );
      options.onChunk?.(loadedToMs);
      loadedToMs = to;
    }
    steps++;

    // The 15m bar that closed at t: entries decided at t - 15m fill at its
    // open, and open positions are managed over it.
    for (const symbol of symbols) {
      const buffer = buffers.get(symbol);
      const bar = buffer?.byOpen15m.get(t - M15);
      const quarantined =
        bar === undefined ? buffer?.outliers15m.get(t - M15) : undefined;
      if (bar !== undefined) lastBars.set(symbol, bar);
      for (const name of BOOKS) books[name].onBar(symbol, bar, quarantined);
    }

    if (t >= range.toMs) break;
    const view = new Map<string, SymbolCandles>();
    for (const symbol of symbols) {
      const buffer = buffers.get(symbol) as Buffer;
      view.set(symbol, { '15m': buffer.m15, '1h': buffer.h1 });
    }
    const evaluation = evaluateAt(
      t,
      view,
      tuning === undefined
        ? undefined
        : { params: tuning.params, strategyVersion: tuning.strategyVersion },
    );
    for (const row of evaluation.symbols) statusCounts[row.status]++;
    const inWindow = inNightlyWindow(t, options.window);
    for (const candidate of evaluation.candidates) {
      candidates++;
      if (!passesTuning(candidate, tuning)) {
        tuningFiltered++;
        continue;
      }
      for (const name of BOOKS) books[name].onCandidate(candidate, t, inWindow);
    }
  }
  options.onChunk?.(range.toMs);

  for (const name of BOOKS) books[name].finish(lastBars);

  return {
    strategyVersion: options.strategyVersion,
    split: options.split,
    range,
    symbols: [...symbols],
    costs,
    steps,
    candidates,
    statusCounts,
    tuningFiltered,
    books: { all: books.all.result(), d14: books.d14.result() },
  };
}
