import {
  ChatPayloadSchema,
  MAX_BODY_BYTES,
  MAX_OUTPUT_TOKENS,
  authorizeApiRequest,
  buildRateLimitKey,
  buildUpstreamMessages,
  createSlidingWindowRateLimiter,
  extractClientIp,
  isJsonContentType,
  isSameOriginRequest,
  readBoundedJson,
  resolveLocalLlmConfig,
  type RateLimiter,
} from "./chat.server.ts";
import {
  openUpstreamWithFallback,
  type UpstreamAttemptTarget,
  type UpstreamTimeouts,
} from "./upstream.server.ts";
import { runAgentLoopStream, type AgentEngineDeps } from "./agent/engine.server.ts";
import type { Policy } from "./catalog.ts";

/** خريطة النماذج السحابية — لا تضم "local" عمداً لمنع أي توجيه سحابي أو fallback صامت. */
export const CLOUD_MODEL_MAP: Record<string, string> = {
  auto: "gemini-3-flash:free",
  anthropic: "claude-haiku-5-5:free",
  google: "gemini-3-flash:free",
  openai: "gpt-4o:free",
  openrouter: "gemini-3-flash:free",
};

export const CLOUD_FALLBACKS = [
  "gemini-3-flash:free",
  "claude-haiku-5-5:free",
  "minimax-m3.1-flash:free",
  "glm-5.3-flash:free",
  "qwen3.8-max:free",
];

const PLAIN = { "content-type": "text/plain; charset=utf-8" };

const defaultRateLimiter = createSlidingWindowRateLimiter();

export interface ChatHandlerDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  rateLimiter?: RateLimiter;
  timeouts?: UpstreamTimeouts;
  agentDeps?: AgentEngineDeps;
}

