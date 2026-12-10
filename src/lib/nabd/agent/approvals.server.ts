import { createHash, randomBytes } from "node:crypto";
import { getSql, type Sql } from "../../db.ts";
import type { PlanStep, Policy } from "../catalog.ts";
import type { UpstreamMessage } from "../chat.server.ts";
import { APPROVAL_TTL_MS } from "../limits.ts";
import { isGithubWriteAction } from "./github-write.server.ts";
import {
  SecretGateBlockedError,
  prepareGithubWritePayload,
  scanTextForSecrets,
  type GithubWriteArgsLike,
} from "./secret-gate.server.ts";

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
  toolMetadataHash?: string;
  reason: string;
  status: ApprovalStatus;
  createdAt: number;
  expiresAt: number;
  continuation: AgentContinuationState;
}

export type VerifyApprovalResult =
  | { ok: true; record: ApprovalRecord; decision: "approve" | "deny" }
  | { ok: false; status: 400 | 403 | 404 | 409 | 410; message: string; errorCode?: string };

interface StoredApprovalState {
  approvalId: string;
  requestId: string;
  toolCallId: string;
  subjectId: string;
  toolId: string;
  toolName: string;
  validatedArgs: Record<string, unknown>;
  toolMetadataHash?: string;
  reason: string;
  createdAt: number;
  expiresAt: number;
  continuation: AgentContinuationState;
}

const DEFAULT_CONSUMED_RETENTION_MS = 60 * 60_000;
const DEFAULT_CLEANUP_INTERVAL_MS = 60_000;
const OPPORTUNISTIC_EXPIRY_GRACE_MS = 5 * 60_000;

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

function parseStoredState(raw: unknown): StoredApprovalState | null {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isPlainObject(parsed)) return null;
  const requiredStrings = [
    "approvalId",
    "requestId",
    "toolCallId",
    "subjectId",
    "toolId",
    "toolName",
    "reason",
  ] as const;
  for (const key of requiredStrings) {
    if (typeof parsed[key] !== "string" || !(parsed[key] as string)) return null;
  }
  if (
    typeof parsed.createdAt !== "number" ||
    !Number.isFinite(parsed.createdAt) ||
    typeof parsed.expiresAt !== "number" ||
    !Number.isFinite(parsed.expiresAt) ||
    !isPlainObject(parsed.validatedArgs) ||
    (parsed.toolMetadataHash !== undefined && typeof parsed.toolMetadataHash !== "string") ||
    !isContinuationState(parsed.continuation)
  ) {
    return null;
  }
  return parsed as unknown as StoredApprovalState;
}

function assertNoSecretsBeforePersistence(input: {
  toolId: string;
  validatedArgs: Record<string, unknown>;
  reason: string;
  continuation: AgentContinuationState;
  env?: NodeJS.ProcessEnv;
}): void {
  const env = input.env ?? process.env;
  if (input.toolId === "github" && isGithubWriteAction(input.validatedArgs)) {
    const gated = prepareGithubWritePayload(input.validatedArgs as GithubWriteArgsLike, env);
    if (!gated.ok) {
      throw new SecretGateBlockedError(
        gated.failure.errorCode,
        gated.failure.rule,
        gated.failure.summary,
      );
    }
  }
  const fields = [
    JSON.stringify(input.validatedArgs),
    input.reason,
    ...input.continuation.pendingToolCalls.map((tc) => tc.arguments),
  ];
  for (const field of fields) {
    const scan = scanTextForSecrets(field, env);
    if (!scan.ok) {
      const ruleTag = scan.encoding === "direct" ? scan.rule : `${scan.encoding}:${scan.rule}`;
      throw new SecretGateBlockedError(
        "secret_in_content",
        ruleTag,
        `تم رفض تخزين الموافقة لاحتوائها على سرّ محظور (${ruleTag})`,
      );
    }
  }
}

