import { createFileRoute } from "@tanstack/react-router";
import {
  ChatPayloadSchema,
  MAX_BODY_BYTES,
  MAX_OUTPUT_TOKENS,
  buildUpstreamMessages,
  createSlidingWindowRateLimiter,
  extractClientIp,
  isAuthorizedAccess,
  isJsonContentType,
  isSameOriginRequest,
  readBoundedJson,
} from "@/lib/nabd/chat.server";

/**
 * POST /api/chat — الباكند المحصّن لواجهة Nabd Agent.
 *
 * يتحقق من نفس الأصل، ونوع المحتوى JSON، وحد المعدل، ومخطط Zod الصارم،
 * ويُبقي تعليمات النظام حصرية للخادم مع تمرير تفضيلات المستخدم والمرفقات
 * داخل وسوم مفصولة في رسالة مستخدم، مع التبديل عبر سلسلة النماذج عند الفشل.
 */

const UPSTREAM =
  process.env.UNOROUTER_BASE_URL?.replace(/\/$/, "") ||
  "https://api.unorouter.com/v1";
const UPSTREAM_URL = `${UPSTREAM}/chat/completions`;

const ATTEMPT_TIMEOUT_MS = 20_000;
const TOTAL_TIMEOUT_MS = 60_000;

const MODEL_MAP: Record<string, string> = {
  auto: "gemini-3-flash:free",
  anthropic: "claude-haiku-5-5:free",
  google: "gemini-3-flash:free",
  openai: "gpt-4o:free",
  openrouter: "gemini-3-flash:free",
  local: "gemini-3-flash:free",
};

/**
 * سلسلة التبديل عند أي فشل — بما فيه 401/403 لكل نموذج على حدة (بعض النماذج
 * المجانية ترفض المفتاح بينما تقبله نماذج أخرى مثل gemini-3-flash وclaude-haiku-5-5).
 */
const FALLBACKS = [
  "gemini-3-flash:free",
  "claude-haiku-5-5:free",
  "minimax-m3.1-flash:free",
  "glm-5.3-flash:free",
  "qwen3.8-max:free",
];

const PLAIN = { "content-type": "text/plain; charset=utf-8" };

const rateLimiter = createSlidingWindowRateLimiter();

export const Route = createFileRoute("/api/chat")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (!isSameOriginRequest(request)) {
          return new Response("تم رفض الطلب: غير مسموح بالطلبات عبر النطاقات.", {
            status: 403,
            headers: PLAIN,
          });
        }

        if (!isJsonContentType(request)) {
          return new Response("نوع المحتوى غير مدعوم: يجب إرسال application/json.", {
            status: 415,
            headers: PLAIN,
          });
        }

        const clientIp = extractClientIp(request);
        const limit = rateLimiter.check(clientIp);
        if (!limit.allowed) {
          return new Response("تم تجاوز حد الطلبات المسموح — حاول بعد قليل.", {
            status: 429,
            headers: {
              ...PLAIN,
              "retry-after": String(limit.retryAfterSec),
            },
          });
        }

        if (!isAuthorizedAccess(request, process.env.NABD_ACCESS_TOKEN)) {
          return new Response("غير مصرح: رمز الوصول مفقود أو غير صالح.", {
            status: 401,
            headers: { ...PLAIN, "www-authenticate": "Bearer" },
          });
        }

        const apiKey = process.env.UNOROUTER_API_KEY?.trim();
        if (!apiKey) {
          console.error("[chat] Missing upstream API key configuration");
          return new Response("تعذّر الاتصال بالنموذج: خدمة المحادثة غير مهيأة حالياً.", {
            status: 503,
            headers: PLAIN,
          });
        }

        const parsedBody = await readBoundedJson(request, MAX_BODY_BYTES);
        if (!parsedBody.ok) {
          const message =
            parsedBody.reason === "too_large"
              ? "حجم الطلب يتجاوز الحد المسموح."
              : "تعذّر قراءة الطلب: JSON غير صالح.";
          return new Response(message, { status: 400, headers: PLAIN });
        }

        const validated = ChatPayloadSchema.safeParse(parsedBody.data);
        if (!validated.success) {
          return new Response("بيانات الطلب غير صالحة أو تتجاوز الحدود المسموحة.", {
            status: 400,
            headers: PLAIN,
          });
        }

        const messages = buildUpstreamMessages(validated.data);
        const temperature = validated.data.temperature ?? 0.4;
        const preferred = MODEL_MAP[validated.data.model ?? ""] ?? MODEL_MAP.auto;
        const chain = [...new Set([preferred, ...FALLBACKS])];

        const totalDeadline = AbortSignal.timeout(TOTAL_TIMEOUT_MS);
        let lastStatus = 0;

        for (const model of chain) {
          if (request.signal.aborted) {
            return new Response("", { status: 499, headers: PLAIN });
          }
          if (totalDeadline.aborted) {
            break;
          }

          const attemptSignal = AbortSignal.any([
            request.signal,
            totalDeadline,
            AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
          ]);

          let upstream: Response;
          try {
            upstream = await fetch(UPSTREAM_URL, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${apiKey}`,
                accept: "text/event-stream",
              },
              body: JSON.stringify({
                model,
                messages,
                temperature,
                max_tokens: MAX_OUTPUT_TOKENS,
                stream: true,
              }),
              signal: attemptSignal,
            });
          } catch (err) {
            if (request.signal.aborted) {
              return new Response("", { status: 499, headers: PLAIN });
            }
            console.error("[chat] Upstream attempt failed", {
              model,
              timedOut: totalDeadline.aborted,
              error: err instanceof Error ? err.message : String(err),
            });
            continue;
          }

          if (upstream.ok && upstream.body) {
            return new Response(upstream.body, {
              status: 200,
              headers: {
                "content-type": "text/event-stream; charset=utf-8",
                "cache-control": "no-cache, no-transform",
                connection: "keep-alive",
              },
            });
          }

          lastStatus = upstream.status;
          try {
            await upstream.text();
          } catch {
            // Ignore body read error while handling upstream failure.
          }

          console.error("[chat] Upstream attempt returned error status", {
            model,
            status: upstream.status,
          });
        }

        console.error("[chat] Exhausted upstream fallback chain", {
          lastStatus,
          totalTimedOut: totalDeadline.aborted,
        });
        if (lastStatus === 401 || lastStatus === 403) {
          return new Response("تعذّر الاتصال بالنموذج: تعذّر التحقق مع مزوّد الخدمة.", {
            status: 502,
            headers: PLAIN,
          });
        }
        return new Response("تعذّر الاتصال بالنموذج حالياً — جرّب بعد قليل.", {
          status: 503,
          headers: PLAIN,
        });
      },
    },
  },
});
