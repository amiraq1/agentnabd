/**
 * Minimal Streamable HTTP MCP client (read-only tool calls) for agentnabd.
 *
 * Speaks JSON-RPC 2.0 over POST with `Accept: application/json, text/event-stream`,
 * negotiates protocol 2025-03-26, and calls a single tool per session:
 * initialize → notifications/initialized → tools/call.
 *
 * No MCP SDK dependency; uses the injected fetchImpl so tests can mock it.
 * Redirects are never followed (redirect: "manual") and a 3xx is an error,
 * matching the Parallel connector's transport rules.
 */

import { sanitizeErrorText } from "../chat.server.ts";
import { readStreamChunkWithSignal } from "../upstream.server.ts";

const SUPPORTED_PROTOCOLS = new Set(["2025-03-26", "2025-06-18", "2025-11-25"]);
const CLIENT_INFO = { name: "agentnabd", version: "1" };
export const MCP_MAX_RESPONSE_BYTES = 1024 * 1024;
const MCP_MAX_CONTENT_CHARS = 64 * 1024;

export class McpClientError extends Error {}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  result?: unknown;
  error?: { code?: number; message?: string };
}

function decodeMessage(payload: string, requestId: number): Record<string, unknown> | null {
  let message: JsonRpcMessage;
  try {
    message = JSON.parse(payload) as JsonRpcMessage;
  } catch {
    throw new McpClientError("خادم MCP أعاد رسالة JSON غير صالحة");
  }
  if (typeof message !== "object" || message === null || Array.isArray(message) || message.jsonrpc !== "2.0") {
    throw new McpClientError("خادم MCP أعاد رسالة JSON-RPC غير صالحة");
  }
  if (message.id !== requestId) return null;
  if (message.error) {
    const msg = sanitizeErrorText(
      typeof message.error.message === "string" ? message.error.message : "unknown error",
    );
    throw new McpClientError(`خادم MCP أعاد خطأ: ${msg}`);
  }
  if (typeof message.result !== "object" || message.result === null || Array.isArray(message.result)) {
    throw new McpClientError("خادم MCP أعاد نتيجة بلا كائن result");
  }
  return message.result as Record<string, unknown>;
}

function normalizeSseBuffer(text: string, flush: boolean): string {
  const withCrLf = text.replace(/\r\n/g, "\n");
  return flush ? withCrLf.replace(/\r/g, "\n") : withCrLf.replace(/\r(?!$)/g, "\n");
}

function parseSseDataLines(frame: string, requestId: number): Record<string, unknown> | null {
  const dataLines: string[] = [];
  for (const line of frame.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const afterColon = line.slice(5);
    dataLines.push(afterColon.startsWith(" ") ? afterColon.slice(1) : afterColon);
  }
  if (dataLines.length === 0) return null;
  return decodeMessage(dataLines.join("\n"), requestId);
}

