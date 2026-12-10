import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "../../..");
const INSTALL_PAGE_PATH = resolve(REPO_ROOT, "scripts/install-page.html");
const VIRTUAL_OG_URL = "mock://virtual-grok-og-identity";
const RAW_INSTALL_URL = "mock://install-page-raw";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "virtual:grok-og-identity") {
      return { url: VIRTUAL_OG_URL, shortCircuit: true };
    }
    if (specifier.endsWith("install-page.html?raw")) {
      return { url: RAW_INSTALL_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === VIRTUAL_OG_URL) {
      return {
        format: "module",
        source: `export const grokOgIdentity = { site: { title: "Nabd Agent", description: "وصف اختباري" } };`,
        shortCircuit: true,
      };
    }
    if (url === RAW_INSTALL_URL) {
      const rawHtml = readFileSync(INSTALL_PAGE_PATH, "utf8");
      return {
        format: "module",
        source: `export default ${JSON.stringify(rawHtml)};`,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { default: grokPwaMiddleware } = await import("../../../server/middleware/grok-pwa.ts");

describe("server/middleware/grok-pwa.ts", () => {
  it("passes non-GET requests directly to next()", async () => {
    const sentinel = new Response("ok", { status: 201 });
    let calls = 0;
    const res = await grokPwaMiddleware(
      { url: new URL("https://nabd.grok.me/"), req: { method: "POST", headers: new Headers() } },
      () => {
        calls += 1;
        return sentinel;
      },
    );
    assert.equal(calls, 1);
    assert.equal(res, sentinel);
  });

  it("serves dynamic manifest JSON with app name derived from host", async () => {
    const res = (await grokPwaMiddleware(
      {
        url: new URL("https://internal.local/__grok/manifest.webmanifest"),
        req: {
          method: "GET",
          headers: new Headers({ "x-forwarded-host": "nabd-agent.grok.me" }),
        },
      },
      () => {
        throw new Error("next() should not run for manifest route");
      },
    )) as Response;
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/manifest+json; charset=utf-8");
    assert.equal(res.headers.get("cache-control"), "no-cache");
    const body = (await res.json()) as { name?: string };
    assert.equal(body.name, "Nabd Agent");
  });

  it("renders install page HTML only for GET document paths with Accept: text/html", async () => {
    const htmlRes = (await grokPwaMiddleware(
      {
        url: new URL("https://nabd-agent.grok.me/?install=1&platform=ios"),
        req: {
          method: "GET",
          headers: new Headers({ accept: "text/html,application/xhtml+xml" }),
        },
      },
      () => {
        throw new Error("next() should not run for HTML install query");
      },
    )) as Response;
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get("content-type"), "text/html; charset=utf-8");
    const html = await htmlRes.text();
    assert.equal(html.includes("Nabd Agent"), true);

    let apiCalls = 0;
    const jsonSentinel = new Response('{"ok":true}');
    const passRes = await grokPwaMiddleware(
      {
        url: new URL("https://nabd-agent.grok.me/?install=1"),
        req: { method: "GET", headers: new Headers({ accept: "application/json" }) },
      },
      () => {
        apiCalls += 1;
        return jsonSentinel;
      },
    );
    assert.equal(apiCalls, 1);
    assert.equal(passRes, jsonSentinel);
  });

  it("stream-injects PWA/OG head tags into uncompressed HTML documents and strips content-length", async () => {
    const upstream = new Response("<!doctype html><html><head><title>App</title></head><body>hi</body></html>", {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-length": "999",
      },
    });
    const out = (await grokPwaMiddleware(
      {
        url: new URL("https://nabd-agent.grok.me/"),
        req: { method: "GET", headers: new Headers({ accept: "text/html" }) },
      },
      () => upstream,
    )) as Response;
    assert.equal(out.headers.has("content-length"), false);
    const body = await out.text();
    assert.equal(body.includes("/__grok/manifest.webmanifest"), true);
    assert.equal(body.includes("</head>"), true);
  });

  it("bypasses injection for non-document paths, non-HTML responses, and content-encoded HTML", async () => {
    const assetRes = new Response("console.log(1)", {
      headers: { "content-type": "application/javascript" },
    });
    assert.equal(
      await grokPwaMiddleware(
        { url: new URL("https://nabd.grok.me/assets/app.js"), req: { method: "GET", headers: new Headers() } },
        () => assetRes,
      ),
      assetRes,
    );

    const encodedHtml = new Response("<html><head></head></html>", {
      headers: { "content-type": "text/html", "content-encoding": "gzip" },
    });
    assert.equal(
      await grokPwaMiddleware(
        { url: new URL("https://nabd.grok.me/"), req: { method: "GET", headers: new Headers() } },
        () => encodedHtml,
      ),
      encodedHtml,
    );
  });
});
