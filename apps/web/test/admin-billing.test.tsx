import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as fc from 'fast-check';
import type { PlanDto, SubscriptionDto, SubscriptionStatus } from '@saas/contracts';
import type { ApiResult } from '@/lib/api-client';
import type { BillingClient } from '@/lib/billing';
import { staffBillingAbilities } from '@/lib/billing-permissions';
import { StaffCancelForm } from '@/app/admin/billing/subscriptions/staff-cancel-form';
import { failure } from './helpers/stub-session-client';

/**
 * Staff billing screens, with a mocked billing client.
 *
 * Requirements 13.5, 13.6: staff cancellation needs a reason, and actions are offered only to staff
 * roles that hold the permission (`lib/billing-permissions.ts`).
 */

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(),
  createServerBillingClient: vi.fn(),
}));

vi.mock('@/lib/server-session', () => ({ requireSession: mocks.requireSession }));
vi.mock('@/lib/server-billing', () => ({
  createServerBillingClient: mocks.createServerBillingClient,
}));

const NOW = '2026-01-01T00:00:00.000Z';
const SUB_ID = '55555555-5555-4555-8555-555555555555';

function ok<T>(data: T): ApiResult<T> {
  return { ok: true, data };
}

function adminClient(overrides: Partial<BillingClient>): BillingClient {
  const unstubbed = vi.fn(async () => failure('INTERNAL_ERROR', 500));
  return {
    adminListPlans: unstubbed,
    adminProviderStatus: vi.fn(async () =>
      ok({ provider: 'razorpay', status: 'configured' as const, mode: 'test' as const }),
    ),
    adminListSubscriptions: unstubbed,
    adminCancelSubscription: unstubbed,
    ...overrides,
  } as unknown as BillingClient;
}

function subscription(id: string, status: SubscriptionStatus): SubscriptionDto {
  return {
    id,
    tenantId: '11111111-1111-4111-8111-111111111111',
    priceId: '22222222-2222-4222-8222-222222222222',
    planVersionId: '44444444-4444-4444-8444-444444444444',
    status,
    cancelAtPeriodEnd: false,
    currentPeriodStart: null,
    currentPeriodEnd: null,
    pastDueSince: null,
    createdAt: NOW,
  };
}

function planDto(slug: string, name: string): PlanDto {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    slug,
    status: 'active',
    versions: [
      {
        id: '44444444-4444-4444-8444-444444444444',
        planId: '33333333-3333-4333-8333-333333333333',
        version: 1,
        name,
        description: null,
        status: 'published',
        publishedAt: NOW,
        prices: [],
        entitlements: {},
      },
    ],
  };
}

function signInAs(platformRole: string | null, client: BillingClient): void {
  mocks.requireSession.mockResolvedValue({ kind: 'ready', me: { platformRole } });
  mocks.createServerBillingClient.mockResolvedValue(client);
}

beforeEach(() => {
  mocks.requireSession.mockReset();
  mocks.createServerBillingClient.mockReset();
});

describe('staffBillingAbilities', () => {
  it('grants each role only its own abilities', () => {
    expect(staffBillingAbilities('platform_super_admin')).toEqual({
      readPlans: true,
      managePlans: true,
      publishPlans: true,
      readSubscriptions: true,
      manageSubscriptions: true,
    });
    expect(staffBillingAbilities('platform_support_readonly')).toMatchObject({
      readPlans: true,
      readSubscriptions: true,
      managePlans: false,
      publishPlans: false,
      manageSubscriptions: false,
    });
    expect(staffBillingAbilities('platform_operations')).toMatchObject({
      readSubscriptions: true,
      readPlans: false,
      managePlans: false,
      manageSubscriptions: false,
    });
  });

  it('property: an unknown or absent role has no ability', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.string().filter((s) => !s.startsWith('platform_')),
        ),
        (role) => {
          expect(Object.values(staffBillingAbilities(role)).every((v) => !v)).toBe(true);
        },
      ),
    );
  });
});

