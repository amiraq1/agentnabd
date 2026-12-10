/**
 * nabd-approvals.test.ts — Server-side atomic database approvals across instances.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getSql } from "../db.ts";
import {
  createApprovalStore,
  hashToolArgs,
  type AgentContinuationState,
} from "./agent/approvals.server.ts";
import { handleAgentApprovePost } from "./agent/approve-handler.server.ts";
import { handleChatPost } from "./chat-handler.server.ts";
import { createSlidingWindowRateLimiter } from "./chat.server.ts";
import { readStructuredStream } from "./stream.ts";

const ORIGIN = "https://nabd.example";

function continuation(
  overrides: Partial<AgentContinuationState> = {},
): AgentContinuationState {
  return {
    requestedModelId: "local",
    temperature: 0.4,
    toolPolicies: { files: "ask" },
    attachments: [{ name: "notes.txt", content: "محتوى المرفق" }],
    upstreamMessages: [
      { role: "user", content: "اقرأ notes.txt" },
      { role: "assistant", content: "" },
    ],
    pendingToolCalls: [
      {
        id: "tc-1",
        name: "files",
        arguments: JSON.stringify({ action: "read", scope: "attachments", target: "notes.txt" }),
      },
    ],
    priorToolMessages: [],
    planSteps: [],
    loopIndex: 1,
    assistantDraft: "",
    ...overrides,
  };
}

async function createRecord(
  store: ReturnType<typeof createApprovalStore>,
  overrides?: {
    ttlMs?: number;
    subjectId?: string;
    validatedArgs?: Record<string, unknown>;
    requestId?: string;
  },
) {
  const validatedArgs = overrides?.validatedArgs ?? {
    action: "read",
    scope: "attachments",
    target: "notes.txt",
  };
  return store.create({
    requestId: overrides?.requestId ?? "req-cross-instance",
    toolCallId: "tc-1",
    subjectId: overrides?.subjectId ?? "user:1",
    toolId: "files",
    toolName: "الملفات",
    validatedArgs,
    reason: "سياسة الأداة تتطلب موافقة",
    continuation: continuation(),
    ttlMs: overrides?.ttlMs,
  });
}

describe("Server-side DB approvals across independent instances", () => {
  it("instance B resolves an approval created by instance A without any client token", async () => {
    const storeA = createApprovalStore();
    const storeB = createApprovalStore();

    const record = await createRecord(storeA);
    assert.match(record.approvalId, /^[0-9a-f]{32}$/);
    assert.equal("approvalToken" in record, false, "server record must not carry approvalToken");

    const fromB = await storeB.get(record.approvalId);
    assert.ok(fromB, "instance B must read the pending approval from DB");
    assert.equal(fromB.status, "pending");

    const accepted = await storeB.verifyAndResolve({
      approvalId: record.approvalId,
      requestId: record.requestId,
      toolCallId: record.toolCallId,
      subjectId: "user:1",
      decision: "approve",
    });

    assert.equal(accepted.ok, true);
    if (!accepted.ok) return;
    assert.equal(accepted.decision, "approve");
    assert.equal(accepted.record.toolId, "files");
    assert.equal(accepted.record.argsHash, hashToolArgs(record.validatedArgs));
    assert.deepEqual(accepted.record.validatedArgs, record.validatedArgs);
    assert.deepEqual(accepted.record.continuation, record.continuation);
  });

  it("rejects replaying a consumed approval on another instance (409)", async () => {
    const storeA = createApprovalStore();
    const storeB = createApprovalStore();
    const record = await createRecord(storeA);

    const input = {
      approvalId: record.approvalId,
      requestId: record.requestId,
      toolCallId: record.toolCallId,
      subjectId: "user:1",
      decision: "approve" as const,
    };

    const first = await storeB.verifyAndResolve(input);
    assert.equal(first.ok, true);
    const replay = await storeA.verifyAndResolve(input);
    assert.equal(replay.ok, false);
    if (!replay.ok) {
      assert.equal(replay.status, 409);
      assert.match(replay.message, /مسبقاً/);
    }
  });

  it("rejects DB args_hash tampering cleanly without falling back (409)", async () => {
    const sql = await getSql();
    const storeA = createApprovalStore({ sql });
    const storeB = createApprovalStore({ sql });
    const record = await createRecord(storeA);

    await sql.query(`UPDATE approvals SET args_hash = $1 WHERE id = $2`, [
      "f".repeat(64),
      record.approvalId,
    ]);

    const tamperedResult = await storeB.verifyAndResolve({
      approvalId: record.approvalId,
      requestId: record.requestId,
      toolCallId: record.toolCallId,
      subjectId: "user:1",
      decision: "approve",
    });
    assert.equal(tamperedResult.ok, false);
    if (!tamperedResult.ok) assert.equal(tamperedResult.status, 409);
  });

  it("enforces ownership, expiry, and binding on server-stored approvals", async () => {
    const storeA = createApprovalStore();
    const storeB = createApprovalStore();

    const expRecord = await createRecord(storeA, { ttlMs: -1_000, requestId: "req-exp-1" });
    const expired = await storeB.verifyAndResolve({
      approvalId: expRecord.approvalId,
      requestId: expRecord.requestId,
      toolCallId: expRecord.toolCallId,
      subjectId: "user:1",
      decision: "approve",
    });
    assert.equal(expired.ok, false);
    if (!expired.ok) assert.equal(expired.status, 410);

    const activeRecord = await createRecord(storeA, { ttlMs: 60_000, requestId: "req-own-1" });
    const foreignSubject = await storeB.verifyAndResolve({
      approvalId: activeRecord.approvalId,
      requestId: activeRecord.requestId,
      toolCallId: activeRecord.toolCallId,
      subjectId: "user:2",
      decision: "approve",
    });
    assert.equal(foreignSubject.ok, false);
    if (!foreignSubject.ok) assert.equal(foreignSubject.status, 403);

    // Wrong subject did not consume the owner's row, so owner can still resolve it.
    const ownerAccepted = await storeB.verifyAndResolve({
      approvalId: activeRecord.approvalId,
      requestId: activeRecord.requestId,
      toolCallId: activeRecord.toolCallId,
      subjectId: "user:1",
      decision: "approve",
    });
    assert.equal(ownerAccepted.ok, true);

    const bindRecord = await createRecord(storeA, { ttlMs: 60_000, requestId: "req-bind-1" });
    const wrongBinding = await storeB.verifyAndResolve({
      approvalId: bindRecord.approvalId,
      requestId: "another-request",
      toolCallId: bindRecord.toolCallId,
      subjectId: "user:1",
      decision: "approve",
    });
    assert.equal(wrongBinding.ok, false);
    if (!wrongBinding.ok) assert.equal(wrongBinding.status, 400);
  });

  it("returns 404 for unknown approvals and consumes on deny (rejecting replay with 409)", async () => {
    const storeA = createApprovalStore();
    const storeB = createApprovalStore();
    const record = await createRecord(storeA);

    const missing = await storeB.verifyAndResolve({
      approvalId: "0".repeat(32),
      requestId: record.requestId,
      toolCallId: record.toolCallId,
      subjectId: "user:1",
      decision: "approve",
    });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.status, 404);

    const denyResult = await storeA.verifyAndResolve({
      approvalId: record.approvalId,
      requestId: record.requestId,
      toolCallId: record.toolCallId,
      subjectId: "user:1",
      decision: "deny",
    });
    assert.equal(denyResult.ok, true);
    if (denyResult.ok) assert.equal(denyResult.decision, "deny");

    const replay = await storeA.verifyAndResolve({
      approvalId: record.approvalId,
      requestId: record.requestId,
      toolCallId: record.toolCallId,
      subjectId: "user:1",
      decision: "approve",
    });
    assert.equal(replay.ok, false);
    if (!replay.ok) assert.equal(replay.status, 409);
  });

  it("G6 (NABD-204): invalidateRun only touches the target user's rows for that run", async () => {
    const store = createApprovalStore();

    // Same requestId for two different users, plus a different requestId for
    // the same user. Only the (run, user) pair must be invalidated.
    const targetRun = `req-${Date.now()}-target`;
    const otherRun = `req-${Date.now()}-other`;

    const mineTarget = await createRecord(store, {
      subjectId: "user:1",
      requestId: targetRun,
      validatedArgs: { action: "read", scope: "attachments", target: "notes.txt" },
    });
    const otherUserSameRun = await createRecord(store, {
      subjectId: "user:2",
      requestId: targetRun,
      validatedArgs: { action: "read", scope: "attachments", target: "notes.txt" },
    });
    const mineOtherRun = await createRecord(store, {
      subjectId: "user:1",
      requestId: otherRun,
      validatedArgs: { action: "read", scope: "attachments", target: "notes.txt" },
    });

    const invalidated = await store.invalidateRun(targetRun, "user:1");
    assert.equal(invalidated, 1, "exactly one row (user:1 + targetRun) must be consumed");

    // The target row is now consumed and can no longer be approved.
    const mineAfter = await store.get(mineTarget.approvalId);
    assert.ok(mineAfter);
    assert.notEqual(mineAfter.status, "pending");
    const approveAfter = await store.verifyAndResolve({
      approvalId: mineTarget.approvalId,
      requestId: mineTarget.requestId,
      toolCallId: mineTarget.toolCallId,
      subjectId: "user:1",
      decision: "approve",
    });
    assert.equal(approveAfter.ok, false, "an invalidated run must not be approvable");

    // Cross-user isolation: user:2 shares the requestId and must be untouched.
    const otherUserAfter = await store.get(otherUserSameRun.approvalId);
    assert.ok(otherUserAfter);
    assert.equal(
      otherUserAfter.status,
      "pending",
      "invalidateRun must never consume another user's approval for the same requestId",
    );

    // Same-user isolation: a different run for user:1 must also be untouched.
    const otherRunAfter = await store.get(mineOtherRun.approvalId);
    assert.ok(otherRunAfter);
    assert.equal(
      otherRunAfter.status,
      "pending",
      "invalidateRun must never consume approvals belonging to a different requestId",
    );

    // Second call is a no-op rather than double-counting.
    assert.equal(await store.invalidateRun(targetRun, "user:1"), 0);
  });
});

describe("HTTP end-to-end approval flow across two instances without client tokens", () => {
  it("chat on instance A, approval on instance B (id only): the tool executes", async () => {
    const encoder = new TextEncoder();
    const env = {
      NABD_ACCESS_TOKEN: "user-token-A",
      LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1",
    };
    let llmCalls = 0;

    const fakeFetch: typeof fetch = async (_url, init) => {
      llmCalls += 1;
      if (llmCalls === 1) {
        const sse = [
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_files_1",
                      function: {
                        name: "files",
                        arguments: JSON.stringify({
                          action: "read",
                          scope: "attachments",
                          target: "notes.txt",
                        }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(encoder.encode(sse));
              c.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }

      const body = JSON.parse(String(init?.body)) as {
        messages: { role: string; content: string }[];
      };
      const toolMsg = body.messages.find((m) => m.role === "tool");
      assert.ok(
        toolMsg?.content.includes("محتوى المرفق"),
        "instance B must feed the real tool output back to the model",
      );

      const sse = [
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "تمت القراءة بعد الموافقة." }, finish_reason: "stop" }],
        })}\n\n`,
        "data: [DONE]\n\n",
      ].join("");
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(encoder.encode(sse));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };

    const storeA = createApprovalStore();
    const storeB = createApprovalStore();

    const chatRes = await handleChatPost(
      new Request(`${ORIGIN}/api/chat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          authorization: "Bearer user-token-A",
        },
        body: JSON.stringify({
          model: "local",
          mode: "agent",
          toolPolicies: { files: "ask" },
          attachmentContext: [{ name: "notes.txt", content: "محتوى المرفق" }],
          messages: [{ role: "user", content: "اقرأ notes.txt" }],
        }),
      }),
      {
        env,
        fetchImpl: fakeFetch,
        rateLimiter: createSlidingWindowRateLimiter(),
        agentDeps: { approvalStore: storeA },
      },
    );
    assert.equal(chatRes.status, 200);

    const turn1 = [];
    for await (const ev of readStructuredStream(chatRes, new AbortController().signal)) {
      turn1.push(ev);
    }
    const approvalEv = turn1.find((ev) => ev.type === "approval_required");
    assert.ok(approvalEv && approvalEv.type === "approval_required");
    assert.equal(llmCalls, 1, "the turn pauses before the gated tool runs");
    assert.equal("approvalToken" in approvalEv.approval, false, "browser must not receive approvalToken");

    const approveRes = await handleAgentApprovePost(
      new Request(`${ORIGIN}/api/agent/approve`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          authorization: "Bearer user-token-A",
        },
        body: JSON.stringify({
          approvalId: approvalEv.approval.approvalId,
          requestId: approvalEv.approval.requestId,
          toolCallId: approvalEv.approval.toolCallId,
          decision: "approve",
        }),
      }),
      {
        env,
        rateLimiter: createSlidingWindowRateLimiter(),
        agentDeps: { approvalStore: storeB, fetchImpl: fakeFetch },
      },
    );
    assert.equal(approveRes.status, 200);

    const turn2 = [];
    for await (const ev of readStructuredStream(approveRes, new AbortController().signal)) {
      turn2.push(ev);
    }
    assert.equal(turn2.some((ev) => ev.type === "approval_resolved" && ev.approved === true), true);
    assert.equal(turn2.some((ev) => ev.type === "tool_result" && ev.ok === true), true);
    assert.equal(
      turn2
        .filter((ev) => ev.type === "delta")
        .map((ev) => ev.text)
        .join(""),
      "تمت القراءة بعد الموافقة.",
    );
    assert.equal(turn2.some((ev) => ev.type === "done" && ev.status === "completed"), true);
  });
});
