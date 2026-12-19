import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cloneElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import * as fc from 'fast-check';
import type { TenantMembershipEntry } from '@saas/contracts';
import type { ApiClientError, ApiResult } from '@/lib/api-client';
import { settle } from '@/lib/settle';
import { CapabilityStatusCard } from '@/components/capability-status-card';
import DashboardPage from '@/app/dashboard/page';
import { failure, stubSessionClient } from './helpers/stub-session-client';

/**
 * Dashboard: every figure is the API's answer, and an unknown value is never shown as zero.
 */

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(),
  createServerBillingClient: vi.fn(),
  createServerTemplateClient: vi.fn(),
  readActivepiecesCapabilities: vi.fn(),
  createServerUsageClient: vi.fn(),
}));

vi.mock('@/lib/server-usage', () => ({
  createServerUsageClient: mocks.createServerUsageClient,
}));

vi.mock('@/lib/server-session', () => ({ requireSession: mocks.requireSession }));
vi.mock('@/lib/server-billing', () => ({
  createServerBillingClient: mocks.createServerBillingClient,
}));
vi.mock('@/lib/server-templates', () => ({
  createServerTemplateClient: mocks.createServerTemplateClient,
}));
vi.mock('@/lib/activepieces-status', () => ({
  readActivepiecesCapabilities: mocks.readActivepiecesCapabilities,
}));

const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const NOW = '2026-01-01T00:00:00.000Z';

function ok<T>(data: T): ApiResult<T> {
  return { ok: true, data };
}

function membership(tenantId: string, tenantName: string): TenantMembershipEntry {
  return {
    tenantId,
    tenantName,
    tenantSlug: tenantName.toLowerCase(),
    tenantStatus: 'active',
    role: 'tenant_owner',
    status: 'active',
    joinedAt: NOW,
  } as TenantMembershipEntry;
}

function workspace(id: string, name: string) {
  return { id, name };
}

interface Setup {
  readonly tenants?: readonly TenantMembershipEntry[];
  readonly workspaces?: ApiResult<unknown>;
  readonly subscription?: ApiResult<unknown>;
  readonly templates?: ApiResult<unknown>;
}

function setup(options: Setup = {}): void {
  const client = stubSessionClient({
    listTenants: vi.fn(async () => ok(options.tenants ?? [membership(T1, 'Acme')])),
    listWorkspaces: vi.fn(async () => options.workspaces ?? ok([workspace('w1', 'Alpha Space')])),
  } as never);
  mocks.requireSession.mockResolvedValue({ kind: 'ready', client, me: {} });
  mocks.createServerBillingClient.mockResolvedValue({
    getSubscription: vi.fn(async () => options.subscription ?? ok(null)),
  });
  mocks.createServerTemplateClient.mockResolvedValue({
    listMarketplace: vi.fn(
      async () => options.templates ?? ok({ items: [], total: 7, page: 1, pageSize: 1 }),
    ),
  });
  mocks.createServerUsageClient.mockResolvedValue({
    getUsageSummary: vi.fn(async () => failure('FORBIDDEN', 403)),
  });
  mocks.readActivepiecesCapabilities.mockResolvedValue({ kind: 'unavailable' });
}

/**
 * The page nests async server components, which a client render cannot await. Resolve each async
 * component to its output first; everything else renders normally.
 */
async function resolveAsync(node: ReactNode): Promise<ReactNode> {
  if (Array.isArray(node)) {
    return Promise.all(node.map((child) => resolveAsync(child as ReactNode)));
  }
  if (!isValidElement(node)) {
    return node;
  }
  const element = node as ReactElement<{ children?: ReactNode }>;
  if (typeof element.type === 'function' && element.type.constructor.name === 'AsyncFunction') {
    const output = await (element.type as (props: unknown) => Promise<ReactNode>)(element.props);
    return resolveAsync(output);
  }
  const children = element.props.children;
  if (children === undefined) {
    return element;
  }
  return cloneElement(element, undefined, await resolveAsync(children));
}

async function renderDashboard(params: Record<string, string> = {}) {
  render(await resolveAsync(await DashboardPage({ searchParams: Promise.resolve(params) })));
}

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(cleanup);

