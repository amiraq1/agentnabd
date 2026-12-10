import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createApprovalStore } from "./agent/approvals.server.ts";
import { handleAgentApprovePost } from "./agent/approve-handler.server.ts";
import { runAgentLoopStream } from "./agent/engine.server.ts";
import { createToolRegistry } from "./agent/tools.server.ts";
import {
  DEFAULT_OPENAI_MODEL,
  DEFAULT_OPENROUTER_MODEL,
  MODELS,
  STORAGE_NAME,
  getModelEffectiveCapability,
  modelById,
  reconcileTools,
  resolveAgentComposerCompatibility,
  syncToolsWithServerCatalog,
  type ProviderCapabilitySnapshot,
} from "./catalog.ts";
import { handleChatPost } from "./chat-handler.server.ts";
import {
  createSlidingWindowRateLimiter,
  redactSecretsInText,
  sanitizeErrorText,
} from "./chat.server.ts";
import {
  getPublicProviderCapabilities,
  resolveAgentModelCapability,
  resolveDirectProviderConfig,
} from "./providers.server.ts";
import { handleSessionGet } from "./session-handlers.server.ts";
import { useNabd } from "./store.ts";
import { readStructuredStream } from "./stream.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WORKSPACE_TSX_PATH = resolve(TEST_DIR, "../../components/nabd/Workspace.tsx");
const ORIGIN = "https://nabd.example";
const TEST_APPROVAL_SECRET = "test-direct-approval-secret-32-chars";

function makeChatReq(body: unknown, headers?: Record<string, string>): Request {
  return new Request(`${ORIGIN}/api/chat`, {
    method: "POST",
    headers: {
      origin: ORIGIN,
      "content-type": "application/json",
      authorization: "Bearer test-access-token",
      ...(headers ?? {}),
    },
    body: JSON.stringify(body),
  });
}

function makeApproveReq(body: unknown): Request {
  return new Request(`${ORIGIN}/api/agent/approve`, {
    method: "POST",
    headers: {
      origin: ORIGIN,
      "content-type": "application/json",
      authorization: "Bearer test-access-token",
    },
    body: JSON.stringify(body),
  });
}

