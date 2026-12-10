import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { getSql, type Sql } from "../db.ts";
import { resolveDbConfig } from "./db-config.server.ts";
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
      code: "unauthorized" | "auth_not_configured" | "security_unavailable";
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
  sid: string;
}

export interface AccessTokenEntry {
  name: string;
  token: string;
}

export interface AccessTokenConfig {
  ok: true;
  entries: AccessTokenEntry[];
  /** True for legacy single-operator `NABD_ACCESS_TOKEN`. */
  singleUser: boolean;
  /** Stable material used to sign session cookies across instances. */
  signingMaterial: string;
}

export type AccessTokenConfigResult =
  | AccessTokenConfig
  | { ok: false; reason: string };

const ACCESS_TOKEN_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const MIN_MULTI_USER_TOKEN_CHARS = 16;

function parseMultiUserTokenList(
  raw: string,
): { ok: true; pairs: Array<[string, string]> } | { ok: false; reason: string } {
  if (raw.trimStart().startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, reason: "NABD_ACCESS_TOKENS is not valid JSON" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, reason: "NABD_ACCESS_TOKENS must be a JSON object" };
    }
    return {
      ok: true,
      pairs: Object.entries(parsed as Record<string, unknown>).map(([name, value]) => [
        name,
        typeof value === "string" ? value : "",
      ]),
    };
  }
  const pairs: Array<[string, string]> = [];
  for (const item of raw.split(",")) {
    const sep = item.indexOf(":");
    if (sep <= 0) {
      return { ok: false, reason: "NABD_ACCESS_TOKENS entries must be name:token" };
    }
    pairs.push([item.slice(0, sep).trim(), item.slice(sep + 1).trim()]);
  }
  return { ok: true, pairs };
}

/**
 * Resolve configured access tokens into stable per-user identities (F-03).
 *
 * - `NABD_ACCESS_TOKENS` (multi-user): JSON `{"alice":"...","bob":"..."}` or
 *   comma-separated `alice:...,bob:...`. Invalid multi-user configuration fails closed.
 * - `NABD_ACCESS_TOKEN` (legacy single-operator mode).
 */
export function parseAccessTokenConfig(
  env: NodeJS.ProcessEnv = process.env,
): AccessTokenConfigResult {
  const rawMulti = env.NABD_ACCESS_TOKENS?.trim();
  const legacy = env.NABD_ACCESS_TOKEN?.trim();
  const sessionSecret = env.NABD_SESSION_SECRET?.trim();

  if (rawMulti) {
    const parsed = parseMultiUserTokenList(rawMulti);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    if (parsed.pairs.length === 0) {
      return { ok: false, reason: "NABD_ACCESS_TOKENS is empty" };
    }
    const names = new Set<string>();
    const tokens = new Set<string>();
    const entries: AccessTokenEntry[] = [];
    for (const [rawName, rawToken] of parsed.pairs) {
      const name = rawName.trim();
      const token = rawToken.trim();
      if (!ACCESS_TOKEN_NAME_RE.test(name)) {
        return { ok: false, reason: `invalid user name in NABD_ACCESS_TOKENS: ${name || "(empty)"}` };
      }
      if (token.length < MIN_MULTI_USER_TOKEN_CHARS) {
        return {
          ok: false,
          reason: `token for user "${name}" is shorter than ${MIN_MULTI_USER_TOKEN_CHARS} characters`,
        };
      }
      if (names.has(name.toLowerCase())) {
        return { ok: false, reason: `duplicate user name in NABD_ACCESS_TOKENS: ${name}` };
      }
      if (tokens.has(token)) {
        return { ok: false, reason: "duplicate token value in NABD_ACCESS_TOKENS" };
      }
      names.add(name.toLowerCase());
      tokens.add(token);
      entries.push({ name, token });
    }
    const material =
      sessionSecret || entries.map((entry) => entry.token).sort().join("\n");
    return { ok: true, entries, singleUser: false, signingMaterial: material };
  }

  if (legacy) {
    return {
      ok: true,
      entries: [{ name: "nabd-user", token: legacy }],
      singleUser: true,
      signingMaterial: sessionSecret || legacy,
    };
  }

  return { ok: false, reason: "no access token configured" };
}

