import { LoadingState } from '@/components/state-view';

/** Route-level loading state for a workspace. */
export default function WorkspaceLoading() {
  return <LoadingState what="Loading workspace…" />;
}
