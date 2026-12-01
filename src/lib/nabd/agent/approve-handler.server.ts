import { z } from "zod";
import {
  MAX_BODY_BYTES,
  authorizeApiRequest,
  buildRateLimitKey,
  createSlidingWindowRateLimiter,
  extractClientIp,
  isJsonContentType,
  isSameOriginRequest,
  readBoundedJson,
  type RateLimiter,
} from "../chat.server.ts";
import { resumeAgentApproval, type AgentEngineDeps } from "./engine.server.ts";

const PLAIN = { "content-type": "text/plain; charset=utf-8" };

const ApproveSchema = z
  .object({
    approvalId: z.string().trim().min(1).max(128),
    requestId: z.string().trim().min(1).max(128),
    toolCallId: z.string().trim().min(1).max(128),
    decision: z.enum(["approve", "deny"]),
    /** توقيع HMAC من الخادم — يسمح بمتابعة الموافقة على مثيل آخر. */
    approvalToken: z.string().trim().min(1).max(400_000).optional(),
  })
  .strict();

const defaultRateLimiter = createSlidingWindowRateLimiter({
  maxRequests: 30,
  windowMs: 60_000,
});

export async function handleAgentApprovePost(
  request: Request,
  deps?: {
    env?: NodeJS.ProcessEnv;
    rateLimiter?: RateLimiter;
    agentDeps?: AgentEngineDeps;
    nowMs?: number;
  },
): Promise<Response> {
  const env = deps?.env ?? process.env;
  const rateLimiter = deps?.rateLimiter ?? defaultRateLimiter;

  if (!isSameOriginRequest(request, env)) {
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

  const auth = await authorizeApiRequest(request, { env });
  if (!auth.ok) {
    return new Response(auth.message, {
      status: auth.status,
      headers: auth.status === 401 ? { ...PLAIN, "www-authenticate": "Bearer" } : PLAIN,
    });
  }

  const clientIp = extractClientIp(request, env);
  const limit = rateLimiter.check(buildRateLimitKey("approve", auth.subjectId, clientIp));
  if (!limit.allowed) {
    return new Response("تم تجاوز حد طلبات الموافقة المسموح.", {
      status: 429,
      headers: { ...PLAIN, "retry-after": String(limit.retryAfterSec) },
    });
  }

  // التوكن الموقّع يحمل حالة الاستئناف كاملة، فيحتاج حدّ الجسم الكامل.
  const parsed = await readBoundedJson(request, MAX_BODY_BYTES);
  if (!parsed.ok) {
    return new Response(
      parsed.reason === "too_large" ? "حجم طلب الموافقة يتجاوز الحد." : "JSON غير صالح.",
      { status: parsed.reason === "too_large" ? 413 : 400, headers: PLAIN },
    );
  }

  const validated = ApproveSchema.safeParse(parsed.data);
  if (!validated.success) {
    return new Response("بيانات طلب الموافقة غير صالحة أو تحتوي على حقول غير مسموحة.", {
      status: 400,
      headers: PLAIN,
    });
  }

  const resumed = await resumeAgentApproval({
    approvalId: validated.data.approvalId,
    requestId: validated.data.requestId,
    toolCallId: validated.data.toolCallId,
    subjectId: auth.subjectId,
    decision: validated.data.decision,
    approvalToken: validated.data.approvalToken,
    clientSignal: request.signal,
    deps: { env, ...deps?.agentDeps },
    nowMs: deps?.nowMs,
  });

  if (!resumed.ok) {
    return new Response(resumed.message, {
      status: resumed.status,
      headers: PLAIN,
    });
  }

  return resumed.response;
}
