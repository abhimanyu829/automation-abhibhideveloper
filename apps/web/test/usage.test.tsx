import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { UsageItem, UsageSummary } from '@saas/contracts';
import { UsageCard } from '@/components/usage-card';
import { failure } from './helpers/stub-session-client';

/**
 * Usage card and staff usage lookup: quantities are the API's strings, an unmetered or failed
 * dimension is never shown as a zero, and malformed staff input never reaches the API.
 */

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(),
  getAdminUsage: vi.fn(),
  createServerUsageClient: vi.fn(),
}));

vi.mock('@/lib/server-session', () => ({ requireSession: mocks.requireSession }));
vi.mock('@/lib/server-usage', () => ({
  createServerUsageClient: mocks.createServerUsageClient,
}));

const TENANT = '11111111-1111-4111-8111-111111111111';

function item(overrides: Partial<UsageItem> & Pick<UsageItem, 'resourceType'>): UsageItem {
  return {
    unit: 'tokens',
    status: 'measured',
    quantity: '10',
    limit: null,
    limitState: 'not_configured',
    ...overrides,
  };
}

function summary(items: readonly UsageItem[]): UsageSummary {
  return {
    tenantId: TENANT,
    workspaceId: null,
    period: {
      start: '2026-03-01T00:00:00.000Z',
      end: '2026-04-01T00:00:00.000Z',
      source: 'calendar_month',
    },
    items: [...items],
  };
}

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('UsageCard', () => {
  it('shows quantities with units, period dates, and limit state badges', () => {
    render(
      <UsageCard
        usage={{
          kind: 'data',
          data: summary([
            item({
              resourceType: 'ai_input_tokens',
              quantity: '1500',
              limit: '10000',
              limitState: 'within_limit',
            }),
            item({
              resourceType: 'storage_bytes',
              unit: 'bytes',
              quantity: '900',
              limit: '1000',
              limitState: 'near_limit',
            }),
            item({
              resourceType: 'workspaces',
              unit: 'count',
              quantity: '5',
              limit: '5',
              limitState: 'limit_reached',
            }),
            item({ resourceType: 'worker_runtime_ms', unit: 'milliseconds', quantity: '42' }),
          ]),
        }}
      />,
    );
    expect(screen.getByText('Period 2026-03-01 to 2026-04-01')).toBeInTheDocument();
    expect(screen.getByText('1,500 tokens')).toBeInTheDocument();
    expect(screen.getByText('of 10,000')).toBeInTheDocument();
    expect(screen.getByText('900 bytes')).toBeInTheDocument();
    expect(screen.getByText('5', { selector: 'span.font-medium' })).toBeInTheDocument();
    expect(screen.getByText('42 ms')).toBeInTheDocument();
    expect(screen.getByText('Near limit')).toBeInTheDocument();
    expect(screen.getByText('Limit reached')).toBeInTheDocument();
    expect(screen.getAllByText('No plan limit')).toHaveLength(1);
  });

  it('shows "Not metered" for a blocked dimension and never a zero or quantity', () => {
    render(
      <UsageCard
        usage={{
          kind: 'data',
          data: summary([
            item({
              resourceType: 'workflow_execution',
              unit: 'count',
              status: 'unavailable',
              reason: 'BLOCKED_SOURCE_NOT_AVAILABLE',
              quantity: null,
              limitState: 'not_supported',
            }),
          ]),
        }}
      />,
    );
    expect(screen.getByText('Not metered')).toBeInTheDocument();
    expect(screen.queryByText(/\b0\b/)).not.toBeInTheDocument();
    expect(screen.queryByText(/tokens|bytes|ms/)).not.toBeInTheDocument();
  });

  it('shows the unavailable message and no default values when the summary failed', () => {
    render(<UsageCard usage={{ kind: 'unavailable' }} />);
    expect(screen.getByText('Usage is unavailable right now.')).toBeInTheDocument();
    expect(screen.queryByText(/\d/)).not.toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });

  it('renders a 20-digit decimal string exactly, without float rounding', () => {
    render(
      <UsageCard
        usage={{
          kind: 'data',
          data: summary([
            item({ resourceType: 'ai_tokens_total', quantity: '12345678901234567890' }),
          ]),
        }}
      />,
    );
    expect(screen.getByText('12,345,678,901,234,567,890 tokens')).toBeInTheDocument();
  });
});

describe('AdminUsagePage', () => {
  async function renderPage(params: Record<string, string>): Promise<void> {
    mocks.requireSession.mockResolvedValue({
      kind: 'ready',
      me: { platformRole: 'platform_super_admin' },
    });
    mocks.createServerUsageClient.mockResolvedValue({ getAdminUsage: mocks.getAdminUsage });
    const { default: Page } = await import('@/app/admin/usage/page');
    render(await Page({ searchParams: Promise.resolve(params) }));
  }

  it('shows a field error and makes no API call for a malformed tenant id', async () => {
    await renderPage({ tenantId: 'not-a-uuid' });
    expect(screen.getByText('Enter a valid tenant id (UUID).')).toBeInTheDocument();
    expect(mocks.getAdminUsage).not.toHaveBeenCalled();
    expect(mocks.createServerUsageClient).not.toHaveBeenCalled();
  });

  it('shows "Not permitted" on a 403 and no usage values', async () => {
    mocks.getAdminUsage.mockResolvedValue(failure('FORBIDDEN', 403));
    await renderPage({ tenantId: TENANT });
    expect(screen.getByText('Not permitted')).toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    expect(screen.queryByText(/Period /)).not.toBeInTheDocument();
  });

  it('renders the usage card for a valid query', async () => {
    mocks.getAdminUsage.mockResolvedValue({
      ok: true,
      data: summary([item({ resourceType: 'ai_input_tokens', quantity: '1500' })]),
    });
    await renderPage({ tenantId: TENANT });
    expect(mocks.getAdminUsage).toHaveBeenCalledWith({ tenantId: TENANT });
    expect(screen.getByText('1,500 tokens')).toBeInTheDocument();
  });
});