export function matchAccessToken(
  config: AccessTokenConfig,
  candidate: string,
): AccessTokenEntry | null {
  let found: AccessTokenEntry | null = null;
  for (const entry of config.entries) {
    if (constantTimeTokenMatch(entry.token, candidate)) found = entry;
  }
  return found;
}

export function accessTokenSubject(name: string): string {
  return `user:${name}`;
}

export interface SessionRevocationStore {
  revoke(sid: string, expiresAtMs: number): Promise<void>;
  isRevoked(sid: string, nowMs?: number): Promise<boolean>;
}

const localRevokedSessions = new Map<string, number>();

const LOCAL_REVOKED_SESSIONS_MAX = 5_000;

function pruneLocalRevokedSessions(nowMs: number): void {
  for (const [sid, expMs] of localRevokedSessions) {
    if (expMs <= nowMs) localRevokedSessions.delete(sid);
  }
  if (localRevokedSessions.size <= LOCAL_REVOKED_SESSIONS_MAX) return;

  // NABD-504: evict by nearest expiry, not insertion order. Evicting in
  // insertion order can drop a session that is still valid for up to 12 hours
  // while keeping one that expires in a minute — i.e. it can un-revoke a live
  // session. Sorting by expiresAt first guarantees the entries discarded are
  // the ones that would have aged out of the registry soonest anyway.
  const byExpiryAsc = [...localRevokedSessions.entries()].sort((a, b) => a[1] - b[1]);
  const excess = localRevokedSessions.size - LOCAL_REVOKED_SESSIONS_MAX;
  for (let i = 0; i < excess; i += 1) {
    localRevokedSessions.delete(byExpiryAsc[i]![0]);
  }
}

export function createSessionRevocationStore(options?: {
  sql?: Sql | (() => Promise<Sql>);
}): SessionRevocationStore {
  const resolveSql = async (): Promise<Sql> => {
    if (!options?.sql) return getSql();
    if (typeof options.sql === "function" && !("query" in options.sql)) {
      return (options.sql as () => Promise<Sql>)();
    }
    return options.sql as Sql;
  };

  return {
    async revoke(sid, expiresAtMs) {
      if (!sid) return;
      const sql = await resolveSql();
      await sql.query(
        `DELETE FROM session_revocations WHERE expires_at < now()`,
      ).catch(() => {});
      await sql.query(
        `INSERT INTO session_revocations (sid, expires_at)
         VALUES ($1, $2::timestamptz)
         ON CONFLICT (sid) DO UPDATE SET expires_at = GREATEST(session_revocations.expires_at, EXCLUDED.expires_at)`,
        [sid, new Date(expiresAtMs).toISOString()],
      );
    },
    async isRevoked(sid, nowMs = Date.now()) {
      if (!sid) return false;
      const sql = await resolveSql();
      const rows = await sql.query<{ sid: string }>(
        `SELECT sid FROM session_revocations WHERE sid = $1 AND expires_at > $2::timestamptz LIMIT 1`,
        [sid, new Date(nowMs).toISOString()],
      );
      return rows.length > 0;
    },
  };
}

export const defaultSessionRevocationStore = createSessionRevocationStore();

/**
 * Production runtime detection shared by the revocation gate (NABD-501).
 * Mirrors the fail-closed gate in `authorizeApiRequest` so both agree on what
 * "production" means.
 */
function isProductionRuntime(env: NodeJS.ProcessEnv): boolean {
  return (
    env.NODE_ENV === "production" ||
    env.VERCEL === "1" ||
    env.VERCEL_ENV === "production"
  );
}

export async function revokeSession(
  sid: string,
  expiresAtMs: number,
  options?: { revocationStore?: SessionRevocationStore; env?: NodeJS.ProcessEnv; nowMs?: number },
): Promise<void> {
  if (!sid) return;
  const nowMs = options?.nowMs ?? Date.now();
  if (options?.revocationStore) {
    await options.revocationStore.revoke(sid, expiresAtMs);
    return;
  }
  const dbCfg = resolveDbConfig(options?.env ?? process.env);
  if (dbCfg.errors.length > 0) {
    throw new Error(`Invalid database configuration: ${dbCfg.errors.join("; ")}`);
  }
  if (dbCfg.backend === "postgres") {
    await defaultSessionRevocationStore.revoke(sid, expiresAtMs);
    return;
  }
  pruneLocalRevokedSessions(nowMs);
  localRevokedSessions.set(sid, expiresAtMs);
}

