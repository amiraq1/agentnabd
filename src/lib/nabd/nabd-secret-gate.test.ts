/**
 * nabd-secret-gate.test.ts — Phase 1: Single Secret Gate & Path Normalization
 *
 * Fail-First suite verifying:
 * 1. Env secrets (OpenAI, OpenRouter, Local LLM, Tavily, Firecrawl, GitHub, DATABASE_URL)
 *    while ignoring empty or < 8-char values.
 * 2. DATABASE_URL decomposition: password and user:password in raw, URL-decoded, and URL-encoded forms.
 * 3. Generic patterns: sk- keys, PEM private keys, and JWT tokens.
 * 4. Offset-shifted Base64 and Base64URL secret detection (without false positives on normal code).
 * 5. Path normalization via path.posix.normalize + blocking .env*, .github/workflows/**, .., and symlinks.
 * 6. Fail-closed errors with zero secret value leakage in messages/logs.
 * 7. Single serialized payload source-of-truth shared between preview and actual GitHub send (Zero TOCTOU).
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createApprovalStore } from "./agent/approvals.server.ts";
import { runAgentLoopStream } from "./agent/engine.server.ts";
import {
  buildGithubApprovalDisplay,
  containsGithubSecret,
  finalizeGithubWriteRequestBody,
  isSensitiveGithubPath,
  prepareGithubWritePayload,
  renderGithubWritePreview,
  validateGithubWritePreExecution,
} from "./agent/github-write.server.ts";
import { createToolRegistry } from "./agent/tools.server.ts";
import { sanitizeErrorText } from "./chat.server.ts";
import type { SseEvent } from "./sse-types.ts";

const TEST_GH_TOKEN = "ghp_0123456789abcdef0123456789abcdef0123";
const TEST_OPENAI_KEY = "sk-proj-RealOpenAiSecretValue9876543210";
const TEST_OPENROUTER_KEY = "sk-or-v1-RealOpenRouterSecretValue123456";
const TEST_LOCAL_LLM_KEY = "local-llm-custom-bearer-secret-9988";
const TEST_TAVILY_KEY = "custom_tavily_secret_token_alpha_4455";
const TEST_FIRECRAWL_KEY = "custom_firecrawl_secret_beta_6677";
const TEST_DB_USER = "nabd_admin";
const TEST_DB_PASS_RAW = "Sup3r!P@ss/w0rd#99";
const TEST_DB_PASS_ENC = "Sup3r%21P%40ss%2Fw0rd%2399";
const TEST_DB_URL = `postgresql://${TEST_DB_USER}:${TEST_DB_PASS_ENC}@ep-cool-db.neon.tech:5432/neondb?sslmode=require`;

function makeGateEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "test",
    GITHUB_TOKEN: TEST_GH_TOKEN,
    OPENAI_API_KEY: TEST_OPENAI_KEY,
    OPENROUTER_API_KEY: TEST_OPENROUTER_KEY,
    LOCAL_LLM_API_KEY: TEST_LOCAL_LLM_KEY,
    TAVILY_API_KEY: TEST_TAVILY_KEY,
    FIRECRAWL_API_KEY: TEST_FIRECRAWL_KEY,
    DATABASE_URL: TEST_DB_URL,
    NABD_GITHUB_WRITE_ALLOWLIST: "octocat/hello-world",
    ...overrides,
  };
}

function makeUpsertArgs(overrides: Record<string, unknown> = {}) {
  return {
    action: "upsert_file" as const,
    owner: "octocat",
    repo: "hello-world",
    branch: "feat/security-check",
    path: "docs/notes.md",
    content: "normal safe content\n",
    message: "docs: update notes",
    ...overrides,
  };
}

describe("PR #1 — Single Secret Gate & Path Normalization", () => {
  it("blocks every configured env secret (OpenAI, OpenRouter, Local LLM, Tavily, Firecrawl, DATABASE_URL) and ignores < 8 char values", () => {
    const env = makeGateEnv();

    const envCases: Array<{ label: string; secret: string }> = [
      { label: "OPENAI_API_KEY", secret: TEST_OPENAI_KEY },
      { label: "OPENROUTER_API_KEY", secret: TEST_OPENROUTER_KEY },
      { label: "LOCAL_LLM_API_KEY", secret: TEST_LOCAL_LLM_KEY },
      { label: "TAVILY_API_KEY", secret: TEST_TAVILY_KEY },
      { label: "FIRECRAWL_API_KEY", secret: TEST_FIRECRAWL_KEY },
      { label: "GITHUB_TOKEN", secret: TEST_GH_TOKEN },
      { label: "DATABASE_URL", secret: TEST_DB_URL },
    ];

    for (const tc of envCases) {
      const res = validateGithubWritePreExecution(
        makeUpsertArgs({ content: `config=${tc.secret}\n` }),
        env,
      );
      assert.ok(res, `Expected rejection for env secret ${tc.label}`);
      assert.equal(res.ok, false);
      assert.equal(res.errorCode, "secret_in_content", `Expected secret_in_content for ${tc.label}`);
      assert.equal(res.summary.includes(tc.secret), false, `${tc.label}: summary must not leak secret`);
      assert.equal(res.error.includes(tc.secret), false, `${tc.label}: error must not leak secret`);
    }

    // Values < 8 chars or empty must be ignored to avoid false positives on short tokens like "ollama" or "dev"
    const shortEnv = makeGateEnv({
      LOCAL_LLM_API_KEY: "ollama",
      TAVILY_API_KEY: "short7c",
      OPENAI_API_KEY: "",
      OPENROUTER_API_KEY: undefined,
      FIRECRAWL_API_KEY: "   ",
      DATABASE_URL: undefined,
    });
    const safeRes = validateGithubWritePreExecution(
      makeUpsertArgs({ content: "Use ollama and short7c for local dev.\n" }),
      shortEnv,
    );
    assert.equal(safeRes, null, "Short (< 8 char) or empty env values must not trigger false positives");
  });

  it("blocks decomposed DATABASE_URL password and user:password in raw, URL-decoded, and URL-encoded forms", () => {
    const env = makeGateEnv();
    const candidates: Array<{ label: string; text: string }> = [
      { label: "raw encoded password", text: `DB_PASS=${TEST_DB_PASS_ENC}` },
      { label: "decoded password", text: `DB_PASS=${TEST_DB_PASS_RAW}` },
      { label: "user:password encoded", text: `${TEST_DB_USER}:${TEST_DB_PASS_ENC}` },
      { label: "user:password decoded", text: `${TEST_DB_USER}:${TEST_DB_PASS_RAW}` },
    ];

    for (const tc of candidates) {
      const res = validateGithubWritePreExecution(makeUpsertArgs({ content: tc.text }), env);
      assert.ok(res, `Expected rejection for DATABASE_URL ${tc.label}`);
      assert.equal(res.errorCode, "secret_in_content", tc.label);
      assert.equal(res.summary.includes(TEST_DB_PASS_RAW), false);
      assert.equal(res.summary.includes(TEST_DB_PASS_ENC), false);
      assert.equal(res.error.includes(TEST_DB_PASS_RAW), false);
      assert.equal(res.error.includes(TEST_DB_PASS_ENC), false);
    }

    // URL-encoded form generated via encodeURIComponent when raw password has chars like '@' or '/'
    const altDbPassRaw = "MyDb/Pass@2026";
    const altDbPassEnc = encodeURIComponent(altDbPassRaw);
    const altEnv = makeGateEnv({
      DATABASE_URL: `postgres://svcuser:${altDbPassRaw}@db.internal:5432/app`,
    });
    assert.equal(
      validateGithubWritePreExecution(makeUpsertArgs({ content: `pass=${altDbPassEnc}` }), altEnv)
        ?.errorCode,
      "secret_in_content",
    );
    assert.equal(
      validateGithubWritePreExecution(makeUpsertArgs({ content: `user:pass=svcuser:${altDbPassEnc}` }), altEnv)
        ?.errorCode,
      "secret_in_content",
    );
  });

  it("blocks generic sk- keys, PEM private keys, and JWT tokens without leaking their values", () => {
    const cleanEnv = makeGateEnv({
      OPENAI_API_KEY: undefined,
      OPENROUTER_API_KEY: undefined,
      LOCAL_LLM_API_KEY: undefined,
      TAVILY_API_KEY: undefined,
      FIRECRAWL_API_KEY: undefined,
      DATABASE_URL: undefined,
    });

    const genericSk = "sk-live-arbitrary9876543210abcdef";
    const pemKey = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEAnFakePrivateKeyBodyForTestingOnly1234567890",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const ecPemKey = "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIA==\n-----END EC PRIVATE KEY-----";
    const jwtHeader = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString("base64url");
    const jwtPayload = Buffer.from('{"sub":"usr_99","role":"admin"}').toString("base64url");
    const jwtToken = `${jwtHeader}.${jwtPayload}.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c`;

    for (const [label, secret] of [
      ["sk-", genericSk],
      ["PEM RSA", pemKey],
      ["PEM EC", ecPemKey],
      ["JWT", jwtToken],
    ] as const) {
      const res = validateGithubWritePreExecution(
        makeUpsertArgs({ content: `export const val = \`${secret}\`;\n` }),
        cleanEnv,
      );
      assert.ok(res, `Expected rejection for generic pattern ${label}`);
      assert.equal(res.errorCode, "secret_in_content", label);
      assert.equal(res.summary.includes(secret), false, `${label}: summary leaked secret`);
      assert.equal(res.error.includes(secret), false, `${label}: error leaked secret`);
      assert.equal(res.error.includes(genericSk.slice(0, 12)), false);
      assert.equal(res.error.includes("MIIEowIBAAKCAQE"), false);
      assert.equal(res.error.includes(jwtPayload), false);
    }

    // Also verify non-secret prose/code with sk- inside words or dotted identifiers is NOT blocked
    const safeCode = validateGithubWritePreExecution(
      makeUpsertArgs({
        content: 'const task-box = "ok"; const version = "v1.payload.sig"; export const fn = 1;\n',
      }),
      cleanEnv,
    );
    assert.equal(safeCode, null);
  });

  it("detects offset-shifted Base64 and Base64URL encoded secrets (env, DB password, sk-, PEM, JWT)", () => {
    const env = makeGateEnv();
    const genericSk = "sk-unconfigured-998877665544";

    const encodedPayloads: Array<{ label: string; encoded: string }> = [
      // 1-byte and 2-byte plaintext offset shift before Base64 encoding
      {
        label: "Base64 1-byte shift (env key)",
        encoded: Buffer.from(`a${TEST_LOCAL_LLM_KEY}`, "utf8").toString("base64"),
      },
      {
        label: "Base64 2-byte shift (DB raw password)",
        encoded: Buffer.from(`xy${TEST_DB_PASS_RAW}`, "utf8").toString("base64"),
      },
      // Character-offset shift (prepended junk base64 chars shifting 4-char quantum)
      {
        label: "Base64 char-shifted (+1 char) sk- key",
        encoded: `Z${Buffer.from(genericSk, "utf8").toString("base64")}`,
      },
      {
        label: "Base64 char-shifted (slice(1) on 3-byte prefix) TAVILY key",
        encoded: Buffer.from(`xxx${TEST_TAVILY_KEY}`, "utf8").toString("base64").slice(1),
      },
      // Base64URL (no '=' padding, uses '-' and '_') with offset shifts
      {
        label: "Base64URL 1-byte shift (sk- key)",
        encoded: Buffer.from(`p${genericSk}`, "utf8").toString("base64url"),
      },
      {
        label: "Base64URL 2-byte shift (PEM header)",
        encoded: Buffer.from(`ab-----BEGIN PRIVATE KEY-----`, "utf8").toString("base64url"),
      },
      {
        label: "Base64URL char-shifted (+2 chars) OPENAI key",
        encoded: `ab${Buffer.from(TEST_OPENAI_KEY, "utf8").toString("base64url")}`,
      },
      {
        label: "Base64URL 1-byte shift (JWT token)",
        encoded: Buffer.from(
          `p${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString("base64url")}.${Buffer.from('{"sub":"u1"}').toString("base64url")}.sigvalue1234`,
          "utf8",
        ).toString("base64url"),
      },
    ];

    for (const tc of encodedPayloads) {
      assert.equal(
        containsGithubSecret([`payload="${tc.encoded}"`], env),
        true,
        `${tc.label}: containsGithubSecret must detect encoded secret`,
      );
      const res = validateGithubWritePreExecution(
        makeUpsertArgs({ content: `data=${tc.encoded}\n` }),
        env,
      );
      assert.ok(res, `${tc.label}: validateGithubWritePreExecution must reject`);
      assert.equal(res.errorCode, "secret_in_content", tc.label);
      assert.equal(res.error.includes(TEST_LOCAL_LLM_KEY), false);
      assert.equal(res.error.includes(TEST_DB_PASS_RAW), false);
      assert.equal(res.error.includes(genericSk), false);
      assert.equal(res.error.includes(TEST_TAVILY_KEY), false);
      assert.equal(res.error.includes(TEST_OPENAI_KEY), false);
    }

    // Normal camelCase/snake_case identifiers must NOT trigger Base64 false positives
    const normalCode = [
      "export function handleAgentApprovePostAndValidateToken(requestPayloadData: string) {",
      "  const some_long_snake_case_identifier_value = 'hello-world-feature-flag-name';",
      "  return requestPayloadData + some_long_snake_case_identifier_value;",
      "}",
    ].join("\n");
    assert.equal(containsGithubSecret([normalCode], env), false);
  });

  it("normalizes paths and blocks .env, .ENV, ./.env.production, ../.env, .github/Workflows/deploy.yml, and symlinks", async () => {
    const env = makeGateEnv();
    const blockedPaths = [
      ".env",
      ".ENV",
      "./.env.production",
      "../.env",
      ".github/Workflows/deploy.yml",
      "config/.env.local",
      "/.env",
    ];

    for (const badPath of blockedPaths) {
      assert.equal(
        isSensitiveGithubPath(badPath),
        true,
        `isSensitiveGithubPath(${JSON.stringify(badPath)}) must be true`,
      );

      // Also verify full tool execution rejects before any HTTP call
      let fetched = 0;
      const registry = createToolRegistry();
      const res = await registry.github!.execute!(
        makeUpsertArgs({ path: badPath }) as never,
        {
          requestId: "req-path",
          subjectId: "subj-path",
          signal: new AbortController().signal,
          attachments: [],
          env,
          fetchImpl: async () => {
            fetched += 1;
            throw new Error("Should never call GitHub for blocked path");
          },
        },
      );
      assert.equal(res.ok, false, `Tool execution must reject ${badPath}`);
      assert.equal(fetched, 0, `0 network calls for ${badPath}`);
    }

    // Reject symlinks in workspace file read path
    const tempRoot = mkdtempSync(join(tmpdir(), "nabd-symlink-gate-"));
    try {
      mkdirSync(join(tempRoot, "src"), { recursive: true });
      writeFileSync(join(tempRoot, "src", "real.ts"), "export const ok = 1;\n", "utf8");
      writeFileSync(join(tempRoot, "secret.txt"), "TOP_SECRET_VALUE\n", "utf8");
      // Symlink pointing inside workspace (src/alias.ts -> real.ts) AND pointing to secret
      symlinkSync(join(tempRoot, "src", "real.ts"), join(tempRoot, "src", "alias.ts"));

      const registry = createToolRegistry();
      const symlinkRead = await registry.files!.execute!(
        { action: "read", scope: "workspace", target: "src/alias.ts" },
        {
          requestId: "req-sym",
          subjectId: "subj-sym",
          signal: new AbortController().signal,
          attachments: [],
          env: { NABD_ALLOW_WORKSPACE_READ: "true" },
          fetchImpl: fetch,
          workspaceRoot: tempRoot,
        },
      );
      assert.equal(symlinkRead.ok, false, "Workspace reader must reject symlinks even within workspace");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("fails closed in preview and engine without redacting-and-continuing, and never leaks secrets in errors or logs", async () => {
    const env = makeGateEnv();
    const secretContent = `const openAi = "${TEST_OPENAI_KEY}";\nconst dbPass = "${TEST_DB_PASS_RAW}";\n`;

    // Direct preview builder must fail closed (never return a "[REDACTED]" preview for a secret-bearing payload!)
    assert.throws(
      () =>
        buildGithubApprovalDisplay(
          makeUpsertArgs({ content: secretContent }),
          env,
          "تأكيد تعديل ملف",
        ),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.equal(msg.includes(TEST_OPENAI_KEY), false);
        assert.equal(msg.includes(TEST_DB_PASS_RAW), false);
        return true;
      },
    );

    // Full engine stream must reject before approval_required, with 0 GitHub requests and 0 secret leaks in SSE/logs
    let githubCalls = 0;
    const logs: unknown[] = [];
    const encoder = new TextEncoder();
    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://api.github.com")) {
        githubCalls += 1;
        throw new Error("Should never reach GitHub");
      }
      if (logs.length === 0) {
        const sse =
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_secret_1",
                      function: {
                        name: "github",
                        arguments: JSON.stringify(makeUpsertArgs({ content: secretContent })),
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
          choices: [{ delta: { content: "تم الرفض." }, finish_reason: "stop" }],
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

    const res = await runAgentLoopStream({
      requestId: "req-fail-closed-1",
      subjectId: "subj-1",
      requestedModelId: "local",
      temperature: 0.2,
      toolPolicies: { github: "ask" },
      attachments: [],
      initialMessages: [{ role: "user", content: "Push file" }],
      clientSignal: new AbortController().signal,
      deps: {
        env: { ...env, LOCAL_LLM_BASE_URL: "http://llm.local.invalid/v1" },
        fetchImpl: fakeFetch,
        approvalStore: createApprovalStore({ secret: "test-secret-0123456789abcdef" }),
        metricsLogger: (m) => logs.push(m),
      },
    });
    const rawSse = await res.text();
    assert.equal(githubCalls, 0);
    assert.equal(rawSse.includes("approval_required"), false);
    assert.equal(rawSse.includes("secret_in_content"), true);
    assert.equal(rawSse.includes(TEST_OPENAI_KEY), false);
    assert.equal(rawSse.includes(TEST_DB_PASS_RAW), false);
    assert.equal(JSON.stringify(logs).includes(TEST_OPENAI_KEY), false);
    assert.equal(JSON.stringify(logs).includes(TEST_DB_PASS_RAW), false);

    // Ensure non-empty events parse cleanly
    const frames = rawSse
      .split("\n\n")
      .map((f) => f.trim())
      .filter(Boolean);
    const parsedEvents = frames
      .flatMap((f) => f.split("\n").filter((l) => l.startsWith("data:")))
      .map((l) => JSON.parse(l.slice(5).trim()) as SseEvent);
    assert.equal(parsedEvents.some((e) => e.type === "tool_result" && e.ok === false), true);
  });

  it("derives preview and sent HTTP payload from the exact same frozen serialized payload (Zero TOCTOU)", async () => {
    const env = makeGateEnv();
    // Include CRLF line endings to catch preview-vs-send reformatting drift!
    const args = makeUpsertArgs({
      path: "./docs/crlf-guide.md",
      content: "line one\r\nline two\r\n",
      message: "docs: add CRLF guide",
    });

    const display = buildGithubApprovalDisplay(args, env, "تأكيد تعديل ملف");
    assert.ok(display);

    let sentPutBodyRaw = "";
    let sentPutUrl = "";
    const registry = createToolRegistry();
    const res = await registry.github!.execute!(args as never, {
      requestId: "req-toctou-1",
      subjectId: "subj-toctou-1",
      signal: new AbortController().signal,
      attachments: [],
      env,
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET") {
          return new Response(
            JSON.stringify({ full_name: "octocat/hello-world", default_branch: "main" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        sentPutUrl = url;
        sentPutBodyRaw = String(init?.body ?? "");
        return new Response(
          JSON.stringify({
            commit: { sha: "c123", html_url: "https://github.com/octocat/hello-world/commit/c123" },
            content: { sha: "b123" },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      },
    });

    assert.equal(res.ok, true);
    assert.ok(sentPutBodyRaw.length > 0);
    assert.equal(
      sentPutUrl,
      "https://api.github.com/repos/octocat/hello-world/contents/docs/crlf-guide.md",
    );

    const sentParsed = JSON.parse(sentPutBodyRaw) as {
      message: string;
      content: string;
      branch: string;
    };
    const sentDecodedUtf8 = Buffer.from(sentParsed.content, "base64").toString("utf8");
    const sentContentSha = createHash("sha256").update(sentDecodedUtf8, "utf8").digest("hex");
    const sentPayloadSha = createHash("sha256").update(sentPutBodyRaw, "utf8").digest("hex");

    assert.equal(display.preview.path, "docs/crlf-guide.md");
    assert.equal(display.preview.branch, sentParsed.branch);
    assert.equal(display.preview.message, sentParsed.message);
    assert.equal(display.preview.contentPreview, sentDecodedUtf8);
    assert.equal(display.preview.contentSha256, sentContentSha);
    assert.equal(display.preview.payloadSha256, sentPayloadSha);

    // Direct Single Secret Gate contract: mutating raw args after preparation cannot alter frozen payload/preview/send
    const mutableArgs = makeUpsertArgs({ content: "frozen-payload-line\r\n" });
    const gated = prepareGithubWritePayload(mutableArgs, env);
    assert.equal(gated.ok, true);
    if (!gated.ok) return;
    assert.equal(Object.isFrozen(gated.payload), true);
    assert.equal(Object.isFrozen(gated.payload.previewSource), true);
    mutableArgs.content = "TAMPERED-AFTER-PREPARE";
    const previewFromFrozen = renderGithubWritePreview(gated.payload, env, "تأكيد");
    const finalizedFromFrozen = finalizeGithubWriteRequestBody(gated.payload, {}, env);
    assert.equal(finalizedFromFrozen.ok, true);
    if (!finalizedFromFrozen.ok) return;
    assert.equal(finalizedFromFrozen.bodyJson, gated.payload.serializedBody);
    assert.equal(previewFromFrozen.preview.payloadSha256, gated.payload.payloadSha256);
    assert.equal(previewFromFrozen.preview.contentPreview, "frozen-payload-line\r\n");

    // Verify sanitizeErrorText also redacts decomposed DATABASE_URL credentials
    const scrubbed = sanitizeErrorText(
      `Failed connecting with ${TEST_DB_PASS_RAW} and ${TEST_DB_USER}:${TEST_DB_PASS_ENC}`,
      500,
      env,
    );
    assert.equal(scrubbed.includes(TEST_DB_PASS_RAW), false);
    assert.equal(scrubbed.includes(TEST_DB_PASS_ENC), false);
  });
});