export interface ApprovalStore {
  create(input: {
    requestId: string;
    toolCallId: string;
    subjectId: string;
    toolId: string;
    toolName: string;
    validatedArgs: Record<string, unknown>;
    toolMetadataHash?: string;
    reason: string;
    continuation: AgentContinuationState;
    env?: NodeJS.ProcessEnv;
    nowMs?: number;
    ttlMs?: number;
  }): Promise<ApprovalRecord>;
  verifyAndResolve(input: {
    approvalId: string;
    requestId: string;
    toolCallId: string;
    subjectId: string;
    decision: "approve" | "deny";
  }): Promise<VerifyApprovalResult>;
  get(approvalId: string): Promise<ApprovalRecord | undefined>;
  /**
   * Invalidate all pending approvals belonging to a cancelled/disconnected run.
   *
   * NABD-204: `requestId` alone is not a unique key across subjects — two users
   * can (in principle) produce the same run id, and the previous implementation
   * scanned *every* pending row for *every* user before filtering in JS. Pass
   * `subjectId` to scope the invalidation to one user via a single indexed
   * UPDATE. Callers that omit it keep the old, broader behaviour, but they also
   * cross user boundaries.
   */
  invalidateRun(requestId: string, subjectId?: string): Promise<number>;
  /** Delete expired or aged consumed approvals from the database. */
  cleanup(options?: { consumedRetentionMs?: number }): Promise<number>;
  clear(): Promise<void>;
  /** DB-backed store is always shared across serverless instances. */
  readonly crossInstance: boolean;
}

export interface ApprovalStoreOptions {
  sql?: Sql | (() => Promise<Sql>);
  defaultTtlMs?: number;
  cleanupIntervalMs?: number;
  consumedRetentionMs?: number;
}

/**
 * Delete expired rows (`expires_at < now()`) and old consumed rows from `approvals`.
 */
export async function cleanupExpiredApprovals(
  sqlOrLoader?: Sql | (() => Promise<Sql>),
  options?: { consumedRetentionMs?: number; expiryGraceMs?: number },
): Promise<number> {
  const sql =
    typeof sqlOrLoader === "function" && !("query" in sqlOrLoader)
      ? await sqlOrLoader()
      : sqlOrLoader
        ? (sqlOrLoader as Sql)
        : await getSql();
  const consumedRetentionMs = Math.max(
    0,
    Math.floor(options?.consumedRetentionMs ?? DEFAULT_CONSUMED_RETENTION_MS),
  );
  const expiryGraceMs = Math.max(0, Math.floor(options?.expiryGraceMs ?? 0));

  const rows = await sql.query<{ id: string }>(
    `DELETE FROM approvals
     WHERE expires_at < (now() - ($1::text || ' milliseconds')::interval)
        OR (consumed_at IS NOT NULL AND consumed_at < (now() - ($2::text || ' milliseconds')::interval))
     RETURNING id`,
    [String(expiryGraceMs), String(consumedRetentionMs)],
  );
  return rows.length;
}

/**
 * Schedule periodic cleanup of expired/old consumed rows on long-running servers.
 */
