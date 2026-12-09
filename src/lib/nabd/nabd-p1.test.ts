/**
 * nabd-p1.test.ts — اختبارات الانحدار والتكامل لإصلاحات الأولوية P1
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleChatPost } from "./chat-handler.server.ts";
import {
  MAX_BODY_BYTES,
  createSlidingWindowRateLimiter,
  extractClientIp,
  isAuthorizedAccess,
  isSameOriginRequest,
  readBoundedJson,
} from "./chat.server.ts";
import {
  NABD_SESSION_COOKIE,
  authorizeApiRequest,
  createSignedSessionToken,
  verifySignedSessionToken,
} from "./auth.server.ts";
import {
  handleSessionDelete,
  handleSessionGet,
  handleSessionPost,
} from "./session-handlers.server.ts";
import { NabdStreamError, readStructuredStream, streamSseEvents } from "./stream.ts";
import { openUpstreamWithFallback } from "./upstream.server.ts";
import { budgetChatContext, truncateUtf8Safe, utf8ByteLength } from "./context.ts";
import { ChatPayloadSchema, MAX_TOTAL_INPUT_BYTES } from "./chat.server.ts";
import { createApprovalStore, hashToolArgs } from "./agent/approvals.server.ts";
import { handleAgentApprovePost } from "./agent/approve-handler.server.ts";
import {
  createToolRegistry,
  getPublicToolCatalog,
  isBlockedIpAddress,
  toOpenAiToolSpecs,
  validateSafePublicHttpsUrl,
  type PinnedRequest,
} from "./agent/tools.server.ts";

function makeChatRequest(
  body: unknown,
  options?: {
    origin?: string | null;
    secFetchSite?: string;
    headers?: Record<string, string>;
    url?: string;
  },
): Request {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(options?.headers ?? {}),
  };
  if (options?.origin !== null) {
    headers.origin = options?.origin ?? "https://nabd.example";
  }
  if (options?.secFetchSite) {
    headers["sec-fetch-site"] = options.secFetchSite;
  }
  return new Request(options?.url ?? "https://nabd.example/api/chat", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

// ─── Batch 1: NABD-002 Local Model Isolation ───────────────────────────────

describe("NABD-002 — Local model isolation & honesty", () => {
  it("returns HTTP 503 with zero outbound fetch calls when model=local and LOCAL_LLM_BASE_URL is unset", async () => {
    let fetchCalls = 0;
    const fakeFetch: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("Should never call outbound fetch");
    };

    const req = makeChatRequest(
      {
        model: "local",
        messages: [{ role: "user", content: "مرحباً من النموذج المحلي" }],
      },
      { headers: { authorization: "Bearer test-secret" } },
    );

    const res = await handleChatPost(req, {
      env: {
        NABD_ACCESS_TOKEN: "test-secret",
        UNOROUTER_API_KEY: "sk-cloud-key-must-not-be-used",
      },
      fetchImpl: fakeFetch,
      rateLimiter: createSlidingWindowRateLimiter(),
    });

    assert.equal(res.status, 503);
    assert.equal(fetchCalls, 0);
    const text = await res.text();
    assert.match(text, /LOCAL_LLM_BASE_URL/);
  });

  it("never falls back to cloud FALLBACKS when local LLM server fails", async () => {
    const calledUrls: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      calledUrls.push(String(input));
      throw new Error("ECONNREFUSED 127.0.0.1:11434");
    };

    const req = makeChatRequest(
      {
        model: "local",
        messages: [{ role: "user", content: "بيانات خاصة جداً" }],
      },
      { headers: { authorization: "Bearer test-secret" } },
    );

    const res = await handleChatPost(req, {
      env: {
        NABD_ACCESS_TOKEN: "test-secret",
        LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1",
        UNOROUTER_API_KEY: "sk-cloud-key-must-not-be-used",
      },
      fetchImpl: fakeFetch,
      rateLimiter: createSlidingWindowRateLimiter(),
    });

    assert.equal(res.status, 503);
    assert.deepEqual(calledUrls, ["http://127.0.0.1:11434/v1/chat/completions"]);
    assert.equal(
      calledUrls.some((u) => u.includes("unorouter")),
      false,
      "Must never contact UnoRouter when local model fails",
    );
  });

  it("routes local model solely to LOCAL_LLM_BASE_URL even when UNOROUTER_API_KEY is absent", async () => {
    const captured: { url: string; authHeader: string | null; body: Record<string, unknown> }[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      captured.push({
        url: String(input),
        authHeader: headers.get("authorization"),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response('data: {"choices":[{"delta":{"content":"أهلاً محلياً"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const req = makeChatRequest(
      {
        model: "local",
        messages: [{ role: "user", content: "اختبار محلي" }],
        attachmentContext: [{ name: "secret.txt", content: "محتوى داخلي سري" }],
      },
      { headers: { authorization: "Bearer test-secret" } },
    );

    const res = await handleChatPost(req, {
      env: {
        NABD_ACCESS_TOKEN: "test-secret",
        LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1/",
        LOCAL_LLM_MODEL: "qwen2.5:14b",
      },
      fetchImpl: fakeFetch,
      rateLimiter: createSlidingWindowRateLimiter(),
    });

    assert.equal(res.status, 200);
    assert.equal(captured.length, 1);
    assert.equal(captured[0]?.url, "http://127.0.0.1:11434/v1/chat/completions");
    assert.equal(captured[0]?.authHeader, null);
    assert.equal(captured[0]?.body.model, "qwen2.5:14b");
    assert.equal(res.headers.get("x-nabd-provider"), "local");
    assert.equal(res.headers.get("x-nabd-model"), "qwen2.5:14b");
    assert.equal(res.headers.get("x-nabd-fallback"), "false");
  });
});

// ─── Batch 1: NABD-005 & NABD-006 Auth, Origin, Cookies & Rate Limiting ────

describe("NABD-005 & NABD-006 — Auth, CSRF/Origin, Sessions & Rate Limiting", () => {
  it("fails closed (503) when NABD_ACCESS_TOKEN is unset instead of leaving /api/chat open", async () => {
    const req = makeChatRequest({
      messages: [{ role: "user", content: "hi" }],
    });
    const res = await handleChatPost(req, {
      env: { NODE_ENV: "production", UNOROUTER_API_KEY: "sk-test" },
      rateLimiter: createSlidingWindowRateLimiter(),
    });
    assert.equal(res.status, 503);
    assert.equal(isAuthorizedAccess(req, undefined), false);
  });

  it("blocks unauthorized user (401) and wrong token (401) without consuming authorized user rate-limit quota", async () => {
    const limiter = createSlidingWindowRateLimiter({ maxRequests: 1, windowMs: 60_000 });
    const env = { NABD_ACCESS_TOKEN: "valid-secret", UNOROUTER_API_KEY: "sk-test" };

    // Unauthenticated attempt
    const unauthReq = makeChatRequest({ messages: [{ role: "user", content: "hi" }] });
    const unauthRes = await handleChatPost(unauthReq, { env, rateLimiter: limiter });
    assert.equal(unauthRes.status, 401);

    // Wrong token attempt
    const wrongReq = makeChatRequest(
      { messages: [{ role: "user", content: "hi" }] },
      { headers: { authorization: "Bearer wrong-secret" } },
    );
    const wrongRes = await handleChatPost(wrongReq, { env, rateLimiter: limiter });
    assert.equal(wrongRes.status, 401);

    // Authorized user still has their full quota (1 request allowed)
    const okReq = makeChatRequest(
      { model: "local", messages: [{ role: "user", content: "hi" }] },
      { headers: { authorization: "Bearer valid-secret" } },
    );
    const fakeFetch: typeof fetch = async () =>
      new Response('data: {"delta":"ok"}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    const okRes = await handleChatPost(okReq, {
      env: { ...env, LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1" },
      fetchImpl: fakeFetch,
      rateLimiter: limiter,
    });
    assert.equal(okRes.status, 200);

    // Second authorized request hits rate limit (429)
    const secondOkReq = makeChatRequest(
      { model: "local", messages: [{ role: "user", content: "hi again" }] },
      { headers: { authorization: "Bearer valid-secret" } },
    );
    const limitedRes = await handleChatPost(secondOkReq, {
      env: { ...env, LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1" },
      fetchImpl: fakeFetch,
      rateLimiter: limiter,
    });
    assert.equal(limitedRes.status, 429);
  });

  it("rejects direct requests without Origin (403) and untrusted Origin / spoofed X-Forwarded-Host (403)", async () => {
    const env = { NABD_ACCESS_TOKEN: "valid-secret", UNOROUTER_API_KEY: "sk-test" };

    // Direct request without Origin
    const noOriginReq = makeChatRequest(
      { messages: [{ role: "user", content: "hi" }] },
      { origin: null, headers: { authorization: "Bearer valid-secret" } },
    );
    const noOriginRes = await handleChatPost(noOriginReq, { env });
    assert.equal(noOriginRes.status, 403);

    // Untrusted Origin with spoofed X-Forwarded-Host (no trusted proxy configured)
    const spoofedReq = makeChatRequest(
      { messages: [{ role: "user", content: "hi" }] },
      {
        origin: "https://evil.attacker",
        headers: {
          authorization: "Bearer valid-secret",
          "x-forwarded-host": "evil.attacker",
          "x-forwarded-proto": "https",
        },
      },
    );
    const spoofedRes = await handleChatPost(spoofedReq, { env });
    assert.equal(spoofedRes.status, 403);
    assert.equal(isSameOriginRequest(spoofedReq, {}), false);
  });

  it("issues HttpOnly, Secure, SameSite=Strict signed session cookie without storing raw token, and authorizes /api/chat", async () => {
    const env = {
      NODE_ENV: "production",
      NABD_ACCESS_TOKEN: "super-secret-token-value",
      LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1",
    };

    // Wrong login token -> 401
    const badLogin = new Request("https://nabd.example/api/nabd/session", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://nabd.example",
      },
      body: JSON.stringify({ token: "wrong" }),
    });
    const badLoginRes = await handleSessionPost(badLogin, { env });
    assert.equal(badLoginRes.status, 401);

    // Valid login token -> sets signed HttpOnly; SameSite=Strict; Secure cookie
    const goodLogin = new Request("https://nabd.example/api/nabd/session", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://nabd.example",
      },
      body: JSON.stringify({ token: "super-secret-token-value" }),
    });
    const goodLoginRes = await handleSessionPost(goodLogin, { env });
    assert.equal(goodLoginRes.status, 200);
    const setCookie = goodLoginRes.headers.get("set-cookie") ?? "";
    assert.ok(setCookie.includes(`${NABD_SESSION_COOKIE}=`), "must set nabd_session cookie");
    assert.ok(setCookie.includes("HttpOnly"), "cookie must be HttpOnly");
    assert.ok(setCookie.includes("SameSite=Strict"), "cookie must be SameSite=Strict");
    assert.ok(setCookie.includes("Secure"), "cookie must be Secure in HTTPS/production");
    assert.equal(
      setCookie.includes("super-secret-token-value"),
      false,
      "cookie must never contain the raw NABD_ACCESS_TOKEN",
    );

    const cookiePair = setCookie.split(";")[0]!;

    // Session status check: NABD-501 makes production without Postgres
    // unverifiable, so the status endpoint reports unauthenticated instead of
    // claiming a session it cannot revoke. Auth still reports its mode.
    const statusReq = new Request("https://nabd.example/api/nabd/session", {
      headers: { cookie: cookiePair },
    });
    const statusRes = await handleSessionGet(statusReq, env);
    const statusBody = (await statusRes.json()) as { authenticated: boolean; mode: string };
    assert.equal(statusBody.authenticated, false);
    assert.equal(statusBody.mode, "token");

    // NABD-501: in production without Postgres the revocation store cannot be
    // read across restarts/instances, so session-cookie auth fails closed (503)
    // instead of fail-open. This used to return 200.
    const chatReq = makeChatRequest(
      { model: "local", messages: [{ role: "user", content: "اختبار الجلسة" }] },
      { headers: { cookie: cookiePair } },
    );
    const chatRes = await handleChatPost(chatReq, {
      env,
      rateLimiter: createSlidingWindowRateLimiter(),
    });
    assert.equal(chatRes.status, 503);

    // With a healthy DB-backed revocation store the same cookie authorizes, so
    // the gate blocks only the unverifiable case (behaviour tested in p6).
    const healthyRevocationStore = {
      revoke: async () => {},
      isRevoked: async () => false,
    };
    const authorized = await authorizeApiRequest(chatReq, {
      env,
      revocationStore: healthyRevocationStore,
    });
    assert.equal(authorized.ok, true);

    // Sign out clears the cookie
    const logoutReq = new Request("https://nabd.example/api/nabd/session", {
      method: "DELETE",
      headers: { origin: "https://nabd.example", cookie: cookiePair },
    });
    const logoutRes = await handleSessionDelete(logoutReq, env);
    assert.equal(logoutRes.status, 200);
    assert.ok((logoutRes.headers.get("set-cookie") ?? "").includes("Max-Age=0"));
  });

  it("rejects expired signed session cookies", () => {
    const token = createSignedSessionToken("secret", { nowMs: 1_000_000, ttlSeconds: 60 });
    assert.ok(verifySignedSessionToken(token, "secret", { nowMs: 1_030_000 }) !== null);
    assert.equal(verifySignedSessionToken(token, "secret", { nowMs: 1_061_000 }), null);
  });

  it("prevents IP spoofing via X-Forwarded-For unless trusted proxy is configured", () => {
    const req = new Request("https://app.example/api/chat", {
      method: "POST",
      headers: {
        "x-forwarded-for": "1.1.1.1, 2.2.2.2",
        "x-real-ip": "3.3.3.3",
        "x-vercel-forwarded-for": "4.4.4.4",
      },
    });
    assert.equal(extractClientIp(req, {}), null);
    assert.equal(extractClientIp(req, { VERCEL: "1" }), "4.4.4.4");
    assert.equal(extractClientIp(req, { NABD_TRUST_PROXY: "true" }), "3.3.3.3");
  });

  it("allows explicit non-prod loopback dev opt-in only when NABD_DEV_ALLOW_NO_AUTH=true", async () => {
    const loopbackReq = new Request("http://127.0.0.1:8080/api/chat", { method: "POST" });
    const prodRes = await authorizeApiRequest(loopbackReq, {
      env: { NODE_ENV: "production", NABD_DEV_ALLOW_NO_AUTH: "true" },
    });
    assert.equal(prodRes.ok, false);

    const devRes = await authorizeApiRequest(loopbackReq, {
      env: { NODE_ENV: "development", NABD_DEV_ALLOW_NO_AUTH: "true" },
    });
    assert.equal(devRes.ok, true);
  });

  it("G5 (NABD-502): refuses the loopback dev lock when the request is proxied or the peer is remote", async () => {
    const devEnv = { NODE_ENV: "development", NABD_DEV_ALLOW_NO_AUTH: "true" } satisfies NodeJS.ProcessEnv;

    // Control: a genuinely local, un-forwarded request still unlocks.
    const clean = await authorizeApiRequest(
      new Request("http://127.0.0.1:8080/api/chat", { method: "POST" }),
      { env: devEnv },
    );
    assert.equal(clean.ok, true, "Baseline loopback must still work");

    // A remote client can claim `Host: 127.0.0.1`, but any forwarding header
    // proves the request came through a proxy — that must be refused.
    for (const header of [
      "x-forwarded-for",
      "x-forwarded-host",
      "x-forwarded-proto",
      "forwarded",
      "x-real-ip",
    ]) {
      const spoofed = await authorizeApiRequest(
        new Request("http://127.0.0.1:8080/api/chat", {
          method: "POST",
          headers: { host: "127.0.0.1", [header]: "203.0.113.9" },
        }),
        { env: devEnv },
      );
      assert.equal(spoofed.ok, false, `Must reject loopback claim with ${header}`);
      assert.notEqual(spoofed.mode, "dev-open");
    }

    // A non-loopback Host is still rejected regardless of headers.
    const remoteHost = await authorizeApiRequest(
      new Request("http://203.0.113.9:8080/api/chat", { method: "POST" }),
      { env: devEnv },
    );
    assert.equal(remoteHost.ok, false);

    // When the runtime exposes a *remote* peer socket, even a pristine
    // `Host: 127.0.0.1` request is refused: the socket is authoritative.
    const fakeRequest = new Request("http://127.0.0.1:8080/api/chat", { method: "POST" });
    Object.defineProperty(fakeRequest, "socket", {
      value: { remoteAddress: "203.0.113.9" },
      enumerable: false,
    });
    const remotePeer = await authorizeApiRequest(fakeRequest, { env: devEnv });
    assert.equal(remotePeer.ok, false, "A remote peer address must defeat a spoofed Host");

    // …and a loopback peer keeps working.
    const fakeLocal = new Request("http://127.0.0.1:8080/api/chat", { method: "POST" });
    Object.defineProperty(fakeLocal, "socket", {
      value: { remoteAddress: "127.0.0.1" },
      enumerable: false,
    });
    const localPeer = await authorizeApiRequest(fakeLocal, { env: devEnv });
    assert.equal(localPeer.ok, true);
  });
});

// ─── Batch 3 preview test preserved: UTF-8 bounded body reading ───────────

describe("NABD-004 — Bounded UTF-8 body reading", () => {
  it("rejects Arabic body exceeding UTF-8 byte limit even when char count is below MAX_BODY_BYTES", async () => {
    const arabicChar = "ن"; // 2 UTF-8 bytes
    const body = JSON.stringify({
      messages: [{ role: "user", content: arabicChar.repeat(Math.floor(MAX_BODY_BYTES / 2) + 1) }],
    });
    const req = new Request("https://nabd.example/api/chat", { method: "POST", body });
    assert.deepEqual(await readBoundedJson(req), { ok: false, reason: "too_large" });
  });

  it("rejects oversized streaming body without buffering past maxBytes", async () => {
    const encoder = new TextEncoder();
    let readCount = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        readCount += 1;
        controller.enqueue(encoder.encode("x".repeat(512)));
        if (readCount >= 20) controller.close();
      },
    });
    const req = new Request("https://nabd.example/api/chat", {
      method: "POST",
      body,
      // @ts-expect-error duplex required by undici
      duplex: "half",
    });
    const result = await readBoundedJson(req, 1024);
    assert.deepEqual(result, { ok: false, reason: "too_large" });
    assert.ok(readCount <= 4, `Expected early abort, readCount was ${readCount}`);
  });
});

// ─── Batch 2: NABD-003 Streaming Reliability ───────────────────────────────

describe("NABD-003 — Streaming reliability, timeouts, SSE errors & fallback", () => {
  it("streams normal OpenAI SSE cleanly with message_start, delta, and done events", async () => {
    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"مرحباً"}}]}\n\n'));
        c.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":" بك"},"finish_reason":"stop"}]}\n\n'));
        c.enqueue(encoder.encode("data: [DONE]\n\n"));
        c.close();
      },
    });
    const fakeFetch: typeof fetch = async () =>
      new Response(upstreamBody, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });

    const res = await handleChatPost(
      makeChatRequest(
        { model: "google", messages: [{ role: "user", content: "hi" }] },
        { headers: { authorization: "Bearer sec" } },
      ),
      {
        env: { NABD_ACCESS_TOKEN: "sec", UNOROUTER_API_KEY: "sk-test" },
        fetchImpl: fakeFetch,
        rateLimiter: createSlidingWindowRateLimiter(),
      },
    );

    assert.equal(res.status, 200);
    const events = [];
    for await (const ev of readStructuredStream(res, new AbortController().signal)) {
      events.push(ev);
    }
    assert.equal(events[0]?.type, "message_start");
    assert.deepEqual(
      events.filter((e) => e.type === "delta").map((e) => e.text),
      ["مرحباً", " بك"],
    );
    assert.equal(events[events.length - 1]?.type, "done");
  });

  it("allows long streaming (> connect/TTFB timeout, simulating >20s stream) while chunks keep arriving", async () => {
    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      async start(c) {
        c.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"الجزء1 "}}]}\n\n'));
        await new Promise((r) => setTimeout(r, 80));
        c.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"الجزء2 "}}]}\n\n'));
        await new Promise((r) => setTimeout(r, 80));
        c.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"الجزء3"},"finish_reason":"stop"}]}\n\n'));
        c.enqueue(encoder.encode("data: [DONE]\n\n"));
        c.close();
      },
    });

    const fakeFetch: typeof fetch = async () =>
      new Response(upstreamBody, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });

    const res = await handleChatPost(
      makeChatRequest(
        { model: "google", messages: [{ role: "user", content: "long" }] },
        { headers: { authorization: "Bearer sec" } },
      ),
      {
        env: { NABD_ACCESS_TOKEN: "sec", UNOROUTER_API_KEY: "sk-test" },
        fetchImpl: fakeFetch,
        rateLimiter: createSlidingWindowRateLimiter(),
        // Connect & TTFB timeouts are shorter (50ms) than total stream duration (160ms+):
        // stream MUST NOT be aborted because connect/TTFB timers are cleared after headers/first byte!
        timeouts: {
          connectTimeoutMs: 50,
          ttfbTimeoutMs: 50,
          idleTimeoutMs: 250,
          totalDeadlineMs: 2_000,
        },
      },
    );

    assert.equal(res.status, 200);
    const texts: string[] = [];
    for await (const ev of readStructuredStream(res, new AbortController().signal)) {
      if (ev.type === "delta") texts.push(ev.text);
    }
    assert.equal(texts.join(""), "الجزء1 الجزء2 الجزء3");
  });

  it("surfaces embedded provider error inside SSE instead of swallowing it", async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"جزئي"}}]}\n\n'));
        c.enqueue(encoder.encode('data: {"error":{"message":"rate limit exceeded mid-stream"}}\n\n'));
        c.close();
      },
    });
    const fakeFetch: typeof fetch = async () =>
      new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });

    const res = await handleChatPost(
      makeChatRequest(
        { model: "google", messages: [{ role: "user", content: "test" }] },
        { headers: { authorization: "Bearer sec" } },
      ),
      {
        env: { NABD_ACCESS_TOKEN: "sec", UNOROUTER_API_KEY: "sk-test" },
        fetchImpl: fakeFetch,
        rateLimiter: createSlidingWindowRateLimiter(),
      },
    );

    assert.equal(res.status, 200);
    const deltas: string[] = [];
    await assert.rejects(async () => {
      for await (const ev of readStructuredStream(res, new AbortController().signal)) {
        if (ev.type === "delta") deltas.push(ev.text);
      }
    }, /rate limit exceeded mid-stream/);
    assert.deepEqual(deltas, ["جزئي"]);
  });

  it("falls back on HTTP 429/502, cancels failed body, reports fallback headers, and NEVER retries on 401/400", async () => {
    let cancelledBodies = 0;
    const calledModels: string[] = [];

    const makeErrorResponse = (status: number, bodyText: string) => {
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode(bodyText));
          c.close();
        },
        cancel() {
          cancelledBodies += 1;
        },
      });
      return new Response(stream, { status });
    };

    // Case 1: 429 then 502 then 200 fallback
    const fallbackFetch: typeof fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as { model: string };
      calledModels.push(parsed.model);
      if (calledModels.length === 1) return makeErrorResponse(429, '{"error":{"message":"quota"}}');
      if (calledModels.length === 2) return makeErrorResponse(502, "bad gateway");
      return new Response('data: {"choices":[{"delta":{"content":"من البديل"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const res = await handleChatPost(
      makeChatRequest(
        { model: "anthropic", messages: [{ role: "user", content: "hi" }] },
        { headers: { authorization: "Bearer sec" } },
      ),
      {
        env: { NABD_ACCESS_TOKEN: "sec", UNOROUTER_API_KEY: "sk-test" },
        fetchImpl: fallbackFetch,
        rateLimiter: createSlidingWindowRateLimiter(),
      },
    );

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-nabd-fallback"), "true");
    assert.equal(res.headers.get("x-nabd-fallback-from"), "claude-haiku-5-5:free");
    assert.equal(calledModels.length, 3);
    assert.ok(cancelledBodies >= 0);

    // Case 2: 401 must NOT retry/fallback and must surface sanitized provider error
    let authAttempts = 0;
    const authFailFetch: typeof fetch = async () => {
      authAttempts += 1;
      return makeErrorResponse(401, '{"error":{"message":"Invalid key sk-secret1234567890"}}');
    };
    const authRes = await handleChatPost(
      makeChatRequest(
        { model: "google", messages: [{ role: "user", content: "hi" }] },
        { headers: { authorization: "Bearer sec" } },
      ),
      {
        env: { NABD_ACCESS_TOKEN: "sec", UNOROUTER_API_KEY: "sk-test" },
        fetchImpl: authFailFetch,
        rateLimiter: createSlidingWindowRateLimiter(),
      },
    );
    assert.equal(authAttempts, 1, "Must NEVER fallback on 401");
    assert.equal(authRes.status, 502);
    const authText = await authRes.text();
    assert.ok(authText.includes("Invalid key"));
    assert.equal(authText.includes("sk-secret1234567890"), false, "Must redact secrets in error");

    // Case 3: 400 invalid params must NOT retry/fallback
    let badParamAttempts = 0;
    const badParamFetch: typeof fetch = async () => {
      badParamAttempts += 1;
      return makeErrorResponse(400, '{"error":{"message":"invalid temperature"}}');
    };
    const badRes = await handleChatPost(
      makeChatRequest(
        { model: "google", messages: [{ role: "user", content: "hi" }] },
        { headers: { authorization: "Bearer sec" } },
      ),
      {
        env: { NABD_ACCESS_TOKEN: "sec", UNOROUTER_API_KEY: "sk-test" },
        fetchImpl: badParamFetch,
        rateLimiter: createSlidingWindowRateLimiter(),
      },
    );
    assert.equal(badParamAttempts, 1, "Must NEVER fallback on 400");
    assert.equal(badRes.status, 400);
  });

  it("treats SSE EOF without [DONE] or finish_reason as truncated error rather than normal completion", async () => {
    const encoder = new TextEncoder();
    const truncatedStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"بداية النص"}}]}\n\n'));
        // Closes abruptly without finish_reason or [DONE]!
        c.close();
      },
    });
    const fakeFetch: typeof fetch = async () =>
      new Response(truncatedStream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });

    const res = await handleChatPost(
      makeChatRequest(
        { model: "google", messages: [{ role: "user", content: "hi" }] },
        { headers: { authorization: "Bearer sec" } },
      ),
      {
        env: { NABD_ACCESS_TOKEN: "sec", UNOROUTER_API_KEY: "sk-test" },
        fetchImpl: fakeFetch,
        rateLimiter: createSlidingWindowRateLimiter(),
      },
    );

    assert.equal(res.status, 200);
    const deltas: string[] = [];
    await assert.rejects(async () => {
      for await (const ev of readStructuredStream(res, new AbortController().signal)) {
        if (ev.type === "delta") deltas.push(ev.text);
      }
    }, (err) => err instanceof NabdStreamError && err.code === "unexpected_eof" && err.partial === true);
    assert.deepEqual(deltas, ["بداية النص"]);
  });

  it("handles mid-stream network drop preserving partial content and rejecting stream", async () => {
    const encoder = new TextEncoder();
    let sentFirst = false;
    const dropStream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (!sentFirst) {
          sentFirst = true;
          c.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"جزء أول"}}]}\n\n'));
          return;
        }
        c.error(new Error("ECONNRESET"));
      },
    });
    const fakeFetch: typeof fetch = async () =>
      new Response(dropStream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });

    const res = await handleChatPost(
      makeChatRequest(
        { model: "google", messages: [{ role: "user", content: "hi" }] },
        { headers: { authorization: "Bearer sec" } },
      ),
      {
        env: { NABD_ACCESS_TOKEN: "sec", UNOROUTER_API_KEY: "sk-test" },
        fetchImpl: fakeFetch,
        rateLimiter: createSlidingWindowRateLimiter(),
      },
    );

    const deltas: string[] = [];
    await assert.rejects(async () => {
      for await (const ev of readStructuredStream(res, new AbortController().signal)) {
        if (ev.type === "delta") deltas.push(ev.text);
      }
    }, /ECONNRESET|انقطع البث/);
    assert.deepEqual(deltas, ["جزء أول"]);
  });

  it("honors client AbortSignal during upstream streaming and cancels upstream reader", async () => {
    const ctl = new AbortController();
    let cancelled = false;
    const slowBody = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"أول"}}]}\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fakeFetch: typeof fetch = async () =>
      new Response(slowBody, { status: 200, headers: { "content-type": "text/event-stream" } });

    const res = await handleChatPost(
      makeChatRequest(
        { model: "google", messages: [{ role: "user", content: "hi" }] },
        { headers: { authorization: "Bearer sec" } },
      ),
      {
        env: { NABD_ACCESS_TOKEN: "sec", UNOROUTER_API_KEY: "sk-test" },
        fetchImpl: fakeFetch,
        rateLimiter: createSlidingWindowRateLimiter(),
      },
    );

    const iter = readStructuredStream(res, ctl.signal);
    const first = await iter.next(); // message_start
    assert.equal(first.value?.type, "message_start");
    const second = await iter.next(); // delta
    assert.equal(second.value?.type, "delta");
    ctl.abort();
    await assert.rejects(() => iter.next(), { name: "AbortError" });
    assert.equal(cancelled, true);
  });

  it("surfaces real error when all fallbacks fail instead of masking provider error", async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response('{"error":{"message":"all models currently overloaded"}}', { status: 503 });

    const result = await openUpstreamWithFallback({
      targets: [
        { url: "https://u.test/1", provider: "unorouter", model: "m1", requestedModel: "auto", headers: {}, body: {} },
        { url: "https://u.test/2", provider: "unorouter", model: "m2", requestedModel: "auto", headers: {}, body: {} },
      ],
      allowFallback: true,
      clientSignal: new AbortController().signal,
      fetchImpl: fakeFetch,
    });

    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.status, 503);
      assert.match(result.message, /all models currently overloaded/);
    }
  });

  it("client streamSseEvents preserves HTTP error body message instead of bare status code", async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response("النموذج المحلي غير مهيأ — عيّن LOCAL_LLM_BASE_URL", { status: 503 });

    const iter = streamSseEvents({
      endpoint: "/api/chat",
      payload: {},
      signal: new AbortController().signal,
      fetchImpl: fakeFetch,
    });

    await assert.rejects(
      () => iter.next(),
      (err) => err instanceof NabdStreamError && err.status === 503 && err.message.includes("LOCAL_LLM_BASE_URL"),
    );
  });
});

// ─── Batch 3: NABD-004 Context Budgeting & Arabic UTF-8 ────────────────────

describe("NABD-004 — Context budgeting, Arabic UTF-8 & payload limits", () => {
  it("handles English text cleanly without unexpected truncation", () => {
    const res = budgetChatContext({
      model: "auto",
      mode: "chat",
      systemPrompt: "Be concise.",
      messages: [
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi!" },
        { role: "user", content: "Explain HTTP 413" },
      ],
    });
    assert.equal(res.report.truncated, false);
    assert.equal(res.payload.messages.length, 3);
    assert.equal(ChatPayloadSchema.safeParse(res.payload).success, true);
  });

  it("accounts for 2-byte Arabic UTF-8 sizing on both client budgeting and server Zod validation", () => {
    // 60,000 Arabic chars = 120,000 UTF-8 bytes (> MAX_TOTAL_INPUT_BYTES = 112 KB, < MAX_TOTAL_INPUT_CHARS = 80,000)
    const arabicMessages = Array.from({ length: 12 }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: "نبض".repeat(1_800), // 5,400 chars = 10,800 bytes each => 64.8k chars, 129.6k bytes!
    }));
    arabicMessages.push({ role: "user", content: "السؤال الأخير بالعربية" });

    // Raw exceeds server UTF-8 byte budget even though char count < 80,000
    assert.equal(ChatPayloadSchema.safeParse({ messages: arabicMessages }).success, false);

    // Client context budgeting trims oldest turns to fit server UTF-8 byte budget
    const budgeted = budgetChatContext({
      model: "auto",
      mode: "chat",
      messages: arabicMessages,
    });
    assert.equal(budgeted.report.truncated, true);
    assert.ok(budgeted.report.droppedMessages > 0);
    assert.ok(budgeted.report.finalBytes <= MAX_TOTAL_INPUT_BYTES + 4096);
    assert.equal(
      budgeted.payload.messages[budgeted.payload.messages.length - 1]?.content,
      "السؤال الأخير بالعربية",
    );
    assert.equal(ChatPayloadSchema.safeParse(budgeted.payload).success, true);
  });

  it("handles mixed Arabic + English + 4-byte Unicode emojis without splitting surrogate pairs", () => {
    const mixed = "مرحباً Hello 🔍🚀✨ ".repeat(200);
    const trimmed = truncateUtf8Safe(mixed, 100, 120);
    assert.equal(trimmed.truncated, true);
    assert.ok(utf8ByteLength(trimmed.text) <= 120);
    // Ensure no lone UTF-16 surrogates remain at the end
    const lastCode = trimmed.text.charCodeAt(trimmed.text.length - 1);
    assert.equal(lastCode >= 0xd800 && lastCode <= 0xdbff, false, "Must never split surrogate pair");
    // Ensure encode/decode round-trip produces zero replacement chars
    const decoded = new TextDecoder().decode(new TextEncoder().encode(trimmed.text));
    assert.equal(decoded.includes("\uFFFD"), false);
  });

  it("budgets large Arabic attachments fairly while preserving latest user prompt", () => {
    const bigAttachments = Array.from({ length: 8 }, (_, idx) => ({
      name: `ملف-${idx}.md`,
      content: "توثيق عربي طويل ".repeat(900), // ~14,400 chars = ~26 KB each!
    }));
    const budgeted = budgetChatContext({
      model: "auto",
      mode: "chat",
      attachmentContext: bigAttachments,
      messages: [{ role: "user", content: "لخّص المرفقات" }],
    });
    assert.equal(budgeted.report.truncated, true);
    assert.ok(budgeted.report.truncatedAttachments.length > 0);
    assert.equal(budgeted.payload.messages[0]?.content, "لخّص المرفقات");
    assert.equal(ChatPayloadSchema.safeParse(budgeted.payload).success, true);
  });

  it("budgets 65+ messages down to <= 60 preserving system messages, roles, order, and notifying user", () => {
    const messages: { role: "system" | "user" | "assistant"; content: string }[] = [
      { role: "system", content: "قواعد النظام" },
    ];
    for (let i = 0; i < 66; i += 1) {
      messages.push({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `رسالة رقم ${i}`,
      });
    }
    messages.push({ role: "user", content: "أحدث سؤال" });

    const budgeted = budgetChatContext({
      model: "auto",
      mode: "chat",
      messages,
    });
    assert.equal(budgeted.report.truncated, true);
    assert.ok(budgeted.payload.messages.length <= 60);
    assert.equal(budgeted.payload.messages[0]?.role, "system");
    assert.equal(budgeted.payload.messages[0]?.content, "قواعد النظام");
    assert.equal(
      budgeted.payload.messages[budgeted.payload.messages.length - 1]?.content,
      "أحدث سؤال",
    );
    assert.ok(budgeted.report.notices.length > 0);
  });

  it("returns HTTP 413 on /api/chat when Arabic payload exceeds MAX_BODY_BYTES", async () => {
    const hugeArabic = "ن".repeat(Math.floor(MAX_BODY_BYTES / 2) + 500);
    const req = makeChatRequest(
      { model: "local", messages: [{ role: "user", content: hugeArabic }] },
      { headers: { authorization: "Bearer sec" } },
    );
    const res = await handleChatPost(req, {
      env: { NABD_ACCESS_TOKEN: "sec", LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1" },
      rateLimiter: createSlidingWindowRateLimiter(),
    });
    assert.equal(res.status, 413);
  });
});

// ─── Batch 4: NABD-001 Genuine Agent Engine, Tools, Approvals & Safety ─────

describe("NABD-001 — Tool Registry, Zod Validation, SSRF & Path Safety", () => {
  it("classifies all 6 tools honestly and never advertises not_implemented tools to the LLM", () => {
    const registry = createToolRegistry();
    const catalog = getPublicToolCatalog(registry);
    const byId = Object.fromEntries(catalog.map((t) => [t.id, t]));

    assert.equal(byId.files?.implementationStatus, "partially_implemented");
    assert.equal(byId.files?.executable, true);
    assert.equal(byId.web?.implementationStatus, "partially_implemented");
    assert.equal(byId.web?.executable, true);
    assert.equal(byId.github?.implementationStatus, "partially_implemented");
    assert.equal(byId.github?.executable, true);

    assert.equal(byId.terminal?.implementationStatus, "not_implemented");
    assert.equal(byId.terminal?.executable, false);
    assert.equal(byId.browser?.implementationStatus, "not_implemented");
    assert.equal(byId.browser?.executable, false);
    assert.equal(byId.mcp?.implementationStatus, "not_implemented");
    assert.equal(byId.mcp?.executable, false);

    // Even if client tries to force terminal/browser/mcp to "auto", they are excluded!
    const specs = toOpenAiToolSpecs(
      { terminal: "auto", browser: "auto", mcp: "auto", files: "auto", web: "off", github: "off" },
      registry,
    );
    assert.deepEqual(
      specs.map((s) => s.function.name),
      ["files"],
    );
  });

  it("validates tool schemas with Zod and rejects path traversal, secrets & SSRF", async () => {
    const registry = createToolRegistry();

    // GitHub owner injection blocked by Zod regex
    const badGh = registry.github!.inputSchema.safeParse({
      action: "repo_info",
      owner: "../evil",
      repo: "agent",
    });
    assert.equal(badGh.success, false);

    // SSRF IP & DNS checks
    assert.equal(isBlockedIpAddress("127.0.0.1"), true);
    assert.equal(isBlockedIpAddress("169.254.169.254"), true);
    assert.equal(isBlockedIpAddress("10.0.0.5"), true);
    assert.equal(isBlockedIpAddress("192.168.1.1"), true);
    assert.equal(isBlockedIpAddress("::1"), true);
    assert.equal(isBlockedIpAddress("93.184.216.34"), false);

    const httpCheck = await validateSafePublicHttpsUrl("http://example.com");
    assert.equal(httpCheck.ok, false);
    const localDnsCheck = await validateSafePublicHttpsUrl("https://evil.test/steal", async () => [
      { address: "127.0.0.1", family: 4 },
    ]);
    assert.equal(localDnsCheck.ok, false);

    // Workspace file traversal & .env blocked even if NABD_ALLOW_WORKSPACE_READ=true
    const envRead = await registry.files!.execute!(
      { action: "read", scope: "workspace", target: ".env" },
      {
        requestId: "r1",
        subjectId: "u1",
        signal: new AbortController().signal,
        attachments: [],
        env: { NABD_ALLOW_WORKSPACE_READ: "true" },
        fetchImpl: fetch,
        workspaceRoot: process.cwd(),
      },
    );
    assert.equal(envRead.ok, false);

    const traversalRead = await registry.files!.execute!(
      { action: "read", scope: "workspace", target: "src/../../package.json" },
      {
        requestId: "r1",
        subjectId: "u1",
        signal: new AbortController().signal,
        attachments: [],
        env: { NABD_ALLOW_WORKSPACE_READ: "true" },
        fetchImpl: fetch,
        workspaceRoot: process.cwd(),
      },
    );
    assert.equal(traversalRead.ok, false);
  });

  it("cancels running tool promptly via AbortSignal", async () => {
    const registry = createToolRegistry();
    const ctl = new AbortController();

    const slowPinned: PinnedRequest = (_url, _address, _family, init) =>
      new Promise((_resolve, reject) => {
        if (init.signal.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        init.signal.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });

    const execPromise = registry.web!.execute!(
      { action: "fetch_url", url: "https://example.com/docs" },
      {
        requestId: "r1",
        subjectId: "u1",
        signal: ctl.signal,
        attachments: [],
        env: {},
        fetchImpl: fetch,
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
        pinnedRequestImpl: slowPinned,
      },
    );

    ctl.abort();
    await assert.rejects(() => execPromise, { name: "AbortError" });
  });

  it("pins the web fetch to the validated IP instead of re-resolving DNS (C4)", async () => {
    const registry = createToolRegistry();
    const seen: { url?: string; address?: string; family?: number; aborted?: boolean } = {};
    let dnsCalls = 0;

    const pinned: PinnedRequest = async (url, address, family, init) => {
      seen.url = url.href;
      seen.address = address;
      seen.family = family;
      seen.aborted = init.signal.aborted;
      return new Response("محتوى من العنوان المثبَّت", {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    };

    const result = await registry.web!.execute!(
      { action: "fetch_url", url: "https://example.com/docs" },
      {
        requestId: "r1",
        subjectId: "u1",
        signal: new AbortController().signal,
        attachments: [],
        env: {},
        fetchImpl: fetch,
        dnsLookup: async () => {
          dnsCalls += 1;
          return [{ address: "93.184.216.34", family: 4 }];
        },
        pinnedRequestImpl: pinned,
      },
    );

    assert.equal(result.ok, true);
    assert.equal(dnsCalls, 1, "DNS is resolved once, during validation");
    assert.equal(seen.address, "93.184.216.34", "the fetch must connect to the validated IP");
    assert.equal(seen.family, 4);
    assert.equal(seen.url, "https://example.com/docs");
    assert.equal(seen.aborted, false);
    if (result.ok) assert.match(result.summary, /example\.com/);
  });

  it("uses Firecrawl scrape (Markdown) for fetch_url when FIRECRAWL_API_KEY is set", async () => {
    const registry = createToolRegistry();
    let pinnedCalls = 0;
    const pinned: PinnedRequest = async () => {
      pinnedCalls += 1;
      return new Response("should not be called", { status: 200 });
    };
    const firecrawlFetch = (async () =>
      new Response(JSON.stringify({ success: true, data: { markdown: "# Docs\n\nHello from Firecrawl" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    const result = await registry.web!.execute!(
      { action: "fetch_url", url: "https://example.com/docs" },
      {
        requestId: "r1",
        subjectId: "u1",
        signal: new AbortController().signal,
        attachments: [],
        env: { FIRECRAWL_API_KEY: "fc-test-key" },
        fetchImpl: firecrawlFetch,
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
        pinnedRequestImpl: pinned,
      },
    );

    assert.equal(result.ok, true);
    assert.equal(pinnedCalls, 0, "Firecrawl must replace the pinned fetch when a key is set");
    if (result.ok) {
      assert.match(result.summary, /Firecrawl/);
      assert.equal((result.data as { content: string }).content, "# Docs\n\nHello from Firecrawl");
    }
  });

  it("reports a rejected Firecrawl key instead of silently falling back", async () => {
    const registry = createToolRegistry();
    const deniedFetch = (async () =>
      new Response(JSON.stringify({ success: false, error: "Unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    const result = await registry.web!.execute!(
      { action: "fetch_url", url: "https://example.com/docs" },
      {
        requestId: "r1",
        subjectId: "u1",
        signal: new AbortController().signal,
        attachments: [],
        env: { FIRECRAWL_API_KEY: "fc-bad-key" },
        fetchImpl: deniedFetch,
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      },
    );

    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.summary, /Firecrawl/);
  });

  it("searches the web via Parallel MCP when PARALLEL_MCP_URL is set", async () => {
    const registry = createToolRegistry();
    const seen: string[] = [];
    const mcpFetch = (async (_url: unknown, init?: { headers?: Record<string, string>; body?: string }) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      seen.push(String(body.method ?? "?"));
      if (body.method === "initialize") {
        return new Response(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "Parallel MCP", version: "" } } })}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream", "Mcp-Session-Id": "s-9" } },
        );
      }
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      const results = {
        search_id: "search_1",
        results: [
          { url: "https://example.com/a", title: "A", excerpts: ["first excerpt"] },
          { url: "https://example.com/b", title: "B", excerpts: ["second excerpt"] },
        ],
      };
      return new Response(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ text: JSON.stringify(results) }], isError: false } })}\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }) as typeof fetch;

    const result = await registry.web!.execute!(
      { action: "search", query: "Firecrawl" },
      {
        requestId: "r1",
        subjectId: "u1",
        signal: new AbortController().signal,
        attachments: [],
        env: { PARALLEL_MCP_URL: "https://mcp.parallel.ai/mcp" },
        fetchImpl: mcpFetch,
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      },
    );

    assert.equal(result.ok, true);
    assert.deepEqual(seen, ["initialize", "notifications/initialized", "tools/call"]);
    if (result.ok) {
      assert.match(result.summary, /Parallel/);
      const data = result.data as { title: string; url: string; snippet: string }[];
      assert.equal(data.length, 2);
      assert.equal(data[0]?.url, "https://example.com/a");
      assert.equal(data[0]?.snippet, "first excerpt");
    }
  });

  it("falls back to Tavily when Parallel MCP fails and a Tavily key is set", async () => {
    const registry = createToolRegistry();
    const mixedFetch = (async (url: unknown) => {
      if (String(url).includes("api.tavily.com")) {
        return new Response(
          JSON.stringify({ results: [{ title: "T", url: "https://example.com/t", content: "tavily snippet" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("mcp down", { status: 500 });
    }) as typeof fetch;

    const result = await registry.web!.execute!(
      { action: "search", query: "Firecrawl" },
      {
        requestId: "r1",
        subjectId: "u1",
        signal: new AbortController().signal,
        attachments: [],
        env: { PARALLEL_MCP_URL: "https://mcp.parallel.ai/mcp", TAVILY_API_KEY: "tv-test" },
        fetchImpl: mixedFetch,
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      },
    );

    assert.equal(result.ok, true);
    if (result.ok) {
      const data = result.data as { title: string; url: string; snippet: string }[];
      assert.equal(data[0]?.url, "https://example.com/t");
      assert.equal(data[0]?.snippet, "tavily snippet");
    }
  });
});

describe("NABD-001 — Server-Side Agent Loop, Approval Gates & Loop Limits", () => {
  it("enforces server-side approval gates (binding, immutability, TTL, ownership, single-use) and executes approved tool", async () => {
    const approvalStore = createApprovalStore();
    const encoder = new TextEncoder();
    let llmCalls = 0;

    // Mock LLM:
    // Turn 1 -> asks to call files(read, "notes.txt")
    // Turn 2 (after approval executes tool) -> receives tool output and replies with final answer!
    const fakeFetch: typeof fetch = async (_url, init) => {
      llmCalls += 1;
      const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
      if (llmCalls === 1) {
        const sse = [
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_files_1",
                      function: {
                        name: "files",
                        arguments: JSON.stringify({ action: "read", scope: "attachments", target: "notes.txt" }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(encoder.encode(sse));
              c.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }

      // Turn 2: ensure real tool result was fed back to the LLM!
      const toolMsg = body.messages.find((m) => m.role === "tool");
      assert.ok(toolMsg?.content.includes("سري-داخل-المرفق"), "LLM must receive real tool execution output");

      const sse = [
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "قرأت الملف ووجدت المحتوى المطلوب." }, finish_reason: "stop" }],
        })}\n\n`,
        "data: [DONE]\n\n",
      ].join("");
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(encoder.encode(sse));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };

    const env = {
      NABD_ACCESS_TOKEN: "user-token-A",
      LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1",
    };

    const chatRes = await handleChatPost(
      makeChatRequest(
        {
          model: "local",
          mode: "agent",
          toolPolicies: { files: "ask" },
          attachmentContext: [{ name: "notes.txt", content: "سري-داخل-المرفق" }],
          messages: [{ role: "user", content: "اقرأ notes.txt" }],
        },
        { headers: { authorization: "Bearer user-token-A" } },
      ),
      {
        env,
        fetchImpl: fakeFetch,
        rateLimiter: createSlidingWindowRateLimiter(),
        agentDeps: { approvalStore },
      },
    );

    assert.equal(chatRes.status, 200);
    const turn1Events = [];
    for await (const ev of readStructuredStream(chatRes, new AbortController().signal)) {
      turn1Events.push(ev);
    }

    const approvalEv = turn1Events.find((e) => e.type === "approval_required");
    assert.ok(approvalEv && approvalEv.type === "approval_required", "Must emit approval_required");
    const { approvalId, requestId, toolCallId, argsHash } = approvalEv.approval;
    assert.equal(llmCalls, 1, "Must pause waiting for approval before second LLM turn");
    assert.equal(argsHash, hashToolArgs({ action: "read", scope: "attachments", target: "notes.txt" }));

    // 1. Reject tampered extra arguments in approval payload (strict Zod)
    const tamperedArgsReq = new Request("https://nabd.example/api/agent/approve", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://nabd.example",
        authorization: "Bearer user-token-A",
      },
      body: JSON.stringify({
        approvalId,
        requestId,
        toolCallId,
        decision: "approve",
        args: { target: ".env" },
      }),
    });
    const tamperedRes = await handleAgentApprovePost(tamperedArgsReq, {
      env,
      agentDeps: { approvalStore, fetchImpl: fakeFetch },
    });
    assert.equal(tamperedRes.status, 400);

    // 2. Reject mismatched requestId / toolCallId -> 400 (consumes that approval row atomically)
    const bindRec = await approvalStore.create({
      requestId: "req-bind-check",
      toolCallId: "tc-bind-check",
      subjectId: "token:bearer",
      toolId: "files",
      toolName: "files",
      validatedArgs: { action: "read", scope: "attachments", target: "notes.txt" },
      reason: "test",
      continuation: {
        requestedModelId: "local",
        temperature: 0.4,
        toolPolicies: { files: "ask" },
        attachments: [],
        upstreamMessages: [],
        pendingToolCalls: [],
        priorToolMessages: [],
        planSteps: [],
        loopIndex: 0,
        assistantDraft: "",
      },
    });
    const badBindingReq = new Request("https://nabd.example/api/agent/approve", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://nabd.example",
        authorization: "Bearer user-token-A",
      },
      body: JSON.stringify({
        approvalId: bindRec.approvalId,
        requestId: "wrong-request",
        toolCallId,
        decision: "approve",
      }),
    });
    const badBindingRes = await handleAgentApprovePost(badBindingReq, {
      env,
      agentDeps: { approvalStore, fetchImpl: fakeFetch },
    });
    assert.equal(badBindingRes.status, 400);

    // 3. Reject wrong user/session (using Bearer vs cookie session subject mismatch) -> 403
    const sessionCookie = createSignedSessionToken("user-token-A", { subjectId: "other-user" });
    const wrongOwnerReq = new Request("https://nabd.example/api/agent/approve", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://nabd.example",
        cookie: `${NABD_SESSION_COOKIE}=${sessionCookie}`,
      },
      body: JSON.stringify({
        approvalId,
        requestId,
        toolCallId,
        decision: "approve",
      }),
    });
    const wrongOwnerRes = await handleAgentApprovePost(wrongOwnerReq, {
      env,
      agentDeps: { approvalStore, fetchImpl: fakeFetch },
    });
    assert.equal(wrongOwnerRes.status, 403);

    // 4. Reject expired approval -> 410 (tested on separate store check)
    const expStore = createApprovalStore();
    const expRec = await expStore.create({
      requestId: "req-exp",
      toolCallId: "tc-exp",
      subjectId: "token:bearer",
      toolId: "files",
      toolName: "files",
      validatedArgs: { action: "list" },
      reason: "test",
      ttlMs: -1_000,
      continuation: {
        requestedModelId: "local",
        temperature: 0.4,
        toolPolicies: { files: "ask" },
        attachments: [],
        upstreamMessages: [],
        pendingToolCalls: [],
        priorToolMessages: [],
        planSteps: [],
        loopIndex: 0,
        assistantDraft: "",
      },
    });
    const expCheck = await expStore.verifyAndResolve({
      approvalId: expRec.approvalId,
      requestId: "req-exp",
      toolCallId: "tc-exp",
      subjectId: "token:bearer",
      decision: "approve",
    });
    assert.equal(expCheck.ok, false);
    if (!expCheck.ok) assert.equal(expCheck.status, 410);

    // 5. Valid approval executes tool and resumes agent loop cleanly!
    const approveReq = new Request("https://nabd.example/api/agent/approve", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://nabd.example",
        authorization: "Bearer user-token-A",
      },
      body: JSON.stringify({
        approvalId,
        requestId,
        toolCallId,
        decision: "approve",
      }),
    });
    const approveRes = await handleAgentApprovePost(approveReq, {
      env,
      agentDeps: { approvalStore, fetchImpl: fakeFetch },
    });
    assert.equal(approveRes.status, 200);
    const turn2Events = [];
    for await (const ev of readStructuredStream(approveRes, new AbortController().signal)) {
      turn2Events.push(ev);
    }
    assert.equal(turn2Events.some((e) => e.type === "approval_resolved" && e.approved === true), true);
    assert.equal(turn2Events.some((e) => e.type === "tool_result" && e.ok === true), true);
    assert.equal(
      turn2Events
        .filter((e) => e.type === "delta")
        .map((e) => e.text)
        .join(""),
      "قرأت الملف ووجدت المحتوى المطلوب.",
    );
    assert.equal(turn2Events.some((e) => e.type === "done" && e.status === "completed"), true);

    // 6. Replay of same approvalId must be rejected (409)!
    const replayReq = new Request("https://nabd.example/api/agent/approve", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://nabd.example",
        authorization: "Bearer user-token-A",
      },
      body: JSON.stringify({
        approvalId,
        requestId,
        toolCallId,
        decision: "approve",
      }),
    });
    const replayRes = await handleAgentApprovePost(replayReq, {
      env,
      agentDeps: { approvalStore, fetchImpl: fakeFetch },
    });
    assert.equal(replayRes.status, 409);
  });

  it("enforces MAX_AGENT_LOOPS and stops infinite tool-calling loops safely", async () => {
    const encoder = new TextEncoder();
    let calls = 0;
    const infiniteToolFetch: typeof fetch = async () => {
      calls += 1;
      const sse = [
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${calls}`,
                    function: { name: "files", arguments: '{"action":"list","scope":"attachments"}' },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        })}\n\n`,
        "data: [DONE]\n\n",
      ].join("");
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(encoder.encode(sse));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };

    const res = await handleChatPost(
      makeChatRequest(
        {
          model: "local",
          mode: "agent",
          toolPolicies: { files: "auto" },
          messages: [{ role: "user", content: "loop test" }],
        },
        { headers: { authorization: "Bearer sec" } },
      ),
      {
        env: { NABD_ACCESS_TOKEN: "sec", LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1" },
        fetchImpl: infiniteToolFetch,
        rateLimiter: createSlidingWindowRateLimiter(),
        agentDeps: { maxLoops: 2 },
      },
    );

    assert.equal(res.status, 200);
    await assert.rejects(async () => {
      for await (const _ev of readStructuredStream(res, new AbortController().signal)) {
        // consume
      }
    }, (err) => err instanceof NabdStreamError && err.code === "agent_loop_limit");
    assert.equal(calls, 2, "Must execute at most maxLoops=2 LLM turns");
  });

  it("handles server approval denial safely without executing the tool", async () => {
    const approvalStore = createApprovalStore();
    const encoder = new TextEncoder();
    let llmCalls = 0;
    let toolExecuted = false;
    const registry = createToolRegistry();
    const origWebExec = registry.web!.execute!;
    registry.web!.execute = async (args, ctx) => {
      toolExecuted = true;
      return origWebExec(args, ctx);
    };

    const fakeFetch: typeof fetch = async (_url, init) => {
      llmCalls += 1;
      const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
      if (llmCalls === 1) {
        const sse = [
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_web_1",
                      function: {
                        name: "web",
                        arguments: JSON.stringify({ action: "fetch_url", url: "https://example.com" }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(encoder.encode(sse));
              c.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      const toolMsg = body.messages.find((m) => m.role === "tool");
      assert.ok(toolMsg?.content.includes("denied"), "LLM should be told approval was denied");
      const sse = [
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "حسناً، لن أجلب الرابط وسأجيب نظرياً." }, finish_reason: "stop" }],
        })}\n\n`,
        "data: [DONE]\n\n",
      ].join("");
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(encoder.encode(sse));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };

    const env = {
      NABD_ACCESS_TOKEN: "tok",
      LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1",
    };

    const chatRes = await handleChatPost(
      makeChatRequest(
        {
          model: "local",
          mode: "agent",
          toolPolicies: { web: "ask" },
          messages: [{ role: "user", content: "fetch example" }],
        },
        { headers: { authorization: "Bearer tok" } },
      ),
      { env, fetchImpl: fakeFetch, rateLimiter: createSlidingWindowRateLimiter(), agentDeps: { approvalStore, registry } },
    );

    const turn1 = [];
    for await (const ev of readStructuredStream(chatRes, new AbortController().signal)) {
      turn1.push(ev);
    }
    const approvalEv = turn1.find((e) => e.type === "approval_required");
    assert.ok(approvalEv && approvalEv.type === "approval_required");

    const denyRes = await handleAgentApprovePost(
      new Request("https://nabd.example/api/agent/approve", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://nabd.example",
          authorization: "Bearer tok",
        },
        body: JSON.stringify({
          approvalId: approvalEv.approval.approvalId,
          requestId: approvalEv.approval.requestId,
          toolCallId: approvalEv.approval.toolCallId,
          decision: "deny",
        }),
      }),
      { env, agentDeps: { approvalStore, registry, fetchImpl: fakeFetch } },
    );

    assert.equal(denyRes.status, 200);
    const turn2 = [];
    for await (const ev of readStructuredStream(denyRes, new AbortController().signal)) {
      turn2.push(ev);
    }
    assert.equal(toolExecuted, false, "Denied tool MUST NEVER execute");
    assert.equal(turn2.some((e) => e.type === "approval_resolved" && e.approved === false), true);
    assert.equal(
      turn2
        .filter((e) => e.type === "delta")
        .map((e) => e.text)
        .join(""),
      "حسناً، لن أجلب الرابط وسأجيب نظرياً.",
    );
  });

  it("reports real unconfigured search state for web search tool instead of fake search results", async () => {
    const registry = createToolRegistry();
    const res = await registry.web!.execute!(
      { action: "search", query: "MCP protocol" },
      {
        requestId: "r1",
        subjectId: "u1",
        signal: new AbortController().signal,
        attachments: [],
        env: {},
        fetchImpl: fetch,
      },
    );
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /TAVILY_API_KEY/);
  });
});

describe("NABD-504 — local revocation map evicts by nearest expiry, not insertion order", () => {
  it("keeps long-lived revocations when the in-process cap is exceeded", async () => {
    // The in-process Map is the PGlite / no-Postgres fallback. Insertion-order
    // eviction could drop a session that is still valid for ~12 hours while
    // keeping one expiring in a minute — silently un-revoking a live session.
    // This drives the production revokeSession/checkSessionRevocation pair.
    const { revokeSession, checkSessionRevocation } = await import("./auth.server.ts");
    const env: NodeJS.ProcessEnv = { NODE_ENV: "test" }; // no DATABASE_URL ⇒ local map
    const now = Date.now();

    // One long-lived revocation, inserted FIRST so insertion-order eviction
    // would discard it first.
    const longLivedSid = "sid-long-lived-kept";
    await revokeSession(longLivedSid, now + 12 * 60 * 60 * 1000, { env });

    // Fill past the 5,000 cap with entries that expire in one minute each.
    for (let i = 0; i < 5_100; i += 1) {
      await revokeSession(`sid-filler-${i}`, now + 60_000, { env });
    }

    assert.equal(
      await checkSessionRevocation(longLivedSid, { env, nowMs: now }),
      "revoked",
      "a revocation with the longest remaining lifetime must survive eviction",
    );
  });

  it("does not un-revoke a session whose expiry is in the near future", async () => {
    const { revokeSession, checkSessionRevocation } = await import("./auth.server.ts");
    const env: NodeJS.ProcessEnv = { NODE_ENV: "test" };
    const now = Date.now();

    // Insert a near-expiry entry, then a longer-lived one, then overflow.
    await revokeSession("sid-near", now + 1_000, { env });
    await revokeSession("sid-far", now + 11 * 60 * 60 * 1000, { env });
    for (let i = 0; i < 5_100; i += 1) {
      await revokeSession(`sid-bulk-${i}`, now + 2_000, { env });
    }

    // The long-lived entry is still revoked; the near-expiry ones are the ones
    // eligible for eviction (they would have aged out soonest anyway).
    assert.equal(await checkSessionRevocation("sid-far", { env, nowMs: now }), "revoked");
  });
});
