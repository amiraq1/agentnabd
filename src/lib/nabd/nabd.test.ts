import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import {
  IDLE_TIMEOUT_MS,
  computeChatScrollTop,
  normalizeEndpoint,
  resolveConfiguredEndpoint,
} from "./catalog.ts";
import { extractDelta, readHttpStream, streamEndpoint } from "./stream.ts";

function makeStreamResponse(chunks: (string | Uint8Array)[], contentType: string): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
  return new Response(body, { headers: { "Content-Type": contentType } });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

async function collect(res: Response, signal = new AbortController().signal): Promise<string[]> {
  const out: string[] = [];
  for await (const part of readHttpStream(res, signal)) {
    out.push(part);
  }
  return out;
}

describe("readHttpStream", () => {
  it("parses LF SSE frames and stops at [DONE]", async () => {
    const res = makeStreamResponse(
      [
        'data: {"delta":"مرحباً"}\n\n',
        'data: {"choices":[{"delta":{"content":" بكم"}}]}\n\n',
        "data: [DONE]\n\n",
        'data: {"delta":"ignored"}\n\n',
      ],
      "text/event-stream; charset=utf-8",
    );
    assert.deepEqual(await collect(res), ["مرحباً", " بكم"]);
  });

  it("handles CRLF boundaries split across chunks (\\r|\\n and \\r\\n\\r|\\n)", async () => {
    const res = makeStreamResponse(
      [
        'data: {"delta":"أول"}\r',
        '\n\r',
        '\ndata: {"delta":" ثاني"}\r\n\r',
        '\ndata: {"text":" ثالث"}\r\n\r\n',
      ],
      "TEXT/EVENT-STREAM",
    );
    assert.deepEqual(await collect(res), ["أول", " ثاني", " ثالث"]);
  });

  it("flushes trailing SSE frames at EOF even without a trailing blank line", async () => {
    const res = makeStreamResponse(
      ['data: {"delta":"جزء1"}\r\n\r\ndata: {"delta":"جزء2"}'],
      "text/event-stream",
    );
    assert.deepEqual(await collect(res), ["جزء1", "جزء2"]);
  });

  it("handles trailing [DONE] at EOF without double newline", async () => {
    const res = makeStreamResponse(["data: مرحباً\n\ndata: [DONE]"], "text/event-stream");
    assert.deepEqual(await collect(res), ["مرحباً"]);
  });

  it("joins multi-line data: payloads in a single SSE event", async () => {
    const plainRes = makeStreamResponse(
      ["data: السطر الأول\ndata: السطر الثاني\n\n"],
      "text/event-stream",
    );
    assert.deepEqual(await collect(plainRes), ["السطر الأول\nالسطر الثاني"]);

    const jsonRes = makeStreamResponse(
      ['data: {"delta":\ndata: "مرحباً من سطرين"}\n\n'],
      "text/event-stream",
    );
    assert.deepEqual(await collect(jsonRes), ["مرحباً من سطرين"]);
  });

  it("ignores SSE comment lines such as : keepalive", async () => {
    const res = makeStreamResponse(
      [
        ": keepalive\n\n",
        ': keepalive\ndata: {"delta":"حي"}\n\n',
        ": keepalive\r\n",
      ],
      "text/event-stream",
    );
    assert.deepEqual(await collect(res), ["حي"]);
  });

  it("preserves single-space separation in plain-text SSE tokens", async () => {
    const res = makeStreamResponse(
      ["data: مرحباً\n\n", "data:  من \n\n", "data: Nabd\n\n"],
      "text/event-stream",
    );
    assert.deepEqual(await collect(res), ["مرحباً", " من ", "Nabd"]);
  });

  it("streams non-SSE plain text and preserves split UTF-8 multibyte bytes", async () => {
    const bytes = new TextEncoder().encode("نبض");
    const res = makeStreamResponse([bytes.slice(0, 3), bytes.slice(3)], "text/plain; charset=utf-8");
    const out = await collect(res);
    assert.equal(out.join(""), "نبض");
  });

  it("rejects immediately with AbortError when signal is aborted", async () => {
    const ctl = new AbortController();
    ctl.abort();
    const res = makeStreamResponse(['data: {"delta":"ignored"}\n\n'], "text/event-stream");
    await assert.rejects(() => collect(res, ctl.signal), { name: "AbortError" });
  });
});

