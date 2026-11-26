// The S4 Signal object and the D5 family/group table. Pure data (D13).

/** §6 families that slice 1 uses. */
export const SIGNAL_FAMILIES = [
  'structure',
  'trend',
  'momentum',
  'volume',
  'volatility',
  'breakout',
  'vwap_profile',
  'relative_strength',
  'order_flow',
  'derivatives',
  'breadth',
] as const;

export type SignalFamily = (typeof SIGNAL_FAMILIES)[number];

export type SignalGroup = 'price' | 'flow' | 'derivatives' | 'context';

/** D5: families grouped by underlying data source. */
export const FAMILY_GROUP: Readonly<Record<SignalFamily, SignalGroup>> =
  Object.freeze({
    structure: 'price',
    trend: 'price',
    momentum: 'price',
    volume: 'price',
    volatility: 'price',
    breakout: 'price',
    vwap_profile: 'price',
    relative_strength: 'price',
    order_flow: 'flow',
    derivatives: 'derivatives',
    breadth: 'context',
  });

export function isSignalFamily(value: unknown): value is SignalFamily {
  return typeof value === 'string' && Object.hasOwn(FAMILY_GROUP, value);
}

export type SignalTimeframe = '15m' | '1h' | '4h' | '8h';

export type SignalDirection = 'bullish' | 'bearish';

/** §5 S4. Times are UTC epoch ms. */
export interface Signal {
  readonly name: string;
  readonly family: SignalFamily;
  readonly group: SignalGroup;
  readonly direction: SignalDirection;
  /**
   * In [0, 1]. Provisional: 1 whenever the condition holds, until S6 supplies
   * training-period normalization. The gate uses it only to choose which
   * signals a family cap keeps.
   */
  readonly strength: number;
  /** The measured quantity behind the signal, for logs and the snapshot. */
  readonly value: number | null;
  readonly timeframe: SignalTimeframe;
  /** Close time of the bar the signal was observed on. */
  readonly asOfMs: number;
  /** The signal counts only while now < validUntilMs. */
  readonly validUntilMs: number;
  readonly version: string;
}
