import { lookup } from "node:dns/promises";
import { readFile, realpath, stat } from "node:fs/promises";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { z } from "zod";
import type { Policy, ToolImplementationStatus, ToolInfo } from "../catalog.ts";
import { sanitizeErrorText } from "../chat.server.ts";
import { callMcpTool } from "./mcp-client.server.ts";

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
}

export type SafeUrlResult =
  | { ok: true; url: URL; address: string; family: number }
  | { ok: false; reason: string };

export const ToolResultSchema = z.object({
  ok: z.boolean(),
  summary: z.string(),
  data: z.unknown().optional(),
  error: z.string().optional(),
});

export type ToolResult = z.infer<typeof ToolResultSchema>;

export interface ToolDefinition<TInput = Record<string, unknown>, TResult = ToolResult> {
  id: string;
  name: string;
  description: string;
  implementationStatus: ToolImplementationStatus;
  availabilityNote: string;
  permissionLevel: ToolPermissionLevel;
  defaultPolicy: Policy;
  timeoutMs: number;
  supportsCancellation: boolean;
  inputSchema: z.ZodType<TInput>;
  resultSchema: z.ZodType<TResult>;
  openAiParameters: Record<string, unknown>;
  execute: ((args: TInput, ctx: ToolExecutionContext) => Promise<TResult>) | null;
}

// ─── SSRF IP & Host Validation ───────────────────────────────────────────────

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let out = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    out = (out << 8) | n;
  }
  return out >>> 0;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const zoneIdx = ip.indexOf("%");
  const cleanIp = zoneIdx === -1 ? ip : ip.slice(0, zoneIdx);

  if (net.isIPv4(cleanIp)) {
    const n = ipv4ToInt(cleanIp);
    if (n === null) return true;
    const first = (n >>> 24) & 0xff;
    const second = (n >>> 16) & 0xff;
    if (first === 0) return true; // 0.0.0.0/8
    if (first === 10) return true; // 10.0.0.0/8
    if (first === 100 && second >= 64 && second <= 127) return true; // 100.64.0.0/10 CGNAT
    if (first === 127) return true; // 127.0.0.0/8 loopback
    if (first === 169 && second === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (first === 172 && second >= 16 && second <= 31) return true; // 172.16.0.0/12
    if (first === 192 && second === 168) return true; // 192.168.0.0/16
    if (first >= 224) return true; // multicast / reserved
    return false;
  }

  if (net.isIPv6(cleanIp)) {
    if (cleanIp === "::" || cleanIp === "::1") return true;
    if (cleanIp.startsWith("::ffff:")) {
      return isBlockedIpAddress(cleanIp.slice(7));
    }
    // Unique local (fc00::/7) and link-local (fe80::/10)
    if (cleanIp.startsWith("fc") || cleanIp.startsWith("fd") || cleanIp.startsWith("fe8") || cleanIp.startsWith("fe9") || cleanIp.startsWith("fea") || cleanIp.startsWith("feb") || cleanIp.startsWith("ff")) {
      return true;
    }
    return false;
  }

  return true;
}

/**
 * نوع جالب HTTPS الذي يتصل بعنوان IP محدد مسبقاً بينما يبقى التحقق من شهادة TLS
 * على اسم المضيف نفسه (SNI + checkServerIdentity) — يمنع DNS rebinding/TOCTOU.
 */
export type PinnedRequest = (
  url: URL,
  address: string,
  family: number,
  init: { signal: AbortSignal; headers?: Record<string, string> },
) => Promise<Response>;

/**
 * جالب HTTPS يتصل حصراً بالعنوان الذي تم التحقق منه، دون إعادة تحليل DNS بين
 * الفحص والجلب. لا يتبع إعادة التوجيه أبداً (المستدعي يرفض 3xx).
 */
export const defaultPinnedRequest: PinnedRequest = (url, address, family, init) =>
  new Promise((resolve, reject) => {
    if (init.signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const req = https.request(
      {
        protocol: "https:",
        host: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: {
          host: url.host,
          accept: init.headers?.accept ?? "*/*",
          // بلا ضغط تلقائي: الحجم يُقاس على البايتات الفعلية.
          "accept-encoding": "identity",
        },
        servername: url.hostname,
        // الثبيت: أي اسم مضيف يُحلّ إلى هذا العنوان بالضبط، ولا DNS ثانٍ.
        lookup: (_hostname, _options, callback) => callback(null, address, family),
        signal: init.signal,
      },
      (res) => {
        const headers = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (Array.isArray(value)) {
            for (const item of value) headers.append(key, item);
          } else if (value !== undefined) {
            headers.set(key, String(value));
          }
        }
        const body = Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>;
        resolve(new Response(body, { status: res.statusCode ?? 502, headers }));
      },
    );
    req.on("error", reject);
    req.end();
  });

