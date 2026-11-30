import { createFileRoute } from "@tanstack/react-router";

/**
 * POST /api/chat — الباكند الخاص بواجهة Nabd Agent.
 *
 * الواجهة ترسل حمولة خاصة بها (model/mode/tools/project/systemPrompt/messages)
 * لا تطابق صيغة OpenAI، فيترجم هذا المسار الطلب إلى استدعاء متوافق مع
 * OpenAI على UnoRouter ويعيد بث SSE كما هو إلى الواجهة.
 *
 * المفتاح لا يعيش في الكود أبدًا: يُقرأ من متغير البيئة UNOROUTER_API_KEY
 * (في Vercel: Project Settings → Environment Variables).
 * كل النماذج هنا مجانية (لاحقة :free) — بلا بطاقة وبلا شحن.
 * عند حد الطلبات (429) أو عطل مزود (5xx) ينتقل المسار تلقائيًا إلى
 * النموذج المجاني التالي في السلسلة.
 *
 * ملاحظة إصدار: في @tanstack/react-start ‏1.168 لا يوجد
 * createAPIFileRoute — مسارات الخادم تُبنى بـ createFileRoute مع
 * server.handlers (انظر node_modules/@tanstack/start-client-core/
 * skills/start-core/server-routes/SKILL.md).
 */

const UPSTREAM =
  process.env.UNOROUTER_BASE_URL?.replace(/\/$/, "") ||
  "https://api.unorouter.com/v1";
const UPSTREAM_URL = `${UPSTREAM}/chat/completions`;

/** مهلة محاولة واحدة قبل الانتقال إلى النموذج التالي (30 ثانية). */
const ATTEMPT_TIMEOUT_MS = 30_000;

/** معرّف نموذج الواجهة ← معرّف UnoRouter المجاني. */
const MODEL_MAP: Record<string, string> = {
  auto: "gemini-3-flash:free",
  anthropic: "claude-haiku-5-5:free",
  google: "gemini-3-flash:free",
  openai: "gpt-4o:free",
  openrouter: "gemini-3-flash:free",
  local: "gemini-3-flash:free",
};

/**
 * سلسلة التبديل عند أي فشل — بما فيه 401/403. ثبت حيًا 2026-11-30
 * أن بعض النماذج المجانية ترفض المفتاح نفسه (deepseek-v4.1-flash
 * وgpt-4o يرجّعان 401) بينما غيرها يقبله (gemini-3-flash وclaude-haiku-5-5
 * يبثّان بنجاح)، فالتبديل لا يتوقف عند خطأ المصادقة.
 */
const FALLBACKS = [
  "gemini-3-flash:free",
  "claude-haiku-5-5:free",
  "minimax-m3.1-flash:free",
  "glm-5.3-flash:free",
  "qwen3.8-max:free",
];

const PLAIN = { "content-type": "text/plain; charset=utf-8" };

const NO_KEY_AR =
  "تعذّر الاتصال بالنموذج: مسار /api/chat غير مهيأ بعد — أضف UNOROUTER_API_KEY كمتغير بيئة في Vercel ثم أعد النشر.";
const BAD_KEY_AR =
  "تعذّر الاتصال بالنموذج: مفتاح UnoRouter مرفوض — تحقق من UNOROUTER_API_KEY في Vercel.";
const FAILED_AR =
  "تعذّر الاتصال بالنموذج: كل النماذج المجانية مشغولة حاليًا — جرّب بعد دقيقة.";

interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface AppPayload {
  model?: unknown;
  systemPrompt?: unknown;
  temperature?: unknown;
  messages?: unknown;
  attachmentContext?: unknown;
}

function asMessages(value: unknown): ChatMessage[] {
  if (!Array.isArray(value)) return [];
  const out: ChatMessage[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const { role, content } = item as { role?: unknown; content?: unknown };
    if (typeof content !== "string" || !content) continue;
    if (role === "user" || role === "assistant" || role === "system") {
      out.push({ role, content });
    }
  }
  return out;
}

