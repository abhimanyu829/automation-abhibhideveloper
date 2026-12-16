import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LoginForm } from '@/app/login/login-form';
import { RegisterForm } from '@/app/register/register-form';
import { failure, stubSessionClient } from './helpers/stub-session-client';

/**
 * Form behaviour: the branches a happy-path test never reaches.
 *
 * Three states are covered here because they are the ones that are easiest to get wrong
 * in a way a user would notice: an input the shared contract rejects (nothing may be
 * sent), a `429` (no fabricated countdown), and `503 MAIL_UNAVAILABLE` (never "email
 * sent").
 */

const VALID_EMAIL = 'person@example.test';
const VALID_PASSWORD = 'correct horse battery staple';

describe('form validation failure', () => {
  it('P4-WEB-010 blocks a sign-in whose input the shared contract rejects', async () => {
    const user = userEvent.setup();
    const login = vi.fn();
    const client = stubSessionClient({ login });
    render(<LoginForm client={client} navigate={vi.fn()} />);

    await user.type(screen.getByLabelText(/email address/i), 'not-an-email');
    await user.type(screen.getByLabelText(/password/i), 'short');
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    expect(await screen.findByText(/enter a valid email address|valid email/i)).toBeInTheDocument();
    expect(screen.getByText(/at least 12 characters/i)).toBeInTheDocument();
    // Nothing left the browser: the request was never made.
    expect(login).not.toHaveBeenCalled();
  });

  it('P4-WEB-010 reports the field the server rejected', async () => {
    const user = userEvent.setup();
    const login = vi.fn(async () =>
      failure('VALIDATION_ERROR', 400, [{ path: 'email', message: 'Enter a valid email address' }]),
    );
    const client = stubSessionClient({ login });
    render(<LoginForm client={client} navigate={vi.fn()} />);

    await user.type(screen.getByLabelText(/email address/i), VALID_EMAIL);
    await user.type(screen.getByLabelText(/password/i), VALID_PASSWORD);
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    await waitFor(() => {
      expect(login).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(/check the form/i);
    expect(screen.getByText(/enter a valid email address/i)).toBeInTheDocument();
  });
});

describe('rate limited', () => {
  it('P4-WEB-011 shows a rate-limited message with no invented countdown', async () => {
    const user = userEvent.setup();
    const login = vi.fn(async () => failure('RATE_LIMITED', 429));
    const client = stubSessionClient({ login });
    render(<LoginForm client={client} navigate={vi.fn()} />);

    await user.type(screen.getByLabelText(/email address/i), VALID_EMAIL);
    await user.type(screen.getByLabelText(/password/i), VALID_PASSWORD);
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/too many attempts/i);
    // The API does not publish the window, so the UI must not guess at one.
    expect(alert.textContent ?? '').not.toMatch(/\b\d+\s*(seconds?|minutes?|hours?)/i);
    expect(alert.textContent ?? '').not.toMatch(/retry in/i);
  });
});

describe('email delivery unavailable', () => {
  it('P4-WEB-012 says no message was sent when the mail driver is missing', async () => {
    const user = userEvent.setup();
    const register = vi.fn(async () => failure('MAIL_UNAVAILABLE', 503));
    const client = stubSessionClient({ register });
    render(<RegisterForm client={client} navigate={vi.fn()} />);

    await user.type(screen.getByLabelText(/email address/i), VALID_EMAIL);
    await user.type(screen.getByLabelText(/password/i), VALID_PASSWORD);
    await user.click(screen.getByRole('button', { name: /create account/i }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/email delivery is not configured/i);
    expect(alert).toHaveTextContent(/no message was sent/i);
    // The success wording must never appear for this state.
    expect(document.body.textContent ?? '').not.toMatch(/on its way/i);
  });

  it('P4-WEB-012 keeps the success wording for an accepted registration', async () => {
    const user = userEvent.setup();
    const register = vi.fn(async () => ({
      ok: true as const,
      data: { status: 'pending_verification' as const },
    }));
    const client = stubSessionClient({ register });
    render(<RegisterForm client={client} navigate={vi.fn()} />);

    await user.type(screen.getByLabelText(/email address/i), VALID_EMAIL);
    await user.type(screen.getByLabelText(/password/i), VALID_PASSWORD);
    await user.click(screen.getByRole('button', { name: /create account/i }));

    expect(await screen.findByRole('status')).toHaveTextContent(/on its way/i);
  });
});

describe('multi-factor continuation', () => {
  it('P4-WEB-013 sends the user to the challenge page when a second factor is required', async () => {
    const user = userEvent.setup();
    const navigate = vi.fn();
    const login = vi.fn(async () => ({
      ok: true as const,
      data: {
        status: 'mfa_required' as const,
        user: {
          id: '11111111-1111-4111-8111-111111111111',
          email: VALID_EMAIL,
          displayName: null,
          emailVerified: true,
          mfaEnabled: true,
        },
      },
    }));
    const client = stubSessionClient({ login });
    render(<LoginForm client={client} navigate={navigate} />);

    await user.type(screen.getByLabelText(/email address/i), VALID_EMAIL);
    await user.type(screen.getByLabelText(/password/i), VALID_PASSWORD);
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    await waitFor(() => {
      expect(navigate).toHaveBeenCalledWith('/mfa');
    });
  });

  it('P4-WEB-013 reports a suspended account instead of signing in', async () => {
    const user = userEvent.setup();
    const navigate = vi.fn();
    const login = vi.fn(async () => failure('ACCOUNT_SUSPENDED', 403));
    const client = stubSessionClient({ login });
    render(<LoginForm client={client} navigate={navigate} />);

    await user.type(screen.getByLabelText(/email address/i), VALID_EMAIL);
    await user.type(screen.getByLabelText(/password/i), VALID_PASSWORD);
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/account suspended/i);
    expect(navigate).not.toHaveBeenCalled();
  });
});
