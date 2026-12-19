import { describe, expect, it, vi, beforeEach } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as fc from 'fast-check';
import type { CurrentSubscriptionDto, PublishedPlanDto, SubscriptionStatus } from '@saas/contracts';
import type { ApiResult } from '@/lib/api-client';
import type { BillingClient } from '@/lib/billing';
import { PlanList } from '@/app/billing/billing-panels';
import { ReturnStatus } from '@/app/billing/return/return-status';
import { failure } from './helpers/stub-session-client';

/**
 * Customer billing screens, with a mocked billing client.
 *
 * Requirements 12.2, 12.5, 12.8, 12.9, 13.5, 13.6: pending is never shown as active, nothing about
 * plans is hard-coded, a refused caller triggers no further reads, an unconfigured provider disables
 * checkout, and checkout uses a generated idempotency key and the injected navigator.
 */

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(),
  createServerBillingClient: vi.fn(),
  listTenants: vi.fn(),
}));

vi.mock('@/lib/server-session', () => ({ requireSession: mocks.requireSession }));
vi.mock('@/lib/server-billing', () => ({
  createServerBillingClient: mocks.createServerBillingClient,
}));

const TENANT = '11111111-1111-4111-8111-111111111111';
const PRICE = '22222222-2222-4222-8222-222222222222';
const PLAN = '33333333-3333-4333-8333-333333333333';
const VERSION = '44444444-4444-4444-8444-444444444444';
const NOW = '2026-01-01T00:00:00.000Z';

function ok<T>(data: T): ApiResult<T> {
  return { ok: true, data };
}

/** Every method fails loudly unless the test overrides it. */
function billingClient(overrides: Partial<BillingClient> = {}): BillingClient {
  const unstubbed = vi.fn(async () => failure('INTERNAL_ERROR', 500));
  const base = {
    listPlans: unstubbed,
    startCheckout: unstubbed,
    getSubscription: unstubbed,
    cancelSubscription: unstubbed,
    listPayments: unstubbed,
    adminListPlans: unstubbed,
    adminCreatePlan: unstubbed,
    adminUpdateVersion: unstubbed,
    adminPublishVersion: unstubbed,
    adminArchivePlan: unstubbed,
    adminPreviewVersion: unstubbed,
    adminListSubscriptions: unstubbed,
    adminListWebhookEvents: unstubbed,
    adminProviderStatus: unstubbed,
    adminCancelSubscription: unstubbed,
  };
  return { ...base, ...overrides } as unknown as BillingClient;
}

function plan(
  name: string,
  amountMinor = '1999',
  currency: 'INR' | 'USD' = 'USD',
): PublishedPlanDto {
  return {
    id: PLAN,
    slug: 'some-plan',
    version: {
      id: VERSION,
      planId: PLAN,
      version: 1,
      name,
      description: null,
      status: 'published',
      publishedAt: NOW,
      prices: [{ id: PRICE, planVersionId: VERSION, interval: 'monthly', currency, amountMinor }],
      entitlements: {},
    },
  };
}

function subscription(
  status: SubscriptionStatus,
  planName = 'Zeta Tier',
  overrides: Partial<CurrentSubscriptionDto> = {},
): CurrentSubscriptionDto {
  return {
    id: '55555555-5555-4555-8555-555555555555',
    tenantId: TENANT,
    priceId: PRICE,
    planVersionId: VERSION,
    status,
    cancelAtPeriodEnd: false,
    currentPeriodStart: null,
    currentPeriodEnd: null,
    pastDueSince: null,
    createdAt: NOW,
    planName,
    interval: 'monthly',
    currency: 'USD',
    amountMinor: '1999',
    entitlements: {},
    ...overrides,
  };
}

