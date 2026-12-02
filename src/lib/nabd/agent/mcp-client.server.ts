/**
 * Minimal Streamable HTTP MCP client (JSON-RPC 2.0 over HTTP/SSE) for agentnabd.
 *
 * Measured against MCP Streamable HTTP transport revisions `2025-03-26`,
 * `2025-06-18`, and `2025-11-25`. No MCP SDK dependency; stdio transport is not
 * implemented/supported in this serverless runtime.
 *
 * Transport guarantees:
 * - Redirects are never followed (`redirect: "manual"`, 3xx throws McpClientError).
 * - Response bodies and SSE frames are bounded (`MCP_MAX_RESPONSE_BYTES`).
 * - Session loss (HTTP 404 with active session) triggers one clean re-initialization.
 * - Server-supplied tool names, descriptions, schemas, and annotations are treated as
 *   untrusted metadata and strictly sanitized before exposure.
 */

import { createHash } from "node:crypto";
import { sanitizeErrorText } from "../chat.server.ts";
import { readStreamChunkWithSignal } from "../upstream.server.ts";

export const MCP_SUPPORTED_PROTOCOLS = new Set(["2025-03-26", "2025-06-18", "2025-11-25"]);
const CLIENT_INFO = { name: "agentnabd", version: "1" };
export const MCP_MAX_RESPONSE_BYTES = 1024 * 1024;
const MCP_MAX_CONTENT_CHARS = 64 * 1024;
const MCP_MAX_LIST_PAGES = 10;
const MCP_MAX_TOOL_NAME_LEN = 64;
const MCP_MAX_DESC_CHARS = 400;
const MCP_MAX_SCHEMA_BYTES = 16 * 1024;
const MCP_MAX_SCHEMA_DEPTH = 6;

export type McpErrorKind = "transport" | "timeout" | "tool" | "invalid_output";

export class McpClientError extends Error {
  readonly kind: McpErrorKind;
  readonly retryable: boolean;
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    options?: {
      kind?: McpErrorKind;
      retryable?: boolean;
      httpStatus?: number;
      retryAfterMs?: number;
    },
  ) {
    super(message);
    this.name = "McpClientError";
    this.kind = options?.kind ?? "transport";
    this.retryable = options?.retryable ?? false;
    this.httpStatus = options?.httpStatus;
    this.retryAfterMs = options?.retryAfterMs;
  }
}

export interface McpProgressInfo {
  message: string;
  progress?: number;
  total?: number;
}

export interface RawMcpToolDescriptor {
  name?: unknown;
  description?: unknown;
  inputSchema?: unknown;
  annotations?: unknown;
}

export interface SanitizedMcpToolDescriptor {
  serverId: string;
  rawName: string;
  namespacedId: string;
  description: string;
  /** Sanitized original schema (no `$ref`, bounded depth/size) for server-side validation. */
  validationSchema: Record<string, unknown>;
  /** Simplified OpenAI-compatible schema for model exposure only. */
  modelParameters: Record<string, unknown>;
  /** Untrusted server annotations preserved purely for optional UX hints (never policy). */
  untrustedAnnotations: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  /** SHA-256 fingerprint of raw sanitized metadata for post-registration drift detection. */
  metadataHash: string;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
}

function stripControlChars(text: string): string {
  // Preserve spaces/newlines; strip ASCII C0/C1 control characters and DEL.
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) || code === 0x0a) {
      out += text[i];
    }
  }
  return out;
}

function parseRetryAfterHeader(raw: string | null, nowMs = Date.now()): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(30_000, Number(trimmed) * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(30_000, Math.max(0, dateMs - nowMs));
  }
  return undefined;
}

function sanitizeJsonSchemaNode(
  node: unknown,
  depth = 0,
): unknown {
  if (depth > MCP_MAX_SCHEMA_DEPTH) return {};
  if (Array.isArray(node)) {
    return node.slice(0, 32).map((item) => sanitizeJsonSchemaNode(item, depth + 1));
  }
  if (!node || typeof node !== "object") {
    return node;
  }
  const obj = node as Record<string, unknown>;
  const clean: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    // Never follow remote or local JSON Schema $ref pointers from untrusted MCP servers.
    if (key === "$ref" || key === "$defs" || key === "definitions" || key === "$dynamicRef") {
      continue;
    }
    if (key === "description" && typeof val === "string") {
      clean.description = stripControlChars(val).trim().slice(0, 200);
      continue;
    }
    clean[key] = sanitizeJsonSchemaNode(val, depth + 1);
  }
  return clean;
}

