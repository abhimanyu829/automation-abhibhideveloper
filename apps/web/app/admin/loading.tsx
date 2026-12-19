import { LoadingState } from '@/components/state-view';

/** Route-level loading state for the staff overview. */
export default function AdminLoading() {
  return <LoadingState what="Loading platform overview…" />;
}
