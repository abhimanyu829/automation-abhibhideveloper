import { Inject, Injectable } from '@nestjs/common';
import type { SubscriptionDto } from '@saas/contracts';
import { AuditService } from '../audit/audit.service';
import { SAFE_METADATA_KEYS } from '../billing/provider/webhook-mapper';
import {
  PAYMENT_PROVIDER,
  type MappedProviderEvent,
  type PaymentProvider,
  type ProviderSubscriptionSnapshot,
} from '../billing/provider/payment-provider';
import type { PlatformContext, TenantContext } from '../authorization/contexts';
import {
  ProviderError,
  describeProviderError,
  providerErrorFromTransport,
  providerErrorToHttpException,
} from '../billing/provider/provider.errors';
import { DatabaseService } from '../database/database.service';
import type { Transaction } from '../database/transaction';
import { runScoped } from '../tenancy/scoped-transaction';
import { SubscriptionNotCancellableError, SubscriptionNotFoundError } from './subscription.errors';
import {
  isHandledEventType,
  isTerminalStatus,
  reduceSubscription,
  type SubscriptionMachineState,
  type SubscriptionStatus,
} from './subscription-machine';

export type ApplyOutcome = 'processed' | 'quarantined';

interface SubscriptionRow {
  id: string;
  tenant_id: string;
  checkout_attempt_id: string;
  status: SubscriptionStatus;
  cancel_at_period_end: boolean;
  start_s: string | null;
  end_s: string | null;
  past_due_s: string | null;
  last_event_s: string | null;
  price_amount: string;
  price_currency: string;
}

/** Internal result of one transactional attempt. */
type Attempt = { kind: 'done'; outcome: ApplyOutcome } | { kind: 'needs_snapshot' };

const MAX_BIGINT = 9_223_372_036_854_775_807n;

const toNumber = (value: string | null): number | null => (value === null ? null : Number(value));
const CANCEL_TARGET_COLUMNS = `id, tenant_id, price_id, plan_version_id, provider_subscription_id, status,
  cancel_at_period_end, current_period_start, current_period_end, past_due_since, created_at,
  floor(extract(epoch from current_period_start))::bigint::text as start_s,
  floor(extract(epoch from current_period_end))::bigint::text as end_s,
  floor(extract(epoch from past_due_since))::bigint::text as past_due_s,
  floor(extract(epoch from last_event_at))::bigint::text as last_event_s`;

/** Subscription row as read for cancellation, reconciliation and DTO mapping. */
export interface CancelTargetRow {
  id: string;
  tenant_id: string;
  price_id: string;
  plan_version_id: string;
  provider_subscription_id: string;
  status: SubscriptionStatus;
  cancel_at_period_end: boolean;
  current_period_start: Date | null;
  current_period_end: Date | null;
  past_due_since: Date | null;
  created_at: Date;
  start_s: string | null;
  end_s: string | null;
  past_due_s: string | null;
  last_event_s: string | null;
}

const iso = (value: Date | null): string | null => (value === null ? null : value.toISOString());

export function toSubscriptionDto(row: CancelTargetRow): SubscriptionDto {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    priceId: row.price_id,
    planVersionId: row.plan_version_id,
    status: row.status,
    cancelAtPeriodEnd: row.cancel_at_period_end,
    currentPeriodStart: iso(row.current_period_start),
    currentPeriodEnd: iso(row.current_period_end),
    pastDueSince: iso(row.past_due_since),
    createdAt: row.created_at.toISOString(),
  };
}

/**
 * Applies verified provider events to subscriptions and payments (Requirements 8, 10, 14.1).
 *
 * The caller (webhook controller) has already verified the signature and recorded the event in the
 * ledger. Everything here that changes billing state, and the ledger transition to
 * processed/quarantined, commits in one tenant-scoped transaction. When the transaction throws, the
 * ledger row stays `received` so the provider's retry is processed again.
 */
