/**
 * nabd-server-stream.test.ts — اختبارات إلغاء قراءة بث المزوّد، المهلات، ونهاية البث على الخادم.
 */

import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { runAgentLoopStream } from "./agent/engine.server.ts";
import { NabdStreamError, readStructuredStream } from "./stream.ts";
import type { SseEvent } from "./sse-types.ts";
import { openUpstreamWithFallback, type UpstreamAttemptTarget } from "./upstream.server.ts";

function makeTarget(model: string): UpstreamAttemptTarget {
  return {
    url: `https://upstream.invalid/v1/chat/${model}`,
    provider: "unorouter",
    model,
    requestedModel: "auto",
    headers: { "content-type": "application/json" },
    body: { model, stream: true },
  };
}

function makeStalledSseStream(
  initialChunks: string[],
  onCancel: () => void,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of initialChunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      // Intentionally stays open without listening to fetch AbortSignal
    },
    cancel() {
      onCancel();
    },
  });
}

function makeClosedSseStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

async function flushAsyncTicks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function raceImmediateTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return await Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      setImmediate(() => {
        setImmediate(() => {
          setImmediate(() => reject(new Error(`Hung without resolving: ${label}`)));
        });
      });
    }),
  ]);
}

async function collectSseRaw(res: Response): Promise<SseEvent[]> {
  const events: SseEvent[] = [];
  const text = await res.text();
  for (const frame of text.split("\n\n")) {
    const trimmed = frame.trim();
    if (!trimmed) continue;
    for (const line of trimmed.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      events.push(JSON.parse(payload) as SseEvent);
    }
  }
  return events;
}

