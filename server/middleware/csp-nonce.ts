/**
 * Per-request Content-Security-Policy (Nitro middleware).
 *
 * Generates one cryptographically random nonce per request, makes it
 * available to the TanStack Start SSR render via AsyncLocalStorage (see
 * `src/lib/nabd/csp-nonce.server.ts`), and stamps the matching policy on
 * the response. The nonce in the header MUST equal the nonce TanStack stamps
 * on its inline scripts (`ssr.nonce` in `src/router.tsx`); a mismatch means
 * the browser blocks the app's own bootstrap script and React unmounts the
 * whole SSR tree (blank page — the incident this fixes).
 *
 * Why here and not `vercel.json`: static Vercel headers cannot carry a
 * per-request nonce, and a response with TWO Content-Security-Policy headers
 * is enforced as their intersection — a static header without the nonce
 * would keep blocking the nonce-bearing scripts. So `vercel.json` carries no
 * CSP header at all (guarded by the G7 test) and this middleware owns it.
 *
 * Ordering: this middleware wraps `next()`, so it covers every response the
 * TanStack handler produces. Responses the PWA middleware returns directly
 * (install page, manifest) never reach `next()`; those set the header
 * themselves in `server/middleware/grok-pwa.ts` from the same builder.
 */
import { buildCsp } from "../../src/lib/nabd/csp.ts";
import { randomNonce, runWithCspNonce } from "../../src/lib/nabd/csp-nonce.server.ts";

interface CspEvent {
  url: URL;
  req: { method: string; headers: Headers };
}

export default async function cspNonceMiddleware(
  _event: CspEvent,
  next: () => unknown | Promise<unknown>,
): Promise<unknown> {
  const nonce = randomNonce();
  const result = await runWithCspNonce(nonce, () => next());
  if (result instanceof Response) {
    result.headers.set("Content-Security-Policy", buildCsp(nonce));
  }
  return result;
}
