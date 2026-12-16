import { LoadingState } from '@/components/state-view';

/** Route-level loading state for the workspace list. */
export default function WorkspacesLoading() {
  return <LoadingState what="Loading workspaces…" />;
}