describe('billing return page polling (Requirements 12.2, 12.5)', () => {
  it('never shows a pending subscription as active, and stops after maxPolls', async () => {
    const getSubscription = vi.fn(async () =>
      ok<CurrentSubscriptionDto | null>(subscription('pending')),
    );
    render(
      <ReturnStatus
        tenantId={TENANT}
        client={billingClient({ getSubscription })}
        intervalMs={5}
        maxPolls={3}
      />,
    );

    expect(await screen.findByText(/payment is being confirmed/i)).toBeInTheDocument();
    await waitFor(() => {
      expect(getSubscription).toHaveBeenCalledTimes(3);
    });
    expect(await screen.findByText(/it is still pending/i)).toBeInTheDocument();
    expect(screen.queryByText(/subscription active/i)).not.toBeInTheDocument();

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(getSubscription).toHaveBeenCalledTimes(3);
  });

  it('treats "no subscription visible yet" as pending, not active', async () => {
    const getSubscription = vi.fn(async () => ok<CurrentSubscriptionDto | null>(null));
    render(
      <ReturnStatus
        tenantId={TENANT}
        client={billingClient({ getSubscription })}
        intervalMs={5}
        maxPolls={2}
      />,
    );

    expect(await screen.findByText(/payment is being confirmed/i)).toBeInTheDocument();
    expect(screen.queryByText(/subscription active/i)).not.toBeInTheDocument();
  });

  it('shows active only once the server reports active, then stops polling', async () => {
    const getSubscription = vi
      .fn<BillingClient['getSubscription']>()
      .mockResolvedValueOnce(ok<CurrentSubscriptionDto | null>(subscription('pending', 'Omega')))
      .mockResolvedValue(ok<CurrentSubscriptionDto | null>(subscription('active', 'Omega')));
    render(
      <ReturnStatus
        tenantId={TENANT}
        client={billingClient({ getSubscription })}
        intervalMs={5}
        maxPolls={10}
      />,
    );

    expect(await screen.findByText(/subscription active/i)).toBeInTheDocument();
    expect(screen.getByText(/your Omega subscription is active/i)).toBeInTheDocument();
    const calls = getSubscription.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(getSubscription).toHaveBeenCalledTimes(calls);
  });

  it('reads nothing further when the caller is not permitted', async () => {
    const getSubscription = vi.fn(async () => failure('FORBIDDEN', 403));
    render(
      <ReturnStatus
        tenantId={TENANT}
        client={billingClient({ getSubscription })}
        intervalMs={5}
        maxPolls={5}
      />,
    );

    expect(await screen.findByText(/billing is not available to your role/i)).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(getSubscription).toHaveBeenCalledTimes(1);
  });

  it('property: no non-active status is ever rendered as an active subscription', async () => {
    const statuses: SubscriptionStatus[] = ['pending', 'past_due', 'canceled', 'expired'];
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...statuses),
        fc.stringMatching(/^[A-Z][a-z]{3,12}$/),
        async (status, planName) => {
          const getSubscription = vi.fn(async () =>
            ok<CurrentSubscriptionDto | null>(subscription(status, planName)),
          );
          const { unmount } = render(
            <ReturnStatus
              tenantId={TENANT}
              client={billingClient({ getSubscription })}
              intervalMs={1}
              maxPolls={2}
            />,
          );
          await waitFor(() => {
            expect(getSubscription).toHaveBeenCalled();
          });
          await waitFor(() => {
            expect(screen.queryByText(/checking your payment status/i)).not.toBeInTheDocument();
          });
          expect(screen.queryByText('Subscription active')).not.toBeInTheDocument();
          unmount();
        },
      ),
      { numRuns: 10 },
    );
  });
});

