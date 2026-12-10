import { readFile } from "node:fs/promises";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";
import { z } from "zod";
import { clipWithMarker } from "../approval-preview.ts";
import type { Policy, ToolImplementationStatus, ToolInfo } from "../catalog.ts";
import { redactSecretsInText, sanitizeErrorText, type RateLimiter } from "../chat.server.ts";
import {
  checkEndpointRateLimit,
  defaultOperationRateLimiter,
  type OperationRateLimiter,
} from "../ratelimit.server.ts";
import {
  MCP_MAX_CANONICAL_ID_LEN,
  MCP_NAMESPACED_ID_RE,
  MCP_RAW_TOOL_NAME_RE,
  MCP_SERVER_ID_RE,
  callMcpTool,
  listMcpTools,
  McpClientError,
  parseMcpServersAllowlist,
  sanitizeUntrustedMcpText,
  validateArgsAgainstJsonSchema,
  type SanitizedMcpToolDescriptor,
} from "./mcp-client.server.ts";
import {
  GITHUB_ACCEPT_HEADER,
  GITHUB_API_BASE_URL,
  GITHUB_API_VERSION,
  GITHUB_USER_AGENT,
  GitHubInputSchema,
  buildGithubApprovalDisplay,
  checkGithubWriteAllowlistForRepo,
  classifyGithubApiFailure,
  encodeGithubPathSegments,
  finalizeGithubWriteRequestBody,
  isGithubWriteAction,
  isProductionEnvironment,
  isProtectedBranchName,
  isValidGithubRepo,
  isValidGithubWriteOwner,
  neutralizeControlAndBidiChars,
  prepareGithubWritePayload,
  protectedBranchError,
  sanitizeGithubArgsForEvents,
  validateGithubBranchName,
  validateGithubWritePreExecution,
  type GitHubInput,
  type GitHubWriteInput,
} from "./github-write.server.ts";
import { scanTextForSecrets, validateWorkspaceFilesystemPath } from "./secret-gate.server.ts";
import {
  TERMINAL_MAX_TIMEOUT_MS,
  TerminalInputSchema,
  buildTerminalApprovalDisplay,
  executeTerminalCommand,
  resolveTerminalConfig,
  validateTerminalStatic,
  type TerminalInput,
} from "./terminal.server.ts";
import {
  isBlockedIpAddress,
  validateSafeHttpsUrlSyntax,
  validateSafePublicHttpsUrl,
  type ResolvedIpRecord,
  type SafeUrlResult,
} from "./ssrf.server.ts";

export {
  isBlockedIpAddress,
  parseMcpServersAllowlist,
  validateSafePublicHttpsUrl,
  type ResolvedIpRecord,
  type SafeUrlResult,
};

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

export type ToolPermissionLevel = "read" | "network" | "write" | "exec" | "external";

export interface ToolExecutionContext {
  requestId: string;
  subjectId: string;
  signal: AbortSignal;
  attachments: { name: string; content: string }[];
  env: NodeJS.ProcessEnv;
  fetchImpl: typeof fetch;
  workspaceRoot?: string;
  dnsLookup?: (hostname: string) => Promise<{ address: string; family: number }[]>;
  /**
   * جالب HTTPS مثبَّت على IP تم التحقق منه — يُستبدل في الاختبارات.
   * الافتراضي هو `defaultPinnedRequest` (node:https + lookup مُثبَّت).
   */
  pinnedRequestImpl?: PinnedRequest;
  /** Optional executor progress callback (forwarded only on genuine executor/MCP progress). */
  onProgress?: (info: { message: string; progress?: number; total?: number }) => void;
  /** Verified client IP forwarded from HTTP handler for operation ratelimit isolation. */
  clientIp?: string | null;
  /** Optional distributed/operation ratelimiter override. */
  rateLimiter?: RateLimiter | OperationRateLimiter;
  /** Set internally after `resumeAgentApproval` checks `github_write` ratelimit to avoid double-counting. */
  githubWriteRateLimitChecked?: boolean;
  /** Set internally after `resumeAgentApproval` checks `mcp_call` ratelimit to avoid double-counting. */
  mcpCallRateLimitChecked?: boolean;
  /** Set internally after `resumeAgentApproval` checks `terminal_exec` ratelimit to avoid double-counting. */
  terminalExecRateLimitChecked?: boolean;
  /** Approved MCP tool metadata hash carried from DB `approvals` for drift verification. */
  approvedMetadataHash?: string;
}

export const ToolResultSchema = z.object({
  ok: z.boolean(),
  summary: z.string(),
  data: z.unknown().optional(),
  error: z.string().optional(),
  errorCode: z.string().optional(),
  statusHint: z.enum(["empty", "partial"]).optional(),
  retryable: z.boolean().optional(),
  retryAfterMs: z.number().optional(),
});

export type ToolResult = z.infer<typeof ToolResultSchema>;

export interface McpToolMetadata {
  serverId: string;
  rawName: string;
  namespacedId: string;
  metadataHash: string;
  endpoint: string;
}

export interface ToolDefinition<TInput = Record<string, unknown>, TResult = ToolResult> {
  id: string;
  name: string;
  description: string;
  implementationStatus: ToolImplementationStatus;
  availabilityNote: string;
  permissionLevel: ToolPermissionLevel;
  defaultPolicy: Policy;
  /** Explicit server-side approval indicator (always true for MCP and Terminal tools). */
  requiresApproval?: boolean;
  timeoutMs: number;
  supportsCancellation: boolean;
  /** Provenance: "native" for built-in tools or "mcp:<serverId>" for discovered MCP tools. */
  source?: string;
  /** Verified MCP registration metadata for approval-to-execution drift detection. */
  mcpMetadata?: McpToolMetadata;
  /** Local safety metadata (never populated from untrusted MCP annotations). */
  readOnly?: boolean;
  /** Local idempotency metadata governing safe read-only retries. */
  idempotent?: boolean;
  sideEffects?: "none" | "network_read" | "external_write";
  /** Optional per-call readOnly override for mixed read/write tools. */
  isReadOnly?: (args: TInput) => boolean;
  /** Optional per-call idempotency override for mixed read/write tools. */
  isIdempotent?: (args: TInput) => boolean;
  /** Optional per-call effective policy override (never lowers "off" or invalid policy). */
  resolveEffectivePolicy?: (args: TInput, configuredPolicy: "auto" | "ask") => "auto" | "ask";
  /** Optional static validation executed after schema parse and before emitting approval_required. */
  preApprovalValidate?: (args: TInput, ctx: { env: NodeJS.ProcessEnv }) => ToolResult | null;
  /** Optional sanitized projection of args for tool_call / plan events. */
  sanitizeArgsForEvents?: (args: TInput, env: NodeJS.ProcessEnv) => Record<string, unknown>;
  /** Optional bounded approval display/preview builder. */
  buildApprovalDisplay?: (
    args: TInput,
    env: NodeJS.ProcessEnv,
    baseReason: string,
  ) => {
    command: string;
    reason: string;
    validatedArgs: Record<string, unknown>;
    preview: Record<string, unknown>;
  } | null;
  /** Optional machine-readable error code for schema validation failures. */
  validationErrorCode?: string;
  inputSchema: z.ZodType<TInput>;
  resultSchema: z.ZodType<TResult>;
  openAiParameters: Record<string, unknown>;
  execute: ((args: TInput, ctx: ToolExecutionContext) => Promise<TResult>) | null;
}

export function isToolReadOnly<TInput>(
  tool: ToolDefinition<TInput, any> | undefined,
  args?: TInput,
): boolean {
  if (!tool) return false;
  if (tool.isReadOnly && args !== undefined) {
    return Boolean(tool.isReadOnly(args));
  }
  return tool.readOnly === true;
}

export function isToolIdempotent<TInput>(
  tool: ToolDefinition<TInput, any> | undefined,
  args?: TInput,
): boolean {
  if (!tool) return false;
  if (tool.isIdempotent && args !== undefined) {
    return Boolean(tool.isIdempotent(args));
  }
  return tool.idempotent === true;
}

// ─── Pinned HTTPS Transport (DNS Rebinding / TOCTOU Protection) ─────────────

function normalizePinnedRecords(
  addressOrRecords: string | readonly ResolvedIpRecord[],
  family = 4,
): ResolvedIpRecord[] {
  const rawList: ResolvedIpRecord[] =
    typeof addressOrRecords === "string"
      ? [{ address: addressOrRecords, family }]
      : [...addressOrRecords];
  const deduped: ResolvedIpRecord[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    const clean = item.address.trim().replace(/^\[|\]$/g, "");
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const detected = net.isIP(clean);
    const resolvedFamily = detected === 4 || detected === 6 ? detected : item.family;
    deduped.push({ address: clean, family: resolvedFamily });
  }
  return deduped.sort((a, b) => (a.family === b.family ? 0 : a.family === 4 ? -1 : 1));
}

/**
 * دالة `lookup` مثبّتة على العناوين المُتحقَّق منها بترتيب IPv4 أولاً؛ تدعم
 * `options.all === true` المطلوبة في Node 20+ مع `autoSelectFamily` حتى يتمكّن
 * الاتصال على حاويات IPv4-only من اختيار عنوان IPv4 تلقائياً قبل IPv6.
 */
export function createPinnedLookup(
  addressOrRecords: string | readonly ResolvedIpRecord[],
  family = 4,
) {
  const ordered = normalizePinnedRecords(addressOrRecords, family);
  return (
    _hostname: string,
    options:
      | { all?: boolean; family?: number }
      | ((err: NodeJS.ErrnoException | null, address: string, family?: number) => void)
      | undefined,
    callback?: (
      err: NodeJS.ErrnoException | null,
      address: string | { address: string; family: number }[],
      family?: number,
    ) => void,
  ): void => {
    const primary = ordered[0];
    if (typeof options === "function") {
      if (!primary) {
        options(new Error("No pinned IP addresses available"), "");
        return;
      }
      options(null, primary.address, primary.family);
      return;
    }
    if (!callback) return;
    if (!primary) {
      callback(new Error("No pinned IP addresses available"), "");
      return;
    }
    if (options?.all) {
      callback(
        null,
        ordered.map((r) => ({ address: r.address, family: r.family })),
      );
    } else if (options?.family === 4 || options?.family === 6) {
      const match = ordered.find((r) => r.family === options.family) ?? primary;
      callback(null, match.address, match.family);
    } else {
      callback(null, primary.address, primary.family);
    }
  };
}

/**
 * نوع جالب HTTPS الذي يتصل بعنوان IP محدد مسبقاً بينما يبقى التحقق من شهادة TLS
 * على اسم المضيف نفسه (SNI + checkServerIdentity) — يمنع DNS rebinding/TOCTOU.
 */
export type PinnedRequest = (
  url: URL,
  address: string,
  family: number,
  init: {
    signal: AbortSignal;
    headers?: Record<string, string>;
    addresses?: readonly ResolvedIpRecord[];
  },
) => Promise<Response>;

