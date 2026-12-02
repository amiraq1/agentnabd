import { sanitizeErrorText } from "../chat.server.ts";
import { utf8ByteLength, truncateUtf8Safe } from "../context.ts";
import {
  DEFAULT_TOOL_TIMEOUT_MS,
  MAX_AGENT_CONCURRENCY,
  MAX_AGENT_LOOPS,
  MAX_AGENT_TOOL_CALLS,
  MAX_AGENT_TOTAL_RETRIES,
  MAX_TOOL_REPAIR_ATTEMPTS,
  MAX_TOOL_RESULT_BYTES,
  MAX_TOOL_RETRIES_PER_CALL,
  MAX_TOOL_TIMEOUT_MS,
  MAX_TOTAL_TOOL_OUTPUT_BYTES,
  TOTAL_REQUEST_DEADLINE_MS,
} from "../limits.ts";

// ─── Execution Lifecycle State Machine ──────────────────────────────────────

export type ToolExecutionState =
  | "PENDING"
  | "VALIDATING"
  | "AWAITING_APPROVAL"
  | "RUNNING"
  | "SUCCEEDED"
  | "FAILED"
  | "DENIED"
  | "CANCELLED"
  | "TIMED_OUT";

export const ALLOWED_STATE_TRANSITIONS: Record<ToolExecutionState, readonly ToolExecutionState[]> = {
  PENDING: ["VALIDATING", "DENIED", "FAILED", "CANCELLED"],
  VALIDATING: ["AWAITING_APPROVAL", "RUNNING", "FAILED", "DENIED", "CANCELLED"],
  AWAITING_APPROVAL: ["RUNNING", "DENIED", "CANCELLED", "TIMED_OUT"],
  RUNNING: ["SUCCEEDED", "FAILED", "CANCELLED", "TIMED_OUT"],
  SUCCEEDED: [],
  FAILED: [],
  DENIED: [],
  CANCELLED: [],
  TIMED_OUT: [],
};

export function transitionExecutionState(
  from: ToolExecutionState,
  to: ToolExecutionState,
): ToolExecutionState {
  const allowed = ALLOWED_STATE_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw new Error(`Illegal tool execution state transition: ${from} -> ${to}`);
  }
  return to;
}

// ─── Discriminated Tool Result Envelope ─────────────────────────────────────

export type ToolResultStatus =
  | "success"
  | "partial"
  | "empty"
  | "invalid_output"
  | "denied"
  | "timed_out"
  | "unavailable"
  | "failed"
  | "cancelled";

export type ToolErrorOrigin = "validation" | "policy" | "transport" | "tool" | "timeout";

export interface ToolResultEnvelope {
  executionId: string;
  toolCallId: string;
  toolId: string;
  source: string;
  status: ToolResultStatus;
  ok: boolean;
  summary: string;
  data?: unknown;
  error?: {
    code: string;
    origin: ToolErrorOrigin;
    retryable: boolean;
    message: string;
  };
  truncation: {
    truncated: boolean;
    originalBytes: number;
    keptBytes: number;
  };
  timing: {
    startedAt: number;
    endedAt: number;
    durationMs: number;
  };
  guidance: string;
  cached?: boolean;
  summarized?: boolean;
}

export function getStatusGuidance(
  status: ToolResultStatus,
  options?: { sideEffecting?: boolean },
): string {
  switch (status) {
    case "success":
      return "";
    case "partial":
      return "تم إرجاع جزء من البيانات فقط؛ اعتمد فقط على ما ظهر ولا تفترض البقية.";
    case "empty":
      return "لم يُعثر على نتائج مطابقة أو المحتوى فارغ؛ أبلغ المستخدم بذلك بوضوح ولا تختلق بيانات.";
    case "invalid_output":
      return "أعادت الأداة مخرجاً غير صالح أو مخالفاً للمخطط؛ لا تعدّها مهمة منجزة.";
    case "denied":
      return "رُفض تنفيذ هذه الأداة أو مُنع وفق الصلاحيات؛ لا تعد اقتراح نفس الاستدعاء في هذه الجلسة وقدّم بديلاً آمناً.";
    case "timed_out":
      return options?.sideEffecting
        ? "انتهت مهلة تنفيذ أداة ذات أثر جانبي — النتيجة غير مؤكدة (unknown outcome)؛ لا تعد المحاولة تلقائياً وأبلغ المستخدم."
        : "انتهت مهلة تنفيذ الأداة قبل اكتمال الاستجابة؛ أبلغ المستخدم أو جرّب نطاقاً أصغر.";
    case "unavailable":
      return "الأداة غير متاحة أو غير مهيأة حالياً؛ استخدم أداة بديلة متاحة أو وضّح القيد للمستخدم.";
    case "cancelled":
      return "أُلغي تنفيذ الأداة بناءً على طلب الإيقاف أو قطع الاتصال.";
    case "failed":
    default:
      return "فشل تنفيذ الأداة؛ تحقّق من سبب الخطأ أو أصلح المعاملات إن أمكن.";
  }
}

