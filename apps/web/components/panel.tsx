import type { ReactNode } from 'react';

export interface PanelProps {
  readonly title: string;
  readonly description?: string;
  readonly children: ReactNode;
}

/** Bordered content block used across the shell. */
export function Panel({ title, description, children }: PanelProps) {
  return (
    <section className="rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-surface)] p-5 shadow-sm sm:p-6">
      <h2 className="m-0 text-base font-semibold tracking-tight">{title}</h2>
      {description === undefined ? null : (
        <p className="mt-2 mb-0 text-sm text-[var(--color-ink-muted)]">{description}</p>
      )}
      <div className="mt-4">{children}</div>
    </section>
  );
}