function executePinnedHttpsRequest(
  url: URL,
  addressOrRecords: string | readonly ResolvedIpRecord[],
  family: number,
  init: {
    method: string;
    signal?: AbortSignal;
    headers?: HeadersInit;
    body?: string | Uint8Array;
  },
): Promise<Response> {
  return new Promise((resolve, reject) => {
    if (init.signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }

    const reqHeaders: Record<string, string> = {};
    if (init.headers) {
      const h = new Headers(init.headers);
      h.forEach((value, key) => {
        if (key.toLowerCase() === "host") return;
        reqHeaders[key] = value;
      });
    }
    reqHeaders.host = url.host;
    if (!reqHeaders.accept) reqHeaders.accept = "*/*";
    // بلا ضغط تلقائي: الحجم يُقاس على البايتات الفعلية.
    reqHeaders["accept-encoding"] = "identity";

    const cleanHost = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    const servername = net.isIP(cleanHost) ? undefined : cleanHost;

    let settled = false;
    const req = https.request(
      {
        protocol: "https:",
        host: cleanHost,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: init.method,
        headers: reqHeaders,
        ...(servername ? { servername } : {}),
        // الثبيت: أي اسم مضيف يُحلّ إلى العناوين المثبّتة فقط (IPv4 أولاً)، ولا DNS ثانٍ.
        lookup: createPinnedLookup(
          addressOrRecords,
          family,
        ) as unknown as https.RequestOptions["lookup"],
        signal: init.signal,
      },
      (res) => {
        settled = true;
        const headers = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (Array.isArray(value)) {
            for (const item of value) headers.append(key, item);
          } else if (value !== undefined) {
            headers.set(key, String(value));
          }
        }
        const status = res.statusCode ?? 502;
        if (NULL_BODY_STATUSES.has(status)) {
          res.resume();
          resolve(new Response(null, { status, headers }));
          return;
        }
        const body = Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>;
        resolve(new Response(body, { status, headers }));
      },
    );
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    if (init.body !== undefined) {
      req.end(init.body);
    } else {
      req.end();
    }
  });
}

/**
 * جالب HTTPS يتصل حصراً بالعناوين التي تم التحقق منها، دون إعادة تحليل DNS بين
 * الفحص والجلب. لا يتبع إعادة التوجيه أبداً (المستدعي يرفض 3xx).
 */
export const defaultPinnedRequest: PinnedRequest = (url, address, family, init) =>
  executePinnedHttpsRequest(
    url,
    init.addresses?.length ? init.addresses : address,
    family,
    {
      method: "GET",
      signal: init.signal,
      headers: init.headers,
    },
  );

/**
 * إنشاء دالة `fetch` مثبّتة على العناوين المُتحقَّق منها لاستدعاءات API/MCP الآمنة.
 */
function createPinnedFetch(
  expectedUrl: URL,
  addressOrRecords: string | readonly ResolvedIpRecord[],
  family = 4,
): typeof fetch {
  return async (input, init) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const target = new URL(raw);
    if (target.protocol !== "https:" || target.origin !== expectedUrl.origin) {
      throw new Error("Pinned transport refused cross-origin or non-HTTPS URL");
    }
    const body =
      typeof init?.body === "string" || init?.body instanceof Uint8Array ? init.body : undefined;
    return executePinnedHttpsRequest(target, addressOrRecords, family, {
      method: (init?.method ?? "GET").toUpperCase(),
      headers: init?.headers,
      body,
      signal: init?.signal ?? undefined,
    });
  };
}

const SENSITIVE_REDIRECT_HEADERS = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "x-api-key",
]);

function stripSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())) {
      out[key] = value;
    }
  }
  return out;
}

type ExternalRedirectResult =
  | { ok: true; response: Response }
  | { ok: false; reason: string; status?: number; redirectRefused?: boolean };

/**
 * تنفيذ طلب HTTPS خارجي مع متابعة محدودة لإعادة التوجيه: يُعاد فحص كل `Location`
 * عبر SSRF وتثبيت DNS، وتُحذف ترويسات التفويض عند أي انتقال عبر نطاق مختلف.
 */
async function fetchExternalWithSafeRedirects(options: {
  url: string;
  method: "GET" | "POST" | "PUT";
  headers: Record<string, string>;
  body?: string;
  ctx: Pick<ToolExecutionContext, "fetchImpl" | "dnsLookup" | "signal">;
  maxRedirects: number;
  sameOriginOnly?: boolean;
  postMethodPreservingOnly?: boolean;
}): Promise<ExternalRedirectResult> {
  let currentUrl: URL;
  try {
    currentUrl = new URL(options.url);
  } catch {
    return { ok: false, reason: "عنوان URL الخارجي غير صالح" };
  }
  let currentHeaders = { ...options.headers };

  for (let hop = 0; hop <= options.maxRedirects; hop += 1) {
    const syntax = validateSafeHttpsUrlSyntax(currentUrl.href);
    if (!syntax.ok) {
      return { ok: false, reason: syntax.reason, ...(hop > 0 ? { redirectRefused: true } : {}) };
    }

    let hopFetch = options.ctx.fetchImpl;
    if (options.ctx.fetchImpl === fetch || options.ctx.dnsLookup !== undefined) {
      const pubCheck = await validateSafePublicHttpsUrl(currentUrl.href, options.ctx.dnsLookup);
      if (!pubCheck.ok) {
        return { ok: false, reason: pubCheck.reason, ...(hop > 0 ? { redirectRefused: true } : {}) };
      }
      if (options.ctx.fetchImpl === fetch) {
        hopFetch = createPinnedFetch(pubCheck.url, pubCheck.addresses);
      }
    }

    const res = await hopFetch(currentUrl.href, {
      method: options.method,
      headers: currentHeaders,
      ...(options.body !== undefined ? { body: options.body } : {}),
      signal: options.ctx.signal,
      redirect: "manual",
    });

    if (res.status < 300 || res.status >= 400) {
      return { ok: true, response: res };
    }

    await res.body?.cancel().catch(() => {
      /* ignore */
    });

    if (hop >= options.maxRedirects) {
      return {
        ok: false,
        status: res.status,
        redirectRefused: true,
        reason: `تجاوزت إعادة التوجيه الحد الأقصى (${options.maxRedirects}) عند HTTP ${res.status}`,
      };
    }

    if (options.postMethodPreservingOnly && res.status !== 307 && res.status !== 308) {
      return {
        ok: false,
        status: res.status,
        redirectRefused: true,
        reason: `رُفضت إعادة التوجيه (HTTP ${res.status}) لأن طلب ${options.method} يتطلب 307 أو 308`,
      };
    }

    const rawLocation = res.headers.get("location")?.trim();
    if (!rawLocation) {
      return {
        ok: false,
        status: res.status,
        redirectRefused: true,
        reason: `استجابة إعادة التوجيه (HTTP ${res.status}) تفتقر إلى ترويسة Location`,
      };
    }

    let nextUrl: URL;
    try {
      nextUrl = new URL(rawLocation, currentUrl);
    } catch {
      return {
        ok: false,
        status: res.status,
        redirectRefused: true,
        reason: `عنوان إعادة التوجيه غير صالح (HTTP ${res.status})`,
      };
    }

    const nextSyntax = validateSafeHttpsUrlSyntax(nextUrl.href);
    if (!nextSyntax.ok) {
      return {
        ok: false,
        status: res.status,
        redirectRefused: true,
        reason: `رُفضت إعادة التوجيه حمايةً من SSRF (HTTP ${res.status}): ${nextSyntax.reason}`,
      };
    }

    const crossOrigin = nextUrl.origin !== currentUrl.origin;
    if (crossOrigin && options.sameOriginOnly) {
      return {
        ok: false,
        status: res.status,
        redirectRefused: true,
        reason: `رُفضت إعادة التوجيه إلى نطاق مختلف (${nextUrl.origin}) حمايةً لبيانات الاعتماد (HTTP ${res.status})`,
      };
    }
    if (crossOrigin) {
      currentHeaders = stripSensitiveHeaders(currentHeaders);
    }
    currentUrl = nextUrl;
  }

  return { ok: false, reason: "فشلت متابعة إعادة التوجيه" };
}

async function readResponseTextBounded(
  res: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  if (!res.body) return "";
  if (signal?.aborted) {
    await res.body.cancel().catch(() => {
      /* ignore */
    });
    throw new DOMException("Aborted", "AbortError");
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => {
      /* ignore */
    });
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    while (total < maxBytes) {
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const take = value.subarray(0, Math.min(value.byteLength, maxBytes - total));
      chunks.push(take);
      total += take.byteLength;
      if (take.byteLength < value.byteLength) break;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await reader.cancel().catch(() => {
      /* ignore */
    });
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
}

// ─── Workspace File Path Safety ──────────────────────────────────────────────

async function safeReadWorkspaceFile(
  relPath: string,
  workspaceRoot: string,
): Promise<{ ok: true; content: string } | { ok: false; error: string }> {
  const checked = await validateWorkspaceFilesystemPath(relPath, workspaceRoot);
  if (!checked.ok) return checked;
  try {
    const content = await readFile(checked.targetReal, "utf8");
    return { ok: true, content: content.slice(0, 16_000) };
  } catch {
    return { ok: false, error: "تعذّرت قراءة الملف المطلوب من مساحة العمل" };
  }
}

// ─── Tool Definitions ────────────────────────────────────────────────────────

const FilesInputSchema = z.object({
  action: z.enum(["list", "read", "search"]),
  scope: z.enum(["attachments", "workspace"]).optional().default("attachments"),
  target: z.string().trim().min(1).max(200).optional(),
  query: z.string().trim().min(1).max(200).optional(),
});

const WebInputSchema = z.object({
  action: z.enum(["fetch_url", "search"]),
  url: z.string().trim().max(500).optional(),
  query: z.string().trim().min(1).max(300).optional(),
});

const NoopUnavailableSchema = z.object({
  input: z.string().optional(),
});

// ─── Firecrawl ───────────────────────────────────────────────────────────────

type FirecrawlOutcome =
  | { status: "scraped"; result: ToolResult }
  | { status: "auth_failed"; result: ToolResult }
  | { status: "fallback" };

/**
 * جلب صفحة عبر Firecrawl بصيغة Markdown (ينفع مع صفحات JavaScript والمحمية
 * من البوتات). يُستدعى بعد التحقق من الرابط فقط؛ أي فشل غير فشل المصادقة
 * يرجع fallback فيستخدم الجلب المباشر المثبَّت.
 */
async function fetchUrlViaFirecrawl(
  ctx: Pick<ToolExecutionContext, "fetchImpl" | "dnsLookup" | "signal">,
  url: string,
  apiKey: string,
): Promise<FirecrawlOutcome> {
  let outcome: ExternalRedirectResult;
  try {
    outcome = await fetchExternalWithSafeRedirects({
      url: "https://api.firecrawl.dev/v2/scrape",
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ url, formats: ["markdown"] }),
      ctx,
      maxRedirects: 2,
      sameOriginOnly: true,
      postMethodPreservingOnly: true,
    });
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    return { status: "fallback" };
  }
  if (!outcome.ok) {
    return { status: "fallback" };
  }
  const res = outcome.response;
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel().catch(() => {
      /* ignore */
    });
    return {
      status: "auth_failed",
      result: {
        ok: false,
        summary: "مفتاح Firecrawl مرفوض",
        error: "رفضت Firecrawl مفتاح API (401/403). تحقّق من المفتاح في الإعدادات.",
      },
    };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {
      /* ignore */
    });
    return { status: "fallback" };
  }
  let json: unknown;
  try {
    const bodyText = await readResponseTextBounded(res, 128 * 1024, ctx.signal);
    json = JSON.parse(bodyText);
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    return { status: "fallback" };
  }
  const markdown = (json as { data?: { markdown?: unknown } })?.data?.markdown;
  if (typeof markdown !== "string" || !markdown.trim()) return { status: "fallback" };
  const content = markdown.trim().slice(0, 8_000);
  return {
    status: "scraped",
    result: {
      ok: true,
      summary: `تم جلب ${new URL(url).hostname} عبر Firecrawl (${content.length} حرف)`,
      data: { url, content },
    },
  };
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