function asAttachmentContext(value: unknown): { name: string; content: string }[] {
  if (!Array.isArray(value)) return [];
  const out: { name: string; content: string }[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const { name, content } = item as { name?: unknown; content?: unknown };
    if (typeof name === "string" && typeof content === "string" && content) {
      out.push({ name, content });
    }
  }
  return out;
}

export const Route = createFileRoute("/api/chat")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const apiKey = process.env.UNOROUTER_API_KEY?.trim();
        if (!apiKey) {
          return new Response(NO_KEY_AR, { status: 200, headers: PLAIN });
        }

        let payload: AppPayload;
        try {
          payload = (await request.json()) as AppPayload;
        } catch {
          return new Response("تعذّر قراءة الطلب: JSON غير صالح.", {
            status: 400,
            headers: PLAIN,
          });
        }

        const history = asMessages(payload.messages).filter((m) => m.role !== "system");
        if (!history.some((m) => m.role === "user")) {
          return new Response("لا توجد رسالة مستخدم في الطلب.", {
            status: 400,
            headers: PLAIN,
          });
        }

        const systemParts: string[] = [];
        if (typeof payload.systemPrompt === "string" && payload.systemPrompt.trim()) {
          systemParts.push(payload.systemPrompt.trim());
        }
        const attachments = asAttachmentContext(payload.attachmentContext);
        if (attachments.length > 0) {
          systemParts.push(
            `سياق المرفقات:\n${attachments
              .map((a) => `--- ${a.name} ---\n${a.content}`)
              .join("\n")}`,
          );
        }

        const messages: ChatMessage[] = [
          ...(systemParts.length > 0
            ? [{ role: "system" as const, content: systemParts.join("\n\n") }]
            : []),
          ...history,
        ];

        const temperature =
          typeof payload.temperature === "number" && Number.isFinite(payload.temperature)
            ? Math.min(2, Math.max(0, payload.temperature))
            : 0.4;

        const preferred =
          MODEL_MAP[typeof payload.model === "string" ? payload.model : ""] ??
          MODEL_MAP.auto;
        const chain = [...new Set([preferred, ...FALLBACKS])];

        let lastStatus = 0;
        for (const model of chain) {
          // مهلة مستقلة لكل محاولة + إلغاء العميل: انتهاء المهلة يعامل
          // كفشل محاولة (ننتقل للنموذج التالي)، أما إلغاء العميل فيوقف كل شيء.
          const attemptSignal = AbortSignal.any([
            request.signal,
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
              body: JSON.stringify({ model, messages, temperature, stream: true }),
              signal: attemptSignal,
            });
          } catch {
            if (request.signal.aborted) {
              return new Response("", { status: 499, headers: PLAIN });
            }
            // مهلة أو عطل شبكة: جرّب النموذج التالي.
            continue;
          }

          if (upstream.ok && upstream.body) {
            // تمرير بث SSE كما هو — الواجهة تفكّ إطارات OpenAI بنفسها.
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
          // لا نرجع فورًا عند 401/403: بعض النماذج المجانية ترفض المفتاح
          // بينما غيرها يقبله (ثبت حيًا 2026-11-30 أن deepseek-v4.1-flash
          // وgpt-4o يرجّعان 401 بينما gemini-3-flash وclaude-haiku-5-5
          // يبثّان بنجاح)، فنجرّب النموذج التالي في السلسلة.
          console.warn("[api/chat] upstream", upstream.status, "model", model);
          try {
            await upstream.text();
          } catch {
            // تجاهل — سننتقل إلى النموذج التالي.
          }
        }

        if (lastStatus === 401 || lastStatus === 403) {
          return new Response(BAD_KEY_AR, { status: 200, headers: PLAIN });
        }
        return new Response(`${FAILED_AR} (آخر حالة HTTP: ${lastStatus})`, {
          status: 200,
          headers: PLAIN,
        });
      },
    },
  },
});
