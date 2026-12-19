'use client';

import RouteError, { type RouteErrorProps } from '../error';

/** Dashboard error boundary: reuses the shared route boundary, which never renders the raw error. */
export default function DashboardError(props: RouteErrorProps) {
  return <RouteError {...props} />;
}
