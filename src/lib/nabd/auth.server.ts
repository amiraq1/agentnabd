import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  getPublicProviderCapabilities,
  type PublicProviderCapabilities,
} from "./providers.server.ts";

export const NABD_SESSION_COOKIE = "nabd_session";
export const SESSION_TTL_SECONDS = 12 * 60 * 60;

/** يُسجَّل التحذير مرة واحدة لكل عملية بدل كل طلب غير مصادق. */
let hasLoggedMissingAuthConfig = false;

export type AuthMode = "token" | "better-auth" | "dev-open" | "unconfigured";

export type AuthResolution =
  | {
      ok: true;
      subjectId: string;
      mode: Exclude<AuthMode, "unconfigured">;
      method: "session_cookie" | "bearer" | "better_auth" | "dev_open";
    }
  | {
      ok: false;
      status: 401 | 503;
      mode: AuthMode;
      code: "unauthorized" | "auth_not_configured";
      message: string;
    };

export interface SessionStatus {
  authenticated: boolean;
  authRequired: boolean;
  authConfigured: boolean;
  mode: AuthMode;
  subject: string | null;
  providers?: PublicProviderCapabilities;
}

interface SessionPayload {
  sub: string;
  iat: number;
  exp: number;
  nonce: string;
}

export function constantTimeTokenMatch(expected: string, actual: string): boolean {
  const expectedDigest = createHash("sha256").update(expected).digest();
  const actualDigest = createHash("sha256").update(actual).digest();
  return timingSafeEqual(expectedDigest, actualDigest);
}

export function readCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0 || trimmed.slice(0, eq) !== name) continue;
    const raw = trimmed.slice(eq + 1);
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

function deriveSigningKey(configuredToken: string, sessionSecret?: string): Buffer {
  const secretMaterial = sessionSecret?.trim() || configuredToken;
  return createHash("sha256").update(`nabd-session-hmac-v1:${secretMaterial}`).digest();
}

/**
 * إنشاء توكن جلسة موقّع بـ HMAC-SHA256 بحيث لا يُخزَّن `NABD_ACCESS_TOKEN` الخام داخل الكوكي.
 */
export function createSignedSessionToken(
  configuredToken: string,
  options?: {
    subjectId?: string;
    nowMs?: number;
    ttlSeconds?: number;
    sessionSecret?: string;
  },
): string {
  const nowSec = Math.floor((options?.nowMs ?? Date.now()) / 1000);
  const ttl = options?.ttlSeconds ?? SESSION_TTL_SECONDS;
  const payload: SessionPayload = {
    sub: options?.subjectId ?? "nabd-user",
    iat: nowSec,
    exp: nowSec + ttl,
    nonce: randomBytes(12).toString("base64url"),
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const key = deriveSigningKey(configuredToken, options?.sessionSecret);
  const sig = createHmac("sha256", key).update(encodedPayload).digest("base64url");
  return `${encodedPayload}.${sig}`;
}

const SESSION_TOKEN_MAX_CHARS = 2048;

/**
 * التحقق من صلاحية توكن الجلسة الموقّع (التوقيع + تاريخ الانتهاء).
 */
export function verifySignedSessionToken(
  cookieToken: string,
  configuredToken: string,
  options?: { nowMs?: number; sessionSecret?: string },
): SessionPayload | null {
  const trimmed = cookieToken.trim();
  if (!trimmed || trimmed.length > SESSION_TOKEN_MAX_CHARS) return null;
  const dot = trimmed.indexOf(".");
  if (dot <= 0 || dot === trimmed.length - 1) return null;
  const encodedPayload = trimmed.slice(0, dot);
  const providedSig = trimmed.slice(dot + 1);
  if (!encodedPayload || !providedSig || providedSig.includes(".")) return null;

  const key = deriveSigningKey(configuredToken, options?.sessionSecret);
  const expectedSig = createHmac("sha256", key).update(encodedPayload).digest("base64url");

  const expectedBuf = Buffer.from(expectedSig, "utf8");
  const providedBuf = Buffer.from(providedSig, "utf8");
  if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
    return null;
  }

  try {
    const decoded = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8"),
    ) as Partial<SessionPayload>;
    if (
      typeof decoded.sub !== "string" ||
      !decoded.sub ||
      typeof decoded.iat !== "number" ||
      !Number.isFinite(decoded.iat) ||
      typeof decoded.exp !== "number" ||
      !Number.isFinite(decoded.exp) ||
      decoded.exp <= decoded.iat
    ) {
      return null;
    }
    const nowSec = Math.floor((options?.nowMs ?? Date.now()) / 1000);
    if (decoded.exp <= nowSec) return null;
    return {
      sub: decoded.sub,
      iat: decoded.iat,
      exp: decoded.exp,
      nonce: typeof decoded.nonce === "string" ? decoded.nonce : "",
    };
  } catch {
    return null;
  }
}