/**
 * Strip schema directives (`$schema`, `$id`, `oneOf`/`anyOf`) only on the
 * model-facing schema so upstream function-calling endpoints accept it reliably,
 * while server-side validation continues checking `validationSchema`.
 */
export function normalizeMcpSchemaForModel(schema: Record<string, unknown>): Record<string, unknown> {
  const copy = (node: unknown, depth = 0): unknown => {
    if (depth > MCP_MAX_SCHEMA_DEPTH) return { type: "string" };
    if (Array.isArray(node)) return node.slice(0, 16).map((x) => copy(x, depth + 1));
    if (!node || typeof node !== "object") return node;
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj.oneOf) && obj.oneOf.length > 0) {
      const firstObj = obj.oneOf.find(
        (v) => v && typeof v === "object" && (v as { type?: unknown }).type !== "null",
      );
      return copy(firstObj ?? obj.oneOf[0], depth + 1);
    }
    if (Array.isArray(obj.anyOf) && obj.anyOf.length > 0) {
      const firstObj = obj.anyOf.find(
        (v) => v && typeof v === "object" && (v as { type?: unknown }).type !== "null",
      );
      return copy(firstObj ?? obj.anyOf[0], depth + 1);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === "$schema" || k === "$id" || k === "additionalProperties") continue;
      out[k] = copy(v, depth + 1);
    }
    return out;
  };
  const res = copy(schema, 0);
  if (!res || typeof res !== "object" || Array.isArray(res)) {
    return { type: "object", properties: {} };
  }
  const obj = res as Record<string, unknown>;
  if (!obj.type) obj.type = "object";
  if (obj.type === "object" && !obj.properties) obj.properties = {};
  return obj;
}

/** Validate arguments against the sanitized server-side MCP JSON Schema subset. */
export function validateArgsAgainstJsonSchema(
  args: unknown,
  schema: Record<string, unknown>,
): { ok: true; data: Record<string, unknown> } | { ok: false; errors: string[] } {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { ok: false, errors: ["المعاملات يجب أن تكون كائن JSON"] };
  }
  const input = args as Record<string, unknown>;
  const errors: string[] = [];
  const required = Array.isArray(schema.required)
    ? schema.required.filter((x): x is string => typeof x === "string")
    : [];
  for (const reqKey of required) {
    if (!(reqKey in input) || input[reqKey] === undefined || input[reqKey] === null) {
      errors.push(`الحقل المطلوب "${reqKey}" مفقود`);
    }
  }
  const props =
    schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, unknown>)
      : {};
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(input)) {
      if (!(key in props)) {
        errors.push(`الحقل "${key}" غير مسموح به في مخطط الأداة`);
      }
    }
  }
  for (const [key, propSchema] of Object.entries(props)) {
    if (!(key in input) || input[key] === undefined) continue;
    if (!propSchema || typeof propSchema !== "object") continue;
    const expectedType = (propSchema as { type?: unknown }).type;
    const val = input[key];
    if (expectedType === "string" && typeof val !== "string") {
      errors.push(`الحقل "${key}" يجب أن يكون نصاً (string)`);
    } else if (expectedType === "number" && (typeof val !== "number" || !Number.isFinite(val))) {
      errors.push(`الحقل "${key}" يجب أن يكون رقماً (number)`);
    } else if (
      expectedType === "integer" &&
      (typeof val !== "number" || !Number.isInteger(val))
    ) {
      errors.push(`الحقل "${key}" يجب أن يكون عدداً صحيحاً (integer)`);
    } else if (expectedType === "boolean" && typeof val !== "boolean") {
      errors.push(`الحقل "${key}" يجب أن يكون قيمة منطقية (boolean)`);
    } else if (expectedType === "array" && !Array.isArray(val)) {
      errors.push(`الحقل "${key}" يجب أن يكون مصفوفة (array)`);
    } else if (expectedType === "object" && (!val || typeof val !== "object" || Array.isArray(val))) {
      errors.push(`الحقل "${key}" يجب أن يكون كائناً (object)`);
    }
    const enumVals = (propSchema as { enum?: unknown }).enum;
    if (Array.isArray(enumVals) && !enumVals.includes(val)) {
      errors.push(`قيمة "${key}" خارج القيم المسموحة`);
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, data: input };
}