describe('StaffCancelForm (Requirement 13.5)', () => {
  it('refuses to submit without a reason', async () => {
    const user = userEvent.setup();
    const adminCancelSubscription = vi.fn();
    const reload = vi.fn();
    render(
      <StaffCancelForm
        subscriptionId={SUB_ID}
        client={adminClient({ adminCancelSubscription })}
        reload={reload}
      />,
    );

    await user.click(screen.getByRole('button', { name: /cancel subscription/i }));

    expect(await screen.findByText(/a reason is required/i)).toBeInTheDocument();
    expect(adminCancelSubscription).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('refuses a whitespace-only reason', async () => {
    const user = userEvent.setup();
    const adminCancelSubscription = vi.fn();
    render(
      <StaffCancelForm
        subscriptionId={SUB_ID}
        client={adminClient({ adminCancelSubscription })}
        reload={vi.fn()}
      />,
    );

    await user.type(screen.getByLabelText(/cancellation reason/i), '   ');
    await user.click(screen.getByRole('button', { name: /cancel subscription/i }));

    expect(await screen.findByText(/a reason is required/i)).toBeInTheDocument();
    expect(adminCancelSubscription).not.toHaveBeenCalled();
  });

  it('cancels with the trimmed reason and reloads', async () => {
    const user = userEvent.setup();
    const adminCancelSubscription = vi.fn(async () => ok(subscription(SUB_ID, 'canceled')));
    const reload = vi.fn();
    render(
      <StaffCancelForm
        subscriptionId={SUB_ID}
        client={adminClient({ adminCancelSubscription })}
        reload={reload}
      />,
    );

    await user.type(screen.getByLabelText(/cancellation reason/i), '  customer request  ');
    await user.click(screen.getByRole('button', { name: /cancel subscription/i }));

    await waitFor(() => {
      expect(adminCancelSubscription).toHaveBeenCalledWith(SUB_ID, 'customer request');
    });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not reload when the API refuses', async () => {
    const user = userEvent.setup();
    const adminCancelSubscription = vi.fn(async () => failure('FORBIDDEN', 403));
    const reload = vi.fn();
    render(
      <StaffCancelForm
        subscriptionId={SUB_ID}
        client={adminClient({ adminCancelSubscription })}
        reload={reload}
      />,
    );

    await user.type(screen.getByLabelText(/cancellation reason/i), 'why');
    await user.click(screen.getByRole('button', { name: /cancel subscription/i }));

    await waitFor(() => {
      expect(adminCancelSubscription).toHaveBeenCalledTimes(1);
    });
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('admin subscriptions page (Requirement 13.6)', () => {
  async function renderPage(role: string | null, items: SubscriptionDto[]): Promise<void> {
    signInAs(
      role,
      adminClient({
        adminListSubscriptions: vi.fn(async () => ok({ items, nextCursor: null })),
      }),
    );
    const { default: Page } = await import('@/app/admin/billing/subscriptions/page');
    render(await Page({ searchParams: Promise.resolve({}) }));
  }

  it('offers cancellation to a role that manages subscriptions, for cancelable ones only', async () => {
    await renderPage('platform_super_admin', [
      subscription('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'active'),
      subscription('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'canceled'),
    ]);

    expect(screen.getAllByRole('button', { name: /cancel subscription/i })).toHaveLength(1);
  });

  it.each(['platform_support_readonly', 'platform_operations', null])(
    'hides cancellation from role %s but still lists subscriptions',
    async (role) => {
      await renderPage(role, [subscription('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'active')]);

      expect(screen.getByText(/1 subscription on this page/i)).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: /cancel subscription/i }),
      ).not.toBeInTheDocument();
    },
  );

  it('shows a pending subscription as pending, never active', async () => {
    await renderPage('platform_super_admin', [
      subscription('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'pending'),
    ]);

    expect(screen.getByText('pending', { selector: 'span' })).toBeInTheDocument();
    expect(screen.queryByText(/^active$/i, { selector: 'span' })).not.toBeInTheDocument();
  });
});

describe('admin plans page (Requirement 13.6)', () => {
  async function renderPage(role: string | null, plans: PlanDto[]): Promise<void> {
    signInAs(role, adminClient({ adminListPlans: vi.fn(async () => ok({ plans })) }));
    const { default: Page } = await import('@/app/admin/billing/plans/page');
    render(await Page());
  }

  it('offers plan creation only to a role that manages plans', async () => {
    await renderPage('platform_super_admin', []);
    expect(screen.getByRole('heading', { name: /^create a draft$/i })).toBeInTheDocument();
  });

  it.each(['platform_support_readonly', 'platform_operations', null])(
    'hides plan creation from role %s',
    async (role) => {
      await renderPage(role, []);
      expect(screen.queryByRole('heading', { name: /^create a draft$/i })).not.toBeInTheDocument();
    },
  );

  it('property: lists whatever plans the API returns', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[a-z][a-z0-9]{3,20}$/),
        fc.stringMatching(/^[A-Z][a-z]{4,15}$/),
        async (slug, name) => {
          await renderPage('platform_support_readonly', [planDto(slug, name)]);
          expect(screen.getByText(name)).toBeInTheDocument();
          expect(screen.getByText(slug)).toBeInTheDocument();
          document.body.innerHTML = '';
        },
      ),
      { numRuns: 8 },
    );
  });
});