/**
 * يتحقق من رابط HTTPS عام ويُعيد **العنوان الذي تم التحقق منه** أيضاً، كي يتم
 * الجلب منه مباشرة بدل ترك `fetch` يعيد تحليل DNS (TOCTOU / DNS rebinding).
 */
export async function validateSafePublicHttpsUrl(
  rawUrl: string,
  dnsLookup: (hostname: string) => Promise<{ address: string; family: number }[]> = (h) =>
    lookup(h, { all: true }),
): Promise<SafeUrlResult> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "عنوان URL غير صالح" };
  }
  if (url.protocol !== "https:") {
    return { ok: false, reason: "يُسمح ببروتوكول https:// فقط" };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "غير مسموح ببيانات اعتماد داخل الرابط" };
  }
  const host = url.hostname.toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return { ok: false, reason: "ممنوع الوصول إلى العناوين المحلية أو الداخلية (SSRF)" };
  }

  if (net.isIP(host)) {
    if (isBlockedIpAddress(host)) {
      return { ok: false, reason: "ممنوع الوصول إلى عناوين IP الخاصة أو المحلية" };
    }
    const address = host.replace(/^\[|\]$/g, "");
    return { ok: true, url, address, family: net.isIPv6(address) ? 6 : 4 };
  }

  try {
    const records = await dnsLookup(host);
    if (!records.length) {
      return { ok: false, reason: "تعذّر تحليل DNS للنطاق المطلوب" };
    }
    for (const rec of records) {
      if (isBlockedIpAddress(rec.address)) {
        return { ok: false, reason: "النطاق يشير إلى عنوان IP داخلي أو محجوز (SSRF)" };
      }
    }
    const pinned = records[0]!;
    return { ok: true, url, address: pinned.address, family: pinned.family };
  } catch {
    return { ok: false, reason: "تعذّر فحص DNS للنطاق المطلوب" };
  }
}

async function readResponseTextBounded(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const take = value.subarray(0, Math.min(value.byteLength, maxBytes - total));
      chunks.push(take);
      total += take.byteLength;
      if (take.byteLength < value.byteLength) break;
    }
  } finally {
    await reader.cancel().catch(() => {
      /* ignore */
    });
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
}

// ─── Workspace File Path Safety ──────────────────────────────────────────────

const FORBIDDEN_PATH_RE =
  /(^|[\\/])(\.env(\..*)?|\.git|node_modules|\.grok|\.vercel|.*secret.*|.*credential.*|.*\.pem|.*\.key)$/i;

const ALLOWED_WORKSPACE_ROOTS = new Set(["src", "migrations", "package.json", "tsconfig.json", "README.md"]);

async function safeReadWorkspaceFile(
  relPath: string,
  workspaceRoot: string,
): Promise<{ ok: true; content: string } | { ok: false; error: string }> {
  const normalized = relPath.trim().replaceAll("\\", "/");
  if (!normalized || normalized.includes("\0") || normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    return { ok: false, error: "مسار غير مسموح: يجب أن يكون نسبياً داخل مساحة العمل" };
  }
  const segments = normalized.split("/").filter(Boolean);
  if (segments.some((s) => s === "." || s === "..")) {
    return { ok: false, error: "ممنوع تجاوز حدود المجلد باستخدام .." };
  }
  if (!ALLOWED_WORKSPACE_ROOTS.has(segments[0] ?? "")) {
    return { ok: false, error: "ممنوع الوصول خارج المسارات المصرّح بها (src/ أو package.json)" };
  }
  if (FORBIDDEN_PATH_RE.test(normalized)) {
    return { ok: false, error: "ممنوع قراءة ملفات الأسرار أو البيئة أو Git" };
  }

  try {
    const rootReal = await realpath(workspaceRoot);
    const candidate = path.resolve(rootReal, ...segments);
    const targetReal = await realpath(candidate);
    const rel = path.relative(rootReal, targetReal);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      return { ok: false, error: "ممنوع الخروج من مساحة العمل عبر الروابط الرمزية" };
    }
    const st = await stat(targetReal);
    if (!st.isFile()) {
      return { ok: false, error: "الهدف المطلوب ليس ملفاً نصياً" };
    }
    if (st.size > 128 * 1024) {
      return { ok: false, error: "حجم الملف يتجاوز حد القراءة الآمنة (128 KB)" };
    }
    const content = await readFile(targetReal, "utf8");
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

const GitHubInputSchema = z.object({
  action: z.enum(["repo_info", "list_issues", "read_file"]),
  owner: z.string().regex(/^[a-zA-Z0-9._-]{1,60}$/, "اسم مالك المستودع غير صالح"),
  repo: z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/, "اسم المستودع غير صالح"),
  path: z.string().trim().min(1).max(240).optional(),
});