/**
 * بحث الويب عبر خادم MCP (Parallel افتراضياً): استدعاء أداة web_search
 * وإعادة تعيين نتائجها لشكل نتائج Tavily نفسه (title/url/snippet).
 * يُعيد ok:false مع نتيجة خطأ عربية عند أي فشل؛ المتصل يقرر السقوط لـ Tavily.
 */
async function searchViaParallelMcp(
  ctx: ToolExecutionContext,
  mcpUrl: string,
  query: string,
  mcpFetchImpl: typeof fetch,
): Promise<{ ok: boolean; result: ToolResult }> {
  const fail = (
    error: string,
    opts?: { retryable?: boolean; retryAfterMs?: number },
  ): { ok: boolean; result: ToolResult } => ({
    ok: false,
    result: {
      ok: false,
      summary: "تعذّر البحث عبر Parallel",
      error,
      ...(opts?.retryable !== undefined ? { retryable: opts.retryable } : {}),
      ...(opts?.retryAfterMs !== undefined ? { retryAfterMs: opts.retryAfterMs } : {}),
    },
  });
  let called: { contentText: string; isError: boolean };
  try {
    called = await callMcpTool({
      endpoint: mcpUrl,
      toolName: "web_search",
      args: { objective: query, search_queries: [query] },
      fetchImpl: mcpFetchImpl,
      signal: ctx.signal,
      onProgress: ctx.onProgress,
      notifyCancelledOnAbort: true,
    });
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    const mcpErr = err instanceof McpClientError ? err : null;
    const message = sanitizeErrorText(
      err instanceof Error ? err.message : "خطأ غير معروف",
      280,
      ctx.env,
    );
    return fail(`فشل بحث Parallel MCP: ${message}`, {
      retryable: mcpErr ? mcpErr.retryable : false,
      retryAfterMs: mcpErr?.retryAfterMs,
    });
  }
  if (called.isError || !called.contentText) {
    return fail("أعاد خادم Parallel نتيجة خطأ أو فارغة", { retryable: false });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(called.contentText);
  } catch {
    return fail("أعاد خادم Parallel نتيجة بلا JSON صالح", { retryable: false });
  }
  const rawResults = (parsed as { results?: unknown }).results;
  const list = Array.isArray(rawResults) ? rawResults : [];
  const mapped = list.slice(0, 5).map((r) => {
    const item = (r ?? {}) as { title?: unknown; url?: unknown; excerpts?: unknown };
    const excerpts = Array.isArray(item.excerpts)
      ? item.excerpts.filter((e): e is string => typeof e === "string").join(" ")
      : "";
    return {
      title: typeof item.title === "string" ? item.title : "",
      url: typeof item.url === "string" ? item.url : "",
      snippet: excerpts.slice(0, 400),
    };
  });
  return {
    ok: true,
    result: {
      ok: true,
      summary: `أُرجعت ${mapped.length} نتائج بحث (Parallel)`,
      data: mapped,
      ...(mapped.length === 0 ? { statusHint: "empty" as const } : {}),
    },
  };
}

function isClientCancelSignal(signal: AbortSignal): boolean {
  if (!signal.aborted) return false;
  const reason = (signal as { reason?: unknown }).reason;
  if (reason instanceof Error && reason.message === "tool_timeout") return false;
  if (reason instanceof DOMException && reason.name === "TimeoutError") return false;
  return true;
}

