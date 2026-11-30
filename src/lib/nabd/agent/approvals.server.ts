import { createHash, randomUUID } from "node:crypto";
import type { PlanStep, Policy } from "../catalog.ts";
import type { UpstreamMessage } from "../chat.server.ts";
import { APPROVAL_TTL_MS } from "../limits.ts";

export type ApprovalStatus = "pending" | "consumed" | "denied" | "expired";

export interface AgentContinuationState {
  requestedModelId: string;
  temperature: number;
  toolPolicies: Record<string, Policy>;
  attachments: { name: string; content: string }[];
  upstreamMessages: UpstreamMessage[];
  pendingToolCalls: {
    id: string;
    name: string;
    arguments: string;
  }[];
  /** Results of prior tool calls in the same turn already resolved before the gated call. */
  priorToolMessages: {
    tool_call_id: string;
    content: string;
  }[];
  planSteps: PlanStep[];
  loopIndex: number;
  assistantDraft: string;
}

export interface ApprovalRecord {
  approvalId: string;
  requestId: string;
  toolCallId: string;
  subjectId: string;
  toolId: string;
  toolName: string;
  validatedArgs: Record<string, unknown>;
  argsHash: string;
  reason: string;
  status: ApprovalStatus;
  createdAt: number;
  expiresAt: number;
  continuation: AgentContinuationState;
}

export type VerifyApprovalResult =
  | { ok: true; record: ApprovalRecord; decision: "approve" | "deny" }
  | { ok: false; status: 400 | 403 | 404 | 409 | 410; message: string };

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) sorted[key] = canonicalize(v);
    }
    return sorted;
  }
  return value;
}

export function hashToolArgs(args: Record<string, unknown>): string {
  const canonical = JSON.stringify(canonicalize(args));
  return createHash("sha256").update(canonical).digest("hex");
}

export interface ApprovalStore {
  create(input: {
    requestId: string;
    toolCallId: string;
    subjectId: string;
    toolId: string;
    toolName: string;
    validatedArgs: Record<string, unknown>;
    reason: string;
    continuation: AgentContinuationState;
    nowMs?: number;
    ttlMs?: number;
  }): ApprovalRecord;
  verifyAndResolve(input: {
    approvalId: string;
    requestId: string;
    toolCallId: string;
    subjectId: string;
    decision: "approve" | "deny";
    nowMs?: number;
  }): VerifyApprovalResult;
  get(approvalId: string): ApprovalRecord | undefined;
  clear(): void;
}

/**
 * مخزن بوابات الموافقة على الخادم (NABD-001).
 *
 * ملاحظة معمارية: التخزين هنا في ذاكرة الخادم (مقيد السعة بـ TTL).
 * في بيئة Serverless موزعة متعددة المثيلات، يُستبدل بـ Redis/Postgres للحفاظ
 * على حالة الموافقة بين مثيلات مختلفة.
 */
export function createApprovalStore(maxRecords = 500): ApprovalStore {
  const records = new Map<string, ApprovalRecord>();

  const prune = (now: number) => {
    for (const [id, rec] of records) {
      if (rec.expiresAt <= now && rec.status === "pending") {
        rec.status = "expired";
      }
      if (rec.expiresAt + 60_000 <= now) {
        records.delete(id);
      }
    }
    while (records.size >= maxRecords) {
      const oldestKey = records.keys().next().value;
      if (oldestKey === undefined) break;
      records.delete(oldestKey);
    }
  };

  return {
    create(input) {
      const now = input.nowMs ?? Date.now();
      prune(now);
      const ttl = input.ttlMs ?? APPROVAL_TTL_MS;
      const clonedArgs = structuredClone(input.validatedArgs);
      const record: ApprovalRecord = {
        approvalId: randomUUID(),
        requestId: input.requestId,
        toolCallId: input.toolCallId,
        subjectId: input.subjectId,
        toolId: input.toolId,
        toolName: input.toolName,
        validatedArgs: clonedArgs,
        argsHash: hashToolArgs(clonedArgs),
        reason: input.reason,
        status: "pending",
        createdAt: now,
        expiresAt: now + ttl,
        continuation: structuredClone(input.continuation),
      };
      records.set(record.approvalId, record);
      return record;
    },

    verifyAndResolve(input) {
      const now = input.nowMs ?? Date.now();
      const rec = records.get(input.approvalId);
      if (!rec) {
        return {
          ok: false,
          status: 404,
          message: "طلب الموافقة غير موجود أو انتهت صلاحيته على الخادم.",
        };
      }
      if (rec.subjectId !== input.subjectId) {
        return {
          ok: false,
          status: 403,
          message: "غير مصرح: هذا الطلب يعود لجلسة أو مستخدم آخر.",
        };
      }
      if (rec.requestId !== input.requestId || rec.toolCallId !== input.toolCallId) {
        return {
          ok: false,
          status: 400,
          message: "بيانات ربط الموافقة (requestId / toolCallId) غير متطابقة.",
        };
      }
      if (rec.status !== "pending") {
        return {
          ok: false,
          status: 409,
          message: `تمت معالجة طلب الموافقة مسبقاً (${rec.status}). لا يمكن إعادة استخدامه.`,
        };
      }
      if (now > rec.expiresAt) {
        rec.status = "expired";
        return {
          ok: false,
          status: 410,
          message: "انتهت المهلة الزمنية لطلب الموافقة. أعد إرسال الطلب.",
        };
      }
      // تحقق تكامل المعاملات: يجب أن يطابق التجزئة المحفوظة وقت الإنشاء
      if (hashToolArgs(rec.validatedArgs) !== rec.argsHash) {
        return {
          ok: false,
          status: 409,
          message: "تم رصد تغيّر غير مصرح به في معاملات الأداة بعد طلب الموافقة.",
        };
      }

      // انتقال ذري أحادي الاستخدام قبل التنفيذ
      rec.status = input.decision === "approve" ? "consumed" : "denied";
      return {
        ok: true,
        record: rec,
        decision: input.decision,
      };
    },

    get(approvalId) {
      return records.get(approvalId);
    },

    clear() {
      records.clear();
    },
  };
}

export const defaultApprovalStore = createApprovalStore();
