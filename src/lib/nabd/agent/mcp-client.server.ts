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

const SUPPORTED_PROTOCOLS = new Set(["2025-03-26", "2025-06-18", "2025-11-25"]);
const CLIENT_INFO = { name: "agentnabd", version: "1" };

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
  if (typeof message !== "object" || message === null || message.jsonrpc !== "2.0") {
    throw new McpClientError("خادم MCP أعاد رسالة JSON-RPC غير صالحة");
  }
  if (message.id !== requestId) return null;
  if (message.error) {
    throw new McpClientError(`خادم MCP أعاد خطأ: ${message.error.message ?? "unknown error"}`);
  }
  if (typeof message.result !== "object" || message.result === null) {
    throw new McpClientError("خادم MCP أعاد نتيجة بلا كائن result");
  }
  return message.result as Record<string, unknown>;
}

async function readResult(res: Response, requestId: number): Promise<Record<string, unknown>> {
  const contentType = (res.headers.get("content-type") ?? "").split(";")[0]?.trim();
  if (contentType === "application/json") {
    const result = decodeMessage(await res.text(), requestId);
    if (result === null) throw new McpClientError("خادم MCP أعاد معرف طلب غير مطابق");
    return result;
  }
  // SSE: اجمع أسطر data: حتى رسالة تحمل معرف الطلب.
  const text = await res.text();
  let data: string[] = [];
  const flush = (): Record<string, unknown> | null => {
    if (data.length === 0) return null;
    const result = decodeMessage(data.join("\n"), requestId);
    data = [];
    return result;
  };
  for (const line of text.split("\n")) {
    const trimmed = line.replace(/\r$/, "");
    if (trimmed.startsWith("data:")) {
      data.push(trimmed.slice(5).trimStart());
    } else if (trimmed === "" && data.length > 0) {
      const result = flush();
      if (result !== null) return result;
    }
  }
  const last = flush();
  if (last !== null) return last;
  throw new McpClientError("انتهى بث خادم MCP قبل وصول النتيجة");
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
      throw new McpClientError(`خادم MCP أعاد إعادة توجيه (HTTP ${res.status})؛ تحقّق من الرابط`);
    }
    if (res.status === 202 && !withId) return null;
    if (!res.ok) {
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
  const init = await readResult(initRes!, 1);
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
  await post("notifications/initialized", {}, false);
  // 3. tools/call
  const callRes = await post("tools/call", { name: toolName, arguments: args }, true);
  const result = await readResult(callRes!, sequence);
  const content = result.content as { text?: unknown }[] | undefined;
  const text = Array.isArray(content)
    ? content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("\n").trim()
    : "";
  return { contentText: text, isError: result.isError === true };
}
