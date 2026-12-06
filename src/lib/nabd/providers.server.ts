import {
  DEFAULT_OPENAI_MODEL,
  DEFAULT_OPENROUTER_MODEL,
  MODELS,
  isModelKnown,
  modelById,
  type ModelInfo,
  type ModelToolSupport,
} from "./catalog.ts";
import { MAX_OUTPUT_TOKENS } from "./limits.ts";
import type { UpstreamAttemptTarget } from "./upstream.server.ts";

export const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_UNOROUTER_BASE_URL = "https://api.unorouter.com/v1";

/** خريطة النماذج السحابية (UnoRouter — دردشة فقط، ولا تضم "local" أو المسارات المباشرة). */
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

export const SECRET_ENV_KEYS = [
  "UNOROUTER_API_KEY",
  "OPENROUTER_API_KEY",
  "OPENAI_API_KEY",
  "LOCAL_LLM_API_KEY",
  "TAVILY_API_KEY",
  "FIRECRAWL_API_KEY",
  "GITHUB_TOKEN",
  "UPSTASH_REDIS_REST_TOKEN",
  "KV_REST_API_TOKEN",
  "NABD_ACCESS_TOKEN",
  "NABD_SESSION_SECRET",
  "NABD_APPROVAL_SECRET",
  "GROK_PREVIEW_CLIENT_SECRET",
  "BETTER_AUTH_SECRET",
  "DATABASE_URL",
] as const;

export interface LocalLlmConfig {
  configured: boolean;
  baseUrl: string | null;
  model: string;
  apiKey: string | null;
  error?: string;
}

export type DirectProviderId = "openrouter" | "openai";

export interface DirectProviderConfig {
  provider: DirectProviderId;
  configured: boolean;
  apiKey: string | null;
  baseUrl: string | null;
  model: string;
  modelOverridden: boolean;
  toolSupport: ModelToolSupport;
  fallbackModels: string[];
  error?: string;
}

export interface PublicProviderCapabilities {
  unorouter: boolean;
  openrouter: boolean;
  openai: boolean;
  local: boolean;
  openrouterTools: ModelToolSupport;
  openaiTools: ModelToolSupport;
  localTools: ModelToolSupport;
}

/**
 * قراءة متغيرات القدرة المنطقية (`true`/`false`) مع فشل مغلق لأي قيمة غير صالحة.
 */
export function parseOptionalBoolEnv(raw?: string): boolean | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === "true" || trimmed === "1" || trimmed === "yes") return true;
  // أي قيمة غير معرّفة (بما فيها false/0/no أو خطأ إملائي) تُعامل محافظاً كـ false.
  return false;
}

function normalizeCloudBaseUrl(
  raw: string | undefined,
  fallback: string,
  envVarName: string,
): { ok: true; baseUrl: string } | { ok: false; error: string } {
  const trimmed = raw?.trim();
  if (!trimmed) return { ok: true, baseUrl: fallback };
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") {
      return {
        ok: false,
        error: `إعداد ${envVarName} غير صالح: يتطلب بروتوكول https:// فقط.`,
      };
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return { ok: true, baseUrl: `${parsed.origin}${cleanPath}` };
  } catch {
    return {
      ok: false,
      error: `إعداد ${envVarName} غير صالح كعنوان URL.`,
    };
  }
}

/**
 * قراءة وتوثيق إعداد النموذج المحلي ديناميكياً من متغيرات البيئة (NABD-002).
 * يقبل http و https فقط ويرفض أي بروتوكول آخر.
 */
export function resolveLocalLlmConfig(env: NodeJS.ProcessEnv = process.env): LocalLlmConfig {
  const rawUrl = env.LOCAL_LLM_BASE_URL?.trim();
  const model = env.LOCAL_LLM_MODEL?.trim() || "llama3";
  const apiKey = env.LOCAL_LLM_API_KEY?.trim() || null;

  if (!rawUrl) {
    return {
      configured: false,
      baseUrl: null,
      model,
      apiKey,
      error: "النموذج المحلي غير مهيأ — عيّن LOCAL_LLM_BASE_URL في متغيرات البيئة.",
    };
  }

  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return {
        configured: false,
        baseUrl: null,
        model,
        apiKey,
        error: "إعداد LOCAL_LLM_BASE_URL غير صالح: يجب أن يستخدم http أو https.",
      };
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return {
      configured: true,
      baseUrl: `${parsed.origin}${cleanPath}`,
      model,
      apiKey,
    };
  } catch {
    return {
      configured: false,
      baseUrl: null,
      model,
      apiKey,
      error: "إعداد LOCAL_LLM_BASE_URL غير صالح كعنوان URL.",
    };
  }
}

