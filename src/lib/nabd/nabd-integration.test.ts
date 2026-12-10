/**
 * nabd-integration.test.ts — اختبارات التكامل المحلي بين الخادم والعميل للدفعتين الأولى والثانية.
 *
 * تمرّر هذه الاختبارات استجابة `handleChatPost` الحقيقية (مع مزوّد LLM وهمي فقط)
 * مباشرة إلى `streamSseEvents` و`useNabd` دون محاكاة استجابة `/api/chat`.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { createApprovalStore } from "./agent/approvals.server.ts";
import { createToolRegistry } from "./agent/tools.server.ts";
import { handleChatPost } from "./chat-handler.server.ts";
import { createSlidingWindowRateLimiter } from "./chat.server.ts";
import type { SseEvent } from "./sse-types.ts";
import { activeConversation, useNabd } from "./store.ts";
import { NabdStreamError, parseStructuredSseFrame, streamSseEvents } from "./stream.ts";
import { openUpstreamWithFallback, type UpstreamAttemptTarget } from "./upstream.server.ts";

function installBrowserShims(): () => void {
  const g = globalThis as Record<string, unknown>;
  const prevStorage = g.localStorage;
  const prevRaf = g.requestAnimationFrame;
  const prevCaf = g.cancelAnimationFrame;

  const mem = new Map<string, string>();
  g.localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, String(v));
    },
    removeItem: (k: string) => {
      mem.delete(k);
    },
    clear: () => mem.clear(),
  };
  g.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0) as unknown as number;
  g.cancelAnimationFrame = (id: number) => clearTimeout(id);

  return () => {
    if (prevStorage === undefined) delete g.localStorage;
    else g.localStorage = prevStorage;
    if (prevRaf === undefined) delete g.requestAnimationFrame;
    else g.requestAnimationFrame = prevRaf;
    if (prevCaf === undefined) delete g.cancelAnimationFrame;
    else g.cancelAnimationFrame = prevCaf;
  };
}

function makeTestEnv(): NodeJS.ProcessEnv {
  return {
    NABD_ACCESS_TOKEN: "test-integration-token",
    LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1",
  };
}

function makeApiRequest(url: string, init?: RequestInit): Request {
  return new Request(new URL(url, "https://nabd.example").href, {
    method: init?.method ?? "GET",
    headers: {
      "content-type": "application/json",
      origin: "https://nabd.example",
      authorization: "Bearer test-integration-token",
    },
    body: init?.body,
    signal: init?.signal ?? undefined,
  });
}

function tapServerSseResponse(serverRes: Response, rawChunks: string[]): Response {
  if (!serverRes.body) return serverRes;
  const decoder = new TextDecoder();
  const tapped = serverRes.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        rawChunks.push(decoder.decode(chunk, { stream: true }));
        controller.enqueue(chunk);
      },
      flush() {
        const tail = decoder.decode();
        if (tail) rawChunks.push(tail);
      },
    }),
  );
  return new Response(tapped, {
    status: serverRes.status,
    statusText: serverRes.statusText,
    headers: serverRes.headers,
  });
}

function parseServerWireEvents(rawChunks: string[]): SseEvent[] {
  const normalized = rawChunks.join("").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const events: SseEvent[] = [];
  for (const frame of normalized.split("\n\n")) {
    if (!frame.trim()) continue;
    const parsed = parseStructuredSseFrame(frame);
    assert.equal(parsed.malformedJson, false, `Unexpected malformed server frame: ${frame}`);
    assert.equal(parsed.invalidEvent, false, `Unexpected invalid server frame: ${frame}`);
    events.push(...parsed.events);
  }
  return events;
}

async function waitUntil(predicate: () => boolean, label: string, maxTurns = 100): Promise<void> {
  for (let i = 0; i < maxTurns; i += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`Timed out waiting for condition: ${label}`);
}

describe("Client-Server SSE Integration (Batch 1 + Batch 2)", () => {
  const realFetch = globalThis.fetch;
  let restoreShims: (() => void) | null = null;

  beforeEach(() => {
    restoreShims = installBrowserShims();
    useNabd.getState().resetDemo();
  });

  afterEach(() => {
    mock.timers.reset();
    useNabd.getState().resetDemo();
    globalThis.fetch = realFetch;
    restoreShims?.();
    restoreShims = null;
  });

  it("2a (chat): streams real handleChatPost SSE to client until completion without duplicating done", async () => {
    const env = makeTestEnv();
    const rateLimiter = createSlidingWindowRateLimiter();
    const encoder = new TextEncoder();
    const serverWireChunks: string[] = [];

    const upstreamFetch: typeof fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: "مرحباً " } }] })}\n\n`,
              ),
            );
            c.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  choices: [{ delta: { content: "من التكامل المحلي!" }, finish_reason: "stop" }],
                })}\n\n`,
              ),
            );
            c.enqueue(encoder.encode("data: [DONE]\n\n"));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );

    globalThis.fetch = (async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      assert.ok(url.endsWith("/api/chat"), `Unexpected URL: ${url}`);
      const serverRes = await handleChatPost(makeApiRequest(url, init), {
        env,
        fetchImpl: upstreamFetch,
        rateLimiter,
      });
      return tapServerSseResponse(serverRes, serverWireChunks);
    }) as typeof fetch;

    useNabd.getState().setModel("local");
    useNabd.getState().setMode("chat");
    await useNabd.getState().sendMessage("تحقق من الاكتمال في المحادثة");

    const serverEvents = parseServerWireEvents(serverWireChunks);
    assert.equal(serverEvents.filter((e) => e.type === "done").length, 1);
    assert.equal(serverEvents.filter((e) => e.type === "error").length, 0);

    const state = useNabd.getState();
    assert.equal(state.busy, false);
    const conv = activeConversation(state);
    assert.ok(conv);
    const assistant = conv.messages.at(-1);
    assert.ok(assistant);
    assert.equal(assistant.text, "مرحباً من التكامل المحلي!");
    assert.equal(assistant.streaming, false);
    assert.equal(assistant.error, false);
    assert.equal(assistant.incomplete, false);
    assert.equal(assistant.aborted, false);
    assert.equal(assistant.provider, "local");
  });

  it("2a (agent): streams real runAgentLoopStream SSE to client with done plan and single done event", async () => {
    const env = makeTestEnv();
    const rateLimiter = createSlidingWindowRateLimiter();
    const encoder = new TextEncoder();
    const serverWireChunks: string[] = [];

    const upstreamFetch: typeof fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: "اكتملت " } }] })}\n\n`,
              ),
            );
            c.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  choices: [{ delta: { content: "مهمة الوكيل." }, finish_reason: "stop" }],
                })}\n\n`,
              ),
            );
            c.enqueue(encoder.encode("data: [DONE]\n\n"));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );

    globalThis.fetch = (async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      assert.ok(url.endsWith("/api/chat"), `Unexpected URL: ${url}`);
      const serverRes = await handleChatPost(makeApiRequest(url, init), {
        env,
        fetchImpl: upstreamFetch,
        rateLimiter,
        agentDeps: {
          approvalStore: createApprovalStore(),
          registry: createToolRegistry(),
        },
      });
      return tapServerSseResponse(serverRes, serverWireChunks);
    }) as typeof fetch;

    useNabd.getState().setModel("local");
    useNabd.getState().setMode("agent");
    await useNabd.getState().sendMessage("نفّذ مهمة الوكيل");

    const serverEvents = parseServerWireEvents(serverWireChunks);
    assert.equal(serverEvents.filter((e) => e.type === "done").length, 1);
    assert.equal(serverEvents.filter((e) => e.type === "error").length, 0);

    const state = useNabd.getState();
    assert.equal(state.busy, false);
    const assistant = activeConversation(state)?.messages.at(-1);
    assert.ok(assistant);
    assert.equal(assistant.text, "اكتملت مهمة الوكيل.");
    assert.equal(assistant.streaming, false);
    assert.equal(assistant.error, false);
    assert.equal(assistant.incomplete, false);
    assert.equal(assistant.agentPlan?.status, "done");
    assert.ok(assistant.agentPlan?.steps.every((step) => step.status === "done"));
  });

  it("2b: mid-stream truncated JSON/EOF in agent & chat surfaces error, preserves partial text, stops agentPlan, and never emits done", async () => {
    const env = makeTestEnv();
    const rateLimiter = createSlidingWindowRateLimiter();
    const encoder = new TextEncoder();

    // Part A: Agent mode — valid partial delta followed by truncated JSON at EOF
    const agentWireChunks: string[] = [];
    const truncatedAgentUpstream: typeof fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: "تحليل أولي: " } }] })}\n\n`,
              ),
            );
            c.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"مبتور'));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );

    globalThis.fetch = (async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const serverRes = await handleChatPost(makeApiRequest(url, init), {
        env,
        fetchImpl: truncatedAgentUpstream,
        rateLimiter,
        agentDeps: {
          approvalStore: createApprovalStore(),
          registry: createToolRegistry(),
        },
      });
      return tapServerSseResponse(serverRes, agentWireChunks);
    }) as typeof fetch;

    useNabd.getState().setModel("local");
    useNabd.getState().setMode("agent");
    await useNabd.getState().sendMessage("حلّل وأرسل ثم انقطع");

    const agentEvents = parseServerWireEvents(agentWireChunks);
    assert.equal(agentEvents.some((e) => e.type === "done"), false);
    assert.equal(agentEvents.filter((e) => e.type === "error").length, 1);

    assert.equal(useNabd.getState().busy, false);
    const agentMsg = activeConversation(useNabd.getState())?.messages.at(-1);
    assert.ok(agentMsg);
    assert.equal(agentMsg.streaming, false);
    assert.equal(agentMsg.error, true);
    assert.equal(agentMsg.incomplete, true);
    assert.match(agentMsg.text, /تحليل أولي:/);
    assert.match(agentMsg.text, /انقطع البث/);
    assert.equal(agentMsg.agentPlan?.status, "stopped");
    assert.equal(
      agentMsg.agentPlan?.steps.some((s) => s.status === "running" || s.status === "pending"),
      false,
    );

    // Part B: Chat mode — valid partial delta followed by EOF without finish_reason or [DONE]
    const chatWireChunks: string[] = [];
    const eofChatUpstream: typeof fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: "بداية الرد في المحادثة" } }] })}\n\n`,
              ),
            );
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );

    globalThis.fetch = (async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const serverRes = await handleChatPost(makeApiRequest(url, init), {
        env,
        fetchImpl: eofChatUpstream,
        rateLimiter,
      });
      return tapServerSseResponse(serverRes, chatWireChunks);
    }) as typeof fetch;

    useNabd.getState().newChat();
    useNabd.getState().setModel("local");
    useNabd.getState().setMode("chat");
    await useNabd.getState().sendMessage("رد منقطع");

    const chatEvents = parseServerWireEvents(chatWireChunks);
    assert.equal(chatEvents.some((e) => e.type === "done"), false);
    assert.equal(chatEvents.filter((e) => e.type === "error").length, 1);

    assert.equal(useNabd.getState().busy, false);
    const chatMsg = activeConversation(useNabd.getState())?.messages.at(-1);
    assert.ok(chatMsg);
    assert.equal(chatMsg.streaming, false);
    assert.equal(chatMsg.error, true);
    assert.equal(chatMsg.incomplete, true);
    assert.match(chatMsg.text, /بداية الرد في المحادثة/);
    assert.match(chatMsg.text, /انقطع البث/);
  });

  it("2c: cancelling while server reader awaits next chunk aborts upstream read, clears busy, and old stream teardown never mutates a newer request", async () => {
    const env = makeTestEnv();
    const rateLimiter = createSlidingWindowRateLimiter();
    const approvalStore = createApprovalStore();
    const registry = createToolRegistry();
    const encoder = new TextEncoder();

    let callIndex = 0;
    let firstUpstreamCancelled = false;
    let secondUpstreamCancelled = false;
    let releaseThirdRequest!: () => void;

    const upstreamFetch: typeof fetch = async () => {
      callIndex += 1;
      if (callIndex === 1) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ choices: [{ delta: { content: "دفعة أولى قبل الإيقاف" } }] })}\n\n`,
                ),
              );
              // Hangs indefinitely waiting for chunk 2
            },
            cancel() {
              firstUpstreamCancelled = true;
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }

      if (callIndex === 2) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ choices: [{ delta: { content: "بث قديم معلق" } }] })}\n\n`,
                ),
              );
            },
            async cancel() {
              secondUpstreamCancelled = true;
              await new Promise<void>((resolve) => setTimeout(resolve, 25));
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }

      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            releaseThirdRequest = () => {
              c.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    choices: [{ delta: { content: "رد الطلب الجديد بنجاح" }, finish_reason: "stop" }],
                  })}\n\n`,
                ),
              );
              c.enqueue(encoder.encode("data: [DONE]\n\n"));
              c.close();
            };
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };

    globalThis.fetch = (async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      assert.ok(url.endsWith("/api/chat"), `Unexpected URL: ${url}`);
      // Pass server Response directly without wrapping so client cancellation hits server cancel()
      return handleChatPost(makeApiRequest(url, init), {
        env,
        fetchImpl: upstreamFetch,
        rateLimiter,
        agentDeps: { approvalStore, registry },
      });
    }) as typeof fetch;

    // 1. Direct stop() while server reader.read() awaits chunk 2
    useNabd.getState().setModel("local");
    useNabd.getState().setMode("agent");
    const firstPending = useNabd.getState().sendMessage("طلب يتوقف يدوياً");
    // NABD-602: streamed text now passes through the sliding-window redactor,
    // which can legitimately hold the tail back until either more text arrives
    // or the quiet-timer fires. The delta here is shorter than the window, so
    // the deadline must cover that timer rather than a single event-loop turn.
    await waitUntil(
      () =>
        Boolean(
          activeConversation(useNabd.getState())?.messages
            .at(-1)
            ?.text.includes("دفعة أولى قبل الإيقاف"),
        ),
      "first partial delta delivered to client",
      400,
    );
    assert.equal(useNabd.getState().busy, true);
    assert.equal(firstUpstreamCancelled, false);

    useNabd.getState().stop();
    await firstPending;

    assert.equal(firstUpstreamCancelled, true);
    assert.equal(useNabd.getState().busy, false);
    const stoppedMsg = activeConversation(useNabd.getState())?.messages.at(-1);
    assert.ok(stoppedMsg);
    assert.equal(stoppedMsg.streaming, false);
    assert.equal(stoppedMsg.incomplete, true);
    assert.equal(stoppedMsg.agentPlan?.status, "stopped");

    // 2. Old stream aborted via newChat() while a newer request immediately starts
    useNabd.getState().newChat();
    useNabd.getState().setModel("local");
    useNabd.getState().setMode("agent");
    const oldPending = useNabd.getState().sendMessage("طلب قديم متداخل");
    await waitUntil(
      () =>
        Boolean(
          activeConversation(useNabd.getState())?.messages.at(-1)?.text.includes("بث قديم معلق"),
        ),
      "old stream partial delta delivered to client",
    );
    const oldConvId = useNabd.getState().activeConvId;
    assert.ok(oldConvId);

    useNabd.getState().newChat();
    useNabd.getState().setModel("local");
    useNabd.getState().setMode("chat");
    const newPending = useNabd.getState().sendMessage("طلب جديد بعد الإلغاء");
    const newConvId = useNabd.getState().activeConvId;
    assert.ok(newConvId && newConvId !== oldConvId);
    assert.equal(useNabd.getState().busy, true);

    await oldPending;
    await new Promise<void>((resolve) => setTimeout(resolve, 40));

    assert.equal(secondUpstreamCancelled, true);
    assert.equal(
      useNabd.getState().busy,
      true,
      "Old stream teardown must NEVER reset busy=true belonging to the new request",
    );
    assert.equal(useNabd.getState().activeConvId, newConvId);
    const newConvWhileOpen = useNabd.getState().conversations.find((c) => c.id === newConvId);
    assert.equal(newConvWhileOpen?.messages.at(-1)?.streaming, true);
    assert.equal(newConvWhileOpen?.messages.at(-1)?.text, "");

    releaseThirdRequest();
    await newPending;

    assert.equal(useNabd.getState().busy, false);
    const finishedNewMsg = activeConversation(useNabd.getState())?.messages.at(-1);
    assert.equal(finishedNewMsg?.text, "رد الطلب الجديد بنجاح");
    assert.equal(finishedNewMsg?.streaming, false);
    assert.equal(finishedNewMsg?.error, false);

    const oldConvAfter = useNabd.getState().conversations.find((c) => c.id === oldConvId);
    const oldMsgAfter = oldConvAfter?.messages.at(-1);
    assert.equal(oldMsgAfter?.streaming, false);
    assert.equal(oldMsgAfter?.agentPlan?.status, "stopped");
  });

  it("priority extra: abort or timeout unblocks stalled HTTP error body reading on both server and client", async () => {
    const env = makeTestEnv();
    const rateLimiter = createSlidingWindowRateLimiter();
    const encoder = new TextEncoder();

    // Part A: Client stop() aborts real handleChatPost stuck reading a stalled HTTP 502 error body
    let upstreamErrCancelledA = false;
    const stalledErrUpstream: typeof fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode("partial upstream err "));
            // Stalls indefinitely while server reads bounded error body
          },
          cancel() {
            upstreamErrCancelledA = true;
          },
        }),
        { status: 502, headers: { "content-type": "text/plain" } },
      );

    globalThis.fetch = (async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return handleChatPost(makeApiRequest(url, init), {
        env,
        fetchImpl: stalledErrUpstream,
        rateLimiter,
      });
    }) as typeof fetch;

    useNabd.getState().setModel("local");
    useNabd.getState().setMode("chat");
    const pendingStop = useNabd.getState().sendMessage("خطأ جسم معلق");
    await waitUntil(() => useNabd.getState().busy === true, "client entered busy state");
    await new Promise<void>((resolve) => setTimeout(resolve, 15));

    useNabd.getState().stop();
    await pendingStop;

    assert.equal(upstreamErrCancelledA, true, "Server readBoundedErrorBody must cancel stalled reader on abort");
    assert.equal(useNabd.getState().busy, false);
    assert.equal(activeConversation(useNabd.getState())?.messages.at(-1)?.streaming, false);

    // Part B: Server totalDeadlineMs expires while readBoundedErrorBody is stalled -> returns 504 without fallback
    let upstreamCalls = 0;
    let upstreamErrCancelledB = false;
    mock.timers.enable({ apis: ["setTimeout"] });

    const targets: UpstreamAttemptTarget[] = [
      {
        url: "https://upstream.invalid/v1/chat/m1",
        provider: "unorouter",
        model: "m1",
        requestedModel: "auto",
        headers: { "content-type": "application/json" },
        body: { model: "m1", stream: true },
      },
      {
        url: "https://upstream.invalid/v1/chat/m2",
        provider: "unorouter",
        model: "m2",
        requestedModel: "auto",
        headers: { "content-type": "application/json" },
        body: { model: "m2", stream: true },
      },
    ];

    const pendingTotal = openUpstreamWithFallback({
      targets,
      allowFallback: true,
      clientSignal: new AbortController().signal,
      fetchImpl: async () => {
        upstreamCalls += 1;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(encoder.encode("hanging 502 body"));
            },
            cancel() {
              upstreamErrCancelledB = true;
            },
          }),
          { status: 502, headers: { "content-type": "text/plain" } },
        );
      },
      timeouts: {
        connectTimeoutMs: 1000,
        ttfbTimeoutMs: 1000,
        idleTimeoutMs: 1000,
        totalDeadlineMs: 4000,
      },
    });

    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    mock.timers.tick(4000);

    const serverDeadlineRes = await pendingTotal;
    assert.equal(serverDeadlineRes.ok, false);
    assert.equal(serverDeadlineRes.status, 504);
    assert.equal(upstreamErrCancelledB, true);
    assert.equal(upstreamCalls, 1, "Must NOT call fallback target after totalDeadlineMs expires in stalled error body");
    mock.timers.reset();

    // Part C: Client streamSseEvents cancels stalled HTTP 502 error body when client signal aborts
    let clientErrCancelled = false;
    const clientAbortCtl = new AbortController();
    const clientPending = (async () => {
      for await (const _ev of streamSseEvents({
        endpoint: "/api/chat",
        payload: { model: "local", messages: [{ role: "user", content: "hi" }] },
        signal: clientAbortCtl.signal,
        fetchImpl: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(encoder.encode("partial client err"));
              },
              cancel() {
                clientErrCancelled = true;
              },
            }),
            { status: 502, headers: { "content-type": "text/plain" } },
          ),
      })) {
        // yields nothing
      }
    })();

    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    clientAbortCtl.abort();

    await assert.rejects(
      clientPending,
      (err: unknown) =>
        (err instanceof DOMException && err.name === "AbortError") ||
        err instanceof NabdStreamError,
    );
    assert.equal(clientErrCancelled, true);
  });
});
