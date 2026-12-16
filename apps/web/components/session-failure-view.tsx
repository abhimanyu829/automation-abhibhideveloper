import { redirect } from 'next/navigation';
import { FailureView } from './state-view';
import { loginPathFor, requiresLoginRedirect, type UiFailure } from '@/lib/session-errors';

/**
 * Renders the state for a session-dependent page.
 *
 * The redirect for an absent or expired session lives here rather than in each page, so
 * a new page cannot accidentally render an empty shell to a signed-out visitor. Every
 * other failure is rendered as its own branch by `FailureView`.
 */
export function SessionFailureView({ failure }: { readonly failure: UiFailure }) {
  if (requiresLoginRedirect(failure.kind)) {
    redirect(loginPathFor(failure.kind));
  }
  return <FailureView failure={failure} />;
}
