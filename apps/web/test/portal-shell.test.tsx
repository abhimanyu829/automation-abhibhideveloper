import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as fc from 'fast-check';
import { staffLinks } from '@/lib/portal-nav';
import { AppNav } from '@/components/app-nav';
import { SignOutButton } from '@/components/sign-out-button';
import { failure, stubSessionClient } from './helpers/stub-session-client';

/**
 * Portal shell: staff link table, primary navigation, and sign-out.
 *
 * Requirements 1.3, 5.2.
 */

const mocks = vi.hoisted(() => ({
  createServerSessionClient: vi.fn(),
  logout: vi.fn(),
  push: vi.fn(),
}));

vi.mock('@/lib/server-session', () => ({
  createServerSessionClient: mocks.createServerSessionClient,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock('@/lib/browser-client', () => ({
  getBrowserSessionClient: () => ({ logout: mocks.logout }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const KNOWN_ROLES = ['platform_super_admin', 'platform_support_readonly', 'platform_operations'];

function hrefs(role: string | null): string[] {
  return staffLinks(role).map((link) => link.href);
}

function signedInAs(platformRole: string | null): void {
  mocks.createServerSessionClient.mockResolvedValue(
    stubSessionClient({
      me: vi.fn(async () => ({ ok: true, data: { platformRole } })) as never,
    }),
  );
}

beforeEach(() => {
  mocks.createServerSessionClient.mockReset();
  mocks.logout.mockReset();
  mocks.push.mockReset();
});

describe('staffLinks', () => {
  it('Property 1: Staff links follow the role table', async () => {
    /** **Property 1: Staff links follow the role table** **Validates: Requirements 1.3, 5.2** */
    const unknownRole = fc
      .oneof(fc.string(), fc.constantFrom('constructor', '__proto__', 'toString', 'hasOwnProperty'))
      .filter((value) => !KNOWN_ROLES.includes(value));
    await fc.assert(
      fc.property(fc.oneof(unknownRole, fc.constant(null)), (role) => {
        expect(staffLinks(role)).toEqual([]);
      }),
      { numRuns: 100 },
    );
    await fc.assert(
      fc.property(fc.constantFrom(...KNOWN_ROLES), (role) => {
        const found = hrefs(role);
        expect(found[0]).toBe('/admin');
        expect(found).toContain('/admin/ai');
        expect(found).toContain('/admin/usage');
        expect(found).toContain('/admin/templates');
      }),
      { numRuns: 100 },
    );
  });

  it('gives each known role its billing links', () => {
    expect(hrefs('platform_super_admin')).toContain('/admin/billing/plans');
    expect(hrefs('platform_super_admin')).toContain('/admin/ai');
    expect(hrefs('platform_operations')).not.toContain('/admin/billing/plans');
    expect(hrefs('platform_operations')).toContain('/admin/billing/subscriptions');
    expect(hrefs('platform_operations')).toContain('/admin/usage');
  });
});

describe('AppNav', () => {
  it('shows only Sign in and Register when signed out, without error detail', async () => {
    mocks.createServerSessionClient.mockResolvedValue(
      stubSessionClient({ me: vi.fn(async () => failure('UNAUTHENTICATED', 401)) as never }),
    );
    render(await AppNav());
    const links = screen.getAllByRole('link').map((link) => link.textContent);
    expect(links).toEqual(['Sign in', 'Register']);
    expect(screen.queryByText('Server-provided message.')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign out' })).not.toBeInTheDocument();
  });

  it('shows only public links when the API is unreachable', async () => {
    mocks.createServerSessionClient.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.1'));
    render(await AppNav());
    expect(screen.getAllByRole('link').map((link) => link.textContent)).toEqual([
      'Sign in',
      'Register',
    ]);
    expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument();
  });

  it('shows customer links and sign out, without Staff, for a customer', async () => {
    signedInAs(null);
    render(await AppNav());
    expect(screen.getAllByRole('link').map((link) => link.textContent)).toEqual([
      'Dashboard',
      'Organizations',
      'Marketplace',
      'Billing',
      'Account',
    ]);
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Staff' })).not.toBeInTheDocument();
  });

  it('adds the Staff group for a staff role', async () => {
    signedInAs('platform_super_admin');
    render(await AppNav());
    const staff = screen.getByRole('list', { name: 'Staff' });
    expect(staff).toHaveTextContent('AI');
    expect(screen.getByRole('link', { name: 'Billing plans' })).toHaveAttribute(
      'href',
      '/admin/billing/plans',
    );
    expect(screen.getByRole('link', { name: 'Dashboard' })).toBeInTheDocument();
  });
});

describe('SignOutButton', () => {
  it('logs out then navigates to /login', async () => {
    mocks.logout.mockResolvedValue({ ok: true, data: undefined });
    render(<SignOutButton />);
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/login'));
    expect(mocks.logout).toHaveBeenCalledTimes(1);
  });

  it('shows an alert and stays put when logout fails', async () => {
    mocks.logout.mockResolvedValue(failure('INTERNAL_ERROR', 500));
    render(<SignOutButton />);
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(mocks.push).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeEnabled();
  });
});