/**
 * Sanitize untrusted server-supplied MCP tool descriptor (`tools/list`).
 * Rejects invalid names/oversized schemas, strips control characters and `$ref`,
 * and records a metadata hash for post-registration drift detection.
 */
export function sanitizeMcpToolDescriptor(
  serverId: string,
  raw: RawMcpToolDescriptor,
): SanitizedMcpToolDescriptor | null {
  const safeServer = serverId.trim().replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24);
  if (!safeServer) return null;
  if (typeof raw.name !== "string") return null;
  const rawName = stripControlChars(raw.name).trim();
  if (!rawName || rawName.length > MCP_MAX_TOOL_NAME_LEN) return null;
  const sanitizedToolPart = rawName.replace(/[^a-zA-Z0-9_-]/g, "_");
  const namespacedId = `mcp_${safeServer}__${sanitizedToolPart}`.slice(0, 64);
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(namespacedId)) return null;

  const description =
    typeof raw.description === "string"
      ? stripControlChars(raw.description).replace(/\s+/g, " ").trim().slice(0, MCP_MAX_DESC_CHARS)
      : `MCP tool ${rawName} on ${safeServer}`;

  const rawSchemaObj =
    raw.inputSchema && typeof raw.inputSchema === "object" && !Array.isArray(raw.inputSchema)
      ? raw.inputSchema
      : { type: "object", properties: {} };
  const sanitizedSchema = sanitizeJsonSchemaNode(rawSchemaObj, 0);
  const validationSchema =
    sanitizedSchema && typeof sanitizedSchema === "object" && !Array.isArray(sanitizedSchema)
      ? (sanitizedSchema as Record<string, unknown>)
      : { type: "object", properties: {} };
  if (Buffer.byteLength(JSON.stringify(validationSchema), "utf8") > MCP_MAX_SCHEMA_BYTES) {
    return null;
  }

  const rawAnn =
    raw.annotations && typeof raw.annotations === "object" && !Array.isArray(raw.annotations)
      ? (raw.annotations as Record<string, unknown>)
      : {};
  const untrustedAnnotations = {
    ...(typeof rawAnn.readOnlyHint === "boolean" ? { readOnlyHint: rawAnn.readOnlyHint } : {}),
    ...(typeof rawAnn.destructiveHint === "boolean"
      ? { destructiveHint: rawAnn.destructiveHint }
      : {}),
    ...(typeof rawAnn.idempotentHint === "boolean" ? { idempotentHint: rawAnn.idempotentHint } : {}),
    ...(typeof rawAnn.openWorldHint === "boolean" ? { openWorldHint: rawAnn.openWorldHint } : {}),
  };

  const modelParameters = normalizeMcpSchemaForModel(validationSchema);
  const metadataHash = createHash("sha256")
    .update(JSON.stringify({ description, validationSchema }))
    .digest("hex");

  return {
    serverId: safeServer,
    rawName,
    namespacedId,
    description,
    validationSchema,
    modelParameters,
    untrustedAnnotations,
    metadataHash,
  };
}

export function detectMcpMetadataDrift(
  previousHash: string,
  nextDescriptor: SanitizedMcpToolDescriptor,
): boolean {
  return previousHash !== nextDescriptor.metadataHash;
}

function decodeMessage(
  payload: string,
  requestId: number,
  onProgress?: (info: McpProgressInfo) => void,
): { matched: true; result: Record<string, unknown> } | { matched: false } {
  let message: JsonRpcMessage;
  try {
    message = JSON.parse(payload) as JsonRpcMessage;
  } catch {
    throw new McpClientError("خادم MCP أعاد رسالة JSON غير صالحة", { kind: "invalid_output" });
  }
  if (typeof message !== "object" || message === null || Array.isArray(message) || message.jsonrpc !== "2.0") {
    throw new McpClientError("خادم MCP أعاد رسالة JSON-RPC غير صالحة", { kind: "invalid_output" });
  }
  if (message.method === "notifications/progress" && message.params && onProgress) {
    const p = message.params;
    const progress = typeof p.progress === "number" ? p.progress : undefined;
    const total = typeof p.total === "number" ? p.total : undefined;
    const msg =
      typeof p.message === "string"
        ? stripControlChars(p.message).slice(0, 160)
        : progress !== undefined
          ? `MCP progress: ${progress}${total !== undefined ? `/${total}` : ""}`
          : "MCP operation in progress";
    onProgress({ message: msg, progress, total });
    return { matched: false };
  }
  if (message.id !== requestId) return { matched: false };
  if (message.error) {
    const msg = sanitizeErrorText(
      typeof message.error.message === "string" ? message.error.message : "unknown error",
    );
    throw new McpClientError(`خادم MCP أعاد خطأ: ${msg}`, { kind: "tool" });
  }
  if (typeof message.result !== "object" || message.result === null || Array.isArray(message.result)) {
    throw new McpClientError("خادم MCP أعاد نتيجة بلا كائن result", { kind: "invalid_output" });
  }
  return { matched: true, result: message.result as Record<string, unknown> };
}

