import { z } from "zod";
import {
  NABD_SESSION_COOKIE,
  authorizeApiRequest,
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  createSignedSessionToken,
  getSessionStatus,
  matchAccessToken,
  parseAccessTokenConfig,
  readCookieValue,
  revokeSession,
  verifySignedSessionToken,
  type SessionRevocationStore,
} from "./auth.server.ts";
import { createToolRegistry, getPublicToolCatalog } from "./agent/tools.server.ts";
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

export async function handleToolsGet(
  request: Request,
  options?: {
    env?: NodeJS.ProcessEnv;
    revocationStore?: SessionRevocationStore;
  },
): Promise<Response> {
  const env = options?.env ?? process.env;
  const auth = await authorizeApiRequest(request, {
    env,
    revocationStore: options?.revocationStore,
  });
  if (!auth.ok) {
    return new Response(
      JSON.stringify({ ok: false, code: auth.code, error: auth.message }),
      {
        status: auth.status,
        headers:
          auth.status === 401
            ? { ...JSON_HEADERS, "www-authenticate": "Bearer" }
            : JSON_HEADERS,
      },
    );
  }
  return new Response(
    JSON.stringify({ tools: getPublicToolCatalog(createToolRegistry({ env })) }),
    {
      status: 200,
      headers: JSON_HEADERS,
    },
  );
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

  const tokenConfig = parseAccessTokenConfig(env);
  if (!tokenConfig.ok) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: env.NABD_ACCESS_TOKENS?.trim()
          ? "إعداد رموز الوصول متعدد المستخدمين (NABD_ACCESS_TOKENS) غير صالح على الخادم."
          : "رمز الوصول (NABD_ACCESS_TOKEN) غير مهيأ على الخادم.",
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

  const entry = matchAccessToken(tokenConfig, validated.data.token);
  if (!entry) {
    return new Response(JSON.stringify({ ok: false, error: "رمز الوصول غير صحيح." }), {
      status: 401,
      headers: JSON_HEADERS,
    });
  }

  const signedToken = createSignedSessionToken(tokenConfig.signingMaterial, {
    subjectId: entry.name,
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
  options?: { revocationStore?: SessionRevocationStore },
): Promise<Response> {
  if (!isSameOriginRequest(request, env)) {
    return new Response(JSON.stringify({ ok: false, error: "غير مسموح بالطلبات عبر النطاقات." }), {
      status: 403,
      headers: JSON_HEADERS,
    });
  }

  // NABD-503: a failed server-side revocation must NOT be reported as a clean
  // logout. The cookie is still cleared locally, but if the sid was not recorded
  // the cookie remains replayable until its TTL expires, so the caller needs to
  // know. `ok: false` + `revocation: "failed"` keeps the response shape stable
  // while making the partial failure visible and actionable.
  let revocation: "none" | "revoked" | "failed" = "none";
  let revocationError: string | undefined;

  const tokenConfig = parseAccessTokenConfig(env);
  if (tokenConfig.ok) {
    const cookieVal = readCookieValue(request.headers.get("cookie"), NABD_SESSION_COOKIE);
    if (cookieVal) {
      const payload = verifySignedSessionToken(cookieVal, tokenConfig.signingMaterial, {
        sessionSecret: env.NABD_SESSION_SECRET,
      });
      if (payload?.sid) {
        try {
          await revokeSession(payload.sid, payload.exp * 1000, {
            revocationStore: options?.revocationStore,
            env,
          });
          revocation = "revoked";
        } catch (err) {
          console.error("[session] failed to revoke session:", err);
          revocation = "failed";
          revocationError = "session_revocation_failed";
        }
      }
    }
  }

  return new Response(
    JSON.stringify({
      ok: revocation !== "failed",
      authenticated: false,
      revocation,
      ...(revocationError ? { error: revocationError } : {}),
    }),
    {
      status: 200,
      headers: {
        ...JSON_HEADERS,
        "set-cookie": buildClearSessionCookieHeader(request, env),
      },
    },
  );
}
