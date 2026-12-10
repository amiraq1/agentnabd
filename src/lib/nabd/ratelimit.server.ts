import { Ratelimit } from "@upstash/ratelimit";
import { Redis, type Requester } from "@upstash/redis";
import { isProductionEnvironment } from "./agent/github-write.server.ts";
import {
  buildRateLimitKey,
  createSlidingWindowRateLimiter,
  sanitizeErrorText,
  type RateLimitOperation,
  type RateLimitResult,
  type RateLimiter,
} from "./chat.server.ts";
import {
  RATE_LIMIT_MAX_KEYS,
  RATE_LIMIT_MAX_REQUESTS,
  RATE_LIMIT_WINDOW_MS,
} from "./limits.ts";

export interface OperationRateLimitResult extends RateLimitResult {
  source: "upstash" | "local" | "local_fallback" | "fail_closed";
  serviceUnavailable?: boolean;
  reason?: string;
}

export interface OperationRateLimiter {
  checkOperation(input: {
    operation: RateLimitOperation;
    subjectId: string;
    clientIp: string | null;
    env?: NodeJS.ProcessEnv;
  }): Promise<OperationRateLimitResult>;
}

export type RateLimitFallbackPolicy = "fail-open" | "fail-closed";

export interface UpstashOperationLimiterOptions {
  limits?: Partial<Record<RateLimitOperation, { maxRequests: number; windowSec: number }>>;
  timeoutMs?: number;
  prefix?: string;
  requester?: Requester;
  redis?: Redis;
  logger?: {
    warn: (message: string, meta?: Record<string, unknown>) => void;
  };
}

const DEFAULT_OPERATION_LIMITS: Record<RateLimitOperation, { maxRequests: number; windowSec: number }> = {
  chat: {
    maxRequests: RATE_LIMIT_MAX_REQUESTS,
    windowSec: Math.max(1, Math.ceil(RATE_LIMIT_WINDOW_MS / 1000)),
  },
  agent_approve: { maxRequests: 30, windowSec: 60 },
  approve: { maxRequests: 30, windowSec: 60 },
  github_write: { maxRequests: 15, windowSec: 60 },
  mcp_call: { maxRequests: 20, windowSec: 60 },
  terminal_exec: { maxRequests: 10, windowSec: 60 },
  login: { maxRequests: 10, windowSec: 60 },
};

const DEFAULT_UPSTASH_TIMEOUT_MS = 2_500;
const FAIL_CLOSED_OPERATIONS: ReadonlySet<RateLimitOperation> = new Set([
  "agent_approve",
  "github_write",
  "mcp_call",
  "terminal_exec",
  "approve",
]);

/**
 * Return explicit outage fallback policy per operation:
 * - `agent_approve`, `github_write` -> fail-closed (HTTP 503)
 * - `chat`, `login` -> governed fail-open using local in-memory limiter + sanitized warning
 */
export function getRateLimitFallbackPolicy(operation: RateLimitOperation): RateLimitFallbackPolicy {
  return FAIL_CLOSED_OPERATIONS.has(operation) ? "fail-closed" : "fail-open";
}

function readUpstashCredentials(env: NodeJS.ProcessEnv): { url: string; token: string } | null {
  const url = (env.UPSTASH_REDIS_REST_URL ?? env.KV_REST_API_URL)?.trim();
  const token = (env.UPSTASH_REDIS_REST_TOKEN ?? env.KV_REST_API_TOKEN)?.trim();
  if (!url || !token) return null;
  try {
    const parsed = new URL(url);
    const isLoopback =
      parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback && !isProductionEnvironment(env))) {
      return null;
    }
  } catch {
    return null;
  }
  return { url, token };
}

