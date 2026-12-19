/**
 * `web-contract.test.ts` type-checks the real `apps/web/lib` clients under the API's Node-only
 * compiler options (no DOM lib). `lib/csrf.ts` reads `document.cookie` behind a `typeof document`
 * guard; this is the narrowest declaration that satisfies it, without adding the whole DOM lib to
 * the API's global types. It is never present at runtime in Node, which is what the guard expects.
 */
declare const document: { readonly cookie: string } | undefined;