export function startApprovalCleanupSchedule(options?: {
  sql?: Sql | (() => Promise<Sql>);
  intervalMs?: number;
  consumedRetentionMs?: number;
  onError?: (err: unknown) => void;
}): { stop: () => void } {
  const intervalMs = Math.max(1_000, options?.intervalMs ?? 5 * 60_000);
  const timer = setInterval(() => {
    void cleanupExpiredApprovals(options?.sql, {
      consumedRetentionMs: options?.consumedRetentionMs,
    }).catch((err) => {
      options?.onError?.(err);
    });
  }, intervalMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  return {
    stop: () => clearInterval(timer),
  };
}

/**
 * Server-side DB-backed approval store with atomic single-use SQL consumption.
 */
export function createApprovalStore(options: ApprovalStoreOptions = {}): ApprovalStore {
  const defaultTtlMs = options.defaultTtlMs ?? APPROVAL_TTL_MS;
  const cleanupIntervalMs = options.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS;
  const consumedRetentionMs = options.consumedRetentionMs ?? DEFAULT_CONSUMED_RETENTION_MS;
  let lastCleanupAt = 0;

  const resolveSql = async (): Promise<Sql> => {
    if (!options.sql) return getSql();
    if (typeof options.sql === "function" && !("query" in options.sql)) {
      return (options.sql as () => Promise<Sql>)();
    }
    return options.sql as Sql;
  };

  return {
    crossInstance: true,

    async create(input) {
      const clonedArgs = structuredClone(input.validatedArgs);
      const continuation = structuredClone(input.continuation);

      // Gate ordering: run secret & path gate BEFORE inserting any row into `approvals`.
      assertNoSecretsBeforePersistence({
        toolId: input.toolId,
        validatedArgs: clonedArgs,
        reason: input.reason,
        continuation,
        env: input.env,
      });

      const sql = await resolveSql();
      const now = Date.now();
      if (cleanupIntervalMs > 0 && now - lastCleanupAt >= cleanupIntervalMs) {
        lastCleanupAt = now;
        await cleanupExpiredApprovals(sql, {
          consumedRetentionMs,
          expiryGraceMs: OPPORTUNISTIC_EXPIRY_GRACE_MS,
        }).catch(() => {});
      }

      const ttl = input.ttlMs ?? defaultTtlMs;
      const approvalId = randomBytes(16).toString("hex");
      const argsHash = hashToolArgs(clonedArgs);
      const createdAt = input.nowMs ?? now;
      const expiresAt = createdAt + ttl;
      const expiresIso = new Date(now + ttl).toISOString();

      const statePayload: StoredApprovalState = {
        approvalId,
        requestId: input.requestId,
        toolCallId: input.toolCallId,
        subjectId: input.subjectId,
        toolId: input.toolId,
        toolName: input.toolName,
        validatedArgs: clonedArgs,
        ...(input.toolMetadataHash ? { toolMetadataHash: input.toolMetadataHash } : {}),
        reason: input.reason,
        createdAt,
        expiresAt,
        continuation,
      };

      await sql.query(
        `INSERT INTO approvals (id, user_id, request_id, args_hash, state, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz)`,
        [
          approvalId,
          input.subjectId,
          input.requestId,
          argsHash,
          JSON.stringify(statePayload),
          expiresIso,
        ],
      );

      return {
        ...statePayload,
        argsHash,
        status: "pending",
      };
    },

    async verifyAndResolve(input) {
      const approvalId = input.approvalId.trim();
      const subjectId = input.subjectId.trim();
      if (!approvalId || !subjectId) {
        return {
          ok: false,
          status: 400,
          message: "بيانات الموافقة غير مكتملة.",
        };
      }

      const sql = await resolveSql();

      // Atomic at-most-once consumption in a single SQL statement.
      const updated = await sql.query<{ state: unknown; args_hash: string }>(
        `UPDATE approvals
         SET consumed_at = now()
         WHERE id = $1
           AND user_id = $2
           AND consumed_at IS NULL
           AND expires_at > now()
         RETURNING state, args_hash`,
        [approvalId, subjectId],
      );

      const row = updated[0];
      if (!row) {
        const diagRows = await sql.query<{
          user_id: string;
          consumed_at: unknown;
          is_expired: boolean;
        }>(
          `SELECT user_id, consumed_at, (expires_at <= now()) AS is_expired
           FROM approvals
           WHERE id = $1`,
          [approvalId],
        );
        const diag = diagRows[0];
        if (!diag) {
          return {
            ok: false,
            status: 404,
            message: "طلب الموافقة غير موجود أو انتهت صلاحيته على الخادم.",
          };
        }
        if (diag.user_id !== subjectId) {
          return {
            ok: false,
            status: 403,
            message: "غير مصرح: هذا الطلب يعود لجلسة أو مستخدم آخر.",
          };
        }
        if (diag.consumed_at !== null && diag.consumed_at !== undefined) {
          return {
            ok: false,
            status: 409,
            message: "تمت معالجة طلب الموافقة مسبقاً (consumed). استُهلكت الموافقة وتلزم موافقة جديدة.",
          };
        }
        if (diag.is_expired) {
          return {
            ok: false,
            status: 410,
            message: "انتهت المهلة الزمنية لطلب الموافقة. أعد إرسال الطلب للحصول على موافقة جديدة.",
          };
        }
        return {
          ok: false,
          status: 409,
          message: "تعذّر قبول طلب الموافقة. اطلب موافقة جديدة.",
        };
      }

      const state = parseStoredState(row.state);
      if (!state) {
        return {
          ok: false,
          status: 409,
          errorCode: "invalid_stored_state",
          message: "حالة الموافقة المخزّنة على الخادم غير صالحة؛ استُهلك الطلب وتلزم موافقة جديدة.",
        };
      }

      if (state.requestId !== input.requestId || state.toolCallId !== input.toolCallId) {
        return {
          ok: false,
          status: 400,
          message:
            "بيانات ربط الموافقة (requestId / toolCallId) غير متطابقة؛ استُهلك الطلب وتلزم موافقة جديدة.",
        };
      }

      // Verify stored args_hash strictly matches canonical hash of state.validatedArgs.
      if (!row.args_hash || hashToolArgs(state.validatedArgs) !== row.args_hash) {
        return {
          ok: false,
          status: 409,
          errorCode: "args_hash_mismatch",
          message:
            "تم رصد عدم تطابق بصمة المعاملات (args_hash) في حالة الخادم؛ أُوقف التنفيذ واستُهلكت الموافقة وتلزم موافقة جديدة.",
        };
      }

      const record: ApprovalRecord = {
        approvalId: state.approvalId,
        requestId: state.requestId,
        toolCallId: state.toolCallId,
        subjectId: state.subjectId,
        toolId: state.toolId,
        toolName: state.toolName,
        validatedArgs: state.validatedArgs,
        argsHash: row.args_hash,
        ...(state.toolMetadataHash ? { toolMetadataHash: state.toolMetadataHash } : {}),
        reason: state.reason,
        status: input.decision === "approve" ? "consumed" : "denied",
        createdAt: state.createdAt,
        expiresAt: state.expiresAt,
        continuation: state.continuation,
      };
      return { ok: true, record, decision: input.decision };
    },

    async get(approvalId) {
      const sql = await resolveSql();
      const rows = await sql.query<{
        id: string;
        user_id: string;
        args_hash: string;
        state: unknown;
        consumed_at: unknown;
        is_expired: boolean;
      }>(
        `SELECT id, user_id, args_hash, state, consumed_at, (expires_at <= now()) AS is_expired
         FROM approvals
         WHERE id = $1`,
        [approvalId],
      );
      const row = rows[0];
      if (!row) return undefined;
      const state = parseStoredState(row.state);
      if (!state) return undefined;
      const status: ApprovalStatus =
        row.consumed_at !== null && row.consumed_at !== undefined
          ? "consumed"
          : row.is_expired
            ? "expired"
            : "pending";
      return {
        ...state,
        argsHash: row.args_hash,
        status,
      };
    },

    async invalidateRun(requestId, subjectId) {
      const sql = await resolveSql();
      // NABD-204/G6: single indexed UPDATE scoped by (request_id, user_id).
      // The partial index approvals_request_id_user_id_pending_idx covers this
      // predicate exactly, so no row outside the run is ever read.
      if (subjectId) {
        const updated = await sql.query<{ id: string }>(
          `UPDATE approvals
           SET consumed_at = now()
           WHERE request_id = $1
             AND user_id = $2
             AND consumed_at IS NULL
           RETURNING id`,
          [requestId, subjectId],
        );
        return updated.length;
      }

      // Legacy path: no subject supplied, so every subject's rows with this run
      // id are invalidated. Still indexed on request_id — never a full scan.
      const updated = await sql.query<{ id: string }>(
        `UPDATE approvals
         SET consumed_at = now()
         WHERE request_id = $1
           AND consumed_at IS NULL
         RETURNING id`,
        [requestId],
      );
      return updated.length;
    },

    async cleanup(cleanupOpts) {
      const sql = await resolveSql();
      return cleanupExpiredApprovals(sql, {
        consumedRetentionMs: cleanupOpts?.consumedRetentionMs ?? consumedRetentionMs,
        expiryGraceMs: 0,
      });
    },

    async clear() {
      const sql = await resolveSql();
      await sql.query("DELETE FROM approvals");
    },
  };
}

export const defaultApprovalStore = createApprovalStore();
