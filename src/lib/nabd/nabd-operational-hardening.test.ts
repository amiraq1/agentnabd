/**
 * nabd-operational-hardening.test.ts — Fail-first & closing tests for Phase 3 (PR #3):
 * 1. GitHub write fail-closed in production when NABD_GITHUB_WRITE_ALLOWLIST is missing/empty + branch/PR only
 * 2. Distributed Upstash Ratelimit with non-colliding (user, ip, operation) keys
 * 3. Upstash outage/timeout policy (fail-closed 503 for agent_approve & github_write, fail-open local fallback for chat without leaking secrets)
 * 4. firecrawlApiKey removal from client + persist v2 migration + server-only FIRECRAWL_API_KEY
 * 5. Main branch GitHub Ruleset script + least-privilege env docs
 */

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createApprovalStore } from "./agent/approvals.server.ts";
import { handleAgentApprovePost } from "./agent/approve-handler.server.ts";
import { resumeAgentApproval, runAgentLoopStream } from "./agent/engine.server.ts";
import { validateGithubWritePreExecution } from "./agent/github-write.server.ts";
import { handleChatPost } from "./chat-handler.server.ts";
import { ChatPayloadSchema, buildRateLimitKey, extractClientIp } from "./chat.server.ts";
import { LEGACY_STORAGE_KEY, STORAGE_NAME } from "./catalog.ts";
import { useNabd } from "./store.ts";
import { readStructuredStream } from "./stream.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "../../..");
const ORIGIN = "https://nabd.example";

