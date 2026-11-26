// The master §29 order state machine (S8a). Pure. Every move goes through
// `transition`, which throws on an illegal one. UNKNOWN can be left only by
// reconciliation (master §30): query the venue, then move to what it says.
// Nothing ever retries out of UNKNOWN.

export const ORDER_STATES = [
  'PROPOSED',
  'RISK_CHECK',
  'APPROVED',
  'SUBMITTING',
  'ACKNOWLEDGED',
  'PARTIALLY_FILLED',
  'FILLED',
  'POSITION_ACTIVE',
  'REJECTED',
  'CANCEL_REQUESTED',
  'CANCELLED',
  'EXPIRED',
  'FAILED',
  'UNKNOWN',
] as const;

export type OrderState = (typeof ORDER_STATES)[number];

/** The normal moves. UNKNOWN has none: see RECONCILE_TARGETS. */
const NEXT: Readonly<Record<OrderState, readonly OrderState[]>> = {
  PROPOSED: ['RISK_CHECK', 'CANCELLED'],
  RISK_CHECK: ['APPROVED', 'REJECTED'],
  APPROVED: ['SUBMITTING', 'CANCELLED', 'EXPIRED'],
  SUBMITTING: [
    'ACKNOWLEDGED',
    'PARTIALLY_FILLED',
    'FILLED',
    'REJECTED',
    'FAILED',
    'UNKNOWN',
  ],
  ACKNOWLEDGED: [
    'PARTIALLY_FILLED',
    'FILLED',
    'CANCEL_REQUESTED',
    'EXPIRED',
    'UNKNOWN',
  ],
  PARTIALLY_FILLED: [
    'PARTIALLY_FILLED',
    'FILLED',
    'CANCEL_REQUESTED',
    'UNKNOWN',
  ],
  FILLED: ['POSITION_ACTIVE'],
  POSITION_ACTIVE: [],
  REJECTED: [],
  CANCEL_REQUESTED: ['CANCELLED', 'PARTIALLY_FILLED', 'FILLED', 'UNKNOWN'],
  CANCELLED: [],
  EXPIRED: [],
  FAILED: [],
  UNKNOWN: [],
};

/** Where reconciliation may move an UNKNOWN order, after asking the venue. */
const RECONCILE_TARGETS: readonly OrderState[] = [
  'ACKNOWLEDGED',
  'PARTIALLY_FILLED',
  'FILLED',
  'CANCELLED',
  'REJECTED',
  'EXPIRED',
  'FAILED',
];

export class IllegalTransitionError extends Error {
  override readonly name = 'IllegalTransitionError';
}

export function canTransition(
  from: OrderState,
  to: OrderState,
  via: 'normal' | 'reconcile' = 'normal',
): boolean {
  if (from === 'UNKNOWN') {
    return via === 'reconcile' && RECONCILE_TARGETS.includes(to);
  }
  return NEXT[from].includes(to);
}

/** The new state, or IllegalTransitionError. */
export function transition(
  from: OrderState,
  to: OrderState,
  via: 'normal' | 'reconcile' = 'normal',
): OrderState {
  if (!canTransition(from, to, via)) {
    throw new IllegalTransitionError(`${from} -> ${to} is not allowed`);
  }
  return to;
}

/** No further move except by reconciliation (UNKNOWN) or none at all. */
export function isTerminal(state: OrderState): boolean {
  return state !== 'UNKNOWN' && NEXT[state].length === 0;
}

/** Live at the venue: may still fill. FILLED waits only for POSITION_ACTIVE. */
export function isOpen(state: OrderState): boolean {
  return (
    state === 'ACKNOWLEDGED' ||
    state === 'PARTIALLY_FILLED' ||
    state === 'CANCEL_REQUESTED'
  );
}
