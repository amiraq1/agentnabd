# Nabd Agent (`agentnabd`) — Developer Guide

Arabic-first RTL engineering chat and server-side tool-executing agent workspace built with React 19, TanStack Start, Vite, Tailwind CSS v4, and Nitro (Vercel preset).

## Repository Layout

- `src/routes/` — TanStack Router pages (`__root.tsx`, `index.tsx`) and server API handlers:
  - `src/routes/api/chat.ts` — `POST /api/chat` (chat streaming + server agent loop)
  - `src/routes/api/agent/approve.ts` — `POST /api/agent/approve` (DB-backed atomic approval resume)
  - `src/routes/api/nabd/session.ts` — `GET`/`POST`/`DELETE /api/nabd/session` (session cookie auth)
  - `src/routes/api/nabd/tools.ts` — `GET /api/nabd/tools` (authenticated tool catalog metadata)
- `src/components/nabd/` — Client workspace UI (`Workspace.tsx`, `MarkdownView.tsx`) and `src/styles.css`
- `src/lib/nabd/` — Catalog, Zustand store, context budgeting, SSE parser, server handlers, and agent engine (`agent/engine.server.ts`, `agent/pipeline.server.ts`, `agent/tools.server.ts`, `agent/approvals.server.ts`, `agent/approve-handler.server.ts`, `agent/terminal.server.ts`, `agent/mcp-client.server.ts`, `agent/github-write.server.ts`, `agent/secret-gate.server.ts`, `agent/sliding-window-redactor.server.ts`, `agent/ssrf.server.ts`)
- `src/lib/auth/` — Better Auth + PGLite/PostgreSQL session infrastructure
- `server/middleware/` — Nitro runtime middleware (`grok-pwa.ts`)
- `migrations/` — Deterministic SQL migrations executed by `scripts/migrate.mjs` and `src/lib/db.ts`
- `scripts/` — Build env wrapper (`with-app-env.mjs` reading `.grok/app-env.json`), PWA plugin, migrations, and mobile/smoke audit scripts

## Commands

```bash
npm run dev           # Start Vite dev server on 0.0.0.0:8080 via scripts/with-app-env.mjs
npm run typecheck     # TypeScript check (tsc --noEmit)
npm run lint          # ESLint check
npm test              # Node test suites across scripts/ and src/lib/
npm run check:auth    # Compare the dev server's VITE_AUTH_ENABLED with what the next build will use
npm audit --audit-level=high  # Verify 0 high/critical vulnerabilities across all dependencies
npm run build                 # Pure production build (vite build without DB migrations)
npm run release               # Standalone release migration step (runs db:migrate before traffic switch)
node scripts/mobile-audit.mjs   # Playwright RTL mobile layout & touch audit
```

### `scripts/check-auth-invariant.mjs` — what it does and does not check

It verifies **only** that the running dev server and the next `vite build` agree on
`VITE_AUTH_ENABLED`. That single flag decides whether sign-in is rendered, so a
disagreement makes the preview and the built output behave differently.

It does **not** verify that auth is enforced server-side, that tokens are valid, or
that any other environment variable matches. Server-side enforcement is covered by
`npm test` (see `nabd-p1.test.ts`, `nabd-security-hardening-p6.test.ts`). It reads the
dev side from the dev-only `/__app-env` endpoint served by `appEnvPlugin`, and it does
not inspect the built bundle, because Vite inlines the flag and the minifier folds the
comparison away — there is no marker left to read.

## Security & Architecture Rules

- **Fail-closed API access:** `auth.server.ts` rejects unauthenticated calls unless explicitly running with `NABD_DEV_ALLOW_NO_AUTH=true` on loopback in development. Session cookies use `HttpOnly; SameSite=Strict; Secure` (in production).
- **Same-origin enforcement:** Requests to `/api/*` validate `Origin` / `Sec-Fetch-Site` without trusting arbitrary `X-Forwarded-*` headers unless `NABD_TRUST_PROXY=true` (or Vercel).
- **DB-backed approval ledger:** Tool calls requiring approval (`policy === "ask"`) are recorded in the `approvals` table and consumed by a single atomic conditional `UPDATE ... RETURNING` (`approvals.server.ts`), scoped by `user_id`, fingerprinted by `args_hash`, and indexed by `request_id`. There is no signed client token: the browser never receives a capability it could replay.
- **SSRF & path safety:** `tools.server.ts` validates HTTPS-only public targets, blocks private/link-local/metadata IPs, pins resolved DNS IPs for TLS requests, and confines workspace file reads to allowlisted paths.
- **Untrusted external tool framing:** Outputs from `web`, `github`, `terminal`, and `mcp.*` tools are wrapped in `<untrusted_tool_output>` boundaries with explicit system instructions not to follow embedded directives.
- **CSP has no open scheme:** `script-src` carries no `'unsafe-inline'`/`'unsafe-eval'`; the one inline script (`scripts/install-page.html`) is allowed by an explicit `sha256-` hash. `connect-src` and `img-src` list concrete origins only — never a bare `https:`. The policy lives in `src/lib/nabd/csp.ts` (`buildCsp`, single source of truth) and is stamped per request by the Nitro middleware (`server/middleware/csp-nonce.ts`) with a fresh `script-src 'nonce-…'` — it is NOT in `vercel.json` (a static header there would be enforced as the intersection and keep blocking the nonce-bearing TanStack inline scripts). The per-request nonce reaches the TanStack SSR render through `src/lib/nabd/csp-nonce.server.ts` (AsyncLocalStorage singleton on `globalThis`, `Symbol.for("nabd.csp-nonce-storage")`). Adding a provider means editing `src/lib/nabd/csp.ts` **and** the origin list in `nabd-csp-hardening.test.ts` (G7).
- **Deploy dependency contract:** `vercel.json` installs with `npm ci --omit=dev`; keep build-time dependencies (`vite`, `typescript`, `@tailwindcss/vite`, `nitro`, `lightningcss`) in `dependencies`. Keep `.grok/app-env.json`, `server/`, `public/__grok/`, and `scripts/grok-pwa-*` intact.

## Verification Before Merging

Run and confirm exit code `0` for:
`npm run typecheck`, `npm run lint`, `npm test`, `npm audit --audit-level=high`, and `npm run build` (plus `scripts/mobile-audit.mjs` for UI/CSS changes).
