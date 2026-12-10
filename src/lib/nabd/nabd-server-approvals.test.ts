/**
 * nabd-server-approvals.test.ts — Phase 2: Server-Side Atomic Approvals
 *
 * Fail-First suite verifying:
 * 1. Migration `migrations/0002_approvals.sql` schema & indexes + DB execution.
 * 2. Concurrency: parallel `Promise.all` approval requests -> exactly 1 executes, 1 fails 409.
 * 3. Ownership (403), expiry (410), and single-use replay rejection (409).
 * 4. Integrity: args_hash mismatch rejected (409), browser-injected args rejected/ignored.
 * 5. Post-consumption failure: external failure never auto-retries and states approval consumed.
 * 6. Gate ordering: secret-bearing request fails BEFORE any INSERT into `approvals`.
 * 7. Client contract & cleanup: no `approvalToken`/`state` sent to browser, expired DB rows
 *    deleted by cleanup, and legacy `localStorage` pending approvals purged on client load.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { handleAgentApprovePost } from "./agent/approve-handler.server.ts";
import { createApprovalStore, hashToolArgs } from "./agent/approvals.server.ts";
import { runAgentLoopStream } from "./agent/engine.server.ts";
import { handleChatPost } from "./chat-handler.server.ts";
import { createSlidingWindowRateLimiter } from "./chat.server.ts";
import { STORAGE_NAME } from "./catalog.ts";
import { useNabd } from "./store.ts";
import { readStructuredStream } from "./stream.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(TEST_DIR, "../../..");
const MIGRATION_PATH = resolve(ROOT_DIR, "migrations/0002_approvals.sql");
// NABD-204/G6: production applies migrations in order, so an approvals table
// also has `request_id` (introduced by 0004). Fixtures that only replay 0002
// would let the store's INSERT name a column that does not exist, which is a
// fixture gap rather than a behaviour under test.
const MIGRATION_0004_PATH = resolve(ROOT_DIR, "migrations/0004_approvals_request_id.sql");

/**
 * Replays the approvals migration chain onto a PGlite instance, in the same
 * order `scripts/migrate.mjs` applies it in production.
 */
async function execApprovalsMigrations(pg: PGlite): Promise<void> {
  await pg.exec(readFileSync(MIGRATION_PATH, "utf8"));
  if (existsSync(MIGRATION_0004_PATH)) {
    await pg.exec(readFileSync(MIGRATION_0004_PATH, "utf8"));
  }
}
const ORIGIN = "https://nabd.example";

