import { z } from "zod";
import type { AgentPlan, ApprovalGate } from "./catalog.ts";

export const PlanStepSchema = z.object({
  title: z.string(),
  tool: z.string(),
  status: z.enum(["done", "running", "pending", "awaiting", "denied", "stopped"]),
  duration: z.string(),
  detail: z.string(),
});

export const ApprovalGateSchema = z.object({
  tool: z.string(),
  reason: z.string(),
  command: z.string(),
  approvalId: z.string().optional(),
  requestId: z.string().optional(),
  toolCallId: z.string().optional(),
  argsHash: z.string().optional(),
  expiresAt: z.number().optional(),
  validatedArgs: z.record(z.string(), z.unknown()).optional(),
  preview: z.record(z.string(), z.unknown()).optional(),
  approvalToken: z.string().optional(),
});

export const RequiredApprovalGateSchema = ApprovalGateSchema.extend({
  approvalId: z.string().min(1),
  requestId: z.string().min(1),
  toolCallId: z.string().min(1),
  argsHash: z.string(),
  expiresAt: z.number(),
});

export const AgentPlanSchema = z.object({
  status: z.enum(["running", "awaiting", "done", "denied", "stopped"]),
  steps: z.array(PlanStepSchema),
  pendingApproval: ApprovalGateSchema.nullable(),
});

export const SseEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("message_start"),
    requestId: z.string(),
    provider: z.string(),
    model: z.string(),
    requestedModel: z.string(),
    fallback: z.boolean(),
    fallbackFrom: z.string().optional(),
    fallbackReason: z.string().optional(),
  }),
  z.object({
    type: z.literal("delta"),
    text: z.string(),
  }),
  z.object({
    type: z.literal("agent_plan"),
    plan: AgentPlanSchema,
  }),
  z.object({
    type: z.literal("tool_call"),
    toolCallId: z.string(),
    toolId: z.string(),
    toolName: z.string(),
    args: z.record(z.string(), z.unknown()),
    stepIndex: z.number().optional(),
    executionId: z.string().optional(),
    source: z.string().optional(),
  }),
  z.object({
    type: z.literal("tool_progress"),
    executionId: z.string().optional(),
    toolCallId: z.string(),
    toolId: z.string(),
    message: z.string(),
    progress: z.number().optional(),
    total: z.number().optional(),
  }),
  z.object({
    type: z.literal("approval_required"),
    approval: RequiredApprovalGateSchema,
  }),
  z.object({
    type: z.literal("approval_resolved"),
    approvalId: z.string(),
    toolCallId: z.string(),
    approved: z.boolean(),
    reason: z.string().optional(),
  }),
  z.object({
    type: z.literal("tool_result"),
    toolCallId: z.string(),
    toolId: z.string(),
    ok: z.boolean(),
    durationMs: z.number(),
    summary: z.string(),
    error: z.string().optional(),
    errorCode: z.string().optional(),
    executionId: z.string().optional(),
    source: z.string().optional(),
    status: z
      .enum([
        "success",
        "partial",
        "empty",
        "invalid_output",
        "denied",
        "timed_out",
        "unavailable",
        "failed",
        "cancelled",
      ])
      .optional(),
    truncation: z
      .object({
        truncated: z.boolean(),
        originalBytes: z.number(),
        keptBytes: z.number(),
      })
      .optional(),
  }),
  z.object({
    type: z.literal("error"),
    code: z.string(),
    message: z.string().min(1),
    partial: z.boolean().optional(),
    status: z.number().optional(),
  }),
  z.object({
    type: z.literal("done"),
    status: z.enum(["completed", "awaiting_approval", "stopped"]).optional(),
    finishReason: z.string().optional(),
    executionSummary: z
      .object({
        totalCalls: z.number(),
        succeeded: z.number(),
        failed: z.number(),
        denied: z.number(),
        timedOut: z.number(),
      })
      .optional(),
  }),
]);

export const KNOWN_SSE_EVENT_TYPES = new Set([
  "message_start",
  "delta",
  "agent_plan",
  "tool_call",
  "tool_progress",
  "approval_required",
  "approval_resolved",
  "tool_result",
  "error",
  "done",
]);

export type SseEvent =
  | {
      type: "message_start";
      requestId: string;
      provider: string;
      model: string;
      requestedModel: string;
      fallback: boolean;
      fallbackFrom?: string;
      fallbackReason?: string;
    }
  | {
      type: "delta";
      text: string;
    }
  | {
      type: "agent_plan";
      plan: AgentPlan;
    }
  | {
      type: "tool_call";
      toolCallId: string;
      toolId: string;
      toolName: string;
      args: Record<string, unknown>;
      stepIndex?: number;
      executionId?: string;
      source?: string;
    }
  | {
      type: "tool_progress";
      executionId?: string;
      toolCallId: string;
      toolId: string;
      message: string;
      progress?: number;
      total?: number;
    }
  | {
      type: "approval_required";
      approval: ApprovalGate & {
        approvalId: string;
        requestId: string;
        toolCallId: string;
        argsHash: string;
        expiresAt: number;
      };
    }
  | {
      type: "approval_resolved";
      approvalId: string;
      toolCallId: string;
      approved: boolean;
      reason?: string;
    }
  | {
      type: "tool_result";
      toolCallId: string;
      toolId: string;
      ok: boolean;
      durationMs: number;
      summary: string;
      error?: string;
      errorCode?: string;
      executionId?: string;
      source?: string;
      status?:
        | "success"
        | "partial"
        | "empty"
        | "invalid_output"
        | "denied"
        | "timed_out"
        | "unavailable"
        | "failed"
        | "cancelled";
      truncation?: {
        truncated: boolean;
        originalBytes: number;
        keptBytes: number;
      };
    }
  | {
      type: "error";
      code: string;
      message: string;
      partial?: boolean;
      status?: number;
    }
  | {
      type: "done";
      status?: "completed" | "awaiting_approval" | "stopped";
      finishReason?: string;
      executionSummary?: {
        totalCalls: number;
        succeeded: number;
        failed: number;
        denied: number;
        timedOut: number;
      };
    };

export function formatSseEvent(event: SseEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export class NabdStreamError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly partial: boolean;

  constructor(
    message: string,
    options?: { code?: string; status?: number; partial?: boolean },
  ) {
    super(message);
    this.name = "NabdStreamError";
    this.code = options?.code ?? "stream_error";
    this.status = options?.status;
    this.partial = Boolean(options?.partial);
  }
}