export function isHttpsRequest(request: Request, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    if (new URL(request.url).protocol === "https:") return true;
  } catch {
    // ignore malformed URL
  }
  const trustedProxy = env.NABD_TRUST_PROXY === "true" || env.VERCEL === "1";
  if (trustedProxy) {
    const xfProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
    if (xfProto === "https") return true;
  }
  return env.NODE_ENV === "production" || env.VERCEL === "1";
}

/**
 * بناء قيمة `Set-Cookie` المحمية: `HttpOnly; SameSite=Strict; Path=/` مع `Secure` عند HTTPS/الإنتاج.
 */
export function buildSessionCookieHeader(
  signedValue: string,
  request: Request,
  options?: { maxAgeSeconds?: number; env?: NodeJS.ProcessEnv },
): string {
  const maxAge = options?.maxAgeSeconds ?? SESSION_TTL_SECONDS;
  const parts = [
    `${NABD_SESSION_COOKIE}=${signedValue}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAge}`,
  ];
  if (isHttpsRequest(request, options?.env)) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function buildClearSessionCookieHeader(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const parts = [
    `${NABD_SESSION_COOKIE}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    "Max-Age=0",
  ];
  if (isHttpsRequest(request, env)) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

function isLoopbackRequest(request: Request): boolean {
  try {
    const hostname = new URL(request.url).hostname.toLowerCase();
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
  } catch {
    return false;
  }
}

/**
 * التحقق المتزامن من رمز الوصول أو كوكي الجلسة الموقّع.
 * Fail-closed: يعيد `false` دائماً إذا كان `configuredToken` فارغاً أو غير مضبوط.
 */
export function isAuthorizedAccess(
  request: Request,
  configuredToken: string | undefined,
  options?: { nowMs?: number; sessionSecret?: string },
): boolean {
  const expected = configuredToken?.trim();
  if (!expected) return false;

  const authHeader = request.headers.get("authorization")?.trim() ?? "";
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  const bearerCandidate = bearerMatch?.[1]?.trim();
  if (bearerCandidate) {
    return constantTimeTokenMatch(expected, bearerCandidate);
  }

  const sessionCookie = readCookieValue(request.headers.get("cookie"), NABD_SESSION_COOKIE);
  if (sessionCookie) {
    return verifySignedSessionToken(sessionCookie, expected, options) !== null;
  }

  return false;
}

/**
 * التحقق الكامل من مصادقة الطلب لـ `/api/chat` و `/api/agent/approve`.
 *
 * ترتيب التحقق:
 * 1. إذا كان `NABD_ACCESS_TOKEN` مضبوطاً: يتحقق من `Authorization: Bearer` أو كوكي `nabd_session` الموقّع.
 * 2. إذا كان `VITE_AUTH_ENABLED === "true"`: يفحص جلسة Better Auth / Gate الفعلية.
 * 3. إذا لم يُضبط أي نظام مصادقة: Fail-closed (`503 auth_not_configured`) لمنع تحوّل
 *    المصادقة الاختيارية إلى نقطة API مفتوحة، إلا عند تفعيل `NABD_DEV_ALLOW_NO_AUTH=true`
 *    صراحةً في بيئة التطوير غير الإنتاجية وعلى عنوان loopback فقط.
 */
export async function authorizeApiRequest(
  request: Request,
  options?: { env?: NodeJS.ProcessEnv; nowMs?: number },
): Promise<AuthResolution> {
  const env = options?.env ?? process.env;
  const configuredToken = env.NABD_ACCESS_TOKEN?.trim();
  const sessionSecret = env.NABD_SESSION_SECRET?.trim();

  if (configuredToken) {
    const authHeader = request.headers.get("authorization")?.trim() ?? "";
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    const bearerCandidate = bearerMatch?.[1]?.trim();
    if (bearerCandidate) {
      if (constantTimeTokenMatch(configuredToken, bearerCandidate)) {
        return {
          ok: true,
          subjectId: "token:bearer",
          mode: "token",
          method: "bearer",
        };
      }
      return {
        ok: false,
        status: 401,
        mode: "token",
        code: "unauthorized",
        message: "غير مصرح: رمز الوصول غير صالح.",
      };
    }

    const cookieVal = readCookieValue(request.headers.get("cookie"), NABD_SESSION_COOKIE);
    if (cookieVal) {
      const payload = verifySignedSessionToken(cookieVal, configuredToken, {
        nowMs: options?.nowMs,
        sessionSecret,
      });
      if (payload) {
        return {
          ok: true,
          subjectId: `session:${payload.sub}`,
          mode: "token",
          method: "session_cookie",
        };
      }
      return {
        ok: false,
        status: 401,
        mode: "token",
        code: "unauthorized",
        message: "غير مصرح: انتهت صلاحية الجلسة أو الكوكي غير صالحة.",
      };
    }

    return {
      ok: false,
      status: 401,
      mode: "token",
      code: "unauthorized",
      message: "غير مصرح: يلزم تسجيل الدخول برمز الوصول.",
    };
  }

  if (env.VITE_AUTH_ENABLED === "true") {
    try {
      const { getSessionUser } = await import("@/lib/auth/verify.server");
      const authHeader = request.headers.get("authorization")?.trim() ?? "";
      const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
      const user = await getSessionUser(bearerMatch?.[1]?.trim());
      if (user) {
        return {
          ok: true,
          subjectId: `user:${user.id}`,
          mode: "better-auth",
          method: "better_auth",
        };
      }
    } catch {
      // Fall through to unauthorized if Better Auth lookup fails
    }
    return {
      ok: false,
      status: 401,
      mode: "better-auth",
      code: "unauthorized",
      message: "غير مصرح: يلزم تسجيل الدخول بحساب صالح.",
    };
  }

  const isProd = env.NODE_ENV === "production" || env.VERCEL === "1";
  if (!isProd && env.NABD_DEV_ALLOW_NO_AUTH === "true" && isLoopbackRequest(request)) {
    return {
      ok: true,
      subjectId: "dev:loopback",
      mode: "dev-open",
      method: "dev_open",
    };
  }

  // تشخيص على الخادم فقط: رسالة العميل تبقى عامة ولا تذكر أي متغيّر بيئة.
  if (!hasLoggedMissingAuthConfig) {
    hasLoggedMissingAuthConfig = true;
    console.error(
      "[auth] API is fail-closed: no authentication is configured. " +
        "Set NABD_ACCESS_TOKEN (recommended) or NABD_SESSION_SECRET, or enable " +
        "VITE_AUTH_ENABLED=true with a working identity provider. " +
        "/api/chat and /api/agent/approve return 503 until then.",
    );
  }

  return {
    ok: false,
    status: 503,
    mode: "unconfigured",
    code: "auth_not_configured",
    message:
      "نقطة المحادثة محمية وتنتظر تهيئة المصادقة (عيّن NABD_ACCESS_TOKEN على الخادم أو فعّل الجلسات).",
  };
}

export async function getSessionStatus(
  request: Request,
  options?: { env?: NodeJS.ProcessEnv; nowMs?: number },
): Promise<SessionStatus> {
  const env = options?.env ?? process.env;
  const configuredToken = env.NABD_ACCESS_TOKEN?.trim();
  const res = await authorizeApiRequest(request, options);
  if (res.ok) {
    return {
      authenticated: true,
      authRequired: res.mode !== "dev-open",
      authConfigured: true,
      mode: res.mode,
      subject: res.subjectId,
      providers: getPublicProviderCapabilities(env),
    };
  }
  return {
    authenticated: false,
    authRequired: true,
    authConfigured: Boolean(configuredToken) || env.VITE_AUTH_ENABLED === "true",
    mode: res.mode,
    subject: null,
  };
}
