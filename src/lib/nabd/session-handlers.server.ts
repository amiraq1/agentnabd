import { z } from "zod";
import {
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  constantTimeTokenMatch,
  createSignedSessionToken,
  getSessionStatus,
} from "./auth.server.ts";
import {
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

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

const LoginBodySchema = z.object({
  token: z.string().trim().min(1).max(512),
});

export async function handleSessionGet(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  const status = await getSessionStatus(request, { env });
  return new Response(JSON.stringify(status), {
    status: 200,
    headers: JSON_HEADERS,
  });
}

export async function handleSessionPost(
  request: Request,
  options?: {
    env?: NodeJS.ProcessEnv;
    limiter?: RateLimiter | OperationRateLimiter;
  },
): Promise<Response> {
  const env = options?.env ?? process.env;

  if (!isSameOriginRequest(request, env)) {
    return new Response(JSON.stringify({ ok: false, error: "غير مسموح بالطلبات عبر النطاقات." }), {
      status: 403,
      headers: JSON_HEADERS,
    });
  }

  if (!isJsonContentType(request)) {
    return new Response(JSON.stringify({ ok: false, error: "يجب إرسال application/json." }), {
      status: 415,
      headers: JSON_HEADERS,
    });
  }

  const configuredToken = env.NABD_ACCESS_TOKEN?.trim();
  if (!configuredToken) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: "رمز الوصول (NABD_ACCESS_TOKEN) غير مهيأ على الخادم.",
      }),
      { status: 503, headers: JSON_HEADERS },
    );
  }

  // لا هوية بعد لتسجيل الدخول؛ يُفصل المفتاح بالـ IP الموثوق فقط.
  const clientIp = extractClientIp(request, env);
  const limit = await checkEndpointRateLimit({
    operation: "login",
    subjectId: "",
    clientIp,
    env,
    rateLimiter: options?.limiter,
    defaultLimiter: defaultOperationRateLimiter,
  });
  if (!limit.allowed) {
    return new Response(
      JSON.stringify({ ok: false, error: "تم تجاوز محاولات تسجيل الدخول — حاول بعد قليل." }),
      {
        status: limit.serviceUnavailable ? 503 : 429,
        headers: {
          ...JSON_HEADERS,
          "retry-after": String(limit.retryAfterSec),
        },
      },
    );
  }

  const parsed = await readBoundedJson(request, 4096);
  if (!parsed.ok) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: parsed.reason === "too_large" ? "حجم الطلب يتجاوز الحد." : "JSON غير صالح.",
      }),
      { status: parsed.reason === "too_large" ? 413 : 400, headers: JSON_HEADERS },
    );
  }

  const validated = LoginBodySchema.safeParse(parsed.data);
  if (!validated.success) {
    return new Response(JSON.stringify({ ok: false, error: "يرجى إدخال رمز وصول صالح." }), {
      status: 400,
      headers: JSON_HEADERS,
    });
  }

  if (!constantTimeTokenMatch(configuredToken, validated.data.token)) {
    return new Response(JSON.stringify({ ok: false, error: "رمز الوصول غير صحيح." }), {
      status: 401,
      headers: JSON_HEADERS,
    });
  }

  const signedToken = createSignedSessionToken(configuredToken, {
    subjectId: "nabd-user",
    sessionSecret: env.NABD_SESSION_SECRET,
  });
  const setCookie = buildSessionCookieHeader(signedToken, request, { env });

  return new Response(
    JSON.stringify({
      ok: true,
      authenticated: true,
      mode: "token",
    }),
    {
      status: 200,
      headers: {
        ...JSON_HEADERS,
        "set-cookie": setCookie,
      },
    },
  );
}

export async function handleSessionDelete(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  if (!isSameOriginRequest(request, env)) {
    return new Response(JSON.stringify({ ok: false, error: "غير مسموح بالطلبات عبر النطاقات." }), {
      status: 403,
      headers: JSON_HEADERS,
    });
  }

  return new Response(JSON.stringify({ ok: true, authenticated: false }), {
    status: 200,
    headers: {
      ...JSON_HEADERS,
      "set-cookie": buildClearSessionCookieHeader(request, env),
    },
  });
}
