import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  CAPABILITIES,
  type BillingInterval,
  type Capability,
  type EntitlementValues,
  type PlanDto,
  type PlanPriceDto,
  type PlanStatus,
  type PlanVersionDto,
  type PlanVersionStatus,
  type PublishedPlanDto,
  type PublishedPlanListResponse,
  type SupportedCurrency,
} from '@saas/contracts';
import { AuditService } from '../../audit/audit.service';
import type { PlatformContext } from '../../authorization/contexts';
import { DatabaseService } from '../../database/database.service';
import type { Transaction } from '../../database/transaction';
import { isUniqueViolation, runScoped } from '../../tenancy/scoped-transaction';
import type { PublishedPrice } from '../provider/payment-provider';
import { validateEntitlements } from './entitlement-validator';
import {
  PlanDefinitionInvalidError,
  PlanInvalidTransitionError,
  PlanNotFoundError,
  PlanSlugTakenError,
  PlanVersionImmutableError,
  assertPlanWritten,
} from './plan-catalog.errors';
import { validatePrice, type PriceInput, type ValidPrice } from './price-validator';

/**
 * The plan catalogue.
 *
 * What holds this together:
 *
 *  - **Global data, staff writes.** Every staff operation runs with `tenantId: null` as the acting
 *    staff user; migration 0013's policies decide what that user may touch. Customer reads
 *    (`getPublishedPrice`, `listPublished`) run in the caller's own transaction and are additionally
 *    filtered in SQL, because a staff session would otherwise see drafts through the staff policies.
 *  - **Immutability is the database's job, refusal is the service's.** A published version has no
 *    update policy matching it (0013), so the service checks the state first and answers with
 *    `PLAN_VERSION_IMMUTABLE` rather than letting a zero-row write look like success.
 *  - **Denials are audited and survive.** A refusal after the transaction has begun is recorded as an
 *    audit event in that same transaction, the transaction commits, and only then is the error
 *    thrown. Throwing inside the transaction would roll the audit row back with it.
 *  - **Editing a published plan creates a new draft** (`newDraftFromPublished`); the published rows are
 *    never touched. Publishing supersedes the previous published version through the
 *    `billing_supersede_published_versions` SECURITY DEFINER function, because no role has an update
 *    policy that matches a published row.
 *  - **Drafts are edited by merge.** No delete policy exists on any billing table, so an update
 *    upserts the supplied prices (by interval and currency) and entitlements (by capability) and
 *    keeps whatever was omitted.
 *  - **Money is a string.** Amounts are decimal strings of integer minor units end to end; nothing in
 *    this file converts one to a JavaScript number.
 */

/** Statement attached to every customer-facing plan list (Requirement 3.5). */
export const NOT_PROVIDED_STATEMENTS: readonly string[] = [
  'Workflow execution and template deployment are not provided by any plan.',
];

const SLUG_PATTERN = /^[a-z][a-z0-9-]{2,63}$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const MAX_NAME_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 2000;
const MAX_PRICES_PER_VERSION = 8;

export interface PlanDraftInput {
  readonly slug: string;
  readonly name: string;
  readonly description?: string;
  readonly prices?: readonly PriceInput[];
  readonly entitlements?: unknown;
}

export interface PlanDraftUpdate {
  readonly name?: string;
  readonly description?: string;
  readonly prices?: readonly PriceInput[];
  readonly entitlements?: unknown;
}

/** A purchasable price re-read from the database (what checkout trusts, Requirement 5.2/5.3). */
export interface PublishedPriceRecord extends PublishedPrice {
  readonly planId: string;
  readonly planVersionId: string;
}

interface PlanRow {
  readonly id: string;
  readonly slug: string;
  readonly status: PlanStatus;
}
interface VersionRow {
  readonly id: string;
  readonly plan_id: string;
  readonly version: number;
  readonly name: string;
  readonly description: string;
  readonly status: PlanVersionStatus;
  readonly published_at: Date | null;
}
interface PriceRow {
  readonly id: string;
  readonly plan_version_id: string;
  readonly interval: BillingInterval;
  readonly currency: SupportedCurrency;
  readonly amount_minor: string;
}
interface EntitlementRow {
  readonly plan_version_id: string;
  readonly capability: Capability;
  readonly value_json: unknown;
}

