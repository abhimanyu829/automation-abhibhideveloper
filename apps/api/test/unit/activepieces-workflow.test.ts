import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceContext } from '../../src/authorization/contexts';
import { ActivepiecesError } from '../../src/integrations/activepieces/activepieces.errors';
import type { ActivepiecesConfig } from '../../src/integrations/activepieces/activepieces.config';
import { ActivepiecesWorkflowService } from '../../src/integrations/activepieces/activepieces.workflow.service';
import type { WorkspaceAutomationBinding } from '../../src/tenancy/automation-binding.service';

/**
 * Stage 5.6 — the gate order in front of the workflow and run routes.
 *
 * These are unit tests with explicit fakes, labelled as such: no vendor call happens here because no
 * vendor call exists to make. What they can prove is the part that is actually security-relevant —
 * that the capability gate is consulted before anything else, that an id never influences the answer
 * before ownership is established, and that activation names the Phase 3 block rather than hiding it
 * behind a generic refusal.
 */

const context: WorkspaceContext = {
  kind: 'workspace',
  userId: '11111111-1111-4111-8111-111111111111',
  tenantId: '22222222-2222-4222-8222-222222222222',
  tenantRole: 'tenant_owner',
  workspaceId: '33333333-3333-4333-8333-333333333333',
  workspaceRole: 'workspace_admin',
  workspaceStatus: 'active',
  tenantPermissions: new Set(['tenant.read']),
  permissions: new Set(['workspace.read', 'workspace.update']),
};

function config(overrides: Partial<ActivepiecesConfig> = {}): ActivepiecesConfig {
  return {
    baseUrl: 'http://127.0.0.1:8080',
    publicEmbedUrl: null,
    expectedVersion: '0.95.0',
    sdkVersion: '0.17.0',
    embedEnabled: false,
    projectApiEnabled: false,
    workflowActivationEnabled: false,
    webhookTriggersEnabled: false,
    scheduledTriggersEnabled: false,
    apiKeySecretRef: null,
    embedSigningKeySecretRef: null,
    embedSigningKeyId: null,
    timeoutMs: 5_000,
    maxResponseBytes: 1_048_576,
    phase3IngressReady: false,
    ...overrides,
  };
}

interface Fakes {
  readonly adapter: { requireCapability: ReturnType<typeof vi.fn> };
  readonly bindings: { forWorkspace: ReturnType<typeof vi.fn> };
  readonly service: ActivepiecesWorkflowService;
}

function subject(options: {
  readonly refusal?: ActivepiecesError;
  readonly binding?: WorkspaceAutomationBinding | null;
  readonly config?: Partial<ActivepiecesConfig>;
}): Fakes {
  const adapter = {
    requireCapability: vi.fn(() => {
      if (options.refusal !== undefined) {
        throw options.refusal;
      }
      throw new Error('unreachable: a refusal is always expected on this deployment');
    }),
  };
  const bindings = { forWorkspace: vi.fn(async () => options.binding ?? null) };
  const service = new ActivepiecesWorkflowService(
    adapter as never,
    bindings as never,
    { config: config(options.config), licenceConfirmed: false } as never,
  );
  return { adapter, bindings, service };
}

function licensedBinding(): WorkspaceAutomationBinding {
  return {
    state: 'provisioned',
    provider: 'activepieces',
    externalProjectRef: 'proj_01H',
    provisioningBlocked: false,
    blockedReason: null,
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  };
}

const NOT_LICENSED = new ActivepiecesError('ACTIVEPIECES_FEATURE_NOT_LICENSED', 'no licence', {
  correlationId: 'corr-1',
});

