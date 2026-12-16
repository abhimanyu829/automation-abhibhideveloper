import { LoadingState } from '@/components/state-view';

/** Route-level loading state for the tenant list. */
export default function TenantsLoading() {
  return <LoadingState what="Loading organizations…" />;
}
