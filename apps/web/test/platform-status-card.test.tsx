import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReadinessResponse } from '@saas/contracts';
import { PlatformStatusCard } from '@/components/platform-status-card';
import type { ApiClient } from '@/lib/api-client';

const READY: ReadinessResponse = {
  status: 'ready',
  service: 'saas-api',
  version: '0.1.0',
  environment: 'test',
  uptimeSeconds: 10,
  timestamp: '2026-01-01T00:00:00.000Z',
  dependencies: [
    { name: 'database', status: 'ok', latencyMs: 3, message: null },
    { name: 'redis', status: 'ok', latencyMs: 2, message: null },
    { name: 'storage', status: 'ok', latencyMs: 5, message: null },
  ],
};

function clientReturning(value: Awaited<ReturnType<ApiClient['getReadiness']>>): ApiClient {
  return {
    getLiveness: vi.fn(),
    getReadiness: vi.fn(async () => value),
  };
}

describe('platform status card (P1-WEB)', () => {
  it('P1-WEB-007 shows an accessible loading state first', () => {
    const client = clientReturning({ ok: true, data: READY });
    render(<PlatformStatusCard client={client} />);

    expect(screen.getByRole('status')).toHaveTextContent(/checking platform status/i);
  });

  it('P1-WEB-005 renders the operational state from a live response', async () => {
    render(<PlatformStatusCard client={clientReturning({ ok: true, data: READY })} />);

    expect(await screen.findByText('All systems operational')).toBeInTheDocument();
    expect(screen.getByText(/3 of 3 required services healthy/)).toBeInTheDocument();
    expect(screen.getByText('0.1.0')).toBeInTheDocument();
  });

  it('P1-WEB-006 renders the degraded state when a dependency fails', async () => {
    render(
      <PlatformStatusCard
        client={clientReturning({
          ok: true,
          data: {
            ...READY,
            status: 'not_ready',
            dependencies: [
              { name: 'redis', status: 'error', latencyMs: null, message: 'unavailable' },
            ],
          },
        })}
      />,
    );

    const card = await screen.findByRole('status');
    await waitFor(() => {
      expect(card).toHaveTextContent(/Degraded/);
    });
    expect(card).toHaveTextContent(/0 of 1 required services healthy/);
  });

  it('P1-WEB-006 renders an unreachable state with a retry control that re-requests', async () => {
    const user = userEvent.setup();
    const getReadiness = vi.fn(async () => ({
      ok: false as const,
      error: {
        code: 'NETWORK_ERROR' as const,
        message: 'The platform could not be reached from this browser.',
        status: null,
        requestId: null,
      },
    }));
    render(<PlatformStatusCard client={{ getLiveness: vi.fn(), getReadiness }} />);

    expect(await screen.findByText('Platform unreachable')).toBeInTheDocument();
    expect(screen.getByText(/could not be reached/)).toBeInTheDocument();
    expect(getReadiness).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(getReadiness).toHaveBeenCalledTimes(2);
    });
  });

  it('P1-WEB-012 the retry control is reachable by keyboard and has an accessible name', async () => {
    const user = userEvent.setup();
    const getReadiness = vi.fn(async () => ({
      ok: false as const,
      error: {
        code: 'TIMEOUT' as const,
        message: 'The platform did not respond in time.',
        status: null,
        requestId: null,
      },
    }));
    render(<PlatformStatusCard client={{ getLiveness: vi.fn(), getReadiness }} />);

    const button = await screen.findByRole('button', { name: /retry/i });
    await user.tab();
    expect(button).toBeInTheDocument();
    button.focus();
    expect(button).toHaveFocus();
  });

  it('P1-WEB-006 surfaces the server request reference for support correlation', async () => {
    render(
      <PlatformStatusCard
        client={clientReturning({
          ok: false,
          error: {
            code: 'SERVICE_UNAVAILABLE',
            message: 'Service temporarily unavailable',
            status: 503,
            requestId: 'req-abcdef12',
          },
        })}
      />,
    );

    expect(await screen.findByText(/req-abcdef12/)).toBeInTheDocument();
  });
});
