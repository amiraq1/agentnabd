/**
 * NABD-601 / G7 — Content-Security-Policy tightening.
 *
 * These tests read the policy from its single source of truth,
 * `src/lib/nabd/csp.ts` (`buildCsp`), and assert it structurally, directive
 * by directive, so a future edit that re-widens a scheme fails loudly
 * instead of silently.
 *
 * The policy used to live as a static header in `vercel.json`. It moved here
 * because a per-request nonce cannot be expressed in static Vercel headers,
 * and a response carrying TWO Content-Security-Policy headers is enforced as
 * their intersection — a static header without the nonce would keep blocking
 * the nonce-bearing inline scripts. `vercel.json` must therefore carry NO
 * CSP header at all (asserted below); the Nitro middleware
 * (`server/middleware/csp-nonce.ts`) stamps the header from `buildCsp` on
 * every response instead.
 *
 * Regression this guards against: the policy previously shipped
 * `connect-src 'self' https:` and `img-src 'self' data: https:`, both of which
 * permit exfiltration to any HTTPS origin. `script-src` also carried
 * `'unsafe-inline'`, which defeats the policy against injected inline scripts.
 *
 * Second regression (2026-12-10, blank live page): the tightened policy
 * carried only the install page's sha256 hash, while every SSR page also
 * emits two TanStack Start inline scripts (bootstrap + stream boundary).
 * The CSP blocked them, hydration threw
 * `Cannot set properties of undefined (setting 't')`, and React unmounted
 * the whole SSR tree. The fix is a per-request nonce (`ssr.nonce` in
 * `src/router.tsx`, header stamped by the Nitro middleware); the tests below
 * assert the nonce is in the policy AND wired into the render, not just
 * present in some file.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildCsp } from "./csp.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "../../..");
const VERCEL_JSON_PATH = resolve(REPO_ROOT, "vercel.json");
const INSTALL_PAGE_PATH = resolve(REPO_ROOT, "scripts/install-page.html");
const ROUTER_PATH = resolve(REPO_ROOT, "src/router.tsx");
const CSP_MIDDLEWARE_PATH = resolve(REPO_ROOT, "server/middleware/csp-nonce.ts");

// Fixed nonce so the policy under test is deterministic. Real requests get a
// fresh `crypto.randomBytes(16)` nonce from the Nitro middleware.
const TEST_NONCE = "dGVzdG5vbmNlZml4ZWR2YWx1ZTEyMw==";

function readCsp(): { raw: string; directives: Map<string, string[]> } {
  const raw = buildCsp(TEST_NONCE);

  const directives = new Map<string, string[]>();
  for (const rawDirective of raw.split(";")) {
    const tokens = rawDirective.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    directives.set(tokens[0], tokens.slice(1));
  }
  return { raw, directives };
}

describe("NABD-601 / G7 — CSP policy is narrowed", () => {
  it("G7: does not grant an open https: scheme to connect-src or img-src", () => {
    const { directives } = readCsp();

    for (const name of ["connect-src", "img-src", "script-src", "font-src", "style-src"]) {
      const sources = directives.get(name);
      assert.ok(sources, `${name} must be present (default-src cannot be relied on here)`);
      assert.equal(
        sources.includes("https:"),
        false,
        `${name} must not contain the bare https: scheme (it allows any HTTPS origin)`,
      );
      assert.equal(sources.includes("*"), false, `${name} must not contain *`);
    }
  });

  it("G7: connect-src is 'self' plus the concrete provider origins only", () => {
    const { directives } = readCsp();
    const sources = directives.get("connect-src") ?? [];
    assert.equal(sources[0], "'self'");

    // Every non-'self' source must be a fully-qualified https origin with a
    // host — no wildcards, no bare schemes.
    for (const source of sources.slice(1)) {
      assert.match(
        source,
        /^https:\/\/[a-z0-9.-]+$/i,
        `connect-src source ${source} must be a concrete https origin`,
      );
    }

    // The providers the server actually calls must remain allowed, otherwise
    // narrowing the policy would break chat and tool execution.
    for (const origin of [
      "https://api.openai.com",
      "https://api.unorouter.com",
      "https://openrouter.ai",
      "https://mcp.parallel.ai",
      "https://api.firecrawl.dev",
      "https://api.tavily.com",
      "https://api.github.com",
    ]) {
      assert.equal(sources.includes(origin), true, `connect-src must keep ${origin}`);
    }
  });

  it("G7: script-src has no 'unsafe-inline' and no 'unsafe-eval'", () => {
    const { directives } = readCsp();
    const sources = directives.get("script-src") ?? [];
    assert.equal(sources.includes("'unsafe-inline'"), false);
    assert.equal(sources.includes("'unsafe-eval'"), false);
    assert.equal(sources.includes("'self'"), true);
  });

  it("G7: script-src carries the per-request nonce", () => {
    const { directives } = readCsp();
    const sources = directives.get("script-src") ?? [];
    assert.equal(
      sources.includes(`'nonce-${TEST_NONCE}'`),
      true,
      "script-src must carry 'nonce-<value>' for the per-request nonce; " +
        "without it the TanStack SSR inline scripts are blocked and the page renders blank",
    );
  });

  it("G7: the /?install=1 inline script is covered by an explicit sha256 hash", () => {
    const { directives } = readCsp();
    const sources = directives.get("script-src") ?? [];
    const hashes = sources.filter((s) => /^'sha256-[A-Za-z0-9+/=]+'$/.test(s));
    assert.ok(
      hashes.length > 0,
      "script-src must carry a sha256 hash now that 'unsafe-inline' was removed; " +
        "otherwise the install tutorial's inline script is blocked",
    );

    // The hash must correspond to a real inline <script> in the install page.
    // Normalize CRLF -> LF because Git on Windows checks out *.html with CRLF while Vercel/Linux serves LF.
    const page = readFileSync(INSTALL_PAGE_PATH, "utf8").replace(/\r\n/g, "\n");
    const inlineBodies = [...page.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(
      (m) => m[1],
    );
    assert.ok(inlineBodies.length > 0, "install-page.html must still contain its inline script");

    const pageHashes = new Set(
      inlineBodies.map(
        (body) => `'sha256-${createHash("sha256").update(body, "utf8").digest("base64")}'`,
      ),
    );
    for (const hash of hashes) {
      assert.equal(
        pageHashes.has(hash),
        true,
        `script-src hash ${hash} does not match any inline script in scripts/install-page.html — ` +
          "a stale hash means the install page script is blocked",
      );
    }
  });

  it("G7: the nonce is wired into the TanStack SSR render", () => {
    // The policy alone is not enough: the nonce must also reach the inline
    // scripts. TanStack stamps `nonce="…"` on its SSR scripts (and emits the
    // `csp-nonce` meta the client reads back) only when the router is created
    // with `ssr.nonce`. If this wiring is removed, the header allows a nonce
    // no script carries and the page renders blank again.
    const router = readFileSync(ROUTER_PATH, "utf8");
    assert.match(
      router,
      /ssr:\s*\{\s*nonce\s*\}/,
      "src/router.tsx must pass `ssr: { nonce }` to createRouter",
    );
    assert.match(
      router,
      /csp-nonce\.server/,
      "src/router.tsx must read the nonce from the server-only nonce module",
    );
  });

  it("G7: the Nitro middleware stamps the policy header per request", () => {
    // The header must come from the middleware (per-request nonce), not from
    // a static file. If the middleware stops setting it, responses ship with
    // no CSP at all.
    const middleware = readFileSync(CSP_MIDDLEWARE_PATH, "utf8");
    assert.match(
      middleware,
      /headers\.set\(\s*"Content-Security-Policy"/,
      "server/middleware/csp-nonce.ts must set the Content-Security-Policy header",
    );
    assert.match(
      middleware,
      /buildCsp\(nonce\)/,
      "the middleware must build the header from buildCsp with the request nonce",
    );
    assert.match(
      middleware,
      /runWithCspNonce\(nonce/,
      "the middleware must expose the nonce to the render via runWithCspNonce",
    );
  });

  it("G7: vercel.json must NOT declare a Content-Security-Policy header", () => {
    // Two CSP headers on one response are enforced as their intersection.
    // A static header (without the per-request nonce) would keep blocking
    // the nonce-bearing SSR scripts even with the middleware in place.
    const cfg = JSON.parse(readFileSync(VERCEL_JSON_PATH, "utf8")) as {
      headers: Array<{ headers: Array<{ key: string; value: string }> }>;
    };
    const csp = cfg.headers
      .flatMap((block) => block.headers)
      .find((h) => h.key === "Content-Security-Policy");
    assert.equal(
      csp,
      undefined,
      "vercel.json must not declare a Content-Security-Policy header — " +
        "the policy is stamped per request by server/middleware/csp-nonce.ts",
    );
  });

  it("G7: keeps the remaining hardening directives and adds upgrade-insecure-requests", () => {
    const { directives } = readCsp();
    assert.deepEqual(directives.get("script-src-attr"), ["'none'"]);
    assert.deepEqual(directives.get("object-src"), ["'none'"]);
    assert.deepEqual(directives.get("base-uri"), ["'self'"]);
    assert.deepEqual(directives.get("frame-ancestors"), ["'none'"]);
    assert.deepEqual(directives.get("form-action"), ["'self'"]);
    assert.deepEqual(directives.get("worker-src"), ["'self'"]);
    assert.deepEqual(directives.get("manifest-src"), ["'self'"]);
    assert.equal(directives.has("upgrade-insecure-requests"), true);
  });

  it("G7: no directive still names the grok.com script host as a bare wildcard path", () => {
    const { raw } = readCsp();
    // The platform extensions script is a real, single-file dependency injected
    // by the grokPwaPlugin head injector, so the origin stays — but nothing may
    // grant grok.com more than a host source, and it must not appear in
    // connect-src (the app never fetches it via XHR/fetch).
    const { directives } = readCsp();
    const connectSrc = directives.get("connect-src") ?? [];
    const hasGrokConnectSource = connectSrc.some((token) => {
      if (!token.startsWith("https://") && !token.startsWith("http://")) return false;
      const host = new URL(token).hostname.toLowerCase();
      return host === "grok.com" || host.endsWith(".grok.com");
    });
    assert.equal(hasGrokConnectSource, false);
    assert.doesNotMatch(raw, /https:\/\/\*\.grok\.com/);
  });
});
