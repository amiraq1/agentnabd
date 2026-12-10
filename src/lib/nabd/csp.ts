/**
 * Content-Security-Policy — single source of truth for the policy string.
 *
 * The policy used to live as a static header in `vercel.json`. It moved here
 * because a per-request nonce cannot be expressed in static Vercel headers,
 * and a static CSP header would be sent *in addition to* the dynamic one —
 * browsers enforce every CSP header on a response (intersection), so the
 * static one would keep blocking the nonce-bearing inline scripts. The
 * `vercel.json` must therefore carry NO Content-Security-Policy header at
 * all (guarded by the G7 test); the Nitro middleware
 * (`server/middleware/csp-nonce.ts`) stamps the header from `buildCsp` on
 * every response instead.
 *
 * Pure module — no node imports — so the G7 tests and the Nitro middleware
 * can both consume it.
 */

/**
 * sha256 of the inline `<script>` in `scripts/install-page.html` (the
 * `/?install=1` Home Screen tutorial served by the PWA middleware). The
 * install page is served outside the TanStack render, so its script cannot
 * carry the per-request nonce; the hash keeps it allowed. The G7 test
 * recomputes this hash from the file and fails loudly if the script changes
 * without the hash being updated here.
 */
export const INSTALL_PAGE_SCRIPT_HASH =
  "'sha256-NsbLPjQnXSUWeMvQnU5FNZMktRjDX9FGWc0Z8gNIN3Y='";

/**
 * Build the full policy for one request. `nonce` must be the same value
 * that TanStack Start stamps on the SSR inline scripts (`ssr.nonce` in
 * `src/router.tsx`) — a mismatch means the browser blocks the app's own
 * bootstrap script and React unmounts the whole SSR tree (blank page).
 */
export function buildCsp(nonce: string): string {
  return (
    "default-src 'self'; " +
    `script-src 'self' 'nonce-${nonce}' ${INSTALL_PAGE_SCRIPT_HASH} https://grok.com; ` +
    "script-src-attr 'none'; " +
    "style-src 'self' 'unsafe-inline'; " +
    "font-src 'self' data:; " +
    "img-src 'self' data: https://agent.amiraq.org; " +
    "connect-src 'self' https://api.openai.com https://api.unorouter.com https://openrouter.ai https://mcp.parallel.ai https://api.firecrawl.dev https://api.tavily.com https://api.github.com https://gate.app-builder-testing.com; " +
    "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; worker-src 'self'; manifest-src 'self'; upgrade-insecure-requests"
  );
}
