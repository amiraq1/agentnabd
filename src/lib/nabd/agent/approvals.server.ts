import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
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
  /** Canonical call hashes explicitly denied by the user in this run (no re-proposing). */
  deniedCallHashes?: string[];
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
  /**
   * توقيع HMAC-SHA256 يحمل كامل حالة الموافقة (بما فيها `continuation`) بحيث
   * يستطيع أي مثيل خادم آخر استئنافها دون الوصول لذاكرة المثيل الذي أنشأها.
   */
  approvalToken: string;
}

export type VerifyApprovalResult =
  | { ok: true; record: ApprovalRecord; decision: "approve" | "deny" }
  | { ok: false; status: 400 | 403 | 404 | 409 | 410; message: string };

/** بادئة صيغة التوكن الموقّع — تغييرها يبطل كل التوكنات القديمة عمداً. */
const APPROVAL_TOKEN_VERSION = "v1";
const APPROVAL_TOKEN_MAX_CHARS = 400_000;
const APPROVAL_TOKEN_MAX_INFLATED_BYTES = 768 * 1024;
const ANTI_REPLAY_MAX_ENTRIES = 5_000;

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

// ─── Signed approval token (cross-instance continuation) ─────────────────────

interface ApprovalTokenPayload {
  approvalId: string;
  requestId: string;
  toolCallId: string;
  subjectId: string;
  toolId: string;
  toolName: string;
  argsHash: string;
  validatedArgs: Record<string, unknown>;
  reason: string;
  createdAt: number;
  exp: number;
  nonce?: string;
  continuation: AgentContinuationState;
}

function deriveApprovalKey(secret: string): Buffer {
  return createHash("sha256").update(`nabd-approval-hmac-v1:${secret}`).digest();
}

function signApprovalPayload(encodedPayload: string, key: Buffer): string {
  return createHmac("sha256", key).update(encodedPayload).digest("base64url");
}

/**
 * تسلسل الحمولة وضغطها قبل التوقيع: `continuation` يحمل تاريخ المحادثة كاملاً،
 * وضغط deflate يبقي التوكن داخل حدّ جسم طلب الموافقة (128 كيلوبايت).
 */