function makeLocalAgentLlmFetch(options: {
  toolCallArgs?: Record<string, unknown>;
  toolName?: string;
  finalText?: string;
}): typeof fetch {
  const encoder = new TextEncoder();
  let turn = 0;
  return async () => {
    turn += 1;
    if (turn === 1) {
      const sse =
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    function: {
                      name: options.toolName ?? "files",
                      arguments: JSON.stringify(
                        options.toolCallArgs ?? {
                          action: "read",
                          scope: "attachments",
                          target: "notes.txt",
                        },
                      ),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        })}\n\n` + "data: [DONE]\n\n";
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
    const sse =
      `data: ${JSON.stringify({
        choices: [{ delta: { content: options.finalText ?? "اكتمل التنفيذ." }, finish_reason: "stop" }],
      })}\n\n` + "data: [DONE]\n\n";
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
}

describe("PR #2 — Server-Side Atomic Approvals", () => {
  afterEach(() => {
    useNabd.getState().resetDemo();
  });

  it("ships migrations/0002_approvals.sql with required columns and indexes, and applies cleanly", async () => {
    assert.equal(existsSync(MIGRATION_PATH), true, "migrations/0002_approvals.sql must exist");
    const sqlText = readFileSync(MIGRATION_PATH, "utf8");
    const pg = new PGlite();
    await pg.waitReady;
    try {
      await pg.exec(sqlText);
      const cols = await pg.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'approvals'`,
      );
      const colNames = cols.rows.map((r) => r.column_name);
      for (const expected of [
        "id",
        "user_id",
        "args_hash",
        "state",
        "expires_at",
        "consumed_at",
        "created_at",
      ]) {
        assert.ok(colNames.includes(expected), `Missing column approvals.${expected}`);
      }
      const idxs = await pg.query<{ indexname: string; indexdef: string }>(
        `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'approvals'`,
      );
      assert.equal(
        idxs.rows.some((r) => r.indexdef.includes("(id, user_id)")),
        true,
        "Expected index on approvals(id, user_id)",
      );
      assert.equal(
        idxs.rows.some((r) => r.indexdef.includes("(expires_at)")),
        true,
        "Expected index on approvals(expires_at)",
      );
    } finally {
      await pg.close();
    }
  });

  it("never sends approvalToken or full continuation state to the browser, and clears legacy localStorage approvals", async () => {
    const store = createApprovalStore();
    const env = {
      NABD_ACCESS_TOKEN: "token-alpha",
      LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1",
    };

    const chatRes = await handleChatPost(
      new Request(`${ORIGIN}/api/chat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          authorization: "Bearer token-alpha",
        },
        body: JSON.stringify({
          model: "local",
          mode: "agent",
          toolPolicies: { files: "ask" },
          attachmentContext: [{ name: "notes.txt", content: "INTERNAL_CONTEXT_SECRET_DATA" }],
          messages: [{ role: "user", content: "اقرأ notes.txt" }],
        }),
      }),
      {
        env,
        fetchImpl: makeLocalAgentLlmFetch({}),
        rateLimiter: createSlidingWindowRateLimiter(),
        agentDeps: { approvalStore: store },
      },
    );
    assert.equal(chatRes.status, 200);
    const rawSse = await chatRes.clone().text();
    assert.equal(rawSse.includes("INTERNAL_CONTEXT_SECRET_DATA"), false, "Must not reflect full context back in approval gate");

    const events = [];
    for await (const ev of readStructuredStream(chatRes, new AbortController().signal)) {
      events.push(ev);
    }
    const gate = events.find((e) => e.type === "approval_required");
    assert.ok(gate && gate.type === "approval_required");
    assert.match(gate.approval.approvalId, /^[0-9a-f]{32}$/i, "approval id must be 128-bit hex");
    assert.equal("approvalToken" in gate.approval, false, "Server must NOT send approvalToken to browser");
    assert.equal("state" in gate.approval, false, "Server must NOT send server state to browser");

    // Client load cleanup: stale pendingApproval / approvalToken in localStorage must be purged
    const mem = new Map<string, string>();
    const g = globalThis as Record<string, unknown>;
    const prevStorage = g.localStorage;
    g.localStorage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => mem.set(k, String(v)),
      removeItem: (k: string) => mem.delete(k),
      clear: () => mem.clear(),
    };
    try {
      mem.set(
        STORAGE_NAME,
        JSON.stringify({
          state: {
            conversations: [
              {
                id: "conv-legacy",
                title: "legacy",
                mode: "agent",
                model: "local",
                projectId: null,
                updatedAt: Date.now(),
                traces: [],
                terminalLog: "",
                messages: [
                  {
                    id: "msg-legacy",
                    role: "assistant",
                    mode: "agent",
                    text: "awaiting",
                    time: "12:00",
                    agentPlan: {
                      status: "done",
                      steps: [],
                      pendingApproval: {
                        tool: "files",
                        reason: "old",
                        command: "files()",
                        approvalId: "legacy-id",
                        approvalToken: "v1.legacy.token",
                      },
                    },
                  },
                ],
              },
            ],
          },
          version: 0,
        }),
      );
      await useNabd.persist.rehydrate();
      const conv = useNabd.getState().conversations.find((c) => c.id === "conv-legacy");
      assert.equal(
        conv?.messages[0]?.agentPlan?.pendingApproval,
        null,
        "Legacy pendingApproval must be purged on rehydrate even if status !== awaiting",
      );
      const updatedStorage = mem.get(STORAGE_NAME) ?? "";
      assert.equal(
        updatedStorage.includes("v1.legacy.token"),
        false,
        "Legacy approvalToken must be stripped from localStorage",
      );
    } finally {
      if (prevStorage === undefined) delete g.localStorage;
      else g.localStorage = prevStorage;
    }
  });

  it("enforces atomic single-use under concurrent Promise.all approval requests across separate instances", async () => {
    const storeA = createApprovalStore();
    const storeB = createApprovalStore();
    const storeC = createApprovalStore();
    let execCount = 0;
    const env = {
      NABD_ACCESS_TOKEN: "token-conc",
      LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1",
    };

    const fakeFetch = makeLocalAgentLlmFetch({
      toolName: "web",
      toolCallArgs: { action: "fetch_url", url: "https://example.com" },
    });

    const registry = {
      web: {
        id: "web",
        name: "web",
        description: "web",
        implementationStatus: "implemented" as const,
        availabilityNote: "ok",
        permissionLevel: "network" as const,
        defaultPolicy: "ask" as const,
        timeoutMs: 5000,
        supportsCancellation: true,
        source: "native",
        readOnly: true,
        idempotent: true,
        inputSchema: (await import("zod")).z.object({
          action: (await import("zod")).z.literal("fetch_url"),
          url: (await import("zod")).z.string(),
        }),
        resultSchema: (await import("./agent/tools.server.ts")).ToolResultSchema,
        openAiParameters: {},
        execute: async () => {
          execCount += 1;
          await new Promise((r) => setTimeout(r, 20));
          return { ok: true, summary: "fetched once", data: { ok: true } };
        },
      },
    };

    const chatRes = await handleChatPost(
      new Request(`${ORIGIN}/api/chat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          authorization: "Bearer token-conc",
        },
        body: JSON.stringify({
          model: "local",
          mode: "agent",
          toolPolicies: { web: "ask" },
          messages: [{ role: "user", content: "fetch" }],
        }),
      }),
      {
        env,
        fetchImpl: fakeFetch,
        rateLimiter: createSlidingWindowRateLimiter(),
        agentDeps: { approvalStore: storeA, registry: registry as never },
      },
    );
    const evs = [];
    for await (const ev of readStructuredStream(chatRes, new AbortController().signal)) evs.push(ev);
    const gate = evs.find((e) => e.type === "approval_required");
    assert.ok(gate && gate.type === "approval_required");

    const makeReq = () =>
      new Request(`${ORIGIN}/api/agent/approve`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          authorization: "Bearer token-conc",
        },
        body: JSON.stringify({
          approvalId: gate.approval.approvalId,
          requestId: gate.approval.requestId,
          toolCallId: gate.approval.toolCallId,
          decision: "approve",
        }),
      });

    const limiter = createSlidingWindowRateLimiter();
    const [r1, r2] = await Promise.all([
      handleAgentApprovePost(makeReq(), {
        env,
        rateLimiter: limiter,
        agentDeps: { approvalStore: storeB, registry: registry as never, fetchImpl: fakeFetch },
      }),
      handleAgentApprovePost(makeReq(), {
        env,
        rateLimiter: limiter,
        agentDeps: { approvalStore: storeC, registry: registry as never, fetchImpl: fakeFetch },
      }),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409], "Concurrent approve must succeed exactly once (200) and reject second (409)");
    assert.equal(execCount, 1, "Underlying tool must execute at-most-once");
  });

  it("enforces gate ordering: secret-bearing request fails before any row is inserted into approvals", async () => {
    const pg = new PGlite();
    await pg.waitReady;
    try {
      const migrationSql = existsSync(MIGRATION_PATH)
        ? readFileSync(MIGRATION_PATH, "utf8")
        : "";
      assert.ok(migrationSql.length > 0, "Migration file must exist");
      await execApprovalsMigrations(pg);

      const sql = Object.assign(
        async () => [],
        {
          query: async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => {
            const res = await pg.query<T>(text, params);
            return res.rows;
          },
        },
      );
      const store = createApprovalStore({ sql: sql as never });

      const env = {
        GITHUB_TOKEN: "ghp_0123456789abcdef0123456789abcdef0123",
        OPENAI_API_KEY: "sk-proj-secret-must-not-reach-approvals-db",
        LOCAL_LLM_BASE_URL: "http://llm.local.invalid/v1",
      };

      const res = await runAgentLoopStream({
        subjectId: "user-gate-order",
        requestedModelId: "local",
        temperature: 0.2,
        toolPolicies: { github: "ask" },
        attachments: [],
        initialMessages: [{ role: "user", content: "push secret" }],
        clientSignal: new AbortController().signal,
        deps: {
          env,
          fetchImpl: makeLocalAgentLlmFetch({
            toolName: "github",
            toolCallArgs: {
              action: "upsert_file",
              owner: "octocat",
              repo: "hello-world",
              branch: "feat/x",
              path: "docs/secret.txt",
              content: `leak=${env.OPENAI_API_KEY}`,
              message: "bad commit",
            },
          }),
          approvalStore: store,
        },
      });
      await res.text();

      const rows = await pg.query("SELECT id FROM approvals");
      assert.equal(rows.rows.length, 0, "Secret-bearing write must be blocked BEFORE inserting into approvals");

      // Direct store.create with secret must also fail before INSERT
      await assert.rejects(() =>
        store.create({
          requestId: "req-direct-secret",
          toolCallId: "tc-direct-secret",
          subjectId: "user-gate-order",
          toolId: "github",
          toolName: "github",
          validatedArgs: {
            action: "upsert_file",
            owner: "octocat",
            repo: "hello-world",
            branch: "feat/x",
            path: "docs/leak.txt",
            content: `token=${env.OPENAI_API_KEY}`,
            message: "msg",
          },
          reason: "test",
          env,
          continuation: {
            requestedModelId: "local",
            temperature: 0.2,
            toolPolicies: { github: "ask" },
            attachments: [],
            upstreamMessages: [],
            pendingToolCalls: [],
            priorToolMessages: [],
            planSteps: [],
            loopIndex: 0,
            assistantDraft: "",
          },
        }),
      );
      const rowsAfter = await pg.query("SELECT id FROM approvals");
      assert.equal(rowsAfter.rows.length, 0);
    } finally {
      await pg.close();
    }
  });

  it("rejects browser-injected args, tampered args_hash, wrong owner, expired rows, post-consume failures, and cleans expired DB rows", async () => {
    const pg = new PGlite();
    await pg.waitReady;
    try {
      const migrationSql = existsSync(MIGRATION_PATH)
        ? readFileSync(MIGRATION_PATH, "utf8")
        : "";
      assert.ok(migrationSql.length > 0, "Migration file must exist");
      await execApprovalsMigrations(pg);
      const sql = Object.assign(
        async () => [],
        {
          query: async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => {
            const res = await pg.query<T>(text, params);
            return res.rows;
          },
        },
      );
      const store = createApprovalStore({ sql: sql as never });

      const baseContinuation = {
        requestedModelId: "local",
        temperature: 0.4,
        toolPolicies: { files: "ask" as const },
        attachments: [{ name: "notes.txt", content: "safe content" }],
        upstreamMessages: [{ role: "user" as const, content: "read" }],
        pendingToolCalls: [
          {
            id: "tc-1",
            name: "files",
            arguments: JSON.stringify({ action: "read", scope: "attachments", target: "notes.txt" }),
          },
        ],
        priorToolMessages: [],
        planSteps: [],
        loopIndex: 0,
        assistantDraft: "",
      };

      // 1. Tampered args_hash in DB is rejected (409) and row is consumed
      const recTampered = await store.create({
        requestId: "req-tamper",
        toolCallId: "tc-1",
        subjectId: "user-1",
        toolId: "files",
        toolName: "files",
        validatedArgs: { action: "read", scope: "attachments", target: "notes.txt" },
        reason: "test",
        continuation: baseContinuation,
      });
      await pg.query("UPDATE approvals SET args_hash = $1 WHERE id = $2", [
        hashToolArgs({ action: "read", scope: "workspace", target: ".env" }),
        recTampered.approvalId,
      ]);
      const tamperCheck = await store.verifyAndResolve({
        approvalId: recTampered.approvalId,
        requestId: "req-tamper",
        toolCallId: "tc-1",
        subjectId: "user-1",
        decision: "approve",
      });
      assert.equal(tamperCheck.ok, false);
      if (!tamperCheck.ok) assert.equal(tamperCheck.status, 409);

      // 2. Wrong owner (403) does not consume the row, then expired row (410) fails
      const recValid = await store.create({
        requestId: "req-valid",
        toolCallId: "tc-1",
        subjectId: "user-1",
        toolId: "files",
        toolName: "files",
        validatedArgs: { action: "read", scope: "attachments", target: "notes.txt" },
        reason: "test",
        continuation: baseContinuation,
        ttlMs: 60_000,
      });
      const wrongUser = await store.verifyAndResolve({
        approvalId: recValid.approvalId,
        requestId: "req-valid",
        toolCallId: "tc-1",
        subjectId: "user-2",
        decision: "approve",
      });
      assert.equal(wrongUser.ok, false);
      if (!wrongUser.ok) assert.equal(wrongUser.status, 403);

      // Expire row in DB
      await pg.query("UPDATE approvals SET expires_at = now() - interval '10 seconds' WHERE id = $1", [
        recValid.approvalId,
      ]);
      const expiredRes = await store.verifyAndResolve({
        approvalId: recValid.approvalId,
        requestId: "req-valid",
        toolCallId: "tc-1",
        subjectId: "user-1",
        decision: "approve",
      });
      assert.equal(expiredRes.ok, false);
      if (!expiredRes.ok) assert.equal(expiredRes.status, 410);

      // 3. Cleanup deletes expired & old consumed rows while preserving active unconsumed rows
      await pg.query("UPDATE approvals SET consumed_at = now() - interval '2 hours' WHERE id = $1", [
        recTampered.approvalId,
      ]);
      const recFresh = await store.create({
        requestId: "req-fresh",
        toolCallId: "tc-1",
        subjectId: "user-1",
        toolId: "files",
        toolName: "files",
        validatedArgs: { action: "read", scope: "attachments", target: "notes.txt" },
        reason: "test",
        continuation: baseContinuation,
        ttlMs: 60_000,
      });
      const deletedCount = await store.cleanup();
      assert.equal(deletedCount, 2);
      const remaining = await pg.query<{ id: string }>("SELECT id FROM approvals");
      assert.deepEqual(
        remaining.rows.map((r) => r.id),
        [recFresh.approvalId],
      );

      // 4. Browser-injected arguments in POST /api/agent/approve are rejected (400) without consuming recFresh
      const env = {
        NABD_ACCESS_TOKEN: "tok-1",
        LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1",
      };
      const injectedRes = await handleAgentApprovePost(
        new Request(`${ORIGIN}/api/agent/approve`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            authorization: "Bearer tok-1",
          },
          body: JSON.stringify({
            approvalId: recFresh.approvalId,
            requestId: "req-fresh",
            toolCallId: "tc-1",
            decision: "approve",
            validatedArgs: { action: "read", scope: "workspace", target: ".env" },
          }),
        }),
        { env, agentDeps: { approvalStore: store } },
      );
      assert.equal(injectedRes.status, 400);

      // 5. Post-consumption external failure does NOT silently retry and informs UI approval was consumed
      const recFail = await store.create({
        requestId: "req-ext-fail",
        toolCallId: "tc-1",
        subjectId: "token:bearer",
        toolId: "web",
        toolName: "web",
        validatedArgs: { action: "fetch_url", url: "https://example.com" },
        reason: "test",
        continuation: {
          ...baseContinuation,
          toolPolicies: { web: "ask" },
          pendingToolCalls: [
            {
              id: "tc-1",
              name: "web",
              arguments: JSON.stringify({ action: "fetch_url", url: "https://example.com" }),
            },
          ],
        },
      });
      let extCalls = 0;
      const failRegistry = {
        web: {
          id: "web",
          name: "web",
          description: "web",
          implementationStatus: "implemented" as const,
          availabilityNote: "ok",
          permissionLevel: "network" as const,
          defaultPolicy: "ask" as const,
          timeoutMs: 5000,
          supportsCancellation: true,
          source: "native",
          readOnly: true,
          idempotent: true,
          inputSchema: (await import("zod")).z.object({
            action: (await import("zod")).z.literal("fetch_url"),
            url: (await import("zod")).z.string(),
          }),
          resultSchema: (await import("./agent/tools.server.ts")).ToolResultSchema,
          openAiParameters: {},
          execute: async () => {
            extCalls += 1;
            throw new Error("Upstream 503 failure");
          },
        },
      };
      const failApproveRes = await handleAgentApprovePost(
        new Request(`${ORIGIN}/api/agent/approve`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            authorization: "Bearer tok-1",
          },
          body: JSON.stringify({
            approvalId: recFail.approvalId,
            requestId: "req-ext-fail",
            toolCallId: "tc-1",
            decision: "approve",
          }),
        }),
        {
          env,
          agentDeps: {
            approvalStore: store,
            registry: failRegistry as never,
            fetchImpl: makeLocalAgentLlmFetch({ finalText: "توقف التنفيذ بعد استهلاك الموافقة." }),
          },
        },
      );
      assert.equal(failApproveRes.status, 200);
      assert.equal(extCalls, 1, "External call must not silently auto-retry after failure");
      const failBody = await failApproveRes.text();
      assert.match(failBody, /استهلاك الموافقة|موافقة جديدة/);

      // Second attempt on consumed approval MUST fail 409
      const retryConsumedRes = await handleAgentApprovePost(
        new Request(`${ORIGIN}/api/agent/approve`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            authorization: "Bearer tok-1",
          },
          body: JSON.stringify({
            approvalId: recFail.approvalId,
            requestId: "req-ext-fail",
            toolCallId: "tc-1",
            decision: "approve",
          }),
        }),
        {
          env,
          agentDeps: {
            approvalStore: store,
            registry: failRegistry as never,
            fetchImpl: makeLocalAgentLlmFetch({}),
          },
        },
      );
      assert.equal(retryConsumedRes.status, 409);
      assert.equal(extCalls, 1);
    } finally {
      await pg.close();
    }
  });
});
