/**
 * NABD-601 / G7 — Content-Security-Policy tightening.
 *
 * These tests read the deployed `vercel.json` (the only place the policy is
 * declared) and assert the policy structurally, directive by directive, so a
 * future edit that re-widens a scheme fails loudly instead of silently.
 *
 * Regression this guards against: the policy previously shipped
 * `connect-src 'self' https:` and `img-src 'self' data: https:`, both of which
 * permit exfiltration to any HTTPS origin. `script-src` also carried
 * `'unsafe-inline'`, which defeats the policy against injected inline scripts.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "../../..");
const VERCEL_JSON_PATH = resolve(REPO_ROOT, "vercel.json");
const INSTALL_PAGE_PATH = resolve(REPO_ROOT, "scripts/install-page.html");

function readCsp(): { raw: string; directives: Map<string, string[]> } {
  const cfg = JSON.parse(readFileSync(VERCEL_JSON_PATH, "utf8")) as {
    headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
  };
  const header = cfg.headers
    .flatMap((block) => block.headers)
    .find((h) => h.key === "Content-Security-Policy");
  assert.ok(header, "vercel.json must declare a Content-Security-Policy header");

  const directives = new Map<string, string[]>();
  for (const rawDirective of header.value.split(";")) {
    const tokens = rawDirective.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    directives.set(tokens[0], tokens.slice(1));
  }
  return { raw: header.value, directives };
}

describe("NABD-601 / G7 — vercel.json CSP is narrowed", () => {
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
