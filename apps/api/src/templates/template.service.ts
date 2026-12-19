import { randomUUID } from 'node:crypto';
import { ConflictException, Inject, Injectable } from '@nestjs/common';
import type {
  AdminTemplateDetail,
  AdminTemplateListQuery,
  AdminTemplateListResponse,
  AdminTemplateSummary,
  AdminTemplateVersionListResponse,
  ApiErrorCode,
  CreateTemplateRequest,
  MarketplaceTemplateDetail,
  MarketplaceTemplateListQuery,
  MarketplaceTemplateListResponse,
  MarketplaceTemplateSummary,
  MarketplaceTemplateVersion,
  PublishTemplateRequest,
  TemplatePackageUploadResponse,
  TemplatePricing,
  TemplateStatus,
  TemplateValidationFinding,
  TemplateValidationStatus,
  TemplateVersionSummary,
  TemplateWorkflowFormatStatus,
  UpdateTemplateRequest,
} from '@saas/contracts';
import { AuditService } from '../audit/audit.service';
import type { PlatformContext } from '../authorization/contexts';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/parse-env';
import { DatabaseService } from '../database/database.service';
import type { Transaction } from '../database/transaction';
import { isUniqueViolation, runScoped } from '../tenancy/scoped-transaction';
import { assertTemplateWritten } from './template.errors';
import { TemplateDeploymentService } from './template-deployment.service';
import { TemplateStorageService } from './template-storage.service';
import { validateTemplatePackage } from './template-package-validator';
import {
  TemplateNotFoundError,
  TemplateNotPublishedError,
  TemplatePackageInvalidError,
  TemplatePackageTooLargeError,
  TemplateVersionImmutableError,
  TemplateVersionNotFoundError,
} from './template.errors';

/**
 * The template marketplace.
 *
 * Shape of the thing, because it is easy to lose:
 *
 *  - The catalogue is **global**. A template is not owned by a tenant, so no operation here invents a
 *    tenant id; every transaction runs with `tenantId: null` (the supported non-tenant scope) and the
 *    row policies decide who may see what.
 *  - Platform staff write; customers read published rows. The database enforces both — see migration
 *    0010. The service adds the permission checks the guard cannot express (state transitions).
 *  - A version is **immutable**. There is no update or delete path for one, in this service or in the
 *    schema, and re-uploading a version string is refused with `TEMPLATE_VERSION_IMMUTABLE` rather
 *    than quietly replaced.
 *  - Nothing deploys. `TemplateDeploymentService` answers why, from the live capability registry.
 *
 * Every mutation writes an audit event in the same transaction as the change, so an audit trail that
 * is missing an entry means the change did not happen either.
 */

/** The two audiences, because the same row has two different safe shapes. */
type Audience = 'staff' | 'customer';

interface TemplateRow {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly summary: string;
  readonly description: string;
  readonly category: string;
  readonly tags: unknown;
  readonly status: TemplateStatus;
  readonly published_version_id: string | null;
  readonly pricing_type: string;
  readonly pricing_amount: string | null;
  readonly pricing_currency: string | null;
  readonly pricing_note: string | null;
  readonly created_at: Date;
  readonly updated_at: Date;
  readonly published_at: Date | null;
  readonly archived_at: Date | null;
  readonly published_version: string | null;
  readonly latest_version: string | null;
}

interface VersionRow {
  readonly id: string;
  readonly template_id: string;
  readonly version: string;
  readonly package_schema_version: number;
  readonly activepieces_min_version: string;
  readonly activepieces_max_version: string | null;
  readonly required_pieces: unknown;
  readonly setup_instructions: unknown;
  readonly storage_object_key: string;
  readonly sha256_checksum: string;
  readonly compressed_size_bytes: string | number;
  readonly validation_status: TemplateValidationStatus;
  readonly validation_summary: unknown;
  readonly workflow_format_status: TemplateWorkflowFormatStatus;
  readonly created_at: Date;
}