async function readResult(
  res: Response,
  requestId: number,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  if (!res.body) {
    throw new McpClientError("خادم MCP أعاد استجابة فارغة");
  }
  const contentType = (res.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;

  try {
    if (contentType === "application/json") {
      let jsonBuf = "";
      while (true) {
        const { done, value } = await readStreamChunkWithSignal(reader, signal);
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > MCP_MAX_RESPONSE_BYTES) {
          throw new McpClientError("استجابة خادم MCP تتجاوز الحد المسموح");
        }
        jsonBuf += decoder.decode(value, { stream: true });
      }
      jsonBuf += decoder.decode();
      const result = decodeMessage(jsonBuf, requestId);
      if (result === null) throw new McpClientError("خادم MCP أعاد معرف طلب غير مطابق");
      return result;
    }

    // SSE: اقرأ تدريجياً وعُد فوراً عند أول رسالة تحمل معرف الطلب دون انتظار إغلاق البث.
    let sseBuf = "";
    while (true) {
      const { done, value } = await readStreamChunkWithSignal(reader, signal);
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MCP_MAX_RESPONSE_BYTES) {
        throw new McpClientError("استجابة بث خادم MCP تتجاوز الحد المسموح");
      }
      sseBuf += decoder.decode(value, { stream: true });
      sseBuf = normalizeSseBuffer(sseBuf, false);
      let sep = sseBuf.indexOf("\n\n");
      while (sep !== -1) {
        const frame = sseBuf.slice(0, sep);
        sseBuf = sseBuf.slice(sep + 2);
        if (frame.trim()) {
          const result = parseSseDataLines(frame, requestId);
          if (result !== null) return result;
        }
        sep = sseBuf.indexOf("\n\n");
      }
    }

    const tail = normalizeSseBuffer(sseBuf + decoder.decode(), true);
    if (tail.trim()) {
      for (const frame of tail.split("\n\n")) {
        if (!frame.trim()) continue;
        const result = parseSseDataLines(frame, requestId);
        if (result !== null) return result;
      }
    }
    throw new McpClientError("انتهى بث خادم MCP قبل وصول النتيجة");
  } finally {
    await reader.cancel().catch(() => {
      /* ignore */
    });
  }
}

export async function callMcpTool(options: {
  endpoint: string;
  toolName: string;
  args: Record<string, unknown>;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
}): Promise<{ contentText: string; isError: boolean }> {
  const { endpoint, toolName, args, fetchImpl, signal } = options;
  let sessionId: string | undefined;
  let protocol = "2025-03-26";
  let sequence = 0;

  const post = async (
    method: string,
    params: Record<string, unknown>,
    withId: boolean,
  ): Promise<Response | null> => {
    sequence += 1;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method, params };
    if (withId) payload.id = sequence;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": protocol,
    };
    if (sessionId) headers["Mcp-Session-Id"] = sessionId;
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal,
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {
        /* ignore */
      });
      throw new McpClientError(`خادم MCP أعاد إعادة توجيه (HTTP ${res.status})؛ تحقّق من الرابط`);
    }
    if (res.status === 202 && !withId) {
      await res.body?.cancel().catch(() => {
        /* ignore */
      });
      return null;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {
        /* ignore */
      });
      throw new McpClientError(`خادم MCP أعاد HTTP ${res.status}`);
    }
    const nextSession = res.headers.get("Mcp-Session-Id");
    if (nextSession) sessionId = nextSession;
    return res;
  };

  // 1. initialize
  const initRes = await post(
    "initialize",
    { protocolVersion: protocol, capabilities: {}, clientInfo: CLIENT_INFO },
    true,
  );
  const init = await readResult(initRes!, 1, signal);
  const negotiated = typeof init.protocolVersion === "string" ? init.protocolVersion : "";
  if (!SUPPORTED_PROTOCOLS.has(negotiated)) {
    throw new McpClientError(`خادم MCP تفاوض على بروتوكول غير مدعوم: ${negotiated || "؟"}`);
  }
  protocol = negotiated;
  const capabilities = init.capabilities as { tools?: unknown } | undefined;
  if (typeof capabilities !== "object" || capabilities === null || typeof capabilities.tools !== "object") {
    throw new McpClientError("خادم MCP لا يعلن قدرة الأدوات");
  }
  // 2. notifications/initialized
  const notifRes = await post("notifications/initialized", {}, false);
  await notifRes?.body?.cancel().catch(() => {
    /* ignore */
  });
  // 3. tools/call
  const callRes = await post("tools/call", { name: toolName, arguments: args }, true);
  const result = await readResult(callRes!, sequence, signal);
  const content = result.content as { text?: unknown }[] | undefined;
  const text = Array.isArray(content)
    ? content
        .map((c) => (typeof c?.text === "string" ? c.text : ""))
        .join("\n")
        .trim()
        .slice(0, MCP_MAX_CONTENT_CHARS)
    : "";
  return { contentText: text, isError: result.isError === true };
}
