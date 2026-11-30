import type { AgentPlan, ApprovalGate } from "./catalog.ts";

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
