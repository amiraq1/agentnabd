import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { callMcpTool, McpClientError } from "./mcp-client.server.ts";

const ENDPOINT = "https://mcp.parallel.ai/mcp";

function sseMessage(id: number, result: unknown): string {
  return `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`;
}

function jsonMessage(id: number, result: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

interface MockOpts {
  transport?: "sse" | "json";
  initProtocol?: string;
  initStatus?: number;
  callResult?: unknown;
  callError?: { code: number; message: string };
}

/** Mock fetch routing on the JSON-RPC method, recording every request. */
function mockMcpFetch(opts: MockOpts = {}) {
  const seen: { headers: Record<string, string>; body: Record<string, any> }[] = [];
  const fetchImpl = (async (_url: unknown, init?: { headers?: Record<string, string>; body?: string }) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, any>;
    seen.push({ headers: (init?.headers ?? {}) as Record<string, string>, body });
    if (body.method === "initialize") {
      if (opts.initStatus) return new Response("redirect", { status: opts.initStatus });
      const result = {
        protocolVersion: opts.initProtocol ?? "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "Parallel MCP", version: "" },
      };
      return opts.transport === "json"
        ? new Response(jsonMessage(body.id, result), {
            status: 200,
            headers: { "content-type": "application/json", "Mcp-Session-Id": "s-1" },
          })
        : new Response(sseMessage(body.id, result), {
            status: 200,
            headers: { "content-type": "text/event-stream", "Mcp-Session-Id": "s-1" },
          });
    }
    if (body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (body.method === "tools/call") {
      if (opts.callError) {
        const payload = JSON.stringify({ jsonrpc: "2.0", id: body.id, error: opts.callError });
        return new Response(`event: message\ndata: ${payload}\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      const result = opts.callResult ?? { content: [{ text: '{"results":[]}' }], isError: false };
      return opts.transport === "json"
        ? new Response(jsonMessage(body.id, result), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        : new Response(sseMessage(body.id, result), {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
    }
    return new Response("unknown method", { status: 400 });
  }) as typeof fetch;
  return { fetchImpl, seen };
}

describe("MCP client — Streamable HTTP (initialize + tools/call)", () => {
  it("calls web_search over SSE and forwards the session id", async () => {
    const { fetchImpl, seen } = mockMcpFetch({
      callResult: {
        content: [{ text: '{"search_id":"s","results":[{"url":"https://example.com","title":"T","excerpts":["e1"]}]}' }],
        isError: false,
      },
    });
    const res = await callMcpTool({
      endpoint: ENDPOINT,
      toolName: "web_search",
      args: { objective: "q", search_queries: ["q"] },
      fetchImpl,
      signal: new AbortController().signal,
    });
    assert.equal(res.isError, false);
    assert.match(res.contentText, /"search_id":"s"/);
    assert.deepEqual(
      seen.map((s) => s.body.method),
      ["initialize", "notifications/initialized", "tools/call"],
    );
    assert.equal(seen[0]?.headers["MCP-Protocol-Version"], "2025-03-26");
    assert.equal(seen[1]?.headers["Mcp-Session-Id"], "s-1");
    assert.equal(seen[2]?.headers["Mcp-Session-Id"], "s-1");
    assert.equal(seen[2]?.body.params.name, "web_search");
  });

  it("works over plain JSON responses (non-SSE servers)", async () => {
    const { fetchImpl } = mockMcpFetch({
      transport: "json",
      callResult: { content: [{ text: "hello" }], isError: false },
    });
    const res = await callMcpTool({
      endpoint: ENDPOINT,
      toolName: "web_search",
      args: { objective: "q", search_queries: ["q"] },
      fetchImpl,
      signal: new AbortController().signal,
    });
    assert.equal(res.contentText, "hello");
    assert.equal(res.isError, false);
  });

  it("rejects a JSON-RPC error from tools/call", async () => {
    const { fetchImpl } = mockMcpFetch({ callError: { code: -32602, message: "bad args" } });
    await assert.rejects(
      () =>
        callMcpTool({
          endpoint: ENDPOINT,
          toolName: "web_search",
          args: {},
          fetchImpl,
          signal: new AbortController().signal,
        }),
      (err: unknown) => err instanceof McpClientError && /bad args/.test(err.message),
    );
  });

  it("rejects an unsupported negotiated protocol", async () => {
    const { fetchImpl } = mockMcpFetch({ initProtocol: "2024-11-05" });
    await assert.rejects(
      () =>
        callMcpTool({
          endpoint: ENDPOINT,
          toolName: "web_search",
          args: {},
          fetchImpl,
          signal: new AbortController().signal,
        }),
      McpClientError,
    );
  });

  it("rejects a redirect instead of following it", async () => {
    const { fetchImpl } = mockMcpFetch({ initStatus: 301 });
    await assert.rejects(
      () =>
        callMcpTool({
          endpoint: ENDPOINT,
          toolName: "web_search",
          args: {},
          fetchImpl,
          signal: new AbortController().signal,
        }),
      McpClientError,
    );
  });
});
