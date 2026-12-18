import type { TemplateDeploymentPreflightResponse } from '@saas/contracts';
import { Panel } from '@/components/panel';
import { StateBox } from '@/components/state-view';

/**
 * The honest deployment answer.
 *
 * The only two states this component can render are "ready" and "not available, because …". There is
 * no third state and no disabled-looking button that implies a deployment is queued: while the
 * capabilities are blocked, nothing has been installed and nothing is waiting to be.
 */

const LABELS: Readonly<Record<string, string>> = {
  LICENCE: 'Activepieces commercial embedding licence',
  PROJECT_PROVISIONING: 'Activepieces project provisioning',
  WORKFLOW_IMPORT: 'Workflow package import',
  ACTIVATION_INGRESS: 'Workflow activation and public ingress',
};

export function deploymentLabel(code: string): string {
  return LABELS[code] ?? code;
}

export function DeploymentPanel({
  deployment,
}: {
  readonly deployment: TemplateDeploymentPreflightResponse;
}) {
  if (deployment.ready) {
    return (
      <Panel title="Deployment">
        <StateBox tone="info" title="This environment can deploy this template">
          Every capability the import path needs reports available.
        </StateBox>
      </Panel>
    );
  }

  return (
    <Panel
      title="Deployment"
      description="Whether this template can be installed into your Activepieces project right now."
    >
      <StateBox tone="warning" title="Deployment is not available in this environment">
        <p className="m-0">{deployment.message}</p>
        <p className="m-0 mt-2 text-sm">
          Nothing has been installed, and no installation is queued. The following platform
          capabilities are not available yet:
        </p>
        <ul className="m-0 mt-2 flex list-disc flex-col gap-1 pl-5 text-sm">
          {deployment.blockedCapabilities.map((code) => (
            <li key={code}>
              {deploymentLabel(code)} <span className="font-mono text-xs">({code})</span>
            </li>
          ))}
        </ul>
      </StateBox>
    </Panel>
  );
}