@Injectable()
export class SubscriptionService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
  ) {}

  async applyVerifiedProviderEvent(
    event: MappedProviderEvent,
    webhookEventId: string,
  ): Promise<ApplyOutcome> {
    if (!isHandledEventType(event.type)) {
      // Unhandled types change nothing (design: Error Handling table).
      await this.finish(webhookEventId, 'processed', null);
      return 'processed';
    }
    if (event.providerSubscriptionId === null) {
      await this.finish(webhookEventId, 'quarantined', 'missing_subscription_reference');
      return 'quarantined';
    }

    const resolved = await this.database.query<{ subscription_id: string; tenant_id: string }>(
      `select subscription_id, tenant_id from billing_resolve_provider_subscription($1)`,
      [event.providerSubscriptionId],
    );
    const target = resolved.rows[0];
    if (target === undefined) {
      await this.finish(webhookEventId, 'quarantined', 'unknown_subscription');
      return 'quarantined';
    }

    const first = await this.attempt(event, webhookEventId, target, null);
    if (first.kind === 'done') return first.outcome;

    // Req 8.10: a stale active -> past_due event. The provider is the authority. The call happens
    // outside any transaction so no row lock is held across the network request.
    const snapshot = await this.provider.fetchSubscription(event.providerSubscriptionId);
    const second = await this.attempt(event, webhookEventId, target, snapshot);
    if (second.kind === 'done') return second.outcome;
    throw new Error('subscription reconciliation did not settle');
  }

  private async attempt(
    event: MappedProviderEvent,
    webhookEventId: string,
    target: { subscription_id: string; tenant_id: string },
    snapshot: ProviderSubscriptionSnapshot | null,
  ): Promise<Attempt> {
    return runScoped(this.database, { userId: '', tenantId: target.tenant_id }, async (tx) => {
      await tx.query(`select set_config('app.billing_event_id', $1, true)`, [webhookEventId]);

      const locked = await tx.query<SubscriptionRow>(
        `select s.id, s.tenant_id, s.checkout_attempt_id, s.status, s.cancel_at_period_end,
                floor(extract(epoch from s.current_period_start))::bigint::text as start_s,
                floor(extract(epoch from s.current_period_end))::bigint::text as end_s,
                floor(extract(epoch from s.past_due_since))::bigint::text as past_due_s,
                floor(extract(epoch from s.last_event_at))::bigint::text as last_event_s,
                p.amount_minor::text as price_amount,
                p.currency::text as price_currency
           from billing_subscriptions s
           join billing_plan_prices p on p.id = s.price_id
          where s.id = $1
          for update of s`,
        [target.subscription_id],
      );
      const row = locked.rows[0];
      if (row === undefined) return this.quarantine(tx, webhookEventId, 'unknown_subscription');

      if (event.notesCheckoutId !== null && event.notesCheckoutId !== row.checkout_attempt_id) {
        return this.quarantine(tx, webhookEventId, 'checkout_mismatch');
      }

      const payment = this.validatePayment(event);
      if (payment === 'invalid') return this.quarantine(tx, webhookEventId, 'invalid_payment');

      const before: SubscriptionMachineState = {
        status: row.status,
        cancelAtPeriodEnd: row.cancel_at_period_end,
        currentPeriodStart: toNumber(row.start_s),
        currentPeriodEnd: toNumber(row.end_s),
        pastDueSince: toNumber(row.past_due_s),
        lastEventAt: toNumber(row.last_event_s),
      };
      const transition = reduceSubscription(before, {
        type: event.type,
        createdAtEpochS: event.createdAtEpochS,
        providerStatus: event.providerStatus,
        currentStart: event.currentStartEpochS,
        currentEnd: event.currentEndEpochS,
      });

      let next = transition.state;
      let changed = transition.applied;
      if (transition.needsProviderReconciliation) {
        if (snapshot === null) return { kind: 'needs_snapshot' };
        next = this.applySnapshot(before, snapshot, event.createdAtEpochS, true);
        changed = true;
      }

      if (changed) {
        await tx.query(
          `update billing_subscriptions
              set status = $2,
                  cancel_at_period_end = $3,
                  current_period_start = to_timestamp($4::double precision),
                  current_period_end = to_timestamp($5::double precision),
                  past_due_since = to_timestamp($6::double precision),
                  last_event_at = to_timestamp($7::double precision),
                  updated_at = now()
            where id = $1`,
          [
            row.id,
            next.status,
            next.cancelAtPeriodEnd,
            next.currentPeriodStart,
            next.currentPeriodEnd,
            next.pastDueSince,
            next.lastEventAt,
          ],
        );
      }

      if (payment !== null) await this.recordPayment(tx, row, event, payment);

      await tx.query(`select billing_finish_webhook_event($1, 'processed', null)`, [
        webhookEventId,
      ]);
      return { kind: 'done', outcome: 'processed' };
    });
  }

  // ── Cancellation (Requirement 9) ───────────────────────────────────────────

  /**
   * Tenant-initiated cancellation at period end. Only an active subscription qualifies.
   *
   * The provider call happens between two short transactions so no row lock spans the network
   * request. `cancel_at_period_end` is set only after the provider confirmed; a provider failure
   * leaves the stored subscription unchanged and surfaces as a sanitized 502/503.
   */
  async requestCancellation(
    context: TenantContext,
    subscriptionId: string,
  ): Promise<SubscriptionDto> {
    const target = await runScoped(
      this.database,
      { userId: context.userId, tenantId: context.tenantId },
      (tx) => this.readCancellationTarget(tx, subscriptionId),
    );
    if (target.cancel_at_period_end) return this.toDto(target);

    await this.cancelAtProvider(target, context.tenantId, {
      actorType: 'user',
      actorId: context.userId,
    });

    return runScoped(
      this.database,
      { userId: context.userId, tenantId: context.tenantId },
      async (tx) => {
        const row = await this.markCancelRequested(tx, subscriptionId, context.userId, null);
        await this.audit.record(tx, {
          action: 'billing.subscription.cancel_requested',
          outcome: 'success',
          actorType: 'user',
          actorId: context.userId,
          tenantId: context.tenantId,
          targetType: 'billing_subscription',
          targetId: subscriptionId,
          metadata: { atPeriodEnd: true },
        });
        return this.toDto(row);
      },
    );
  }

  /** Staff cancellation at period end with a mandatory reason, audited as platform staff. */
  async staffCancel(
    context: PlatformContext,
    subscriptionId: string,
    reason: string,
  ): Promise<SubscriptionDto> {
    const target = await runScoped(
      this.database,
      { userId: context.userId, tenantId: null },
      (tx) => this.readCancellationTarget(tx, subscriptionId),
    );
    if (target.cancel_at_period_end) return this.toDto(target);

    await this.cancelAtProvider(target, target.tenant_id, {
      actorType: 'platform_staff',
      actorId: context.userId,
    });

    return runScoped(
      this.database,
      { userId: context.userId, tenantId: target.tenant_id },
      async (tx) => {
        const row = await this.markCancelRequested(tx, subscriptionId, context.userId, reason);
        await this.audit.record(tx, {
          action: 'billing.subscription.staff_cancel_requested',
          outcome: 'success',
          actorType: 'platform_staff',
          actorId: context.userId,
          tenantId: target.tenant_id,
          targetType: 'billing_subscription',
          targetId: subscriptionId,
          reason,
          metadata: { atPeriodEnd: true },
        });
        return this.toDto(row);
      },
    );
  }

  /**
   * Pulls the authoritative provider state and applies it. Staff-initiated (the lookup by
   * subscription id needs the staff read policy). Does not advance the event watermark, so a real
   * event delivered afterwards is still judged on its own timestamp.
   */
  async reconcile(subscriptionId: string, staffUserId: string): Promise<SubscriptionDto> {
    const target = await runScoped(this.database, { userId: staffUserId, tenantId: null }, (tx) =>
      this.readCancellationTarget(tx, subscriptionId),
    );
    const snapshot = await this.fetchSnapshot(target.provider_subscription_id);

    return runScoped(
      this.database,
      { userId: staffUserId, tenantId: target.tenant_id },
      async (tx) => {
        await tx.query(`select set_config('app.billing_event_id', $1, true)`, [
          `reconcile:${subscriptionId}`,
        ]);
        const current = await this.readCancellationTarget(tx, subscriptionId, true);
        const before: SubscriptionMachineState = {
          status: current.status,
          cancelAtPeriodEnd: current.cancel_at_period_end,
          currentPeriodStart: toNumber(current.start_s),
          currentPeriodEnd: toNumber(current.end_s),
          pastDueSince: toNumber(current.past_due_s),
          lastEventAt: toNumber(current.last_event_s),
        };
        const next = this.applySnapshot(before, snapshot, Math.floor(Date.now() / 1000), false);
        const result = await tx.query<CancelTargetRow>(
          `update billing_subscriptions
              set status = $2,
                  cancel_at_period_end = $3,
                  current_period_start = to_timestamp($4::double precision),
                  current_period_end = to_timestamp($5::double precision),
                  past_due_since = to_timestamp($6::double precision),
                  updated_at = now()
            where id = $1
        returning ${CANCEL_TARGET_COLUMNS}`,
          [
            subscriptionId,
            next.status,
            next.cancelAtPeriodEnd,
            next.currentPeriodStart,
            next.currentPeriodEnd,
            next.pastDueSince,
          ],
        );
        const row = result.rows[0];
        if (row === undefined) throw new SubscriptionNotFoundError();
        await this.audit.record(tx, {
          action: 'billing.subscription.reconciled',
          outcome: 'success',
          actorType: 'platform_staff',
          actorId: staffUserId,
          tenantId: target.tenant_id,
          targetType: 'billing_subscription',
          targetId: subscriptionId,
          metadata: { providerStatus: snapshot.status, from: before.status, to: next.status },
        });
        return this.toDto(row);
      },
    );
  }

  private async readCancellationTarget(
    tx: Transaction,
    subscriptionId: string,
    lock = false,
  ): Promise<CancelTargetRow> {
    const result = await tx.query<CancelTargetRow>(
      `select ${CANCEL_TARGET_COLUMNS}
         from billing_subscriptions
        where id = $1${lock ? ' for update' : ''}`,
      [subscriptionId],
    );
    const row = result.rows[0];
    if (row === undefined) throw new SubscriptionNotFoundError();
    return row;
  }

  /** Provider cancel at cycle end; a failure is audited, then surfaced without provider detail. */
  private async cancelAtProvider(
    target: CancelTargetRow,
    tenantId: string,
    actor: { actorType: 'user' | 'platform_staff'; actorId: string },
  ): Promise<void> {
    if (target.status !== 'active') throw new SubscriptionNotCancellableError();
    if (this.provider.status !== 'configured') {
      throw providerErrorToHttpException(new ProviderError('not_configured'));
    }
    try {
      await this.provider.cancelSubscription(target.provider_subscription_id, true);
    } catch (error) {
      const safe = describeProviderError(error);
      await this.audit.recordDetached({
        action: 'billing.subscription.cancel_requested',
        outcome: 'failure',
        actorType: actor.actorType,
        actorId: actor.actorId,
        tenantId,
        targetType: 'billing_subscription',
        targetId: target.id,
        reason: `provider_${safe.code}`,
      });
      throw providerErrorToHttpException(providerErrorFromTransport(error));
    }
  }

  private async fetchSnapshot(
    providerSubscriptionId: string,
  ): Promise<ProviderSubscriptionSnapshot> {
    if (this.provider.status !== 'configured') {
      throw providerErrorToHttpException(new ProviderError('not_configured'));
    }
    try {
      return await this.provider.fetchSubscription(providerSubscriptionId);
    } catch (error) {
      throw providerErrorToHttpException(providerErrorFromTransport(error));
    }
  }

  private async markCancelRequested(
    tx: Transaction,
    subscriptionId: string,
    actorId: string,
    reason: string | null,
  ): Promise<CancelTargetRow> {
    const result = await tx.query<CancelTargetRow>(
      `update billing_subscriptions
          set cancel_at_period_end = true,
              cancel_requested_at = now(),
              cancel_requested_by = $2,
              cancel_reason = $3,
              updated_at = now()
        where id = $1 and status = 'active'
    returning ${CANCEL_TARGET_COLUMNS}`,
      [subscriptionId, actorId, reason],
    );
    // Zero rows: the subscription left ctive (for example a webhook cancelled it) meanwhile.
    const row = result.rows[0];
    if (row === undefined) throw new SubscriptionNotCancellableError();
    return row;
  }

  private toDto(row: CancelTargetRow): SubscriptionDto {
    return toSubscriptionDto(row);
  }
  /** Authoritative provider state wins over a stale event (Req 8.10). */
  private applySnapshot(
    state: SubscriptionMachineState,
    snapshot: ProviderSubscriptionSnapshot,
    atEpochS: number,
    advanceWatermark: boolean,
  ): SubscriptionMachineState {
    const next: SubscriptionMachineState = { ...state };
    switch (snapshot.status) {
      case 'cancelled':
        next.status = 'canceled';
        next.cancelAtPeriodEnd = false;
        break;
      case 'completed':
      case 'expired':
        next.status = 'expired';
        break;
      case 'halted':
      case 'pending':
        next.status = 'past_due';
        next.pastDueSince = state.pastDueSince ?? atEpochS;
        break;
      case 'active': {
        next.status = 'active';
        next.pastDueSince = null;
        const end = snapshot.currentEndEpochS;
        if (end !== null && (state.currentPeriodEnd === null || end > state.currentPeriodEnd)) {
          next.currentPeriodEnd = end;
          next.currentPeriodStart = snapshot.currentStartEpochS ?? state.currentPeriodStart;
        }
        break;
      }
      default:
        // created / authenticated: nothing authoritative to apply.
        break;
    }
    if (isTerminalStatus(state.status)) return state;
    if (advanceWatermark) next.lastEventAt = Math.max(state.lastEventAt ?? 0, atEpochS);
    return next;
  }

  private validatePayment(
    event: MappedProviderEvent,
  ): { amount: bigint; currency: string } | 'invalid' | null {
    const p = event.payment;
    if (p === null) return null;
    const currency = p.currency.toUpperCase();
    if (!/^[A-Z]{3}$/u.test(currency) || !/^\d{1,19}$/u.test(p.amountMinor)) return 'invalid';
    const amount = BigInt(p.amountMinor);
    if (amount > MAX_BIGINT) return 'invalid';
    return { amount, currency };
  }

  private async recordPayment(
    tx: Transaction,
    row: SubscriptionRow,
    event: MappedProviderEvent,
    payment: { amount: bigint; currency: string },
  ): Promise<void> {
    const p = event.payment;
    if (p === null) return;
    const mismatch =
      BigInt(row.price_amount) !== payment.amount || row.price_currency.trim() !== payment.currency;

    const candidate: Record<string, unknown> = {
      event: event.type,
      created_at: event.createdAtEpochS,
      subscription_id: event.providerSubscriptionId,
      checkout_id: event.notesCheckoutId,
      status: p.status,
      current_start: event.currentStartEpochS,
      current_end: event.currentEndEpochS,
      payment_id: p.id,
      invoice_id: p.invoiceId,
      amount: p.amountMinor,
      currency: payment.currency,
    };
    const safeMetadata: Record<string, unknown> = {};
    for (const key of SAFE_METADATA_KEYS) {
      const value = candidate[key];
      if (value !== undefined && value !== null) safeMetadata[key] = value;
    }

    const inserted = await tx.query(
      `insert into billing_payments
         (tenant_id, subscription_id, provider_payment_id, provider_invoice_id, amount_minor, currency,
          status, provider_created_at, receipt_url, mismatch, safe_metadata)
       values ($1, $2, $3, $4, $5::bigint, $6, $7, to_timestamp($8::double precision), $9, $10, $11::jsonb)
       on conflict (provider_payment_id) do nothing`,
      [
        row.tenant_id,
        row.id,
        p.id,
        p.invoiceId,
        payment.amount.toString(),
        payment.currency,
        p.status,
        p.createdAtEpochS,
        p.receiptUrl,
        mismatch,
        JSON.stringify(safeMetadata),
      ],
    );

    if (mismatch && (inserted.rowCount ?? 0) === 1) {
      await this.audit.record(tx, {
        action: 'billing.payment.amount_mismatch',
        outcome: 'failure',
        actorType: 'system',
        tenantId: row.tenant_id,
        targetType: 'billing_subscription',
        targetId: row.id,
        reason: 'payment_amount_or_currency_mismatch',
        metadata: {
          providerPaymentId: p.id,
          expectedAmountMinor: row.price_amount,
          expectedCurrency: row.price_currency.trim(),
          receivedAmountMinor: payment.amount.toString(),
          receivedCurrency: payment.currency,
        },
      });
    }
  }

  private async quarantine(
    tx: Transaction,
    webhookEventId: string,
    reason: string,
  ): Promise<Attempt> {
    await tx.query(`select billing_finish_webhook_event($1, 'quarantined', $2)`, [
      webhookEventId,
      reason,
    ]);
    return { kind: 'done', outcome: 'quarantined' };
  }

  private async finish(
    webhookEventId: string,
    state: 'processed' | 'quarantined',
    reason: string | null,
  ): Promise<void> {
    await this.database.query(`select billing_finish_webhook_event($1, $2, $3)`, [
      webhookEventId,
      state,
      reason,
    ]);
  }
}
