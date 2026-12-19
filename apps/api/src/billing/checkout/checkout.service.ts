import { Inject, Injectable } from '@nestjs/common';
import type { CheckoutResponse } from '@saas/contracts';
import { AuditService } from '../../audit/audit.service';
import { getRequestId } from '../../common/logging/request-context';
import { DatabaseService } from '../../database/database.service';
import type { Transaction } from '../../database/transaction';
import { isUniqueViolation, runScoped } from '../../tenancy/scoped-transaction';
import { PlanCatalogService, type PublishedPriceRecord } from '../catalog/plan-catalog.service';
import { PAYMENT_PROVIDER, type PaymentProvider } from '../provider/payment-provider';
import {
  ProviderError,
  describeProviderError,
  providerErrorFromTransport,
  providerErrorToHttpException,
} from '../provider/provider.errors';
import {
  CheckoutInProgressError,
  IdempotencyKeyReusedError,
  PriceNotPurchasableError,
  SubscriptionExistsError,
} from './checkout.errors';

/**
 * Starts a hosted checkout (Requirement 5, design "Request flows > Checkout").
 *
 *  - **The database is the source of truth for money.** Amount, currency and interval come from the
 *    price row re-read here; the request carries only a price id and an idempotency key.
 *  - **Provider calls happen outside any transaction.** A slow provider must not hold a connection
 *    or row locks. Transaction 1 claims the attempt (`creating`); transaction 2 records the result.
 *  - **Idempotency.** `(tenant_id, idempotency_key)` is unique. A stored `created` attempt is
 *    returned as is, with no provider call. A stored `failed` attempt (or a `creating` one that has
 *    been silent for `STALE_CREATING_MS`, i.e. the process died) is claimed again with a single
 *    conditional update, so two concurrent retries cannot both call the provider.
 *  - **Refusals are audited and survive.** A refusal is recorded as a `denied` audit event in the
 *    transaction, the transaction commits, and only then is the error thrown.
 *  - **Provider failures are sanitized.** Only the typed `ProviderError` code is kept (in the attempt
 *    row and the log); the response is a fixed-message 502/503.
 */

const START_ACTION = 'billing.checkout.started';
const STALE_CREATING_SECONDS = 120;

interface AttemptRow {
  readonly id: string;
  readonly price_id: string;
  readonly state: 'creating' | 'created' | 'failed';
  readonly hosted_url: string | null;
}

type Decision =
  | { readonly kind: 'stored'; readonly response: CheckoutResponse }
  | { readonly kind: 'run'; readonly attemptId: string; readonly price: PublishedPriceRecord }
  | { readonly kind: 'refuse'; readonly error: Error };