function makeOpenAiToolCallSse(id: string, name: string, args: Record<string, unknown>): Response {
  const enc = new TextEncoder();
  const payload =
    `data: ${JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
          },
          finish_reason: "tool_calls",
        },
      ],
    })}\n\n` + "data: [DONE]\n\n";
  return new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(enc.encode(payload));
        c.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

describe("PR #3 — Operational Hardening (Phase 3)", () => {
  const prevSettings = structuredClone(useNabd.getState().settings);

  afterEach(() => {
    useNabd.setState({ settings: prevSettings });
  });

  it("1. fails closed on GitHub writes in production when NABD_GITHUB_WRITE_ALLOWLIST is missing/empty, and enforces branch+PR only", async () => {
    for (const prodEnv of [
      { NODE_ENV: "production", GITHUB_TOKEN: "ghp_prod_token_123456" },
      { NODE_ENV: "production", GITHUB_TOKEN: "ghp_prod_token_123456", NABD_GITHUB_WRITE_ALLOWLIST: "" },
      { VERCEL: "1", GITHUB_TOKEN: "ghp_prod_token_123456", NABD_GITHUB_WRITE_ALLOWLIST: "   " },
    ]) {
      const check = validateGithubWritePreExecution(
        {
          action: "create_branch",
          owner: "amiraq1",
          repo: "agentnabd",
          branch: "feat/safe",
        },
        prodEnv,
      );
      assert.ok(check, "Expected validation failure in production without allowlist");
      assert.equal(check.errorCode, "write_allowlist_misconfigured");
    }

    // Engine loop must fail BEFORE approval gate and make 0 GitHub HTTP calls
    let githubCalls = 0;
    let llmRound = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("api.github.com")) {
        githubCalls += 1;
        throw new Error("Should never call GitHub API");
      }
      llmRound += 1;
      if (llmRound === 1) {
        return makeOpenAiToolCallSse("tc_gh_prod", "github", {
          action: "upsert_file",
          owner: "amiraq1",
          repo: "agentnabd",
          branch: "feat/safe",
          path: "notes/hi.txt",
          content: "hello",
          message: "test",
        });
      }
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"رُفضت العملية قبل الإرسال."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };

    const res = await runAgentLoopStream({
      subjectId: "user-prod-1",
      requestedModelId: "local",
      temperature: 0.2,
      toolPolicies: { github: "ask" },
      attachments: [],
      initialMessages: [{ role: "user", content: "Write file on GitHub" }],
      clientSignal: new AbortController().signal,
      deps: {
        env: {
          NODE_ENV: "production",
          LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1",
          GITHUB_TOKEN: "ghp_prod_token_123456",
        },
        fetchImpl,
        approvalStore: createApprovalStore(),
      },
    });
    const events = [];
    for await (const ev of readStructuredStream(res, new AbortController().signal)) {
      events.push(ev);
    }
    assert.equal(githubCalls, 0);
    assert.equal(events.some((e) => e.type === "approval_required"), false);
    const toolRes = events.find((e) => e.type === "tool_result");
    assert.ok(toolRes && toolRes.type === "tool_result");
    assert.equal(toolRes.ok, false);
    assert.equal(toolRes.errorCode, "write_allowlist_misconfigured");

    // Writing directly to main or default branch is always blocked
    for (const protectedTarget of ["main", "MAIN", "master"]) {
      const directErr = validateGithubWritePreExecution(
        {
          action: "upsert_file",
          owner: "amiraq1",
          repo: "agentnabd",
          branch: protectedTarget,
          path: "README.md",
          content: "hi",
          message: "direct main push",
        },
        {
          NODE_ENV: "production",
          GITHUB_TOKEN: "ghp_prod_token_123456",
          NABD_GITHUB_WRITE_ALLOWLIST: "amiraq1/agentnabd",
        },
      );
      assert.equal(directErr?.errorCode, "protected_branch");
    }
  });

  it("2. isolates distributed Upstash ratelimit keys by (user, ip, operation) without header spoofing", async () => {
    const keyChatAlice = buildRateLimitKey("chat", "alice", "203.0.113.5");
    const keyApproveAlice = buildRateLimitKey("agent_approve" as never, "alice", "203.0.113.5");
    const keyGithubAlice = buildRateLimitKey("github_write" as never, "alice", "203.0.113.5");
    const keyChatBob = buildRateLimitKey("chat", "bob", "203.0.113.5");
    const keyChatAliceOtherIp = buildRateLimitKey("chat", "alice", "198.51.100.9");

    assert.equal(new Set([keyChatAlice, keyApproveAlice, keyGithubAlice, keyChatBob, keyChatAliceOtherIp]).size, 5);
    assert.match(keyApproveAlice, /op:agent_approve/);
    assert.match(keyGithubAlice, /op:github_write/);

    // Spoofed X-Forwarded-For without trusted proxy yields null -> :ip:untrusted
    const spoofReq = new Request(`${ORIGIN}/api/chat`, {
      headers: { "x-forwarded-for": "198.51.100.77" },
    });
    assert.equal(extractClientIp(spoofReq, {}), null);
    assert.notEqual(
      buildRateLimitKey("chat", "alice", extractClientIp(spoofReq, {})),
      keyChatAlice,
    );

    const mod = (await import("./ratelimit.server.ts").catch(() => null)) as {
      createUpstashOperationLimiter?: (opts: unknown) => {
        checkOperation(input: {
          operation: "chat" | "agent_approve" | "github_write";
          subjectId: string;
          clientIp: string | null;
          env: NodeJS.ProcessEnv;
        }): Promise<{ allowed: boolean; remaining: number; source: string; serviceUnavailable?: boolean }>;
      };
    } | null;
    assert.ok(mod?.createUpstashOperationLimiter, "Expected ratelimit.server.ts with createUpstashOperationLimiter");

    // Mock Requester returning @upstash/ratelimit slidingWindow tuples [remainingTokens, effectiveLimit]
    const calls: string[] = [];
    const counters = new Map<string, number>();
    const fakeRequester = {
      async request<TResult>(req: { path?: string[]; body?: unknown }): Promise<{ result?: TResult }> {
        const serialized = JSON.stringify(req.body ?? req.path ?? {});
        calls.push(serialized);
        const rawArr = Array.isArray(req.body) ? req.body : [];
        const idMatch = serialized.match(/op:[^":]+:user:[^":]+:ip:[^":]+/);
        const bucket = idMatch?.[0] ?? String(rawArr[3] ?? rawArr[1] ?? "unknown");
        const count = (counters.get(bucket) ?? 0) + 1;
        counters.set(bucket, count);
        const remaining = count <= 1 ? 0 : -1;
        return { result: [remaining, 1] as TResult };
      },
    };

    const limiter = mod.createUpstashOperationLimiter({
      requester: fakeRequester,
      limits: {
        chat: { maxRequests: 1, windowSec: 60 },
        agent_approve: { maxRequests: 1, windowSec: 60 },
        github_write: { maxRequests: 1, windowSec: 60 },
      },
    });
    const env = {
      NODE_ENV: "production",
      UPSTASH_REDIS_REST_URL: "https://mock.upstash.io",
      UPSTASH_REDIS_REST_TOKEN: "upstash_secret_tok_987654",
    };

    const rChat1 = await limiter.checkOperation({ operation: "chat", subjectId: "alice", clientIp: "1.1.1.1", env });
    const rChat2 = await limiter.checkOperation({ operation: "chat", subjectId: "alice", clientIp: "1.1.1.1", env });
    const rApprove1 = await limiter.checkOperation({ operation: "agent_approve", subjectId: "alice", clientIp: "1.1.1.1", env });
    const rGithub1 = await limiter.checkOperation({ operation: "github_write", subjectId: "alice", clientIp: "1.1.1.1", env });
    const rBobChat1 = await limiter.checkOperation({ operation: "chat", subjectId: "bob", clientIp: "1.1.1.1", env });

    assert.equal(rChat1.allowed, true);
    assert.equal(rChat1.source, "upstash");
    assert.equal(rChat2.allowed, false, "2nd chat request by Alice within limit=1 must be rejected");
    assert.equal(rApprove1.allowed, true, "agent_approve quota is isolated from chat");
    assert.equal(rGithub1.allowed, true, "github_write quota is isolated from chat and agent_approve");
    assert.equal(rBobChat1.allowed, true, "Bob quota is isolated from Alice");
    assert.ok(calls.some((c) => c.includes("op:chat:")));
    assert.ok(calls.some((c) => c.includes("op:agent_approve:")));
    assert.ok(calls.some((c) => c.includes("op:github_write:")));
  });

  it("3. enforces fail-closed 503 for agent_approve/github_write and fail-open local fallback for chat on Upstash failure/timeout without leaking secrets", async () => {
    const mod = (await import("./ratelimit.server.ts").catch(() => null)) as {
      createUpstashOperationLimiter?: (opts: unknown) => {
        checkOperation: (input: {
          operation: "chat" | "agent_approve" | "github_write";
          subjectId: string;
          clientIp: string | null;
          env: NodeJS.ProcessEnv;
        }) => Promise<{ allowed: boolean; source: string; serviceUnavailable?: boolean }>;
      };
    } | null;
    assert.ok(mod?.createUpstashOperationLimiter, "Expected ratelimit.server.ts");

    const UPSTASH_SECRET_URL = "https://upstash-internal.example.invalid";
    const UPSTASH_SECRET_TOKEN = "upstash_top_secret_token_xyz123";
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "production",
      NABD_ACCESS_TOKEN: "access-token-123456",
      UPSTASH_REDIS_REST_URL: UPSTASH_SECRET_URL,
      UPSTASH_REDIS_REST_TOKEN: UPSTASH_SECRET_TOKEN,
      LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1",
      GITHUB_TOKEN: "ghp_prod_token_123456",
      NABD_GITHUB_WRITE_ALLOWLIST: "amiraq1/agentnabd",
    };

    const warnLogs: string[] = [];
    const hangingOrErrorLimiter = mod.createUpstashOperationLimiter({
      timeoutMs: 25,
      logger: {
        warn: (msg: string, meta?: unknown) => warnLogs.push(`${msg} ${JSON.stringify(meta ?? {})}`),
      },
      requester: {
        async request() {
          throw new Error(`Connection failed to ${UPSTASH_SECRET_URL} with Bearer ${UPSTASH_SECRET_TOKEN}`);
        },
      },
    });

    const approvalStore = createApprovalStore();
    const rec = await approvalStore.create({
      requestId: "req-upstash-outage",
      toolCallId: "tc-1",
      subjectId: "token:bearer",
      toolId: "github",
      toolName: "github",
      validatedArgs: {
        action: "create_branch",
        owner: "amiraq1",
        repo: "agentnabd",
        branch: "feat/test-branch",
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
    });

    // agent_approve MUST fail-closed with 503 and NOT consume the approval row
    const approveRes = await handleAgentApprovePost(
      new Request(`${ORIGIN}/api/agent/approve`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          authorization: "Bearer access-token-123456",
        },
        body: JSON.stringify({
          approvalId: rec.approvalId,
          requestId: "req-upstash-outage",
          toolCallId: "tc-1",
          decision: "approve",
        }),
      }),
      {
        env,
        rateLimiter: hangingOrErrorLimiter as never,
        agentDeps: { approvalStore },
      },
    );
    assert.equal(approveRes.status, 503);
    const bodyText = await approveRes.text();
    assert.equal(bodyText.includes(UPSTASH_SECRET_TOKEN), false);
    assert.equal((await approvalStore.get(rec.approvalId))?.status, "pending");

    // github_write direct operation check MUST fail-closed
    const ghWriteRes = await hangingOrErrorLimiter.checkOperation({
      operation: "github_write",
      subjectId: "token:bearer",
      clientIp: null,
      env,
    });
    assert.equal(ghWriteRes.allowed, false);
    assert.equal(ghWriteRes.serviceUnavailable, true);

    // Timeout simulation also fails-closed for github_write/agent_approve and fails-open for chat
    const timingOutLimiter = mod.createUpstashOperationLimiter({
      timeoutMs: 20,
      limits: { chat: { maxRequests: 1, windowSec: 60 } },
      logger: {
        warn: (msg: string, meta?: unknown) => warnLogs.push(`${msg} ${JSON.stringify(meta ?? {})}`),
      },
      requester: {
        async request() {
          return await new Promise(() => {});
        },
      },
    });

    const ghTimeout = await timingOutLimiter.checkOperation({
      operation: "github_write",
      subjectId: "token:bearer",
      clientIp: null,
      env,
    });
    assert.equal(ghTimeout.allowed, false);
    assert.equal(ghTimeout.serviceUnavailable, true);

    // chat MUST fail-open via local fallback and still enforce local fallback quota!
    const chatFetch: typeof fetch = async () => {
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };

    const chatRes1 = await handleChatPost(
      new Request(`${ORIGIN}/api/chat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          authorization: "Bearer access-token-123456",
        },
        body: JSON.stringify({ model: "local", messages: [{ role: "user", content: "hi" }] }),
      }),
      { env, fetchImpl: chatFetch, rateLimiter: timingOutLimiter as never },
    );
    assert.equal(chatRes1.status, 200);

    // Local fallback still enforces 429 on 2nd chat request within local fallback limit=1
    const chatRes2 = await handleChatPost(
      new Request(`${ORIGIN}/api/chat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          authorization: "Bearer access-token-123456",
        },
        body: JSON.stringify({ model: "local", messages: [{ role: "user", content: "hi 2" }] }),
      }),
      { env, fetchImpl: chatFetch, rateLimiter: timingOutLimiter as never },
    );
    assert.equal(chatRes2.status, 429);

    // Structured warning logged without leaking Upstash secrets
    assert.ok(warnLogs.length > 0, "Expected structured warning logs on Upstash fallback");
    assert.equal(warnLogs.join("\n").includes(UPSTASH_SECRET_TOKEN), false);
    assert.equal(warnLogs.join("\n").includes(UPSTASH_SECRET_URL), false);

    // resumeAgentApproval with github_write MUST fail closed with 503 if Upstash times out on github_write
    const ghResumeRes = await resumeAgentApproval({
      approvalId: rec.approvalId,
      requestId: "req-upstash-outage",
      toolCallId: "tc-1",
      subjectId: "token:bearer",
      decision: "approve",
      clientSignal: new AbortController().signal,
      deps: {
        env,
        approvalStore,
        rateLimiter: timingOutLimiter as never,
      },
    });
    assert.equal(ghResumeRes.ok, false);
    if (!ghResumeRes.ok) {
      assert.equal(ghResumeRes.status, 503);
      assert.equal(ghResumeRes.errorCode, "service_unavailable");
    }

    // Missing Upstash credentials in production: fail-closed 503 on /api/agent/approve, fail-open 200 on /api/chat
    const prodNoUpstashEnv: NodeJS.ProcessEnv = {
      NODE_ENV: "production",
      NABD_ACCESS_TOKEN: "access-token-123456",
      LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1",
    };
    const prodApproveNoUpstash = await handleAgentApprovePost(
      new Request(`${ORIGIN}/api/agent/approve`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          authorization: "Bearer access-token-123456",
        },
        body: JSON.stringify({
          approvalId: rec.approvalId,
          requestId: "req-upstash-outage",
          toolCallId: "tc-1",
          decision: "approve",
        }),
      }),
      { env: prodNoUpstashEnv, agentDeps: { approvalStore } },
    );
    assert.equal(prodApproveNoUpstash.status, 503);

    const prodChatNoUpstash = await handleChatPost(
      new Request(`${ORIGIN}/api/chat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          authorization: "Bearer access-token-123456",
        },
        body: JSON.stringify({ model: "local", messages: [{ role: "user", content: "hi" }] }),
      }),
      { env: prodNoUpstashEnv, fetchImpl: chatFetch },
    );
    assert.equal(prodChatNoUpstash.status, 200);
  });

  it("4. removes firecrawlApiKey from browser persistence (migrating old localStorage) and uses server env FIRECRAWL_API_KEY exclusively", async () => {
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
      const legacySnapshot = {
        state: {
          mode: "agent",
          settings: {
            streamSpeed: "fast",
            temperature: 0.4,
            systemPrompt: "test",
            endpoint: "/api/chat",
            firecrawlApiKey: "fc-legacy-browser-secret-999",
            parallelMcpUrl: "https://mcp.parallel.ai/mcp",
          },
        },
        version: 0,
      };
      mem.set(STORAGE_NAME, JSON.stringify(legacySnapshot));
      mem.set(LEGACY_STORAGE_KEY, JSON.stringify(legacySnapshot.state));

      await useNabd.persist.rehydrate();
      assert.equal(useNabd.persist.getOptions().version, 2);
      assert.equal(typeof useNabd.persist.getOptions().migrate, "function");
      assert.equal("firecrawlApiKey" in (useNabd.getState().settings as unknown as Record<string, unknown>), false);

      // Persist again via saveSettings and verify nothing writes firecrawlApiKey into localStorage
      useNabd.getState().saveSettings("dark", {
        streamSpeed: "fast",
        temperature: 0.5,
        systemPrompt: "clean",
        endpoint: "/api/chat",
        parallelMcpUrl: "https://mcp.parallel.ai/mcp",
      } as never);
      const savedRaw = mem.get(STORAGE_NAME) ?? "";
      assert.equal(savedRaw.includes("fc-legacy-browser-secret-999"), false);
      assert.equal(savedRaw.includes("firecrawlApiKey"), false);
    } finally {
      if (prevStorage === undefined) delete g.localStorage;
      else g.localStorage = prevStorage;
    }

    // Schema & API handler must reject client-supplied firecrawlApiKey and rely solely on process.env.FIRECRAWL_API_KEY
    const schemaRes = ChatPayloadSchema.safeParse({
      model: "local",
      mode: "agent",
      firecrawlApiKey: "fc-client-injected-key",
      messages: [{ role: "user", content: "fetch url" }],
    });
    assert.equal(schemaRes.success, false, "ChatPayloadSchema must reject client firecrawlApiKey");

    const httpRes = await handleChatPost(
      new Request(`${ORIGIN}/api/chat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          authorization: "Bearer tok-fc",
        },
        body: JSON.stringify({
          model: "local",
          mode: "agent",
          firecrawlApiKey: "fc-client-injected-key",
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
      {
        env: {
          NABD_ACCESS_TOKEN: "tok-fc",
          LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1",
          FIRECRAWL_API_KEY: "fc-server-only-key",
        },
      },
    );
    assert.equal(httpRes.status, 400);

    // Valid request without client key uses strictly env.FIRECRAWL_API_KEY
    let seenFirecrawlAuth = "";
    let llmRound = 0;
    const fcFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.startsWith("https://api.firecrawl.dev/")) {
        seenFirecrawlAuth = new Headers(init?.headers).get("authorization") ?? "";
        return new Response(
          JSON.stringify({ success: true, data: { markdown: "Firecrawl Markdown" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      llmRound += 1;
      if (llmRound === 1) {
        return makeOpenAiToolCallSse("tc_fc_1", "web", {
          action: "fetch_url",
          url: "https://example.com/article",
        });
      }
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"تم الجلب."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
    const validFcRes = await handleChatPost(
      new Request(`${ORIGIN}/api/chat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          authorization: "Bearer tok-fc",
        },
        body: JSON.stringify({
          model: "local",
          mode: "agent",
          toolPolicies: { web: "auto" },
          messages: [{ role: "user", content: "fetch https://example.com/article" }],
        }),
      }),
      {
        env: {
          NABD_ACCESS_TOKEN: "tok-fc",
          LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1",
          FIRECRAWL_API_KEY: "fc-server-only-key",
        },
        fetchImpl: fcFetch,
        agentDeps: {
          fetchImpl: fcFetch,
          dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
        },
      },
    );
    assert.equal(validFcRes.status, 200);
    for await (const _ev of readStructuredStream(validFcRes, new AbortController().signal)) {
      // drain stream
    }
    assert.equal(seenFirecrawlAuth, "Bearer fc-server-only-key");

    const workspaceSrc = readFileSync(resolve(REPO_ROOT, "src/components/nabd/Workspace.tsx"), "utf8");
    assert.equal(workspaceSrc.includes("firecrawlApiKey"), false);
  });

  it("5. ships main branch Ruleset script and least-privilege GitHub/Upstash documentation", async () => {
    const scriptPath = resolve(REPO_ROOT, "scripts/setup-main-ruleset.mjs");
    assert.equal(existsSync(scriptPath), true, "Expected scripts/setup-main-ruleset.mjs");
    const mod = (await import(pathToFileURL(scriptPath).href).catch(() => null)) as {
      buildMainBranchRulesetPayload?: () => {
        target: string;
        enforcement: string;
        bypass_actors: unknown[];
        conditions: { ref_name: { include: string[] } };
        rules: Array<{ type: string; parameters?: Record<string, unknown> }>;
      };
    } | null;
    assert.ok(mod?.buildMainBranchRulesetPayload, "Expected buildMainBranchRulesetPayload export");
    const ruleset = mod.buildMainBranchRulesetPayload();
    assert.equal(ruleset.target, "branch");
    assert.equal(ruleset.enforcement, "active");
    assert.deepEqual(ruleset.bypass_actors, []);
    assert.equal(ruleset.conditions.ref_name.include.includes("refs/heads/main"), true);
    assert.equal(ruleset.rules.some((r) => r.type === "deletion"), true);
    assert.equal(ruleset.rules.some((r) => r.type === "non_fast_forward"), true);
    const prRule = ruleset.rules.find((r) => r.type === "pull_request");
    assert.equal(prRule?.parameters?.required_approving_review_count, 0);
    const ciRule = ruleset.rules.find((r) => r.type === "required_status_checks");
    assert.ok(ciRule);

    const envExample = readFileSync(resolve(REPO_ROOT, ".env.example"), "utf8");
    assert.match(envExample, /GitHub App/);
    assert.match(envExample, /UPSTASH_REDIS_REST_URL/);
    assert.match(envExample, /UPSTASH_REDIS_REST_TOKEN/);
    assert.match(envExample, /FIRECRAWL_API_KEY/);
  });
});
