import { LoadingState } from '@/components/state-view';

/** Route-level loading state for the dashboard. */
export default function DashboardLoading() {
  return <LoadingState what="Loading dashboard…" />;
}