describe("streamEndpoint", () => {
  it("enforces the 45-second idle timeout and resets the timer on each chunk", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const encoder = new TextEncoder();
      let streamController!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          streamController = c;
          c.enqueue(encoder.encode('data: {"delta":"أول"}\n\n'));
        },
      });
      const fakeFetch: typeof fetch = async () =>
        new Response(body, { headers: { "Content-Type": "text/event-stream" } });

      const ctl = new AbortController();
      const iter = streamEndpoint({
        endpoint: "/api/chat",
        payload: { ok: true },
        signal: ctl.signal,
        fetchImpl: fakeFetch,
      });

      const first = await iter.next();
      assert.equal(first.value, "أول");

      const pendingSecond = iter.next();
      await Promise.resolve();
      mock.timers.tick(30_000);
      streamController.enqueue(encoder.encode('data: {"delta":"ثاني"}\n\n'));
      const second = await pendingSecond;
      assert.equal(second.value, "ثاني");

      const pendingTimeout = iter.next();
      await Promise.resolve();
      mock.timers.tick(IDLE_TIMEOUT_MS - 1);
      await Promise.resolve();
      let settledEarly = false;
      void pendingTimeout.then(
        () => {
          settledEarly = true;
        },
        () => {
          settledEarly = true;
        },
      );
      await Promise.resolve();
      assert.equal(settledEarly, false);

      mock.timers.tick(1);
      await assert.rejects(pendingTimeout, /45 ثانية/);
    } finally {
      mock.timers.reset();
    }
  });

  it("resets the idle watchdog on : keepalive activity and formats custom seconds dynamically", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const encoder = new TextEncoder();
      let streamController!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          streamController = c;
        },
      });
      const fakeFetch: typeof fetch = async () =>
        new Response(body, { headers: { "Content-Type": "text/event-stream" } });

      const ctl = new AbortController();
      const iter = streamEndpoint({
        endpoint: "/api/chat",
        payload: {},
        signal: ctl.signal,
        idleTimeoutMs: 10_000,
        fetchImpl: fakeFetch,
      });

      const nextChunk = iter.next();
      await flushMicrotasks();
      mock.timers.tick(8_000);
      streamController.enqueue(encoder.encode(": keepalive\n\n"));
      await flushMicrotasks();
      mock.timers.tick(8_000);
      streamController.enqueue(encoder.encode('data: {"delta":"بعد الصمت"}\n\n'));
      assert.equal((await nextChunk).value, "بعد الصمت");

      const pendingTimeout = iter.next();
      await flushMicrotasks();
      mock.timers.tick(10_000);
      await assert.rejects(pendingTimeout, /10 ثانية/);
    } finally {
      mock.timers.reset();
    }
  });

  it("propagates caller cancellation as AbortError rather than an idle timeout", async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode('data: {"delta":"أول"}\n\n'));
      },
    });
    const fakeFetch: typeof fetch = async () =>
      new Response(body, { headers: { "Content-Type": "text/event-stream" } });

    const ctl = new AbortController();
    const iter = streamEndpoint({
      endpoint: "/api/chat",
      payload: {},
      signal: ctl.signal,
      idleTimeoutMs: 5_000,
      fetchImpl: fakeFetch,
    });

    assert.equal((await iter.next()).value, "أول");
    const pending = iter.next();
    ctl.abort();
    await assert.rejects(pending, { name: "AbortError" });
  });
});

describe("extractDelta", () => {
  it("extracts supported JSON shapes and falls back to raw text", () => {
    assert.equal(extractDelta('{"delta":{"text":"hi"}}'), "hi");
    assert.equal(extractDelta('{"response":"ok"}'), "ok");
    assert.equal(extractDelta("plain chunk"), "plain chunk");
    assert.equal(extractDelta("{not-json"), "{not-json");
  });
});

describe("computeChatScrollTop", () => {
  it("keeps the welcome screen at top when there are no messages", () => {
    assert.equal(computeChatScrollTop({ hasMessages: false, isSticky: true, scrollHeight: 920 }), 0);
    assert.equal(
      computeChatScrollTop({ hasMessages: false, isSticky: false, scrollHeight: 920 }),
      0,
    );
  });

  it("scrolls to bottom when messages exist and sticky tracking is enabled", () => {
    assert.equal(
      computeChatScrollTop({ hasMessages: true, isSticky: true, scrollHeight: 1400 }),
      1400,
    );
  });

  it("does not override scroll position when user scrolled up", () => {
    assert.equal(
      computeChatScrollTop({ hasMessages: true, isSticky: false, scrollHeight: 1400 }),
      null,
    );
  });
});

describe("normalizeEndpoint & resolveConfiguredEndpoint", () => {
  const origin = "http://localhost:8080";

  it("allows same-origin paths and external HTTPS, rejecting external HTTP and unsafe schemes", () => {
    assert.deepEqual(normalizeEndpoint(" /api/chat ", origin), {
      ok: true,
      value: "/api/chat",
      external: false,
    });
    assert.deepEqual(normalizeEndpoint("https://api.example.com/chat", origin), {
      ok: true,
      value: "https://api.example.com/chat",
      external: true,
    });
    assert.equal(normalizeEndpoint("http://evil.example/chat", origin).ok, false);
    assert.equal(normalizeEndpoint("javascript:alert(1)", origin).ok, false);
  });

  it("validates NABD_CONFIG.endpoint and avoids overwriting an active endpoint", () => {
    assert.equal(resolveConfiguredEndpoint(" /api/chat ", "", origin), "/api/chat");
    assert.equal(
      resolveConfiguredEndpoint("https://nabd.example/sse", "", origin),
      "https://nabd.example/sse",
    );
    assert.equal(resolveConfiguredEndpoint("http://evil.example/sse", "", origin), null);
    assert.equal(resolveConfiguredEndpoint("javascript:alert(1)", "", origin), null);
    assert.equal(resolveConfiguredEndpoint("   ", "", origin), null);
    assert.equal(resolveConfiguredEndpoint("/api/other", "/api/existing", origin), null);
  });
});
