/**
 * nabd-reliability.test.ts — اختبارات الاعتمادية لحدود البث SSE، حالة الواجهة، وإعادة المحاولة وبوابات الموافقة.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  NabdStreamError,
  parseStructuredSseFrame,
  readStructuredStream,
  streamSseEvents,
} from "./stream.ts";
import { formatSseEvent, type SseEvent } from "./sse-types.ts";
import { createApprovalStore } from "./agent/approvals.server.ts";
import { handleAgentApprovePost } from "./agent/approve-handler.server.ts";
import { createToolRegistry } from "./agent/tools.server.ts";
import { handleChatPost } from "./chat-handler.server.ts";
import { createSlidingWindowRateLimiter } from "./chat.server.ts";
import { activeConversation, useNabd } from "./store.ts";

function makeChunkedSseResponse(
  chunks: (string | Uint8Array)[],
  contentType = "text/event-stream; charset=utf-8",
): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": contentType } });
}

async function collectStructured(
  res: Response,
  signal = new AbortController().signal,
): Promise<SseEvent[]> {
  const out: SseEvent[] = [];
  for await (const ev of readStructuredStream(res, signal)) {
    out.push(ev);
  }
  return out;
}

describe("Reliability Fix 1 — SSE parsing, multi-chunk framing & network type boundaries", () => {
  it("parses fragmented multi-chunk structured SSE events and split Arabic UTF-8 bytes", async () => {
    const enc = new TextEncoder();
    const arabicBytes = enc.encode("مرحباً بك");
    const splitPrefix = enc.encode('data: {"type":"delta","text":"');
    const splitSuffix = enc.encode('"}\n\n');

    const res = makeChunkedSseResponse([
      'event: message_start\ndata: {"type":"message_start","requestId":"req-1",',
      '"provider":"local","model":"llama3","requestedModel":"local","fallback":false}\n\n',
      splitPrefix,
      arabicBytes.subarray(0, 5),
      arabicBytes.subarray(5),
      splitSuffix,
      'event: done\ndata: {"type":"done","status":"completed"}\n\n',
    ]);

    const events = await collectStructured(res);
    assert.equal(events.length, 3);
    assert.equal(events[0]?.type, "message_start");
    assert.deepEqual(events[1], { type: "delta", text: "مرحباً بك" });
    assert.equal(events[2]?.type, "done");
  });

  it("rejects invalid structured SSE events (e.g., agent_plan without steps, null approval, non-string delta)", async () => {
    const invalidPayloads = [
      'data: {"type":"agent_plan","plan":{"status":"running"}}\n\n',
      'data: {"type":"approval_required","approval":null}\n\n',
      'data: {"type":"delta","text":123}\n\n',
      'data: {"type":"tool_call","toolId":"files"}\n\n',
      'data: {"type":"error"}\n\n',
    ];

    for (const frame of invalidPayloads) {
      const res = makeChunkedSseResponse([
        'data: {"type":"message_start","requestId":"r1","provider":"local","model":"m","requestedModel":"local","fallback":false}\n\n',
        'data: {"type":"delta","text":"جزئي"}\n\n',
        frame,
      ]);
      await assert.rejects(
        () => collectStructured(res),
        (err) =>
          err instanceof NabdStreamError &&
          err.code === "invalid_event" &&
          err.partial === true,
        `Expected invalid_event NabdStreamError for frame: ${frame}`,
      );
    }
  });

  it("rejects multi-line malformed JSON frames instead of emitting broken JSON as text", async () => {
    const res = makeChunkedSseResponse([
      'data: {"type":"delta",\ndata: "text":"unterminated\n\n',
    ]);
    await assert.rejects(
      () => collectStructured(res),
      (err) => err instanceof NabdStreamError && err.code === "malformed_frame",
    );
  });

  it("surfaces SSE event: error with plain-text payload as NabdStreamError instead of delta text", async () => {
    const res = makeChunkedSseResponse([
      "event: error\ndata: تعذّر تنفيذ الطلب من المزوّد\n\n",
    ]);
    await assert.rejects(
      () => collectStructured(res),
      (err) =>
        err instanceof NabdStreamError &&
        err.message.includes("تعذّر تنفيذ الطلب من المزوّد"),
    );
  });

  it("treats premature EOF after agent_plan (before message_start) without done as unexpected_eof", async () => {
    const res = makeChunkedSseResponse([
      'event: agent_plan\ndata: {"type":"agent_plan","plan":{"status":"running","steps":[],"pendingApproval":null}}\n\n',
    ]);
    await assert.rejects(
      () => collectStructured(res),
      (err) => err instanceof NabdStreamError && err.code === "unexpected_eof",
    );
  });

  it("aborts promptly when a non-OK HTTP error response body stalls and caller aborts", async () => {
    let cancelled = false;
    const stalledErrorBody = new ReadableStream<Uint8Array>({
      start() {
        // Never enqueues or closes
      },
      cancel() {
        cancelled = true;
      },
    });
    const fakeFetch: typeof fetch = async () =>
      new Response(stalledErrorBody, {
        status: 503,
        headers: { "content-type": "text/plain" },
      });

    const ctl = new AbortController();
    const iter = streamSseEvents({
      endpoint: "/api/chat",
      payload: {},
      signal: ctl.signal,
      idleTimeoutMs: 5_000,
      fetchImpl: fakeFetch,
    });

    const pending = iter.next();
    await new Promise((r) => setTimeout(r, 15));
    ctl.abort();
    await assert.rejects(
      Promise.race([
        pending,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("readErrorText hung after abort")), 500),
        ),
      ]),
      { name: "AbortError" },
    );
    assert.equal(cancelled, true);
  });
});


function installBrowserShims() {
  const mem = new Map<string, string>();
  const g = globalThis as Record<string, unknown>;
  const prevStorage = g.localStorage;
  const prevRaf = g.requestAnimationFrame;
  const prevCaf = g.cancelAnimationFrame;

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

describe("Reliability Fix 2 — Store lifecycle, cancel/error recovery & anti-duplication", () => {
  const realFetch = globalThis.fetch;
  let restoreShims: (() => void) | null = null;

  beforeEach(() => {
    restoreShims = installBrowserShims();
    useNabd.getState().resetDemo();
  });

  afterEach(() => {
    useNabd.getState().resetDemo();
    globalThis.fetch = realFetch;
    restoreShims?.();
    restoreShims = null;
  });

  it("does not leave agentPlan stuck in 'running' or busy=true when stream disconnects mid-way", async () => {
    const encoder = new TextEncoder();
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(
              encoder.encode(
                formatSseEvent({
                  type: "message_start",
                  requestId: "req-drop",
                  provider: "local",
                  model: "llama3",
                  requestedModel: "local",
                  fallback: false,
                }),
              ),
            );
            c.enqueue(
              encoder.encode(
                formatSseEvent({
                  type: "agent_plan",
                  plan: {
                    status: "running",
                    steps: [
                      {
                        title: "تحليل المهمة",
                        tool: "router",
                        status: "running",
                        duration: "",
                        detail: "جارٍ التحليل",
                      },
                    ],
                    pendingApproval: null,
                  },
                }),
              ),
            );
            c.enqueue(encoder.encode(formatSseEvent({ type: "delta", text: "بداية الرد" })));
            // Abrupt EOF without done!
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      )) as typeof fetch;

    useNabd.getState().setMode("agent");
    await useNabd.getState().sendMessage("افحص المشروع");

    const state = useNabd.getState();
    assert.equal(state.busy, false);
    const conv = activeConversation(state);
    const assistant = conv?.messages[conv.messages.length - 1];
    assert.ok(assistant);
    assert.equal(assistant.streaming, false);
    assert.equal(assistant.error, true);
    assert.equal(assistant.incomplete, true);
    assert.match(assistant.text, /بداية الرد/);
    assert.match(assistant.text, /انقطع البث/);
    assert.equal(
      assistant.agentPlan?.status,
      "stopped",
      "Errored/disconnected agentPlan must transition from 'running' to 'stopped'",
    );
    assert.equal(assistant.agentPlan?.steps[0]?.status, "stopped");
  });

  it("does not allow an aborting older stream to clear busy=true of a newly started stream", async () => {
    const encoder = new TextEncoder();
    let fetchCall = 0;
    let releaseStream2!: () => void;

    globalThis.fetch = (async (_url, init) => {
      fetchCall += 1;
      if (fetchCall === 1) {
        // Stream 1: hangs until aborted, and its cancel() resolves asynchronously after 25ms
        const body1 = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode(formatSseEvent({ type: "delta", text: "من المحادثة الأولى" })));
          },
          async cancel() {
            await new Promise((r) => setTimeout(r, 25));
          },
        });
        return new Response(body1, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      // Stream 2: stays open until test finishes
      const body2 = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(encoder.encode(formatSseEvent({ type: "delta", text: "من المحادثة الثانية" })));
          releaseStream2 = () => {
            try {
              c.enqueue(encoder.encode(formatSseEvent({ type: "done", status: "completed" })));
              c.close();
            } catch {
              /* ignore if aborted */
            }
          };
          init?.signal?.addEventListener("abort", () => {
            try {
              c.error(new DOMException("Aborted", "AbortError"));
            } catch {
              /* ignore */
            }
          });
        },
      });
      return new Response(body2, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const p1 = useNabd.getState().sendMessage("سؤال 1");
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(useNabd.getState().busy, true);

    // Switch to a new chat while stream 1 is unwinding, and immediately send message 2
    useNabd.getState().newChat();
    const p2 = useNabd.getState().sendMessage("سؤال 2");
    assert.equal(useNabd.getState().busy, true);

    // Wait long enough for stream 1's async cancel() + finally/releaseBusy to finish while stream 2 is STILL open
    await p1;
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(
      useNabd.getState().busy,
      true,
      "Stream 1 cleanup must NEVER overwrite busy=true of active Stream 2",
    );

    releaseStream2();
    await p2;
    assert.equal(useNabd.getState().busy, false);
  });

  it("excludes failed assistant error banners from subsequent LLM payloads and avoids duplicate user messages on retry", async () => {
    const capturedPayloads: { messages: { role: string; content: string }[] }[] = [];
    let attempt = 0;

    globalThis.fetch = (async (_url, init) => {
      attempt += 1;
      const parsed = JSON.parse(String(init?.body)) as {
        messages: { role: string; content: string }[];
      };
      capturedPayloads.push(parsed);

      if (attempt === 1) {
        return new Response("خدمة مؤقتة غير متاحة", { status: 503 });
      }
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(
              enc.encode(
                formatSseEvent({
                  type: "message_start",
                  requestId: "r2",
                  provider: "local",
                  model: "llama3",
                  requestedModel: "local",
                  fallback: false,
                }),
              ),
            );
            c.enqueue(enc.encode(formatSseEvent({ type: "delta", text: "نجحت المحاولة" })));
            c.enqueue(enc.encode(formatSseEvent({ type: "done", status: "completed" })));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }) as typeof fetch;

    // 1. Initial send fails (503)
    await useNabd.getState().sendMessage("اشرح الخطة");
    const convAfterErr = activeConversation(useNabd.getState())!;
    assert.equal(convAfterErr.messages.length, 2);
    assert.equal(convAfterErr.messages[1]?.error, true);

    // 2. Follow-up message must NOT include the failed error banner in LLM history
    await useNabd.getState().sendMessage("حاول بسؤال إضافي");
    assert.equal(capturedPayloads.length, 2);
    assert.equal(
      capturedPayloads[1]?.messages.some(
        (m) => m.role === "assistant" && m.content.includes("تعذّر إتمام الطلب"),
      ),
      false,
      "Failed assistant error placeholder must never be sent to LLM",
    );

    // 3. Regenerating an earlier failed message keeps turn position & does not duplicate user message
    const conv = activeConversation(useNabd.getState())!;
    const errMsgId = conv.messages[1]!.id;
    useNabd.getState().regenerate(conv.id, errMsgId);
    await new Promise((r) => setTimeout(r, 25));

    const updatedConv = activeConversation(useNabd.getState())!;
    const userMessages = updatedConv.messages.filter((m) => m.role === "user");
    assert.equal(userMessages.length, 2, "Regenerate must not duplicate user messages");
    assert.equal(
      updatedConv.messages[1]?.role,
      "assistant",
      "Regenerated message must replace in-place rather than jumping after later turns",
    );
    assert.equal(
      capturedPayloads[2]?.messages.length,
      1,
      "Regenerating an earlier turn must send context only up to that turn",
    );
  });

  it("recovers pendingApproval on 401/429 pre-execution errors and resets to 'stopped' on 409/410/stream failures", async () => {
    const encoder = new TextEncoder();
    const approvalObj = {
      tool: "web",
      reason: "يتطلب موافقة",
      command: 'web({"action":"fetch_url","url":"https://example.com"})',
      approvalId: "app-1",
      requestId: "req-1",
      toolCallId: "tc-1",
      argsHash: "abc123",
      expiresAt: Date.now() + 300_000,
    };

    let callNum = 0;
    globalThis.fetch = (async () => {
      callNum += 1;
      if (callNum === 1) {
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(
                encoder.encode(
                  formatSseEvent({
                    type: "message_start",
                    requestId: "req-1",
                    provider: "local",
                    model: "llama3",
                    requestedModel: "local",
                    fallback: false,
                  }),
                ),
              );
              c.enqueue(
                encoder.encode(
                  formatSseEvent({
                    type: "agent_plan",
                    plan: { status: "running", steps: [], pendingApproval: null },
                  }),
                ),
              );
              c.enqueue(
                encoder.encode(formatSseEvent({ type: "approval_required", approval: approvalObj })),
              );
              c.enqueue(
                encoder.encode(formatSseEvent({ type: "done", status: "awaiting_approval" })),
              );
              c.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      if (callNum === 2) {
        // Recoverable rate-limit before approval is consumed on server
        return new Response("تم تجاوز حد طلبات الموافقة", { status: 429 });
      }
      // Terminal expired/consumed approval
      return new Response("انتهت المهلة الزمنية لطلب الموافقة", { status: 410 });
    }) as typeof fetch;

    useNabd.getState().setMode("agent");
    await useNabd.getState().sendMessage("اجلب التوثيق");
    let conv = activeConversation(useNabd.getState())!;
    const msgId = conv.messages[1]!.id;
    assert.equal(conv.messages[1]?.agentPlan?.status, "awaiting");
    assert.ok(conv.messages[1]?.agentPlan?.pendingApproval);

    // 429 before server execution preserves pendingApproval & awaiting status for retry
    await useNabd.getState().resolveApproval(conv.id, msgId, true);
    conv = activeConversation(useNabd.getState())!;
    assert.equal(useNabd.getState().busy, false);
    assert.equal(conv.messages[1]?.agentPlan?.status, "awaiting");
    assert.equal(conv.messages[1]?.agentPlan?.pendingApproval?.approvalId, "app-1");

    // 410 terminal failure transitions to 'stopped' and clears stale gate
    await useNabd.getState().resolveApproval(conv.id, msgId, true);
    conv = activeConversation(useNabd.getState())!;
    assert.equal(useNabd.getState().busy, false);
    assert.equal(conv.messages[1]?.agentPlan?.status, "stopped");
    assert.equal(conv.messages[1]?.agentPlan?.pendingApproval, null);
  });

  it("defensively enforces approval gate: denial or stop/abort never executes the underlying tool", async () => {
    const approvalStore = createApprovalStore();
    const registry = createToolRegistry();
    let executedCount = 0;
    const origExec = registry.web!.execute!;
    registry.web!.execute = async (args, ctx) => {
      executedCount += 1;
      return origExec(args, ctx);
    };

    const encoder = new TextEncoder();
    let llmTurns = 0;
    const upstreamFetch: typeof fetch = async () => {
      llmTurns += 1;
      if (llmTurns === 1) {
        const sse =
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "tc_web_safe",
                      function: {
                        name: "web",
                        arguments: JSON.stringify({
                          action: "fetch_url",
                          url: "https://example.com/docs",
                        }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          })}\n\n` + "data: [DONE]\n\n";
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
      const sse =
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "لن يتم تنفيذ الأداة بعد الرفض." }, finish_reason: "stop" }],
        })}\n\n` + "data: [DONE]\n\n";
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
      NABD_ACCESS_TOKEN: "test-only-token",
      LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1",
    };
    const rateLimiter = createSlidingWindowRateLimiter();

    globalThis.fetch = (async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const req = new Request(new URL(url, "https://nabd.example").href, {
        method: init?.method ?? "GET",
        headers: {
          "content-type": "application/json",
          origin: "https://nabd.example",
          authorization: "Bearer test-only-token",
        },
        body: init?.body,
        signal: init?.signal ?? undefined,
      });
      if (url.endsWith("/api/chat")) {
        return handleChatPost(req, {
          env,
          fetchImpl: upstreamFetch,
          rateLimiter,
          agentDeps: { approvalStore, registry },
        });
      }
      if (url.endsWith("/api/agent/approve")) {
        return handleAgentApprovePost(req, {
          env,
          agentDeps: { approvalStore, registry, fetchImpl: upstreamFetch },
        });
      }
      throw new Error(`Unexpected fetch URL in test: ${url}`);
    }) as typeof fetch;

    // Step 1: User starts agent request -> pauses at approval gate without executing tool
    useNabd.getState().setModel("local");
    useNabd.getState().setMode("agent");
    useNabd.getState().saveTools({ files: "auto", web: "ask", github: "ask" });
    await useNabd.getState().sendMessage("اقرأ الصفحة الخارجية");

    assert.equal(executedCount, 0, "Tool must never run before explicit user approval");
    const conv = activeConversation(useNabd.getState())!;
    const msg = conv.messages[conv.messages.length - 1]!;
    assert.equal(msg.agentPlan?.status, "awaiting");

    // Step 2: User denies -> resumes safely, tool still NEVER executes
    await useNabd.getState().resolveApproval(conv.id, msg.id, false);
    assert.equal(executedCount, 0, "Denied tool must never execute");
    const afterDeny = activeConversation(useNabd.getState())!.messages.at(-1)!;
    assert.equal(afterDeny.streaming, false);
    assert.match(afterDeny.text, /لن يتم تنفيذ الأداة بعد الرفض/);
    assert.equal(afterDeny.agentPlan?.pendingApproval, null);
  });

  it("handles stop() cancellation cleanly without executing gated tools or polluting next-turn history", async () => {
    const approvalStore = createApprovalStore();
    const registry = createToolRegistry();
    let executedCount = 0;
    const origExec = registry.web!.execute!;
    registry.web!.execute = async (args, ctx) => {
      executedCount += 1;
      return origExec(args, ctx);
    };

    const capturedHistories: { role: string; content: string }[][] = [];
    const encoder = new TextEncoder();

    globalThis.fetch = (async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as {
        messages: { role: string; content: string }[];
      };
      capturedHistories.push(parsed.messages);

      if (capturedHistories.length === 1) {
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(
              encoder.encode(
                formatSseEvent({
                  type: "agent_plan",
                  plan: {
                    status: "running",
                    steps: [
                      {
                        title: "تحليل المهمة",
                        tool: "router",
                        status: "running",
                        duration: "",
                        detail: "جارٍ التحليل",
                      },
                    ],
                    pendingApproval: null,
                  },
                }),
              ),
            );
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      }

      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(
              encoder.encode(
                formatSseEvent({
                  type: "message_start",
                  requestId: "r-next",
                  provider: "local",
                  model: "llama3",
                  requestedModel: "local",
                  fallback: false,
                }),
              ),
            );
            c.enqueue(encoder.encode(formatSseEvent({ type: "delta", text: "تم الاستئناف" })));
            c.enqueue(encoder.encode(formatSseEvent({ type: "done", status: "completed" })));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }) as typeof fetch;

    useNabd.getState().setMode("agent");
    const pending = useNabd.getState().sendMessage("ابدأ ثم توقف");
    await new Promise((r) => setTimeout(r, 15));
    useNabd.getState().stop();
    await pending;

    const afterStop = activeConversation(useNabd.getState())!;
    const stoppedMsg = afterStop.messages[afterStop.messages.length - 1]!;
    assert.equal(useNabd.getState().busy, false);
    assert.equal(stoppedMsg.streaming, false);
    assert.equal(stoppedMsg.error, false);
    assert.equal(stoppedMsg.aborted, true);
    assert.equal(stoppedMsg.agentPlan?.status, "stopped");
    assert.equal(stoppedMsg.agentPlan?.steps[0]?.status, "stopped");
    assert.equal(executedCount, 0);

    // Follow-up message must NOT send the empty stop placeholder to LLM
    await useNabd.getState().sendMessage("سؤال جديد");
    assert.equal(
      capturedHistories[1]?.some((m) => m.content.includes("تم إيقاف التوليد")),
      false,
    );
    assert.equal(await approvalStore.get("nonexistent"), undefined);
  });

  it("parses OpenAI empty/role-only chunks while rejecting event-typed invalid JSON and arrays", () => {
    const roleOnly = parseStructuredSseFrame(
      'data: {"id":"cmpl-1","choices":[{"index":0,"delta":{"role":"assistant"}}]}',
    );
    assert.equal(roleOnly.invalidEvent, false);
    assert.equal(roleOnly.malformedJson, false);
    assert.equal(roleOnly.sawOpenAiShape, true);
    assert.deepEqual(roleOnly.events, []);

    const invalidArray = parseStructuredSseFrame("data: [1, 2, 3]");
    assert.equal(invalidArray.invalidEvent, true);

    const invalidTypedHeader = parseStructuredSseFrame(
      'event: agent_plan\ndata: {"missing":"steps"}',
    );
    assert.equal(invalidTypedHeader.invalidEvent, true);
  });

  it("operates cleanly in Node without browser localStorage or requestAnimationFrame globals", async () => {
    // Temporarily remove shims installed by beforeEach
    const g = globalThis as Record<string, unknown>;
    delete g.localStorage;
    delete g.requestAnimationFrame;
    delete g.cancelAnimationFrame;

    const encoder = new TextEncoder();
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(
              encoder.encode(
                formatSseEvent({
                  type: "message_start",
                  requestId: "r-node",
                  provider: "local",
                  model: "llama3",
                  requestedModel: "local",
                  fallback: false,
                }),
              ),
            );
            c.enqueue(encoder.encode(formatSseEvent({ type: "delta", text: "يعمل بدون DOM" })));
            c.enqueue(encoder.encode(formatSseEvent({ type: "done", status: "completed" })));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      )) as typeof fetch;

    await useNabd.getState().sendMessage("اختبار Node");
    const conv = activeConversation(useNabd.getState())!;
    assert.equal(conv.messages.at(-1)?.text, "يعمل بدون DOM");
    assert.equal(useNabd.getState().busy, false);
  });
});