const NoopUnavailableSchema = z.object({
  input: z.string().optional(),
});

function isHttpsUrl(raw: string): boolean {
  try {
    return new URL(raw).protocol === "https:";
  } catch {
    return false;
  }
}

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
  fetchImpl: ToolExecutionContext["fetchImpl"],
  url: string,
  apiKey: string,
  signal: AbortSignal,
): Promise<FirecrawlOutcome> {
  let res: Response;
  try {
    res = await fetchImpl("https://api.firecrawl.dev/v2/scrape", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ url, formats: ["markdown"] }),
      signal,
    });
  } catch {
    return { status: "fallback" };
  }
  if (res.status === 401 || res.status === 403) {
    return {
      status: "auth_failed",
      result: {
        ok: false,
        summary: "مفتاح Firecrawl مرفوض",
        error: "رفضت Firecrawl مفتاح API (401/403). تحقّق من المفتاح في الإعدادات.",
      },
    };
  }
  if (!res.ok) return { status: "fallback" };
  let json: unknown;
  try {
    json = await res.json();
  } catch {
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

/**
 * بحث الويب عبر خادم MCP (Parallel افتراضياً): استدعاء أداة web_search
 * وإعادة تعيين نتائجها لشكل نتائج Tavily نفسه (title/url/snippet).
 * يُعيد ok:false مع نتيجة خطأ عربية عند أي فشل؛ المتصل يقرر السقوط لـ Tavily.
 */
async function searchViaParallelMcp(
  ctx: ToolExecutionContext,
  mcpUrl: string,
  query: string,
): Promise<{ ok: boolean; result: ToolResult }> {
  const fail = (error: string): { ok: boolean; result: ToolResult } => ({
    ok: false,
    result: { ok: false, summary: "تعذّر البحث عبر Parallel", error },
  });
  let called: { contentText: string; isError: boolean };
  try {
    called = await callMcpTool({
      endpoint: mcpUrl,
      toolName: "web_search",
      args: { objective: query, search_queries: [query] },
      fetchImpl: ctx.fetchImpl,
      signal: ctx.signal,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "خطأ غير معروف";
    return fail(`فشل بحث Parallel MCP: ${message}`);
  }
  if (called.isError || !called.contentText) {
    return fail("أعاد خادم Parallel نتيجة خطأ أو فارغة");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(called.contentText);
  } catch {
    return fail("أعاد خادم Parallel نتيجة بلا JSON صالح");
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
    result: { ok: true, summary: `أُرجعت ${mapped.length} نتائج بحث (Parallel)`, data: mapped },
  };
}

export function createToolRegistry(): Record<string, ToolDefinition<any, ToolResult>> {
  return {
    files: {
      id: "files",
      name: "ملفات مساحة العمل",
      description: "قراءة وبحث داخل مرفقات الجلسة (أو ملفات المصدر المصرّح بها عند التفعيل)",
      implementationStatus: "partially_implemented",
      availabilityNote: "متاحة جزئياً: قراءة وبحث آمن في المرفقات والملفات المصرّح بها فقط (بدون كتابة)",
      permissionLevel: "read",
      defaultPolicy: "auto",
      timeoutMs: 5_000,
      supportsCancellation: true,
      inputSchema: FilesInputSchema,
      resultSchema: ToolResultSchema,
      openAiParameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "read", "search"] },
          scope: { type: "string", enum: ["attachments", "workspace"] },
          target: { type: "string", description: "اسم المرفق أو المسار النسبي للملف" },
          query: { type: "string", description: "نص البحث عند action=search" },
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
      description: "جلب محتوى روابط HTTPS العامة مع حماية SSRF (عبر Firecrawl بصيغة Markdown عند ضبط مفتاحه)، أو البحث عبر خادم Parallel MCP عند ضبط رابطه، وإلا عبر Tavily",
      implementationStatus: "partially_implemented",
      availabilityNote: "متاحة جزئياً: جلب روابط HTTPS العامة الآمنة (Firecrawl عند ضبط مفتاحه، وإلا الجلب المباشر)؛ البحث عبر Parallel MCP عند ضبط رابطه، وإلا يتطلب TAVILY_API_KEY",
      permissionLevel: "network",
      defaultPolicy: "ask",
      timeoutMs: 10_000,
      supportsCancellation: true,
      inputSchema: WebInputSchema,
      resultSchema: ToolResultSchema,
      openAiParameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["fetch_url", "search"] },
          url: { type: "string", description: "رابط https:// عام للـ fetch_url" },
          query: { type: "string", description: "استعلام البحث عند action=search" },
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
          // وعند فشله يسقط لـ Tavily إن كان مهيأً.
          const mcpUrl = ctx.env.PARALLEL_MCP_URL?.trim();
          if (mcpUrl && isHttpsUrl(mcpUrl)) {
            const parallel = await searchViaParallelMcp(ctx, mcpUrl, args.query);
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
          const res = await ctx.fetchImpl("https://api.tavily.com/search", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              api_key: apiKey,
              query: args.query,
              max_results: 5,
            }),
            signal: ctx.signal,
          });
          if (!res.ok) {
            return {
              ok: false,
              summary: `تعذّر البحث (HTTP ${res.status})`,
              error: `فشل طلب البحث: HTTP ${res.status}`,
            };
          }
          const json = (await res.json()) as { results?: { title?: string; url?: string; content?: string }[] };
          const results = (json.results ?? []).slice(0, 5).map((r) => ({
            title: r.title ?? "",
            url: r.url ?? "",
            snippet: (r.content ?? "").slice(0, 400),
          }));
          return {
            ok: true,
            summary: `أُرجعت ${results.length} نتائج بحث`,
            data: results,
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
          const viaFirecrawl = await fetchUrlViaFirecrawl(
            ctx.fetchImpl,
            check.url.href,
            firecrawlKey,
            ctx.signal,
          );
          if (viaFirecrawl.status === "scraped" || viaFirecrawl.status === "auth_failed") {
            return viaFirecrawl.result;
          }
        }

        // C4: الاتصال بالعنوان المُتحقَّق منه فقط — لا إعادة تحليل DNS بين الفحص والجلب.
        const pinnedRequest = ctx.pinnedRequestImpl ?? defaultPinnedRequest;
        const res = await pinnedRequest(check.url, check.address, check.family, {
          signal: ctx.signal,
          headers: { accept: "text/plain, text/markdown, application/json, text/html" },
        });
        if (res.status >= 300 && res.status < 400) {
          await res.body?.cancel().catch(() => { /* ignore */ });
          return {
            ok: false,
            summary: "رُفضت إعادة التوجيه حمايةً من SSRF",
            error: "تم إيقاف إعادة التوجيه التلقائية لمنع التوجيه إلى عناوين غير مصرّح بها",
          };
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => { /* ignore */ });
          return {
            ok: false,
            summary: `تعذّر جلب الرابط (HTTP ${res.status})`,
            error: `HTTP ${res.status}`,
          };
        }
        const rawText = await readResponseTextBounded(res, 48 * 1024);
        const plain = rawText
          .replace(/<script[\s\S]*?<\/script>/gi, " ")
          .replace(/<style[\s\S]*?<\/style>/gi, " ")
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 8_000);
        return {
          ok: true,
          summary: `تم جلب ${check.url.hostname} (${plain.length} حرف)`,
          data: { url: check.url.href, content: plain },
        };
      },
    },

    github: {
      id: "github",
      name: "تكامل GitHub",
      description: "قراءة بيانات المستودعات والمشكلات والملفات العامة عبر GitHub REST API (قراءة فقط)",
      implementationStatus: "partially_implemented",
      availabilityNote: "متاحة جزئياً: قراءة عامة فقط عبر GitHub API (بدون تعديل أو دمج)",
      permissionLevel: "network",
      defaultPolicy: "ask",
      timeoutMs: 10_000,
      supportsCancellation: true,
      inputSchema: GitHubInputSchema,
      resultSchema: ToolResultSchema,
      openAiParameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["repo_info", "list_issues", "read_file"] },
          owner: { type: "string" },
          repo: { type: "string" },
          path: { type: "string" },
        },
        required: ["action", "owner", "repo"],
      },
      execute: async (args: z.infer<typeof GitHubInputSchema>, ctx) => {
        if (ctx.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        const base = `https://api.github.com/repos/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.repo)}`;
        let targetUrl = base;
        if (args.action === "list_issues") {
          targetUrl = `${base}/issues?state=open&per_page=10`;
        } else if (args.action === "read_file") {
          if (!args.path || args.path.includes("..") || args.path.startsWith("/")) {
            return { ok: false, summary: "مسار ملف غير صالح", error: "path مطلوب وبصيغة نسبية آمنة" };
          }
          const cleanPath = args.path.split("/").map(encodeURIComponent).join("/");
          targetUrl = `${base}/contents/${cleanPath}`;
        }

        const headers: Record<string, string> = {
          accept: "application/vnd.github+json",
          "user-agent": "nabd-agent",
        };
        const ghToken = ctx.env.GITHUB_TOKEN?.trim();
        if (ghToken) headers.authorization = `Bearer ${ghToken}`;

        const res = await ctx.fetchImpl(targetUrl, {
          method: "GET",
          headers,
          signal: ctx.signal,
        });
        if (!res.ok) {
          const msg = sanitizeErrorText(await readResponseTextBounded(res, 2048));
          return {
            ok: false,
            summary: `GitHub API error (HTTP ${res.status})`,
            error: msg || `HTTP ${res.status}`,
          };
        }
        const bodyText = await readResponseTextBounded(res, 48 * 1024);
        let parsed: unknown;
        try {
          parsed = JSON.parse(bodyText);
        } catch {
          return { ok: false, summary: "استجابة غير صالحة من GitHub", error: "Invalid JSON" };
        }
        return {
          ok: true,
          summary: `تمت قراءة ${args.action} من ${args.owner}/${args.repo}`,
          data: parsed,
        };
      },
    },

    terminal: {
      id: "terminal",
      name: "الطرفية المعزولة",
      description: "تنفيذ أوامر النظام — غير متاحة لعدم وجود حاوية عزل حقيقية",
      implementationStatus: "not_implemented",
      availabilityNote: "غير منفّذة حالياً: تتطلب بيئة عزل (Container Sandbox) حقيقية على الخادم",
      permissionLevel: "exec",
      defaultPolicy: "off",
      timeoutMs: 0,
      supportsCancellation: false,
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
      inputSchema: NoopUnavailableSchema,
      resultSchema: ToolResultSchema,
      openAiParameters: {},
      execute: null,
    },

    mcp: {
      id: "mcp",
      name: "خوادم MCP",
      description: "بروتوكول MCP — لا توجد خوادم متصلة حالياً",
      implementationStatus: "not_implemented",
      availabilityNote: "غير منفّذة حالياً: لا توجد خوادم MCP مربوطة بهذا النشر",
      permissionLevel: "external",
      defaultPolicy: "off",
      timeoutMs: 0,
      supportsCancellation: false,
      inputSchema: NoopUnavailableSchema,
      resultSchema: ToolResultSchema,
      openAiParameters: {},
      execute: null,
    },
  };
}

export function getPublicToolCatalog(
  registry: Record<string, ToolDefinition<any, ToolResult>> = createToolRegistry(),
): (ToolInfo & { executable: boolean; permissionLevel: ToolPermissionLevel; timeoutMs: number })[] {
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
  }));
}

export function toOpenAiToolSpecs(
  policies: Record<string, Policy>,
  registry: Record<string, ToolDefinition<any, ToolResult>>,
) {
  const specs: {
    type: "function";
    function: { name: string; description: string; parameters: Record<string, unknown> };
  }[] = [];
  for (const tool of Object.values(registry)) {
    // لا تعرض أي أداة على أنها قابلة للتنفيذ إذا لم يكن لها Handler حقيقي أو كانت معطلة!
    if (!tool.execute || tool.implementationStatus === "not_implemented") continue;
    const policy = policies[tool.id] ?? tool.defaultPolicy;
    if (policy === "off") continue;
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