async function executeGithubWriteAction(
  args: GitHubWriteInput,
  ctx: ToolExecutionContext,
): Promise<ToolResult> {
  if (ctx.signal.aborted) {
    if (isClientCancelSignal(ctx.signal)) {
      throw new DOMException("Aborted", "AbortError");
    }
    return {
      ok: false,
      errorCode: "write_outcome_unknown",
      summary: "انتهت مهلة تنفيذ عملية GitHub قبل بدئها (النتيجة غير مؤكدة)",
      error: "Timed out before GitHub write execution",
      retryable: false,
    };
  }

  const staticErr = validateGithubWritePreExecution(args, ctx.env);
  if (staticErr) return staticErr;

  if (
    !ctx.githubWriteRateLimitChecked &&
    (isProductionEnvironment(ctx.env) ||
      Boolean(ctx.rateLimiter) ||
      Boolean(ctx.env.UPSTASH_REDIS_REST_URL && ctx.env.UPSTASH_REDIS_REST_TOKEN))
  ) {
    const ghLimit = await checkEndpointRateLimit({
      operation: "github_write",
      subjectId: ctx.subjectId,
      clientIp: ctx.clientIp ?? null,
      env: ctx.env,
      rateLimiter: ctx.rateLimiter,
      defaultLimiter: defaultOperationRateLimiter,
    });
    if (!ghLimit.allowed) {
      return {
        ok: false,
        errorCode: ghLimit.serviceUnavailable ? "service_unavailable" : "rate_limited",
        summary: ghLimit.serviceUnavailable
          ? "خدمة تحديد المعدل الموزّعة غير متاحة لتنفيذ الكتابة على GitHub (fail-closed)"
          : "تم تجاوز حد عمليات الكتابة على GitHub المسموح به",
        error: ghLimit.reason ?? "GitHub write rate limited or unavailable",
        retryable: false,
        ...(ghLimit.retryAfterSec > 0 ? { retryAfterMs: ghLimit.retryAfterSec * 1000 } : {}),
      };
    }
  }

  const gated = prepareGithubWritePayload(args, ctx.env);
  if (!gated.ok) {
    return {
      ok: false,
      errorCode: gated.failure.errorCode,
      summary: sanitizeErrorText(gated.failure.summary, 280, ctx.env),
      error: sanitizeErrorText(gated.failure.error, 500, ctx.env),
      retryable: false,
    };
  }
  const frozenPayload = gated.payload;

  const ghToken = ctx.env.GITHUB_TOKEN!.trim();
  const ghRequest = async (req: {
    url: string;
    method: "GET" | "POST" | "PUT";
    rawBodyJson?: string;
    isWriteRequest: boolean;
  }): Promise<{ ok: true; response: Response } | { ok: false; result: ToolResult }> => {
    const headers: Record<string, string> = {
      accept: GITHUB_ACCEPT_HEADER,
      "user-agent": GITHUB_USER_AGENT,
      "x-github-api-version": GITHUB_API_VERSION,
      authorization: `Bearer ${ghToken}`,
      ...(req.rawBodyJson !== undefined ? { "content-type": "application/json" } : {}),
    };
    let outcome: ExternalRedirectResult;
    try {
      outcome = await fetchExternalWithSafeRedirects({
        url: req.url,
        method: req.method,
        headers,
        body: req.rawBodyJson,
        ctx,
        maxRedirects: 2,
        sameOriginOnly: true,
        postMethodPreservingOnly: req.isWriteRequest,
      });
    } catch (err) {
      if (isClientCancelSignal(ctx.signal)) throw err;
      return {
        ok: false,
        result: {
          ok: false,
          errorCode: "write_outcome_unknown",
          summary: "انقطع الاتصال أو انتهت المهلة أثناء الكتابة على GitHub (النتيجة غير مؤكدة)",
          error: sanitizeErrorText(err instanceof Error ? err.message : String(err), 500, ctx.env),
          retryable: false,
        },
      };
    }
    if (!outcome.ok) {
      if (outcome.redirectRefused) {
        return {
          ok: false,
          result: {
            ok: false,
            errorCode: "redirect_refused",
            summary: "رُفضت إعادة التوجيه في GitHub API",
            error: sanitizeErrorText(outcome.reason, 500, ctx.env),
            retryable: false,
          },
        };
      }
      return {
        ok: false,
        result: {
          ok: false,
          errorCode: "write_outcome_unknown",
          summary: "فشل الاتصال الآمن بـ GitHub API (النتيجة غير مؤكدة)",
          error: sanitizeErrorText(outcome.reason, 500, ctx.env),
          retryable: false,
        },
      };
    }
    return { ok: true, response: outcome.response };
  };

  // Shared preflight: runs ONLY after approval and again on resume.
  const preflightUrl = `${GITHUB_API_BASE_URL}/repos/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.repo)}`;
  const preflightResOut = await ghRequest({
    url: preflightUrl,
    method: "GET",
    isWriteRequest: false,
  });
  if (!preflightResOut.ok) return preflightResOut.result;
  const preflightRes = preflightResOut.response;
  if (!preflightRes.ok) {
    const rawErr = await readResponseTextBounded(preflightRes, 2048, ctx.signal);
    return classifyGithubApiFailure({
      action: args.action,
      hasSha: args.action === "upsert_file" && args.sha !== undefined,
      status: preflightRes.status,
      headers: preflightRes.headers,
      rawBodyText: rawErr,
      env: ctx.env,
    });
  }

  let repoObj: { full_name?: unknown; default_branch?: unknown } | null = null;
  try {
    const repoText = await readResponseTextBounded(preflightRes, 64 * 1024, ctx.signal);
    const parsed = JSON.parse(repoText) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      repoObj = parsed as { full_name?: unknown; default_branch?: unknown };
    }
  } catch (err) {
    if (isClientCancelSignal(ctx.signal)) throw err;
    return {
      ok: false,
      errorCode: "write_outcome_unknown",
      summary: "تعذّرت قراءة استجابة الفحص المسبق للمستودع",
      error: "Invalid JSON from GitHub repository preflight",
      retryable: false,
    };
  }

  const fullName = typeof repoObj?.full_name === "string" ? repoObj.full_name : "";
  const expectedFullName = `${args.owner}/${args.repo}`;
  if (!fullName || fullName.toLowerCase() !== expectedFullName.toLowerCase()) {
    return {
      ok: false,
      errorCode: "repo_moved",
      summary: "تغيّر اسم المستودع أو نُقل (repo_moved)",
      error: sanitizeErrorText(
        `المستودع المُعاد من GitHub (${fullName || "unknown"}) لا يطابق المستودع المُعتمد (${expectedFullName}).`,
        500,
        ctx.env,
      ),
      retryable: false,
    };
  }

  const fullParts = fullName.split("/");
  const canonOwner = fullParts[0] ?? "";
  const canonRepo = fullParts[1] ?? "";
  if (fullParts.length !== 2 || !isValidGithubWriteOwner(canonOwner) || !isValidGithubRepo(canonRepo)) {
    return {
      ok: false,
      errorCode: "repo_moved",
      summary: "الاسم القانوني للمستودع غير صالح",
      error: "Canonical repository full_name failed validation",
      retryable: false,
    };
  }

  const canonicalAllowErr = checkGithubWriteAllowlistForRepo(canonOwner, canonRepo, ctx.env);
  if (canonicalAllowErr) return canonicalAllowErr;

  const rawDefaultBranch =
    typeof repoObj?.default_branch === "string" ? repoObj.default_branch : "";
  const defaultBranchCheck = validateGithubBranchName(rawDefaultBranch);
  if (!defaultBranchCheck.ok) {
    return {
      ok: false,
      errorCode: "validation_failed",
      summary: "الفرع الافتراضي للمستودع غير صالح",
      error: `Invalid default_branch returned by GitHub: ${defaultBranchCheck.reason}`,
      retryable: false,
    };
  }
  const defaultBranch = defaultBranchCheck.value;
  const canonicalFullName = `${canonOwner}/${canonRepo}`;
  const canonicalRepoBase = `${GITHUB_API_BASE_URL}/repos/${encodeURIComponent(canonOwner)}/${encodeURIComponent(canonRepo)}`;

  if (args.action === "create_branch" || args.action === "upsert_file") {
    if (isProtectedBranchName(args.branch, defaultBranch)) {
      return protectedBranchError(args.branch, ctx.env);
    }
  } else if (args.action === "create_pull_request") {
    if (isProtectedBranchName(args.head, defaultBranch)) {
      return protectedBranchError(args.head, ctx.env);
    }
  }

  if (args.action === "create_branch") {
    const fromBranch = args.fromBranch ?? defaultBranch;
    const refResOut = await ghRequest({
      url: `${canonicalRepoBase}/git/ref/heads/${encodeGithubPathSegments(fromBranch)}`,
      method: "GET",
      isWriteRequest: false,
    });
    if (!refResOut.ok) return refResOut.result;
    const refRes = refResOut.response;
    if (!refRes.ok) {
      const rawErr = await readResponseTextBounded(refRes, 2048, ctx.signal);
      return classifyGithubApiFailure({
        action: "create_branch",
        status: refRes.status,
        headers: refRes.headers,
        rawBodyText: rawErr,
        env: ctx.env,
      });
    }

    let sourceSha = "";
    try {
      const refText = await readResponseTextBounded(refRes, 64 * 1024, ctx.signal);
      const refJson = JSON.parse(refText) as { ref?: unknown; object?: { sha?: unknown } } | unknown[];
      if (
        !Array.isArray(refJson) &&
        refJson &&
        typeof refJson === "object" &&
        refJson.ref === `refs/heads/${fromBranch}` &&
        typeof refJson.object?.sha === "string" &&
        /^[A-Za-z0-9_-]{4,128}$/.test(refJson.object.sha)
      ) {
        sourceSha = refJson.object.sha;
      }
    } catch (err) {
      if (isClientCancelSignal(ctx.signal)) throw err;
      return {
        ok: false,
        errorCode: "write_outcome_unknown",
        summary: "تعذّرت قراءة مرجع الفرع المصدر من GitHub",
        error: "Invalid JSON when reading source branch ref",
        retryable: false,
      };
    }

    if (!sourceSha) {
      return {
        ok: false,
        errorCode: "not_found_or_no_access",
        summary: `الفرع المصدر "${fromBranch}" غير موجود`,
        error: `Could not resolve exact ref refs/heads/${fromBranch}`,
        retryable: false,
      };
    }

    const finalizedBranch = finalizeGithubWriteRequestBody(
      frozenPayload,
      { sourceSha },
      ctx.env,
    );
    if (!finalizedBranch.ok) {
      return {
        ok: false,
        errorCode: finalizedBranch.failure.errorCode,
        summary: sanitizeErrorText(finalizedBranch.failure.summary, 280, ctx.env),
        error: sanitizeErrorText(finalizedBranch.failure.error, 500, ctx.env),
        retryable: false,
      };
    }

    const createResOut = await ghRequest({
      url: `${canonicalRepoBase}/git/refs`,
      method: "POST",
      rawBodyJson: finalizedBranch.bodyJson,
      isWriteRequest: true,
    });
    if (!createResOut.ok) return createResOut.result;
    const createRes = createResOut.response;
    if (!createRes.ok) {
      const rawErr = await readResponseTextBounded(createRes, 2048, ctx.signal);
      return classifyGithubApiFailure({
        action: "create_branch",
        status: createRes.status,
        headers: createRes.headers,
        rawBodyText: rawErr,
        env: ctx.env,
      });
    }

    let createdSha = sourceSha;
    try {
      const createdText = await readResponseTextBounded(createRes, 64 * 1024, ctx.signal);
      const createdJson = JSON.parse(createdText) as { object?: { sha?: unknown } };
      if (typeof createdJson?.object?.sha === "string" && createdJson.object.sha) {
        createdSha = createdJson.object.sha;
      }
    } catch (err) {
      if (isClientCancelSignal(ctx.signal)) throw err;
      return {
        ok: false,
        errorCode: "write_outcome_unknown",
        summary: "استجابة غير صالحة بعد طلب إنشاء الفرع (النتيجة غير مؤكدة)",
        error: "Invalid JSON from GitHub after create_branch",
        retryable: false,
      };
    }

    return {
      ok: true,
      summary: `تم إنشاء الفرع ${args.branch} من ${fromBranch} في ${canonicalFullName}`,
      data: {
        ok: true,
        repo: canonicalFullName,
        branch: args.branch,
        fromBranch,
        sha: createdSha,
      },
    };
  }

  if (args.action === "upsert_file") {
    const normalizedPath = frozenPayload.normalizedPath ?? args.path;
    const finalizedPut = finalizeGithubWriteRequestBody(frozenPayload, {}, ctx.env);
    if (!finalizedPut.ok) {
      return {
        ok: false,
        errorCode: finalizedPut.failure.errorCode,
        summary: sanitizeErrorText(finalizedPut.failure.summary, 280, ctx.env),
        error: sanitizeErrorText(finalizedPut.failure.error, 500, ctx.env),
        retryable: false,
      };
    }
    const putResOut = await ghRequest({
      url: `${canonicalRepoBase}/contents/${encodeGithubPathSegments(normalizedPath)}`,
      method: "PUT",
      rawBodyJson: finalizedPut.bodyJson,
      isWriteRequest: true,
    });
    if (!putResOut.ok) return putResOut.result;
    const putRes = putResOut.response;
    if (!putRes.ok) {
      const rawErr = await readResponseTextBounded(putRes, 2048, ctx.signal);
      return classifyGithubApiFailure({
        action: "upsert_file",
        hasSha: args.sha !== undefined,
        status: putRes.status,
        headers: putRes.headers,
        rawBodyText: rawErr,
        env: ctx.env,
      });
    }

    let commitSha = "";
    let commitUrl = "";
    let contentSha = "";
    try {
      const putText = await readResponseTextBounded(putRes, 64 * 1024, ctx.signal);
      const putJson = JSON.parse(putText) as {
        commit?: { sha?: unknown; html_url?: unknown };
        content?: { sha?: unknown };
      };
      if (typeof putJson?.commit?.sha === "string") commitSha = putJson.commit.sha;
      if (typeof putJson?.commit?.html_url === "string") {
        commitUrl = sanitizeErrorText(putJson.commit.html_url, 400, ctx.env);
      }
      if (typeof putJson?.content?.sha === "string") contentSha = putJson.content.sha;
    } catch (err) {
      if (isClientCancelSignal(ctx.signal)) throw err;
      return {
        ok: false,
        errorCode: "write_outcome_unknown",
        summary: "استجابة غير صالحة بعد رفع الملف إلى GitHub (النتيجة غير مؤكدة)",
        error: "Invalid JSON from GitHub after upsert_file",
        retryable: false,
      };
    }

    const created = putRes.status === 201;
    return {
      ok: true,
      summary: `تم ${created ? "إنشاء" : "تحديث"} الملف ${normalizedPath} على الفرع ${args.branch} في ${canonicalFullName}`,
      data: {
        ok: true,
        repo: canonicalFullName,
        branch: args.branch,
        path: normalizedPath,
        created,
        commitSha,
        commitUrl,
        contentSha,
      },
    };
  }

  // create_pull_request
  const resolvedBase = args.base ?? defaultBranch;
  if (args.head === resolvedBase) {
    return {
      ok: false,
      errorCode: "invalid_args",
      summary: "يجب أن يختلف الفرع head عن base",
      error: `لا يمكن فتح طلب سحب عندما يتطابق head (${args.head}) مع base (${resolvedBase}).`,
      retryable: false,
    };
  }

  const finalizedPr = finalizeGithubWriteRequestBody(
    frozenPayload,
    { defaultBranch: resolvedBase },
    ctx.env,
  );
  if (!finalizedPr.ok) {
    return {
      ok: false,
      errorCode: finalizedPr.failure.errorCode,
      summary: sanitizeErrorText(finalizedPr.failure.summary, 280, ctx.env),
      error: sanitizeErrorText(finalizedPr.failure.error, 500, ctx.env),
      retryable: false,
    };
  }

  const prResOut = await ghRequest({
    url: `${canonicalRepoBase}/pulls`,
    method: "POST",
    rawBodyJson: finalizedPr.bodyJson,
    isWriteRequest: true,
  });
  if (!prResOut.ok) return prResOut.result;
  const prRes = prResOut.response;
  if (!prRes.ok) {
    const rawErr = await readResponseTextBounded(prRes, 2048, ctx.signal);
    return classifyGithubApiFailure({
      action: "create_pull_request",
      status: prRes.status,
      headers: prRes.headers,
      rawBodyText: rawErr,
      env: ctx.env,
    });
  }

  let number = 0;
  let url = "";
  let state = "open";
  let draft = args.draft;
  try {
    const prText = await readResponseTextBounded(prRes, 64 * 1024, ctx.signal);
    const prJson = JSON.parse(prText) as {
      number?: unknown;
      html_url?: unknown;
      state?: unknown;
      draft?: unknown;
    };
    if (typeof prJson?.number === "number") number = prJson.number;
    if (typeof prJson?.html_url === "string") url = sanitizeErrorText(prJson.html_url, 400, ctx.env);
    if (typeof prJson?.state === "string") state = prJson.state;
    if (typeof prJson?.draft === "boolean") draft = prJson.draft;
  } catch (err) {
    if (isClientCancelSignal(ctx.signal)) throw err;
    return {
      ok: false,
      errorCode: "write_outcome_unknown",
      summary: "استجابة غير صالحة بعد فتح طلب السحب (النتيجة غير مؤكدة)",
      error: "Invalid JSON from GitHub after create_pull_request",
      retryable: false,
    };
  }

  return {
    ok: true,
    summary: `تم فتح طلب السحب #${number} في ${canonicalFullName} (${args.head} -> ${resolvedBase})`,
    data: {
      ok: true,
      number,
      url,
      state,
      draft,
      head: args.head,
      base: resolvedBase,
    },
  };
}

