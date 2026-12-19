/**
 * Pure subscription state machine (Requirements 8.1-8.10, 9.5).
 * No I/O: the caller persists the returned state and acts on the flags.
 */

export type SubscriptionStatus = 'pending' | 'active' | 'past_due' | 'canceled' | 'expired';

export interface SubscriptionMachineState {
  status: SubscriptionStatus;
  cancelAtPeriodEnd: boolean;
  currentPeriodStart: number | null;
  currentPeriodEnd: number | null;
  pastDueSince: number | null;
  /** Creation time (epoch seconds) of the last applied event. */
  lastEventAt: number | null;
}

export interface SubscriptionMachineEvent {
  type: string;
  createdAtEpochS: number;
  providerStatus?: string | null;
  currentStart?: number | null;
  currentEnd?: number | null;
}

export interface SubscriptionTransition {
  state: SubscriptionMachineState;
  /** True when the event was applied (state may still be equal to before). */
  applied: boolean;
  /** Req 8.10: stale active -> past_due; caller must fetch provider status. */
  needsProviderReconciliation: boolean;
}

type Target = SubscriptionStatus | 'keep';

const EVENT_TARGETS: Readonly<Record<string, Target>> = {
  'subscription.activated': 'active',
  'subscription.charged': 'active',
  'subscription.authenticated': 'keep',
  'subscription.pending': 'past_due',
  'subscription.halted': 'past_due',
  'subscription.cancelled': 'canceled',
  'subscription.completed': 'expired',
};

export function isHandledEventType(type: string): boolean {
  return Object.prototype.hasOwnProperty.call(EVENT_TARGETS, type);
}

export function isTerminalStatus(status: SubscriptionStatus): boolean {
  return status === 'canceled' || status === 'expired';
}

export function reduceSubscription(
  state: SubscriptionMachineState,
  event: SubscriptionMachineEvent,
): SubscriptionTransition {
  const unchanged: SubscriptionTransition = {
    state,
    applied: false,
    needsProviderReconciliation: false,
  };
  if (!isHandledEventType(event.type)) return unchanged;
  if (isTerminalStatus(state.status)) return unchanged;

  const target = EVENT_TARGETS[event.type] as Target;
  const terminalTarget = target === 'canceled' || target === 'expired';
  const last = state.lastEventAt;
  const older = last !== null && event.createdAtEpochS < last;

  if (
    target === 'past_due' &&
    state.status === 'active' &&
    last !== null &&
    event.createdAtEpochS <= last
  ) {
    return { state, applied: false, needsProviderReconciliation: true };
  }
  if (older && !terminalTarget) return unchanged;

  // Events that never change state must not advance the staleness watermark,
  // otherwise they would cause older state-changing events to be dropped.
  if (target === 'keep') return { state, applied: true, needsProviderReconciliation: false };

  const next: SubscriptionMachineState = { ...state };
  next.lastEventAt = last === null ? event.createdAtEpochS : Math.max(last, event.createdAtEpochS);

  switch (target) {
    case 'active': {
      next.status = 'active';
      next.pastDueSince = null;
      const end = event.currentEnd;
      if (
        typeof end === 'number' &&
        (state.currentPeriodEnd === null || end > state.currentPeriodEnd)
      ) {
        next.currentPeriodEnd = end;
        next.currentPeriodStart = event.currentStart ?? state.currentPeriodStart;
      }
      break;
    }
    case 'past_due':
      next.status = 'past_due';
      if (state.pastDueSince === null) next.pastDueSince = event.createdAtEpochS;
      break;
    case 'canceled':
      next.status = 'canceled';
      next.cancelAtPeriodEnd = false;
      break;
    case 'expired':
      next.status = 'expired';
      break;
  }
  return { state: next, applied: true, needsProviderReconciliation: false };
}