export function mapToolStatusToStepStatus(
  status: ToolResultStatus,
): "done" | "denied" | "stopped" {
  if (status === "success" || status === "partial" || status === "empty") {
    return "done";
  }
  if (status === "cancelled") {
    return "stopped";
  }
  return "denied";
}

// ─── Bounded UTF-8 & Valid-JSON Truncation ──────────────────────────────────

export function boundEnvelopeData(
  data: unknown,
  maxBytes: number,
  env?: NodeJS.ProcessEnv,
): {
  data: unknown;
  truncation: { truncated: boolean; originalBytes: number; keptBytes: number };
} {
  if (data === undefined) {
    return { data: undefined, truncation: { truncated: false, originalBytes: 0, keptBytes: 0 } };
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(data);
  } catch {
    return {
      data: { _error: "Unserializable tool payload" },
      truncation: { truncated: true, originalBytes: 0, keptBytes: 38 },
    };
  }

  const scrubbed = sanitizeErrorText(serialized, Math.max(serialized.length, maxBytes), env);
  const originalBytes = utf8ByteLength(scrubbed);
  if (originalBytes <= maxBytes) {
    try {
      return {
        data: JSON.parse(scrubbed),
        truncation: { truncated: false, originalBytes, keptBytes: originalBytes },
      };
    } catch {
      return {
        data,
        truncation: { truncated: false, originalBytes, keptBytes: originalBytes },
      };
    }
  }

  // If array, preserve as many complete leading elements as fit cleanly inside maxBytes.
  if (Array.isArray(data)) {
    const keptItems: unknown[] = [];
    for (const item of data) {
      const candidate = [...keptItems, item];
      if (utf8ByteLength(JSON.stringify({ items: candidate, truncated: true })) > maxBytes) {
        break;
      }
      keptItems.push(item);
    }
    if (keptItems.length > 0) {
      const wrapper = {
        _truncated: true,
        totalItems: data.length,
        keptItems: keptItems.length,
        items: keptItems,
      };
      const keptBytes = utf8ByteLength(JSON.stringify(wrapper));
      return {
        data: wrapper,
        truncation: { truncated: true, originalBytes, keptBytes },
      };
    }
  }

  // Deterministic UTF-8 safe preview wrapper so truncated output remains 100% valid JSON.
  const previewBudget = Math.max(64, maxBytes - 128);
  const preview = truncateUtf8Safe(scrubbed, previewBudget, previewBudget).text;
  const wrapped = {
    _truncated: true,
    preview,
    originalBytes,
  };
  const keptBytes = utf8ByteLength(JSON.stringify(wrapped));
  return {
    data: wrapped,
    truncation: { truncated: true, originalBytes, keptBytes },
  };
}

export function buildToolResultEnvelope(input: {
  executionId: string;
  toolCallId: string;
  toolId: string;
  source: string;
  status: ToolResultStatus;
  summary: string;
  data?: unknown;
  error?: {
    code: string;
    origin: ToolErrorOrigin;
    retryable: boolean;
    message: string;
  };
  startedAt: number;
  endedAt: number;
  maxResultBytes: number;
  sideEffecting?: boolean;
  cached?: boolean;
  env?: NodeJS.ProcessEnv;
}): ToolResultEnvelope {
  const ok =
    input.status === "success" || input.status === "partial" || input.status === "empty";
  const safeSummary = sanitizeErrorText(input.summary, 400, input.env);
  const safeError = input.error
    ? {
        ...input.error,
        message: sanitizeErrorText(input.error.message, 400, input.env),
      }
    : undefined;
  const bounded = boundEnvelopeData(
    input.data,
    Math.max(256, input.maxResultBytes - 512),
    input.env,
  );
  return {
    executionId: input.executionId,
    toolCallId: input.toolCallId,
    toolId: input.toolId,
    source: input.source,
    status: input.status,
    ok,
    summary: safeSummary,
    ...(bounded.data !== undefined ? { data: bounded.data } : {}),
    ...(safeError ? { error: safeError } : {}),
    truncation: bounded.truncation,
    timing: {
      startedAt: input.startedAt,
      endedAt: input.endedAt,
      durationMs: Math.max(0, input.endedAt - input.startedAt),
    },
    guidance: getStatusGuidance(input.status, { sideEffecting: input.sideEffecting }),
    ...(input.cached ? { cached: true } : {}),
  };
}

