/**
 * Navigation helpers.
 *
 * These are injected into every interactive component so that tests can assert what a
 * form would do without jsdom attempting a real navigation. A hard navigation is used
 * on purpose: after a mutation the server-rendered page must be re-fetched, and the
 * smallest correct way to guarantee that is a fresh document request. No client-side
 * cache or state library is involved.
 */

/** Sends the browser to an application path. */
export type Navigator = (path: string) => void;

/** Re-requests the current document. */
export type Reloader = () => void;

export const hardNavigate: Navigator = (path) => {
  window.location.assign(path);
};

export const hardReload: Reloader = () => {
  window.location.reload();
};
