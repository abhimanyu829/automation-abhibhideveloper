import { LoadingState } from '@/components/state-view';

/** Route-level loading state, rendered while the server component resolves its request. */
export default function AccountLoading() {
  return <LoadingState what="Loading your account…" />;
}