/**
 * Compact projection returned to the model (`role: "tool"`). Strips transport
 * internal stack/timing noise while keeping status, provenance, data, error, and guidance.
 */
export function projectEnvelopeForModel(envelope: ToolResultEnvelope): {
  ok: boolean;
  status: ToolResultStatus;
  executionId: string;
  source: string;
  summary: string;
  data?: unknown;
  error?: { code: string; origin: ToolErrorOrigin; retryable: boolean; error: string };
  guidance?: string;
  truncation?: { truncated: boolean; originalBytes: number; keptBytes: number };
  cached?: boolean;
} {
  return {
    ok: envelope.ok,
    status: envelope.status,
    executionId: envelope.executionId,
    source: envelope.source,
    summary: envelope.summary,
    ...(envelope.data !== undefined ? { data: envelope.data } : {}),
    ...(envelope.error
      ? {
          error: {
            code: envelope.error.code,
            origin: envelope.error.origin,
            retryable: envelope.error.retryable,
            // Preserve `error` string cleanly for existing model/test consumers.
            error: envelope.error.message,
          },
        }
      : {}),
    ...(envelope.guidance ? { guidance: envelope.guidance } : {}),
    ...(envelope.truncation.truncated ? { truncation: envelope.truncation } : {}),
    ...(envelope.cached ? { cached: true } : {}),
  };
}

// ─── Validated Agent Budgets & Flags ─────────────────────────────────────────

export interface AgentBudgetsConfig {
  maxTurns?: number;
  maxToolCalls?: number;
  maxConcurrency?: number;
  defaultToolTimeoutMs?: number;
  maxToolTimeoutMs?: number;
  runDeadlineMs?: number;
  maxResultBytes?: number;
  maxTotalToolOutputBytes?: number;
  maxRetriesPerCall?: number;
  maxTotalRetries?: number;
  maxRepairAttemptsPerTool?: number;
  enableParallelReadOnlyTools?: boolean;
}

export interface ResolvedAgentBudgets {
  maxTurns: number;
  maxToolCalls: number;
  maxConcurrency: number;
  defaultToolTimeoutMs: number;
  maxToolTimeoutMs: number;
  runDeadlineMs: number;
  maxResultBytes: number;
  maxTotalToolOutputBytes: number;
  maxRetriesPerCall: number;
  maxTotalRetries: number;
  maxRepairAttemptsPerTool: number;
  enableParallelReadOnlyTools: boolean;
}

function clampInt(raw: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(raw)));
}

export function resolveAgentBudgets(
  config?: AgentBudgetsConfig,
  legacyMaxLoops?: number,
  legacyRunDeadlineMs?: number,
): ResolvedAgentBudgets {
  const requestedTurns = config?.maxTurns ?? legacyMaxLoops;
  const requestedDeadline = config?.runDeadlineMs ?? legacyRunDeadlineMs;
  const maxToolTimeoutMs = clampInt(config?.maxToolTimeoutMs, MAX_TOOL_TIMEOUT_MS, 500, 60_000);
  return {
    maxTurns: clampInt(requestedTurns, MAX_AGENT_LOOPS, 1, 10),
    maxToolCalls: clampInt(config?.maxToolCalls, MAX_AGENT_TOOL_CALLS, 1, 30),
    maxConcurrency: clampInt(config?.maxConcurrency, MAX_AGENT_CONCURRENCY, 1, 5),
    defaultToolTimeoutMs: clampInt(
      config?.defaultToolTimeoutMs,
      DEFAULT_TOOL_TIMEOUT_MS,
      200,
      maxToolTimeoutMs,
    ),
    maxToolTimeoutMs,
    runDeadlineMs: clampInt(requestedDeadline, TOTAL_REQUEST_DEADLINE_MS, 1, TOTAL_REQUEST_DEADLINE_MS),
    maxResultBytes: clampInt(config?.maxResultBytes, MAX_TOOL_RESULT_BYTES, 512, 32_768),
    maxTotalToolOutputBytes: clampInt(
      config?.maxTotalToolOutputBytes,
      MAX_TOTAL_TOOL_OUTPUT_BYTES,
      1_024,
      96_000,
    ),
    maxRetriesPerCall: clampInt(config?.maxRetriesPerCall, MAX_TOOL_RETRIES_PER_CALL, 0, 2),
    maxTotalRetries: clampInt(config?.maxTotalRetries, MAX_AGENT_TOTAL_RETRIES, 0, 6),
    maxRepairAttemptsPerTool: clampInt(
      config?.maxRepairAttemptsPerTool,
      MAX_TOOL_REPAIR_ATTEMPTS,
      0,
      3,
    ),
    // Default OFF: parallel read-only tool execution must be explicitly opted into.
    enableParallelReadOnlyTools: config?.enableParallelReadOnlyTools === true,
  };
}

