import {
  openPosition as openExitState,
  updateOnBar,
  EXIT_PARAMS,
  type ExitBar,
  type ExitGeometry,
  type ExitReason,
} from '../positions/exits.js';
import {
  entryClientOrderId,
  type ApprovalResult,
  type EntryPlan,
} from '../risk/engine.js';
import {
  floorToStep,
  type LedgerStatus,
  type OpenExposure,
} from '../risk/checks.js';
import { Decimal } from '../shared/decimal.js';
import {
  CLIENT_ORDER_ID,
  type Balances,
  type ExchangeAdapter,
  type Fill,
  type Order,
  type OrderRequest,
} from './exchange-adapter.js';
import {
  equityAt,
  reconcileLedger,
  type PaperAccount,
  type PaperPosition,
  type PaperSnapshot,
} from './ledger.js';
import { transition, type OrderState } from './order-state.js';

// The S8 paper broker (D10). No Nest, no database: quotes and the clock come
// in through `deps`, and the state is a snapshot the paper store persists.
//
// - Entries are market buys at the live best ask plus slippage, plus the
//   taker fee. Market sells fill at the best bid minus slippage.
// - Stops and targets rest inside the broker, as exchange orders would.
//   A stop fills at the observed price minus slippage (adverse); a target is
//   a limit and fills at its price.
// - Every order has a unique client order id. Submitting an id again returns
//   the order as it is: no second fill, and never a blind retry.
// - The broker keeps a venue record (the "exchange truth") apart from its
//   local view. Failure injection can lose an acknowledgement, which leaves
//   the local order UNKNOWN. Entries stay blocked until `reconcile()` asks
//   the venue and settles the order (master §30).
// - Exits never check the kill switch, the ledger or UNKNOWN orders.

export interface BrokerQuote {
  readonly status: 'OK';
  readonly bid: Decimal;
  readonly ask: Decimal;
}

export interface QuoteSource {
  bookTicker(
    symbol: string,
  ): Promise<BrokerQuote | { readonly status: 'UNKNOWN' }>;
}

export interface PaperCosts {
  readonly slippageBps: Decimal;
  readonly takerFeeBps: Decimal;
}

export interface PaperBrokerDeps {
  readonly quotes: QuoteSource;
  readonly clock: () => number;
  readonly costs: PaperCosts;
}

/** The geometry an entry rests its exits on. Levels come from the plan. */
export type EntryExitGeometry = Pick<
  ExitGeometry,
  'atr1h' | 'trailAfterTp1AtrMultiple' | 'timeStopMs'
>;

/**
 * An entry. The plan, symbol and client order id all come from a recorded
 * approval (`approveEntry`): the id is derived from the risk event, so an
 * entry cannot be opened without one, and the same approval opens at most
 * one order.
 */
export interface OpenRequest {
  readonly approval: ApprovalResult;
  readonly geometry: EntryExitGeometry;
  readonly stepSize: Decimal;
}

interface CheckedEntry {
  readonly clientOrderId: string;
  readonly symbol: string;
  readonly plan: EntryPlan;
  readonly geometry: EntryExitGeometry;
  readonly stepSize: Decimal;
}

/** The entry an approval allows, or a RangeError. */
function checkedEntry(request: OpenRequest): CheckedEntry {
  const { decision, riskEventId } = request.approval;
  if (!decision.approved || decision.plan === undefined) {
    throw new RangeError('openPosition needs an approved plan');
  }
  if (riskEventId === undefined) {
    throw new RangeError('openPosition needs a recorded risk event');
  }
  return {
    clientOrderId: entryClientOrderId(riskEventId),
    symbol: decision.symbol,
    plan: decision.plan,
    geometry: request.geometry,
    stepSize: request.stepSize,
  };
}

export interface ReconcileReport {
  readonly resolved: readonly {
    readonly clientOrderId: string;
    readonly to: OrderState;
  }[];
  readonly ledger: LedgerStatus;
}

const BPS = new Decimal(10_000);
const DAY_MS = 24 * 60 * 60 * 1000;
const ZERO = new Decimal(0);

type Unknown = 'executed' | 'not_executed';

interface VenueOrder {
  state: OrderState;
  fills: Fill[];
}

interface PendingEntry {
  readonly request: CheckedEntry;
}

