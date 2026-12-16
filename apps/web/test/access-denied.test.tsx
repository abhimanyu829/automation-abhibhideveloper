import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { FailureView } from '@/components/state-view';
import { toUiFailure } from '@/lib/session-errors';

/**
 * Denial views must not confirm that a resource exists.
 *
 * The realistic leak is not a template that prints the name on purpose — it is a server
 * message or validation detail that happens to contain one and gets rendered through a
 * generic error branch. These tests drive exactly that: every failure is built with the
 * resource name *inside* the server-provided message and detail, and the rendered output
 * must still not contain it.
 */

/** A name that cannot appear by coincidence in any correct copy. */
const TENANT_NAME = 'Acme Rocket Surgery LLC';
const WORKSPACE_NAME = 'Quarterly Revenue Automation';

function forbiddenWith(message: string, path: string, detail: string) {
  return toUiFailure({
    code: 'FORBIDDEN',
    message,
    status: 403,
    requestId: 'req-forbidden-0001',
    details: [{ path, message: detail }],
  });
}

describe('access-denied view', () => {
  it('P4-WEB-020 renders an access-denied state without printing the tenant name', () => {
    const failure = forbiddenWith(
      `You are not permitted to view ${TENANT_NAME}`,
      'tenant',
      `${TENANT_NAME} is restricted`,
    );

    render(<FailureView failure={failure} />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/access denied/i);
    expect(alert.textContent ?? '').not.toContain(TENANT_NAME);
    expect(document.body.textContent ?? '').not.toContain(TENANT_NAME);
    expect(document.body.textContent ?? '').not.toContain('restricted');
  });

  it('P4-WEB-020 renders a not-a-member state without printing the workspace name', () => {
    const failure = toUiFailure({
      code: 'MEMBERSHIP_REQUIRED',
      message: `You are not a member of ${WORKSPACE_NAME}`,
      status: 403,
      requestId: 'req-member-0002',
      details: [{ path: 'workspace', message: `${WORKSPACE_NAME} requires membership` }],
    });

    render(<FailureView failure={failure} />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/not a member/i);
    expect(alert.textContent ?? '').not.toContain(WORKSPACE_NAME);
    expect(alert.textContent ?? '').not.toContain('requires membership');
  });

  it('P4-WEB-020 keeps the request reference so support can correlate the denial', () => {
    const failure = forbiddenWith(`Denied for ${TENANT_NAME}`, 'tenant', 'denied');

    render(<FailureView failure={failure} />);

    expect(screen.getByRole('alert')).toHaveTextContent(/req-forbidden-0001/);
  });

  it('P4-WEB-020 does not print the resource name for a 404 either', () => {
    const failure = toUiFailure({
      code: 'NOT_FOUND',
      message: `${TENANT_NAME} does not exist`,
      status: 404,
      requestId: null,
    });

    render(<FailureView failure={failure} />);

    expect(screen.getByRole('alert')).toHaveTextContent(/not found/i);
    expect(document.body.textContent ?? '').not.toContain(TENANT_NAME);
  });
});

describe('failure state coverage', () => {
  it('P4-WEB-021 renders every documented state as a distinct branch', () => {
    const cases: readonly {
      readonly code: Parameters<typeof toUiFailure>[0]['code'];
      readonly expect: RegExp;
    }[] = [
      { code: 'UNAUTHENTICATED', expect: /session expired|sign in/i },
      { code: 'SESSION_EXPIRED', expect: /session expired/i },
      { code: 'ACCOUNT_SUSPENDED', expect: /account suspended/i },
      { code: 'EMAIL_UNVERIFIED', expect: /confirm your email/i },
      { code: 'MEMBERSHIP_REQUIRED', expect: /not a member/i },
      { code: 'FORBIDDEN', expect: /access denied/i },
      { code: 'INVALID_CREDENTIALS', expect: /sign-in failed/i },
      { code: 'RATE_LIMITED', expect: /too many attempts/i },
      { code: 'MAIL_UNAVAILABLE', expect: /email delivery is not configured/i },
      { code: 'INVITATION_INVALID', expect: /no longer valid/i },
      { code: 'NOT_FOUND', expect: /not found/i },
      { code: 'VALIDATION_ERROR', expect: /check the form/i },
      { code: 'CONFLICT', expect: /change not applied/i },
      { code: 'SERVICE_UNAVAILABLE', expect: /platform unavailable/i },
      { code: 'MFA_INVALID', expect: /code not accepted/i },
    ];

    for (const testCase of cases) {
      const failure = toUiFailure({
        code: testCase.code,
        message: 'Server message that must not be rendered verbatim.',
        status: 400,
        requestId: null,
      });
      const { unmount } = render(<FailureView failure={failure} />);

      const alert = screen.getByRole('alert');
      expect(alert.textContent ?? '').toMatch(testCase.expect);
      // A server sentence is never echoed for these states.
      expect(alert.textContent ?? '').not.toContain('must not be rendered verbatim');
      unmount();
    }
  });

  it('P4-WEB-021 reports an unreadable response without inventing content', () => {
    const failure = toUiFailure({
      code: 'INVALID_RESPONSE',
      message: 'raw payload',
      status: 200,
      requestId: null,
    });

    render(<FailureView failure={failure} />);

    expect(screen.getByRole('alert')).toHaveTextContent(/unexpected response/i);
  });
});