describe('settle', () => {
  /**
   * **Property 2: Unknown is never rendered as zero**
   * **Validates: Requirements 2.7, 4.4, 4.5**
   */
  it('Property 2: Unknown is never rendered as zero', async () => {
    const errorArb = fc.record({
      code: fc.constantFrom('FORBIDDEN', 'INTERNAL_ERROR', 'NETWORK_ERROR', 'NOT_FOUND'),
      message: fc.string(),
      status: fc.oneof(fc.constant(null), fc.constantFrom(400, 401, 403, 404, 429, 500, 502, 503)),
      requestId: fc.constant(null),
    });
    await fc.assert(
      fc.property(errorArb, (error) => {
        const settled = settle({ ok: false, error: error as ApiClientError });
        expect(settled.kind).toBe(error.status === 403 ? 'hidden' : 'unavailable');
        expect('data' in settled).toBe(false);
        expect(Object.values(settled).some((v) => typeof v === 'number')).toBe(false);
      }),
      { numRuns: 100 },
    );
  });
});

describe('DashboardPage', () => {
  it('lists only the workspaces the API returned', async () => {
    setup({ workspaces: ok([workspace('w1', 'Alpha Space'), workspace('w2', 'Beta Space')]) });
    await renderDashboard();
    expect(screen.getByRole('link', { name: 'Alpha Space' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Beta Space' })).toBeTruthy();
    expect(screen.queryByText('Gamma Space')).toBeNull();
  });

  it('omits the subscription card on 403 and shows no zero', async () => {
    setup({ subscription: failure('FORBIDDEN', 403) });
    await renderDashboard();
    expect(screen.queryByText('Subscription')).toBeNull();
    expect(screen.queryByText(/subscription is unavailable/i)).toBeNull();
    expect(screen.queryByText('0')).toBeNull();
  });

  it('takes the template total from the API', async () => {
    setup({ templates: ok({ items: [], total: 42, page: 1, pageSize: 1 }) });
    await renderDashboard();
    expect(screen.getByText('42')).toBeTruthy();
  });

  it('shows an empty state linking to /tenants when there is no tenant', async () => {
    setup({ tenants: [] });
    await renderDashboard();
    expect(screen.getByRole('link', { name: /go to organizations/i }).getAttribute('href')).toBe(
      '/tenants',
    );
  });

  it('shows the failure view and no tenant data when the workspace list is refused', async () => {
    setup({ workspaces: failure('FORBIDDEN', 403) });
    await renderDashboard();
    expect(screen.queryByText('Acme')).toBeNull();
    expect(screen.queryByText('Organization and workspaces')).toBeNull();
    expect(screen.queryByText(/published templates?/i)).toBeNull();
  });

  it('shows the tenant switcher only with more than one tenant', async () => {
    setup({ tenants: [membership(T1, 'Acme')] });
    await renderDashboard();
    expect(screen.queryByRole('navigation', { name: 'Switch organization' })).toBeNull();
    cleanup();

    setup({ tenants: [membership(T1, 'Acme'), membership(T2, 'Globex')] });
    await renderDashboard();
    expect(screen.getByRole('navigation', { name: 'Switch organization' })).toBeTruthy();
  });
});

describe('CapabilityStatusCard', () => {
  it('says workflows are unavailable and shows no counts or controls when blocked', () => {
    render(
      <CapabilityStatusCard
        status={{
          kind: 'ready',
          data: {
            version: '1',
            edition: null,
            licenceConfirmed: false,
            phase3IngressReady: false,
            capabilities: [{ id: 'flows', state: 'LICENSE_GATED', detail: 'Needs licence.' }],
          },
        }}
      />,
    );
    expect(screen.getByText('Workflows are not available in this deployment.')).toBeTruthy();
    expect(screen.queryByText(/runs?\b/i)).toBeNull();
    expect(screen.queryByText(/\d+ workflows?/i)).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByText(/activate|editor/i)).toBeNull();
  });

  it('shows the unavailable text when status could not be read', () => {
    render(<CapabilityStatusCard status={{ kind: 'unavailable' }} />);
    expect(screen.getByText('Workflow status is unavailable right now.')).toBeTruthy();
  });
});