function redactUpstashSecrets(text: string, env: NodeJS.ProcessEnv): string {
  const extraSecrets: string[] = [];
  for (const key of [
    "UPSTASH_REDIS_REST_URL",
    "UPSTASH_REDIS_REST_TOKEN",
    "KV_REST_API_URL",
    "KV_REST_API_TOKEN",
  ]) {
    const val = env[key]?.trim();
    if (val) extraSecrets.push(val);
  }
  const mergedEnv: Record<string, string | undefined> = { ...env };
  for (let i = 0; i < extraSecrets.length; i += 1) {
    mergedEnv[`NABD_UPSTASH_REDACT_${i}_SECRET`] = extraSecrets[i];
  }
  return sanitizeErrorText(text, 200, mergedEnv);
}

async function runRatelimitWithTimeout(
  limiter: Ratelimit,
  identifier: string,
  timeoutMs: number,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("upstash_timeout")), timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
    });
    const result = await Promise.race([limiter.limit(identifier), timeoutPromise]);
    if (result.reason === "timeout") {
      throw new Error("upstash_timeout");
    }
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Create a distributed Upstash ratelimiter with non-colliding `(user, ip, operation)` keys,
 * local in-memory fallback for read/chat paths, and fail-closed HTTP 503 protection for writes/approvals.
 */
export function createUpstashOperationLimiter(
  options: UpstashOperationLimiterOptions = {},
): OperationRateLimiter {
  const prefix = options.prefix ?? "nabd:rl";
  const timeoutMs = Math.max(10, Math.floor(options.timeoutMs ?? DEFAULT_UPSTASH_TIMEOUT_MS));
  const logger = options.logger ?? {
    warn: (message: string, meta?: Record<string, unknown>) => {
      console.warn(message, meta);
    },
  };

  const mergedLimits: Record<RateLimitOperation, { maxRequests: number; windowSec: number }> = {
    chat: options.limits?.chat ?? DEFAULT_OPERATION_LIMITS.chat,
    agent_approve: options.limits?.agent_approve ?? DEFAULT_OPERATION_LIMITS.agent_approve,
    approve: options.limits?.approve ?? DEFAULT_OPERATION_LIMITS.approve,
    github_write: options.limits?.github_write ?? DEFAULT_OPERATION_LIMITS.github_write,
    mcp_call: options.limits?.mcp_call ?? DEFAULT_OPERATION_LIMITS.mcp_call,
    terminal_exec: options.limits?.terminal_exec ?? DEFAULT_OPERATION_LIMITS.terminal_exec,
    login: options.limits?.login ?? DEFAULT_OPERATION_LIMITS.login,
  };

  const localFallbacks = new Map<RateLimitOperation, RateLimiter>();
  for (const op of Object.keys(mergedLimits) as RateLimitOperation[]) {
    const cfg = mergedLimits[op];
    localFallbacks.set(
      op,
      createSlidingWindowRateLimiter({
        maxRequests: cfg.maxRequests,
        windowMs: cfg.windowSec * 1000,
        maxKeys: RATE_LIMIT_MAX_KEYS,
      }),
    );
  }

  const injectedRedis =
    options.redis ?? (options.requester ? new Redis(options.requester) : null);
  const upstashClients = new Map<string, Map<RateLimitOperation, Ratelimit>>();

  const getUpstashRatelimiter = (
    operation: RateLimitOperation,
    env: NodeJS.ProcessEnv,
  ): Ratelimit | null => {
    let redis: Redis;
    let cacheKey: string;
    if (injectedRedis) {
      redis = injectedRedis;
      cacheKey = "__injected__";
    } else {
      const creds = readUpstashCredentials(env);
      if (!creds) return null;
      cacheKey = `${creds.url}:${creds.token.length}:${creds.token.slice(0, 4)}:${creds.token.slice(-4)}`;
      redis = new Redis({
        url: creds.url,
        token: creds.token,
        retry: false,
      });
    }

    let perOp = upstashClients.get(cacheKey);
    if (!perOp) {
      perOp = new Map();
      if (upstashClients.size >= 8) {
        upstashClients.clear();
      }
      upstashClients.set(cacheKey, perOp);
    }
    let existing = perOp.get(operation);
    if (!existing) {
      const cfg = mergedLimits[operation];
      existing = new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(cfg.maxRequests, `${cfg.windowSec} s`),
        prefix: `${prefix}:${operation}`,
        ephemeralCache: false,
        timeout: timeoutMs,
      });
      perOp.set(operation, existing);
    }
    return existing;
  };

  return {
    async checkOperation(input) {
      const env = input.env ?? process.env;
      const key = buildRateLimitKey(input.operation, input.subjectId, input.clientIp);
      const policy = getRateLimitFallbackPolicy(input.operation);
      const localLimiter = localFallbacks.get(input.operation)!;
      const upstash = getUpstashRatelimiter(input.operation, env);

      if (!upstash) {
        if (!isProductionEnvironment(env)) {
          const localRes = localLimiter.check(key);
          return { ...localRes, source: "local" };
        }
        logger.warn("[ratelimit] Upstash is unconfigured in production", {
          operation: input.operation,
          policy,
        });
        if (policy === "fail-closed") {
          return {
            allowed: false,
            retryAfterSec: 5,
            remaining: 0,
            source: "fail_closed",
            serviceUnavailable: true,
            reason:
              "محدد الطلبات الموزّع (Upstash) غير مضبوط في الإنتاج؛ تم رفض العملية الحساسة (fail-closed).",
          };
        }
        const localRes = localLimiter.check(key);
        return { ...localRes, source: "local_fallback" };
      }

      try {
        const res = await runRatelimitWithTimeout(upstash, key, timeoutMs);
        const now = Date.now();
        const retryAfterSec = res.success
          ? 0
          : Math.max(1, Math.ceil((res.reset - now) / 1000));
        return {
          allowed: res.success,
          remaining: Math.max(0, res.remaining),
          retryAfterSec,
          source: "upstash",
        };
      } catch (err) {
        const safeErr = redactUpstashSecrets(
          err instanceof Error ? err.message : String(err),
          env,
        );
        logger.warn("[ratelimit] Upstash request failed", {
          operation: input.operation,
          policy,
          error: safeErr,
        });
        if (policy === "fail-closed") {
          return {
            allowed: false,
            retryAfterSec: 5,
            remaining: 0,
            source: "fail_closed",
            serviceUnavailable: true,
            reason:
              "تعذّر الاتصال بخدمة تحديد المعدل الموزّعة (Upstash)؛ تم إيقاف عمليات الموافقة والكتابة مؤقتاً (fail-closed).",
          };
        }
        const localRes = localLimiter.check(key);
        return { ...localRes, source: "local_fallback" };
      }
    },
  };
}

