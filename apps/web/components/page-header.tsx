import type { ReactNode } from 'react';

/** Page heading block. Shared so every page introduced a single `h1`. */
export function PageHeader({
  title,
  description,
  children,
}: {
  readonly title: string;
  readonly description?: string;
  readonly children?: ReactNode;
}) {
  return (
    <header className="flex flex-col gap-2">
      <h1 className="m-0 text-2xl font-semibold tracking-tight sm:text-3xl">{title}</h1>
      {description === undefined ? null : (
        <p className="m-0 max-w-2xl text-sm leading-relaxed text-[var(--color-ink-muted)]">
          {description}
        </p>
      )}
      {children === undefined ? null : <div className="mt-1">{children}</div>}
    </header>
  );
}