/**
 * قراءة قدرة الأدوات للنموذج المحلي بشكل محافظ: لا يفترض الدعم الشامل تلقائياً.
 */
export function resolveLocalToolCapability(env: NodeJS.ProcessEnv = process.env): ModelToolSupport {
  const explicit = parseOptionalBoolEnv(env.LOCAL_LLM_SUPPORTS_TOOLS);
  if (explicit === false) return "chat_only";
  if (explicit === true) return "supported";
  return "conditional";
}

/**
 * قراءة إعداد المزوّد المباشر (OpenRouter / OpenAI) دون أي خلط مع UnoRouter أو المحلي.
 */
export function resolveDirectProviderConfig(
  provider: DirectProviderId,
  env: NodeJS.ProcessEnv = process.env,
): DirectProviderConfig {
  const isOpenRouter = provider === "openrouter";
  const keyName = isOpenRouter ? "OPENROUTER_API_KEY" : "OPENAI_API_KEY";
  const modelName = isOpenRouter ? "OPENROUTER_MODEL" : "OPENAI_MODEL";
  const baseUrlName = isOpenRouter ? "OPENROUTER_BASE_URL" : "OPENAI_BASE_URL";
  const flagName = isOpenRouter ? "OPENROUTER_SUPPORTS_TOOLS" : "OPENAI_SUPPORTS_TOOLS";
  const defaultModel = isOpenRouter ? DEFAULT_OPENROUTER_MODEL : DEFAULT_OPENAI_MODEL;
  const defaultBaseUrl = isOpenRouter ? DEFAULT_OPENROUTER_BASE_URL : DEFAULT_OPENAI_BASE_URL;
  const providerLabel = isOpenRouter ? "OpenRouter المباشر" : "OpenAI المباشر";

  const apiKey = env[keyName]?.trim() || null;
  const rawModel = env[modelName]?.trim();
  const model = rawModel || defaultModel;
  const modelOverridden = Boolean(rawModel) && model !== defaultModel;
  const explicitFlag = parseOptionalBoolEnv(env[flagName]);

  let toolSupport: ModelToolSupport = "supported";
  if (explicitFlag === false) {
    toolSupport = "chat_only";
  } else if (explicitFlag === true) {
    toolSupport = "supported";
  } else if (modelOverridden) {
    // تعديل اسم النموذج يدوياً لا يضمن دعم الأدوات لمجرد توافق الواجهة؛ يُوسم كمشروط.
    toolSupport = "conditional";
  }

  const baseCheck = normalizeCloudBaseUrl(env[baseUrlName], defaultBaseUrl, baseUrlName);
  if (!baseCheck.ok) {
    return {
      provider,
      configured: false,
      apiKey,
      baseUrl: null,
      model,
      modelOverridden,
      toolSupport,
      fallbackModels: [],
      error: baseCheck.error,
    };
  }

  const fallbackModels = isOpenRouter
    ? (env.OPENROUTER_FALLBACK_MODELS ?? "")
        .split(",")
        .map((m) => m.trim())
        .filter((m) => m.length > 0 && m !== model)
    : [];

  if (!apiKey) {
    return {
      provider,
      configured: false,
      apiKey: null,
      baseUrl: baseCheck.baseUrl,
      model,
      modelOverridden,
      toolSupport,
      fallbackModels,
      error: `مزوّد ${providerLabel} غير مهيأ — أضف ${keyName} في متغيرات البيئة.`,
    };
  }

  return {
    provider,
    configured: true,
    apiKey,
    baseUrl: baseCheck.baseUrl,
    model,
    modelOverridden,
    toolSupport,
    fallbackModels,
  };
}