function normalizeSseBuffer(text: string, flush: boolean): string {
  const withCrLf = text.replace(/\r\n/g, "\n");
  return flush ? withCrLf.replace(/\r/g, "\n") : withCrLf.replace(/\r(?!$)/g, "\n");
}

function parseSseDataLines(
  frame: string,
  requestId: number,
  onProgress?: (info: McpProgressInfo) => void,
): Record<string, unknown> | null {
  const dataLines: string[] = [];
  for (const line of frame.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const afterColon = line.slice(5);
    dataLines.push(afterColon.startsWith(" ") ? afterColon.slice(1) : afterColon);
  }
  if (dataLines.length === 0) return null;
  const decoded = decodeMessage(dataLines.join("\n"), requestId, onProgress);
  return decoded.matched ? decoded.result : null;
}

async function readResult(
  res: Response,
  requestId: number,
  signal: AbortSignal,
  onProgress?: (info: McpProgressInfo) => void,
): Promise<Record<string, unknown>> {
  if (!res.body) {
    throw new McpClientError("خادم MCP أعاد استجابة فارغة", { kind: "invalid_output" });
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
          throw new McpClientError("استجابة خادم MCP تتجاوز الحد المسموح", {
            kind: "invalid_output",
          });
        }
        jsonBuf += decoder.decode(value, { stream: true });
      }
      jsonBuf += decoder.decode();
      const decoded = decodeMessage(jsonBuf, requestId, onProgress);
      if (!decoded.matched) {
        throw new McpClientError("خادم MCP أعاد معرف طلب غير مطابق", { kind: "invalid_output" });
      }
      return decoded.result;
    }

    // SSE: اقرأ تدريجياً وعُد فوراً عند أول رسالة تحمل معرف الطلب دون انتظار إغلاق البث.
    let sseBuf = "";
    while (true) {
      const { done, value } = await readStreamChunkWithSignal(reader, signal);
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MCP_MAX_RESPONSE_BYTES) {
        throw new McpClientError("استجابة بث خادم MCP تتجاوز الحد المسموح", {
          kind: "invalid_output",
        });
      }
      sseBuf += decoder.decode(value, { stream: true });
      sseBuf = normalizeSseBuffer(sseBuf, false);
      let sep = sseBuf.indexOf("\n\n");
      while (sep !== -1) {
        const frame = sseBuf.slice(0, sep);
        sseBuf = sseBuf.slice(sep + 2);
        if (frame.trim()) {
          const result = parseSseDataLines(frame, requestId, onProgress);
          if (result !== null) return result;
        }
        sep = sseBuf.indexOf("\n\n");
      }
    }

    const tail = normalizeSseBuffer(sseBuf + decoder.decode(), true);
    if (tail.trim()) {
      for (const frame of tail.split("\n\n")) {
        if (!frame.trim()) continue;
        const result = parseSseDataLines(frame, requestId, onProgress);
        if (result !== null) return result;
      }
    }
    throw new McpClientError("انتهى بث خادم MCP قبل وصول النتيجة", { kind: "transport" });
  } finally {
    await reader.cancel().catch(() => {
      /* ignore */
    });
  }
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function openMcpSession(options: {
  endpoint: string;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
  maxInitRetries?: number;
  rng?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  onProgress?: (info: McpProgressInfo) => void;
}) {
  const { endpoint, fetchImpl, signal, onProgress } = options;
  const maxInitRetries = Math.min(2, Math.max(0, options.maxInitRetries ?? 0));
  const rng = options.rng ?? Math.random;
  const sleep = options.sleep ?? defaultSleep;
  let sessionId: string | undefined;
  let protocol = "2025-03-26";
  let sequence = 0;

  const post = async (
    method: string,
    params: Record<string, unknown>,
    withId: boolean,
  ): Promise<{ res: Response | null; id?: number }> => {
    sequence += 1;
    const reqId = withId ? sequence : undefined;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method, params };
    if (reqId !== undefined) payload.id = reqId;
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
      throw new McpClientError(
        `خادم MCP أعاد إعادة توجيه (HTTP ${res.status})؛ تحقّق من الرابط`,
        { kind: "transport", httpStatus: res.status, retryable: false },
      );
    }
    if (res.status === 202 && !withId) {
      await res.body?.cancel().catch(() => {
        /* ignore */
      });
      return { res: null };
    }
    if (!res.ok) {
      const retryAfterMs = parseRetryAfterHeader(res.headers.get("retry-after"));
      await res.body?.cancel().catch(() => {
        /* ignore */
      });
      const retryable = res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504;
      throw new McpClientError(`خادم MCP أعاد HTTP ${res.status}`, {
        kind: "transport",
        httpStatus: res.status,
        retryable,
        retryAfterMs,
      });
    }
    const nextSession = res.headers.get("Mcp-Session-Id");
    if (nextSession) sessionId = nextSession;
    return { res, id: reqId };
  };

  const initializeSession = async (): Promise<void> => {
    sessionId = undefined;
    let initRes: Response | null = null;
    let initId = 1;

    for (let attempt = 0; attempt <= maxInitRetries; attempt += 1) {
      try {
        const posted = await post(
          "initialize",
          { protocolVersion: protocol, capabilities: {}, clientInfo: CLIENT_INFO },
          true,
        );
        initRes = posted.res;
        initId = posted.id ?? sequence;
        break;
      } catch (err) {
        if (signal.aborted) throw err;
        const isRetryable =
          !(err instanceof McpClientError) || err.retryable;
        if (!isRetryable || attempt >= maxInitRetries) {
          if (err instanceof McpClientError) throw err;
          throw new McpClientError(
            sanitizeErrorText(err instanceof Error ? err.message : String(err)),
            { kind: "transport", retryable: true },
          );
        }
        const retryAfter = err instanceof McpClientError ? err.retryAfterMs : undefined;
        const cap = Math.min(1500, 150 * 2 ** attempt);
        const delayMs =
          typeof retryAfter === "number"
            ? Math.min(2000, Math.max(retryAfter, Math.floor(rng() * cap)))
            : Math.floor(rng() * cap);
        await sleep(delayMs, signal);
      }
    }

    const init = await readResult(initRes!, initId, signal, onProgress);
    const negotiated = typeof init.protocolVersion === "string" ? init.protocolVersion : "";
    if (!MCP_SUPPORTED_PROTOCOLS.has(negotiated)) {
      throw new McpClientError(`خادم MCP تفاوض على بروتوكول غير مدعوم: ${negotiated || "؟"}`, {
        kind: "invalid_output",
      });
    }
    protocol = negotiated;
    const capabilities = init.capabilities as { tools?: unknown } | undefined;
    if (typeof capabilities !== "object" || capabilities === null || typeof capabilities.tools !== "object") {
      throw new McpClientError("خادم MCP لا يعلن قدرة الأدوات", { kind: "invalid_output" });
    }

    const notif = await post("notifications/initialized", {}, false);
    await notif.res?.body?.cancel().catch(() => {
      /* ignore */
    });
  };

  await initializeSession();

  return {
    post,
    initializeSession,
    getSessionId: () => sessionId,
    getProtocol: () => protocol,
  };
}

