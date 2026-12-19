import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import HomePage from '@/app/page';
import NotFound from '@/app/not-found';
import RouteError from '@/app/error';

const READINESS_BODY = JSON.stringify({
  status: 'ready',
  service: 'saas-api',
  version: '0.1.0',
  environment: 'test',
  uptimeSeconds: 5,
  timestamp: '2026-01-01T00:00:00.000Z',
  dependencies: [{ name: 'database', status: 'ok', latencyMs: 1, message: null }],
});

/** Stubs the global fetch with a reachable API, so the page settles quickly. */
function stubReachableApi(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'req-12345678' },
      text: async () => READINESS_BODY,
    })),
  );
}

const { meMock, redirectMock } = vi.hoisted(() => ({ meMock: vi.fn(), redirectMock: vi.fn() }));
vi.mock('@/lib/server-session', () => ({
  createServerSessionClient: async () => ({ me: meMock }),
}));
vi.mock('next/navigation', () => ({ redirect: redirectMock }));

const SIGNED_OUT = {
  ok: false,
  error: { status: 401, code: 'UNAUTHENTICATED', message: '', requestId: null },
};

async function renderHome(): Promise<void> {
  meMock.mockResolvedValue(SIGNED_OUT);
  render(await HomePage());
}

describe('landing page (P1-WEB)', () => {
  it('P1-WEB-002 renders without a runtime error and states the current scope honestly', async () => {
    stubReachableApi();
    await renderHome();

    expect(
      screen.getByRole('heading', { level: 1, name: /automation platform/i }),
    ).toBeInTheDocument();
    // It must say the workflow engine is a separate system that is not connected yet.
    expect(screen.getByText(/not connected to this\s+deployment yet/i)).toBeInTheDocument();
    expect(screen.getAllByText(/Activepieces/).length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: /sign in/i })).toHaveAttribute('href', '/login');
    expect(screen.getByRole('link', { name: /create an account/i })).toHaveAttribute(
      'href',
      '/register',
    );
  });

  it('P1-WEB-005 shows live status from the configured API', async () => {
    stubReachableApi();
    await renderHome();

    expect(await screen.findByText('All systems operational')).toBeInTheDocument();
  });

  it('P1-WEB-002 contains no fake product features', async () => {
    stubReachableApi();
    await renderHome();

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(/All systems operational/);
    });
    expect(document.querySelectorAll('input[type="password"]')).toHaveLength(0);
    expect(document.querySelectorAll('form')).toHaveLength(0);
    // The stale feature lists are gone from the public landing.
    expect(screen.queryByRole('heading', { name: /available in this release/i })).toBeNull();
    expect(screen.queryByRole('heading', { name: /not available yet/i })).toBeNull();
  });

  it('redirects a signed-in visitor to the dashboard', async () => {
    stubReachableApi();
    meMock.mockResolvedValue({ ok: true, data: {} });
    await HomePage();
    expect(redirectMock).toHaveBeenCalledWith('/dashboard');
  });
});
describe('not-found page (P1-WEB)', () => {
  it('P1-WEB-008 renders a not-found surface with a route back', () => {
    render(<NotFound />);

    expect(screen.getByRole('heading', { name: /page not found/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /return to the platform overview/i })).toHaveAttribute(
      'href',
      '/',
    );
  });
});

describe('error boundary (P1-WEB)', () => {
  it('P1-WEB-009 renders a recovery surface without leaking the error message', () => {
    const error = new Error('connect ECONNREFUSED 10.0.0.5:5432 user=saas_app');
    const reset = vi.fn();

    render(<RouteError error={Object.assign(error, { digest: 'digest-abc123' })} reset={reset} />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/something went wrong/i);
    expect(alert).toHaveTextContent(/digest-abc123/);
    expect(alert.textContent).not.toContain('ECONNREFUSED');
    expect(alert.textContent).not.toContain('saas_app');
  });

  it('P1-WEB-009 the reset control is an accessible button', () => {
    render(<RouteError error={new Error('boom')} reset={vi.fn()} />);

    expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument();
  });
});

// The real AppNav is an async server component that reads the session; the shell tests only need a synchronous stand-in.
vi.mock('@/components/app-nav', () => ({ AppNav: () => <nav aria-label="Primary" /> }));

describe('application shell accessibility (P1-WEB)', () => {
  it('P1-WEB-012 provides a skip link, a main landmark, and a language attribute', async () => {
    const { default: RootLayout } = await import('@/app/layout');
    const html = renderToStaticMarkup(
      RootLayout({
        children: <p>content</p>,
      }),
    );

    expect(html).toContain('lang="en"');
    expect(html).toContain('Skip to main content');
    expect(html).toContain('href="#main-content"');
    expect(html).toContain('id="main-content"');
    expect(html).toContain('<main');
    expect(html).toContain('<footer');
  });

  it('P1-WEB-003 the shell is responsive rather than fixed-width', async () => {
    const { default: RootLayout } = await import('@/app/layout');
    const html = renderToStaticMarkup(RootLayout({ children: <p>content</p> }));

    // Mobile-first: base padding, then larger spacing at the sm breakpoint.
    expect(html).toMatch(/max-w-5xl/);
    expect(html).toMatch(/sm:px-6/);
  });
});