@Injectable()
export class CheckoutService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(PlanCatalogService) private readonly catalog: PlanCatalogService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
  ) {}

  async start(
    tenantId: string,
    actorUserId: string,
    priceId: string,
    idempotencyKey: string,
  ): Promise<CheckoutResponse> {
    const scope = { userId: actorUserId, tenantId };

    // Transaction 1: find or claim the attempt, and decide.
    const decision = await runScoped(this.database, scope, (tx) =>
      this.claim(tx, tenantId, actorUserId, priceId, idempotencyKey),
    );
    if (decision.kind === 'refuse') throw decision.error;
    if (decision.kind === 'stored') return decision.response;

    // Provider calls, outside any transaction.
    let created: { providerSubscriptionId: string; hostedUrl: string };
    try {
      const { providerPlanId } = await this.provider.ensureProviderPlan(decision.price);
      created = await this.provider.createCheckout({
        providerPlanId,
        checkoutId: decision.attemptId,
        interval: decision.price.interval,
      });
    } catch (error) {
      throw await this.recordProviderFailure(scope, decision.attemptId, actorUserId, error);
    }

    // Transaction 2: store the result and create the pending subscription.
    try {
      return await runScoped(this.database, scope, (tx) =>
        this.complete(tx, tenantId, actorUserId, decision.attemptId, decision.price, created),
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        // Lost a race to another live subscription after the provider call. The provider
        // subscription is an unpaid orphan that is never mapped (accepted risk in the design).
        await this.markFailed(scope, decision.attemptId, 'subscription_exists');
        throw new SubscriptionExistsError();
      }
      await this.markFailed(scope, decision.attemptId, 'store_failed');
      throw error;
    }
  }

  private async claim(
    tx: Transaction,
    tenantId: string,
    actorUserId: string,
    priceId: string,
    idempotencyKey: string,
  ): Promise<Decision> {
    const stored = await this.readAttempt(tx, tenantId, idempotencyKey);
    if (stored !== null) {
      return this.resolveStored(tx, tenantId, actorUserId, stored, priceId);
    }

    const price = await this.catalog.getPublishedPrice(priceId, tx);
    if (price === null) {
      return this.deny(
        tx,
        tenantId,
        actorUserId,
        priceId,
        'price_not_purchasable',
        new PriceNotPurchasableError(),
      );
    }
    if (await this.hasLiveSubscription(tx, tenantId)) {
      return this.deny(
        tx,
        tenantId,
        actorUserId,
        priceId,
        'subscription_exists',
        new SubscriptionExistsError(),
      );
    }
    if (this.provider.status === 'not_configured') {
      return {
        kind: 'refuse',
        error: providerErrorToHttpException(new ProviderError('not_configured')),
      };
    }

    const inserted = await tx.query<{ id: string }>(
      `insert into billing_checkout_attempts (tenant_id, idempotency_key, price_id, actor_user_id, state)
       values ($1, $2, $3, $4, 'creating')
       on conflict (tenant_id, idempotency_key) do nothing
       returning id`,
      [tenantId, idempotencyKey, priceId, actorUserId],
    );
    const row = inserted.rows[0];
    if (row !== undefined) {
      return { kind: 'run', attemptId: row.id, price };
    }
    // A concurrent request with the same key inserted first: answer from what it stored.
    const raced = await this.readAttempt(tx, tenantId, idempotencyKey);
    if (raced === null) {
      return { kind: 'refuse', error: new CheckoutInProgressError() };
    }
    return this.resolveStored(tx, tenantId, actorUserId, raced, priceId);
  }

  private async resolveStored(
    tx: Transaction,
    tenantId: string,
    actorUserId: string,
    stored: AttemptRow,
    priceId: string,
  ): Promise<Decision> {
    if (stored.price_id !== priceId) {
      return { kind: 'refuse', error: new IdempotencyKeyReusedError() };
    }
    if (stored.state === 'created') {
      return {
        kind: 'stored',
        response: { checkoutId: stored.id, status: 'created', hostedUrl: stored.hosted_url },
      };
    }

    // `failed` re-runs; `creating` re-runs only when it has been silent long enough to be dead.
    // One conditional update decides the single winner.
    const price = await this.catalog.getPublishedPrice(priceId, tx);
    if (price === null) {
      return this.deny(
        tx,
        tenantId,
        actorUserId,
        priceId,
        'price_not_purchasable',
        new PriceNotPurchasableError(),
      );
    }
    if (await this.hasLiveSubscription(tx, tenantId)) {
      return this.deny(
        tx,
        tenantId,
        actorUserId,
        priceId,
        'subscription_exists',
        new SubscriptionExistsError(),
      );
    }
    if (this.provider.status === 'not_configured') {
      return {
        kind: 'refuse',
        error: providerErrorToHttpException(new ProviderError('not_configured')),
      };
    }
    const claimed = await tx.query(
      `update billing_checkout_attempts
          set state = 'creating', failure_code = null, actor_user_id = $3, updated_at = now()
        where id = $1 and tenant_id = $2
          and (state = 'failed'
               or (state = 'creating' and updated_at < now() - make_interval(secs => $4)))`,
      [stored.id, tenantId, actorUserId, STALE_CREATING_SECONDS],
    );
    if ((claimed.rowCount ?? 0) !== 1) {
      return { kind: 'refuse', error: new CheckoutInProgressError() };
    }
    return { kind: 'run', attemptId: stored.id, price };
  }

  private async complete(
    tx: Transaction,
    tenantId: string,
    actorUserId: string,
    attemptId: string,
    price: PublishedPriceRecord,
    created: { providerSubscriptionId: string; hostedUrl: string },
  ): Promise<CheckoutResponse> {
    const updated = await tx.query(
      `update billing_checkout_attempts
          set provider_subscription_id = $3, hosted_url = $4, state = 'created', failure_code = null,
              updated_at = now()
        where id = $1 and tenant_id = $2 and state = 'creating'`,
      [attemptId, tenantId, created.providerSubscriptionId, created.hostedUrl],
    );
    if ((updated.rowCount ?? 0) !== 1) {
      throw new CheckoutInProgressError();
    }
    const subscription = await tx.query<{ id: string }>(
      `insert into billing_subscriptions
         (tenant_id, price_id, plan_version_id, checkout_attempt_id, provider_subscription_id, status)
       values ($1, $2, $3, $4, $5, 'pending')
       returning id`,
      [tenantId, price.priceId, price.planVersionId, attemptId, created.providerSubscriptionId],
    );
    const subscriptionId = subscription.rows[0]?.id;
    if (subscriptionId === undefined) {
      throw new CheckoutInProgressError();
    }
    await this.audit.record(tx, {
      action: START_ACTION,
      outcome: 'success',
      actorType: 'user',
      actorId: actorUserId,
      tenantId,
      targetType: 'billing_checkout',
      targetId: attemptId,
      requestId: getRequestId() ?? null,
      metadata: {
        priceId: price.priceId,
        planVersionId: price.planVersionId,
        subscriptionId,
        interval: price.interval,
        currency: price.currency,
      },
    });
    return { checkoutId: attemptId, status: 'created', hostedUrl: created.hostedUrl };
  }

  /** Marks the attempt failed and returns the sanitized HTTP error to throw. */
  private async recordProviderFailure(
    scope: { userId: string; tenantId: string },
    attemptId: string,
    actorUserId: string,
    error: unknown,
  ): Promise<Error> {
    const safe = error instanceof ProviderError ? error : providerErrorFromTransport(error);
    const { code } = describeProviderError(safe);
    try {
      await runScoped(this.database, scope, async (tx) => {
        await tx.query(
          `update billing_checkout_attempts
              set state = 'failed', failure_code = $3, updated_at = now()
            where id = $1 and tenant_id = $2 and state = 'creating'`,
          [attemptId, scope.tenantId, code],
        );
        await this.audit.record(tx, {
          action: START_ACTION,
          outcome: 'failure',
          actorType: 'user',
          actorId: actorUserId,
          tenantId: scope.tenantId,
          targetType: 'billing_checkout',
          targetId: attemptId,
          reason: `provider_${code}`,
          requestId: getRequestId() ?? null,
        });
      });
    } catch {
      // The attempt stays `creating` and becomes retryable once it is stale. The caller still
      // gets the provider error, not a storage error.
    }
    return providerErrorToHttpException(safe);
  }

  private async markFailed(
    scope: { userId: string; tenantId: string },
    attemptId: string,
    code: string,
  ): Promise<void> {
    try {
      await runScoped(this.database, scope, async (tx) => {
        await tx.query(
          `update billing_checkout_attempts
              set state = 'failed', failure_code = $3, updated_at = now()
            where id = $1 and tenant_id = $2 and state in ('creating', 'created')`,
          [attemptId, scope.tenantId, code],
        );
      });
    } catch {
      // Best effort; staleness makes the attempt retryable.
    }
  }

  private async readAttempt(
    tx: Transaction,
    tenantId: string,
    idempotencyKey: string,
  ): Promise<AttemptRow | null> {
    const result = await tx.query<AttemptRow>(
      `select id, price_id, state, hosted_url
         from billing_checkout_attempts
        where tenant_id = $1 and idempotency_key = $2`,
      [tenantId, idempotencyKey],
    );
    return result.rows[0] ?? null;
  }

  private async hasLiveSubscription(tx: Transaction, tenantId: string): Promise<boolean> {
    const result = await tx.query(
      `select 1 from billing_subscriptions
        where tenant_id = $1 and status in ('pending', 'active', 'past_due') limit 1`,
      [tenantId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  private async deny(
    tx: Transaction,
    tenantId: string,
    actorUserId: string,
    priceId: string,
    reason: string,
    error: Error,
  ): Promise<Decision> {
    await this.audit.record(tx, {
      action: START_ACTION,
      outcome: 'denied',
      actorType: 'user',
      actorId: actorUserId,
      tenantId,
      targetType: 'billing_price',
      targetId: /^[0-9a-f-]{36}$/iu.test(priceId) ? priceId : null,
      reason,
      requestId: getRequestId() ?? null,
    });
    return { kind: 'refuse', error };
  }
}