export function utcDayStart(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

/** A fresh account: all cash, nothing held. */
export function newPaperAccount(
  startingCash: Decimal,
  atMs: number,
): PaperAccount {
  return {
    startingCash,
    cash: startingCash,
    equity: startingCash,
    realizedPnl: ZERO,
    feesPaid: ZERO,
    marks: new Map(),
    dayStartMs: utcDayStart(atMs),
    dayStartEquity: startingCash,
    atMs,
  };
}

export class PaperBroker implements ExchangeAdapter {
  private account: PaperAccount;
  private readonly orders = new Map<string, Order>();
  private readonly fills: Fill[] = [];
  private readonly positions = new Map<string, PaperPosition>();
  private readonly venue = new Map<string, VenueOrder>();
  /**
   * Entry requests by client order id, kept for the life of the process so
   * that reconciliation can still place the stop and targets of an entry
   * that was UNKNOWN. `activate` runs once per order: FILLED moves on to
   * POSITION_ACTIVE, and a resubmitted id returns the stored order.
   */
  private readonly pending = new Map<string, PendingEntry>();
  private readonly lastStopOut = new Map<string, number>();
  private injected: Unknown | undefined;
  private ledger: LedgerStatus = { clean: true, problems: [] };
  private fillSeq = 0;

  private constructor(
    private readonly deps: PaperBrokerDeps,
    snapshot: PaperSnapshot,
  ) {
    this.account = snapshot.account;
    for (const order of snapshot.orders) {
      this.orders.set(order.clientOrderId, order);
      // The venue knows every order the local view settled. An order that
      // was UNKNOWN when the snapshot was taken is not known to it.
      if (order.state !== 'UNKNOWN') {
        this.venue.set(order.clientOrderId, { state: order.state, fills: [] });
      }
    }
    for (const fill of snapshot.fills) {
      this.fills.push(fill);
      this.venue.get(fill.clientOrderId)?.fills.push(fill);
    }
    this.fillSeq = snapshot.fills.length;
    for (const position of snapshot.positions) {
      this.positions.set(position.id, position);
      if (
        position.closeReason === 'stop' &&
        position.closedAtMs !== undefined
      ) {
        this.noteStopOut(position.symbol, position.closedAtMs);
      }
    }
    this.ledger = reconcileLedger(this.snapshot());
  }

  static create(deps: PaperBrokerDeps, startingCash: Decimal): PaperBroker {
    return new PaperBroker(deps, {
      account: newPaperAccount(startingCash, deps.clock()),
      orders: [],
      fills: [],
      positions: [],
    });
  }

  /** Rebuilds the broker from a stored snapshot and reconciles it at once. */
  static fromSnapshot(
    deps: PaperBrokerDeps,
    snapshot: PaperSnapshot,
  ): PaperBroker {
    return new PaperBroker(deps, snapshot);
  }

  // --- State views ---------------------------------------------------------

  snapshot(): PaperSnapshot {
    return {
      account: this.account,
      orders: [...this.orders.values()],
      fills: [...this.fills],
      positions: [...this.positions.values()],
    };
  }

  openPositions(): PaperPosition[] {
    return [...this.positions.values()].filter((p) => p.status === 'OPEN');
  }

  positionFor(symbol: string): PaperPosition | undefined {
    return this.openPositions().find((p) => p.symbol === symbol);
  }

  unknownOrderCount(): number {
    return [...this.orders.values()].filter((o) => o.state === 'UNKNOWN')
      .length;
  }

  ledgerStatus(): LedgerStatus {
    return this.ledger;
  }

  /** UNKNOWN orders or an unclean ledger pause entries; exits go on. */
  entriesPaused(): boolean {
    return this.unknownOrderCount() > 0 || !this.ledger.clean;
  }

  lastStopOutMs(symbol: string): number | undefined {
    return this.lastStopOut.get(symbol);
  }

  exposures(): OpenExposure[] {
    return this.openPositions().map((p) => ({
      symbol: p.symbol,
      notional: p.quantity.times(
        this.account.marks.get(p.symbol) ?? p.costPerUnit,
      ),
    }));
  }

  /** Equity, cash and the UTC day's starting equity, rolled at 00:00 UTC. */
  accountState(nowMs: number): {
    equity: Decimal;
    cash: Decimal;
    dayStartEquity: Decimal;
  } {
    const day = utcDayStart(nowMs);
    if (day > this.account.dayStartMs) {
      this.account = {
        ...this.account,
        dayStartMs: day,
        dayStartEquity: this.account.equity,
      };
    }
    return {
      equity: this.account.equity,
      cash: this.account.cash,
      dayStartEquity: this.account.dayStartEquity,
    };
  }

  /** The next market order's acknowledgement is lost (S8, S12). */
  injectUnknownOnNextMarketOrder(outcome: Unknown): void {
    this.injected = outcome;
  }

  // --- ExchangeAdapter -----------------------------------------------------

  /**
   * Sells only. A buy is an entry, and entries go through `openPosition`
   * with a recorded approval; the adapter path never skips the risk engine.
   */
  async submitOrder(request: OrderRequest): Promise<Order> {
    const existing = this.orders.get(request.clientOrderId);
    if (existing !== undefined) return existing;
    checkRequest(request);
    if (request.side === 'BUY') {
      throw new RangeError('entries go through openPosition with an approval');
    }
    if (request.positionId !== undefined) {
      this.reconcileBeforeExit(request.positionId);
    }
    if (request.type === 'MARKET') return this.executeMarket(request, true);
    return Promise.resolve(this.placeResident(request));
  }

  cancelOrder(clientOrderId: string): Promise<Order | undefined> {
    const order = this.orders.get(clientOrderId);
    if (order === undefined) return Promise.resolve(undefined);
    if (order.state !== 'ACKNOWLEDGED' && order.state !== 'PARTIALLY_FILLED') {
      return Promise.resolve(order);
    }
    this.move(order, 'CANCEL_REQUESTED');
    return Promise.resolve(this.move(this.mustGet(clientOrderId), 'CANCELLED'));
  }

  getOrder(clientOrderId: string): Promise<Order | undefined> {
    return Promise.resolve(this.orders.get(clientOrderId));
  }

  getOpenOrders(symbol?: string): Promise<readonly Order[]> {
    return Promise.resolve(
      [...this.orders.values()].filter(
        (o) =>
          (o.state === 'ACKNOWLEDGED' || o.state === 'PARTIALLY_FILLED') &&
          (symbol === undefined || o.symbol === symbol),
      ),
    );
  }

  getFills(clientOrderId?: string): Promise<readonly Fill[]> {
    return Promise.resolve(
      this.fills.filter(
        (f) => clientOrderId === undefined || f.clientOrderId === clientOrderId,
      ),
    );
  }

  getBalances(): Promise<Balances> {
    const holdings = new Map<string, Decimal>();
    for (const p of this.openPositions()) {
      holdings.set(p.symbol, (holdings.get(p.symbol) ?? ZERO).plus(p.quantity));
    }
    return Promise.resolve({ cash: this.account.cash, holdings });
  }

  // --- Entries -------------------------------------------------------------

  /**
   * A market buy for an approved plan, then resident stop and targets. The
   * broker refuses while entries are paused (UNKNOWN orders or an unclean
   * ledger), on top of the risk engine's own checks.
   */
  async openPosition(openRequest: OpenRequest): Promise<Order> {
    const request = checkedEntry(openRequest);
    const existing = this.orders.get(request.clientOrderId);
    if (existing !== undefined) return existing;
    if (
      this.entriesPaused() ||
      this.positionFor(request.symbol) !== undefined
    ) {
      const now = this.deps.clock();
      const order = this.record({
        ...baseOrder(
          {
            clientOrderId: request.clientOrderId,
            symbol: request.symbol,
            side: 'BUY',
            type: 'MARKET',
            quantity: request.plan.quantity,
            positionId: request.clientOrderId,
          },
          now,
        ),
        state: 'REJECTED',
        reason: this.entriesPaused() ? 'entries_paused' : 'position_open',
      });
      return order;
    }
    this.pending.set(request.clientOrderId, { request });
    const order = await this.executeMarket({
      clientOrderId: request.clientOrderId,
      symbol: request.symbol,
      side: 'BUY',
      type: 'MARKET',
      quantity: request.plan.quantity,
      positionId: request.clientOrderId,
    });
    if (order.state === 'FILLED') return this.activate(order);
    return order;
  }

  /** FILLED entry -> POSITION_ACTIVE: the position and its resident orders. */
  private activate(order: Order): Order {
    const pending = this.pending.get(order.clientOrderId);
    const fill = this.fills.find(
      (f) => f.clientOrderId === order.clientOrderId,
    );
    if (pending === undefined || fill === undefined) return order;
    const { plan, geometry, stepSize } = pending.request;
    // The raw ask paid (before slippage) is the breakeven level, as in M3.
    const slip = this.deps.costs.slippageBps.div(BPS);
    const rawEntry = fill.price.div(slip.plus(1));
    const exit = openExitState(rawEntry, fill.atMs, {
      stop: plan.stop,
      tp1: plan.tp1,
      tp2: plan.tp2,
      ...geometry,
    });
    const position: PaperPosition = {
      id: order.clientOrderId,
      symbol: order.symbol,
      status: 'OPEN',
      quantity: fill.quantity,
      initialQuantity: fill.quantity,
      costPerUnit: fill.price
        .times(fill.quantity)
        .plus(fill.fee)
        .div(fill.quantity),
      stepSize,
      exit,
      residentGeneration: 0,
      openedAtMs: fill.atMs,
      closedAtMs: undefined,
      closeReason: undefined,
    };
    this.positions.set(position.id, position);
    if (!this.account.marks.has(order.symbol)) {
      this.setMark(order.symbol, rawEntry, fill.atMs);
    }
    this.recomputeEquity();
    this.syncResident(position.id, fill.atMs);
    this.refreshLedger();
    return this.move(this.mustGet(order.clientOrderId), 'POSITION_ACTIVE');
  }

  // --- Exits (always allowed) ----------------------------------------------

  /**
   * Between bars: the live best bid against the resident stop and targets.
   * Also marks the position to the bid.
   */
  async onQuote(symbol: string, bid: Decimal, atMs: number): Promise<void> {
    const found = this.positionFor(symbol);
    this.setMark(symbol, bid, atMs);
    if (found === undefined) return;
    this.reconcileBeforeExit(found.id);
    const position = this.positionFor(symbol);
    if (position === undefined) return;
    if (bid.lessThanOrEqualTo(position.exit.stop)) {
      const reason = position.exit.tp1Filled ? 'trail' : 'stop';
      const stop = this.resident(position.id, 's');
      if (stop === undefined) {
        // No resident stop (cancelled by hand): sell at market instead.
        await this.closePosition(position.id, reason, atMs);
        return;
      }
      this.fillResident(stop, bid, true, atMs);
      this.finishExit(position.id, reason, atMs);
      this.refreshLedger();
      return;
    }
    const tp1 = this.resident(position.id, 't1');
    if (tp1 !== undefined && bid.greaterThanOrEqualTo(position.exit.tp1)) {
      this.fillResident(tp1, position.exit.tp1, false, atMs);
      this.markTp1(position.id);
      this.finishExit(position.id, 'tp1', atMs);
    }
    const current = this.mustPosition(position.id);
    const tp2 = this.resident(position.id, 't2');
    if (
      current.status === 'OPEN' &&
      current.exit.tp1Filled &&
      tp2 !== undefined &&
      bid.greaterThanOrEqualTo(current.exit.tp2)
    ) {
      this.fillResident(tp2, current.exit.tp2, false, atMs);
      this.finishExit(position.id, 'tp2', atMs);
    }
    this.syncResident(position.id, atMs);
    this.refreshLedger();
  }

  /** TP1 filled: the exits state records it (levels move at the bar close). */
  private markTp1(positionId: string): void {
    const fraction = new Decimal(EXIT_PARAMS.tp1ExitFraction.value);
    this.updatePosition(positionId, (p) => ({
      ...p,
      exit: {
        ...p.exit,
        tp1Filled: true,
        remaining: Decimal.max(ZERO, p.exit.remaining.minus(fraction)),
      },
    }));
  }

  /**
   * On each closed 15m bar: M3's exits.ts decides. Stops and targets the
   * bar touched settle at the bar's prices (stop first); a time stop sells
   * at the live bid. The new levels (breakeven, trail) replace the resident
   * orders.
   */
  async onBar(symbol: string, bar: ExitBar): Promise<void> {
    const found = this.positionFor(symbol);
    if (found !== undefined) this.reconcileBeforeExit(found.id);
    const position = this.positionFor(symbol);
    if (position === undefined || bar.openTimeMs < position.exit.entryTimeMs) {
      return;
    }
    const update = updateOnBar(position.exit, bar);
    for (const fill of update.fills) {
      const current = this.mustPosition(position.id);
      if (current.status !== 'OPEN') break;
      await this.settleBarFill(
        current,
        fill.reason,
        fill.rawPrice,
        bar.closeMs,
      );
    }
    const after = this.mustPosition(position.id);
    // A time stop whose market sell found no quote leaves the position open
    // with its old state, so the next bar or tick closes it.
    if (after.status === 'OPEN' && !update.closed) {
      this.updatePosition(position.id, (p) => ({ ...p, exit: update.state }));
    }
    if (after.status === 'OPEN') this.syncResident(position.id, bar.closeMs);
    this.setMark(symbol, bar.close, bar.closeMs);
    this.refreshLedger();
  }

  private async settleBarFill(
    position: PaperPosition,
    reason: ExitReason,
    rawPrice: Decimal,
    atMs: number,
  ): Promise<void> {
    if (reason === 'stop' || reason === 'trail') {
      const stop = this.resident(position.id, 's');
      if (stop !== undefined) this.fillResident(stop, rawPrice, true, atMs);
      this.finishExit(position.id, reason, atMs);
      return;
    }
    if (reason === 'tp1' || reason === 'tp2') {
      const target = this.resident(position.id, reason === 'tp1' ? 't1' : 't2');
      if (target !== undefined)
        this.fillResident(target, rawPrice, false, atMs);
      if (reason === 'tp1') this.markTp1(position.id);
      this.finishExit(position.id, reason, atMs);
      if (reason === 'tp1') this.syncResident(position.id, atMs);
      return;
    }
    await this.closePosition(position.id, reason, atMs);
  }

  /**
   * Sells everything left at the live bid. Used by the time stop, the
   * emergency rules and flatten. Fails, and changes nothing, when no quote
   * comes; the caller tries again on its next tick.
   */
  async closePosition(
    positionId: string,
    reason: string,
    atMs: number,
  ): Promise<Order | undefined> {
    // Never a blind retry: an UNKNOWN order of this position is settled at
    // the venue first, and only what is still held is sold.
    this.reconcileBeforeExit(positionId);
    const position = this.positions.get(positionId);
    if (position === undefined || position.status !== 'OPEN') return undefined;
    const sequence = this.fills.length + this.orders.size;
    const order = await this.executeMarket(
      {
        clientOrderId: `${positionId}-x-${String(sequence)}`,
        symbol: position.symbol,
        side: 'SELL',
        type: 'MARKET',
        quantity: position.quantity,
        positionId,
      },
      true,
    );
    if (order.state === 'FILLED') this.finishExit(positionId, reason, atMs);
    this.refreshLedger();
    return order;
  }

  /** Kill with flatten: cancels every resting order and closes everything. */
  async flatten(atMs: number): Promise<readonly (Order | undefined)[]> {
    const results: (Order | undefined)[] = [];
    for (const position of this.openPositions()) {
      results.push(await this.closePosition(position.id, 'kill_flatten', atMs));
    }
    return results;
  }

  // --- Reconciliation ------------------------------------------------------

  /**
   * Master §30 before any exit: when the position has an UNKNOWN order, ask
   * the venue first. Local and synchronous in paper, so it never delays the
   * exit; it only stops an exit from selling what an UNKNOWN sell already
   * sold.
   */
  private reconcileBeforeExit(positionId: string): void {
    const unknown = [...this.orders.values()].some(
      (o) => o.positionId === positionId && o.state === 'UNKNOWN',
    );
    if (unknown) this.reconcile();
  }

  /**
   * Master §30: every UNKNOWN order is looked up at the venue and moved to
   * what the venue says, with the venue's fills; an order the venue never saw
   * FAILED. Then the ledger is checked. Nothing is resubmitted.
   */
  reconcile(): ReconcileReport {
    const resolved: { clientOrderId: string; to: OrderState }[] = [];
    for (const order of [...this.orders.values()]) {
      if (order.state !== 'UNKNOWN') continue;
      const venue = this.venue.get(order.clientOrderId);
      if (venue === undefined) {
        this.move(order, 'FAILED', 'reconcile', 'not_at_venue');
        resolved.push({ clientOrderId: order.clientOrderId, to: 'FAILED' });
        continue;
      }
      for (const fill of venue.fills) {
        if (!this.fills.some((f) => f.fillId === fill.fillId)) {
          this.applyFill(fill);
        }
      }
      let settled = this.move(order, venue.state, 'reconcile');
      if (settled.state === 'FILLED' && order.side === 'BUY') {
        settled = this.activate(settled);
      } else if (settled.state === 'FILLED' && order.positionId !== undefined) {
        this.finishExit(order.positionId, 'reconciled_exit', order.updatedAtMs);
      }
      resolved.push({ clientOrderId: order.clientOrderId, to: settled.state });
    }
    this.refreshLedger();
    return { resolved, ledger: this.ledger };
  }

  // --- Internals -----------------------------------------------------------

  private async executeMarket(
    request: OrderRequest,
    exit = false,
  ): Promise<Order> {
    const now = this.deps.clock();
    let order = this.record({ ...baseOrder(request, now), state: 'APPROVED' });
    order = this.move(order, 'SUBMITTING');

    if (!exit && request.side === 'BUY' && this.entriesPaused()) {
      return this.move(order, 'REJECTED', 'normal', 'entries_paused');
    }
    let quote: Awaited<ReturnType<QuoteSource['bookTicker']>>;
    try {
      quote = await this.deps.quotes.bookTicker(request.symbol);
    } catch {
      quote = { status: 'UNKNOWN' };
    }
    if (quote.status !== 'OK') {
      // Never sent: the price was unknown. Known FAILED, not UNKNOWN.
      return this.move(
        this.mustGet(order.clientOrderId),
        'FAILED',
        'normal',
        'no_quote',
      );
    }
    const slip = this.deps.costs.slippageBps.div(BPS);
    const price =
      request.side === 'BUY'
        ? quote.ask.times(slip.plus(1))
        : quote.bid.times(new Decimal(1).minus(slip));
    // Master §21 "execution price valid": the engine sized and checked the
    // trade at `expectedEntryPrice`. A higher fill would carry more risk and
    // less R:R than approved, so it is refused; a fill at or below the stop
    // is refused too.
    const plan = this.pending.get(request.clientOrderId)?.request.plan;
    if (
      plan !== undefined &&
      (price.greaterThan(plan.expectedEntryPrice) ||
        !quote.ask.greaterThan(plan.stop))
    ) {
      return this.move(
        this.mustGet(order.clientOrderId),
        'REJECTED',
        'normal',
        'price_moved',
      );
    }
    const fee = request.quantity.times(price).times(this.feeRate());
    if (request.side === 'BUY') {
      if (
        request.quantity.times(price).plus(fee).greaterThan(this.account.cash)
      ) {
        return this.move(
          this.mustGet(order.clientOrderId),
          'REJECTED',
          'normal',
          'insufficient_cash',
        );
      }
    } else {
      const position =
        request.positionId === undefined
          ? undefined
          : this.positions.get(request.positionId);
      if (
        position === undefined ||
        request.quantity.greaterThan(position.quantity)
      ) {
        return this.move(
          this.mustGet(order.clientOrderId),
          'REJECTED',
          'normal',
          'insufficient_position',
        );
      }
    }

    const fill = this.newFill(request, request.quantity, price, fee, now);
    const injected = this.injected;
    this.injected = undefined;
    if (injected !== undefined) {
      if (injected === 'executed') {
        this.venue.set(request.clientOrderId, {
          state: 'FILLED',
          fills: [fill],
        });
      }
      return this.move(this.mustGet(order.clientOrderId), 'UNKNOWN');
    }
    this.venue.set(request.clientOrderId, { state: 'FILLED', fills: [fill] });
    this.applyFill(fill);
    this.setMark(
      request.symbol,
      request.side === 'BUY' ? quote.ask : quote.bid,
      now,
    );
    order = this.move(this.mustGet(order.clientOrderId), 'ACKNOWLEDGED');
    return this.move(order, 'FILLED');
  }

  private placeResident(request: OrderRequest): Order {
    if (request.side !== 'SELL' || request.triggerPrice === undefined) {
      throw new RangeError('a resident order is a SELL with a triggerPrice');
    }
    const now = this.deps.clock();
    let order = this.record({ ...baseOrder(request, now), state: 'APPROVED' });
    order = this.move(order, 'SUBMITTING');
    this.venue.set(request.clientOrderId, { state: 'ACKNOWLEDGED', fills: [] });
    return this.move(order, 'ACKNOWLEDGED');
  }

  /** A resident order fills in full at `raw` (minus slippage for a stop). */
  private fillResident(
    order: Order,
    raw: Decimal,
    adverse: boolean,
    atMs: number,
  ): void {
    const position =
      order.positionId === undefined
        ? undefined
        : this.positions.get(order.positionId);
    if (position === undefined) return;
    const quantity = Decimal.min(order.quantity, position.quantity);
    if (!quantity.greaterThan(0)) return;
    const slip = this.deps.costs.slippageBps.div(BPS);
    const price = adverse ? raw.times(new Decimal(1).minus(slip)) : raw;
    const fee = quantity.times(price).times(this.feeRate());
    const fill = this.newFill(order, quantity, price, fee, atMs);
    const venue = this.venue.get(order.clientOrderId);
    if (venue !== undefined) {
      venue.state = 'FILLED';
      venue.fills.push(fill);
    }
    this.applyFill(fill);
    this.move(order, 'FILLED');
  }

  private applyFill(fill: Fill): void {
    const order = this.mustGet(fill.clientOrderId);
    const gross = fill.quantity.times(fill.price);
    let { cash, realizedPnl } = this.account;
    if (fill.side === 'BUY') {
      cash = cash.minus(gross).minus(fill.fee);
    } else {
      cash = cash.plus(gross).minus(fill.fee);
      const position =
        order.positionId === undefined
          ? undefined
          : this.positions.get(order.positionId);
      if (position !== undefined) {
        realizedPnl = realizedPnl
          .plus(gross)
          .minus(fill.fee)
          .minus(fill.quantity.times(position.costPerUnit));
        this.updatePosition(position.id, (p) => ({
          ...p,
          quantity: p.quantity.minus(fill.quantity),
        }));
      }
    }
    this.fills.push(fill);
    this.orders.set(order.clientOrderId, {
      ...order,
      filledQuantity: order.filledQuantity.plus(fill.quantity),
    });
    this.account = {
      ...this.account,
      cash,
      realizedPnl,
      feesPaid: this.account.feesPaid.plus(fill.fee),
      atMs: fill.atMs,
    };
    this.recomputeEquity();
  }

  /** Closes the position when nothing is left, cancelling resting orders. */
  private finishExit(positionId: string, reason: string, atMs: number): void {
    const position = this.mustPosition(positionId);
    if (position.status !== 'OPEN' || position.quantity.greaterThan(0)) return;
    for (const order of this.residentOrders(positionId)) {
      this.move(order, 'CANCEL_REQUESTED');
      this.move(this.mustGet(order.clientOrderId), 'CANCELLED');
      const venue = this.venue.get(order.clientOrderId);
      if (venue !== undefined) venue.state = 'CANCELLED';
    }
    this.updatePosition(positionId, (p) => ({
      ...p,
      status: 'CLOSED',
      closedAtMs: atMs,
      closeReason: reason,
      exit: { ...p.exit, remaining: ZERO },
    }));
    if (reason === 'stop') this.noteStopOut(position.symbol, atMs);
    this.recomputeEquity();
  }

  /**
   * The resident orders a position should have: a stop for everything held,
   * TP1 for its share until it fills, and TP2 for the rest. Orders that
   * differ are cancelled and replaced under a new generation of ids.
   */
  private syncResident(positionId: string, atMs: number): void {
    const position = this.mustPosition(positionId);
    if (position.status !== 'OPEN') return;
    const fraction = new Decimal(EXIT_PARAMS.tp1ExitFraction.value);
    const tp1Qty = position.exit.tp1Filled
      ? ZERO
      : Decimal.min(
          position.quantity,
          floorToStep(
            position.initialQuantity.times(fraction),
            position.stepSize,
          ),
        );
    const want = [
      {
        tag: 's',
        type: 'STOP' as const,
        trigger: position.exit.stop,
        quantity: position.quantity,
      },
      {
        tag: 't1',
        type: 'TARGET' as const,
        trigger: position.exit.tp1,
        quantity: tp1Qty,
      },
      {
        tag: 't2',
        type: 'TARGET' as const,
        trigger: position.exit.tp2,
        quantity: position.quantity.minus(tp1Qty),
      },
    ].filter((w) => w.quantity.greaterThan(0));
    const have = this.residentOrders(positionId);
    const same =
      have.length === want.length &&
      want.every((w) =>
        have.some(
          (o) =>
            residentTag(o, positionId) === w.tag &&
            o.quantity.eq(w.quantity) &&
            o.triggerPrice?.eq(w.trigger) === true,
        ),
      );
    if (same) return;
    for (const order of have) {
      this.move(order, 'CANCEL_REQUESTED');
      this.move(this.mustGet(order.clientOrderId), 'CANCELLED');
      const venue = this.venue.get(order.clientOrderId);
      if (venue !== undefined) venue.state = 'CANCELLED';
    }
    const generation = position.residentGeneration + 1;
    this.updatePosition(positionId, (p) => ({
      ...p,
      residentGeneration: generation,
    }));
    for (const w of want) {
      this.placeResident({
        clientOrderId: `${positionId}-${w.tag}-${String(generation)}`,
        symbol: position.symbol,
        side: 'SELL',
        type: w.type,
        quantity: w.quantity,
        triggerPrice: w.trigger,
        positionId,
      });
    }
    this.account = { ...this.account, atMs };
  }

  /** The live resident order with this tag (`s`, `t1`, `t2`), if any. */
  private resident(positionId: string, tag: string): Order | undefined {
    return this.residentOrders(positionId).find(
      (o) => residentTag(o, positionId) === tag,
    );
  }

  private residentOrders(positionId: string): Order[] {
    return [...this.orders.values()].filter(
      (o) =>
        o.positionId === positionId &&
        o.type !== 'MARKET' &&
        (o.state === 'ACKNOWLEDGED' || o.state === 'PARTIALLY_FILLED'),
    );
  }

  private setMark(symbol: string, price: Decimal, atMs: number): void {
    const marks = new Map(this.account.marks);
    marks.set(symbol, price);
    this.account = { ...this.account, marks, atMs };
    this.recomputeEquity();
  }

  private recomputeEquity(): void {
    const equity = equityAt(
      this.account.cash,
      [...this.positions.values()],
      this.account.marks,
    );
    if (equity !== undefined) this.account = { ...this.account, equity };
  }

  private refreshLedger(): void {
    this.ledger = reconcileLedger(this.snapshot());
  }

  private feeRate(): Decimal {
    return this.deps.costs.takerFeeBps.div(BPS);
  }

  private noteStopOut(symbol: string, atMs: number): void {
    const last = this.lastStopOut.get(symbol);
    if (last === undefined || atMs > last) this.lastStopOut.set(symbol, atMs);
  }

  private newFill(
    order: Pick<Order, 'clientOrderId' | 'symbol' | 'side'>,
    quantity: Decimal,
    price: Decimal,
    fee: Decimal,
    atMs: number,
  ): Fill {
    this.fillSeq += 1;
    return {
      fillId: `${order.clientOrderId}-f${String(this.fillSeq)}`,
      clientOrderId: order.clientOrderId,
      symbol: order.symbol,
      side: order.side,
      quantity,
      price,
      fee,
      atMs,
    };
  }

  private record(order: Order): Order {
    this.orders.set(order.clientOrderId, order);
    return order;
  }

  private move(
    order: Order,
    to: OrderState,
    via: 'normal' | 'reconcile' = 'normal',
    reason?: string,
  ): Order {
    const current = this.mustGet(order.clientOrderId);
    const next: Order = {
      ...current,
      state: transition(current.state, to, via),
      reason: reason ?? current.reason,
      updatedAtMs: this.deps.clock(),
    };
    this.orders.set(next.clientOrderId, next);
    return next;
  }

  private mustGet(clientOrderId: string): Order {
    const order = this.orders.get(clientOrderId);
    if (order === undefined) throw new Error(`no order ${clientOrderId}`);
    return order;
  }

  private mustPosition(id: string): PaperPosition {
    const position = this.positions.get(id);
    if (position === undefined) throw new Error(`no position ${id}`);
    return position;
  }

  private updatePosition(
    id: string,
    change: (position: PaperPosition) => PaperPosition,
  ): void {
    this.positions.set(id, change(this.mustPosition(id)));
  }
}

/** `s`, `t1` or `t2` from `<positionId>-<tag>-<generation>`. */
function residentTag(order: Order, positionId: string): string | undefined {
  const prefix = `${positionId}-`;
  if (!order.clientOrderId.startsWith(prefix)) return undefined;
  return order.clientOrderId.slice(prefix.length).split('-')[0];
}

function checkRequest(request: OrderRequest): void {
  if (!CLIENT_ORDER_ID.test(request.clientOrderId)) {
    throw new RangeError('clientOrderId must match the exchange alphabet');
  }
  if (!request.quantity.greaterThan(0)) {
    throw new RangeError('quantity must be > 0');
  }
}

function baseOrder(request: OrderRequest, now: number): Order {
  return {
    clientOrderId: request.clientOrderId,
    symbol: request.symbol,
    side: request.side,
    type: request.type,
    quantity: request.quantity,
    triggerPrice: request.triggerPrice,
    filledQuantity: ZERO,
    state: 'PROPOSED',
    positionId: request.positionId,
    reason: undefined,
    createdAtMs: now,
    updatedAtMs: now,
  };
}
