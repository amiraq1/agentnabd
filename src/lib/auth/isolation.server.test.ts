import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

const MOCK_SERVER_URL = "mock://tanstack-react-start-server-isolation";
const globalMock = globalThis as typeof globalThis & {
  __mockIsolationRequest__?: Request | undefined;
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@tanstack/react-start/server") {
      return { url: MOCK_SERVER_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === MOCK_SERVER_URL) {
      return {
        format: "module",
        source: `export function getRequest() { return globalThis.__mockIsolationRequest__; }`,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { CrossSiteRequestError, assertSameSiteRequest } = await import("./isolation.server.ts");

describe("assertSameSiteRequest (Fetch-Metadata sibling isolation)", () => {
  it("allows calls outside an active request context or without Sec-Fetch-Site header", () => {
    globalMock.__mockIsolationRequest__ = undefined;
    assertSameSiteRequest();

    globalMock.__mockIsolationRequest__ = new Request("https://app.grok.me/api/fn");
    assertSameSiteRequest();
  });

  it("allows same-origin and none Fetch-Metadata values", () => {
    for (const site of ["same-origin", "none"]) {
      globalMock.__mockIsolationRequest__ = new Request("https://app.grok.me/api/fn", {
        method: "POST",
        headers: { "sec-fetch-site": site },
      });
      assertSameSiteRequest();
    }
  });

  it("allows top-level GET document navigations across sites (OAuth callback)", () => {
    globalMock.__mockIsolationRequest__ = new Request("https://app.grok.me/api/auth/callback", {
      method: "GET",
      headers: {
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
    });
    assertSameSiteRequest();
  });

  it("rejects scripted same-site/cross-site requests, non-GET navigations, and embedded navigations", () => {
    const blockedRequests = [
      new Request("https://app.grok.me/api/fn", {
        method: "POST",
        headers: { "sec-fetch-site": "same-site", "sec-fetch-mode": "cors" },
      }),
      new Request("https://app.grok.me/api/fn", {
        method: "POST",
        headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" },
      }),
      new Request("https://app.grok.me/api/fn", {
        method: "GET",
        headers: {
          "sec-fetch-site": "cross-site",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "object",
        },
      }),
      new Request("https://app.grok.me/api/fn", {
        method: "GET",
        headers: {
          "sec-fetch-site": "same-site",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "embed",
        },
      }),
    ];

    for (const req of blockedRequests) {
      globalMock.__mockIsolationRequest__ = req;
      assert.throws(
        () => assertSameSiteRequest(),
        (err: unknown) => err instanceof CrossSiteRequestError && err.status === 403,
      );
    }
  });
});
