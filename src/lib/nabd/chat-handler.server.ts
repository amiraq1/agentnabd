import {
  ChatPayloadSchema,
  MAX_BODY_BYTES,
  authorizeApiRequest,
  buildUpstreamMessages,
  extractClientIp,
  isJsonContentType,
  isSameOriginRequest,
  readBoundedJson,
  type RateLimiter,
} from "./chat.server.ts";
import {
  checkEndpointRateLimit,
  defaultOperationRateLimiter,
  type OperationRateLimiter,
} from "./ratelimit.server.ts";
import {
  CLOUD_FALLBACKS,
  CLOUD_MODEL_MAP,
  resolveAgentModelCapability,
  resolveProviderUpstreamTargets,
} from "./providers.server.ts";
import {
  openUpstreamWithFallback,
  type UpstreamTimeouts,
} from "./upstream.server.ts";
import { runAgentLoopStream, type AgentEngineDeps } from "./agent/engine.server.ts";
import type { Policy } from "./catalog.ts";

export { CLOUD_FALLBACKS, CLOUD_MODEL_MAP };

const PLAIN = { "content-type": "text/plain; charset=utf-8" };

export interface ChatHandlerDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  rateLimiter?: RateLimiter | OperationRateLimiter;
  timeouts?: UpstreamTimeouts;
  agentDeps?: AgentEngineDeps;
}

export async function handleChatPost(
  request: Request,
  deps: ChatHandlerDeps = {},
): Promise<Response> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;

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

  // NABD-006 / Phase 3: الحصة مرتبطة بالهوية المصادق عليها + IP موثوق + العملية،
  // مع سقوط احتياطي محكوم لـ chat عند تعذّر Upstash.
  const clientIp = extractClientIp(request, env);
  const limit = await checkEndpointRateLimit({
    operation: "chat",
    subjectId: auth.subjectId,
    clientIp,
    env,
    rateLimiter: deps.rateLimiter,
    defaultLimiter: defaultOperationRateLimiter,
  });
  if (!limit.allowed) {
    if (limit.serviceUnavailable) {
      return new Response(limit.reason ?? "خدمة تحديد المعدل غير متاحة مؤقتاً.", {
        status: 503,
        headers: PLAIN,
      });
    }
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

  // NABD-001: مسار الوكيل الحقيقي على الخادم (فشل مغلق إذا كان النموذج/المسار لا يدعم الأدوات)
  if (validated.data.mode === "agent") {
    const toolPolicies: Record<string, Policy> = { ...(validated.data.toolPolicies ?? {}) };
    if (validated.data.tools && !validated.data.toolPolicies) {
      for (const id of validated.data.tools) {
        if (id === "terminal" || id === "github" || id === "mcp" || id.startsWith("mcp.")) {
          toolPolicies[id] = "ask";
        } else {
          toolPolicies[id] = "auto";
        }
      }
    }
    // رابط Parallel MCP يصل من إعدادات وضع الوكيل فقط؛ أما FIRECRAWL_API_KEY
    // فيُقرأ حصرياً من متغيرات بيئة الخادم ولا يُقبل من المتصفح.
    const parallelMcpUrl = validated.data.parallelMcpUrl?.trim();
    const agentDeps = {
      env,
      fetchImpl,
      timeouts: deps.timeouts,
      ...deps.agentDeps,
    };
    const effectiveEnv = parallelMcpUrl
      ? {
          ...(agentDeps.env ?? env),
          PARALLEL_MCP_URL: parallelMcpUrl,
        }
      : (agentDeps.env ?? env);
    agentDeps.env = effectiveEnv;

    const capability = resolveAgentModelCapability(requestedModelId, effectiveEnv);
    if (!capability.ok) {
      return new Response(capability.message, {
        status: capability.status,
        headers: PLAIN,
      });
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

  // وضع المحادثة: يعزل النموذج المحلي والمزوّدات المباشرة وUnoRouter كلٌّ في مساره الصريح دون خلط.
  const chatTargets = resolveProviderUpstreamTargets({
    requestedModelId,
    mode: "chat",
    messages,
    temperature,
    env,
  });

  if (!chatTargets.ok) {
    if (requestedModelId === "local") {
      console.error("[chat/local] LOCAL_LLM_BASE_URL not configured or invalid");
    } else {
      console.error("[chat] Missing or invalid upstream configuration");
    }
    return new Response(chatTargets.message, {
      status: chatTargets.status,
      headers: PLAIN,
    });
  }

  const upstreamResult = await openUpstreamWithFallback({
    targets: chatTargets.targets,
    allowFallback: chatTargets.allowFallback,
    clientSignal: request.signal,
    fetchImpl,
    timeouts: deps.timeouts,
  });

  if (!upstreamResult.ok) {
    return new Response(upstreamResult.message, {
      status: upstreamResult.status,
      headers: PLAIN,
    });
  }

  return upstreamResult.response;
}
