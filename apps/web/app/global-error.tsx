'use client';

/**
 * Root error boundary, used when the layout itself fails to render.
 *
 * It must supply its own <html> and <body> because the root layout is gone, and
 * it deliberately renders no error detail.
 */
export default function GlobalError({
  error,
  reset,
}: {
  readonly error: Error & { readonly digest?: string };
  readonly reset: () => void;
}) {
  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontFamily: 'system-ui, sans-serif',
          background: '#f6f7f9',
          color: '#14181f',
        }}
      >
        <main style={{ maxWidth: '32rem', padding: '2rem' }}>
          <h1 style={{ marginTop: 0, fontSize: '1.5rem' }}>Application error</h1>
          <p style={{ fontSize: '0.875rem', color: '#5b6472' }}>
            The application could not start. Please try again.
          </p>
          {error.digest === undefined ? null : (
            <p style={{ fontSize: '0.75rem', color: '#5b6472' }}>
              Reference: <code>{error.digest}</code>
            </p>
          )}
          <button
            type="button"
            onClick={reset}
            style={{
              marginTop: '1rem',
              padding: '0.375rem 0.75rem',
              borderRadius: '0.375rem',
              border: 'none',
              background: '#14181f',
              color: '#ffffff',
              fontSize: '0.875rem',
              cursor: 'pointer',
            }}
          >
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