export const defaultOperationRateLimiter = createUpstashOperationLimiter();

function isOperationRateLimiter(
  limiter: RateLimiter | OperationRateLimiter,
): limiter is OperationRateLimiter {
  return "checkOperation" in limiter && typeof limiter.checkOperation === "function";
}

/**
 * Evaluate rate limit uniformly across HTTP handlers and execution guards.
 */
export async function checkEndpointRateLimit(options: {
  operation: RateLimitOperation;
  subjectId: string;
  clientIp: string | null;
  env: NodeJS.ProcessEnv;
  rateLimiter?: RateLimiter | OperationRateLimiter;
  defaultLimiter?: OperationRateLimiter;
}): Promise<OperationRateLimitResult> {
  const custom = options.rateLimiter;
  if (custom) {
    if (isOperationRateLimiter(custom)) {
      return custom.checkOperation({
        operation: options.operation,
        subjectId: options.subjectId,
        clientIp: options.clientIp,
        env: options.env,
      });
    }
    const key = buildRateLimitKey(options.operation, options.subjectId, options.clientIp);
    const res = custom.check(key);
    return {
      ...res,
      source: custom.distributed ? "upstash" : "local",
    };
  }
  const active = options.defaultLimiter ?? defaultOperationRateLimiter;
  return active.checkOperation({
    operation: options.operation,
    subjectId: options.subjectId,
    clientIp: options.clientIp,
    env: options.env,
  });
}