function makeTextSseResponse(text: string): Response {
  const payload = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(payload, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function makeToolCallSseResponse(call: { id: string; name: string; arguments: unknown }): Response {
  const payload = [
    `data: ${JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: call.id,
                type: "function",
                function: {
                  name: call.name,
                  arguments: JSON.stringify(call.arguments),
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
  return new Response(payload, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

const UNOROUTER_IDS = ["auto", "anthropic", "google", "openai", "openrouter"] as const;

describe("Model capability metadata & UI compatibility helpers", () => {
  it("separates verified direct tool models from UnoRouter chat-only routes and conditional local models", () => {
    const orDirect = modelById("openrouter-direct");
    assert.equal(orDirect.provider, "openrouter");
    assert.equal(orDirect.upstreamModel, DEFAULT_OPENROUTER_MODEL);
    assert.equal(orDirect.supportsTools, true);
    assert.equal(orDirect.toolSupport, "supported");

    const oaDirect = modelById("openai-direct");
    assert.equal(oaDirect.provider, "openai");
    assert.equal(oaDirect.upstreamModel, DEFAULT_OPENAI_MODEL);
    assert.equal(oaDirect.supportsTools, true);
    assert.equal(oaDirect.toolSupport, "supported");

    for (const id of UNOROUTER_IDS) {
      const m = MODELS.find((x) => x.id === id);
      assert.ok(m, `Missing UnoRouter model ${id}`);
      assert.equal(m.provider, "unorouter");
      assert.equal(m.supportsTools, false);
      assert.equal(m.toolSupport, "chat_only");
    }

    const local = modelById("local");
    assert.equal(local.provider, "local");
    assert.equal(local.supportsTools, false);
    assert.equal(local.toolSupport, "conditional");
  });

  it("suggests only configured compatible providers and never offers unconfigured cloud options", () => {
    const unconfigured: ProviderCapabilitySnapshot = {
      checked: true,
      unorouter: true,
      openrouter: false,
      openai: false,
      local: false,
      openrouterTools: "supported",
      openaiTools: "supported",
      localTools: "conditional",
    };

    const warnNone = resolveAgentComposerCompatibility("auto", "agent", unconfigured);
    assert.equal(warnNone.status, "incompatible");
    assert.deepEqual(warnNone.suggestedModels, []);
    assert.match(warnNone.detail, /OPENROUTER_API_KEY|OPENAI_API_KEY/);

    const openAiOnly: ProviderCapabilitySnapshot = {
      ...unconfigured,
      openai: true,
      openrouterTools: "chat_only",
    };
    const warnOpenAi = resolveAgentComposerCompatibility("auto", "agent", openAiOnly);
    assert.equal(warnOpenAi.status, "incompatible");
    assert.deepEqual(warnOpenAi.suggestedModels, [
      { id: "openai-direct", label: "استخدام OpenAI المباشر" },
    ]);

    const unconfiguredDirect = resolveAgentComposerCompatibility(
      "openrouter-direct",
      "agent",
      unconfigured,
    );
    assert.equal(unconfiguredDirect.status, "unconfigured");
    assert.match(unconfiguredDirect.detail, /OPENROUTER_API_KEY/);

    const beforeAuthChecked: ProviderCapabilitySnapshot = {
      checked: false,
      unorouter: false,
      openrouter: false,
      openai: false,
      local: false,
      openrouterTools: "supported",
      openaiTools: "supported",
      localTools: "conditional",
    };
    const warnUnchecked = resolveAgentComposerCompatibility("auto", "agent", beforeAuthChecked);
    assert.equal(warnUnchecked.status, "incompatible");
    assert.deepEqual(warnUnchecked.suggestedModels, []);
  });

  it("does not claim overridden custom models support tools unless explicitly enabled", () => {
    const overrideDefaultUnverified = resolveDirectProviderConfig("openrouter", {
      OPENROUTER_API_KEY: "sk-or-test-key",
      OPENROUTER_MODEL: "meta-llama/llama-3.1-8b-instruct",
    });
    assert.equal(overrideDefaultUnverified.configured, true);
    assert.equal(overrideDefaultUnverified.modelOverridden, true);
    assert.equal(overrideDefaultUnverified.toolSupport, "conditional");

    const overrideDisabled = resolveDirectProviderConfig("openrouter", {
      OPENROUTER_API_KEY: "sk-or-test-key",
      OPENROUTER_MODEL: "meta-llama/llama-3.1-8b-instruct",
      OPENROUTER_SUPPORTS_TOOLS: "false",
    });
    assert.equal(overrideDisabled.toolSupport, "chat_only");

    const overrideVerified = resolveDirectProviderConfig("openrouter", {
      OPENROUTER_API_KEY: "sk-or-test-key",
      OPENROUTER_MODEL: "anthropic/claude-3.5-sonnet",
      OPENROUTER_SUPPORTS_TOOLS: "true",
    });
    assert.equal(overrideVerified.toolSupport, "supported");

    const eff = getModelEffectiveCapability(modelById("openrouter-direct"), {
      checked: true,
      unorouter: false,
      openrouter: true,
      openai: false,
      local: false,
      openrouterTools: "conditional",
      openaiTools: "supported",
      localTools: "conditional",
    });
    assert.equal(eff.toolSupport, "conditional");
    assert.match(eff.label, /مخصّص/);
  });
});

describe("Server direct provider routing & fail-closed Agent Mode guardrails", () => {
  it("routes openrouter-direct in Agent Mode directly to openrouter.ai with tools & tool_choice=auto", async () => {
    const captured: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      captured.push({
        url: String(input),
        auth: headers.get("authorization"),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return makeTextSseResponse("استجابة مباشرة من OpenRouter");
    };

    const res = await handleChatPost(
      makeChatReq({
        model: "openrouter-direct",
        mode: "agent",
        toolPolicies: { github: "auto", files: "off", web: "off" },
        messages: [{ role: "user", content: "اختبر OpenRouter" }],
      }),
      {
        env: {
          NABD_ACCESS_TOKEN: "test-access-token",
          OPENROUTER_API_KEY: "sk-or-secret-value-1234",
          UNOROUTER_API_KEY: "sk-uno-must-not-be-used",
        },
        fetchImpl: fakeFetch,
        rateLimiter: createSlidingWindowRateLimiter(),
      },
    );

    assert.equal(res.status, 200);
    const events = [];
    for await (const ev of readStructuredStream(res, new AbortController().signal)) {
      events.push(ev);
    }
    assert.equal(captured.length, 1);
    assert.equal(captured[0]?.url, "https://openrouter.ai/api/v1/chat/completions");
    assert.equal(captured[0]?.auth, "Bearer sk-or-secret-value-1234");
    assert.equal(captured[0]?.body.model, DEFAULT_OPENROUTER_MODEL);
    assert.equal(captured[0]?.body.tool_choice, "auto");
    assert.ok(Array.isArray(captured[0]?.body.tools) && captured[0]!.body.tools.length === 1);

    const startEv = events.find((e) => e.type === "message_start");
    assert.ok(startEv && startEv.type === "message_start");
    assert.equal(startEv.provider, "openrouter");
    assert.equal(startEv.model, DEFAULT_OPENROUTER_MODEL);
  });

  it("routes openai-direct in Agent Mode directly to api.openai.com and respects OPENAI_MODEL override", async () => {
    const captured: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      captured.push({
        url: String(input),
        auth: headers.get("authorization"),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return makeTextSseResponse("استجابة مباشرة من OpenAI");
    };

    const res = await handleChatPost(
      makeChatReq({
        model: "openai-direct",
        mode: "agent",
        toolPolicies: { files: "auto" },
        messages: [{ role: "user", content: "اختبر OpenAI" }],
      }),
      {
        env: {
          NABD_ACCESS_TOKEN: "test-access-token",
          OPENAI_API_KEY: "sk-oa-secret-value-5678",
          OPENAI_MODEL: "gpt-4o",
          OPENAI_SUPPORTS_TOOLS: "true",
        },
        fetchImpl: fakeFetch,
        rateLimiter: createSlidingWindowRateLimiter(),
      },
    );

    assert.equal(res.status, 200);
    for await (const _ev of readStructuredStream(res, new AbortController().signal)) {
      /* drain */
    }
    assert.equal(captured.length, 1);
    assert.equal(captured[0]?.url, "https://api.openai.com/v1/chat/completions");
    assert.equal(captured[0]?.auth, "Bearer sk-oa-secret-value-5678");
    assert.equal(captured[0]?.body.model, "gpt-4o");
    assert.equal(captured[0]?.body.tool_choice, "auto");
    assert.ok(Array.isArray(captured[0]?.body.tools) && captured[0]!.body.tools.length >= 1);
  });

  it("supports direct OpenRouter & OpenAI in chat mode without sending tools or tool_choice", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fakeFetch: typeof fetch = async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return makeTextSseResponse("رد محادثة مباشر");
    };

    const res = await handleChatPost(
      makeChatReq({
        model: "openrouter-direct",
        mode: "chat",
        messages: [{ role: "user", content: "مرحباً" }],
      }),
      {
        env: {
          NABD_ACCESS_TOKEN: "test-access-token",
          OPENROUTER_API_KEY: "sk-or-secret-value-9999",
        },
        fetchImpl: fakeFetch,
        rateLimiter: createSlidingWindowRateLimiter(),
      },
    );

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-nabd-provider"), "openrouter");
    assert.equal(bodies.length, 1);
    assert.equal("tools" in bodies[0]!, false);
    assert.equal("tool_choice" in bodies[0]!, false);
  });

  it("fails closed on every UnoRouter route in Agent Mode with zero outbound calls and zero silent switching", async () => {
    for (const modelId of UNOROUTER_IDS) {
      let fetchCalls = 0;
      const neverFetch: typeof fetch = async () => {
        fetchCalls += 1;
        throw new Error("UnoRouter route must fail closed before fetch");
      };

      const httpRes = await handleChatPost(
        makeChatReq({
          model: modelId,
          mode: "agent",
          toolPolicies: { github: "auto" },
          messages: [{ role: "user", content: "فحص الأدوات" }],
        }),
        {
          env: {
            NABD_ACCESS_TOKEN: "test-access-token",
            UNOROUTER_API_KEY: "sk-uno-present",
            OPENROUTER_API_KEY: "sk-or-present-must-not-auto-switch",
            OPENAI_API_KEY: "sk-oa-present-must-not-auto-switch",
          },
          fetchImpl: neverFetch,
          rateLimiter: createSlidingWindowRateLimiter(),
        },
      );
      assert.equal(httpRes.status, 400, `Expected HTTP 400 for UnoRouter ${modelId} in Agent Mode`);
      assert.equal(fetchCalls, 0);
      const errText = await httpRes.text();
      assert.match(errText, /UnoRouter|للمحادثة فقط/);

      const sseRes = await runAgentLoopStream({
        subjectId: "u1",
        requestedModelId: modelId,
        temperature: 0.3,
        toolPolicies: { github: "auto" },
        attachments: [],
        initialMessages: [{ role: "user", content: "hi" }],
        clientSignal: new AbortController().signal,
        deps: {
          env: { UNOROUTER_API_KEY: "sk-uno-present", OPENROUTER_API_KEY: "sk-or-present" },
          fetchImpl: neverFetch,
        },
      });
      const events = [];
      try {
        for await (const ev of readStructuredStream(sseRes, new AbortController().signal)) {
          events.push(ev);
        }
      } catch {
        // expected stream error event
      }
      assert.equal(fetchCalls, 0);
      assert.equal(events.some((e) => e.type === "delta"), false);
    }

    // Verify exact SSE error emission code from runAgentLoopStream directly
    const sseDirect = await runAgentLoopStream({
      subjectId: "u1",
      requestedModelId: "auto",
      temperature: 0.3,
      toolPolicies: {},
      attachments: [],
      initialMessages: [{ role: "user", content: "hi" }],
      clientSignal: new AbortController().signal,
      deps: { env: { UNOROUTER_API_KEY: "sk-uno-present" } },
    });
    const rawSse = await sseDirect.text();
    assert.match(rawSse, /"code":"unsupported_model_tools"/);
    assert.match(rawSse, /"status":"stopped"/);
  });

  it("fails closed when direct provider key is missing, BASE_URL uses insecure http://, or *_SUPPORTS_TOOLS=false", async () => {
    let fetchCalls = 0;
    const neverFetch: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("Should not call fetch");
    };

    const missingKeyRes = await handleChatPost(
      makeChatReq({
        model: "openrouter-direct",
        mode: "agent",
        messages: [{ role: "user", content: "test" }],
      }),
      {
        env: {
          NABD_ACCESS_TOKEN: "test-access-token",
          UNOROUTER_API_KEY: "sk-uno-present",
          OPENAI_API_KEY: "sk-oa-present",
        },
        fetchImpl: neverFetch,
        rateLimiter: createSlidingWindowRateLimiter(),
      },
    );
    assert.equal(missingKeyRes.status, 503);
    assert.equal(fetchCalls, 0);

    const insecureUrlRes = await handleChatPost(
      makeChatReq({
        model: "openai-direct",
        mode: "agent",
        messages: [{ role: "user", content: "test" }],
      }),
      {
        env: {
          NABD_ACCESS_TOKEN: "test-access-token",
          OPENAI_API_KEY: "sk-oa-present",
          OPENAI_BASE_URL: "http://api.openai.com/v1",
        },
        fetchImpl: neverFetch,
        rateLimiter: createSlidingWindowRateLimiter(),
      },
    );
    assert.equal(insecureUrlRes.status, 503);
    assert.match(await insecureUrlRes.text(), /https:\/\//);
    assert.equal(fetchCalls, 0);

    const localDisabled = resolveAgentModelCapability("local", {
      LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1",
      LOCAL_LLM_SUPPORTS_TOOLS: "false",
    });
    assert.equal(localDisabled.ok, false);
    if (!localDisabled.ok) {
      assert.equal(localDisabled.status, 400);
      assert.equal(localDisabled.code, "unsupported_model_tools");
    }

    const orDisabled = resolveAgentModelCapability("openrouter-direct", {
      OPENROUTER_API_KEY: "sk-or-present",
      OPENROUTER_SUPPORTS_TOOLS: "false",
    });
    assert.equal(orDisabled.ok, false);
    if (!orDisabled.ok) {
      assert.equal(orDisabled.status, 400);
      assert.equal(orDisabled.code, "unsupported_model_tools");
    }
  });

  it("redacts OPENROUTER_API_KEY and OPENAI_API_KEY across sanitizeErrorText, engine error bodies, and session readiness", async () => {
    const secretOr = "sk-or-v1-very-secret-token-alpha";
    const secretOa = "sk-proj-very-secret-token-beta";
    const env = {
      NABD_ACCESS_TOKEN: "test-access-token",
      OPENROUTER_API_KEY: secretOr,
      OPENAI_API_KEY: secretOa,
      OPENROUTER_MODEL: "custom/private-model-name",
    };

    const sanitized = sanitizeErrorText(
      `Upstream failed using key=${secretOr} and bearer ${secretOa}`,
      300,
      env,
    );
    assert.equal(sanitized.includes(secretOr), false);
    assert.equal(sanitized.includes(secretOa), false);
    assert.equal(redactSecretsInText(secretOr, env).includes(secretOr), false);

    // Engine error body redaction + tool-unsupported detection
    const streamRes = await runAgentLoopStream({
      subjectId: "u1",
      requestedModelId: "openrouter-direct",
      temperature: 0.2,
      toolPolicies: { files: "auto" },
      attachments: [],
      initialMessages: [{ role: "user", content: "test" }],
      clientSignal: new AbortController().signal,
      deps: {
        env,
        fetchImpl: async () =>
          new Response(`Model custom/private does not support tools; token ${secretOr} rejected`, {
            status: 400,
          }),
      },
    });
    const sseBody = await streamRes.text();
    assert.equal(sseBody.includes(secretOr), false, "Must never expose API key in SSE error");
    assert.match(sseBody, /"code":"unsupported_model_tools"/);

    // Session endpoint returns safe booleans only when authorized, and omits providers when unauthorized
    const unauthSession = await handleSessionGet(new Request(`${ORIGIN}/api/nabd/session`), env);
    const unauthJson = (await unauthSession.json()) as { providers?: unknown };
    assert.equal(unauthJson.providers, undefined);

    const authSession = await handleSessionGet(
      new Request(`${ORIGIN}/api/nabd/session`, {
        headers: { authorization: "Bearer test-access-token" },
      }),
      env,
    );
    const authText = await authSession.text();
    assert.equal(authText.includes(secretOr), false);
    assert.equal(authText.includes(secretOa), false);
    assert.equal(authText.includes("custom/private-model-name"), false);
    const authJson = JSON.parse(authText) as {
      authenticated: boolean;
      providers: ReturnType<typeof getPublicProviderCapabilities>;
    };
    assert.equal(authJson.authenticated, true);
    assert.equal(authJson.providers.openrouter, true);
    assert.equal(authJson.providers.openai, true);
    assert.equal(authJson.providers.openrouterTools, "conditional");
  });

  it("completes an approval-gated github write flow end-to-end (mocked) via openrouter-direct", async () => {
    const approvalStore = createApprovalStore();
    const env = {
      NABD_ACCESS_TOKEN: "test-access-token",
      NABD_APPROVAL_SECRET: TEST_APPROVAL_SECRET,
      OPENROUTER_API_KEY: "sk-or-test-flow-9876",
      GITHUB_TOKEN: "ghp_fake_token_never_printed_12345",
      NABD_GITHUB_WRITE_ALLOWLIST: "amiraq1/agentnabd",
    };

    let openRouterRound = 0;
    const routedFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.startsWith("https://openrouter.ai/")) {
        assert.equal(url, "https://openrouter.ai/api/v1/chat/completions");
        openRouterRound += 1;
        if (openRouterRound === 1) {
          return makeToolCallSseResponse({
            id: "tc_branch_or_1",
            name: "github",
            arguments: {
              action: "create_branch",
              owner: "amiraq1",
              repo: "agentnabd",
              branch: "feat/test-branch",
              fromBranch: "main",
            },
          });
        }
        return makeTextSseResponse("تم إنشاء الفرع بنجاح عبر OpenRouter المباشر.");
      }
      if (url.endsWith("/repos/amiraq1/agentnabd") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
      }
      if (url.endsWith("/repos/amiraq1/agentnabd/git/ref/heads/main")) {
        return new Response(JSON.stringify({ object: { sha: "a".repeat(40) } }), { status: 200 });
      }
      if (url.endsWith("/repos/amiraq1/agentnabd/git/refs") && init?.method === "POST") {
        return new Response(JSON.stringify({ ref: "refs/heads/feat/test-branch" }), { status: 201 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const registry = createToolRegistry();

    const chatRes = await handleChatPost(
      makeChatReq({
        model: "openrouter-direct",
        mode: "agent",
        toolPolicies: { github: "ask", files: "off", web: "off" },
        messages: [{ role: "user", content: "أنشئ فرع feat/test-branch" }],
      }),
      {
        env,
        fetchImpl: routedFetch,
        rateLimiter: createSlidingWindowRateLimiter(),
        agentDeps: { approvalStore, registry },
      },
    );

    assert.equal(chatRes.status, 200);
    let approvalId = "";
    let requestId = "";
    let toolCallId = "";
    let approvalEvent: Record<string, unknown> | null = null;
    for await (const ev of readStructuredStream(chatRes, new AbortController().signal)) {
      if (ev.type === "approval_required") {
        approvalId = ev.approval.approvalId;
        requestId = ev.approval.requestId;
        toolCallId = ev.approval.toolCallId;
        approvalEvent = ev.approval as unknown as Record<string, unknown>;
      }
    }
    assert.ok(approvalId && approvalEvent, "Must pause cleanly at server approval gate");
    assert.equal("approvalToken" in approvalEvent, false, "Must not send approvalToken to client");

    const approveRes = await handleAgentApprovePost(
      makeApproveReq({
        approvalId,
        requestId,
        toolCallId,
        decision: "approve",
      }),
      {
        env,
        rateLimiter: createSlidingWindowRateLimiter(),
        agentDeps: { approvalStore, registry, fetchImpl: routedFetch },
      },
    );
    assert.equal(approveRes.status, 200);
    const out: string[] = [];
    for await (const ev of readStructuredStream(approveRes, new AbortController().signal)) {
      if (ev.type === "delta") out.push(ev.text);
    }
    assert.equal(openRouterRound, 2);
    assert.match(out.join(""), /OpenRouter المباشر/);
  });
});

describe("Store mode persistence & Workspace composer controls", () => {
  const prevState = useNabd.getState();
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
    useNabd.setState({
      mode: prevState.mode,
      nav: prevState.nav,
      selectedModel: prevState.selectedModel,
      tools: prevState.tools,
      authStatus: prevState.authStatus,
    });
  });

  it("preserves current mode across newChat() and validates persisted state on rehydrate", async () => {
    useNabd.getState().setMode("agent");
    useNabd.getState().newChat();
    assert.equal(useNabd.getState().mode, "agent");
    assert.equal(useNabd.getState().nav, "agent");

    useNabd.getState().setMode("chat");
    useNabd.getState().newChat();
    assert.equal(useNabd.getState().mode, "chat");
    assert.equal(useNabd.getState().nav, "chat");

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
          state: { mode: "agent", nav: "agent", selectedModel: "openrouter-direct" },
          version: 0,
        }),
      );
      await useNabd.persist.rehydrate();
      assert.equal(useNabd.getState().mode, "agent");
      assert.equal(useNabd.getState().selectedModel, "openrouter-direct");

      // Invalid / corrupt persisted values fall back cleanly to valid defaults
      mem.set(
        STORAGE_NAME,
        JSON.stringify({
          state: { mode: "invalid_mode", nav: "unknown_nav", selectedModel: "removed-model" },
          version: 0,
        }),
      );
      useNabd.setState({ mode: "chat", nav: "chat", selectedModel: "auto" });
      await useNabd.persist.rehydrate();
      assert.equal(useNabd.getState().mode, "chat");
      assert.equal(useNabd.getState().selectedModel, "auto");
    } finally {
      if (prevStorage === undefined) delete g.localStorage;
      else g.localStorage = prevStorage;
    }
  });

  it("renders visible accessible mode switch, model capability labels, and preserves #composerPlusBtn tab contract", () => {
    const src = readFileSync(WORKSPACE_TSX_PATH, "utf8");
    assert.match(src, /className="composer-mode-switch"/);
    assert.match(src, /id="modeSwitchChat"/);
    assert.match(src, /id="modeSwitchAgent"/);
    assert.match(src, /aria-pressed=\{mode === "agent"\}/);
    assert.match(src, /className=\{`composer-compat-banner is-\$\{compat\.status\}`\}/);
    assert.match(src, /getModelEffectiveCapability\(item, providers\)/);
    assert.match(src, /role="tab"/);
  });

  it("syncs tool catalog from /api/nabd/tools only when authenticated and never lowers mandatory ask or unimplemented off", async () => {
    // 1. Catalog clamping invariants
    const synced = syncToolsWithServerCatalog(useNabd.getState().tools, [
      { id: "terminal", policy: "ask", implementationStatus: "implemented", requiresApproval: true },
      { id: "mcp", policy: "ask", implementationStatus: "partially_implemented", requiresApproval: true },
      { id: "browser", policy: "auto", implementationStatus: "not_implemented", requiresApproval: false },
    ]);
    assert.equal(synced.find((t) => t.id === "terminal")?.implementationStatus, "implemented");
    assert.equal(synced.find((t) => t.id === "terminal")?.policy, "ask");
    assert.equal(synced.find((t) => t.id === "mcp")?.policy, "ask");
    assert.equal(synced.find((t) => t.id === "browser")?.policy, "off");

    // 2. Client saveTools & reconcileTools refuse to lower mandatory ask or enable not_implemented
    useNabd.setState({ tools: synced });
    useNabd.getState().saveTools({ terminal: "auto", mcp: "auto", browser: "auto", web: "auto" });
    assert.equal(useNabd.getState().tools.find((t) => t.id === "terminal")?.policy, "ask");
    assert.equal(useNabd.getState().tools.find((t) => t.id === "mcp")?.policy, "ask");
    assert.equal(useNabd.getState().tools.find((t) => t.id === "browser")?.policy, "off");
    assert.equal(useNabd.getState().tools.find((t) => t.id === "web")?.policy, "auto");

    const reconciled = reconcileTools([
      { id: "terminal", name: "t", desc: "d", policy: "auto", implementationStatus: "not_implemented" },
    ]);
    assert.equal(reconciled.find((t) => t.id === "terminal")?.policy, "off");

    // 3. refreshAuthStatus does NOT fetch /api/nabd/tools when unauthenticated
    const fetchedUrls: string[] = [];
    let authed = false;
    globalThis.fetch = (async (input) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url === "/api/nabd/session") {
        return new Response(
          JSON.stringify({
            authenticated: authed,
            authRequired: true,
            authConfigured: true,
            mode: "token",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "/api/nabd/tools") {
        return new Response(
          JSON.stringify({
            tools: [
              { id: "terminal", policy: "ask", implementationStatus: "implemented", requiresApproval: true },
              { id: "browser", policy: "off", implementationStatus: "not_implemented", requiresApproval: false },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    await useNabd.getState().refreshAuthStatus();
    assert.deepEqual(fetchedUrls, ["/api/nabd/session"]);

    // 4. Once authenticated, refreshAuthStatus fetches /api/nabd/tools and syncs enabled server tools
    fetchedUrls.length = 0;
    authed = true;
    await useNabd.getState().refreshAuthStatus();
    assert.deepEqual(fetchedUrls, ["/api/nabd/session", "/api/nabd/tools"]);
    assert.equal(useNabd.getState().tools.find((t) => t.id === "terminal")?.implementationStatus, "implemented");
    assert.equal(useNabd.getState().tools.find((t) => t.id === "terminal")?.policy, "ask");
  });
});
