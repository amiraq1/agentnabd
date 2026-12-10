import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const AUTH_DIR = dirname(fileURLToPath(import.meta.url));
const MOCK_START_SERVER = "mock://verify-tanstack-start-server";
const MOCK_AUTH_SERVER = "mock://verify-auth-server";
const MOCK_GATE_IDENTITY = "mock://verify-gate-identity";

const globalState = globalThis as typeof globalThis & {
  __verifyMockState__?: {
    request: Request | undefined;
    authConfigured: boolean;
    gateEnabled: boolean;
    sessionResult: { user?: { id: string; email?: string | null } } | null;
    seenHeaders: Headers[];
  };
};

globalState.__verifyMockState__ = {
  request: undefined,
  authConfigured: false,
  gateEnabled: false,
  sessionResult: null,
  seenHeaders: [],
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@tanstack/react-start/server") {
      return { url: MOCK_START_SERVER, shortCircuit: true };
    }
    if (context.parentURL?.includes("/src/lib/auth/verify.server.ts")) {
      const queryIdx = context.parentURL.indexOf("?");
      const caseSuffix = queryIdx >= 0 ? context.parentURL.slice(queryIdx) : "";
      if (specifier === "./server" || specifier === "./server.ts") {
        return { url: `${MOCK_AUTH_SERVER}${caseSuffix}`, shortCircuit: true };
      }
      if (specifier === "./gate-identity.server" || specifier === "./gate-identity.server.ts") {
        return { url: `${MOCK_GATE_IDENTITY}${caseSuffix}`, shortCircuit: true };
      }
    }
    if (
      specifier.startsWith("./verify.server.ts") &&
      context.parentURL &&
      dirname(fileURLToPath(context.parentURL)) === AUTH_DIR
    ) {
      const queryIdx = specifier.indexOf("?");
      const suffix = queryIdx >= 0 ? specifier.slice(queryIdx) : "";
      const fileUrl = new URL(`file:///${resolve(AUTH_DIR, "verify.server.ts").replace(/\\/g, "/")}`);
      return { url: `${fileUrl.href}${suffix}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === MOCK_START_SERVER) {
      return {
        format: "module",
        source: `export function getRequest() { return globalThis.__verifyMockState__.request; }`,
        shortCircuit: true,
      };
    }
    if (url.startsWith(MOCK_AUTH_SERVER)) {
      return {
        format: "module",
        source: `
          export const auth = {
            api: {
              async getSession({ headers }) {
                globalThis.__verifyMockState__.seenHeaders.push(new Headers(headers));
                return globalThis.__verifyMockState__.sessionResult;
              },
            },
          };
          export const authConfigured = globalThis.__verifyMockState__.authConfigured;
        `,
        shortCircuit: true,
      };
    }
    if (url.startsWith(MOCK_GATE_IDENTITY)) {
      return {
        format: "module",
        source: `export function gateIdentityEnabled() { return globalThis.__verifyMockState__.gateEnabled; }`,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

type VerifyServerModule = typeof import("./verify.server.ts");

async function loadVerifyFresh(caseId: string): Promise<VerifyServerModule> {
  return import(`./verify.server.ts?case=${caseId}`) as Promise<VerifyServerModule>;
}

describe("verify.server.ts session resolution and fail-closed guards", () => {
  it("falls back to DEV_USER_ID only when auth & gate are disabled and DATABASE_URL is unset", async () => {
    const prevDb = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    globalState.__verifyMockState__ = {
      request: new Request("https://app.example/"),
      authConfigured: false,
      gateEnabled: false,
      sessionResult: null,
      seenHeaders: [],
    };
    try {
      const mod = await loadVerifyFresh("dev-fallback");
      assert.equal(await mod.getSessionUser(), null);
      assert.equal(await mod.requireUserId(), mod.DEV_USER_ID);
    } finally {
      if (prevDb !== undefined) process.env.DATABASE_URL = prevDb;
    }
  });

  it("fails closed when DATABASE_URL is configured while auth & gate are disabled", async () => {
    const prevDb = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgresql://user:pass@localhost:5432/db";
    globalState.__verifyMockState__ = {
      request: new Request("https://app.example/"),
      authConfigured: false,
      gateEnabled: false,
      sessionResult: null,
      seenHeaders: [],
    };
    try {
      const mod = await loadVerifyFresh("db-no-auth");
      await assert.rejects(() => mod.requireUserId(), /DATABASE_URL is set/);
    } finally {
      if (prevDb === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDb;
    }
  });

  it("throws UnauthorizedError (401) when auth is configured and request or session is missing", async () => {
    const prevDb = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      globalState.__verifyMockState__ = {
        request: undefined,
        authConfigured: true,
        gateEnabled: false,
        sessionResult: { user: { id: "u-1" } },
        seenHeaders: [],
      };
      const mod = await loadVerifyFresh("auth-on-no-req");
      assert.equal(await mod.getSessionUser(), null);
      await assert.rejects(
        () => mod.requireUserId(),
        (err: unknown) => err instanceof mod.UnauthorizedError && err.status === 401,
      );

      globalState.__verifyMockState__.request = new Request("https://app.example/");
      globalState.__verifyMockState__.sessionResult = null;
      await assert.rejects(
        () => mod.requireUserId(),
        (err: unknown) => err instanceof mod.UnauthorizedError && err.message === "Unauthorized",
      );
    } finally {
      if (prevDb !== undefined) process.env.DATABASE_URL = prevDb;
    }
  });

  it("forwards bearerToken as Authorization header and enforces session when gateIdentityEnabled is true", async () => {
    const prevDb = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      globalState.__verifyMockState__ = {
        request: new Request("https://app.example/", { headers: { "x-req": "1" } }),
        authConfigured: false,
        gateEnabled: true,
        sessionResult: { user: { id: "user-gate-42" } },
        seenHeaders: [],
      };
      const mod = await loadVerifyFresh("gate-bearer");
      const user = await mod.getSessionUser("tok-abc-123");
      assert.deepEqual(user, { id: "user-gate-42", email: null });
      assert.equal(await mod.requireUserId("tok-abc-123"), "user-gate-42");
      assert.equal(
        globalState.__verifyMockState__.seenHeaders[0]?.get("authorization"),
        "Bearer tok-abc-123",
      );
      assert.equal(globalState.__verifyMockState__.seenHeaders[0]?.get("x-req"), "1");
    } finally {
      if (prevDb !== undefined) process.env.DATABASE_URL = prevDb;
    }
  });
});
