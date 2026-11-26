import type { Decimal } from '../shared/decimal.js';
import type { OrderState } from './order-state.js';

// The S8 `ExchangeAdapter` (D10). Slice 1 has one implementation, the paper
// broker; the live Binance adapter (W8) will implement the same interface.
// All amounts are Decimal. Every order carries a caller-chosen
// `clientOrderId`, and submitting the same id twice returns the first order
// unchanged (idempotent).

export type OrderSide = 'BUY' | 'SELL';

/**
 * MARKET fills now. STOP is a resident sell stop (D10: held by the broker,
 * mapped 1:1 to an exchange stop later). TARGET is a resident sell limit.
 */
export type OrderType = 'MARKET' | 'STOP' | 'TARGET';

/** Binance's client order id alphabet and length. */
export const CLIENT_ORDER_ID = /^[A-Za-z0-9._:-]{1,36}$/;

export interface OrderRequest {
  readonly clientOrderId: string;
  readonly symbol: string;
  readonly side: OrderSide;
  readonly type: OrderType;
  readonly quantity: Decimal;
  /** STOP and TARGET only. */
  readonly triggerPrice?: Decimal;
  readonly positionId?: string;
}

export interface Order {
  readonly clientOrderId: string;
  readonly symbol: string;
  readonly side: OrderSide;
  readonly type: OrderType;
  readonly quantity: Decimal;
  readonly triggerPrice: Decimal | undefined;
  readonly filledQuantity: Decimal;
  readonly state: OrderState;
  readonly positionId: string | undefined;
  readonly reason: string | undefined;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface Fill {
  readonly fillId: string;
  readonly clientOrderId: string;
  readonly symbol: string;
  readonly side: OrderSide;
  readonly quantity: Decimal;
  readonly price: Decimal;
  readonly fee: Decimal;
  readonly atMs: number;
}

export interface Balances {
  /** Quote currency (USDT). */
  readonly cash: Decimal;
  /** Base quantities held, by symbol. */
  readonly holdings: ReadonlyMap<string, Decimal>;
}

export interface ExchangeAdapter {
  submitOrder(request: OrderRequest): Promise<Order>;
  cancelOrder(clientOrderId: string): Promise<Order | undefined>;
  getOrder(clientOrderId: string): Promise<Order | undefined>;
  getOpenOrders(symbol?: string): Promise<readonly Order[]>;
  getFills(clientOrderId?: string): Promise<readonly Fill[]>;
  getBalances(): Promise<Balances>;
}