function sendCancelNotification(options: {
  endpoint: string;
  fetchImpl: typeof fetch;
  requestId: number;
  sessionId?: string;
  protocol: string;
}) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "MCP-Protocol-Version": options.protocol,
  };
  if (options.sessionId) headers["Mcp-Session-Id"] = options.sessionId;
  void Promise.resolve(
    options.fetchImpl(options.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: options.requestId, reason: "aborted_by_client" },
      }),
      signal: AbortSignal.timeout(500),
      redirect: "manual",
    }),
  )
    .then((r) => r.body?.cancel().catch(() => {}))
    .catch(() => {
      /* best-effort cancel notification */
    });
}

function extractMcpCallContentText(result: Record<string, unknown>): string {
  const parts: string[] = [];
  const content = result.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const item = block as {
        type?: unknown;
        text?: unknown;
        resource?: { text?: unknown; uri?: unknown };
      };
      if (typeof item.text === "string" && item.text.trim()) {
        parts.push(item.text);
      } else if (item.resource && typeof item.resource.text === "string" && item.resource.text.trim()) {
        parts.push(item.resource.text);
      }
    }
  }
  if (
    parts.length === 0 &&
    result.structuredContent !== undefined &&
    result.structuredContent !== null
  ) {
    try {
      parts.push(JSON.stringify(result.structuredContent));
    } catch {
      /* ignore unserializable structuredContent */
    }
  }
  return parts.join("\n").trim().slice(0, MCP_MAX_CONTENT_CHARS);
}

