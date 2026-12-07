/**
 * Regression suite for Phase 6 security extractions (F-03, F-05, F-06, F-07, F-08, P3-02):
 * - F-03: Multi-user token identities (NABD_ACCESS_TOKENS) + fail-closed invalid config + secret scrubbing
 * - F-05: Server-side session revocation (sid) on logout + Postgres fail-closed on DB outage
 * - F-06: vercel.json CSP & --ignore-scripts hardening
 * - F-07: Host / X-Forwarded-Host origin trust hardening in production
 * - F-08: Loopback preview embedder origin disabled outside DEV by default
 * - P3-02: Unified DB URL conflict/validation & secret redaction for POSTGRES_URL/NEON_DATABASE_URL
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import {
  NABD_SESSION_COOKIE,
  authorizeApiRequest,
  createSessionRevocationStore,
  createSignedSessionToken,
  parseAccessTokenConfig,
} from "./auth.server.ts";
import {
  collectAllowedOrigins,
  isSameOriginRequest,
  redactSecretsInText,
} from "./chat.server.ts";
import { resolveDbConfig } from "./db-config.server.ts";
import { scanTextForSecrets } from "./agent/secret-gate.server.ts";
import { handleSessionDelete, handleSessionPost } from "./session-handlers.server.ts";
import { isGrokEmbedderOrigin } from "../preview-embedder-origin.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "../../..");
const MIGRATION_0003_PATH = resolve(REPO_ROOT, "migrations/0003_session_revocations.sql");
const VERCEL_JSON_PATH = resolve(REPO_ROOT, "vercel.json");
const ORIGIN = "https://nabd.example";

function extractCookiePair(setCookieHeader: string | null): string {
  assert.ok(setCookieHeader, "Expected Set-Cookie header");
  return setCookieHeader.split(";", 1)[0]!;
}

describe("Security Hardening Extractions (F-03, F-05, F-06, F-07, F-08, P3-02)", () => {
  it("F-03: enforces per-user NABD_ACCESS_TOKENS identities, fails closed on invalid config, and scrubs user tokens", async () => {
    const env: NodeJS.ProcessEnv = {
      NABD_ACCESS_TOKENS: JSON.stringify({
        alice: "alice-secret-token-1234",
        bob: "bob-secret-token-567890",
      }),
      NABD_ACCESS_TOKEN: "legacy-fallback-ignored",
    };

    const parsed = parseAccessTokenConfig(env);
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.singleUser, false);
      assert.equal(parsed.entries.length, 2);
    }

    // Bearer tokens map to separate per-user subjects
    const aliceBearer = await authorizeApiRequest(
      new Request(`${ORIGIN}/api/chat`, {
        headers: { authorization: "Bearer alice-secret-token-1234" },
      }),
      { env },
    );
    assert.equal(aliceBearer.ok, true);
    if (aliceBearer.ok) assert.equal(aliceBearer.subjectId, "user:alice");

    const bobBearer = await authorizeApiRequest(
      new Request(`${ORIGIN}/api/chat`, {
        headers: { authorization: "Bearer bob-secret-token-567890" },
      }),
      { env },
    );
    assert.equal(bobBearer.ok, true);
    if (bobBearer.ok) assert.equal(bobBearer.subjectId, "user:bob");

    // Legacy fallback token is ignored when NABD_ACCESS_TOKENS is configured
    const legacyAttempt = await authorizeApiRequest(
      new Request(`${ORIGIN}/api/chat`, {
        headers: { authorization: "Bearer legacy-fallback-ignored" },
      }),
      { env },
    );
    assert.equal(legacyAttempt.ok, false);
    if (!legacyAttempt.ok) assert.equal(legacyAttempt.status, 401);

    // Invalid NABD_ACCESS_TOKENS fails closed 503 and NEVER falls back to legacy NABD_ACCESS_TOKEN
    for (const badMulti of [
      "{not-json",
      "{}",
      JSON.stringify({ alice: "too-short" }),
      JSON.stringify({ alice: "alice-secret-token-1234", ALICE: "other-secret-token-1234" }),
      JSON.stringify({ alice: "same-secret-token-1234", bob: "same-secret-token-1234" }),
    ]) {
      const badEnv: NodeJS.ProcessEnv = {
        NABD_ACCESS_TOKENS: badMulti,
        NABD_ACCESS_TOKEN: "legacy-fallback-ignored",
      };
      const badAuth = await authorizeApiRequest(
        new Request(`${ORIGIN}/api/chat`, {
          headers: { authorization: "Bearer legacy-fallback-ignored" },
        }),
        { env: badEnv },
      );
      assert.equal(badAuth.ok, false);
      if (!badAuth.ok) assert.equal(badAuth.status, 503);
    }

    // Secret scrubbing covers individual multi-user tokens
    const leaked = redactSecretsInText("leak alice-secret-token-1234 here", env);
    assert.equal(leaked.includes("alice-secret-token-1234"), false);
    const gate = scanTextForSecrets("bob-secret-token-567890", env);
    assert.equal(gate.ok, false);
  });

  it("F-05: revokes session sid on DELETE /api/nabd/session (DB-backed & local) and fails closed 503 on store outage", async () => {
    const pg = new PGlite();
    await pg.waitReady;
    try {
      await pg.exec(readFileSync(MIGRATION_0003_PATH, "utf8"));
      const sql = Object.assign(async () => [], {
        query: async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => {
          const res = await pg.query<T>(text, params);
          return res.rows;
        },
      });
      const revocationStore = createSessionRevocationStore({ sql: sql as never });

      const env: NodeJS.ProcessEnv = {
        NABD_ACCESS_TOKENS: "alice:alice-secret-token-1234",
        NABD_SESSION_SECRET: "session-hmac-secret-123456",
      };

      const loginRes = await handleSessionPost(
        new Request(`${ORIGIN}/api/nabd/session`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
          },
          body: JSON.stringify({ token: "alice-secret-token-1234" }),
        }),
        {
          env,
          limiter: {
            check: () => ({ allowed: true, retryAfterSec: 0, remaining: 9 }),
            clear: () => {},
            distributed: false,
          },
        },
      );
      assert.equal(loginRes.status, 200);
      const cookie = extractCookiePair(loginRes.headers.get("set-cookie"));
      assert.ok(cookie.startsWith(`${NABD_SESSION_COOKIE}=`));

      // Session is initially active
      const activeAuth = await authorizeApiRequest(
        new Request(`${ORIGIN}/api/chat`, { headers: { cookie } }),
        { env, revocationStore },
      );
      assert.equal(activeAuth.ok, true);
      if (activeAuth.ok) assert.equal(activeAuth.subjectId, "user:alice");

      // Logout revokes sid server-side
      const logoutRes = await handleSessionDelete(
        new Request(`${ORIGIN}/api/nabd/session`, {
          method: "DELETE",
          headers: { origin: ORIGIN, cookie },
        }),
        env,
        { revocationStore },
      );
      assert.equal(logoutRes.status, 200);

      // Replaying the captured cookie is rejected (401)
      const replayedAuth = await authorizeApiRequest(
        new Request(`${ORIGIN}/api/chat`, { headers: { cookie } }),
        { env, revocationStore },
      );
      assert.equal(replayedAuth.ok, false);
      if (!replayedAuth.ok) assert.equal(replayedAuth.status, 401);

      // Store outage fails closed with 503 security_unavailable
      const brokenStore = createSessionRevocationStore({
        sql: async () => {
          throw new Error("DB down");
        },
      });
      const outageAuth = await authorizeApiRequest(
        new Request(`${ORIGIN}/api/chat`, { headers: { cookie } }),
        { env, revocationStore: brokenStore },
      );
      assert.equal(outageAuth.ok, false);
      if (!outageAuth.ok) {
        assert.equal(outageAuth.status, 503);
        assert.equal(outageAuth.code, "security_unavailable");
      }

      // Removed user loses cookie access even if signed with valid secret
      const removedUserCookie = `${NABD_SESSION_COOKIE}=${createSignedSessionToken(
        env.NABD_SESSION_SECRET!,
        { subjectId: "charlie", sessionSecret: env.NABD_SESSION_SECRET },
      )}`;
      const removedAuth = await authorizeApiRequest(
        new Request(`${ORIGIN}/api/chat`, { headers: { cookie: removedUserCookie } }),
        { env, revocationStore },
      );
      assert.equal(removedAuth.ok, false);
      if (!removedAuth.ok) assert.equal(removedAuth.status, 401);
    } finally {
      await pg.close();
    }
  });

  it("F-07: ignores spoofed Host and X-Forwarded-Host headers in production unless NABD_TRUST_HOST_ORIGIN=true", () => {
    const prodEnv: NodeJS.ProcessEnv = {
      NODE_ENV: "production",
      NABD_TRUST_PROXY: "true",
      VERCEL_PROJECT_PRODUCTION_URL: "agent.amiraq.org",
    };

    const spoofedHostReq = new Request("https://agent.amiraq.org/api/chat", {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        host: "evil.example",
        "x-forwarded-host": "evil.example",
      },
    });
    assert.equal(isSameOriginRequest(spoofedHostReq, prodEnv), false);

    const validPlatformReq = new Request("https://agent.amiraq.org/api/chat", {
      method: "POST",
      headers: {
        origin: "https://agent.amiraq.org",
        host: "evil.example",
      },
    });
    assert.equal(isSameOriginRequest(validPlatformReq, prodEnv), true);

    // Explicit NABD_ALLOWED_ORIGINS locks down allowed origins in production
    const lockedEnv: NodeJS.ProcessEnv = {
      NODE_ENV: "production",
      NABD_ALLOWED_ORIGINS: "https://app.example",
    };
    const allowedSet = collectAllowedOrigins(
      new Request("https://other-host.example/api/chat", {
        headers: { host: "spoof.example" },
      }),
      lockedEnv,
    );
    assert.equal(allowedSet.has("https://app.example"), true);
    assert.equal(allowedSet.has("https://spoof.example"), false);
    assert.equal(allowedSet.has("https://other-host.example"), false);

    // Explicit opt-in restores host-origin trust when intended
    const optInAllowed = collectAllowedOrigins(
      new Request("https://internal.example/api/chat", {
        headers: { host: "proxy.example" },
      }),
      { NODE_ENV: "production", NABD_TRUST_HOST_ORIGIN: "true" },
    );
    assert.equal(optInAllowed.has("https://proxy.example"), true);
  });

  it("F-08 & F-06: blocks loopback preview embedder in production and hardens vercel.json CSP & installCommand", () => {
    assert.equal(isGrokEmbedderOrigin("https://grok.com", { allowLoopback: false }), true);
    assert.equal(isGrokEmbedderOrigin("https://sub.grok.com", { allowLoopback: false }), true);
    assert.equal(isGrokEmbedderOrigin("https://grok.com.evil.test", { allowLoopback: false }), false);
    assert.equal(isGrokEmbedderOrigin("http://localhost:8080", { allowLoopback: false }), false);
    assert.equal(isGrokEmbedderOrigin("http://127.0.0.1:8080", { allowLoopback: false }), false);
    assert.equal(isGrokEmbedderOrigin("http://[::1]:8080", { allowLoopback: false }), false);
    assert.equal(isGrokEmbedderOrigin("http://localhost:8080", { allowLoopback: true }), true);

    const vercel = JSON.parse(readFileSync(VERCEL_JSON_PATH, "utf8")) as {
      installCommand: string;
      headers: Array<{ headers: Array<{ key: string; value: string }> }>;
    };
    assert.match(vercel.installCommand, /--ignore-scripts/);
    const csp = vercel.headers[0]?.headers.find((h) => h.key === "Content-Security-Policy")?.value ?? "";
    assert.match(csp, /script-src-attr 'none'/);
    assert.match(csp, /worker-src 'self'/);
    assert.match(csp, /manifest-src 'self'/);
    assert.match(csp, /img-src 'self' data: https:/);
  });

  it("P3-02: resolves DB URLs deterministically, fails closed on conflicting/malformed URLs, and redacts POSTGRES_URL", () => {
    assert.equal(resolveDbConfig({}).backend, "pglite");
    assert.equal(resolveDbConfig({ DATABASE_URL: "   " }).backend, "pglite");

    const single = resolveDbConfig({
      POSTGRES_URL: "postgres://u:super_secret_pw_123@db.example:5432/app",
    });
    assert.equal(single.backend, "postgres");
    assert.equal(single.errors.length, 0);

    const conflict = resolveDbConfig({
      DATABASE_URL: "postgres://u:a@db1.example:5432/app",
      POSTGRES_URL: "postgres://u:b@db2.example:5432/app",
    });
    assert.ok(conflict.errors.length > 0);

    const badUrl = resolveDbConfig({ DATABASE_URL: "http://not-postgres.example" });
    assert.ok(badUrl.errors.length > 0);

    const pgEnv: NodeJS.ProcessEnv = {
      POSTGRES_URL: "postgres://u:pg_secret_password_987@db.example:5432/app",
    };
    assert.equal(scanTextForSecrets("pg_secret_password_987", pgEnv).ok, false);
  });
});