function encodeApprovalToken(payload: ApprovalTokenPayload, key: Buffer): string {
  const encoded = deflateRawSync(Buffer.from(JSON.stringify(payload), "utf8")).toString(
    "base64url",
  );
  return `${APPROVAL_TOKEN_VERSION}.${encoded}.${signApprovalPayload(encoded, key)}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isContinuationState(value: unknown): value is AgentContinuationState {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.requestedModelId === "string" &&
    typeof value.temperature === "number" &&
    Number.isFinite(value.temperature) &&
    typeof value.loopIndex === "number" &&
    Number.isInteger(value.loopIndex) &&
    value.loopIndex >= 0 &&
    typeof value.assistantDraft === "string" &&
    isPlainObject(value.toolPolicies) &&
    Array.isArray(value.attachments) &&
    Array.isArray(value.upstreamMessages) &&
    Array.isArray(value.pendingToolCalls) &&
    Array.isArray(value.priorToolMessages) &&
    Array.isArray(value.planSteps) &&
    (value.deniedCallHashes === undefined ||
      (Array.isArray(value.deniedCallHashes) &&
        value.deniedCallHashes.every((item) => typeof item === "string")))
  );
}

function parseApprovalTokenPayload(value: unknown): ApprovalTokenPayload | null {
  if (!isPlainObject(value)) return null;
  const strings = [
    "approvalId",
    "requestId",
    "toolCallId",
    "subjectId",
    "toolId",
    "toolName",
    "argsHash",
    "reason",
  ] as const;
  for (const key of strings) {
    if (typeof value[key] !== "string" || !(value[key] as string)) return null;
  }
  if (
    typeof value.createdAt !== "number" ||
    !Number.isFinite(value.createdAt) ||
    typeof value.exp !== "number" ||
    !Number.isFinite(value.exp) ||
    value.exp <= value.createdAt ||
    (value.nonce !== undefined && (typeof value.nonce !== "string" || !value.nonce))
  ) {
    return null;
  }
  if (!isPlainObject(value.validatedArgs) || !isContinuationState(value.continuation)) return null;
  return value as unknown as ApprovalTokenPayload;
}

type DecodeTokenResult =
  | { ok: true; payload: ApprovalTokenPayload }
  | { ok: false; reason: "malformed" | "signature" };

function decodeApprovalToken(token: string, key: Buffer): DecodeTokenResult {
  const trimmed = token.trim();
  if (!trimmed || trimmed.length > APPROVAL_TOKEN_MAX_CHARS) {
    return { ok: false, reason: "malformed" };
  }
  const parts = trimmed.split(".");
  if (parts.length !== 3 || parts[0] !== APPROVAL_TOKEN_VERSION) {
    return { ok: false, reason: "malformed" };
  }
  const encoded = parts[1] ?? "";
  const providedSig = parts[2] ?? "";
  if (!encoded || !providedSig) return { ok: false, reason: "malformed" };

  // التحقق من التوقيع قبل فكّ الضغط: لا نضخّم بيانات غير موقّعة أبداً.
  const expectedSig = Buffer.from(signApprovalPayload(encoded, key), "utf8");
  const providedBuf = Buffer.from(providedSig, "utf8");
  if (
    expectedSig.length !== providedBuf.length ||
    !timingSafeEqual(expectedSig, providedBuf)
  ) {
    return { ok: false, reason: "signature" };
  }

  let json: string;
  try {
    json = inflateRawSync(Buffer.from(encoded, "base64url"), {
      maxOutputLength: APPROVAL_TOKEN_MAX_INFLATED_BYTES,
    }).toString("utf8");
  } catch {
    return { ok: false, reason: "malformed" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const payload = parseApprovalTokenPayload(parsed);
  if (!payload) return { ok: false, reason: "malformed" };
  return { ok: true, payload };
}

/**
 * المادة السرّية لتوقيع الموافقات.
 *
 * يجب أن تكون **متطابقة على كل مثيلات الخادم** لتعمل الموافقة عبرهم، لذلك تُقرأ
 * من البيئة (`NABD_APPROVAL_SECRET` أو `NABD_SESSION_SECRET` أو رمز الوصول
 * الإلزامي أصلاً). بدون أي منها (تطوير محلي فقط) يُولَّد سرّ عشوائي لكل عملية،
 * وتظل الموافقات صالحة داخل المثيل الواحد.
 */
function resolveApprovalSecret(explicit?: string): { secret: string; shared: boolean } {
  const fromOption = explicit?.trim();
  if (fromOption) return { secret: fromOption, shared: true };
  const fromEnv =
    process.env.NABD_APPROVAL_SECRET?.trim() ||
    process.env.NABD_SESSION_SECRET?.trim() ||
    process.env.NABD_ACCESS_TOKEN?.trim();
  if (fromEnv) return { secret: fromEnv, shared: true };
  return { secret: randomBytes(32).toString("hex"), shared: false };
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
    /** توقيع أنشأه مثيل خادم آخر — يسمح بالاستئناف عند غياب السجل المحلي. */
    approvalToken?: string;
    nowMs?: number;
  }): VerifyApprovalResult;
  get(approvalId: string): ApprovalRecord | undefined;
  /** Invalidate all pending approvals belonging to a cancelled/disconnected run. */
  invalidateRun(requestId: string): number;
  clear(): void;
  /** هل السرّ مشترك بين المثيلات (بيئة مضبوطة) أم عشوائي لهذه العملية فقط؟ */
  readonly crossInstance: boolean;
}

export interface ApprovalStoreOptions {
  maxRecords?: number;
  /** سرّ التوقيع؛ افتراضياً من البيئة (NABD_APPROVAL_SECRET → NABD_SESSION_SECRET → NABD_ACCESS_TOKEN). */
  secret?: string;
}

/**
 * مخزن بوابات الموافقة على الخادم (NABD-001).
 *
 * البوابة تعمل عبر مثيلات Serverless متعددة **بلا قاعدة بيانات**: كل سجل يحمل
 * توكن موقّعاً بـ HMAC-SHA256 يحتوي `approvalId`, `requestId`, `toolCallId`,
 * `subjectId`, `toolId`, `argsHash`, `validatedArgs`, `continuation` و`exp`
 * (مهلة 5 دقائق). المثيل B يتحقق من التوقيع والهوية وتجزئة المعاملات والمهلة
 * مباشرة من التوكن، فلا تُفقد الموافقة لأن مثيلاً آخر أنشأها.
 *
 * منع إعادة الاستخدام محلي لكل مثيل (approvalId يُستهلك مرة واحدة في هذا
 * المثيل)؛ و`exp` القصير هو الحد الأعلى لعمر التوكن على مستوى النشر كله.
 */
export function createApprovalStore(
  options: ApprovalStoreOptions | number = {},
): ApprovalStore {
  const config: ApprovalStoreOptions =
    typeof options === "number" ? { maxRecords: options } : options;
  const maxRecords = config.maxRecords ?? 500;
  const { secret, shared } = resolveApprovalSecret(config.secret);
  const key = deriveApprovalKey(secret);

  if (
    !shared &&
    (process.env.NODE_ENV === "production" || process.env.VERCEL === "1")
  ) {
    console.error(
      "[approvals] no shared approval secret configured (NABD_APPROVAL_SECRET / NABD_SESSION_SECRET / NABD_ACCESS_TOKEN): a signed approval will not be accepted by another serverless instance.",
    );
  } else if (
    shared &&
    secret.length < 16 &&
    (process.env.NODE_ENV === "production" || process.env.VERCEL === "1")
  ) {
    console.warn(
      "[approvals] approval secret is shorter than 16 characters; configure a strong NABD_APPROVAL_SECRET.",
    );
  }

  const records = new Map<string, ApprovalRecord>();
  /** منع إعادة الاستخدام: approvalId → انتهاء صلاحيته (ms). */
  const consumed = new Map<string, number>();

  const pruneConsumed = (now: number) => {
    for (const [id, exp] of consumed) {
      if (exp + 60_000 <= now) consumed.delete(id);
    }
    while (consumed.size >= ANTI_REPLAY_MAX_ENTRIES) {
      const oldestKey = consumed.keys().next().value;
      if (oldestKey === undefined) break;
      consumed.delete(oldestKey);
    }
  };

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
    pruneConsumed(now);
  };

  /** يتحقق من توقيع أنشأه مثيل آخر ويبني سجلاً مكافئاً. */
  const resolveFromToken = (input: {
    approvalId: string;
    requestId: string;
    toolCallId: string;
    subjectId: string;
    decision: "approve" | "deny";
    approvalToken: string;
    nowMs: number;
  }): VerifyApprovalResult => {
    const decoded = decodeApprovalToken(input.approvalToken, key);
    if (!decoded.ok) {
      if (decoded.reason === "signature") {
        return {
          ok: false,
          status: 403,
          message: "توقيع الموافقة غير صالح: لا يمكن قبول طلب معدّل أو مزوّر.",
        };
      }
      return {
        ok: false,
        status: 400,
        message: "توكن الموافقة غير صالح أو تالف.",
      };
    }

    const payload = decoded.payload;
    if (payload.subjectId !== input.subjectId) {
      return {
        ok: false,
        status: 403,
        message: "غير مصرح: هذا الطلب يعود لجلسة أو مستخدم آخر.",
      };
    }
    if (
      payload.approvalId !== input.approvalId ||
      payload.requestId !== input.requestId ||
      payload.toolCallId !== input.toolCallId
    ) {
      return {
        ok: false,
        status: 400,
        message: "بيانات ربط الموافقة (approvalId / requestId / toolCallId) غير متطابقة.",
      };
    }
    if (input.nowMs > payload.exp) {
      return {
        ok: false,
        status: 410,
        message: "انتهت المهلة الزمنية لطلب الموافقة. أعد إرسال الطلب.",
      };
    }
    if (hashToolArgs(payload.validatedArgs) !== payload.argsHash) {
      return {
        ok: false,
        status: 409,
        message: "تم رصد تغيّر غير مصرح به في معاملات الأداة بعد طلب الموافقة.",
      };
    }
    if (consumed.has(payload.approvalId)) {
      return {
        ok: false,
        status: 409,
        message: "تمت معالجة طلب الموافقة مسبقاً (consumed). لا يمكن إعادة استخدامه.",
      };
    }

    consumed.set(payload.approvalId, payload.exp);
    const record: ApprovalRecord = {
      approvalId: payload.approvalId,
      requestId: payload.requestId,
      toolCallId: payload.toolCallId,
      subjectId: payload.subjectId,
      toolId: payload.toolId,
      toolName: payload.toolName,
      validatedArgs: payload.validatedArgs,
      argsHash: payload.argsHash,
      reason: payload.reason,
      status: input.decision === "approve" ? "consumed" : "denied",
      createdAt: payload.createdAt,
      expiresAt: payload.exp,
      continuation: payload.continuation,
      approvalToken: input.approvalToken.trim(),
    };
    return { ok: true, record, decision: input.decision };
  };

  return {
    crossInstance: shared,

    create(input) {
      const now = input.nowMs ?? Date.now();
      prune(now);
      const ttl = input.ttlMs ?? APPROVAL_TTL_MS;
      const clonedArgs = structuredClone(input.validatedArgs);
      const argsHash = hashToolArgs(clonedArgs);
      const approvalId = randomUUID();
      const expiresAt = now + ttl;
      const reason = input.reason;
      const continuation = structuredClone(input.continuation);
      const nonce = randomBytes(12).toString("base64url");
      const approvalToken = encodeApprovalToken(
        {
          approvalId,
          requestId: input.requestId,
          toolCallId: input.toolCallId,
          subjectId: input.subjectId,
          toolId: input.toolId,
          toolName: input.toolName,
          argsHash,
          validatedArgs: clonedArgs,
          reason,
          createdAt: now,
          exp: expiresAt,
          nonce,
          continuation,
        },
        key,
      );
      const record: ApprovalRecord = {
        approvalId,
        requestId: input.requestId,
        toolCallId: input.toolCallId,
        subjectId: input.subjectId,
        toolId: input.toolId,
        toolName: input.toolName,
        validatedArgs: clonedArgs,
        argsHash,
        reason,
        status: "pending",
        createdAt: now,
        expiresAt,
        continuation,
        approvalToken,
      };
      records.set(record.approvalId, record);
      return record;
    },

    verifyAndResolve(input) {
      const now = input.nowMs ?? Date.now();
      pruneConsumed(now);
      const rec = records.get(input.approvalId);
      if (!rec) {
        // لا سجل محلي: مثيل خادم آخر أنشأ الموافقة — يلزم توكن موقّع.
        if (input.approvalToken) {
          return resolveFromToken({
            approvalId: input.approvalId,
            requestId: input.requestId,
            toolCallId: input.toolCallId,
            subjectId: input.subjectId,
            decision: input.decision,
            approvalToken: input.approvalToken,
            nowMs: now,
          });
        }
        return {
          ok: false,
          status: 404,
          message: "طلب الموافقة غير موجود أو انتهت صلاحيته على الخادم.",
        };
      }
      if (input.approvalToken) {
        const decoded = decodeApprovalToken(input.approvalToken, key);
        if (!decoded.ok) {
          return {
            ok: false,
            status: decoded.reason === "signature" ? 403 : 400,
            message:
              decoded.reason === "signature"
                ? "توقيع الموافقة غير صالح: لا يمكن قبول طلب معدّل أو مزوّر."
                : "توكن الموافقة غير صالح أو تالف.",
          };
        }
        if (
          decoded.payload.approvalId !== rec.approvalId ||
          decoded.payload.requestId !== rec.requestId ||
          decoded.payload.toolCallId !== rec.toolCallId ||
          decoded.payload.subjectId !== rec.subjectId
        ) {
          return {
            ok: false,
            status: 400,
            message: "بيانات توكن الموافقة لا تطابق السجل المطلوب.",
          };
        }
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
      consumed.set(rec.approvalId, rec.expiresAt);
      return {
        ok: true,
        record: rec,
        decision: input.decision,
      };
    },

    get(approvalId) {
      return records.get(approvalId);
    },

    invalidateRun(requestId) {
      let count = 0;
      for (const rec of records.values()) {
        if (rec.requestId === requestId && rec.status === "pending") {
          rec.status = "denied";
          consumed.set(rec.approvalId, rec.expiresAt);
          count += 1;
        }
      }
      return count;
    },

    clear() {
      records.clear();
      consumed.clear();
    },
  };
}

export const defaultApprovalStore = createApprovalStore();
