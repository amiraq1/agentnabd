/**
 * nabd-approvals.test.ts — بوابات موافقة تعمل عبر مثيلات Serverless متعددة.
 *
 * المحور: مثيل A ينشئ الموافقة ويوقّعها بـ HMAC-SHA256، ومثيل B بذاكرة فارغة
 * يجب أن يقبلها بنجاح، مع رفض إعادة الاستخدام والتزوير وانتهاء المهلة.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createApprovalStore,
  hashToolArgs,
  type AgentContinuationState,
} from "./agent/approvals.server.ts";
import { handleAgentApprovePost } from "./agent/approve-handler.server.ts";
import { handleChatPost } from "./chat-handler.server.ts";
import { createSlidingWindowRateLimiter } from "./chat.server.ts";
import { readStructuredStream } from "./stream.ts";

const SHARED_SECRET = "shared-approval-secret-for-tests";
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

function createRecord(store: ReturnType<typeof createApprovalStore>, overrides?: {
  nowMs?: number;
  ttlMs?: number;
  subjectId?: string;
  validatedArgs?: Record<string, unknown>;
}) {
  const validatedArgs = overrides?.validatedArgs ?? {
    action: "read",
    scope: "attachments",
    target: "notes.txt",
  };
  return store.create({
    requestId: "req-cross-instance",
    toolCallId: "tc-1",
    subjectId: overrides?.subjectId ?? "user:1",
    toolId: "files",
    toolName: "الملفات",
    validatedArgs,
    reason: "سياسة الأداة تتطلب موافقة",
    continuation: continuation(),
    nowMs: overrides?.nowMs ?? 1_000_000,
    ttlMs: overrides?.ttlMs,
  });
}

describe("C2 — موافقات موقّعة تعمل عبر مثيلين منفصلين بلا قاعدة بيانات", () => {
  it("instance B (empty store) accepts an approval signed by instance A", () => {
    const storeA = createApprovalStore({ secret: SHARED_SECRET });
    const storeB = createApprovalStore({ secret: SHARED_SECRET });

    const record = createRecord(storeA);
    assert.match(record.approvalToken, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    assert.equal(storeB.get(record.approvalId), undefined, "instance B starts with no records");

    const accepted = storeB.verifyAndResolve({
      approvalId: record.approvalId,
      requestId: record.requestId,
      toolCallId: record.toolCallId,
      subjectId: "user:1",
      decision: "approve",
      approvalToken: record.approvalToken,
      nowMs: 1_000_100,
    });

    assert.equal(accepted.ok, true);
    if (!accepted.ok) return;
    assert.equal(accepted.decision, "approve");
    assert.equal(accepted.record.toolId, "files");
    assert.equal(accepted.record.argsHash, hashToolArgs(record.validatedArgs));
    assert.deepEqual(accepted.record.validatedArgs, record.validatedArgs);
    // الحالة الكاملة (تاريخ المحادثة) عادت سليمة — بدونه لا يمكن استئناف الوكيل.
    assert.deepEqual(accepted.record.continuation, record.continuation);
  });

  it("rejects replaying the same token on the accepting instance (409)", () => {
    const storeA = createApprovalStore({ secret: SHARED_SECRET });
    const storeB = createApprovalStore({ secret: SHARED_SECRET });
    const record = createRecord(storeA);

    const input = {
      approvalId: record.approvalId,
      requestId: record.requestId,
      toolCallId: record.toolCallId,
      subjectId: "user:1",
      decision: "approve" as const,
      approvalToken: record.approvalToken,
      nowMs: 1_000_100,
    };

    assert.equal(storeB.verifyAndResolve(input).ok, true);
    const replay = storeB.verifyAndResolve(input);
    assert.equal(replay.ok, false);
    if (!replay.ok) {
      assert.equal(replay.status, 409);
      assert.match(replay.message, /مسبقاً/);
    }
  });

  it("rejects a tampered token and a token signed with another secret (403)", () => {
    const storeA = createApprovalStore({ secret: SHARED_SECRET });
    const storeB = createApprovalStore({ secret: SHARED_SECRET });
    const otherInstance = createApprovalStore({ secret: "some-other-deployment-secret" });
    const record = createRecord(storeA);

    // تعديل بايت واحد في الحمولة يفسد التوقيع.
    const [version, payload, signature] = record.approvalToken.split(".");
    const lastChar = payload!.slice(-1);
    const tampered = `${version}.${payload!.slice(0, -1)}${lastChar === "A" ? "B" : "A"}.${signature}`;

    const tamperedResult = storeB.verifyAndResolve({
      approvalId: record.approvalId,
      requestId: record.requestId,
      toolCallId: record.toolCallId,
      subjectId: "user:1",
      decision: "approve",
      approvalToken: tampered,
      nowMs: 1_000_100,
    });
    assert.equal(tamperedResult.ok, false);
    if (!tamperedResult.ok) assert.equal(tamperedResult.status, 403);

    // نفس التوكن على نشر بسرّ مختلف لا يُقبل.
    const foreignResult = otherInstance.verifyAndResolve({
      approvalId: record.approvalId,
      requestId: record.requestId,
      toolCallId: record.toolCallId,
      subjectId: "user:1",
      decision: "approve",
      approvalToken: record.approvalToken,
      nowMs: 1_000_100,
    });
    assert.equal(foreignResult.ok, false);
    if (!foreignResult.ok) assert.equal(foreignResult.status, 403);
  });

  it("enforces expiry, ownership and binding before accepting a signed token", () => {
    const storeA = createApprovalStore({ secret: SHARED_SECRET });
    const storeB = createApprovalStore({ secret: SHARED_SECRET });
    const record = createRecord(storeA, { nowMs: 1_000_000, ttlMs: 500 });
    const base = {
      approvalId: record.approvalId,
      requestId: record.requestId,
      toolCallId: record.toolCallId,
      subjectId: "user:1",
      decision: "approve" as const,
      approvalToken: record.approvalToken,
    };

    const expired = storeB.verifyAndResolve({ ...base, nowMs: 1_000_500 + 1 });
    assert.equal(expired.ok, false);
    if (!expired.ok) assert.equal(expired.status, 410);

    const foreignSubject = storeB.verifyAndResolve({
      ...base,
      subjectId: "user:2",
      nowMs: 1_000_100,
    });
    assert.equal(foreignSubject.ok, false);
    if (!foreignSubject.ok) assert.equal(foreignSubject.status, 403);

    const wrongBinding = storeB.verifyAndResolve({
      ...base,
      requestId: "another-request",
      nowMs: 1_000_100,
    });
    assert.equal(wrongBinding.ok, false);
    if (!wrongBinding.ok) assert.equal(wrongBinding.status, 400);

    // التوكن سليم والمواعيد صحيحة — لم تُستهلك الموافقة بأي محاولة رفض.
    const accepted = storeB.verifyAndResolve({ ...base, nowMs: 1_000_100 });
    assert.equal(accepted.ok, true);
  });

  it("keeps the local in-memory path working and answers 404 without a token", () => {
    const storeA = createApprovalStore({ secret: SHARED_SECRET });
    const emptyStore = createApprovalStore({ secret: SHARED_SECRET });
    const record = createRecord(storeA);

    const missing = emptyStore.verifyAndResolve({
      approvalId: record.approvalId,
      requestId: record.requestId,
      toolCallId: record.toolCallId,
      subjectId: "user:1",
      decision: "approve",
      nowMs: 1_000_100,
    });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.status, 404);

    // المثيل الذي أنشأ السجل يقبله محلياً بلا توكن (سلوك ما قبل التوقيع).
    const local = storeA.verifyAndResolve({
      approvalId: record.approvalId,
      requestId: record.requestId,
      toolCallId: record.toolCallId,
      subjectId: "user:1",
      decision: "deny",
      nowMs: 1_000_100,
    });
    assert.equal(local.ok, true);
    if (local.ok) assert.equal(local.decision, "deny");

    const replay = storeA.verifyAndResolve({
      approvalId: record.approvalId,
      requestId: record.requestId,
      toolCallId: record.toolCallId,
      subjectId: "user:1",
      decision: "approve",
      nowMs: 1_000_101,
    });
    assert.equal(replay.ok, false);
    if (!replay.ok) assert.equal(replay.status, 409);
  });
});

describe("C2 — الموافقة تمر عبر HTTP بين مثيلين مختلفين", () => {
  it("chat on instance A, approval on instance B: the tool still executes", async () => {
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

    // مثيلان بذاكرتين منفصلتين وسرّ توقيع مشترك من البيئة.
    const storeA = createApprovalStore({ secret: SHARED_SECRET });
    const storeB = createApprovalStore({ secret: SHARED_SECRET });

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
    assert.equal(typeof approvalEv.approval.approvalToken, "string");
    assert.equal(storeB.get(approvalEv.approval.approvalId), undefined);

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
          approvalToken: approvalEv.approval.approvalToken,
        }),
      }),
      {
        env,
        rateLimiter: createSlidingWindowRateLimiter(),
        // المثيل B: لا يعرف شيئاً عن ذاكرة A.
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