export function getPublicProviderCapabilities(
  env: NodeJS.ProcessEnv = process.env,
): PublicProviderCapabilities {
  const openrouter = resolveDirectProviderConfig("openrouter", env);
  const openai = resolveDirectProviderConfig("openai", env);
  const local = resolveLocalLlmConfig(env);
  return {
    unorouter: Boolean(env.UNOROUTER_API_KEY?.trim()),
    openrouter: openrouter.configured,
    openai: openai.configured,
    local: local.configured,
    openrouterTools: openrouter.toolSupport,
    openaiTools: openai.toolSupport,
    localTools: resolveLocalToolCapability(env),
  };
}

export type AgentCapabilityCheckResult =
  | {
      ok: true;
      model: ModelInfo;
      toolSupport: ModelToolSupport;
    }
  | {
      ok: false;
      status: 400 | 503;
      code: "unsupported_model_tools" | "provider_not_configured" | "unknown_model";
      message: string;
    };

/**
 * فحص مغلق الفشل لقدرة النموذج/المسار في وضع الوكيل قبل بدء البث أو استدعاء المزوّد.
 */
export function resolveAgentModelCapability(
  requestedModelId: string,
  env: NodeJS.ProcessEnv = process.env,
): AgentCapabilityCheckResult {
  if (!isModelKnown(requestedModelId)) {
    return {
      ok: false,
      status: 400,
      code: "unknown_model",
      message: `النموذج المطلوب (${requestedModelId}) غير معروف. اختر نموذجاً مدعوماً من القائمة.`,
    };
  }

  const info = modelById(requestedModelId);

  if (info.provider === "unorouter") {
    return {
      ok: false,
      status: 400,
      code: "unsupported_model_tools",
      message: `النموذج المحدد (${info.name}) عبر UnoRouter مخصص للمحادثة فقط ولا يمرّر أدوات نبض. اختر OpenRouter المباشر أو OpenAI المباشر (أو نموذجاً محلياً مهيأً)، أو بدّل إلى وضع المحادثة.`,
    };
  }

  if (info.provider === "local") {
    const localToolCap = resolveLocalToolCapability(env);
    if (localToolCap === "chat_only") {
      return {
        ok: false,
        status: 400,
        code: "unsupported_model_tools",
        message:
          "تم تعطيل استدعاء الأدوات للنموذج المحلي عبر LOCAL_LLM_SUPPORTS_TOOLS=false. عيّن القيمة إلى true إذا كان خادمك يدعم الأدوات، أو بدّل إلى وضع المحادثة.",
      };
    }
    const localCfg = resolveLocalLlmConfig(env);
    if (!localCfg.configured || !localCfg.baseUrl) {
      return {
        ok: false,
        status: 503,
        code: "provider_not_configured",
        message: localCfg.error ?? "النموذج المحلي غير مهيأ — لن تُرسل البيانات للسحابة.",
      };
    }
    return { ok: true, model: info, toolSupport: localToolCap };
  }

  if (info.provider === "openrouter" || info.provider === "openai") {
    const cfg = resolveDirectProviderConfig(info.provider, env);
    if (cfg.toolSupport === "chat_only") {
      const flagVar =
        info.provider === "openrouter" ? "OPENROUTER_SUPPORTS_TOOLS" : "OPENAI_SUPPORTS_TOOLS";
      return {
        ok: false,
        status: 400,
        code: "unsupported_model_tools",
        message: `تم تعطيل استدعاء الأدوات لمزوّد ${info.name} عبر ${flagVar}=false. فعّله أو استخدم وضع المحادثة.`,
      };
    }
    if (!cfg.configured || !cfg.baseUrl || !cfg.apiKey) {
      return {
        ok: false,
        status: 503,
        code: "provider_not_configured",
        message: cfg.error ?? `مزوّد ${info.name} غير مهيأ حالياً.`,
      };
    }
    return { ok: true, model: info, toolSupport: cfg.toolSupport };
  }

  return {
    ok: false,
    status: 400,
    code: "unsupported_model_tools",
    message: `النموذج (${info.name}) لا يدعم وضع الوكيل حالياً.`,
  };
}