describe('plan list and checkout (Requirements 12.8, 12.9, 13.5)', () => {
  it('property: renders whatever plans, amounts and currencies the API returns', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Z][a-z]{4,15}$/),
        fc.integer({ min: 1, max: 999_999 }),
        fc.constantFrom<'INR' | 'USD'>('INR', 'USD'),
        (name, amount, currency) => {
          const { unmount } = render(
            <PlanList
              tenantId={TENANT}
              plans={[plan(name, String(amount), currency)]}
              subscriptionStatus={null}
              currentPlanVersionId={null}
              checkoutDisabled={false}
              client={billingClient()}
              navigate={vi.fn()}
            />,
          );
          expect(screen.getByText(name)).toBeInTheDocument();
          expect(document.body.textContent).toContain(currency);
          expect(screen.getByRole('button', { name: /subscribe/i })).toBeEnabled();
          unmount();
        },
      ),
      { numRuns: 25 },
    );
  });

  it('starts checkout with a generated key and navigates via the injected navigator', async () => {
    const user = userEvent.setup();
    const startCheckout = vi.fn(async () =>
      ok({
        checkoutId: '66666666-6666-4666-8666-666666666666',
        status: 'created' as const,
        hostedUrl: 'https://pay.example.test/session/abc',
      }),
    );
    const navigate = vi.fn();
    render(
      <PlanList
        tenantId={TENANT}
        plans={[plan('Some Plan')]}
        subscriptionStatus={null}
        currentPlanVersionId={null}
        checkoutDisabled={false}
        client={billingClient({ startCheckout })}
        navigate={navigate}
      />,
    );

    await user.click(screen.getByRole('button', { name: /subscribe/i }));

    await waitFor(() => {
      expect(navigate).toHaveBeenCalledWith('https://pay.example.test/session/abc');
    });
    expect(startCheckout).toHaveBeenCalledTimes(1);
    const [tenantArg, input] = startCheckout.mock.calls[0] as unknown as [
      string,
      { priceId: string; idempotencyKey: string },
    ];
    expect(tenantArg).toBe(TENANT);
    expect(input.priceId).toBe(PRICE);
    expect(input.idempotencyKey).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
  });

  it('reuses the same idempotency key when the same checkout is retried', async () => {
    const user = userEvent.setup();
    const startCheckout = vi
      .fn<BillingClient['startCheckout']>()
      .mockResolvedValueOnce(failure('INTERNAL_ERROR', 500))
      .mockResolvedValue(
        ok({
          checkoutId: '66666666-6666-4666-8666-666666666666',
          status: 'created' as const,
          hostedUrl: 'https://pay.example.test/x',
        }),
      );
    const navigate = vi.fn();
    render(
      <PlanList
        tenantId={TENANT}
        plans={[plan('Some Plan')]}
        subscriptionStatus={null}
        currentPlanVersionId={null}
        checkoutDisabled={false}
        client={billingClient({ startCheckout })}
        navigate={navigate}
      />,
    );

    await user.click(screen.getByRole('button', { name: /subscribe/i }));
    await waitFor(() => {
      expect(startCheckout).toHaveBeenCalledTimes(1);
    });
    expect(navigate).not.toHaveBeenCalled();
    await user.click(await screen.findByRole('button', { name: /subscribe/i }));
    await waitFor(() => {
      expect(navigate).toHaveBeenCalledTimes(1);
    });
    const keys = startCheckout.mock.calls.map((call) => call[1].idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
  });

  it('does not navigate when checkout was not created', async () => {
    const user = userEvent.setup();
    const startCheckout = vi.fn(async () =>
      ok({
        checkoutId: '66666666-6666-4666-8666-666666666666',
        status: 'failed' as const,
        hostedUrl: null,
      }),
    );
    const navigate = vi.fn();
    render(
      <PlanList
        tenantId={TENANT}
        plans={[plan('Some Plan')]}
        subscriptionStatus={null}
        currentPlanVersionId={null}
        checkoutDisabled={false}
        client={billingClient({ startCheckout })}
        navigate={navigate}
      />,
    );

    await user.click(screen.getByRole('button', { name: /subscribe/i }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('disables checkout when billing is unavailable and never calls the client', async () => {
    const user = userEvent.setup();
    const startCheckout = vi.fn();
    render(
      <PlanList
        tenantId={TENANT}
        plans={[plan('Some Plan')]}
        subscriptionStatus={null}
        currentPlanVersionId={null}
        checkoutDisabled
        client={billingClient({ startCheckout })}
        navigate={vi.fn()}
      />,
    );

    const button = screen.getByRole('button', { name: /subscribe/i });
    expect(button).toBeDisabled();
    await user.click(button);
    expect(startCheckout).not.toHaveBeenCalled();
  });

  it('disables checkout after the provider answers 503', async () => {
    const user = userEvent.setup();
    const startCheckout = vi.fn(async () => failure('INTERNAL_ERROR', 503));
    const navigate = vi.fn();
    render(
      <PlanList
        tenantId={TENANT}
        plans={[plan('Some Plan')]}
        subscriptionStatus={null}
        currentPlanVersionId={null}
        checkoutDisabled={false}
        client={billingClient({ startCheckout })}
        navigate={navigate}
      />,
    );

    await user.click(screen.getByRole('button', { name: /subscribe/i }));
    expect(
      await screen.findByText(/billing is not available in this environment/i),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /subscribe/i })).toBeDisabled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each<SubscriptionStatus>(['pending', 'active', 'past_due'])(
    'disables a second checkout while a %s subscription exists',
    (status) => {
      render(
        <PlanList
          tenantId={TENANT}
          plans={[plan('Some Plan')]}
          subscriptionStatus={status}
          currentPlanVersionId={null}
          checkoutDisabled={false}
          client={billingClient()}
          navigate={vi.fn()}
        />,
      );
      expect(screen.getByRole('button', { name: /subscribe/i })).toBeDisabled();
    },
  );
});

describe('billing overview page (Requirements 12.2, 12.8, 13.6)', () => {
  const membership = {
    tenantId: TENANT,
    tenantName: 'Acme',
    tenantSlug: 'acme',
    tenantStatus: 'active',
    role: 'tenant_owner',
    status: 'active',
    joinedAt: NOW,
  };

  async function renderPage(client: BillingClient): Promise<void> {
    mocks.requireSession.mockResolvedValue({
      kind: 'ready',
      client: { listTenants: mocks.listTenants },
      me: { platformRole: null },
    });
    mocks.listTenants.mockResolvedValue(ok([membership]));
    mocks.createServerBillingClient.mockResolvedValue(client);
    const { default: BillingPage } = await import('@/app/billing/page');
    render(await BillingPage({ searchParams: Promise.resolve({}) }));
  }

  beforeEach(() => {
    mocks.requireSession.mockReset();
    mocks.listTenants.mockReset();
    mocks.createServerBillingClient.mockReset();
  });

  it('requests no plans or payments when the role may not read billing', async () => {
    const listPlans = vi.fn();
    const listPayments = vi.fn();
    await renderPage(
      billingClient({
        getSubscription: vi.fn(async () => failure('FORBIDDEN', 403)),
        listPlans,
        listPayments,
      }),
    );

    expect(screen.getByText(/billing is not available to your role/i)).toBeInTheDocument();
    expect(listPlans).not.toHaveBeenCalled();
    expect(listPayments).not.toHaveBeenCalled();
  });

  it('shows the unavailable state, with no plan list, when the provider is not configured', async () => {
    const listPlans = vi.fn();
    await renderPage(
      billingClient({
        getSubscription: vi.fn(async () => failure('INTERNAL_ERROR', 503)),
        listPlans,
      }),
    );

    expect(screen.getByText(/billing is not available in this environment/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /subscribe/i })).not.toBeInTheDocument();
    expect(listPlans).not.toHaveBeenCalled();
  });

  it('disables checkout when plans load but the provider is reported unavailable', async () => {
    await renderPage(
      billingClient({
        getSubscription: vi.fn(async () => ok<CurrentSubscriptionDto | null>(null)),
        listPlans: vi.fn(async () => ok({ plans: [plan('Quux')], notProvided: [] })),
        listPayments: vi.fn(async () => failure('INTERNAL_ERROR', 503)),
      }),
    );

    expect(screen.getByText('Quux')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /subscribe/i })).toBeDisabled();
  });

  it('renders a pending subscription as pending and offers no cancellation', async () => {
    await renderPage(
      billingClient({
        getSubscription: vi.fn(async () =>
          ok<CurrentSubscriptionDto | null>(subscription('pending')),
        ),
        listPlans: vi.fn(async () => ok({ plans: [plan('Quux')], notProvided: [] })),
        listPayments: vi.fn(async () => ok({ items: [], nextCursor: null })),
      }),
    );

    expect(screen.getByText('pending')).toBeInTheDocument();
    expect(screen.queryByText(/^active$/i)).not.toBeInTheDocument();
    expect(screen.getByText(/payment has not been confirmed yet/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /cancel at period end/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /subscribe/i })).toBeDisabled();
  });

  it('property: shows the plan name and status the API returns, nothing hard-coded', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[A-Z][a-z]{5,14}$/),
        fc.constantFrom<SubscriptionStatus>('active', 'past_due', 'canceled'),
        async (name, status) => {
          await renderPage(
            billingClient({
              getSubscription: vi.fn(async () =>
                ok<CurrentSubscriptionDto | null>(subscription(status, name)),
              ),
              listPlans: vi.fn(async () => ok({ plans: [plan(`${name}Plan`)], notProvided: [] })),
              listPayments: vi.fn(async () => ok({ items: [], nextCursor: null })),
            }),
          );
          expect(screen.getAllByText(name).length).toBeGreaterThan(0);
          expect(screen.getByText(`${name}Plan`)).toBeInTheDocument();
          expect(screen.getByText(status.replace('_', ' '))).toBeInTheDocument();
          cleanup();
        },
      ),
      { numRuns: 8 },
    );
  });
});
