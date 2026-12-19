import { Inject, Injectable } from '@nestjs/common';
import type {
  ActivepiecesFlowListQuery,
  ActivepiecesFlowListResponse,
  ActivepiecesFlowSummary,
  ActivepiecesRunListResponse,
  ActivepiecesRunSummary,
} from '@saas/contracts';
import type { CapabilityId } from './activepieces.capabilities';
import { ActivepiecesAdapter } from './activepieces.adapter';
import { ActivepiecesError } from './activepieces.errors';
import { getRequestId } from '../../common/logging/request-context';
import { AutomationBindingService } from '../../tenancy/automation-binding.service';
import type { WorkspaceAutomationBinding } from '../../tenancy/automation-binding.service';
import type { WorkspaceContext } from '../../authorization/contexts';
import type { ActivepiecesConfig } from './activepieces.config';
import { ACTIVEPIECES_CONFIG, type ActivepiecesResolvedConfig } from './activepieces.tokens';

/**
 * Workflow and run operations, and the gates that stand in front of them.
 *
 * Every method here is a refusal on this deployment, and that is the honest behaviour: the vendor
 * operations behind them require a licence and a provisioned project, neither of which exists. What
 * this service exists to guarantee is the *order* of the refusals, because the order is the security
 * property:
 *
 *   capability gate → binding ownership → provisioning → vendor call
 *
 * A route that checked the vendor first and authorization second would let an unlicensed deployment
 * behave differently for a real id and a fabricated one, which is an enumeration oracle. Here an
 * unknown flow id and a real one get the same answer, because the answer never depended on the id.
 *
 * The vendor call itself is deliberately absent rather than stubbed: no platform-API client exists,
 * no project API key is configured, and writing a call against an endpoint this edition does not
 * serve would be a lie with a type signature.
 */
@Injectable()
export class ActivepiecesWorkflowService {
  private readonly config: ActivepiecesConfig;

  constructor(
    @Inject(ActivepiecesAdapter) private readonly adapter: ActivepiecesAdapter,
    @Inject(AutomationBindingService) private readonly bindings: AutomationBindingService,
    @Inject(ACTIVEPIECES_CONFIG) resolved: ActivepiecesResolvedConfig,
  ) {
    this.config = resolved.config;
  }

  /** Flows in the workspace's project, bounded by the query's limit. */
  async listFlows(
    context: WorkspaceContext,
    query: ActivepiecesFlowListQuery,
  ): Promise<ActivepiecesFlowListResponse> {
    await this.requireProject(context, 'flows_list');
    // Reached only on a licensed, provisioned deployment. Until a reviewed change adds the project
    // API client, saying so is the only truthful answer.
    throw this.operationNotImplemented('flow listing', { limit: query.limit });
  }

  /** One flow's metadata, addressed by an opaque vendor id. */
  async getFlow(context: WorkspaceContext, flowId: string): Promise<ActivepiecesFlowSummary> {
    await this.requireProject(context, 'flow_metadata');
    throw this.operationNotImplemented('flow metadata', { flowId });
  }

  /** Runs for the workspace's project, optionally narrowed to one flow. */
  async listRuns(
    context: WorkspaceContext,
    flowId: string | null,
  ): Promise<ActivepiecesRunListResponse> {
    await this.requireProject(context, 'run_history');
    throw this.operationNotImplemented('run history', flowId === null ? {} : { flowId });
  }

  /** One run's status and timing. Step payloads are not part of this contract. */
  async getRun(context: WorkspaceContext, runId: string): Promise<ActivepiecesRunSummary> {
    await this.requireProject(context, 'run_history');
    throw this.operationNotImplemented('run detail', { runId });
  }

  /**
   * Activation, which is blocked twice over.
   *
   * The licence gate comes first because on this deployment nothing about Activepieces works at all;
   * reporting a Phase 3 ingress problem would imply that everything else is ready. The Phase 3 check
   * is still performed, immediately after, so that on a licensed deployment the answer names the
   * *actual* remaining blocker instead of "capability unavailable" (`P5-139`, `P5-152`).
   */
  async activate(context: WorkspaceContext, flowId: string): Promise<never> {
    await this.requireProject(context, 'activation');
    if (!this.config.workflowActivationEnabled) {
      throw new ActivepiecesError(
        'WORKFLOW_ACTIVATION_BLOCKED',
        'workflow activation is disabled for this deployment',
        { correlationId: getRequestId() ?? null, detail: 'activation_disabled' },
      );
    }
    if (!this.config.phase3IngressReady) {
      throw new ActivepiecesError(
        'PHASE3_INGRESS_NOT_READY',
        'workflow activation requires a verified public ingress',
        { correlationId: getRequestId() ?? null, detail: 'phase3_gate_e_open' },
      );
    }
    throw this.operationNotImplemented('workflow activation', { flowId });
  }

  /**
   * Deactivation is not an activation and is not gated by Phase 3.
   *
   * It still needs a licence and a project: it is a write to the vendor's flow state. It is not
   * implemented for the same reason activation is not.
   */
  async deactivate(context: WorkspaceContext, flowId: string): Promise<never> {
    await this.requireProject(context, 'flow_authoring');
    throw this.operationNotImplemented('workflow deactivation', { flowId });
  }

  /**
   * The gate sequence every method above shares.
   *
   * Returns the binding only when the caller's workspace really has a project, so no method can
   * accidentally proceed on a state name. A missing binding and an unprovisioned binding are
   * different refusals: one is a data defect, the other is the deployment's design.
   */
  private async requireProject(
    context: WorkspaceContext,
    capability: CapabilityId,
  ): Promise<WorkspaceAutomationBinding> {
    const correlationId = getRequestId() ?? null;
    this.adapter.requireCapability(capability, correlationId);

    const binding = await this.bindings.forWorkspace(
      { userId: context.userId, tenantId: context.tenantId },
      context.workspaceId,
    );
    if (binding === null) {
      throw new ActivepiecesError(
        'ACTIVEPIECES_BINDING_MISMATCH',
        'this workspace has no automation binding',
        {
          correlationId,
          detail: 'binding_missing',
        },
      );
    }
    if (!AutomationBindingService.isProvisioned(binding)) {
      throw new ActivepiecesError(
        'ACTIVEPIECES_PROJECT_NOT_PROVISIONED',
        'this workspace has no automation project yet',
        { correlationId, detail: binding.blockedReason ?? binding.state },
      );
    }
    return binding;
  }

  private operationNotImplemented(
    operation: string,
    detail: Record<string, unknown>,
  ): ActivepiecesError {
    // `detail` is a scalar-shaped record of ids and limits only: it reaches the structured log, not
    // the response, so it may name a resource but never a payload.
    return new ActivepiecesError(
      'ACTIVEPIECES_CAPABILITY_UNAVAILABLE',
      `${operation} is not available on this deployment`,
      { correlationId: getRequestId() ?? null, detail: JSON.stringify(detail) },
    );
  }
}