export function resolveProviderUpstreamTargets(input: {
  requestedModelId: string;
  mode: "chat" | "agent";
  messages: unknown[];
  temperature: number;
  tools?: unknown[];
  env: NodeJS.ProcessEnv;
}):
  | { ok: true; allowFallback: boolean; targets: UpstreamAttemptTarget[] }
  | { ok: false; status: number; code: string; message: string } {
  const { requestedModelId, mode, messages, temperature, tools = [], env } = input;

  if (mode === "agent") {
    const cap = resolveAgentModelCapability(requestedModelId, env);
    if (!cap.ok) {
      return { ok: false, status: cap.status, code: cap.code, message: cap.message };
    }
  }

  const info = modelById(requestedModelId);
  const withTools = mode === "agent" && tools.length > 0 ? { tools, tool_choice: "auto" } : {};

  if (info.provider === "local") {
    const localCfg = resolveLocalLlmConfig(env);
    if (!localCfg.configured || !localCfg.baseUrl) {
      return {
        ok: false,
        status: 503,
        code: "provider_not_configured",
        message: localCfg.error ?? "النموذج المحلي غير مهيأ — لن تُرسل البيانات إلى أي مزوّد سحابي.",
      };
    }
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "text/event-stream",
    };
    if (localCfg.apiKey) headers.authorization = `Bearer ${localCfg.apiKey}`;
    return {
      ok: true,
      allowFallback: false,
      targets: [
        {
          url: `${localCfg.baseUrl}/chat/completions`,
          provider: "local",
          model: localCfg.model,
          requestedModel: "local",
          headers,
          body: {
            model: localCfg.model,
            messages,
            temperature,
            max_tokens: MAX_OUTPUT_TOKENS,
            stream: true,
            ...withTools,
          },
        },
      ],
    };
  }

  if (info.provider === "openrouter" || info.provider === "openai") {
    const cfg = resolveDirectProviderConfig(info.provider, env);
    if (!cfg.configured || !cfg.baseUrl || !cfg.apiKey) {
      return {
        ok: false,
        status: 503,
        code: "provider_not_configured",
        message: cfg.error ?? `مزوّد ${info.name} غير مهيأ حالياً.`,
      };
    }
    const chain = [cfg.model, ...cfg.fallbackModels];
    return {
      ok: true,
      allowFallback: chain.length > 1,
      targets: chain.map((model) => ({
        url: `${cfg.baseUrl}/chat/completions`,
        provider: cfg.provider,
        model,
        requestedModel: info.id,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${cfg.apiKey}`,
          accept: "text/event-stream",
        },
        body: {
          model,
          messages,
          temperature,
          max_tokens: MAX_OUTPUT_TOKENS,
          stream: true,
          ...withTools,
        },
      })),
    };
  }

  // المسار السحابي (UnoRouter — مسموح في وضع المحادثة فقط)
  const apiKey = env.UNOROUTER_API_KEY?.trim();
  if (!apiKey) {
    return {
      ok: false,
      status: 503,
      code: "provider_not_configured",
      message: "تعذّر الاتصال بالنموذج السحابي: خدمة المحادثة غير مهيأة حالياً.",
    };
  }
  const baseCheck = normalizeCloudBaseUrl(
    env.UNOROUTER_BASE_URL,
    DEFAULT_UNOROUTER_BASE_URL,
    "UNOROUTER_BASE_URL",
  );
  if (!baseCheck.ok) {
    return {
      ok: false,
      status: 503,
      code: "provider_not_configured",
      message: baseCheck.error,
    };
  }
  const preferred = CLOUD_MODEL_MAP[info.id] ?? CLOUD_MODEL_MAP.auto!;
  const chain = [...new Set([preferred, ...CLOUD_FALLBACKS])];
  return {
    ok: true,
    allowFallback: true,
    targets: chain.map((model) => ({
      url: `${baseCheck.baseUrl}/chat/completions`,
      provider: "unorouter",
      model,
      requestedModel: info.id,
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
    })),
  };
}

export function isModelSupportedInCatalog(modelId: string): boolean {
  return MODELS.some((m) => m.id === modelId);
}