describe('workflow gate order', () => {
  it('P5-131/P5-015 refuses before reading a binding, so no work happens while disabled', async () => {
    const { service, bindings } = subject({ refusal: NOT_LICENSED });
    await expect(service.listFlows(context, { limit: 20 })).rejects.toMatchObject({
      code: 'ACTIVEPIECES_FEATURE_NOT_LICENSED',
    });
    // The transport and the database are untouched: a disabled capability cannot cause I/O.
    expect(bindings.forWorkspace).not.toHaveBeenCalled();
  });

  it('P5-064/P5-134 reports a missing binding as a data defect, not as a licence problem', async () => {
    const adapter = { requireCapability: vi.fn() };
    const bindings = { forWorkspace: vi.fn(async () => null) };
    const service = new ActivepiecesWorkflowService(
      adapter as never,
      bindings as never,
      {
        config: config(),
        licenceConfirmed: true,
      } as never,
    );
    // The capability is available, so the next gate is reached and the missing row is what refuses.
    await expect(service.getFlow(context, 'flow_abcdefgh')).rejects.toMatchObject({
      code: 'ACTIVEPIECES_BINDING_MISMATCH',
    });
  });

  it('P5-045/P5-047 refuses an unprovisioned binding instead of falling back to a shared project', async () => {
    const adapter = { requireCapability: vi.fn() };
    const bindings = {
      forWorkspace: vi.fn(async () => ({
        state: 'provisioning_blocked',
        provider: 'activepieces',
        externalProjectRef: null,
        provisioningBlocked: true,
        blockedReason: 'licence_required',
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      })),
    };
    const service = new ActivepiecesWorkflowService(
      adapter as never,
      bindings as never,
      {
        config: config(),
        licenceConfirmed: true,
      } as never,
    );
    await expect(service.listRuns(context, null)).rejects.toMatchObject({
      code: 'ACTIVEPIECES_PROJECT_NOT_PROVISIONED',
    });
  });

  it('P5-139/P5-140/P5-141 names the activation gate instead of a generic refusal', async () => {
    const adapter = { requireCapability: vi.fn() };
    const bindings = { forWorkspace: vi.fn(async () => licensedBinding()) };
    const disabled = new ActivepiecesWorkflowService(
      adapter as never,
      bindings as never,
      {
        config: config({ workflowActivationEnabled: false }),
        licenceConfirmed: true,
      } as never,
    );
    await expect(disabled.activate(context, 'flow_abcdefgh')).rejects.toMatchObject({
      code: 'WORKFLOW_ACTIVATION_BLOCKED',
    });

    const ingressBlocked = new ActivepiecesWorkflowService(
      adapter as never,
      bindings as never,
      {
        config: config({ workflowActivationEnabled: true, phase3IngressReady: false }),
        licenceConfirmed: true,
      } as never,
    );
    // Enabled by the operator and still blocked: the Phase 3 dependency is not a switch.
    await expect(ingressBlocked.activate(context, 'flow_abcdefgh')).rejects.toMatchObject({
      code: 'PHASE3_INGRESS_NOT_READY',
    });
  });

  it('P5-137/P5-144 does not gate deactivation on Phase 3, which is about activation only', async () => {
    const adapter = { requireCapability: vi.fn() };
    const bindings = { forWorkspace: vi.fn(async () => licensedBinding()) };
    const service = new ActivepiecesWorkflowService(
      adapter as never,
      bindings as never,
      {
        config: config({ workflowActivationEnabled: false, phase3IngressReady: false }),
        licenceConfirmed: true,
      } as never,
    );
    // Deactivation is a write to vendor state, so it still requires a project — but the refusal is
    // "not implemented here", not an unrelated ingress error.
    await expect(service.deactivate(context, 'flow_abcdefgh')).rejects.toMatchObject({
      code: 'ACTIVEPIECES_CAPABILITY_UNAVAILABLE',
    });
  });

  it('P5-145 does not fabricate a vendor answer once the gates are open', async () => {
    const adapter = { requireCapability: vi.fn() };
    const bindings = { forWorkspace: vi.fn(async () => licensedBinding()) };
    const service = new ActivepiecesWorkflowService(
      adapter as never,
      bindings as never,
      {
        config: config({ projectApiEnabled: true }),
        licenceConfirmed: true,
      } as never,
    );
    // Licensed, provisioned, and still refused: the project API client does not exist, so the answer
    // is "not available on this deployment" rather than an invented empty flow list.
    await expect(service.listFlows(context, { limit: 20 })).rejects.toMatchObject({
      code: 'ACTIVEPIECES_CAPABILITY_UNAVAILABLE',
    });
  });
});
