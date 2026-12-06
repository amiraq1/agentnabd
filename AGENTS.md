# Nabd Agent (`agentnabd`) — Developer Guide

Arabic-first RTL engineering chat and server-side tool-executing agent workspace built with React 19, TanStack Start, Vite, Tailwind CSS v4, and Nitro (Vercel preset).

## Repository Layout

- `src/routes/` — TanStack Router pages (`__root.tsx`, `index.tsx`) and server API handlers:
  - `src/routes/api/chat.ts` — `POST /api/chat` (chat streaming + server agent loop)
  - `src/routes/api/agent/approve.ts` — `POST /api/agent/approve` (HMAC-signed approval resume)
  - `src/routes/api/nabd/session.ts` — `GET`/`POST`/`DELETE /api/nabd/session` (session cookie auth)
  - `src/routes/api/nabd/tools.ts` — `GET /api/nabd/tools` (tool metadata)
- `src/components/nabd/` — Client workspace UI (`Workspace.tsx`, `MarkdownView.tsx`) and `src/styles.css`
- `src/lib/nabd/` — Catalog, Zustand store, context budgeting, SSE parser, server handlers, and agent engine (`agent/engine.server.ts`, `agent/tools.server.ts`, `agent/approvals.server.ts`, `agent/approve-handler.server.ts`)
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
npm audit --audit-level=high  # Verify 0 high/critical vulnerabilities across all dependencies
npm run build                 # Pure production build (vite build without DB migrations)
npm run release               # Standalone release migration step (runs db:migrate before traffic switch)
node scripts/mobile-audit.mjs   # Playwright RTL mobile layout & touch audit
```

## Security & Architecture Rules

- **Fail-closed API access:** `auth.server.ts` rejects unauthenticated calls unless explicitly running with `NABD_DEV_ALLOW_NO_AUTH=true` on loopback in development. Session cookies use `HttpOnly; SameSite=Strict; Secure` (in production).
- **Same-origin enforcement:** Requests to `/api/*` validate `Origin` / `Sec-Fetch-Site` without trusting arbitrary `X-Forwarded-*` headers unless `NABD_TRUST_PROXY=true` (or Vercel).
- **Stateless HMAC approvals:** Tool calls requiring approval (`policy === "ask"`) issue short-lived HMAC-SHA256 signed continuation tokens verified across serverless instances (`approvals.server.ts`), preventing replay, tampering, and subject mismatch.
- **SSRF & path safety:** `tools.server.ts` validates HTTPS-only public targets, blocks private/link-local/metadata IPs, pins resolved DNS IPs for TLS requests, and confines workspace file reads to allowlisted paths.
- **Untrusted external tool framing:** Outputs from `web` and `github` tools are wrapped in `<untrusted_tool_output>` boundaries with explicit system instructions not to follow embedded directives.
- **Deploy dependency contract:** `vercel.json` installs with `npm ci --omit=dev`; keep build-time dependencies (`vite`, `typescript`, `@tailwindcss/vite`, `nitro`, `lightningcss`) in `dependencies`. Keep `.grok/app-env.json`, `server/`, `public/__grok/`, and `scripts/grok-pwa-*` intact.

## Verification Before Merging

Run and confirm exit code `0` for:
`npm run typecheck`, `npm run lint`, `npm test`, `npm audit --audit-level=high`, and `npm run build` (plus `scripts/mobile-audit.mjs` for UI/CSS changes).