export async function checkSessionRevocation(
  sid: string,
  options?: { revocationStore?: SessionRevocationStore; env?: NodeJS.ProcessEnv; nowMs?: number },
): Promise<"active" | "revoked" | "unavailable"> {
  if (!sid) return "active";
  const nowMs = options?.nowMs ?? Date.now();
  if (options?.revocationStore) {
    try {
      const revoked = await options.revocationStore.isRevoked(sid, nowMs);
      return revoked ? "revoked" : "active";
    } catch {
      return "unavailable";
    }
  }
  const dbCfg = resolveDbConfig(options?.env ?? process.env);
  if (dbCfg.errors.length > 0) {
    return "unavailable";
  }
  if (dbCfg.backend === "postgres") {
    try {
      const revoked = await defaultSessionRevocationStore.isRevoked(sid, nowMs);
      return revoked ? "revoked" : "active";
    } catch {
      return "unavailable";
    }
  }
  // NABD-501 (relaxed 2026-12-10, operator decision: this single-user
  // deployment runs without a database): with no Postgres configured the
  // revocation registry is the in-process Map, in production too. It cannot
  // see other serverless instances and is lost on cold start, so a logout on
  // one instance may not be honored by another within the 12h TTL — the
  // session stays valid there until it expires. That fail-open is accepted
  // here because the deployment has one user and no shared sessions;
  // configuring a Postgres URL restores the durable cross-instance store
  // automatically (the `postgres` branch above).
  pruneLocalRevokedSessions(nowMs);
  const exp = localRevokedSessions.get(sid);
  return exp !== undefined && exp > nowMs ? "revoked" : "active";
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
    sid?: string;
  },
): string {
  const nowSec = Math.floor((options?.nowMs ?? Date.now()) / 1000);
  const ttl = options?.ttlSeconds ?? SESSION_TTL_SECONDS;
  const payload: SessionPayload = {
    sub: options?.subjectId ?? "nabd-user",
    iat: nowSec,
    exp: nowSec + ttl,
    nonce: randomBytes(12).toString("base64url"),
    sid: options?.sid ?? randomBytes(18).toString("base64url"),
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
      sid: typeof decoded.sid === "string" ? decoded.sid : "",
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
  return isProductionRuntime(env);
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

/**
 * Proxy headers that mean "this request reached us through something else".
 * `request.url` is built from the `Host` header, so a client can claim
 * `Host: 127.0.0.1` and make any request look local (NABD-502). If any of these
 * is present the request is being forwarded and the loopback claim is worthless.
 */
const PROXY_FORWARDING_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "forwarded",
  "x-real-ip",
] as const;

/**
 * Development-only loopback lock (NABD-502/G5).
 *
 * `request.url` is derived from the client-supplied `Host` header, so hostname
 * matching alone is spoofable: a remote client sending `Host: 127.0.0.1` would
 * unlock unauthenticated access. We therefore require *all* of:
 *   1. no forwarding header of any kind (forwarded requests are never "local"),
 *   2. a loopback hostname *and* a loopback socket address when the runtime
 *      exposes one (Node/Vercel expose `request.socket`/`request.ip` variants).
 * Anything we cannot positively establish is treated as remote — fail closed.
 */
function getPeerAddress(request: Request): string | null {
  // Node's Request (`undici`) and several serverless runtimes attach the real
  // peer to a non-standard property; TypeScript needs a narrow cast for it.
  const carrier = request as unknown as {
    socket?: { remoteAddress?: string };
    ip?: string;
    connection?: { remoteAddress?: string };
    headers?: Headers;
  };
  const runtimeIp = carrier.headers?.get("x-vercel-forwarded-for") ?? null;
  return carrier.socket?.remoteAddress ?? carrier.connection?.remoteAddress ?? carrier.ip ?? runtimeIp;
}

function isLoopbackAddress(addr: string | null | undefined): boolean {
  if (!addr) return false;
  const normalized = addr.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "::1" || normalized === "localhost") return true;
  // IPv4-mapped IPv6 peer (`::ffff:127.0.0.1`) is a loopback connection too.
  if (normalized === "::ffff:127.0.0.1") return true;
  return /^127(?:\.\d{1,3}){3}$/.test(normalized);
}