export function scrubUntrustedOutputText(
  text: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!text) return "";
  let out = redactSecretsInText(text, env);
  out = out.replace(
    /-----BEGIN\s+(?:[A-Z0-9]+\s+)*PRIVATE\s+KEY-----[\s\S]*?(?:-----END\s+(?:[A-Z0-9]+\s+)*PRIVATE\s+KEY-----|$)/gi,
    "[REDACTED_PRIVATE_KEY]",
  );
  let scan = scanTextForSecrets(out, env);
  if (!scan.ok) {
    out = out.replace(
      /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?![A-Za-z0-9_-])/g,
      (tok) => (scanTextForSecrets(tok, env).ok ? tok : "[REDACTED_JWT]"),
    );
    out = out.replace(/[A-Za-z0-9+/=_-]{12,}/g, (tok) =>
      scanTextForSecrets(tok, env).ok ? tok : "[REDACTED_ENCODED_SECRET]",
    );
    scan = scanTextForSecrets(out, env);
    if (!scan.ok) {
      return `[REDACTED_SENSITIVE_OUTPUT:${scan.rule}]`;
    }
  }
  return out;
}

export function createToolRegistry(options?: {
  env?: NodeJS.ProcessEnv;
}): Record<string, ToolDefinition<any, ToolResult>> {
  const env = options?.env ?? process.env;
  const terminalCfg = resolveTerminalConfig(env);
  const mcpAllowlist = parseMcpServersAllowlist(env);
  const mcpHasServers =
    mcpAllowlist.configured && mcpAllowlist.valid && Object.keys(mcpAllowlist.servers).length > 0;

  return {
    files: {
      id: "files",
      name: "ملفات مساحة العمل",
      description:
        "قراءة/بحث في المرفقات أو ملفات المستودع (لا للويب). يتطلب action.",
      implementationStatus: "partially_implemented",
      availabilityNote: "متاحة جزئياً: قراءة وبحث آمن في المرفقات والملفات المصرّح بها فقط (بدون كتابة)",
      permissionLevel: "read",
      defaultPolicy: "auto",
      timeoutMs: 5_000,
      supportsCancellation: true,
      source: "native",
      readOnly: true,
      idempotent: true,
      sideEffects: "none",
      inputSchema: FilesInputSchema,
      resultSchema: ToolResultSchema,
      openAiParameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "read", "search"] },
          scope: { type: "string", enum: ["attachments", "workspace"] },
          target: { type: "string", description: "اسم المرفق أو مسار الملف" },
          query: { type: "string", description: "نص البحث" },
        },
        required: ["action"],
      },
      execute: async (args: z.infer<typeof FilesInputSchema>, ctx) => {
        if (ctx.signal.aborted) {
          return { ok: false, summary: "أُلغي تنفيذ الأداة", error: "Aborted" };
        }
        const scope = args.scope ?? "attachments";
        if (scope === "workspace") {
          if (ctx.env.NABD_ALLOW_WORKSPACE_READ !== "true") {
            return {
              ok: false,
              summary: "قراءة ملفات قرص الخادم غير مفعّلة",
              error: "قراءة ملفات مساحة العمل على الخادم معطلة افتراضياً (NABD_ALLOW_WORKSPACE_READ != true). استخدم scope=attachments لقراءة المرفقات.",
            };
          }
          if (args.action !== "read" || !args.target) {
            return {
              ok: false,
              summary: "معاملات غير مكتملة",
              error: "يتطلب scope=workspace تحديد action=read و target",
            };
          }
          const readRes = await safeReadWorkspaceFile(
            args.target,
            ctx.workspaceRoot ?? process.cwd(),
          );
          if (!readRes.ok) {
            return { ok: false, summary: readRes.error, error: readRes.error };
          }
          return {
            ok: true,
            summary: `قُرئ الملف ${args.target} (${readRes.content.length} حرف)`,
            data: { name: args.target, content: readRes.content },
          };
        }

        if (args.action === "list") {
          const names = ctx.attachments.map((a) => ({
            name: a.name,
            chars: a.content.length,
          }));
          return {
            ok: true,
            summary: `يوجد ${names.length} مرفقات متاحة في الجلسة`,
            data: names,
          };
        }

        if (args.action === "read") {
          const match = ctx.attachments.find((a) => a.name === args.target);
          if (!match) {
            return {
              ok: false,
              summary: `لم يُعثر على المرفق ${args.target ?? ""}`,
              error: "المرفق غير موجود في الجلسة الحالية",
            };
          }
          return {
            ok: true,
            summary: `قُرئ المرفق ${match.name}`,
            data: { name: match.name, content: match.content.slice(0, 12_000) },
          };
        }

        const q = (args.query ?? "").toLowerCase();
        if (!q) {
          return { ok: false, summary: "مطلوب نص بحث (query)", error: "query مطلوب عند action=search" };
        }
        const hits = ctx.attachments
          .map((att) => {
            const lines = att.content.split("\n");
            const matched = lines
              .map((line, i) => ({ line: i + 1, text: line }))
              .filter((entry) => entry.text.toLowerCase().includes(q))
              .slice(0, 10);
            return { name: att.name, matches: matched };
          })
          .filter((entry) => entry.matches.length > 0);
        return {
          ok: true,
          summary: `عُثر على نتائج في ${hits.length} ملفات`,
          data: hits,
        };
      },
    },

    web: {
      id: "web",
      name: "الويب والتوثيق العام",
      description:
        "جلب رابط https:// أو بحث الويب (لا للملفات). يتطلب action مع url أو query.",
      implementationStatus: "partially_implemented",
      availabilityNote: "متاحة جزئياً: جلب روابط HTTPS العامة الآمنة (Firecrawl عند ضبط مفتاحه، وإلا الجلب المباشر)؛ البحث عبر Parallel MCP عند ضبط رابطه، وإلا يتطلب TAVILY_API_KEY",
      permissionLevel: "network",
      defaultPolicy: "ask",
      timeoutMs: 10_000,
      supportsCancellation: true,
      source: "native",
      readOnly: true,
      idempotent: true,
      sideEffects: "network_read",
      inputSchema: WebInputSchema,
      resultSchema: ToolResultSchema,
      openAiParameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["fetch_url", "search"] },
          url: { type: "string", description: "رابط https://" },
          query: { type: "string", description: "استعلام البحث" },
        },
        required: ["action"],
      },
      execute: async (args: z.infer<typeof WebInputSchema>, ctx) => {
        if (ctx.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        if (args.action === "search") {
          if (!args.query) {
            return { ok: false, summary: "مطلوب استعلام بحث", error: "query مطلوب" };
          }
          // Parallel MCP أولاً عند ضبط رابطه (بلا مفتاح في الخطة المجانية)؛
          // يُتحقق من الرابط عبر SSRF + DNS pinning قبل أي اتصال، وعند فشله يسقط لـ Tavily.
          const mcpUrl = ctx.env.PARALLEL_MCP_URL?.trim();
          if (mcpUrl) {
            const mcpCheck = await validateSafePublicHttpsUrl(mcpUrl, ctx.dnsLookup);
            if (!mcpCheck.ok) {
              return {
                ok: false,
                summary: "رابط خادم MCP مرفوض أمنياً",
                error: mcpCheck.reason,
              };
            }
            const mcpFetch =
              ctx.fetchImpl === fetch
                ? createPinnedFetch(mcpCheck.url, mcpCheck.addresses)
                : ctx.fetchImpl;
            const parallel = await searchViaParallelMcp(ctx, mcpCheck.url.href, args.query, mcpFetch);
            if (parallel.ok) return parallel.result;
            if (!ctx.env.TAVILY_API_KEY?.trim()) return parallel.result;
            // وإلا يسقط لـ Tavily أدناه.
          }
          const apiKey = ctx.env.TAVILY_API_KEY?.trim();
          if (!apiKey) {
            return {
              ok: false,
              summary: "محرك البحث غير مهيأ",
              error: "محرك البحث غير مهيأ: اضبط رابط خادم MCP في الإعدادات أو TAVILY_API_KEY على الخادم. استخدم fetch_url مع رابط HTTPS محدد.",
            };
          }
          const tavilyOutcome = await fetchExternalWithSafeRedirects({
            url: "https://api.tavily.com/search",
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              api_key: apiKey,
              query: args.query,
              max_results: 5,
            }),
            ctx,
            maxRedirects: 2,
            sameOriginOnly: true,
            postMethodPreservingOnly: true,
          });
          if (!tavilyOutcome.ok) {
            return {
              ok: false,
              summary: "رُفضت إعادة التوجيه في البحث",
              error: tavilyOutcome.reason,
              retryable: false,
            };
          }
          const res = tavilyOutcome.response;
          if (!res.ok) {
            const retryAfterMs = parseRetryAfterHeader(res.headers.get("retry-after"));
            await res.body?.cancel().catch(() => { /* ignore */ });
            const retryable = res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504;
            return {
              ok: false,
              summary: `تعذّر البحث (HTTP ${res.status})`,
              error: `فشل طلب البحث: HTTP ${res.status}`,
              retryable,
              ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
            };
          }
          let json: { results?: { title?: string; url?: string; content?: string }[] };
          try {
            const rawBody = await readResponseTextBounded(res, 128 * 1024, ctx.signal);
            json = JSON.parse(rawBody) as { results?: { title?: string; url?: string; content?: string }[] };
          } catch (err) {
            if (ctx.signal.aborted) throw err;
            return {
              ok: false,
              summary: "استجابة بحث غير صالحة",
              error: "أعاد محرك البحث JSON غير صالح",
              retryable: false,
            };
          }
          const results = (Array.isArray(json?.results) ? json.results : []).slice(0, 5).map((r) => ({
            title: typeof r?.title === "string" ? r.title : "",
            url: typeof r?.url === "string" ? r.url : "",
            snippet: (typeof r?.content === "string" ? r.content : "").slice(0, 400),
          }));
          return {
            ok: true,
            summary: `أُرجعت ${results.length} نتائج بحث`,
            data: results,
            ...(results.length === 0 ? { statusHint: "empty" as const } : {}),
          };
        }

        if (!args.url) {
          return { ok: false, summary: "الرابط مطلوب", error: "url مطلوب عند action=fetch_url" };
        }
        const check = await validateSafePublicHttpsUrl(args.url, ctx.dnsLookup);
        if (!check.ok) {
          return { ok: false, summary: check.reason, error: check.reason };
        }
        if (ctx.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }

        // Firecrawl أولاً عند ضبط مفتاحه (إعدادات المتصفح أو بيئة الخادم):
        // Markdown جاهز حتى لصفحات JavaScript؛ الفشل غير فشل المصادقة
        // يسقط للجلب المباشر المثبَّت أدناه.
        const firecrawlKey = ctx.env.FIRECRAWL_API_KEY?.trim();
        if (firecrawlKey) {
          const viaFirecrawl = await fetchUrlViaFirecrawl(ctx, check.url.href, firecrawlKey);
          if (viaFirecrawl.status === "scraped" || viaFirecrawl.status === "auth_failed") {
            return viaFirecrawl.result;
          }
        }

        // C4: الاتصال بالعناوين المُتحقَّق منها فقط — لا إعادة تحليل DNS بين الفحص والجلب.
        const pinnedRequest = ctx.pinnedRequestImpl ?? defaultPinnedRequest;
        const res = await pinnedRequest(check.url, check.address, check.family, {
          signal: ctx.signal,
          headers: { accept: "text/plain, text/markdown, application/json, text/html" },
          addresses: check.addresses,
        });
        if (res.status >= 300 && res.status < 400) {
          await res.body?.cancel().catch(() => { /* ignore */ });
          return {
            ok: false,
            summary: "رُفضت إعادة التوجيه حمايةً من SSRF",
            error: `تم إيقاف إعادة التوجيه التلقائية (HTTP ${res.status}) لمنع التوجيه إلى عناوين غير مصرّح بها`,
            retryable: false,
          };
        }
        if (!res.ok) {
          const retryAfterMs = parseRetryAfterHeader(res.headers.get("retry-after"));
          await res.body?.cancel().catch(() => { /* ignore */ });
          const retryable = res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504;
          return {
            ok: false,
            summary: `تعذّر جلب الرابط (HTTP ${res.status})`,
            error: `HTTP ${res.status}`,
            retryable,
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          };
        }
        const rawText = await readResponseTextBounded(res, 48 * 1024, ctx.signal);
        const plain = rawText
          .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
          .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 8_000);
        return {
          ok: true,
          summary: `تم جلب ${check.url.hostname} (${plain.length} حرف)`,
          data: { url: check.url.href, content: plain },
          ...(plain.length === 0 ? { statusHint: "empty" as const } : {}),
        };
      },
    },

    github: {
      id: "github",
      name: "تكامل GitHub",
      description:
        "GitHub read (repo_info,list_issues,read_file) & write (create_branch,upsert_file,create_pull_request). Writes need user approval; work on a feature branch, then open a PR; never put secrets in content.",
      implementationStatus: "partially_implemented",
      availabilityNote:
        "متاحة جزئياً: قراءة، وإنشاء فرع/تعديل ملف/فتح PR بموافقة المستخدم دائماً (بدون حذف أو دمج أو كتابة على main)",
      permissionLevel: "network",
      defaultPolicy: "ask",
      timeoutMs: 10_000,
      supportsCancellation: true,
      source: "native",
      readOnly: false,
      idempotent: false,
      sideEffects: "network_read",
      isReadOnly: (args: GitHubInput) => !isGithubWriteAction(args),
      isIdempotent: (args: GitHubInput) => !isGithubWriteAction(args),
      resolveEffectivePolicy: (args: GitHubInput, configuredPolicy: "auto" | "ask") =>
        isGithubWriteAction(args) ? "ask" : configuredPolicy,
      preApprovalValidate: (args: GitHubInput, ctx: { env: NodeJS.ProcessEnv }) =>
        validateGithubWritePreExecution(args, ctx.env),
      sanitizeArgsForEvents: (args: GitHubInput, env: NodeJS.ProcessEnv) =>
        sanitizeGithubArgsForEvents(args, env),
      buildApprovalDisplay: (args: GitHubInput, env: NodeJS.ProcessEnv, baseReason: string) =>
        buildGithubApprovalDisplay(args, env, baseReason),
      validationErrorCode: "invalid_args",
      inputSchema: GitHubInputSchema,
      resultSchema: ToolResultSchema,
      openAiParameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          action: {
            type: "string",
            enum: [
              "repo_info",
              "list_issues",
              "read_file",
              "create_branch",
              "upsert_file",
              "create_pull_request",
            ],
            description: "Action; writes require user approval",
          },
          owner: { type: "string", description: "Repository owner" },
          repo: { type: "string", description: "Repository name" },
          path: { type: "string", description: "File path (read_file, upsert_file)" },
          branch: {
            type: "string",
            description: "Feature branch, never main/master (create_branch, upsert_file)",
          },
          fromBranch: {
            type: "string",
            description: "Source branch, default: repo default (create_branch)",
          },
          content: {
            type: "string",
            description: "UTF-8 text <=256KiB, never put secrets (upsert_file)",
          },
          message: { type: "string", description: "Commit message 1-500 chars (upsert_file)" },
          sha: { type: "string", description: "Blob sha to update; omit to create (upsert_file)" },
          title: { type: "string", description: "PR title <=256 chars (create_pull_request)" },
          head: { type: "string", description: "Feature branch for PR (create_pull_request)" },
          base: {
            type: "string",
            description: "Target branch, default: repo default (create_pull_request)",
          },
          body: { type: "string", description: "PR body <=16KiB (create_pull_request)" },
          draft: { type: "boolean", description: "Draft PR, default true (create_pull_request)" },
        },
        required: ["action", "owner", "repo"],
      },
      execute: async (rawArgs: GitHubInput, ctx) => {
        const parsedInput = GitHubInputSchema.safeParse(rawArgs);
        if (!parsedInput.success) {
          const issuesText = parsedInput.error.issues
            .slice(0, 4)
            .map((x) => `${x.path.join(".") || "input"}: ${x.message}`)
            .join("؛ ");
          return {
            ok: false,
            errorCode: "invalid_args",
            summary: "معاملات أداة GitHub غير صالحة",
            error: sanitizeErrorText(issuesText || "invalid_args", 300, ctx.env),
            retryable: false,
          };
        }
        const args = parsedInput.data;
        if (isGithubWriteAction(args)) {
          return executeGithubWriteAction(args as GitHubWriteInput, ctx);
        }

        if (ctx.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        const base = `${GITHUB_API_BASE_URL}/repos/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.repo)}`;
        let targetUrl = base;
        if (args.action === "list_issues") {
          targetUrl = `${base}/issues?state=open&per_page=10`;
        } else if (args.action === "read_file") {
          const segments = args.path?.split("/") ?? [];
          if (
            !args.path ||
            args.path.startsWith("/") ||
            args.path.includes("\\") ||
            segments.some((s) => !s || s === "." || s === "..")
          ) {
            return { ok: false, summary: "مسار ملف غير صالح", error: "path مطلوب وبصيغة نسبية آمنة" };
          }
          const cleanPath = segments.map(encodeURIComponent).join("/");
          targetUrl = `${base}/contents/${cleanPath}`;
        }

        const headers: Record<string, string> = {
          accept: GITHUB_ACCEPT_HEADER,
          "user-agent": GITHUB_USER_AGENT,
          "x-github-api-version": GITHUB_API_VERSION,
        };
        const ghToken = ctx.env.GITHUB_TOKEN?.trim();
        if (ghToken) headers.authorization = `Bearer ${ghToken}`;

        const ghOutcome = await fetchExternalWithSafeRedirects({
          url: targetUrl,
          method: "GET",
          headers,
          ctx,
          maxRedirects: 3,
          sameOriginOnly: false,
        });
        if (!ghOutcome.ok) {
          return {
            ok: false,
            summary: "رُفضت إعادة التوجيه في GitHub API",
            error: ghOutcome.reason,
            retryable: false,
          };
        }
        const res = ghOutcome.response;
        if (!res.ok) {
          const retryAfterMs = parseRetryAfterHeader(res.headers.get("retry-after"));
          const msg = sanitizeErrorText(
            await readResponseTextBounded(res, 2048, ctx.signal),
            280,
            ctx.env,
          );
          const retryable = res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504;
          return {
            ok: false,
            summary: `GitHub API error (HTTP ${res.status})`,
            error: msg || `HTTP ${res.status}`,
            retryable,
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          };
        }
        const bodyText = await readResponseTextBounded(res, 48 * 1024, ctx.signal);
        let parsed: unknown;
        try {
          parsed = JSON.parse(bodyText);
        } catch {
          return { ok: false, summary: "استجابة غير صالحة من GitHub", error: "Invalid JSON" };
        }
        const isEmptyList = args.action === "list_issues" && Array.isArray(parsed) && parsed.length === 0;
        let data: unknown = parsed;
        let summary = `تمت قراءة ${args.action} من ${args.owner}/${args.repo}`;
        if (
          args.action === "read_file" &&
          parsed &&
          typeof parsed === "object" &&
          !Array.isArray(parsed)
        ) {
          const obj = parsed as Record<string, unknown>;
          if (typeof obj.sha === "string" && obj.sha) {
            data = { sha: obj.sha, ...obj };
            summary = `${summary} (sha: ${obj.sha})`;
          }
        }
        return {
          ok: true,
          summary,
          data,
          ...(isEmptyList ? { statusHint: "empty" as const } : {}),
        };
      },
    },

    terminal: terminalCfg.enabled
      ? {
          id: "terminal",
          name: "الطرفية المعزولة",
          description:
            "تنفيذ أوامر القائمة البيضاء المحلية بدون Shell وبموافقة خادمية إلزامية وعزل كامل للبيئة والمسار.",
          implementationStatus: "implemented",
          availabilityNote:
            "مفعّلة محلياً ضمن NABD_TERMINAL_ALLOWLIST فقط، بدون Shell، وبموافقة إلزامية في كل استدعاء",
          permissionLevel: "exec",
          defaultPolicy: "ask",
          requiresApproval: true,
          timeoutMs: TERMINAL_MAX_TIMEOUT_MS,
          supportsCancellation: true,
          source: "native",
          readOnly: false,
          idempotent: false,
          sideEffects: "external_write",
          resolveEffectivePolicy: () => "ask",
          preApprovalValidate: (args: TerminalInput, ctx: { env: NodeJS.ProcessEnv }) =>
            validateTerminalStatic(args, ctx.env),
          sanitizeArgsForEvents: (args: TerminalInput, argEnv: NodeJS.ProcessEnv) => ({
            command: neutralizeControlAndBidiChars(redactSecretsInText(args.command, argEnv), {
              preserveNewlines: false,
            }).slice(0, 64),
            args: (args.args ?? []).map((a) =>
              neutralizeControlAndBidiChars(redactSecretsInText(a, argEnv), {
                preserveNewlines: false,
              }).slice(0, 200),
            ),
            ...(args.cwd
              ? {
                  cwd: neutralizeControlAndBidiChars(redactSecretsInText(args.cwd, argEnv), {
                    preserveNewlines: false,
                  }).slice(0, 200),
                }
              : {}),
            ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
          }),
          buildApprovalDisplay: (args: TerminalInput, argEnv: NodeJS.ProcessEnv, baseReason: string) =>
            buildTerminalApprovalDisplay(args, argEnv, baseReason),
          inputSchema: TerminalInputSchema,
          resultSchema: ToolResultSchema,
          openAiParameters: {
            type: "object",
            additionalProperties: false,
            properties: {
              command: {
                type: "string",
                description: "Literal command name from NABD_TERMINAL_ALLOWLIST (no shell or spaces)",
              },
              args: {
                type: "array",
                items: { type: "string" },
                description: "Separate argument strings passed directly without a shell",
              },
              cwd: {
                type: "string",
                description: "Optional safe relative subdirectory inside workspace root",
              },
              timeoutMs: {
                type: "integer",
                description: "Optional execution timeout in ms (200-15000)",
              },
            },
            required: ["command"],
          },
          execute: async (args: TerminalInput, ctx) =>
            executeTerminalCommand(args, ctx, scrubUntrustedOutputText),
        }
      : {
          id: "terminal",
          name: "الطرفية المعزولة",
          description: "تنفيذ أوامر النظام — معطّلة افتراضياً أو محظورة في بيئة Serverless",
          implementationStatus: "not_implemented",
          availabilityNote:
            terminalCfg.reason ??
            "غير منفّذة حالياً: تتطلب بيئة عزل (Container Sandbox) حقيقية على الخادم",
          permissionLevel: "exec",
          defaultPolicy: "off",
          requiresApproval: false,
          timeoutMs: 0,
          supportsCancellation: false,
          source: "native",
          readOnly: false,
          idempotent: false,
          sideEffects: "external_write",
          inputSchema: NoopUnavailableSchema,
          resultSchema: ToolResultSchema,
          openAiParameters: {},
          execute: null,
        },

    browser: {
      id: "browser",
      name: "المتصفح الآمن",
      description: "تصفح تفاعلي — غير متاح في هذه البيئة",
      implementationStatus: "not_implemented",
      availabilityNote: "غير منفّذة حالياً: لا يوجد متصفح معزول مهيأ على الخادم",
      permissionLevel: "external",
      defaultPolicy: "off",
      timeoutMs: 0,
      supportsCancellation: false,
      source: "native",
      readOnly: false,
      idempotent: false,
      sideEffects: "external_write",
      inputSchema: NoopUnavailableSchema,
      resultSchema: ToolResultSchema,
      openAiParameters: {},
      execute: null,
    },

    mcp: {
      id: "mcp",
      name: "خوادم MCP",
      description: mcpHasServers
        ? "خوادم MCP المصرّح بها — تُعرض كل أداة بصيغة mcp.<server>.<tool> بموافقة إلزامية"
        : "بروتوكول MCP — لا توجد خوادم متصلة حالياً",
      implementationStatus: mcpHasServers ? "partially_implemented" : "not_implemented",
      availabilityNote: mcpHasServers
        ? "خوادم MCP مقيّدة بقائمة السماح الصريحة ومحمية بالموافقة الذرّية وتأطير المخرجات"
        : "غير منفّذة حالياً: لا توجد خوادم MCP مربوطة بهذا النشر",
      permissionLevel: "external",
      defaultPolicy: mcpHasServers ? "ask" : "off",
      timeoutMs: 0,
      supportsCancellation: false,
      source: "native",
      readOnly: false,
      idempotent: false,
      sideEffects: "external_write",
      inputSchema: NoopUnavailableSchema,
      resultSchema: ToolResultSchema,
      openAiParameters: {},
      execute: null,
    },
  };
}

