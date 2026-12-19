import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { DeploymentPanel } from '@/components/deployment-panel';

/** Refusal state of the template deployment panel (release gate, Req 3). */
afterEach(cleanup);

describe('DeploymentPanel', () => {
  it('states deployment is unavailable, lists blockers, and offers no deploy control', () => {
    render(
      <DeploymentPanel
        deployment={
          {
            ready: false,
            code: 'TEMPLATE_DEPLOYMENT_UNAVAILABLE',
            message: 'Template deployment is not enabled.',
            blockedCapabilities: ['PROJECT_PROVISIONING', 'WORKFLOW_IMPORT', 'ACTIVATION_INGRESS'],
          } as never
        }
      />,
    );
    expect(screen.getByText('Deployment is not available in this environment')).toBeTruthy();
    expect(screen.getByText(/no installation is queued/i)).toBeTruthy();
    expect(screen.getByText(/Activepieces project provisioning/)).toBeTruthy();
    expect(screen.getByText(/Workflow activation and public ingress/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });
});