export async function handleChatPost(
  request: Request,
  deps: ChatHandlerDeps = {},
): Promise<Response> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const rateLimiter = deps.rateLimiter ?? defaultRateLimiter;

  if (!isSameOriginRequest(request, env)) {
    return new Response("تم رفض الطلب: غير مسموح بالطلبات عبر النطاقات أو دون Origin صالح.", {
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

  // NABD-005: المصادقة الإلزامية قبل استهلاك حصة Rate Limit أو قراءة الجسم.
  const auth = await authorizeApiRequest(request, { env });
  if (!auth.ok) {
    return new Response(auth.message, {
      status: auth.status,
      headers:
        auth.status === 401
          ? { ...PLAIN, "www-authenticate": "Bearer" }
          : PLAIN,
    });
  }

  // NABD-006 / H2: الحصة مرتبطة بالهوية المصادق عليها + IP موثوق، وبمفتاح
  // صريح لا يتداخل مع حصص نقطة أخرى أو هوية أخرى أو IP غير موثوق.
  const clientIp = extractClientIp(request, env);
  const limit = rateLimiter.check(buildRateLimitKey("chat", auth.subjectId, clientIp));
  if (!limit.allowed) {
    return new Response("تم تجاوز حد الطلبات المسموح — حاول بعد قليل.", {
      status: 429,
      headers: {
        ...PLAIN,
        "retry-after": String(limit.retryAfterSec),
      },
    });
  }

  const parsedBody = await readBoundedJson(request, MAX_BODY_BYTES);
  if (!parsedBody.ok) {
    const isTooLarge = parsedBody.reason === "too_large";
    const message = isTooLarge
      ? `حجم الطلب يتجاوز الحد الأقصى المسموح (${Math.round(MAX_BODY_BYTES / 1024)} كيلوبايت UTF-8).`
      : "تعذّر قراءة الطلب: JSON غير صالح.";
    return new Response(message, { status: isTooLarge ? 413 : 400, headers: PLAIN });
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
  const requestedModelId = validated.data.model || "auto";
  const isLocal = requestedModelId === "local";

  // NABD-001: مسار الوكيل الحقيقي على الخادم
  if (validated.data.mode === "agent") {
    const toolPolicies: Record<string, Policy> = { ...(validated.data.toolPolicies ?? {}) };
    if (validated.data.tools && !validated.data.toolPolicies) {
      for (const id of validated.data.tools) {
        toolPolicies[id] = "auto";
      }
    }
    // مفتاح Firecrawl ورابط Parallel MCP يصلان مع الطلب فقط (من إعدادات المتصفح)
    // ولا يُحفظان على الخادم؛ يُمرَّران لسياق الأدوات عبر env لهذا الطلب حصراً،
    // فوق أي قيمة في البيئة.
    const firecrawlKey = validated.data.firecrawlApiKey?.trim();
    const parallelMcpUrl = validated.data.parallelMcpUrl?.trim();
    const agentDeps = {
      env,
      fetchImpl,
      timeouts: deps.timeouts,
      ...deps.agentDeps,
    };
    if (firecrawlKey || parallelMcpUrl) {
      agentDeps.env = {
        ...(agentDeps.env ?? env),
        ...(firecrawlKey ? { FIRECRAWL_API_KEY: firecrawlKey } : {}),
        ...(parallelMcpUrl ? { PARALLEL_MCP_URL: parallelMcpUrl } : {}),
      };
    }
    return runAgentLoopStream({
      subjectId: auth.subjectId,
      requestedModelId,
      temperature,
      toolPolicies,
      attachments: validated.data.attachmentContext ?? [],
      initialMessages: messages,
      clientSignal: request.signal,
      deps: agentDeps,
    });
  }

  // NABD-002: عزل النموذج المحلي بالكامل — يفحص LOCAL_LLM_BASE_URL قبل فحص مفاتيح السحابة،
  // ولا يمر عبر UnoRouter أو FALLBACKS تحت أي ظرف.
  if (isLocal) {
    const localCfg = resolveLocalLlmConfig(env);
    if (!localCfg.configured || !localCfg.baseUrl) {
      console.error("[chat/local] LOCAL_LLM_BASE_URL not configured or invalid");
      return new Response(
        localCfg.error ?? "النموذج المحلي غير مهيأ — لن تُرسل البيانات إلى أي مزوّد سحابي.",
        { status: 503, headers: PLAIN },
      );
    }

    const localHeaders: Record<string, string> = {
      "content-type": "application/json",
      accept: "text/event-stream",
    };
    if (localCfg.apiKey) {
      localHeaders.authorization = `Bearer ${localCfg.apiKey}`;
    }

    const localTarget: UpstreamAttemptTarget = {
      url: `${localCfg.baseUrl}/chat/completions`,
      provider: "local",
      model: localCfg.model,
      requestedModel: "local",
      headers: localHeaders,
      body: {
        model: localCfg.model,
        messages,
        temperature,
        max_tokens: MAX_OUTPUT_TOKENS,
        stream: true,
      },
    };

    const localResult = await openUpstreamWithFallback({
      targets: [localTarget],
      allowFallback: false,
      clientSignal: request.signal,
      fetchImpl,
      timeouts: deps.timeouts,
    });

    if (!localResult.ok) {
      return new Response(localResult.message, {
        status: localResult.status,
        headers: PLAIN,
      });
    }
    return localResult.response;
  }

  // المسار السحابي (UnoRouter)
  const apiKey = env.UNOROUTER_API_KEY?.trim();
  if (!apiKey) {
    console.error("[chat] Missing upstream API key configuration");
    return new Response("تعذّر الاتصال بالنموذج السحابي: خدمة المحادثة غير مهيأة حالياً.", {
      status: 503,
      headers: PLAIN,
    });
  }

  const upstreamBase =
    env.UNOROUTER_BASE_URL?.replace(/\/$/, "") || "https://api.unorouter.com/v1";
  const upstreamUrl = `${upstreamBase}/chat/completions`;
  const preferred = CLOUD_MODEL_MAP[requestedModelId] ?? CLOUD_MODEL_MAP.auto!;
  const chain = [...new Set([preferred, ...CLOUD_FALLBACKS])];

  const targets: UpstreamAttemptTarget[] = chain.map((model) => ({
    url: upstreamUrl,
    provider: "unorouter",
    model,
    requestedModel: requestedModelId,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
      accept: "text/event-stream",
    },
    body: {
      model,
      messages,
      temperature,
      max_tokens: MAX_OUTPUT_TOKENS,
      stream: true,
    },
  }));

  const cloudResult = await openUpstreamWithFallback({
    targets,
    allowFallback: true,
    clientSignal: request.signal,
    fetchImpl,
    timeouts: deps.timeouts,
  });

  if (!cloudResult.ok) {
    return new Response(cloudResult.message, {
      status: cloudResult.status,
      headers: PLAIN,
    });
  }

  return cloudResult.response;
}