export function isLoopbackRequest(request: Request): boolean {
  // 1. Forwarded ⇒ not local, regardless of what the Host header claims.
  for (const header of PROXY_FORWARDING_HEADERS) {
    if (request.headers.has(header)) return false;
  }

  // 2. Hostname must be literally loopback (not "localhost.evil.com").
  let hostname: string;
  try {
    hostname = new URL(request.url).hostname.toLowerCase();
  } catch {
    return false;
  }
  const hostIsLoopback =
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]";
  if (!hostIsLoopback) return false;

  // 3. If the runtime exposes the peer address, it must ALSO be loopback.
  //    A spoofed Host with a genuinely remote socket is rejected here.
  const peer = getPeerAddress(request);
  if (peer && !isLoopbackAddress(peer)) return false;
  return true;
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
  options?: {
    env?: NodeJS.ProcessEnv;
    nowMs?: number;
    revocationStore?: SessionRevocationStore;
  },
): Promise<AuthResolution> {
  const env = options?.env ?? process.env;
  const sessionSecret = env.NABD_SESSION_SECRET?.trim();

  const dbCfg = resolveDbConfig(env);
  if (dbCfg.errors.length > 0) {
    console.error(`[auth] invalid database configuration: ${dbCfg.errors.join("; ")}`);
    return {
      ok: false,
      status: 503,
      mode: "unconfigured",
      code: "security_unavailable",
      message: "الخدمة غير متاحة: إعداد قاعدة البيانات على الخادم غير صالح.",
    };
  }

  const tokenConfig = parseAccessTokenConfig(env);
  if (!tokenConfig.ok && env.NABD_ACCESS_TOKENS?.trim()) {
    console.error(
      `[auth] NABD_ACCESS_TOKENS is invalid (${tokenConfig.reason}); refusing token authentication (fail-closed).`,
    );
    return {
      ok: false,
      status: 503,
      mode: "unconfigured",
      code: "auth_not_configured",
      message: "نقطة المحادثة محمية: إعداد رموز الوصول متعدد المستخدمين غير صالح على الخادم.",
    };
  }

  if (tokenConfig.ok) {
    const authHeader = request.headers.get("authorization")?.trim() ?? "";
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    const bearerCandidate = bearerMatch?.[1]?.trim();
    if (bearerCandidate) {
      const entry = matchAccessToken(tokenConfig, bearerCandidate);
      if (entry) {
        return {
          ok: true,
          subjectId: tokenConfig.singleUser ? "token:bearer" : accessTokenSubject(entry.name),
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
      const payload = verifySignedSessionToken(cookieVal, tokenConfig.signingMaterial, {
        nowMs: options?.nowMs,
        sessionSecret,
      });
      const stillConfigured =
        payload !== null &&
        (tokenConfig.singleUser ||
          tokenConfig.entries.some(
            (entry) => entry.name.toLowerCase() === payload.sub.toLowerCase(),
          ));
      if (payload && stillConfigured) {
        const revocation = await checkSessionRevocation(payload.sid, {
          revocationStore: options?.revocationStore,
          env,
          nowMs: options?.nowMs,
        });
        if (revocation === "unavailable") {
          return {
            ok: false,
            status: 503,
            mode: "token",
            code: "security_unavailable",
            message: "الخدمة غير متاحة مؤقتاً: تعذّر التحقق من حالة الجلسة.",
          };
        }
        if (revocation === "revoked") {
          return {
            ok: false,
            status: 401,
            mode: "token",
            code: "unauthorized",
            message: "غير مصرح: تم إبطال هذه الجلسة. سجّل الدخول من جديد.",
          };
        }
        return {
          ok: true,
          subjectId: tokenConfig.singleUser
            ? `session:${payload.sub}`
            : accessTokenSubject(payload.sub),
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

  const isProd = isProductionRuntime(env);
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
  options?: {
    env?: NodeJS.ProcessEnv;
    nowMs?: number;
    revocationStore?: SessionRevocationStore;
  },
): Promise<SessionStatus> {
  const env = options?.env ?? process.env;
  const configuredToken = parseAccessTokenConfig(env).ok;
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