const TEMPLATE_COLUMNS = `
  t.id, t.slug, t.name, t.summary, t.description, t.category, t.tags, t.status,
  t.published_version_id, t.pricing_type, t.pricing_amount, t.pricing_currency, t.pricing_note,
  t.created_at, t.updated_at, t.published_at, t.archived_at,
  pv.version as published_version,
  lv.version as latest_version
`;

const TEMPLATE_FROM = `
  from automation_templates t
  left join automation_template_versions pv on pv.id = t.published_version_id
  left join lateral (
    select v.version
    from automation_template_versions v
    where v.template_id = t.id
    order by v.created_at desc, v.version desc
    limit 1
  ) lv on true
`;

const VERSION_COLUMNS = `
  v.id, v.template_id, v.version, v.package_schema_version, v.activepieces_min_version,
  v.activepieces_max_version, v.required_pieces, v.setup_instructions, v.storage_object_key,
  v.sha256_checksum, v.compressed_size_bytes, v.validation_status, v.validation_summary,
  v.workflow_format_status, v.created_at
`;

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((entry): entry is string => typeof entry === 'string');
}

function decimalToNumber(value: string | null): number | null {
  if (value === null) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function pricingOf(row: TemplateRow): TemplatePricing {
  return {
    type: (row.pricing_type as TemplatePricing['type']) ?? 'free',
    amount: decimalToNumber(row.pricing_amount),
    currency: row.pricing_currency,
    note: row.pricing_note,
  };
}

function versionSummaryOf(row: VersionRow): TemplateVersionSummary {
  return {
    id: row.id,
    version: row.version,
    packageSchemaVersion: row.package_schema_version,
    activepiecesMinVersion: row.activepieces_min_version,
    activepiecesMaxVersion: row.activepieces_max_version,
    requiredPieces: stringArray(row.required_pieces),
    setupInstructions: stringArray(row.setup_instructions),
    storageObjectKey: row.storage_object_key,
    sha256Checksum: row.sha256_checksum,
    compressedSizeBytes: Number(row.compressed_size_bytes),
    validationStatus: row.validation_status,
    workflowFormatStatus: row.workflow_format_status,
    createdAt: row.created_at.toISOString(),
  };
}

/**
 * Escapes the LIKE metacharacters in a search term.
 *
 * Without this, a customer typing `%` searches for everything — harmless here but the kind of
 * accidental wildcard that later becomes a way to enumerate a catalogue by timing.
 */
function likePattern(term: string): string {
  const escaped = term.replace(/[\\%_]/gu, (character) => `\\${character}`);
  return `%${escaped}%`;
}

function invalidTransition(from: TemplateStatus, attempt: string): ConflictException {
  const code: ApiErrorCode = 'INVALID_STATUS_TRANSITION';
  return new ConflictException({
    code,
    message: `A template in status "${from}" cannot ${attempt}`,
    reason: `invalid_status_transition:${attempt}`,
    details: [{ path: 'status', message: `${from}_cannot_${attempt}` }],
  });
}

function slugTaken(): ConflictException {
  return new ConflictException({
    code: 'CONFLICT',
    message: 'That slug is already in use by another template',
    reason: 'slug_taken',
    details: [{ path: 'slug', message: 'slug_taken' }],
  });
}

@Injectable()
export class TemplateService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(TemplateStorageService) private readonly storage: TemplateStorageService,
    @Inject(TemplateDeploymentService) private readonly deployment: TemplateDeploymentService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  // ── staff reads ────────────────────────────────────────────────────────────

  async listTemplates(
    context: PlatformContext,
    query: AdminTemplateListQuery,
  ): Promise<AdminTemplateListResponse> {
    return runScoped(this.database, { userId: context.userId, tenantId: null }, async (tx) => {
      const filters: string[] = [];
      const params: unknown[] = [];
      if (query.status !== undefined) {
        params.push(query.status);
        filters.push(`t.status = $${params.length}`);
      }
      if (query.query !== undefined && query.query.trim() !== '') {
        params.push(likePattern(query.query.trim()));
        filters.push(
          `(t.name ilike $${params.length} or t.summary ilike $${params.length} or t.slug ilike $${params.length})`,
        );
      }
      const where = filters.length === 0 ? '' : `where ${filters.join(' and ')}`;
      const total = await tx.query<{ total: string }>(
        `select count(*)::text as total from automation_templates t ${where}`,
        params,
      );
      const offset = (query.page - 1) * query.pageSize;
      const rows = await tx.query<TemplateRow>(
        `select ${TEMPLATE_COLUMNS} ${TEMPLATE_FROM} ${where}
         order by t.updated_at desc, t.id
         limit $${params.length + 1} offset $${params.length + 2}`,
        [...params, query.pageSize, offset],
      );
      return {
        templates: rows.rows.map((row) => this.toAdminSummary(row)),
        page: query.page,
        pageSize: query.pageSize,
        total: Number(total.rows[0]?.total ?? '0'),
      };
    });
  }

  async getAdminTemplate(
    context: PlatformContext,
    templateId: string,
  ): Promise<AdminTemplateDetail> {
    return runScoped(this.database, { userId: context.userId, tenantId: null }, async (tx) => {
      const row = await this.requireTemplateRow(tx, 'id', templateId, 'staff');
      const versions = await tx.query<VersionRow>(
        `select ${VERSION_COLUMNS} from automation_template_versions v
         where v.template_id = $1 order by v.created_at desc, v.version desc`,
        [templateId],
      );
      return {
        ...this.toAdminSummary(row),
        description: row.description,
        pricing: pricingOf(row),
        versions: versions.rows.map(versionSummaryOf),
      };
    });
  }

  async listVersions(
    context: PlatformContext,
    templateId: string,
  ): Promise<AdminTemplateVersionListResponse> {
    return runScoped(this.database, { userId: context.userId, tenantId: null }, async (tx) => {
      await this.requireTemplateRow(tx, 'id', templateId, 'staff');
      const versions = await tx.query<VersionRow>(
        `select ${VERSION_COLUMNS} from automation_template_versions v
         where v.template_id = $1 order by v.created_at desc, v.version desc`,
        [templateId],
      );
      return { versions: versions.rows.map(versionSummaryOf) };
    });
  }

  // ── staff lifecycle ────────────────────────────────────────────────────────

  async createTemplate(
    context: PlatformContext,
    input: CreateTemplateRequest,
  ): Promise<AdminTemplateDetail> {
    const id = randomUUID();
    return runScoped(this.database, { userId: context.userId, tenantId: null }, async (tx) => {
      try {
        const inserted = await tx.query(
          `insert into automation_templates (
             id, slug, name, summary, description, category, tags, status,
             pricing_type, pricing_amount, pricing_currency, pricing_note, created_by_staff_id
           ) values ($1, $2, $3, $4, $5, $6, $7::jsonb, 'draft', $8, $9, $10, $11, $12)`,
          [
            id,
            input.slug,
            input.name,
            input.summary,
            input.description,
            input.category,
            JSON.stringify(input.tags),
            input.pricing.type,
            input.pricing.amount ?? null,
            input.pricing.currency ?? null,
            input.pricing.note ?? null,
            context.userId,
          ],
        );
        assertTemplateWritten(inserted.rowCount);
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw slugTaken();
        }
        throw error;
      }

      await this.audit.record(tx, {
        action: 'template.created',
        outcome: 'success',
        actorType: 'platform_staff',
        actorId: context.userId,
        targetType: 'automation_template',
        targetId: id,
        metadata: { slug: input.slug, category: input.category },
      });

      const row = await this.requireTemplateRow(tx, 'id', id, 'staff');
      return {
        ...this.toAdminSummary(row),
        description: row.description,
        pricing: pricingOf(row),
        versions: [],
      };
    });
  }

  async updateDraft(
    context: PlatformContext,
    templateId: string,
    input: UpdateTemplateRequest,
  ): Promise<AdminTemplateDetail> {
    return runScoped(this.database, { userId: context.userId, tenantId: null }, async (tx) => {
      const row = await this.requireTemplateRow(tx, 'id', templateId, 'staff');
      if (row.status !== 'draft' && row.status !== 'in_review') {
        // Editing published metadata would change what customers read without a new version, which is
        // the one thing immutability is for. Archiving and publishing are the supported moves.
        throw invalidTransition(row.status, 'edit metadata');
      }

      const assignments: string[] = [];
      const params: unknown[] = [];
      const set = (column: string, value: unknown): void => {
        params.push(value);
        assignments.push(`${column} = $${params.length}`);
      };
      if (input.name !== undefined) set('name', input.name);
      if (input.summary !== undefined) set('summary', input.summary);
      if (input.description !== undefined) set('description', input.description);
      if (input.category !== undefined) set('category', input.category);
      if (input.tags !== undefined) set('tags', JSON.stringify(input.tags));
      if (input.pricing !== undefined) {
        set('pricing_type', input.pricing.type);
        set('pricing_amount', input.pricing.amount ?? null);
        set('pricing_currency', input.pricing.currency ?? null);
        set('pricing_note', input.pricing.note ?? null);
      }
      params.push(templateId);
      const updated = await tx.query(
        `update automation_templates
         set ${assignments.join(', ')}, updated_at = now()
         where id = $${params.length}`,
        params,
      );
      assertTemplateWritten(updated.rowCount);

      await this.audit.record(tx, {
        action: 'template.draft.updated',
        outcome: 'success',
        actorType: 'platform_staff',
        actorId: context.userId,
        targetType: 'automation_template',
        targetId: templateId,
        // Field names only: a description can carry customer-facing prose, and the audit log is not
        // where that belongs.
        metadata: { fields: Object.keys(input).join(',') },
      });

      const refreshed = await this.requireTemplateRow(tx, 'id', templateId, 'staff');
      const versions = await tx.query<VersionRow>(
        `select ${VERSION_COLUMNS} from automation_template_versions v
         where v.template_id = $1 order by v.created_at desc, v.version desc`,
        [templateId],
      );
      return {
        ...this.toAdminSummary(refreshed),
        description: refreshed.description,
        pricing: pricingOf(refreshed),
        versions: versions.rows.map(versionSummaryOf),
      };
    });
  }

  /**
   * Stores a new immutable version.
   *
   * Order matters and is deliberate: validate, then refuse if the version string already exists, then
   * write the object, then the row. An invalid package leaves no row and no object (the brief's
   * "validation fails" outcome), and a failed insert removes the object it just wrote so the bucket
   * cannot accumulate packages no row refers to.
   */
  async addVersion(
    context: PlatformContext,
    templateId: string,
    packageBytes: Buffer,
  ): Promise<TemplatePackageUploadResponse> {
    const limit = Math.min(
      this.config.templates.maxPackageBytes,
      this.config.storage.maxObjectBytes,
    );
    if (packageBytes.byteLength > limit) {
      throw new TemplatePackageTooLargeError(limit);
    }

    const template = await runScoped(
      this.database,
      { userId: context.userId, tenantId: null },
      (tx) => this.requireTemplateRow(tx, 'id', templateId, 'staff'),
    );
    if (template.status === 'archived') {
      throw invalidTransition(template.status, 'receive a new version');
    }

    const validation = validateTemplatePackage({
      buffer: packageBytes,
      expectedSlug: template.slug,
      limits: {
        maxPackageBytes: limit,
        maxUncompressedBytes: this.config.templates.maxUncompressedBytes,
        maxEntries: this.config.templates.maxEntries,
      },
    });

    if (validation.manifest === null || !validation.publishable) {
      // The refusal is audited, because a rejected upload is an event an operator investigating a
      // failed publication will look for. The findings in the audit are codes and paths only.
      await this.audit.recordDetached({
        action: 'template.version.rejected',
        outcome: 'denied',
        actorType: 'platform_staff',
        actorId: context.userId,
        targetType: 'automation_template',
        targetId: templateId,
        reason:
          validation.findings.find((finding) => finding.severity === 'error')?.code ??
          'package_invalid',
        metadata: {
          findings: validation.findings
            .filter((finding) => finding.severity === 'error')
            .map((finding) => finding.code)
            .slice(0, 10)
            .join(','),
          bytes: validation.compressedSizeBytes,
        },
      });
      throw new TemplatePackageInvalidError([...validation.findings]);
    }

    const manifest = validation.manifest;
    const versionId = randomUUID();
    const key = this.storage.keyFor(templateId, versionId);

    // Store first, then insert: the object key contains the fresh version id, so it cannot collide
    // with an existing version's object even if this request loses a race.
    const stored = await this.storage.store(templateId, versionId, packageBytes);

    try {
      await runScoped(this.database, { userId: context.userId, tenantId: null }, async (tx) => {
        const existing = await tx.query<{ id: string }>(
          `select id from automation_template_versions where template_id = $1 and version = $2`,
          [templateId, manifest.version],
        );
        if ((existing.rowCount ?? 0) > 0) {
          throw new TemplateVersionImmutableError(manifest.version);
        }
        try {
          const inserted = await tx.query(
            `insert into automation_template_versions (
               id, template_id, version, package_schema_version, activepieces_min_version,
               activepieces_max_version, required_pieces, setup_instructions, storage_object_key,
               sha256_checksum, compressed_size_bytes, validation_status, validation_summary,
               workflow_format_status, created_by_staff_id
             ) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11, $12, $13::jsonb, $14, $15)`,
            [
              versionId,
              templateId,
              manifest.version,
              manifest.packageSchemaVersion,
              manifest.activepieces.minVersion,
              manifest.activepieces.maxVersion ?? null,
              JSON.stringify(manifest.activepieces.requiredPieces),
              JSON.stringify(manifest.setupInstructions),
              stored.key,
              stored.sha256,
              stored.bytes,
              validation.status,
              JSON.stringify(validation.findings),
              validation.workflowFormatStatus,
              context.userId,
            ],
          );
          assertTemplateWritten(inserted.rowCount);
        } catch (error) {
          if (isUniqueViolation(error)) {
            throw new TemplateVersionImmutableError(manifest.version);
          }
          throw error;
        }

        const touched = await tx.query(
          `update automation_templates set updated_at = now() where id = $1`,
          [templateId],
        );
        assertTemplateWritten(touched.rowCount);

        await this.audit.record(tx, {
          action: 'template.version.uploaded',
          outcome: 'success',
          actorType: 'platform_staff',
          actorId: context.userId,
          targetType: 'automation_template_version',
          targetId: versionId,
          metadata: {
            templateId,
            version: manifest.version,
            sha256: stored.sha256,
            bytes: stored.bytes,
            validationStatus: validation.status,
            workflowFormatStatus: validation.workflowFormatStatus,
          },
        });
      });
    } catch (error) {
      // No row refers to the object now, so it must not stay in the bucket.
      await this.storage.deleteQuietly(key);
      throw error;
    }

    const version = await runScoped(
      this.database,
      { userId: context.userId, tenantId: null },
      async (tx) => {
        const row = await tx.query<VersionRow>(
          `select ${VERSION_COLUMNS} from automation_template_versions v where v.id = $1`,
          [versionId],
        );
        const found = row.rows[0];
        if (found === undefined) {
          throw new TemplateVersionNotFoundError();
        }
        return versionSummaryOf(found);
      },
    );

    return {
      version,
      findings: [...validation.findings],
      publishable: validation.publishable,
    };
  }

  async submitForReview(
    context: PlatformContext,
    templateId: string,
  ): Promise<AdminTemplateSummary> {
    return runScoped(this.database, { userId: context.userId, tenantId: null }, async (tx) => {
      const row = await this.requireTemplateRow(tx, 'id', templateId, 'staff');
      if (row.status === 'in_review') {
        // Idempotent on purpose: a double-click is not an error the administrator needs to read.
        return this.toAdminSummary(row);
      }
      if (row.status !== 'draft') {
        throw invalidTransition(row.status, 'be submitted for review');
      }
      const updated = await tx.query(
        `update automation_templates set status = 'in_review', updated_at = now() where id = $1`,
        [templateId],
      );
      assertTemplateWritten(updated.rowCount);
      await this.audit.record(tx, {
        action: 'template.submitted',
        outcome: 'success',
        actorType: 'platform_staff',
        actorId: context.userId,
        targetType: 'automation_template',
        targetId: templateId,
        metadata: { version: row.latest_version },
      });
      return this.toAdminSummary(await this.requireTemplateRow(tx, 'id', templateId, 'staff'));
    });
  }

  /**
   * Publishes a chosen version.
   *
   * One statement sets status, the published pointer, and the timestamp, so a publish is atomic: there
   * is no window in which the row says "published" but points at nothing (the composite foreign key
   * and the completeness check make that state unrepresentable anyway).
   */
  async publish(
    context: PlatformContext,
    templateId: string,
    input: PublishTemplateRequest,
  ): Promise<AdminTemplateDetail> {
    return runScoped(this.database, { userId: context.userId, tenantId: null }, async (tx) => {
      const row = await this.requireTemplateRow(tx, 'id', templateId, 'staff');
      if (row.status === 'archived') {
        throw invalidTransition(row.status, 'be published');
      }
      const version = await tx.query<{
        id: string;
        version: string;
        validation_status: TemplateValidationStatus;
      }>(
        `select id, version, validation_status from automation_template_versions
         where id = $1 and template_id = $2`,
        [input.versionId, templateId],
      );
      const chosen = version.rows[0];
      if (chosen === undefined) {
        throw new TemplateVersionNotFoundError();
      }
      if (chosen.validation_status === 'invalid') {
        // Defensive: an invalid package is never stored, so this can only fire if a row was tampered
        // with. It is cheaper to keep the rule here than to trust the invariant.
        throw new TemplatePackageInvalidError([
          {
            code: 'version_not_publishable',
            severity: 'error',
            path: 'version',
            message: 'This version did not pass validation',
          },
        ]);
      }

      const updated = await tx.query(
        `update automation_templates
         set status = 'published', published_version_id = $2, published_at = now(),
             archived_at = null, updated_at = now()
         where id = $1`,
        [templateId, input.versionId],
      );
      assertTemplateWritten(updated.rowCount);

      await this.audit.record(tx, {
        action: 'template.published',
        outcome: 'success',
        actorType: 'platform_staff',
        actorId: context.userId,
        targetType: 'automation_template',
        targetId: templateId,
        metadata: { version: chosen.version, versionId: chosen.id, slug: row.slug },
      });

      const refreshed = await this.requireTemplateRow(tx, 'id', templateId, 'staff');
      const versions = await tx.query<VersionRow>(
        `select ${VERSION_COLUMNS} from automation_template_versions v
         where v.template_id = $1 order by v.created_at desc, v.version desc`,
        [templateId],
      );
      return {
        ...this.toAdminSummary(refreshed),
        description: refreshed.description,
        pricing: pricingOf(refreshed),
        versions: versions.rows.map(versionSummaryOf),
      };
    });
  }

  async unpublish(context: PlatformContext, templateId: string): Promise<AdminTemplateSummary> {
    return runScoped(this.database, { userId: context.userId, tenantId: null }, async (tx) => {
      const row = await this.requireTemplateRow(tx, 'id', templateId, 'staff');
      if (row.status !== 'published') {
        throw invalidTransition(row.status, 'be unpublished');
      }
      // The published pointer and timestamp stay as history; the customer surface reads `status`, so
      // the entry disappears from the marketplace while the record of what was published survives.
      const updated = await tx.query(
        `update automation_templates set status = 'in_review', updated_at = now() where id = $1`,
        [templateId],
      );
      assertTemplateWritten(updated.rowCount);
      await this.audit.record(tx, {
        action: 'template.unpublished',
        outcome: 'success',
        actorType: 'platform_staff',
        actorId: context.userId,
        targetType: 'automation_template',
        targetId: templateId,
        metadata: { version: row.published_version, slug: row.slug },
      });
      return this.toAdminSummary(await this.requireTemplateRow(tx, 'id', templateId, 'staff'));
    });
  }

  async archive(context: PlatformContext, templateId: string): Promise<AdminTemplateSummary> {
    return runScoped(this.database, { userId: context.userId, tenantId: null }, async (tx) => {
      const row = await this.requireTemplateRow(tx, 'id', templateId, 'staff');
      if (row.status === 'archived') {
        return this.toAdminSummary(row);
      }
      const updated = await tx.query(
        `update automation_templates
         set status = 'archived', archived_at = now(), updated_at = now()
         where id = $1`,
        [templateId],
      );
      assertTemplateWritten(updated.rowCount);
      await this.audit.record(tx, {
        action: 'template.archived',
        outcome: 'success',
        actorType: 'platform_staff',
        actorId: context.userId,
        targetType: 'automation_template',
        targetId: templateId,
        metadata: { slug: row.slug, versions: row.latest_version },
      });
      return this.toAdminSummary(await this.requireTemplateRow(tx, 'id', templateId, 'staff'));
    });
  }

  // ── customer reads ────────────────────────────────────────────────────────

  async listPublished(
    userId: string,
    query: MarketplaceTemplateListQuery,
  ): Promise<MarketplaceTemplateListResponse> {
    const deployment = this.deployment.preflight();
    return runScoped(this.database, { userId, tenantId: null }, async (tx) => {
      const filters: string[] = [`t.status = 'published'`];
      const params: unknown[] = [];
      if (query.category !== undefined) {
        params.push(query.category);
        filters.push(`t.category = $${params.length}`);
      }
      if (query.tag !== undefined) {
        params.push(query.tag);
        filters.push(`t.tags ? $${params.length}`);
      }
      if (query.query !== undefined && query.query.trim() !== '') {
        params.push(likePattern(query.query.trim()));
        const position = `$${params.length}`;
        filters.push(
          `(t.name ilike ${position} or t.summary ilike ${position} or t.slug ilike ${position}
            or exists (select 1 from jsonb_array_elements_text(t.tags) as tag where tag ilike ${position}))`,
        );
      }
      const where = `where ${filters.join(' and ')}`;
      const total = await tx.query<{ total: string }>(
        `select count(*)::text as total from automation_templates t ${where}`,
        params,
      );
      const order = query.sort === 'name' ? 't.name asc, t.id' : 't.published_at desc, t.id';
      const offset = (query.page - 1) * query.pageSize;
      const rows = await tx.query<TemplateRow>(
        `select ${TEMPLATE_COLUMNS} ${TEMPLATE_FROM}
         ${where}
         and pv.id is not null
         order by ${order}
         limit $${params.length + 1} offset $${params.length + 2}`,
        [...params, query.pageSize, offset],
      );
      return {
        templates: rows.rows.map((row) => this.toMarketplaceSummary(row, deployment.ready)),
        page: query.page,
        pageSize: query.pageSize,
        total: Number(total.rows[0]?.total ?? '0'),
      };
    });
  }

  async getPublishedDetail(
    userId: string,
    slug: string,
    audience: Audience,
  ): Promise<MarketplaceTemplateDetail> {
    const deployment = this.deployment.preflight();
    return runScoped(this.database, { userId, tenantId: null }, async (tx) => {
      const row = await this.requireTemplateRow(tx, 'slug', slug, audience);
      if (row.published_version_id === null) {
        throw audience === 'staff' ? new TemplateNotPublishedError() : new TemplateNotFoundError();
      }
      const version = await tx.query<VersionRow>(
        `select ${VERSION_COLUMNS} from automation_template_versions v where v.id = $1`,
        [row.published_version_id],
      );
      const published = version.rows[0];
      if (published === undefined) {
        throw new TemplateNotFoundError();
      }
      return {
        ...this.toMarketplaceSummary(row, deployment.ready),
        description: row.description,
        activepiecesMinVersion: published.activepieces_min_version,
        activepiecesMaxVersion: published.activepieces_max_version,
        requiredPieces: stringArray(published.required_pieces),
        setupInstructions: stringArray(published.setup_instructions),
        deployment,
      };
    });
  }

  async getPublishedVersion(
    userId: string,
    slug: string,
    version: string,
    audience: Audience,
  ): Promise<MarketplaceTemplateVersion> {
    return runScoped(this.database, { userId, tenantId: null }, async (tx) => {
      const row = await this.requireTemplateRow(tx, 'slug', slug, audience);
      const versions = await tx.query<VersionRow>(
        `select ${VERSION_COLUMNS} from automation_template_versions v
         where v.template_id = $1 and v.version = $2`,
        [row.id, version],
      );
      const found = versions.rows[0];
      // A customer may only reach the version that is published right now; an older, superseded
      // version is staff history. The row policies make the same statement at the database level, so
      // this check is the readable one and the policy is the one that cannot be bypassed.
      if (
        found === undefined ||
        row.published_version_id !== found.id ||
        row.status !== 'published'
      ) {
        throw audience === 'staff' && found !== undefined
          ? new TemplateNotPublishedError()
          : new TemplateVersionNotFoundError();
      }
      return {
        slug: row.slug,
        version: found.version,
        activepiecesMinVersion: found.activepieces_min_version,
        activepiecesMaxVersion: found.activepieces_max_version,
        requiredPieces: stringArray(found.required_pieces),
        setupInstructions: stringArray(found.setup_instructions),
        publishedAt: (row.published_at ?? row.updated_at).toISOString(),
      };
    });
  }

  /** The deployment answer for a customer, independent of any particular template. */
  preflight(): ReturnType<TemplateDeploymentService['preflight']> {
    return this.deployment.preflight();
  }

  // ── mapping and loading ───────────────────────────────────────────────────

  private toAdminSummary(row: TemplateRow): AdminTemplateSummary {
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      summary: row.summary,
      category: row.category,
      tags: stringArray(row.tags),
      status: row.status,
      publishedVersion: row.published_version,
      latestVersion: row.latest_version,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      publishedAt: row.published_at === null ? null : row.published_at.toISOString(),
    };
  }

  /**
   * The customer projection.
   *
   * A new object, built field by field, so a column added to the table cannot arrive in a customer
   * response by inheritance. The storage key, the validation summary, and the staff actor are simply
   * not mentioned — which is why `marketplaceTemplateSummarySchema` is `.strict()`.
   */
  private toMarketplaceSummary(
    row: TemplateRow,
    deploymentReady: boolean,
  ): MarketplaceTemplateSummary {
    if (row.published_version === null || row.published_at === null) {
      throw new TemplateNotFoundError();
    }
    return {
      slug: row.slug,
      name: row.name,
      summary: row.summary,
      category: row.category,
      tags: stringArray(row.tags),
      version: row.published_version,
      pricing: pricingOf(row),
      publishedAt: row.published_at.toISOString(),
      deploymentReady,
    };
  }

  private async requireTemplateRow(
    tx: Transaction,
    column: 'id' | 'slug',
    value: string,
    audience: Audience,
  ): Promise<TemplateRow> {
    const rows = await tx.query<TemplateRow>(
      `select ${TEMPLATE_COLUMNS} ${TEMPLATE_FROM} where t.${column} = $1 limit 1`,
      [value],
    );
    const row = rows.rows[0];
    if (row === undefined) {
      // The row policies already hide another audience's rows; reaching here means the row does not
      // exist for this caller, and the answer is the same whether it never existed or is invisible.
      throw new TemplateNotFoundError();
    }
    if (audience === 'customer' && row.status !== 'published') {
      // The policy should have hidden this row. If it did not, the service still refuses — the
      // database rule is the enforcement, and this is the assertion that it held.
      throw new TemplateNotFoundError();
    }
    return row;
  }
}

export type { TemplateValidationFinding };