// ─── Retries & Backoff (Injectable Clock / RNG) ──────────────────────────────

export function computeRetryDelayMs(
  attempt: number,
  rng: () => number,
  retryAfterMs?: number,
  remainingRunMs = 10_000,
): number | null {
  if (remainingRunMs <= 20) return null;
  const jitter = Math.max(0, Math.min(1, rng()));
  const baseCap = Math.min(2_000, 150 * 2 ** Math.max(0, attempt));
  const jittered = Math.floor(jitter * baseCap);
  const target =
    typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.min(2_500, Math.max(jittered, Math.trunc(retryAfterMs)))
      : jittered;
  if (target + 25 >= remainingRunMs) return null;
  return target;
}

// ─── Run-Scoped Execution Ledger & Context Shrinking ─────────────────────────

export interface ExecutionRecord {
  executionId: string;
  toolCallId: string;
  toolId: string;
  source: string;
  argsHash: string;
  state: ToolExecutionState;
  status?: ToolResultStatus;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  summary?: string;
  errorCode?: string;
}

export function buildExecutionLedger(records: readonly ExecutionRecord[]): string {
  if (records.length === 0) return "";
  const lines = records.map(
    (r) =>
      `- ${r.executionId} | ${r.toolId} (${r.source}) | ${r.state}${r.status ? `/${r.status}` : ""}: ${(r.summary ?? "").slice(0, 120)}`,
  );
  return `[EXECUTION_LEDGER]\n${lines.join("\n")}\n[/EXECUTION_LEDGER]`;
}

/**
 * Deterministically shrink older `role: "tool"` messages when total tool output
 * UTF-8 bytes approach `maxTotalToolOutputBytes`, preserving newest results and
 * never modifying `role: "system"` messages (I3).
 */
export function shrinkOldToolOutputsInMessages<
  T extends { role: "system" | "user" | "assistant" | "tool"; content: string | null },
>(messages: T[], maxTotalToolOutputBytes: number): { changed: boolean; droppedCount: number } {
  const toolIndices: number[] = [];
  let totalBytes = 0;
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (m?.role === "tool" && typeof m.content === "string") {
      toolIndices.push(i);
      totalBytes += utf8ByteLength(m.content);
    }
  }
  if (totalBytes <= maxTotalToolOutputBytes || toolIndices.length <= 1) {
    return { changed: false, droppedCount: 0 };
  }

  let droppedCount = 0;
  // Shrink/omit oldest tool messages first, preserving the latest tool response intact when possible.
  for (let k = 0; k < toolIndices.length - 1 && totalBytes > maxTotalToolOutputBytes; k += 1) {
    const idx = toolIndices[k]!;
    const current = messages[idx]?.content;
    if (!current) continue;
    const prevBytes = utf8ByteLength(current);
    const placeholder = JSON.stringify({
      ok: false,
      status: "omitted_for_budget",
      summary: "اُختُصرت نتيجة أداة سابقة للحفاظ على ميزانية السياق.",
    });
    const nextBytes = utf8ByteLength(placeholder);
    if (nextBytes < prevBytes) {
      messages[idx] = { ...messages[idx]!, content: placeholder };
      totalBytes -= prevBytes - nextBytes;
      droppedCount += 1;
    }
  }
  return { changed: droppedCount > 0, droppedCount };
}

// ─── Parallel Safety Check (Conservative Fail-Closed) ────────────────────────

export function hasCrossCallDependency(
  calls: readonly { id: string; name: string; arguments: string }[],
): boolean {
  const ids = calls.map((c) => c.id).filter(Boolean);
  for (let i = 0; i < calls.length; i += 1) {
    const argsStr = calls[i]!.arguments;
    for (let j = 0; j < calls.length; j += 1) {
      if (i === j) continue;
      const otherId = ids[j];
      if (otherId && argsStr.includes(otherId)) return true;
    }
  }
  return false;
}