describe("Server Stream Cancellation, Timeouts & EOF — Chat & Agent", () => {
  // ─── Case 1: Request aborts while reader.read() is pending ─────────────────

  it("1a (upstream Phase 2 TTFB): client abort unblocks pending reader.read() and cancels upstream reader", async () => {
    let cancelled = false;
    const stalled = makeStalledSseStream([], () => {
      cancelled = true;
    });
    const fakeFetch: typeof fetch = async () =>
      new Response(stalled, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });

    const clientCtl = new AbortController();
    const pending = openUpstreamWithFallback({
      targets: [makeTarget("m1")],
      allowFallback: false,
      clientSignal: clientCtl.signal,
      fetchImpl: fakeFetch,
      timeouts: { connectTimeoutMs: 300, ttfbTimeoutMs: 300, idleTimeoutMs: 300, totalDeadlineMs: 400 },
    });

    await flushAsyncTicks(2);
    clientCtl.abort();

    const result = await raceImmediateTimeout(pending, "upstream Phase 2 client abort");
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.aborted, true);
      assert.equal(result.status, 499);
    }
    assert.equal(cancelled, true, "Upstream reader must be cancelled");
  });

  it("1b (upstream Phase 3 streaming): client abort unblocks pending reader.read() cleanly without ERR_INVALID_STATE", async () => {
    let cancelled = false;
    const stalledAfterFirst = makeStalledSseStream(
      ['data: {"choices":[{"delta":{"content":"أول"}}]}\n\n'],
      () => {
        cancelled = true;
      },
    );
    const fakeFetch: typeof fetch = async () =>
      new Response(stalledAfterFirst, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });

    const clientCtl = new AbortController();
    const res = await openUpstreamWithFallback({
      targets: [makeTarget("m1")],
      allowFallback: false,
      clientSignal: clientCtl.signal,
      fetchImpl: fakeFetch,
      timeouts: { connectTimeoutMs: 300, ttfbTimeoutMs: 300, idleTimeoutMs: 300, totalDeadlineMs: 400 },
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;

    const reader = res.response.body!.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);

    clientCtl.abort();
    const afterAbort = await raceImmediateTimeout(
      (async () => {
        while (true) {
          const r = await reader.read();
          if (r.done) return "closed";
        }
      })(),
      "upstream Phase 3 client abort",
    );
    assert.equal(afterAbort, "closed");
    assert.equal(cancelled, true, "Upstream reader must be cancelled");
  });

  it("1c (agent engine): client abort unblocks pending reader.read() and cancels upstream reader", async () => {
    let cancelled = false;
    const stalledAfterFirst = makeStalledSseStream(
      ['data: {"choices":[{"delta":{"content":"وكيل"}}]}\n\n'],
      () => {
        cancelled = true;
      },
    );
    const fakeFetch: typeof fetch = async () =>
      new Response(stalledAfterFirst, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });

    const clientCtl = new AbortController();
    const res = await runAgentLoopStream({
      subjectId: "test-user",
      requestedModelId: "local",
      temperature: 0.4,
      toolPolicies: {},
      attachments: [],
      initialMessages: [{ role: "user", content: "اختبار الإلغاء" }],
      clientSignal: clientCtl.signal,
      deps: {
        env: { LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1" },
        fetchImpl: fakeFetch,
        timeouts: { connectTimeoutMs: 300, ttfbTimeoutMs: 300, idleTimeoutMs: 300, totalDeadlineMs: 400 },
      },
    });

    const reader = res.body!.getReader();
    await reader.read(); // agent_plan
    await flushAsyncTicks(2);

    clientCtl.abort();
    const ended = await raceImmediateTimeout(
      (async () => {
        while (true) {
          const r = await reader.read();
          if (r.done) return "closed";
        }
      })(),
      "agent engine reader.read() client abort",
    );
    assert.equal(ended, "closed");
    assert.equal(cancelled, true, "Agent upstream reader must be cancelled");
  });

  // ─── Case 2: Attempt timeout expires within total deadline ─────────────────

  it("2a (upstream connect timeout): connectTimeoutMs within totalDeadlineMs falls back to next provider", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let attempt = 0;
      const fakeFetch: typeof fetch = async (_url, init) => {
        attempt += 1;
        if (attempt === 1) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        }
        return new Response(
          makeClosedSseStream([
            'data: {"choices":[{"delta":{"content":"من البديل"},"finish_reason":"stop"}]}\n\n',
            "data: [DONE]\n\n",
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      };

      const pending = openUpstreamWithFallback({
        targets: [makeTarget("m1"), makeTarget("m2")],
        allowFallback: true,
        clientSignal: new AbortController().signal,
        fetchImpl: fakeFetch,
        timeouts: { connectTimeoutMs: 100, ttfbTimeoutMs: 1_000, idleTimeoutMs: 1_000, totalDeadlineMs: 5_000 },
      });

      await flushAsyncTicks(2);
      mock.timers.tick(100);

      const res = await raceImmediateTimeout(pending, "upstream connect fallback");
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.fallback, true);
        assert.equal(res.model, "m2");
      }
      assert.equal(attempt, 2);
    } finally {
      mock.timers.reset();
    }
  });

  it("2b (upstream TTFB on stalled stream): TTFB timeout within totalDeadlineMs falls back when allowFallback=true", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let attempt = 0;
      let cancelledFirst = false;
      const fakeFetch: typeof fetch = async () => {
        attempt += 1;
        if (attempt === 1) {
          return new Response(
            makeStalledSseStream([], () => {
              cancelledFirst = true;
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response(
          makeClosedSseStream([
            'data: {"choices":[{"delta":{"content":"من البديل"},"finish_reason":"stop"}]}\n\n',
            "data: [DONE]\n\n",
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      };

      const pending = openUpstreamWithFallback({
        targets: [makeTarget("m1"), makeTarget("m2")],
        allowFallback: true,
        clientSignal: new AbortController().signal,
        fetchImpl: fakeFetch,
        timeouts: { connectTimeoutMs: 1_000, ttfbTimeoutMs: 100, idleTimeoutMs: 1_000, totalDeadlineMs: 5_000 },
      });

      await flushAsyncTicks(2);
      mock.timers.tick(100);

      const res = await raceImmediateTimeout(pending, "upstream TTFB fallback");
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.fallback, true);
        assert.equal(res.model, "m2");
      }
      assert.equal(attempt, 2);
      assert.equal(cancelledFirst, true);
    } finally {
      mock.timers.reset();
    }
  });

  it("2c (upstream allowFallback=false): TTFB timeout returns 504 without calling another target", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let attempt = 0;
      const fakeFetch: typeof fetch = async () => {
        attempt += 1;
        return new Response(makeStalledSseStream([], () => {}), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };

      const pending = openUpstreamWithFallback({
        targets: [makeTarget("local-m1"), makeTarget("cloud-m2")],
        allowFallback: false,
        clientSignal: new AbortController().signal,
        fetchImpl: fakeFetch,
        timeouts: { connectTimeoutMs: 1_000, ttfbTimeoutMs: 100, idleTimeoutMs: 1_000, totalDeadlineMs: 5_000 },
      });

      await flushAsyncTicks(2);
      mock.timers.tick(100);

      const res = await raceImmediateTimeout(pending, "upstream local TTFB no-fallback");
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.status, 504);
      assert.equal(attempt, 1);
    } finally {
      mock.timers.reset();
    }
  });

  it("2d (agent engine): TTFB timeout before emission falls back; idle timeout AFTER delta does NOT fall back", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let calls1 = 0;
      const fetchTtfbFallback: typeof fetch = async () => {
        calls1 += 1;
        if (calls1 === 1) {
          return new Response(makeStalledSseStream([], () => {}), {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response(
          makeClosedSseStream([
            'data: {"choices":[{"delta":{"content":"رد البديل"},"finish_reason":"stop"}]}\n\n',
            "data: [DONE]\n\n",
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      };

      const res1 = await runAgentLoopStream({
        subjectId: "u1",
        requestedModelId: "auto",
        temperature: 0.4,
        toolPolicies: {},
        attachments: [],
        initialMessages: [{ role: "user", content: "hi" }],
        clientSignal: new AbortController().signal,
        deps: {
          env: { UNOROUTER_API_KEY: "sk-test" },
          fetchImpl: fetchTtfbFallback,
          timeouts: { connectTimeoutMs: 1_000, ttfbTimeoutMs: 100, idleTimeoutMs: 1_000, totalDeadlineMs: 5_000 },
        },
      });

      const events1Promise = (async () => {
        const out: SseEvent[] = [];
        for await (const ev of readStructuredStream(res1, new AbortController().signal)) out.push(ev);
        return out;
      })();
      await flushAsyncTicks(3);
      mock.timers.tick(100);
      const events1 = await raceImmediateTimeout(events1Promise, "agent TTFB fallback");
      assert.equal(calls1, 2);
      assert.equal(events1.some((e) => e.type === "delta" && e.text === "رد البديل"), true);

      let calls2 = 0;
      const fetchIdleMidStream: typeof fetch = async () => {
        calls2 += 1;
        return new Response(
          makeStalledSseStream(['data: {"choices":[{"delta":{"content":"جزئي"}}]}\n\n'], () => {}),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      };
      const res2 = await runAgentLoopStream({
        subjectId: "u1",
        requestedModelId: "auto",
        temperature: 0.4,
        toolPolicies: {},
        attachments: [],
        initialMessages: [{ role: "user", content: "hi" }],
        clientSignal: new AbortController().signal,
        deps: {
          env: { UNOROUTER_API_KEY: "sk-test" },
          fetchImpl: fetchIdleMidStream,
          timeouts: { connectTimeoutMs: 1_000, ttfbTimeoutMs: 100, idleTimeoutMs: 150, totalDeadlineMs: 5_000 },
        },
      });

      const deltas2: string[] = [];
      const err2Promise = (async () => {
        for await (const ev of readStructuredStream(res2, new AbortController().signal)) {
          if (ev.type === "delta") deltas2.push(ev.text);
        }
      })();
      await flushAsyncTicks(3);
      mock.timers.tick(150);
      await assert.rejects(
        raceImmediateTimeout(err2Promise, "agent mid-stream idle timeout"),
        (err) => err instanceof NabdStreamError && err.partial === true,
      );
      assert.equal(calls2, 1, "Must NEVER fall back after partial delta emission");
      assert.deepEqual(deltas2, ["جزئي"]);
    } finally {
      mock.timers.reset();
    }
  });

  // ─── Case 3: Total deadline expires before next attempt -> NO fallback ─────

  it("3a (upstream connect phase): does NOT start fallback attempt after totalDeadlineMs expires", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let calls = 0;
      const fakeFetch: typeof fetch = async (_url, init) => {
        calls += 1;
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      };

      const pending = openUpstreamWithFallback({
        targets: [makeTarget("m1"), makeTarget("m2"), makeTarget("m3")],
        allowFallback: true,
        clientSignal: new AbortController().signal,
        fetchImpl: fakeFetch,
        timeouts: { connectTimeoutMs: 500, ttfbTimeoutMs: 500, idleTimeoutMs: 1_000, totalDeadlineMs: 100 },
      });

      await flushAsyncTicks(2);
      mock.timers.tick(100);

      const res = await raceImmediateTimeout(pending, "upstream connect totalDeadlineMs");
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.status, 504);
      assert.equal(calls, 1);
    } finally {
      mock.timers.reset();
    }
  });

  it("3b (upstream stalled reader): does NOT start fallback attempt after totalDeadlineMs expires", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let calls = 0;
      const fakeFetch: typeof fetch = async () => {
        calls += 1;
        return new Response(makeStalledSseStream([], () => {}), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };

      const pending = openUpstreamWithFallback({
        targets: [makeTarget("m1"), makeTarget("m2"), makeTarget("m3")],
        allowFallback: true,
        clientSignal: new AbortController().signal,
        fetchImpl: fakeFetch,
        timeouts: { connectTimeoutMs: 1_000, ttfbTimeoutMs: 500, idleTimeoutMs: 1_000, totalDeadlineMs: 100 },
      });

      await flushAsyncTicks(2);
      mock.timers.tick(100);

      const res = await raceImmediateTimeout(pending, "upstream reader totalDeadlineMs");
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.status, 504);
      assert.equal(calls, 1);
    } finally {
      mock.timers.reset();
    }
  });

  it("3c (agent engine connect phase): does NOT start fallback attempt after totalDeadlineMs expires", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let calls = 0;
      const fakeFetch: typeof fetch = async (_url, init) => {
        calls += 1;
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      };

      const res = await runAgentLoopStream({
        subjectId: "u1",
        requestedModelId: "auto",
        temperature: 0.4,
        toolPolicies: {},
        attachments: [],
        initialMessages: [{ role: "user", content: "total deadline connect" }],
        clientSignal: new AbortController().signal,
        deps: {
          env: { UNOROUTER_API_KEY: "sk-test" },
          fetchImpl: fakeFetch,
          timeouts: { connectTimeoutMs: 500, ttfbTimeoutMs: 500, idleTimeoutMs: 1_000, totalDeadlineMs: 100 },
        },
      });

      const errPromise = (async () => {
        for await (const _ev of readStructuredStream(res, new AbortController().signal)) {
          /* consume */
        }
      })();
      await flushAsyncTicks(3);
      mock.timers.tick(100);

      await assert.rejects(
        raceImmediateTimeout(errPromise, "agent connect totalDeadlineMs"),
        (err) => err instanceof NabdStreamError,
      );
      assert.equal(calls, 1, "Agent engine must NOT call fallback targets after totalDeadlineMs expired");
    } finally {
      mock.timers.reset();
    }
  });

  it("3d (agent engine stalled reader): does NOT start fallback attempt after totalDeadlineMs expires", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let calls = 0;
      const fakeFetch: typeof fetch = async () => {
        calls += 1;
        return new Response(makeStalledSseStream([], () => {}), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };

      const res = await runAgentLoopStream({
        subjectId: "u1",
        requestedModelId: "auto",
        temperature: 0.4,
        toolPolicies: {},
        attachments: [],
        initialMessages: [{ role: "user", content: "total deadline reader" }],
        clientSignal: new AbortController().signal,
        deps: {
          env: { UNOROUTER_API_KEY: "sk-test" },
          fetchImpl: fakeFetch,
          timeouts: { connectTimeoutMs: 1_000, ttfbTimeoutMs: 500, idleTimeoutMs: 1_000, totalDeadlineMs: 100 },
        },
      });

      const errPromise = (async () => {
        for await (const _ev of readStructuredStream(res, new AbortController().signal)) {
          /* consume */
        }
      })();
      await flushAsyncTicks(3);
      mock.timers.tick(100);

      await assert.rejects(
        raceImmediateTimeout(errPromise, "agent reader totalDeadlineMs"),
        (err) => err instanceof NabdStreamError,
      );
      assert.equal(calls, 1, "Agent engine must NOT call fallback targets after totalDeadlineMs expired");
    } finally {
      mock.timers.reset();
    }
  });

  // ─── Case 4: Valid final frame without trailing separator vs truncated JSON ─

  it("4a (upstream valid final frame without trailing \\n\\n): preserves final delta and emits single done", async () => {
    const validRes = await openUpstreamWithFallback({
      targets: [makeTarget("m1")],
      allowFallback: false,
      clientSignal: new AbortController().signal,
      fetchImpl: async () =>
        new Response(
          makeClosedSseStream([
            'data: {"choices":[{"delta":{"content":"أول"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":" آخر"},"finish_reason":"stop"}]}',
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    });
    assert.equal(validRes.ok, true);
    if (validRes.ok) {
      const evs = await collectSseRaw(validRes.response);
      assert.deepEqual(
        evs.filter((e) => e.type === "delta").map((e) => e.text),
        ["أول", " آخر"],
      );
      assert.equal(evs.filter((e) => e.type === "done").length, 1);
    }
  });

  it("4b (upstream single JSON SSE frame at EOF without finish_reason/[DONE]): emits unexpected_eof instead of done", async () => {
    const incompleteSingleRes = await openUpstreamWithFallback({
      targets: [makeTarget("m1")],
      allowFallback: false,
      clientSignal: new AbortController().signal,
      fetchImpl: async () =>
        new Response(
          makeClosedSseStream(['data: {"choices":[{"delta":{"content":"ناقص"}}]}']),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    });
    assert.equal(incompleteSingleRes.ok, true);
    if (incompleteSingleRes.ok) {
      const evs = await collectSseRaw(incompleteSingleRes.response);
      assert.equal(evs.some((e) => e.type === "error" && e.code === "unexpected_eof"), true);
      assert.equal(evs.some((e) => e.type === "done"), false);
    }
  });

  it("4c (upstream truncated JSON at EOF): emits error and never emits done or raw JSON delta", async () => {
    const truncatedRes = await openUpstreamWithFallback({
      targets: [makeTarget("m1")],
      allowFallback: false,
      clientSignal: new AbortController().signal,
      fetchImpl: async () =>
        new Response(
          makeClosedSseStream([
            'data: {"choices":[{"delta":{"content":"صالح"},"finish_reason":"stop"}]}\n\n',
            'data: {"choices":[{"delta":',
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    });
    assert.equal(truncatedRes.ok, true);
    if (truncatedRes.ok) {
      const evs = await collectSseRaw(truncatedRes.response);
      assert.equal(evs.some((e) => e.type === "error" && e.code === "truncated_frame"), true);
      assert.equal(evs.some((e) => e.type === "done"), false);
      assert.equal(
        evs.some((e) => e.type === "delta" && e.text.includes('{"choices"')),
        false,
      );
    }
  });

  it("4d (agent engine valid final frame without trailing \\n\\n): preserves final delta and emits single done", async () => {
    const validAgentRes = await runAgentLoopStream({
      subjectId: "u1",
      requestedModelId: "local",
      temperature: 0.4,
      toolPolicies: {},
      attachments: [],
      initialMessages: [{ role: "user", content: "test" }],
      clientSignal: new AbortController().signal,
      deps: {
        env: { LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1" },
        fetchImpl: async () =>
          new Response(
            makeClosedSseStream([
              'data: {"choices":[{"delta":{"content":"بداية "}}]}\n\n',
              'data: {"choices":[{"delta":{"content":"نهاية"},"finish_reason":"stop"}]}',
            ]),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
      },
    });
    const validEvs = await collectSseRaw(validAgentRes);
    assert.equal(
      validEvs
        .filter((e) => e.type === "delta")
        .map((e) => e.text)
        .join(""),
      "بداية نهاية",
    );
    assert.equal(validEvs.filter((e) => e.type === "done").length, 1);
  });

  it("4e (agent engine truncated JSON at EOF after finish_reason): emits error and never emits done or raw JSON delta", async () => {
    const truncatedAgentRes = await runAgentLoopStream({
      subjectId: "u1",
      requestedModelId: "local",
      temperature: 0.4,
      toolPolicies: {},
      attachments: [],
      initialMessages: [{ role: "user", content: "test" }],
      clientSignal: new AbortController().signal,
      deps: {
        env: { LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1" },
        fetchImpl: async () =>
          new Response(
            makeClosedSseStream([
              'data: {"choices":[{"delta":{"content":"مكتمل ظاهرياً"},"finish_reason":"stop"}]}\n\n',
              'data: {"choices":[{"delta":',
            ]),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
      },
    });
    const truncEvs = await collectSseRaw(truncatedAgentRes);
    assert.equal(
      truncEvs.some((e) => e.type === "error"),
      true,
      "Truncated JSON at EOF in agent stream must produce an error event, never silent completion",
    );
    assert.equal(truncEvs.some((e) => e.type === "done"), false);
    assert.equal(
      truncEvs.some((e) => e.type === "delta" && e.text.includes('{"choices"')),
      false,
    );
  });

  it("4f (agent engine truncated JSON only at EOF without prior chunks): emits error and never treats raw JSON as text", async () => {
    const truncatedOnlyRes = await runAgentLoopStream({
      subjectId: "u1",
      requestedModelId: "local",
      temperature: 0.4,
      toolPolicies: {},
      attachments: [],
      initialMessages: [{ role: "user", content: "test" }],
      clientSignal: new AbortController().signal,
      deps: {
        env: { LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1" },
        fetchImpl: async () =>
          new Response(makeClosedSseStream(['data: {"choices":[{"delta":{"content":"مبتور']), {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
      },
    });
    const evs = await collectSseRaw(truncatedOnlyRes);
    assert.equal(evs.some((e) => e.type === "error"), true);
    assert.equal(evs.some((e) => e.type === "done"), false);
    assert.equal(
      evs.some((e) => e.type === "delta" && e.text.includes('{"choices"')),
      false,
    );
  });

  it("1d (direct downstream reader.cancel() without clientSignal abort): cancels upstream stream cleanly", async () => {
    let upstreamCancelled = 0;
    const stalled = makeStalledSseStream(
      ['data: {"choices":[{"delta":{"content":"دفعة"}}]}\n\n'],
      () => {
        upstreamCancelled += 1;
      },
    );
    const res = await runAgentLoopStream({
      subjectId: "u1",
      requestedModelId: "local",
      temperature: 0.4,
      toolPolicies: {},
      attachments: [],
      initialMessages: [{ role: "user", content: "cancel stream" }],
      clientSignal: new AbortController().signal,
      deps: {
        env: { LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1" },
        fetchImpl: async () =>
          new Response(stalled, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
        timeouts: { connectTimeoutMs: 500, ttfbTimeoutMs: 500, idleTimeoutMs: 500, totalDeadlineMs: 1_000 },
      },
    });

    const reader = res.body!.getReader();
    await reader.read(); // agent_plan
    await raceImmediateTimeout(reader.cancel(), "downstream reader.cancel()");
    await flushAsyncTicks(3);
    assert.equal(upstreamCancelled, 1);
  });
});