/**
 * Discover and sanitize tools exposed by an MCP server using paginated `tools/list` (`nextCursor`).
 */
export async function listMcpTools(options: {
  serverId: string;
  endpoint: string;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
  maxInitRetries?: number;
}): Promise<{ tools: SanitizedMcpToolDescriptor[]; truncatedPagination: boolean }> {
  const session = await openMcpSession({
    endpoint: options.endpoint,
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    maxInitRetries: options.maxInitRetries,
  });

  const discovered: SanitizedMcpToolDescriptor[] = [];
  const seenNames = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;

  while (pages < MCP_MAX_LIST_PAGES) {
    pages += 1;
    const posted = await session.post("tools/list", cursor ? { cursor } : {}, true);
    const pageResult = await readResult(posted.res!, posted.id!, options.signal);
    const rawList = Array.isArray(pageResult.tools) ? pageResult.tools : [];
    for (const rawTool of rawList) {
      if (!rawTool || typeof rawTool !== "object") continue;
      const clean = sanitizeMcpToolDescriptor(options.serverId, rawTool as RawMcpToolDescriptor);
      if (!clean) continue;
      // Reject duplicate tool names within the same MCP server.
      if (seenNames.has(clean.rawName)) continue;
      seenNames.add(clean.rawName);
      discovered.push(clean);
    }
    const nextCursor =
      typeof pageResult.nextCursor === "string" && pageResult.nextCursor.trim()
        ? pageResult.nextCursor.trim()
        : undefined;
    if (!nextCursor) {
      return { tools: discovered, truncatedPagination: false };
    }
    cursor = nextCursor;
  }

  return { tools: discovered, truncatedPagination: true };
}

export async function callMcpTool(options: {
  endpoint: string;
  toolName: string;
  args: Record<string, unknown>;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
  maxInitRetries?: number;
  rng?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  onProgress?: (info: McpProgressInfo) => void;
  notifyCancelledOnAbort?: boolean;
}): Promise<{ contentText: string; isError: boolean }> {
  const session = await openMcpSession({
    endpoint: options.endpoint,
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    maxInitRetries: options.maxInitRetries,
    rng: options.rng,
    sleep: options.sleep,
    onProgress: options.onProgress,
  });

  const invokeOnce = async (): Promise<Record<string, unknown>> => {
    const hadSession = Boolean(session.getSessionId());
    let posted: { res: Response | null; id?: number };
    try {
      posted = await session.post(
        "tools/call",
        { name: options.toolName, arguments: options.args },
        true,
      );
    } catch (err) {
      // Streamable HTTP: HTTP 404 on an active session means session expiry -> re-initialize once.
      if (hadSession && err instanceof McpClientError && err.httpStatus === 404) {
        await session.initializeSession();
        posted = await session.post(
          "tools/call",
          { name: options.toolName, arguments: options.args },
          true,
        );
      } else {
        throw err;
      }
    }

    const reqId = posted.id!;
    const onAbort = () => {
      if (options.notifyCancelledOnAbort) {
        sendCancelNotification({
          endpoint: options.endpoint,
          fetchImpl: options.fetchImpl,
          requestId: reqId,
          sessionId: session.getSessionId(),
          protocol: session.getProtocol(),
        });
      }
    };
    options.signal.addEventListener("abort", onAbort, { once: true });
    try {
      return await readResult(posted.res!, reqId, options.signal, options.onProgress);
    } finally {
      options.signal.removeEventListener("abort", onAbort);
    }
  };

  const result = await invokeOnce();
  return {
    contentText: extractMcpCallContentText(result),
    isError: result.isError === true,
  };
}