const VALID_NATIVE_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function resolveAllowlistByServer(
  options: {
    serverAllowlist?: Record<string, ReadonlySet<string> | readonly string[]>;
    env?: NodeJS.ProcessEnv;
  },
): Map<string, Set<string>> {
  const allowMap = new Map<string, Set<string>>();
  if (options.serverAllowlist) {
    for (const [serverId, rawTools] of Object.entries(options.serverAllowlist)) {
      if (!MCP_SERVER_ID_RE.test(serverId)) continue;
      const list = Array.isArray(rawTools) ? rawTools : [...rawTools];
      const cleanSet = new Set<string>();
      let hasWildcardOrInvalid = false;
      for (const item of list) {
        if (typeof item !== "string") {
          hasWildcardOrInvalid = true;
          break;
        }
        const t = item.trim();
        if (!t || t === "*" || !MCP_RAW_TOOL_NAME_RE.test(t)) {
          hasWildcardOrInvalid = true;
          break;
        }
        if (`mcp.${serverId}.${t}`.length > MCP_MAX_CANONICAL_ID_LEN) {
          hasWildcardOrInvalid = true;
          break;
        }
        cleanSet.add(t);
      }
      if (!hasWildcardOrInvalid && cleanSet.size > 0) {
        allowMap.set(serverId, cleanSet);
      }
    }
    return allowMap;
  }

  if (options.env) {
    const parsed = parseMcpServersAllowlist(options.env);
    if (parsed.configured && parsed.valid) {
      for (const [serverId, entry] of Object.entries(parsed.servers)) {
        allowMap.set(serverId, entry.allowedTools);
      }
    }
  }
  return allowMap;
}

