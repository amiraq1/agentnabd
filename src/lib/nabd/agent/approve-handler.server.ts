import { z } from "zod";
import {
  MAX_BODY_BYTES,
  authorizeApiRequest,
  extractClientIp,
  isJsonContentType,
  isSameOriginRequest,
  readBoundedJson,
  type RateLimiter,
} from "../chat.server.ts";
import {
  checkEndpointRateLimit,
  defaultOperationRateLimiter,
  type OperationRateLimiter,
} from "../ratelimit.server.ts";
import { resumeAgentApproval, type AgentEngineDeps } from "./engine.server.ts";

const PLAIN = { "content-type": "text/plain; charset=utf-8" };

const ApproveSchema = z
  .object({
    approvalId: z.string().trim().min(1).max(128),
    requestId: z.string().trim().min(1).max(128),
    toolCallId: z.string().trim().min(1).max(128),
    decision: z.enum(["approve", "deny"]),
  })
  .strict();

export async function handleAgentApprovePost(
  request: Request,
  deps?: {
    env?: NodeJS.ProcessEnv;
    rateLimiter?: RateLimiter | OperationRateLimiter;
    agentDeps?: AgentEngineDeps;
    nowMs?: number;
  },
): Promise<Response> {
  const env = deps?.env ?? process.env;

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
  const limit = await checkEndpointRateLimit({
    operation: "agent_approve",
    subjectId: auth.subjectId,
    clientIp,
    env,
    rateLimiter: deps?.rateLimiter,
    defaultLimiter: defaultOperationRateLimiter,
  });
  if (!limit.allowed) {
    if (limit.serviceUnavailable) {
      return new Response(
        limit.reason ?? "خدمة تحديد المعدل غير متاحة؛ تم تعليق الموافقات مؤقتاً (fail-closed).",
        { status: 503, headers: PLAIN },
      );
    }
    return new Response("تم تجاوز حد طلبات الموافقة المسموح.", {
      status: 429,
      headers: { ...PLAIN, "retry-after": String(limit.retryAfterSec) },
    });
  }

  // العميل يرسل المعرّفات والقرار فقط؛ الحالة والوسائط محفوظة بالكامل على الخادم.
  const parsed = await readBoundedJson(request, Math.min(8 * 1024, MAX_BODY_BYTES));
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
    clientSignal: request.signal,
    deps: {
      env,
      clientIp,
      rateLimiter: deps?.rateLimiter,
      ...deps?.agentDeps,
    },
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