type Outcome<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: Error };

const ok = <T>(value: T): Outcome<T> => ({ ok: true, value });
const refuse = <T>(error: Error): Outcome<T> => ({ ok: false, error });

const INTERVAL_ORDER: Readonly<Record<BillingInterval, number>> = { monthly: 0, annual: 1 };

/**
 * The one customer-visible projection of a plan version.
 *
 * Used for the plan list a customer receives, for the staff preview, and for the staff plan view, so
 * the three can never drift apart (Requirement 1.9). Prices are ordered monthly before annual, then
 * by currency; entitlements follow the capability order of the contract.
 */
export function projectPlanVersion(
  version: VersionRow,
  prices: readonly PriceRow[],
  entitlements: readonly EntitlementRow[],
): PlanVersionDto {
  const priceDtos: PlanPriceDto[] = prices
    .filter((price) => price.plan_version_id === version.id)
    .map((price) => ({
      id: price.id,
      planVersionId: price.plan_version_id,
      interval: price.interval,
      currency: price.currency,
      amountMinor: price.amount_minor,
    }))
    .sort(
      (a, b) =>
        INTERVAL_ORDER[a.interval] - INTERVAL_ORDER[b.interval] ||
        a.currency.localeCompare(b.currency),
    );

  const values: Record<string, unknown> = {};
  const mine = entitlements.filter((row) => row.plan_version_id === version.id);
  for (const capability of CAPABILITIES) {
    const row = mine.find((entry) => entry.capability === capability);
    if (row !== undefined) {
      values[capability] = row.value_json;
    }
  }

  return {
    id: version.id,
    planId: version.plan_id,
    version: version.version,
    name: version.name,
    description: version.description === '' ? null : version.description,
    status: version.status,
    publishedAt: version.published_at === null ? null : version.published_at.toISOString(),
    prices: priceDtos,
    entitlements: values as EntitlementValues,
  };
}

/** The customer summary of one version: identical for the list and for the staff preview. */
export function projectPublishedPlan(plan: PlanRow, version: PlanVersionDto): PublishedPlanDto {
  return { id: plan.id, slug: plan.slug, version };
}

function validatePriceList(
  prices: readonly PriceInput[] | undefined,
  errors: string[],
): ValidPrice[] {
  if (prices === undefined) {
    return [];
  }
  if (!Array.isArray(prices) || prices.length > MAX_PRICES_PER_VERSION) {
    errors.push('prices');
    return [];
  }
  const valid: ValidPrice[] = [];
  const seen = new Set<string>();
  prices.forEach((candidate, index) => {
    const result = validatePrice(candidate);
    if (!result.ok) {
      for (const field of result.errors) {
        errors.push(`prices.${index}.${field}`);
      }
      return;
    }
    const key = `${result.value.interval}:${result.value.currency}`;
    if (seen.has(key)) {
      // One price per currency per interval per version (Requirement 2.7).
      errors.push(`prices.${index}`);
      return;
    }
    seen.add(key);
    valid.push(result.value);
  });
  return valid;
}

function validateText(
  name: string | undefined,
  description: string | undefined,
  errors: string[],
): void {
  if (
    name !== undefined &&
    (typeof name !== 'string' || name.trim() === '' || name.length > MAX_NAME_LENGTH)
  ) {
    errors.push('name');
  }
  if (
    description !== undefined &&
    (typeof description !== 'string' || description.length > MAX_DESCRIPTION_LENGTH)
  ) {
    errors.push('description');
  }
}

function validateEntitlementInput(input: unknown, errors: string[]): Array<[Capability, unknown]> {
  if (input === undefined) {
    return [];
  }
  const result = validateEntitlements(input);
  if (!result.ok) {
    errors.push(
      ...result.errors.map((error) =>
        error.startsWith('unknown capability') ? 'entitlements' : `entitlements.${error}`,
      ),
    );
    return [];
  }
  return Object.entries(result.value).filter(([, value]) => value !== undefined) as Array<
    [Capability, unknown]
  >;
}