/**
 * Discover allowed MCP tools across configured `NABD_MCP_SERVERS_ALLOWLIST` servers.
 * Fail-closed: if allowlist is missing, empty, or invalid, makes zero outbound requests.
 */
export async function discoverAllowedMcpTools(options: {
  env: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  dnsLookup?: (hostname: string) => Promise<{ address: string; family: number }[]>;
  signal?: AbortSignal;
  endpointByServerId?: Record<string, string>;
}): Promise<{
  descriptors: SanitizedMcpToolDescriptor[];
  endpointByServerId: Record<string, string>;
  serverAllowlist: Record<string, Set<string>>;
  errors: string[];
}> {
  const parsed = parseMcpServersAllowlist(options.env);
  if (!parsed.configured || !parsed.valid) {
    return {
      descriptors: [],
      endpointByServerId: {},
      serverAllowlist: {},
      errors: parsed.configured && !parsed.valid ? [parsed.error] : [],
    };
  }
  const entries = Object.values(parsed.servers);
  if (entries.length === 0) {
    return { descriptors: [], endpointByServerId: {}, serverAllowlist: {}, errors: [] };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const baseSignal = options.signal ?? new AbortController().signal;
  const descriptors: SanitizedMcpToolDescriptor[] = [];
  const endpointByServerId: Record<string, string> = {};
  const serverAllowlist: Record<string, Set<string>> = {};
  const errors: string[] = [];

  for (const entry of entries) {
    if (baseSignal.aborted) break;
    const rawEndpoint = (entry.url ?? options.endpointByServerId?.[entry.serverId])?.trim();
    if (!rawEndpoint) {
      errors.push(`[mcp:${entry.serverId}] missing HTTPS endpoint`);
      continue;
    }
    const urlCheck = await validateSafePublicHttpsUrl(rawEndpoint, options.dnsLookup);
    if (!urlCheck.ok) {
      errors.push(`[mcp:${entry.serverId}] ${urlCheck.reason}`);
      continue;
    }
    const pinnedFetch =
      fetchImpl === fetch ? createPinnedFetch(urlCheck.url, urlCheck.addresses) : fetchImpl;
    const timeoutSignal = AbortSignal.any([baseSignal, AbortSignal.timeout(8_000)]);
    try {
      const listed = await listMcpTools({
        serverId: entry.serverId,
        endpoint: urlCheck.url.href,
        fetchImpl: pinnedFetch,
        signal: timeoutSignal,
        allowedTools: entry.allowedTools,
      });
      endpointByServerId[entry.serverId] = urlCheck.url.href;
      serverAllowlist[entry.serverId] = entry.allowedTools;
      descriptors.push(...listed.tools);
    } catch (err) {
      errors.push(
        `[mcp:${entry.serverId}] ${sanitizeErrorText(
          err instanceof Error ? err.message : String(err),
          200,
          options.env,
        )}`,
      );
    }
  }

  return { descriptors, endpointByServerId, serverAllowlist, errors };
}

/**
 * Merge sanitized discovered MCP tools into a base native registry without allowing
 * MCP servers to shadow native tools or register duplicate/invalid/unlisted tool names.
 * Enforces:
 * - Strict canonical `mcp.<server>.<tool>` naming
 * - Mandatory per-server allowlist (`serverAllowlist` or `env.NABD_MCP_SERVERS_ALLOWLIST`) — fail-closed
 * - Mandatory `defaultPolicy: "ask"`, `requiresApproval: true`, and `readOnly: false` (untrusted annotations never trusted)
 * - Stage 1 secret scanning on args & outputs + Stage 3 distributed `mcp_call` ratelimit + approval-to-execution drift check
 */
export function mergeMcpToolsIntoRegistry(options: {
  baseRegistry: Record<string, ToolDefinition<any, ToolResult>>;
  descriptors: readonly SanitizedMcpToolDescriptor[];
  endpointByServerId: Record<string, string>;
  serverAllowlist?: Record<string, ReadonlySet<string> | readonly string[]>;
  env?: NodeJS.ProcessEnv;
  onCollision?: (msg: string) => void;
}): Record<string, ToolDefinition<any, ToolResult>> {
  const merged: Record<string, ToolDefinition<any, ToolResult>> = { ...options.baseRegistry };
  const allowlistMap = resolveAllowlistByServer({
    serverAllowlist: options.serverAllowlist,
    env: options.env,
  });

  // Fail-closed: if no explicit per-server allowlist is present or non-empty, expose zero MCP tools.
  if (allowlistMap.size === 0) {
    return merged;
  }

  const baseKeysLower = new Set(Object.keys(options.baseRegistry).map((k) => k.toLowerCase()));
  const seenKeysLower = new Set(baseKeysLower);

  for (const desc of options.descriptors) {
    if (
      !MCP_SERVER_ID_RE.test(desc.serverId) ||
      !MCP_RAW_TOOL_NAME_RE.test(desc.rawName) ||
      desc.namespacedId !== `mcp.${desc.serverId}.${desc.rawName}` ||
      desc.namespacedId.length > MCP_MAX_CANONICAL_ID_LEN ||
      !MCP_NAMESPACED_ID_RE.test(desc.namespacedId)
    ) {
      options.onCollision?.(`[mcp] rejected invalid tool id "${desc.namespacedId}"`);
      continue;
    }

    const allowedForServer = allowlistMap.get(desc.serverId);
    if (!allowedForServer || !allowedForServer.has(desc.rawName)) {
      options.onCollision?.(`[mcp] rejected unlisted tool "${desc.namespacedId}"`);
      continue;
    }

    const idLower = desc.namespacedId.toLowerCase();
    if (desc.namespacedId in options.baseRegistry || baseKeysLower.has(idLower)) {
      options.onCollision?.(`[mcp] rejected collision with native/existing tool "${desc.namespacedId}"`);
      continue;
    }
    if (desc.namespacedId in merged || seenKeysLower.has(idLower)) {
      options.onCollision?.(`[mcp] rejected duplicate MCP tool "${desc.namespacedId}"`);
      continue;
    }

    const endpoint = options.endpointByServerId[desc.serverId]?.trim();
    if (!endpoint) continue;
    const syntax = validateSafeHttpsUrlSyntax(endpoint);
    if (!syntax.ok) {
      options.onCollision?.(`[mcp] rejected unsafe endpoint for "${desc.namespacedId}"`);
      continue;
    }

    seenKeysLower.add(idLower);

    const schema = z.record(z.string(), z.unknown()).superRefine((val, ctx) => {
      const check = validateArgsAgainstJsonSchema(val, desc.validationSchema);
      if (!check.ok) {
        for (const err of check.errors) {
          ctx.addIssue({ code: "custom", message: err });
        }
      }
    });

    const cleanDescription = sanitizeUntrustedMcpText(desc.description, 360);

    merged[desc.namespacedId] = {
      id: desc.namespacedId,
      name: desc.namespacedId,
      description: `[MCP:${desc.serverId}] ${cleanDescription}`.slice(0, 420),
      implementationStatus: "implemented",
      availabilityNote: `MCP tool from ${desc.serverId} (approval required, annotations untrusted)`,
      permissionLevel: "external",
      // Untrusted MCP tools ALWAYS require atomic server-side approval by default.
      defaultPolicy: "ask",
      requiresApproval: true,
      timeoutMs: 10_000,
      supportsCancellation: true,
      source: `mcp:${desc.serverId}`,
      mcpMetadata: {
        serverId: desc.serverId,
        rawName: desc.rawName,
        namespacedId: desc.namespacedId,
        metadataHash: desc.metadataHash,
        endpoint: syntax.url.href,
      },
      // Never derive readOnly/idempotent/policy from untrusted MCP annotations.
      readOnly: false,
      idempotent: false,
      sideEffects: "external_write",
      resolveEffectivePolicy: () => "ask",
      preApprovalValidate: (args, ctx) => {
        const parsedArgs = validateArgsAgainstJsonSchema(args, desc.validationSchema);
        if (!parsedArgs.ok) {
          return {
            ok: false,
            errorCode: "invalid_args",
            summary: `معاملات أداة MCP (${desc.namespacedId}) غير صالحة`,
            error: parsedArgs.errors.join("؛ "),
            retryable: false,
          };
        }
        const scan = scanTextForSecrets(JSON.stringify(args), ctx.env);
        if (!scan.ok) {
          const ruleTag = scan.encoding === "direct" ? scan.rule : `${scan.encoding}:${scan.rule}`;
          return {
            ok: false,
            errorCode: "secret_in_content",
            summary: `تم رفض وسائط MCP لاحتوائها على سرّ محظور (${ruleTag})`,
            error: `رفضت بوابة الأسرار وسائط أداة MCP وفق القاعدة (${ruleTag}).`,
            retryable: false,
          };
        }
        return null;
      },
      sanitizeArgsForEvents: (args, env) => {
        const clean: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(args)) {
          clean[k] =
            typeof v === "string"
              ? neutralizeControlAndBidiChars(redactSecretsInText(v, env), {
                  preserveNewlines: false,
                }).slice(0, 300)
              : v;
        }
        return clean;
      },
      buildApprovalDisplay: (args, env, baseReason) => {
        const safeArgs: Record<string, unknown> = {};
        let clippedFields = 0;
        for (const [k, v] of Object.entries(args)) {
          if (typeof v !== "string") {
            safeArgs[k] = v;
            continue;
          }
          const clean = neutralizeControlAndBidiChars(redactSecretsInText(v, env), {
            preserveNewlines: false,
          });
          // NABD-301: annotate instead of silently cutting, so a clipped MCP
          // argument cannot read as the complete value the tool will receive.
          const shown = clipWithMarker(clean, 200);
          if (shown !== clean) clippedFields += 1;
          safeArgs[k] = shown;
        }
        return {
          command: `${desc.namespacedId}(${clipWithMarker(JSON.stringify(safeArgs), 180)})`,
          reason: sanitizeErrorText(baseReason, 240, env),
          validatedArgs: safeArgs,
          preview: {
            action: "mcp_call",
            mcpServer: desc.serverId,
            mcpTool: desc.rawName,
            metadataHash: desc.metadataHash,
            allowlist: "configured (matched)",
            ...(clippedFields > 0 ? { clippedArgFields: clippedFields } : {}),
          },
        };
      },
      inputSchema: schema,
      resultSchema: ToolResultSchema,
      openAiParameters: desc.modelParameters,
      execute: async (args, ctx) => {
        if (ctx.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }

        // Re-verify per-server allowlist against runtime env if configured in ctx.env
        let activeAllowedSet: ReadonlySet<string> = allowedForServer;
        if (ctx.env.NABD_MCP_SERVERS_ALLOWLIST !== undefined) {
          const runtimeAllow = parseMcpServersAllowlist(ctx.env);
          const runtimeEntry =
            runtimeAllow.configured && runtimeAllow.valid
              ? runtimeAllow.servers[desc.serverId]
              : undefined;
          if (!runtimeEntry || !runtimeEntry.allowedTools.has(desc.rawName)) {
            return {
              ok: false,
              errorCode: "mcp_tool_not_allowed",
              summary: `أداة MCP "${desc.namespacedId}" غير مدرجة في قائمة السماح`,
              error: "تم رفض التنفيذ: الأداة خارج قائمة السماح NABD_MCP_SERVERS_ALLOWLIST.",
              retryable: false,
            };
          }
          activeAllowedSet = runtimeEntry.allowedTools;
        }

        const argScan = scanTextForSecrets(JSON.stringify(args), ctx.env);
        if (!argScan.ok) {
          const ruleTag =
            argScan.encoding === "direct" ? argScan.rule : `${argScan.encoding}:${argScan.rule}`;
          return {
            ok: false,
            errorCode: "secret_in_content",
            summary: `تم حجب استدعاء MCP لاحتواء الوسائط على سرّ (${ruleTag})`,
            error: `رفضت بوابة الأسرار التنفيذ وفق القاعدة (${ruleTag}).`,
            retryable: false,
          };
        }

        // Distributed Rate Limit (Stage 3, fail-closed 503) before MCP execution
        if (
          !ctx.mcpCallRateLimitChecked &&
          (isProductionEnvironment(ctx.env) ||
            Boolean(ctx.rateLimiter) ||
            Boolean(ctx.env.UPSTASH_REDIS_REST_URL && ctx.env.UPSTASH_REDIS_REST_TOKEN))
        ) {
          const limit = await checkEndpointRateLimit({
            operation: "mcp_call",
            subjectId: ctx.subjectId,
            clientIp: ctx.clientIp ?? null,
            env: ctx.env,
            rateLimiter: ctx.rateLimiter,
            defaultLimiter: defaultOperationRateLimiter,
          });
          if (!limit.allowed) {
            return {
              ok: false,
              errorCode: limit.serviceUnavailable ? "service_unavailable" : "rate_limited",
              summary: limit.serviceUnavailable
                ? "خدمة تحديد المعدل الموزّعة غير متاحة لتنفيذ أداة MCP (fail-closed)"
                : "تم تجاوز حد استدعاءات MCP المسموح به",
              error: limit.reason ?? "MCP call rate limited or unavailable",
              retryable: false,
              ...(limit.retryAfterSec > 0 ? { retryAfterMs: limit.retryAfterSec * 1000 } : {}),
            };
          }
        }

        const urlCheck = await validateSafePublicHttpsUrl(endpoint, ctx.dnsLookup);
        if (!urlCheck.ok) {
          return {
            ok: false,
            summary: "رابط خادم MCP مرفوض أمنياً",
            error: urlCheck.reason,
            retryable: false,
          };
        }
        const safeFetch =
          ctx.fetchImpl === fetch
            ? createPinnedFetch(urlCheck.url, urlCheck.addresses)
            : ctx.fetchImpl;
        try {
          const out = await callMcpTool({
            endpoint: urlCheck.url.href,
            toolName: desc.rawName,
            args,
            fetchImpl: safeFetch,
            signal: ctx.signal,
            onProgress: ctx.onProgress,
            notifyCancelledOnAbort: true,
            serverId: desc.serverId,
            allowedTools: activeAllowedSet,
            expectedMetadataHash: ctx.approvedMetadataHash ?? desc.metadataHash,
          });
          if (out.isError) {
            return {
              ok: false,
              summary: `أداة MCP ${desc.namespacedId} أعادت خطأ`,
              error: sanitizeErrorText(
                scrubUntrustedOutputText(out.contentText || "MCP tool error", ctx.env),
                300,
                ctx.env,
              ),
              retryable: false,
            };
          }
          const scrubbedText = scrubUntrustedOutputText(out.contentText, ctx.env);
          if (!scrubbedText) {
            return {
              ok: true,
              summary: `اكتملت أداة MCP ${desc.namespacedId} بمخرج فارغ`,
              data: "",
              statusHint: "empty",
            };
          }
          return {
            ok: true,
            summary: `اكتملت أداة MCP ${desc.namespacedId}`,
            data: scrubbedText,
          };
        } catch (err) {
          if (ctx.signal.aborted) throw err;
          const mcpErr = err instanceof McpClientError ? err : null;
          return {
            ok: false,
            ...(mcpErr?.code ? { errorCode: mcpErr.code } : {}),
            summary: `تعذّر استدعاء أداة MCP ${desc.namespacedId}`,
            error: sanitizeErrorText(
              scrubUntrustedOutputText(err instanceof Error ? err.message : String(err), ctx.env),
              300,
              ctx.env,
            ),
            retryable: mcpErr?.retryable ?? false,
            ...(mcpErr?.retryAfterMs !== undefined ? { retryAfterMs: mcpErr.retryAfterMs } : {}),
          };
        }
      },
    };
  }
  return merged;
}

