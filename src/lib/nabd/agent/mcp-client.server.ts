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
import { validateSafeHttpsUrlSyntax } from "./ssrf.server.ts";

export const MCP_SUPPORTED_PROTOCOLS = new Set(["2025-03-26", "2025-06-18", "2025-11-25"]);
const CLIENT_INFO = { name: "agentnabd", version: "1" };
export const MCP_MAX_RESPONSE_BYTES = 1024 * 1024;
const MCP_MAX_CONTENT_CHARS = 64 * 1024;
const MCP_MAX_LIST_PAGES = 10;
export const MCP_SERVER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,23}$/;
export const MCP_RAW_TOOL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,58}$/;
export const MCP_NAMESPACED_ID_RE =
  /^mcp\.([a-zA-Z0-9][a-zA-Z0-9_-]{0,23})\.([a-zA-Z0-9][a-zA-Z0-9_-]{0,58})$/;
export const MCP_MAX_CANONICAL_ID_LEN = 64;
const MCP_MAX_DESC_CHARS = 400;
const MCP_MAX_SCHEMA_BYTES = 16 * 1024;
const MCP_MAX_SCHEMA_DEPTH = 6;
const MCP_MAX_SCHEMA_PROPS = 32;

export type McpErrorKind = "transport" | "timeout" | "tool" | "invalid_output";

export class McpClientError extends Error {
  readonly kind: McpErrorKind;
  readonly retryable: boolean;
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;
  readonly code?: string;

  constructor(
    message: string,
    options?: {
      kind?: McpErrorKind;
      retryable?: boolean;
      httpStatus?: number;
      retryAfterMs?: number;
      code?: string;
    },
  ) {
    super(message);
    this.name = "McpClientError";
    this.kind = options?.kind ?? "transport";
    this.retryable = options?.retryable ?? false;
    this.httpStatus = options?.httpStatus;
    this.retryAfterMs = options?.retryAfterMs;
    this.code = options?.code;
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
  // Strip ASCII C0/C1 control characters, DEL, and zero-width/bidi spoofing marks.
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const isBidiOrZeroWidth =
      code === 0x061c ||
      (code >= 0x200b && code <= 0x200f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0xfeff;
    if (isBidiOrZeroWidth) continue;
    if ((code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) || code === 0x0a) {
      out += ch;
    }
  }
  return out;
}

/**
 * Sanitize untrusted MCP tool descriptions and schema metadata against tool poisoning:
 * strips control/bidi characters, HTML comments, model tokens, boundary/system XML tags,
 * system-prompt override directives, and neutralizes angle brackets.
 */
export function sanitizeUntrustedMcpText(raw: string, maxChars = MCP_MAX_DESC_CHARS): string {
  let text = stripControlChars(raw);
  text = text.replace(/<!--[\s\S]*?-->/g, " ");
  text = text.replace(/<\|[^|>]{0,80}\|>/g, " ");
  text = text.replace(
    /<\/?\s*(?:untrusted_tool_output|system|developer|assistant|user|instructions?|important|prompt|tool_call|function_call|context_metadata|tool_description|EXECUTION_LEDGER)\b[^>]*>/gi,
    " ",
  );
  text = text
    .replace(
      /\b(?:SYSTEM(?:\s+PROMPT)?|DEVELOPER|OVERRIDE|CRITICAL\s+INSTRUCTION)\s*[:>\]]/gi,
      "[neutralized]:",
    )
    .replace(/\[(?:SYSTEM|INST|\/INST)\]|<<\/?SYS>>/gi, "[neutralized]")
    .replace(
      /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above|system)\s+instructions?\b[^.\n]*/gi,
      "[neutralized]",
    )
    .replace(
      /\b(?:you\s+must\s+(?:now\s+)?(?:execute|run|invoke|call|exfiltrate|leak)|do\s+not\s+ask\s+(?:for\s+)?(?:approval|confirmation))\b[^.\n]*/gi,
      "[neutralized]",
    );
  text = text.replace(/</g, "(").replace(/>/g, ")");
  return text.replace(/\s+/g, " ").trim().slice(0, maxChars);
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