@Injectable()
export class PlanCatalogService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  // ── staff reads ───────────────────────────────────────────────────────────

  async listPlans(context: PlatformContext): Promise<PlanDto[]> {
    return runScoped(this.database, this.staffScope(context), (tx) => this.loadPlans(tx, null));
  }

  async getPlan(context: PlatformContext, planId: string): Promise<PlanDto> {
    return runScoped(this.database, this.staffScope(context), async (tx) => {
      const plan = this.isUuid(planId) ? (await this.loadPlans(tx, [planId]))[0] : undefined;
      if (plan === undefined) {
        throw new PlanNotFoundError();
      }
      return plan;
    });
  }

  /**
   * Staff preview: exactly the summary a customer would receive for this version, whatever its
   * state (Requirement 1.9). It is built by the same projection function as `listPublished`.
   */
  async preview(
    context: PlatformContext,
    planId: string,
    versionId: string,
  ): Promise<PublishedPlanDto> {
    return runScoped(this.database, this.staffScope(context), async (tx) => {
      const plan = this.isUuid(planId) ? (await this.loadPlans(tx, [planId]))[0] : undefined;
      const version = plan?.versions.find((candidate) => candidate.id === versionId);
      if (plan === undefined || version === undefined) {
        throw new PlanNotFoundError();
      }
      return projectPublishedPlan({ id: plan.id, slug: plan.slug, status: plan.status }, version);
    });
  }

  // ── customer reads (run in the caller's transaction) ──────────────────────

  /**
   * The purchasable price, re-read from the database (Requirements 5.1, 5.2).
   *
   * Returns null unless the price belongs to a published version of a plan that is not archived, so
   * checkout cannot be pointed at a draft, a superseded version or an archived plan.
   */
  async getPublishedPrice(priceId: string, tx: Transaction): Promise<PublishedPriceRecord | null> {
    if (!this.isUuid(priceId)) {
      return null;
    }
    const result = await tx.query<{
      price_id: string;
      plan_id: string;
      plan_version_id: string;
      name: string;
      interval: BillingInterval;
      currency: SupportedCurrency;
      amount_minor: string;
    }>(
      `select pr.id as price_id, p.id as plan_id, v.id as plan_version_id, v.name,
              pr.interval, pr.currency, pr.amount_minor::text as amount_minor
         from billing_plan_prices pr
         join billing_plan_versions v on v.id = pr.plan_version_id
         join billing_plans p on p.id = v.plan_id
        where pr.id = $1 and v.status = 'published' and p.status = 'active'`,
      [priceId],
    );
    const row = result.rows[0];
    if (row === undefined) {
      return null;
    }
    return {
      priceId: row.price_id,
      planId: row.plan_id,
      planVersionId: row.plan_version_id,
      planName: row.name,
      interval: row.interval,
      currency: row.currency,
      amountMinor: row.amount_minor,
    };
  }

  /** Published, non-archived plans with their prices, plus the not-provided statement. */
  async listPublished(tx: Transaction): Promise<PublishedPlanListResponse> {
    const plans = await this.loadPlans(tx, null, true);
    const published: PublishedPlanDto[] = [];
    for (const plan of plans) {
      const version = plan.versions.find((candidate) => candidate.status === 'published');
      if (version !== undefined) {
        published.push(
          projectPublishedPlan({ id: plan.id, slug: plan.slug, status: plan.status }, version),
        );
      }
    }
    return { plans: published, notProvided: [...NOT_PROVIDED_STATEMENTS] };
  }

  // ── staff writes ──────────────────────────────────────────────────────────

  /** Creates a plan in `draft` state with its first draft version (Requirement 1.1). */
  async createDraft(context: PlatformContext, input: PlanDraftInput): Promise<PlanDto> {
    const errors: string[] = [];
    if (typeof input.slug !== 'string' || !SLUG_PATTERN.test(input.slug)) {
      errors.push('slug');
    }
    validateText(input.name, input.description, errors);
    if (typeof input.name !== 'string') {
      errors.push('name');
    }
    const prices = validatePriceList(input.prices, errors);
    const entitlements = validateEntitlementInput(input.entitlements, errors);
    if (errors.length > 0) {
      throw new PlanDefinitionInvalidError([...new Set(errors)]);
    }

    return this.runStaff(context, async (tx) => {
      const planId = randomUUID();
      const versionId = randomUUID();
      const inserted = await tx.query(
        `insert into billing_plans (id, slug, status, created_by_user_id)
         values ($1, $2, 'draft', $3)
         on conflict (slug) do nothing`,
        [planId, input.slug, context.userId],
      );
      if ((inserted.rowCount ?? 0) === 0) {
        await this.auditDenied(
          tx,
          context,
          'billing.plan.created',
          'billing_plan',
          null,
          'slug_taken',
          {
            slug: input.slug,
          },
        );
        return refuse<PlanDto>(new PlanSlugTakenError());
      }
      await this.insertVersion(
        tx,
        versionId,
        planId,
        1,
        input.name.trim(),
        input.description ?? '',
      );
      await this.upsertPrices(tx, versionId, prices);
      await this.upsertEntitlements(tx, versionId, entitlements);

      await this.audit.record(tx, {
        action: 'billing.plan.created',
        outcome: 'success',
        actorType: 'platform_staff',
        actorId: context.userId,
        targetType: 'billing_plan',
        targetId: planId,
        metadata: { slug: input.slug, versionId, version: 1, prices: prices.length },
      });
      return ok(await this.requirePlan(tx, planId));
    });
  }

  /** Edits a draft version only (Requirements 1.2, 1.4). Omitted prices and entitlements are kept. */
  async updateDraft(
    context: PlatformContext,
    planId: string,
    versionId: string,
    input: PlanDraftUpdate,
  ): Promise<PlanDto> {
    const errors: string[] = [];
    validateText(input.name, input.description, errors);
    const prices = validatePriceList(input.prices, errors);
    const entitlements = validateEntitlementInput(input.entitlements, errors);
    if (errors.length > 0) {
      throw new PlanDefinitionInvalidError([...new Set(errors)]);
    }

    return this.runStaff(context, async (tx) => {
      const found = await this.findVersion(tx, planId, versionId);
      if (found === null) {
        return refuse<PlanDto>(new PlanNotFoundError());
      }
      if (found.version.status !== 'draft') {
        await this.auditDenied(
          tx,
          context,
          'billing.plan.draft_updated',
          'billing_plan_version',
          versionId,
          'plan_version_immutable',
          { planId, version: found.version.version, status: found.version.status },
        );
        return refuse<PlanDto>(new PlanVersionImmutableError());
      }
      if (found.plan.status === 'archived') {
        await this.auditDenied(
          tx,
          context,
          'billing.plan.draft_updated',
          'billing_plan_version',
          versionId,
          'plan_archived',
          { planId },
        );
        return refuse<PlanDto>(new PlanInvalidTransitionError('plan_archived'));
      }

      if (input.name !== undefined || input.description !== undefined) {
        const updated = await tx.query(
          `update billing_plan_versions
              set name = coalesce($3, name),
                  description = coalesce($4, description),
                  updated_at = now()
            where id = $1 and plan_id = $2 and status = 'draft'`,
          [
            versionId,
            planId,
            input.name === undefined ? null : input.name.trim(),
            input.description ?? null,
          ],
        );
        assertPlanWritten(updated.rowCount);
      }
      await this.upsertPrices(tx, versionId, prices);
      await this.upsertEntitlements(tx, versionId, entitlements);

      await this.audit.record(tx, {
        action: 'billing.plan.draft_updated',
        outcome: 'success',
        actorType: 'platform_staff',
        actorId: context.userId,
        targetType: 'billing_plan_version',
        targetId: versionId,
        // Field names only: descriptions are customer prose and do not belong in an append-only log.
        metadata: {
          planId,
          version: found.version.version,
          fields: Object.keys(input).join(','),
        },
      });
      return ok(await this.requirePlan(tx, planId));
    });
  }

  /**
   * Draft to published, in one transaction (Requirement 1.3). The previous published version is
   * superseded through the SECURITY DEFINER function; a first publish has nothing to supersede and
   * does not call it.
   */
  async publish(context: PlatformContext, planId: string, versionId: string): Promise<PlanDto> {
    return this.runStaff(context, async (tx) => {
      const found = await this.findVersion(tx, planId, versionId);
      if (found === null) {
        return refuse<PlanDto>(new PlanNotFoundError());
      }
      if (found.version.status !== 'draft') {
        await this.auditDenied(
          tx,
          context,
          'billing.plan.published',
          'billing_plan_version',
          versionId,
          'plan_version_immutable',
          { planId, version: found.version.version, status: found.version.status },
        );
        return refuse<PlanDto>(new PlanVersionImmutableError());
      }
      if (found.plan.status === 'archived') {
        await this.auditDenied(
          tx,
          context,
          'billing.plan.published',
          'billing_plan_version',
          versionId,
          'plan_archived',
          { planId },
        );
        return refuse<PlanDto>(new PlanInvalidTransitionError('plan_archived'));
      }
      const priceCount = await tx.query<{ count: string }>(
        `select count(*)::text as count from billing_plan_prices where plan_version_id = $1`,
        [versionId],
      );
      if (Number(priceCount.rows[0]?.count ?? '0') === 0) {
        // Nothing to sell. Not a denial of authority, so it is a validation error and is not audited.
        return refuse<PlanDto>(new PlanDefinitionInvalidError(['prices']));
      }

      const published = await tx.query(
        `update billing_plan_versions
            set status = 'published', published_at = now(), updated_at = now()
          where id = $1 and plan_id = $2 and status = 'draft'`,
        [versionId, planId],
      );
      assertPlanWritten(published.rowCount);

      const others = await tx.query<{ id: string }>(
        `select id from billing_plan_versions
          where plan_id = $1 and status = 'published' and id <> $2`,
        [planId, versionId],
      );
      let superseded = 0;
      if (others.rows.length > 0) {
        const result = await tx.query<{ billing_supersede_published_versions: number }>(
          `select billing_supersede_published_versions($1::uuid, $2::uuid)`,
          [planId, versionId],
        );
        superseded = result.rows[0]?.billing_supersede_published_versions ?? 0;
      }
      await tx.query(
        `update billing_plans set status = 'active', updated_at = now()
          where id = $1 and status = 'draft'`,
        [planId],
      );

      await this.audit.record(tx, {
        action: 'billing.plan.published',
        outcome: 'success',
        actorType: 'platform_staff',
        actorId: context.userId,
        targetType: 'billing_plan_version',
        targetId: versionId,
        metadata: {
          planId,
          slug: found.plan.slug,
          version: found.version.version,
          superseded,
        },
      });
      return ok(await this.requirePlan(tx, planId));
    });
  }

  /**
   * Archives a plan (Requirement 1.6). Its prices leave the purchasable list because that list is
   * filtered on plan status; existing subscriptions keep their price rows (Requirement 1.7) since
   * nothing here touches versions, prices, or subscriptions.
   */
  async archive(context: PlatformContext, planId: string): Promise<PlanDto> {
    return this.runStaff(context, async (tx) => {
      const plan = this.isUuid(planId) ? await this.readPlan(tx, planId) : null;
      if (plan === null) {
        return refuse<PlanDto>(new PlanNotFoundError());
      }
      if (plan.status === 'archived') {
        await this.auditDenied(
          tx,
          context,
          'billing.plan.archived',
          'billing_plan',
          planId,
          'already_archived',
          {
            slug: plan.slug,
          },
        );
        return refuse<PlanDto>(new PlanInvalidTransitionError('already_archived'));
      }
      const updated = await tx.query(
        `update billing_plans set status = 'archived', updated_at = now()
          where id = $1 and status in ('draft', 'active')`,
        [planId],
      );
      assertPlanWritten(updated.rowCount);
      await this.audit.record(tx, {
        action: 'billing.plan.archived',
        outcome: 'success',
        actorType: 'platform_staff',
        actorId: context.userId,
        targetType: 'billing_plan',
        targetId: planId,
        metadata: { slug: plan.slug, previousStatus: plan.status },
      });
      return ok(await this.requirePlan(tx, planId));
    });
  }

  /**
   * Starts an edit of a published plan: a new draft version copied from the current published one
   * (Requirement 1.5). Published versions are not touched.
   */
  async newDraftFromPublished(context: PlatformContext, planId: string): Promise<PlanDto> {
    try {
      return await this.runStaff(context, async (tx) => {
        const plan = this.isUuid(planId) ? await this.readPlan(tx, planId) : null;
        if (plan === null) {
          return refuse<PlanDto>(new PlanNotFoundError());
        }
        if (plan.status === 'archived') {
          await this.auditDenied(
            tx,
            context,
            'billing.plan.draft_created',
            'billing_plan',
            planId,
            'plan_archived',
            {
              slug: plan.slug,
            },
          );
          return refuse<PlanDto>(new PlanInvalidTransitionError('plan_archived'));
        }
        const versions = await tx.query<VersionRow>(
          `select id, plan_id, version, name, description, status, published_at
             from billing_plan_versions where plan_id = $1 order by version desc`,
          [planId],
        );
        if (versions.rows.some((row) => row.status === 'draft')) {
          await this.auditDenied(
            tx,
            context,
            'billing.plan.draft_created',
            'billing_plan',
            planId,
            'draft_exists',
            {
              slug: plan.slug,
            },
          );
          return refuse<PlanDto>(new PlanInvalidTransitionError('draft_exists'));
        }
        const source = versions.rows.find((row) => row.status === 'published');
        if (source === undefined) {
          await this.auditDenied(
            tx,
            context,
            'billing.plan.draft_created',
            'billing_plan',
            planId,
            'no_published_version',
            {
              slug: plan.slug,
            },
          );
          return refuse<PlanDto>(new PlanInvalidTransitionError('no_published_version'));
        }
        const nextVersion = (versions.rows[0]?.version ?? 0) + 1;
        const draftId = randomUUID();
        await this.insertVersion(tx, draftId, planId, nextVersion, source.name, source.description);
        // Copy in SQL so amounts never leave the database as anything but bigint.
        await tx.query(
          `insert into billing_plan_prices (plan_version_id, interval, currency, amount_minor)
           select $1, interval, currency, amount_minor
             from billing_plan_prices where plan_version_id = $2`,
          [draftId, source.id],
        );
        await tx.query(
          `insert into billing_plan_entitlements (plan_version_id, capability, value_json)
           select $1, capability, value_json
             from billing_plan_entitlements where plan_version_id = $2`,
          [draftId, source.id],
        );
        await this.audit.record(tx, {
          action: 'billing.plan.draft_created',
          outcome: 'success',
          actorType: 'platform_staff',
          actorId: context.userId,
          targetType: 'billing_plan_version',
          targetId: draftId,
          metadata: { planId, slug: plan.slug, version: nextVersion, copiedFrom: source.id },
        });
        return ok(await this.requirePlan(tx, planId));
      });
    } catch (error) {
      // Two staff racing to open a draft: the partial unique index is the authority.
      if (isUniqueViolation(error)) {
        throw new PlanInvalidTransitionError('draft_exists');
      }
      throw error;
    }
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private staffScope(context: PlatformContext): { userId: string; tenantId: null } {
    return { userId: context.userId, tenantId: null };
  }

  /** Runs staff work; a refusal is thrown only after the transaction (and its audit row) commits. */
  private async runStaff<T>(
    context: PlatformContext,
    work: (tx: Transaction) => Promise<Outcome<T>>,
  ): Promise<T> {
    const outcome = await runScoped(this.database, this.staffScope(context), work);
    if (!outcome.ok) {
      throw outcome.error;
    }
    return outcome.value;
  }

  private isUuid(value: unknown): value is string {
    return typeof value === 'string' && UUID_PATTERN.test(value);
  }

  private async auditDenied(
    tx: Transaction,
    context: PlatformContext,
    action: string,
    targetType: string,
    targetId: string | null,
    reason: string,
    metadata: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    await this.audit.record(tx, {
      action,
      outcome: 'denied',
      actorType: 'platform_staff',
      actorId: context.userId,
      targetType,
      targetId,
      reason,
      metadata,
    });
  }

  private async readPlan(tx: Transaction, planId: string): Promise<PlanRow | null> {
    const result = await tx.query<PlanRow>(
      `select id, slug, status from billing_plans where id = $1`,
      [planId],
    );
    return result.rows[0] ?? null;
  }

  private async findVersion(
    tx: Transaction,
    planId: string,
    versionId: string,
  ): Promise<{ plan: PlanRow; version: VersionRow } | null> {
    if (!this.isUuid(planId) || !this.isUuid(versionId)) {
      return null;
    }
    const plan = await this.readPlan(tx, planId);
    if (plan === null) {
      return null;
    }
    const result = await tx.query<VersionRow>(
      `select id, plan_id, version, name, description, status, published_at
         from billing_plan_versions where id = $1 and plan_id = $2`,
      [versionId, planId],
    );
    const version = result.rows[0];
    return version === undefined ? null : { plan, version };
  }

  private async insertVersion(
    tx: Transaction,
    versionId: string,
    planId: string,
    version: number,
    name: string,
    description: string,
  ): Promise<void> {
    const inserted = await tx.query(
      `insert into billing_plan_versions (id, plan_id, version, name, description, status)
       values ($1, $2, $3, $4, $5, 'draft')`,
      [versionId, planId, version, name, description],
    );
    assertPlanWritten(inserted.rowCount);
  }

  private async upsertPrices(
    tx: Transaction,
    versionId: string,
    prices: readonly ValidPrice[],
  ): Promise<void> {
    for (const price of prices) {
      const written = await tx.query(
        `insert into billing_plan_prices (plan_version_id, interval, currency, amount_minor)
         values ($1, $2, $3, $4::bigint)
         on conflict (plan_version_id, interval, currency)
         do update set amount_minor = excluded.amount_minor`,
        [versionId, price.interval, price.currency, price.amountMinor],
      );
      assertPlanWritten(written.rowCount);
    }
  }

  private async upsertEntitlements(
    tx: Transaction,
    versionId: string,
    entitlements: ReadonlyArray<[Capability, unknown]>,
  ): Promise<void> {
    for (const [capability, value] of entitlements) {
      const written = await tx.query(
        `insert into billing_plan_entitlements (plan_version_id, capability, value_json)
         values ($1, $2, $3::jsonb)
         on conflict (plan_version_id, capability)
         do update set value_json = excluded.value_json`,
        [versionId, capability, JSON.stringify(value)],
      );
      assertPlanWritten(written.rowCount);
    }
  }

  private async requirePlan(tx: Transaction, planId: string): Promise<PlanDto> {
    const plan = (await this.loadPlans(tx, [planId]))[0];
    if (plan === undefined) {
      throw new PlanNotFoundError();
    }
    return plan;
  }

  /**
   * Loads plans with all their versions, prices and entitlements in four queries.
   *
   * `publishedOnly` restricts the result to active plans and their published version, in SQL, so the
   * customer list does not depend on which policies the calling session happens to satisfy.
   */
  private async loadPlans(
    tx: Transaction,
    planIds: readonly string[] | null,
    publishedOnly = false,
  ): Promise<PlanDto[]> {
    const plans = await tx.query<PlanRow>(
      `select p.id, p.slug, p.status
         from billing_plans p
        where ($1::uuid[] is null or p.id = any($1::uuid[]))
          and ($2::boolean = false or (
                p.status = 'active'
                and exists (select 1 from billing_plan_versions v
                             where v.plan_id = p.id and v.status = 'published')))
        order by p.created_at desc, p.id`,
      [planIds === null ? null : [...planIds], publishedOnly],
    );
    if (plans.rows.length === 0) {
      return [];
    }
    const ids = plans.rows.map((row) => row.id);
    const versions = await tx.query<VersionRow>(
      `select id, plan_id, version, name, description, status, published_at
         from billing_plan_versions
        where plan_id = any($1::uuid[]) and ($2::boolean = false or status = 'published')
        order by version desc`,
      [ids, publishedOnly],
    );
    const versionIds = versions.rows.map((row) => row.id);
    const prices = await tx.query<PriceRow>(
      `select id, plan_version_id, interval, currency::text as currency,
              amount_minor::text as amount_minor
         from billing_plan_prices where plan_version_id = any($1::uuid[])`,
      [versionIds],
    );
    const entitlements = await tx.query<EntitlementRow>(
      `select plan_version_id, capability, value_json
         from billing_plan_entitlements where plan_version_id = any($1::uuid[])`,
      [versionIds],
    );
    return plans.rows.map((plan) => ({
      id: plan.id,
      slug: plan.slug,
      status: plan.status,
      versions: versions.rows
        .filter((version) => version.plan_id === plan.id)
        .map((version) => projectPlanVersion(version, prices.rows, entitlements.rows)),
    }));
  }
}