export function getPublicToolCatalog(
  registry: Record<string, ToolDefinition<any, ToolResult>> = createToolRegistry(),
): (ToolInfo & {
  executable: boolean;
  permissionLevel: ToolPermissionLevel;
  timeoutMs: number;
  readOnly: boolean;
  requiresApproval: boolean;
  source: string;
})[] {
  return Object.values(registry).map((tool) => ({
    id: tool.id,
    name: tool.name,
    desc: tool.description,
    policy: tool.defaultPolicy,
    implementationStatus: tool.implementationStatus,
    availabilityNote: tool.availabilityNote,
    executable: tool.execute !== null,
    permissionLevel: tool.permissionLevel,
    timeoutMs: tool.timeoutMs,
    readOnly: tool.readOnly === true,
    requiresApproval: tool.requiresApproval === true || tool.defaultPolicy === "ask",
    source: tool.source ?? "native",
  }));
}

function isValidExposedToolId(tool: ToolDefinition<any, ToolResult>): boolean {
  if (tool.source?.startsWith("mcp:")) {
    return (
      tool.id.length <= MCP_MAX_CANONICAL_ID_LEN &&
      MCP_NAMESPACED_ID_RE.test(tool.id) &&
      tool.mcpMetadata !== undefined &&
      tool.id === `mcp.${tool.mcpMetadata.serverId}.${tool.mcpMetadata.rawName}`
    );
  }
  return VALID_NATIVE_TOOL_NAME_RE.test(tool.id);
}

export function toOpenAiToolSpecs(
  policies: Record<string, Policy>,
  registry: Record<string, ToolDefinition<any, ToolResult>>,
) {
  const specs: {
    type: "function";
    function: { name: string; description: string; parameters: Record<string, unknown> };
  }[] = [];
  const seenNamesLower = new Set<string>();
  for (const tool of Object.values(registry)) {
    // لا تعرض أي أداة على أنها قابلة للتنفيذ إذا لم يكن لها Handler حقيقي أو كانت معطلة!
    if (!tool.execute || tool.implementationStatus === "not_implemented") continue;
    if (!isValidExposedToolId(tool)) continue;
    const lower = tool.id.toLowerCase();
    if (seenNamesLower.has(lower)) continue;
    const policy = policies[tool.id] ?? tool.defaultPolicy;
    if (policy === "off" || (policy !== "auto" && policy !== "ask")) continue;
    seenNamesLower.add(lower);
    specs.push({
      type: "function",
      function: {
        name: tool.id,
        description: tool.description,
        parameters: tool.openAiParameters,
      },
    });
  }
  return specs;
}

export { listMcpTools };
