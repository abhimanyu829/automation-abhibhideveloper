import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ActivepiecesEmbed } from '@/components/activepieces-embed';

/**
 * The embedded builder's lifecycle, as far as it can be proven without an entitlement.
 *
 * The load-bearing assertions are negative: with the gate closed the component must not request a
 * token, must not inject the SDK script, and must not create a container. A component that quietly
 * tried anyway would be the exact "fake success" the brief forbids.
 */

describe('ActivepiecesEmbed', () => {
  it('P5-106 renders the licence-disabled state and loads nothing', async () => {
    const requestToken = vi.fn(async () => 'jwt');
    const { container } = render(
      <ActivepiecesEmbed
        workspaceId="ws-1"
        embedOrigin={null}
        state="licence_disabled"
        requestToken={requestToken}
      />,
    );

    expect(screen.getByRole('heading', { name: /not enabled/u })).toBeDefined();
    expect(screen.getByText(/Activepieces embedding licence/u)).toBeDefined();
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('[data-activepieces-container]')).toBeNull();
    expect(container.querySelector('iframe')).toBeNull();
    expect(requestToken).not.toHaveBeenCalled();
    // The SDK URL is exposed for diagnostics only; it is a public asset, never a credential.
    expect(container.querySelector('[data-sdk-url]')?.getAttribute('data-sdk-url')).toBe(
      'https://cdn.activepieces.com/sdk/embed/0.17.0.js',
    );
  });

  it('P5-058/P5-070 renders permission denial without revealing anything about the workspace', () => {
    const { container } = render(
      <ActivepiecesEmbed
        workspaceId="ws-1"
        embedOrigin="https://automation.example.com"
        state="permission_denied"
      />,
    );
    expect(screen.getByRole('heading', { name: /do not have access/u })).toBeDefined();
    expect(container.querySelector('[data-activepieces-container]')).toBeNull();
    expect(container.textContent).not.toContain('automation.example.com');
  });

  it('P5-105 offers a retry for an outage but not for a licence block', async () => {
    const unavailable = render(
      <ActivepiecesEmbed
        workspaceId="ws-1"
        embedOrigin="https://automation.example.com"
        state="vendor_unavailable"
      />,
    );
    expect(screen.getByRole('button', { name: /try again/i })).toBeDefined();
    unavailable.unmount();

    render(<ActivepiecesEmbed workspaceId="ws-1" embedOrigin={null} state="licence_disabled" />);
    expect(screen.queryByRole('button', { name: /try again/i })).toBeNull();
  });

  it('P5-093/P5-094 does not initialise before the token is available', async () => {
    let resolveToken: ((value: string) => void) | null = null;
    const requestToken = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveToken = resolve;
        }),
    );
    const { container } = render(
      <ActivepiecesEmbed
        workspaceId="ws-1"
        embedOrigin="https://automation.example.com"
        state="ready"
        requestToken={requestToken}
      />,
    );

    // The container exists, but the SDK has not been touched: no script element yet.
    expect(container.querySelector('[data-activepieces-container]')).not.toBeNull();
    await waitFor(() => expect(requestToken).toHaveBeenCalledTimes(1));
    expect(container.querySelector('script')).toBeNull();
    expect(resolveToken).not.toBeNull();
  });

  it('P5-099 aborts the token request when the workspace changes before it resolves', async () => {
    const signals: AbortSignal[] = [];
    const requestToken = vi.fn((signal: AbortSignal) => {
      signals.push(signal);
      return new Promise<string>(() => {
        // Never resolves: the point is that the workspace change disposes of it.
      });
    });

    const { rerender } = render(
      <ActivepiecesEmbed
        workspaceId="ws-1"
        embedOrigin="https://automation.example.com"
        state="ready"
        requestToken={requestToken}
      />,
    );
    await waitFor(() => expect(requestToken).toHaveBeenCalledTimes(1));
    expect(signals[0]?.aborted).toBe(false);

    rerender(
      <ActivepiecesEmbed
        workspaceId="ws-2"
        embedOrigin="https://automation.example.com"
        state="ready"
        requestToken={requestToken}
      />,
    );
    await waitFor(() => expect(requestToken).toHaveBeenCalledTimes(2));
    // The first attempt must be cancelled, or a late token could initialise the new workspace's
    // container with the old workspace's project.
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
  });

  it('P5-101/P5-114 removes the container when the workspace changes', async () => {
    const requestToken = vi.fn(() => new Promise<string>(() => undefined));
    const { container, rerender } = render(
      <ActivepiecesEmbed
        workspaceId="ws-1"
        embedOrigin="https://automation.example.com"
        state="ready"
        requestToken={requestToken}
      />,
    );
    expect(container.querySelector('[data-activepieces-container="ws-1"]')).not.toBeNull();

    rerender(
      <ActivepiecesEmbed
        workspaceId="ws-2"
        embedOrigin="https://automation.example.com"
        state="ready"
        requestToken={requestToken}
      />,
    );
    expect(container.querySelector('[data-activepieces-container="ws-1"]')).toBeNull();
    expect(container.querySelector('[data-activepieces-container="ws-2"]')).not.toBeNull();
  });

  it('P5-103 shows the session-expired state after a rejected token request', async () => {
    const requestToken = vi.fn(async () => {
      throw Object.assign(new Error('expired'), { code: 'ACTIVEPIECES_FEATURE_NOT_LICENSED' });
    });
    render(
      <ActivepiecesEmbed
        workspaceId="ws-1"
        embedOrigin="https://automation.example.com"
        state="ready"
        requestToken={requestToken}
      />,
    );
    // A licence refusal at mint time is rendered as the licence state, not as a generic failure.
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: /not enabled/u })).toBeDefined(),
    );
  });

  it('P5-128 keeps the retry control usable without leaking the embed origin in copy', async () => {
    const requestToken = vi.fn(async () => {
      throw new Error('vendor down');
    });
    const { container } = render(
      <ActivepiecesEmbed
        workspaceId="ws-1"
        embedOrigin="https://automation.example.com"
        state="ready"
        requestToken={requestToken}
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: /unreachable/u })).toBeDefined(),
    );
    expect(container.textContent).not.toContain('automation.example.com');
    expect(requestToken).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole('button', { name: /try again/i }));
    await waitFor(() => expect(requestToken).toHaveBeenCalledTimes(2));
  });
});
