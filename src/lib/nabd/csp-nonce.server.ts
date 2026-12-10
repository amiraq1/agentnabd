/**
 * Per-request CSP nonce, carried from the Nitro middleware to the TanStack
 * Start render in AsyncLocalStorage.
 *
 * Flow: `server/middleware/csp-nonce.ts` generates one nonce per request,
 * runs the downstream handler inside `runWithCspNonce`, and stamps the
 * matching `script-src 'nonce-…'` header on the response. `src/router.tsx`
 * reads the same value via `getCspNonce()` and passes it as `ssr.nonce`, so
 * TanStack stamps `nonce="…"` on its SSR inline scripts (bootstrap +
 * stream boundary) and emits the `csp-nonce` meta the client bundle reads
 * back for scripts it injects during hydration/navigation.
 *
 * SERVER-ONLY: imports `node:async_hooks` / `node:crypto`. The `.server.ts`
 * suffix marks it as such, and `router.tsx` imports it only behind an
 * `import.meta.env.SSR` guard (dynamic import), so the bundler drops this
 * branch — and the node imports — from the client bundle.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";

/**
 * The store MUST be a globalThis singleton keyed by `Symbol.for`, not a
 * module-level `new AsyncLocalStorage()`: Nitro bundles `server/` code and
 * the TanStack SSR code as two separate graphs, so this source module is
 * instantiated twice — the middleware would write the nonce into one
 * instance while `getRouter()` reads from the other, and the render would
 * silently get `undefined` (verified in the built output: one
 * `new AsyncLocalStorage()` in `index.mjs`, another in
 * `_ssr/csp-nonce.server-*.mjs`). A `Symbol.for` key on globalThis
 * collapses both copies onto the same store. Same pattern TanStack Start
 * uses for its own start-storage-context.
 */
const STORAGE_KEY = Symbol.for("nabd.csp-nonce-storage");
const globalWithStore = globalThis as typeof globalThis & {
  [STORAGE_KEY]?: AsyncLocalStorage<string>;
};
if (!globalWithStore[STORAGE_KEY]) {
  globalWithStore[STORAGE_KEY] = new AsyncLocalStorage<string>();
}
const storage = globalWithStore[STORAGE_KEY] as AsyncLocalStorage<string>;

/** 128-bit nonce, base64 — the only alphabet CSP nonce values may use. */
export function randomNonce(): string {
  return randomBytes(16).toString("base64");
}

/** Run `fn` with `nonce` as the current request's CSP nonce. */
export function runWithCspNonce<T>(nonce: string, fn: () => T): T {
  return storage.run(nonce, fn);
}

/** The current request's nonce, or `undefined` outside a request (client). */
export function getCspNonce(): string | undefined {
  return storage.getStore();
}