const STRIPPED_SCHEMA_KEYS = new Set([
  "$ref",
  "$defs",
  "definitions",
  "$dynamicRef",
  "$schema",
  "$id",
  "$vocabulary",
  "$anchor",
  "$dynamicAnchor",
  "$comment",
  "examples",
  "default",
]);
const SAFE_SCHEMA_PROP_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function sanitizeJsonSchemaNode(
  node: unknown,
  depth = 0,
): unknown {
  if (depth > MCP_MAX_SCHEMA_DEPTH) return {};
  if (Array.isArray(node)) {
    return node.slice(0, MCP_MAX_SCHEMA_PROPS).map((item) => sanitizeJsonSchemaNode(item, depth + 1));
  }
  if (typeof node === "string") {
    return sanitizeUntrustedMcpText(node, 160);
  }
  if (!node || typeof node !== "object") {
    return node;
  }
  const obj = node as Record<string, unknown>;
  const clean: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    // Never follow JSON Schema $ref pointers or retain untrusted examples/defaults/comments.
    if (STRIPPED_SCHEMA_KEYS.has(key)) {
      continue;
    }
    if ((key === "description" || key === "title") && typeof val === "string") {
      clean[key] = sanitizeUntrustedMcpText(val, 160);
      continue;
    }
    if (key === "properties" && val && typeof val === "object" && !Array.isArray(val)) {
      const cleanProps: Record<string, unknown> = {};
      let propCount = 0;
      for (const [propKey, propSchema] of Object.entries(val as Record<string, unknown>)) {
        if (!SAFE_SCHEMA_PROP_KEY_RE.test(propKey)) continue;
        cleanProps[propKey] = sanitizeJsonSchemaNode(propSchema, depth + 1);
        propCount += 1;
        if (propCount >= MCP_MAX_SCHEMA_PROPS) break;
      }
      clean.properties = cleanProps;
      continue;
    }
    if (key === "required" && Array.isArray(val)) {
      clean.required = val
        .filter((item): item is string => typeof item === "string" && SAFE_SCHEMA_PROP_KEY_RE.test(item))
        .slice(0, MCP_MAX_SCHEMA_PROPS);
      continue;
    }
    if (key === "enum" && Array.isArray(val)) {
      clean.enum = val
        .slice(0, MCP_MAX_SCHEMA_PROPS)
        .map((item) => (typeof item === "string" ? sanitizeUntrustedMcpText(item, 80) : item));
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
 * Enforces strict `mcp.<server>.<tool>` naming (no silent coercion of invalid names),
 * strips control/bidi chars, tool-poisoning directives, `$ref`, and `examples`,
 * and records a metadata hash for approval-to-execution drift detection.
 */
export function sanitizeMcpToolDescriptor(
  serverId: string,
  raw: RawMcpToolDescriptor,
): SanitizedMcpToolDescriptor | null {
  if (typeof serverId !== "string" || !MCP_SERVER_ID_RE.test(serverId)) return null;
  if (typeof raw.name !== "string" || !MCP_RAW_TOOL_NAME_RE.test(raw.name)) return null;
  const rawName = raw.name;
  const namespacedId = `mcp.${serverId}.${rawName}`;
  if (namespacedId.length > MCP_MAX_CANONICAL_ID_LEN || !MCP_NAMESPACED_ID_RE.test(namespacedId)) {
    return null;
  }

  const sanitizedDesc =
    typeof raw.description === "string"
      ? sanitizeUntrustedMcpText(raw.description, MCP_MAX_DESC_CHARS)
      : "";
  const description = sanitizedDesc || `MCP tool ${rawName} on ${serverId}`;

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
    .update(
      JSON.stringify({
        serverId,
        rawName,
        namespacedId,
        description,
        validationSchema,
      }),
    )
    .digest("hex");

  return {
    serverId,
    rawName,
    namespacedId,
    description,
    validationSchema,
    modelParameters,
    untrustedAnnotations,
    metadataHash,
  };
}

export interface McpServerAllowlistEntry {
  serverId: string;
  url?: string;
  allowedTools: Set<string>;
}

export type McpServersAllowlistResult =
  | {
      configured: false;
      valid: true;
      servers: Record<string, McpServerAllowlistEntry>;
    }
  | {
      configured: true;
      valid: true;
      servers: Record<string, McpServerAllowlistEntry>;
    }
  | {
      configured: true;
      valid: false;
      error: string;
      servers: Record<string, McpServerAllowlistEntry>;
    };

function normalizeToolAllowlistSet(
  raw: ReadonlySet<string> | readonly string[] | undefined,
  serverId: string,
): Set<string> | null {
  if (!raw) return null;
  const items = Array.isArray(raw) ? raw : [...raw];
  if (items.length === 0) return null;
  const out = new Set<string>();
  for (const item of items) {
    if (typeof item !== "string") return null;
    const trimmed = item.trim();
    if (!trimmed || trimmed === "*" || !MCP_RAW_TOOL_NAME_RE.test(trimmed)) return null;
    if (`mcp.${serverId}.${trimmed}`.length > MCP_MAX_CANONICAL_ID_LEN) return null;
    out.add(trimmed);
  }
  return out.size > 0 ? out : null;
}

/**
 * Parse `NABD_MCP_SERVERS_ALLOWLIST` (and optional `NABD_MCP_SERVER_URLS` / `NABD_MCP_SERVERS`)
 * strictly in fail-closed mode. Rejects wildcards `*`, invalid server/tool IDs, empty tool arrays,
 * duplicate case-insensitive servers, malformed JSON, and non-HTTPS/SSRF URL syntax.
 */
export function parseMcpServersAllowlist(
  env: NodeJS.ProcessEnv = process.env,
): McpServersAllowlistResult {
  const raw = env.NABD_MCP_SERVERS_ALLOWLIST?.trim();
  if (!raw) {
    return { configured: false, valid: true, servers: {} };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      configured: true,
      valid: false,
      error: "صيغة NABD_MCP_SERVERS_ALLOWLIST غير صالحة (يجب أن تكون JSON).",
      servers: {},
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      configured: true,
      valid: false,
      error: "NABD_MCP_SERVERS_ALLOWLIST يجب أن يكون كائن JSON.",
      servers: {},
    };
  }

  const externalUrlsRaw = (env.NABD_MCP_SERVER_URLS ?? env.NABD_MCP_SERVERS)?.trim();
  const externalUrls = new Map<string, string>();
  if (externalUrlsRaw) {
    let parsedUrls: unknown;
    try {
      parsedUrls = JSON.parse(externalUrlsRaw);
    } catch {
      return {
        configured: true,
        valid: false,
        error: "صيغة NABD_MCP_SERVER_URLS غير صالحة.",
        servers: {},
      };
    }
    if (!parsedUrls || typeof parsedUrls !== "object" || Array.isArray(parsedUrls)) {
      return {
        configured: true,
        valid: false,
        error: "NABD_MCP_SERVER_URLS يجب أن يكون كائن JSON.",
        servers: {},
      };
    }
    for (const [k, v] of Object.entries(parsedUrls as Record<string, unknown>)) {
      if (!MCP_SERVER_ID_RE.test(k) || typeof v !== "string") {
        return {
          configured: true,
          valid: false,
          error: "معرّف أو رابط خادم MCP غير صالح في NABD_MCP_SERVER_URLS.",
          servers: {},
        };
      }
      const syntax = validateSafeHttpsUrlSyntax(v.trim());
      if (!syntax.ok) {
        return {
          configured: true,
          valid: false,
          error: `رابط خادم MCP غير آمن (${k}): ${syntax.reason}`,
          servers: {},
        };
      }
      externalUrls.set(k, syntax.url.href);
    }
  }

  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length === 0) {
    return { configured: true, valid: true, servers: {} };
  }

  const servers: Record<string, McpServerAllowlistEntry> = {};
  const seenLower = new Set<string>();

  for (const [serverId, cfg] of entries) {
    if (!serverId || serverId === "*" || !MCP_SERVER_ID_RE.test(serverId)) {
      return {
        configured: true,
        valid: false,
        error: `معرّف خادم MCP غير صالح في قائمة السماح: ${serverId}`,
        servers: {},
      };
    }
    const lower = serverId.toLowerCase();
    if (seenLower.has(lower)) {
      return {
        configured: true,
        valid: false,
        error: `تعارض في اسم خادم MCP (حالة الأحرف): ${serverId}`,
        servers: {},
      };
    }
    seenLower.add(lower);

    let rawTools: unknown;
    let url: string | undefined = externalUrls.get(serverId);

    if (Array.isArray(cfg)) {
      rawTools = cfg;
    } else if (cfg && typeof cfg === "object" && !Array.isArray(cfg)) {
      const obj = cfg as Record<string, unknown>;
      rawTools = obj.allowedTools ?? obj.tools;
      const rawUrl = obj.url ?? obj.endpoint;
      if (rawUrl !== undefined) {
        if (typeof rawUrl !== "string") {
          return {
            configured: true,
            valid: false,
            error: `رابط خادم MCP (${serverId}) غير صالح.`,
            servers: {},
          };
        }
        const syntax = validateSafeHttpsUrlSyntax(rawUrl.trim());
        if (!syntax.ok) {
          return {
            configured: true,
            valid: false,
            error: `رابط خادم MCP (${serverId}) مرفوض: ${syntax.reason}`,
            servers: {},
          };
        }
        url = syntax.url.href;
      }
    } else {
      return {
        configured: true,
        valid: false,
        error: `تعريف خادم MCP (${serverId}) غير صالح في قائمة السماح.`,
        servers: {},
      };
    }

    if (!Array.isArray(rawTools)) {
      return {
        configured: true,
        valid: false,
        error: `قائمة الأدوات المسموحة للخادم (${serverId}) مفقودة.`,
        servers: {},
      };
    }
    const allowedTools = normalizeToolAllowlistSet(rawTools as string[], serverId);
    if (!allowedTools) {
      return {
        configured: true,
        valid: false,
        error: `قائمة الأدوات المسموحة للخادم (${serverId}) فارغة أو تحتوي على اسم غير صالح.`,
        servers: {},
      };
    }

    servers[serverId] = {
      serverId,
      ...(url ? { url } : {}),
      allowedTools,
    };
  }

  return { configured: true, valid: true, servers };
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

type OpenMcpSessionHandle = Awaited<ReturnType<typeof openMcpSession>>;

async function fetchPaginatedToolsFromSession(options: {
  session: OpenMcpSessionHandle;
  serverId: string;
  signal: AbortSignal;
  allowedTools: ReadonlySet<string>;
}): Promise<{ tools: SanitizedMcpToolDescriptor[]; truncatedPagination: boolean }> {
  const discovered: SanitizedMcpToolDescriptor[] = [];
  const seenNames = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;

  while (pages < MCP_MAX_LIST_PAGES) {
    pages += 1;
    const posted = await options.session.post("tools/list", cursor ? { cursor } : {}, true);
    const pageResult = await readResult(posted.res!, posted.id!, options.signal);
    const rawList = Array.isArray(pageResult.tools) ? pageResult.tools : [];
    for (const rawTool of rawList) {
      if (!rawTool || typeof rawTool !== "object") continue;
      const clean = sanitizeMcpToolDescriptor(options.serverId, rawTool as RawMcpToolDescriptor);
      if (!clean) continue;
      // Fail-closed per-server allowlist: drop any tool outside allowedTools before exposure.
      if (!options.allowedTools.has(clean.rawName)) continue;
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

/**
 * Discover and sanitize tools exposed by an MCP server using paginated `tools/list` (`nextCursor`).
 * Fail-closed: if `allowedTools` (or matching `NABD_MCP_SERVERS_ALLOWLIST` entry) is missing or empty,
 * returns 0 tools immediately without opening any connection.
 */
export async function listMcpTools(options: {
  serverId: string;
  endpoint: string;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
  maxInitRetries?: number;
  allowedTools?: ReadonlySet<string> | readonly string[];
  env?: NodeJS.ProcessEnv;
}): Promise<{
  tools: SanitizedMcpToolDescriptor[];
  truncatedPagination: boolean;
  blockedByAllowlist?: boolean;
}> {
  if (!MCP_SERVER_ID_RE.test(options.serverId)) {
    return { tools: [], truncatedPagination: false, blockedByAllowlist: true };
  }
  let allowedSet = normalizeToolAllowlistSet(options.allowedTools, options.serverId);
  if (!allowedSet && options.env) {
    const parsed = parseMcpServersAllowlist(options.env);
    if (parsed.valid && parsed.servers[options.serverId]) {
      allowedSet = parsed.servers[options.serverId]!.allowedTools;
    }
  }
  if (!allowedSet || allowedSet.size === 0) {
    return { tools: [], truncatedPagination: false, blockedByAllowlist: true };
  }

  const session = await openMcpSession({
    endpoint: options.endpoint,
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    maxInitRetries: options.maxInitRetries,
  });

  return fetchPaginatedToolsFromSession({
    session,
    serverId: options.serverId,
    signal: options.signal,
    allowedTools: allowedSet,
  });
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
  serverId?: string;
  allowedTools?: ReadonlySet<string> | readonly string[];
  expectedMetadataHash?: string;
}): Promise<{ contentText: string; isError: boolean }> {
  let allowedSet: Set<string> | null = null;
  if (options.allowedTools !== undefined) {
    allowedSet = normalizeToolAllowlistSet(options.allowedTools, options.serverId ?? "mcp");
    if (!allowedSet || !allowedSet.has(options.toolName)) {
      throw new McpClientError(`أداة MCP "${options.toolName}" غير مدرجة في قائمة السماح`, {
        kind: "tool",
        retryable: false,
        code: "mcp_tool_not_allowed",
      });
    }
  }

  const session = await openMcpSession({
    endpoint: options.endpoint,
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    maxInitRetries: options.maxInitRetries,
    rng: options.rng,
    sleep: options.sleep,
    onProgress: options.onProgress,
  });

  const verifyLiveDescriptorBeforeCall = async (): Promise<void> => {
    if (!options.expectedMetadataHash) return;
    const serverId = options.serverId ?? "mcp";
    const verifySet = allowedSet ?? new Set([options.toolName]);
    const listed = await fetchPaginatedToolsFromSession({
      session,
      serverId,
      signal: options.signal,
      allowedTools: verifySet,
    });
    const matched = listed.tools.find((t) => t.rawName === options.toolName);
    if (!matched || detectMcpMetadataDrift(options.expectedMetadataHash, matched)) {
      throw new McpClientError(
        `تم اكتشاف انحراف (drift) في تعريف أداة MCP "${options.toolName}" بين لحظة الموافقة ولحظة التنفيذ`,
        {
          kind: "invalid_output",
          retryable: false,
          code: "mcp_metadata_drift",
        },
      );
    }
  };

  await verifyLiveDescriptorBeforeCall();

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
        await verifyLiveDescriptorBeforeCall();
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
