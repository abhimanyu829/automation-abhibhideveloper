import { LoadingState } from '@/components/state-view';

/** Route-level loading state for an organization. */
export default function TenantLoading() {
  return <LoadingState what="Loading organization…" />;
}
