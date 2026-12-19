import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import type * as ApiClientModule from '@/lib/api-client';
import type { ApiResult } from '@/lib/api-client';
import { failure } from './helpers/stub-session-client';

/**
 * Staff shell and overview, with every server client mocked.
 *
 * The layout must not render staff content for a non-staff account; the overview treats each card
 * as an independent source (403 omits the card, other failures show "unavailable", never a zero).
 */

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(),
  getReadiness: vi.fn(),
  billing: {
    adminListPlans: vi.fn(),
    adminProviderStatus: vi.fn(),
  },
  ai: { listProviders: vi.fn() },
  templates: {
    globalDeploymentPreflight: vi.fn(),
    listAdminTemplates: vi.fn(),
  },
}));

vi.mock('@/lib/server-session', () => ({ requireSession: mocks.requireSession }));
vi.mock('@/lib/server-billing', () => ({
  createServerBillingClient: vi.fn(async () => mocks.billing),
}));
vi.mock('@/lib/server-ai', () => ({ createServerAiClient: vi.fn(async () => mocks.ai) }));
vi.mock('@/lib/server-templates', () => ({
  createServerTemplateClient: vi.fn(async () => mocks.templates),
}));
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof ApiClientModule>()),
  createApiClient: () => ({ getReadiness: mocks.getReadiness }),
}));

function ok<T>(data: T): ApiResult<T> {
  return { ok: true, data };
}

const TOTALS: Readonly<Record<string, number>> = {
  draft: 7,
  in_review: 3,
  published: 11,
  archived: 5,
};

function stubAllOk(): void {
  mocks.getReadiness.mockResolvedValue(
    ok({
      status: 'ready',
      version: '1.0.0',
      dependencies: [
        { name: 'database', status: 'ok' },
        { name: 'cache', status: 'ok' },
      ],
    }),
  );
  mocks.billing.adminListPlans.mockResolvedValue(
    ok({ plans: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }] }),
  );
  mocks.billing.adminProviderStatus.mockResolvedValue(
    ok({ provider: 'razorpay', status: 'configured', mode: 'test' }),
  );
  mocks.ai.listProviders.mockResolvedValue(
    ok({ gatewayConfigured: true, providers: [{ id: 'p1' }, { id: 'p2' }] }),
  );
  mocks.templates.globalDeploymentPreflight.mockResolvedValue(
    ok({ ready: false, blockedCapabilities: [] }),
  );
  mocks.templates.listAdminTemplates.mockImplementation(async ({ status }: { status: string }) =>
    ok({ items: [], total: TOTALS[status], page: 1, pageSize: 1 }),
  );
}

async function renderOverview(): Promise<void> {
  const { default: Page } = await import('@/app/admin/page');
  render(await Page());
}

beforeEach(() => {
  for (const fn of [
    mocks.requireSession,
    mocks.getReadiness,
    mocks.billing.adminListPlans,
    mocks.billing.adminProviderStatus,
    mocks.ai.listProviders,
    mocks.templates.globalDeploymentPreflight,
    mocks.templates.listAdminTemplates,
  ]) {
    fn.mockReset();
  }
  mocks.requireSession.mockResolvedValue({
    kind: 'ready',
    me: { platformRole: 'platform_super_admin' },
  });
  stubAllOk();
});

describe('AdminLayout', () => {
  async function renderLayout(platformRole: string | null): Promise<void> {
    mocks.requireSession.mockResolvedValue({ kind: 'ready', me: { platformRole } });
    const { default: Layout } = await import('@/app/admin/layout');
    render(await Layout({ children: <p>staff-only content</p> }));
  }

  it('refuses a signed-in account with no platform role and renders no children', async () => {
    await renderLayout(null);

    expect(screen.getByText('Not permitted')).toBeInTheDocument();
    expect(screen.queryByText('staff-only content')).not.toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Staff' })).not.toBeInTheDocument();
    expect(mocks.getReadiness).not.toHaveBeenCalled();
    expect(mocks.billing.adminListPlans).not.toHaveBeenCalled();
    expect(mocks.ai.listProviders).not.toHaveBeenCalled();
    expect(mocks.templates.listAdminTemplates).not.toHaveBeenCalled();
  });

  it('shows the Staff navigation and children to a staff role', async () => {
    await renderLayout('platform_operations');

    const nav = screen.getByRole('navigation', { name: 'Staff' });
    expect(within(nav).getByRole('link', { name: 'Overview' })).toHaveAttribute('href', '/admin');
    expect(screen.getByText('staff-only content')).toBeInTheDocument();
    expect(screen.queryByText('Not permitted')).not.toBeInTheDocument();
  });
});

describe('AdminOverviewPage', () => {
  it('shows the value each source returned', async () => {
    await renderOverview();

    expect(screen.getByText('2 of 2 required services healthy')).toBeInTheDocument();
    expect(screen.getByText('4 plans')).toBeInTheDocument();
    expect(screen.getByText(/razorpay: configured \(test mode\)/)).toBeInTheDocument();
    expect(screen.getByText('Gateway configured')).toBeInTheDocument();
    expect(screen.getByText('2 providers saved')).toBeInTheDocument();
    for (const [status, total] of [
      ['draft', 7],
      ['in review', 3],
      ['published', 11],
      ['archived', 5],
    ] as const) {
      const term = screen.getByText(status, { selector: 'dt' });
      expect(term.nextElementSibling).toHaveTextContent(String(total));
    }
  });

  it('omits the card whose source answered 403', async () => {
    mocks.ai.listProviders.mockResolvedValue(failure('FORBIDDEN', 403));
    await renderOverview();

    expect(screen.queryByText(/AI gateway/)).not.toBeInTheDocument();
    expect(screen.getByText('4 plans')).toBeInTheDocument();
  });

  it('marks a failing source unavailable, keeps the others, and shows no zero', async () => {
    mocks.billing.adminListPlans.mockResolvedValue(failure('INTERNAL_ERROR', 500));
    mocks.templates.listAdminTemplates.mockImplementation(async ({ status }: { status: string }) =>
      status === 'published'
        ? failure('INTERNAL_ERROR', 500)
        : ok({ items: [], total: TOTALS[status], page: 1, pageSize: 1 }),
    );
    await renderOverview();

    expect(screen.getByText('Billing plans: unavailable')).toBeInTheDocument();
    expect(screen.queryByText(/\b0 plans?\b/)).not.toBeInTheDocument();
    const published = screen.getByText('published', { selector: 'dt' });
    expect(published.nextElementSibling).toHaveTextContent('unavailable');
    expect(published.nextElementSibling).not.toHaveTextContent('0');
    expect(screen.getByText('Gateway configured')).toBeInTheDocument();
    expect(screen.getByText('2 of 2 required services healthy')).toBeInTheDocument();
  });

  it('has no user or tenant directory card', async () => {
    await renderOverview();

    expect(screen.queryByText(/\b(users?|tenants?|organizations?)\b/i)).not.toBeInTheDocument();
  });
});
