import test from "node:test";
import assert from "node:assert/strict";
import { createApprovalStore, hashToolArgs } from "./agent/approvals.server.ts";
import {
  formatToolMessageContent,
  resumeAgentApproval,
  runAgentLoopStream,
} from "./agent/engine.server.ts";
import {
  GITHUB_API_BASE_URL,
  GITHUB_API_VERSION,
  GITHUB_MAX_BRANCH_CHARS,
  GITHUB_MAX_COMMIT_MESSAGE_CHARS,
  GITHUB_MAX_FILE_CONTENT_BYTES,
  GITHUB_MAX_PATH_CHARS,
  GITHUB_MAX_PR_BODY_BYTES,
  GITHUB_MAX_PR_TITLE_CHARS,
  GITHUB_RAW_ERROR_MAX_CHARS,
  GITHUB_WRITE_ACTIONS,
  buildGithubApprovalDisplay,
  checkGithubWriteAllowlistForRepo,
  classifyGithubApiFailure,
  containsGithubSecret,
  encodeGithubPathSegments,
  enforceApprovalPayloadBound,
  isGithubWriteAction,
  isProtectedBranchName,
  isSensitiveGithubPath,
  isValidGithubRepo,
  isValidGithubWriteOwner,
  neutralizeControlAndBidiChars,
  parseGithubWriteAllowlist,
  sanitizeGithubArgsForEvents,
  validateGithubBranchName,
  validateGithubFilePath,
} from "./agent/github-write.server.ts";
import {
  createToolRegistry,
  isToolIdempotent,
  isToolReadOnly,
  toOpenAiToolSpecs,
  type ToolExecutionContext,
  type ToolResult,
} from "./agent/tools.server.ts";
import { utf8ByteLength } from "./context.ts";
import { SseEventSchema, type SseEvent } from "./sse-types.ts";

const FAKE_GITHUB_TOKEN = "ghp_0123456789abcdef0123456789abcdef0123";
const FAKE_PAT_TOKEN = "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuv";
const FAKE_LLM_KEY = "test-llm-key-not-real";
const FAKE_HMAC_SECRET = "test-hmac-secret-at-least-32-bytes-long-0123456789";

function createTestEnv(
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "test",
    LOCAL_LLM_BASE_URL: "http://llm.local.invalid/v1",
    LOCAL_LLM_API_KEY: FAKE_LLM_KEY,
    LOCAL_LLM_MODEL: "test-model",
    GITHUB_TOKEN: FAKE_GITHUB_TOKEN,
    NABD_GITHUB_WRITE_ALLOWLIST: "octocat/hello-world",
    ...overrides,
  };
}

function makeToolCtx(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  signal: AbortSignal = new AbortController().signal,
): ToolExecutionContext {
  return {
    requestId: "req-tool-unit",
    subjectId: "subj-tool-unit",
    signal,
    attachments: [],
    env,
    fetchImpl,
  };
}

async function execGithub(
  registry: ReturnType<typeof createToolRegistry>,
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
): Promise<ToolResult> {
  const exec = registry.github.execute;
  assert.ok(exec, "Expected registry.github.execute to be defined");
  return exec(args as never, ctx);
}

function makeOpenAiToolCallChunkSse(
  calls: Array<{ id: string; name: string; arguments: string }>,
): string {
  const frames: string[] = [];
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    frames.push(
      `data: ${JSON.stringify({
        id: `chatcmpl-call-${i}`,
        object: "chat.completion.chunk",
        choices: [
          {
            index: 0,
            delta: {
              ...(i === 0 ? { role: "assistant", content: null } : {}),
              tool_calls: [
                {
                  index: i,
                  id: call.id,
                  type: "function",
                  function: {
                    name: call.name,
                    arguments: call.arguments,
                  },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
  }
  frames.push(
    `data: ${JSON.stringify({
      id: "chatcmpl-call-done",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    })}\n\n`,
  );
  frames.push("data: [DONE]\n\n");
  return frames.join("");
}

function makeOpenAiTextSse(text: string): string {
  return (
    `data: ${JSON.stringify({
      id: "chatcmpl-text-1",
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: text },
          finish_reason: null,
        },
      ],
    })}\n\n` +
    `data: ${JSON.stringify({
      id: "chatcmpl-text-done",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    })}\n\n` +
    "data: [DONE]\n\n"
  );
}

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  bodyText: string | null;
}

function headersToRecord(init?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!init) return out;
  const h = new Headers(init);
  h.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function createRouterFetch(options: {
  llmTurns: Array<
    (body: {
      messages: Array<{ role: string; content: string; name?: string; tool_call_id?: string }>;
      tools?: unknown[];
    }) => string
  >;
  githubHandler: (
    req: RecordedRequest,
    attemptIndex: number,
  ) => Response | Promise<Response>;
  onExternalFetch?: (req: RecordedRequest) => Response | Promise<Response>;
}) {
  let llmTurnIndex = 0;
  let githubAttemptIndex = 0;
  const llmRequests: Array<{
    url: string;
    messages: Array<{ role: string; content: string; name?: string; tool_call_id?: string }>;
  }> = [];
  const githubRequests: RecordedRequest[] = [];
  const externalRequests: RecordedRequest[] = [];

  const fetchImpl = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = headersToRecord(init?.headers);
    const bodyText =
      typeof init?.body === "string"
        ? init.body
        : init?.body instanceof Uint8Array
          ? new TextDecoder().decode(init.body)
          : null;

    if (url.startsWith("http://llm.local.invalid/")) {
      const parsed = JSON.parse(bodyText ?? "{}") as {
        messages: Array<{ role: string; content: string; name?: string; tool_call_id?: string }>;
        tools?: unknown[];
      };
      llmRequests.push({ url, messages: parsed.messages });
      const turn = options.llmTurns[llmTurnIndex];
      llmTurnIndex += 1;
      if (!turn) {
        return new Response(makeOpenAiTextSse("done"), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response(turn(parsed), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }

    const reqRecord: RecordedRequest = { url, method, headers, bodyText };
    if (url.startsWith(`${GITHUB_API_BASE_URL}/`)) {
      githubRequests.push(reqRecord);
      const currentIdx = githubAttemptIndex;
      githubAttemptIndex += 1;
      return options.githubHandler(reqRecord, currentIdx);
    }

    externalRequests.push(reqRecord);
    if (options.onExternalFetch) {
      return options.onExternalFetch(reqRecord);
    }
    throw new Error(`Unexpected external fetch URL in offline test: ${url}`);
  };

  return {
    fetchImpl: fetchImpl as typeof fetch,
    llmRequests,
    githubRequests,
    externalRequests,
  };
}

async function collectSseEvents(response: Response): Promise<{
  rawText: string;
  events: SseEvent[];
}> {
  const rawText = await response.text();
  const blocks = rawText.split(/\r?\n\r?\n/);
  const events: SseEvent[] = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload || payload === "[DONE]") continue;
    const parsedJson = JSON.parse(payload) as unknown;
    const validated = SseEventSchema.safeParse(parsedJson);
    assert.equal(
      validated.success,
      true,
      `SSE event failed SseEventSchema: ${payload}`,
    );
    events.push(validated.data);
  }
  return { rawText, events };
}

function baseRepoResponse(overrides: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({
      full_name: "octocat/hello-world",
      default_branch: "main",
      private: false,
      description: "Test repository",
      stargazers_count: 10,
      forks_count: 2,
      open_issues_count: 1,
      language: "TypeScript",
      updated_at: "2026-01-01T00:00:00Z",
      ...overrides,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

// ============================================================================
// Pure unit tests for validation, classification, allowlist, and redaction
// ============================================================================

test("isGithubWriteAction classifies exact enum members fail-closed", () => {
  assert.deepEqual(GITHUB_WRITE_ACTIONS, [
    "create_branch",
    "upsert_file",
    "create_pull_request",
  ]);
  for (const action of GITHUB_WRITE_ACTIONS) {
    assert.equal(isGithubWriteAction({ action }), true);
  }
  for (const readOrBad of [
    { action: "read_file" },
    { action: "search_code" },
    { action: "list_repos" },
    { action: "get_repo" },
    { action: "list_commits" },
    { action: "CREATE_BRANCH" },
    { action: " create_branch" },
    { action: "" },
    {},
    null,
    undefined,
    "create_branch",
  ]) {
    assert.equal(isGithubWriteAction(readOrBad), false);
  }
});

test("owner/repo and branch validators enforce strict positive allowlists", () => {
  assert.equal(isValidGithubWriteOwner("octocat"), true);
  assert.equal(isValidGithubWriteOwner("my_org-1"), true);
  assert.equal(isValidGithubWriteOwner("-bad"), false);
  assert.equal(isValidGithubWriteOwner("a".repeat(40)), false);
  assert.equal(isValidGithubWriteOwner("../evil"), false);
  assert.equal(isValidGithubWriteOwner("a%2fb"), false);

  assert.equal(isValidGithubRepo("hello-world_2.0"), true);
  assert.equal(isValidGithubRepo("."), false);
  assert.equal(isValidGithubRepo(".."), false);
  assert.equal(isValidGithubRepo("a".repeat(101)), false);
  assert.equal(isValidGithubRepo("bad/repo"), false);

  for (const okBranch of ["feat/new-ui", "fix_1.2-rc", "topic/a/b/c"]) {
    const res = validateGithubBranchName(okBranch);
    assert.equal(res.ok, true, okBranch);
  }
  for (const badBranch of [
    "",
    "a".repeat(GITHUB_MAX_BRANCH_CHARS + 1),
    "/leading",
    "trailing/",
    "a//b",
    "a..b",
    "dot.",
    "-dash",
    "HEAD",
    "refs/heads/feat",
    "refs/tags/v1",
    ".hidden/feat",
    "feat/.hidden",
    "feat.lock",
    "feat.lock/sub",
    "has space",
    "tilde~1",
    "caret^1",
    "colon:1",
    "quest?1",
    "star*1",
    "bracket[1",
    "back\\slash",
    "at@1",
    "فرع-عربي",
  ]) {
    const res = validateGithubBranchName(badBranch);
    assert.equal(
      res.ok,
      false,
      `Expected branch rejection for ${JSON.stringify(badBranch)}`,
    );
  }
});

test("path validator rejects traversal, .git segments, and .github/workflows", () => {
  assert.equal(validateGithubFilePath("src/index.ts").ok, true);
  assert.equal(validateGithubFilePath(".github/CODEOWNERS").ok, true);
  assert.equal(validateGithubFilePath(".github/ISSUE_TEMPLATE/bug.md").ok, true);

  for (const badPath of [
    "",
    "/etc/passwd",
    "src/",
    "src//index.ts",
    "src\\index.ts",
    "src/a\0b.ts",
    "src/a\x07b.ts",
    ".",
    "..",
    "../secret.txt",
    "src/../secret.txt",
    ".git",
    ".git/config",
    ".GIT/hooks/pre-commit",
    "sub/.git/HEAD",
    "a".repeat(GITHUB_MAX_PATH_CHARS + 1),
  ]) {
    assert.equal(
      validateGithubFilePath(badPath).ok,
      false,
      `Expected path rejection for ${JSON.stringify(badPath)}`,
    );
  }

  assert.equal(isSensitiveGithubPath(".github/workflows/deploy.yml"), true);
  assert.equal(isSensitiveGithubPath(".GITHUB/Workflows/ci.yaml"), true);
  assert.equal(isSensitiveGithubPath(".github/workflows"), true);
  assert.equal(isSensitiveGithubPath("docs/github/workflows.md"), false);
  assert.equal(
    encodeGithubPathSegments("docs/ملف عربي/file+name.md"),
    "docs/%D9%85%D9%84%D9%81%20%D8%B9%D8%B1%D8%A8%D9%8A/file%2Bname.md",
  );
});

test("allowlist parser, protected branch check, secret scanner, and bidi sanitizer", () => {
  assert.equal(isProtectedBranchName("main"), true);
  assert.equal(isProtectedBranchName("MASTER"), true);
  assert.equal(isProtectedBranchName("develop", "DEVELOP"), true);
  assert.equal(isProtectedBranchName("feat/x", "main"), false);

  const unset = parseGithubWriteAllowlist(undefined);
  assert.equal(unset.configured, false);
  assert.equal(unset.valid, true);
  assert.equal(unset.repos.size, 0);
  assert.equal(unset.label, "not configured");

  assert.equal(
    checkGithubWriteAllowlistForRepo("any", "repo", {
      NABD_GITHUB_WRITE_ALLOWLIST: undefined,
    }),
    null,
  );

  const valid = parseGithubWriteAllowlist("OctoCat/Hello-World, org/app");
  assert.equal(valid.configured, true);
  assert.equal(valid.valid, true);
  assert.equal(
    checkGithubWriteAllowlistForRepo("octocat", "hello-world", {
      NABD_GITHUB_WRITE_ALLOWLIST: "OctoCat/Hello-World, org/app",
    }),
    null,
  );
  assert.equal(
    checkGithubWriteAllowlistForRepo("other", "repo", {
      NABD_GITHUB_WRITE_ALLOWLIST: "OctoCat/Hello-World",
    })?.errorCode,
    "repo_not_allowed",
  );

  for (const badEnv of ["octocat", "a/b/c", "../x", "*/*", "octocat/hello,"]) {
    const res = checkGithubWriteAllowlistForRepo("octocat", "hello-world", {
      NABD_GITHUB_WRITE_ALLOWLIST: badEnv,
    });
    assert.equal(res?.errorCode, "write_allowlist_misconfigured", badEnv);
  }

  const secretEnv = createTestEnv();
  assert.equal(containsGithubSecret([`token=${FAKE_GITHUB_TOKEN}`], secretEnv), true);
  assert.equal(containsGithubSecret([`pat=${FAKE_PAT_TOKEN}`], secretEnv), true);
  assert.equal(containsGithubSecret(["plain code const x = 1;"], secretEnv), false);

  const dirty = "safe\u202Eevil\u2066text\x07\x1b[31m\nnext\tline";
  const clean = neutralizeControlAndBidiChars(dirty);
  assert.equal(clean.includes("\u202E"), false);
  assert.equal(clean.includes("\u2066"), false);
  assert.equal(clean.includes("\x07"), false);
  assert.equal(clean.includes("\x1b"), false);
  assert.equal(clean, "safe\\u202eevil\\u2066text\\x07\\x1b[31m\\nnext\\tline");
});

test("classifyGithubApiFailure maps §5 error codes and redacts/bounds upstream details", () => {
  const env = createTestEnv();
  const headers = new Headers();
  const longWithSecret = `Bearer ${FAKE_GITHUB_TOKEN} ${FAKE_PAT_TOKEN} ` + "x".repeat(700);
  const serverErr = classifyGithubApiFailure({
    action: "upsert_file",
    status: 500,
    headers,
    rawBodyText: JSON.stringify({ message: longWithSecret }),
    env,
  });
  assert.equal(serverErr.errorCode, "write_outcome_unknown");
  assert.equal(serverErr.error.includes(FAKE_GITHUB_TOKEN), false);
  assert.equal(serverErr.error.includes(FAKE_PAT_TOKEN), false);
  assert.equal(serverErr.error.length <= GITHUB_RAW_ERROR_MAX_CHARS + 120, true);

  const valWithSecret = classifyGithubApiFailure({
    action: "upsert_file",
    status: 422,
    headers,
    rawBodyText: JSON.stringify({ message: `Unprocessable: ${longWithSecret}` }),
    env,
  });
  assert.equal(valWithSecret.errorCode, "validation_failed");
  assert.equal(valWithSecret.error.includes(FAKE_GITHUB_TOKEN), false);
  assert.equal(valWithSecret.error.includes(FAKE_PAT_TOKEN), false);
  assert.equal(valWithSecret.error.length <= GITHUB_RAW_ERROR_MAX_CHARS + 120, true);

  assert.equal(
    classifyGithubApiFailure({
      action: "upsert_file",
      hasSha: false,
      status: 422,
      headers,
      rawBodyText: JSON.stringify({ message: 'Invalid request.\n\n"sha" wasn\'t supplied.' }),
      env,
    }).errorCode,
    "file_exists_sha_required",
  );
  assert.equal(
    classifyGithubApiFailure({
      action: "upsert_file",
      hasSha: true,
      status: 409,
      headers,
      rawBodyText: JSON.stringify({ message: "does not match sha" }),
      env,
    }).errorCode,
    "sha_conflict",
  );
  assert.equal(
    classifyGithubApiFailure({
      action: "create_branch",
      status: 422,
      headers,
      rawBodyText: JSON.stringify({ message: "Reference already exists" }),
      env,
    }).errorCode,
    "branch_exists",
  );
  assert.equal(
    classifyGithubApiFailure({
      action: "create_pull_request",
      status: 422,
      headers,
      rawBodyText: JSON.stringify({
        message: "Validation Failed",
        errors: [{ message: "A pull request already exists for octocat:feat/x." }],
      }),
      env,
    }).errorCode,
    "pull_request_exists",
  );
  assert.equal(
    classifyGithubApiFailure({
      action: "create_pull_request",
      status: 422,
      headers,
      rawBodyText: JSON.stringify({
        message: "Draft pull requests are not supported on this repository",
      }),
      env,
    }).errorCode,
    "draft_unsupported",
  );
  assert.equal(
    classifyGithubApiFailure({
      action: "create_branch",
      status: 401,
      headers,
      rawBodyText: JSON.stringify({ message: "Bad credentials" }),
      env,
    }).errorCode,
    "auth_failed",
  );
  assert.equal(
    classifyGithubApiFailure({
      action: "create_branch",
      status: 429,
      headers,
      rawBodyText: JSON.stringify({ message: "API rate limit exceeded" }),
      env,
    }).errorCode,
    "rate_limited",
  );
});

// ============================================================================
// Group 1: Happy paths + additive read_file sha
// ============================================================================

test("Group 1: full write flow (create_branch -> upsert_file create/update -> create_pull_request) and read_file sha", async () => {
  const registry = createToolRegistry();
  const capturedBodies: Array<{ method: string; url: string; body: unknown }> = [];
  const arabicAndEmoji = "مرحبا بالعالم 🚀\nconst x = 1;\n";

  const { fetchImpl } = createRouterFetch({
    llmTurns: [],
    githubHandler: async (req) => {
      const parsedBody = req.bodyText ? (JSON.parse(req.bodyText) as Record<string, unknown>) : null;
      capturedBodies.push({ method: req.method, url: req.url, body: parsedBody });
      assert.equal(req.headers["x-github-api-version"], GITHUB_API_VERSION);
      assert.equal(req.headers.authorization, `Bearer ${FAKE_GITHUB_TOKEN}`);

      if (req.method === "GET" && req.url === `${GITHUB_API_BASE_URL}/repos/octocat/hello-world`) {
        return baseRepoResponse({ default_branch: "main" });
      }
      if (
        req.method === "GET" &&
        req.url === `${GITHUB_API_BASE_URL}/repos/octocat/hello-world/git/ref/heads/main`
      ) {
        return new Response(
          JSON.stringify({
            ref: "refs/heads/main",
            object: { sha: "base1234567890abcdef1234567890abcdef1234" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        req.method === "POST" &&
        req.url === `${GITHUB_API_BASE_URL}/repos/octocat/hello-world/git/refs`
      ) {
        return new Response(
          JSON.stringify({
            ref: "refs/heads/feat/sub/topic",
            object: { sha: "base1234567890abcdef1234567890abcdef1234" },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (
        req.method === "PUT" &&
        req.url ===
          `${GITHUB_API_BASE_URL}/repos/octocat/hello-world/contents/docs/guide.md`
      ) {
        const hasSha = typeof parsedBody?.sha === "string";
        return new Response(
          JSON.stringify({
            content: {
              name: "guide.md",
              path: "docs/guide.md",
              sha: hasSha ? "blob_updated_sha_2" : "blob_created_sha_1",
            },
            commit: {
              sha: hasSha ? "commit_sha_2" : "commit_sha_1",
              html_url: "https://github.com/octocat/hello-world/commit/commit_sha_1",
            },
          }),
          { status: hasSha ? 200 : 201, headers: { "content-type": "application/json" } },
        );
      }
      if (
        req.method === "GET" &&
        req.url ===
          `${GITHUB_API_BASE_URL}/repos/octocat/hello-world/contents/docs/guide.md`
      ) {
        return new Response(
          JSON.stringify({
            type: "file",
            name: "guide.md",
            path: "docs/guide.md",
            sha: "blob_created_sha_1",
            size: utf8ByteLength(arabicAndEmoji),
            encoding: "base64",
            content: Buffer.from(arabicAndEmoji, "utf8").toString("base64"),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        req.method === "POST" &&
        req.url === `${GITHUB_API_BASE_URL}/repos/octocat/hello-world/pulls`
      ) {
        return new Response(
          JSON.stringify({
            number: 42,
            html_url: "https://github.com/octocat/hello-world/pull/42",
            state: "open",
            draft: true,
            head: { ref: "feat/sub/topic" },
            base: { ref: "main" },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected GitHub call: ${req.method} ${req.url}`);
    },
  });

  const ctx = makeToolCtx(createTestEnv(), fetchImpl);

  // 1. create_branch with default fromBranch -> defaults to "main"
  const createBranchRes = await execGithub(
    registry,
    {
      action: "create_branch",
      owner: "octocat",
      repo: "hello-world",
      branch: "feat/sub/topic",
    },
    ctx,
  );
  assert.equal(createBranchRes.ok, true);
  assert.deepEqual(createBranchRes.data, {
    ok: true,
    repo: "octocat/hello-world",
    branch: "feat/sub/topic",
    fromBranch: "main",
    sha: "base1234567890abcdef1234567890abcdef1234",
  });

  // 2. upsert_file create-only (no sha)
  const createFileRes = await execGithub(
    registry,
    {
      action: "upsert_file",
      owner: "octocat",
      repo: "hello-world",
      branch: "feat/sub/topic",
      path: "docs/guide.md",
      content: arabicAndEmoji,
      message: "docs: add Arabic guide",
    },
    ctx,
  );
  assert.equal(createFileRes.ok, true);
  const createFileData = createFileRes.data as Record<string, unknown>;
  assert.equal(createFileData.created, true);
  assert.equal(createFileData.contentSha, "blob_created_sha_1");
  assert.equal("content" in createFileData, false);
  const putCreateCall = capturedBodies.find(
    (entry) => entry.method === "PUT" && entry.url.endsWith("/contents/docs/guide.md"),
  );
  assert.ok(putCreateCall);
  const putCreatePayload = putCreateCall.body as Record<string, unknown>;
  assert.equal(putCreatePayload.branch, "feat/sub/topic");
  assert.equal(
    Buffer.from(String(putCreatePayload.content), "base64").toString("utf8"),
    arabicAndEmoji,
  );
  assert.equal("author" in putCreatePayload, false);
  assert.equal("committer" in putCreatePayload, false);
  assert.equal("sha" in putCreatePayload, false);

  // 3. read_file returns additive blob sha alongside existing fields
  const readFileRes = await execGithub(
    registry,
    {
      action: "read_file",
      owner: "octocat",
      repo: "hello-world",
      path: "docs/guide.md",
    },
    ctx,
  );
  assert.equal(readFileRes.ok, true);
  const readFileData = readFileRes.data as Record<string, unknown>;
  assert.equal(readFileData.sha, "blob_created_sha_1");
  assert.equal(readFileData.encoding, "base64");
  assert.equal(
    Buffer.from(String(readFileData.content), "base64").toString("utf8"),
    arabicAndEmoji,
  );

  // 4. upsert_file update-only (with sha)
  const updateFileRes = await execGithub(
    registry,
    {
      action: "upsert_file",
      owner: "octocat",
      repo: "hello-world",
      branch: "feat/sub/topic",
      path: "docs/guide.md",
      content: arabicAndEmoji + "// updated\n",
      message: "docs: update Arabic guide",
      sha: "blob_created_sha_1",
    },
    ctx,
  );
  assert.equal(updateFileRes.ok, true);
  assert.equal((updateFileRes.data as Record<string, unknown>).created, false);
  assert.equal((updateFileRes.data as Record<string, unknown>).contentSha, "blob_updated_sha_2");

  // 5. create_pull_request defaults draft: true and base: repo.default_branch
  const prRes = await execGithub(
    registry,
    {
      action: "create_pull_request",
      owner: "octocat",
      repo: "hello-world",
      title: "Add Arabic guide",
      head: "feat/sub/topic",
    },
    ctx,
  );
  assert.equal(prRes.ok, true);
  assert.deepEqual(prRes.data, {
    ok: true,
    number: 42,
    url: "https://github.com/octocat/hello-world/pull/42",
    state: "open",
    draft: true,
    head: "feat/sub/topic",
    base: "main",
  });
});

// ============================================================================
// Group 2: Approval gate, policy "auto"/"off", strict args, static fail before ask
// ============================================================================

test("Group 2: write under 'auto' requires approval with 0 GitHub network calls", async () => {
  const { fetchImpl, githubRequests } = createRouterFetch({
    llmTurns: [
      () =>
        makeOpenAiToolCallChunkSse([
          {
            id: "call_write_1",
            name: "github",
            arguments: JSON.stringify({
              action: "create_branch",
              owner: "octocat",
              repo: "hello-world",
              branch: "feat/gated",
            }),
          },
        ]),
    ],
    githubHandler: async () => baseRepoResponse(),
  });

  const approvalStore = createApprovalStore({ secret: FAKE_HMAC_SECRET });
  const res = await runAgentLoopStream({
    requestId: "req-auto-gate",
    subjectId: "subj-1",
    requestedModelId: "local",
    temperature: 0.2,
    toolPolicies: { github: "auto" },
    attachments: [],
    initialMessages: [{ role: "user", content: "Create branch feat/gated" }],
    clientSignal: new AbortController().signal,
    deps: { env: createTestEnv(), fetchImpl, approvalStore },
  });
  const { events } = await collectSseEvents(res);
  assert.equal(githubRequests.length, 0, "Preflight must NOT run before user approval");
  const gate = events.find((e) => e.type === "approval_required");
  assert.ok(gate, "Expected approval_required even under toolPolicies.github = 'auto'");
  assert.equal(gate.approval.tool, "github");
});

test("Group 2: read action under 'auto' executes immediately without approval", async () => {
  const { fetchImpl, githubRequests } = createRouterFetch({
    llmTurns: [
      () =>
        makeOpenAiToolCallChunkSse([
          {
            id: "call_read_1",
            name: "github",
            arguments: JSON.stringify({
              action: "read_file",
              owner: "octocat",
              repo: "hello-world",
              path: "README.md",
            }),
          },
        ]),
      () => makeOpenAiTextSse("Done reading."),
    ],
    githubHandler: async () =>
      new Response(
        JSON.stringify({
          type: "file",
          name: "README.md",
          path: "README.md",
          sha: "readme_sha_1",
          size: 5,
          encoding: "base64",
          content: Buffer.from("hello", "utf8").toString("base64"),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  const approvalStore = createApprovalStore({ secret: FAKE_HMAC_SECRET });
  const res = await runAgentLoopStream({
    requestId: "req-read-auto",
    subjectId: "subj-1",
    requestedModelId: "local",
    temperature: 0.2,
    toolPolicies: { github: "auto" },
    attachments: [],
    initialMessages: [{ role: "user", content: "Read README.md" }],
    clientSignal: new AbortController().signal,
    deps: { env: createTestEnv(), fetchImpl, approvalStore },
  });
  const { events } = await collectSseEvents(res);
  assert.equal(events.some((e) => e.type === "approval_required"), false);
  const toolRes = events.find((e) => e.type === "tool_result");
  assert.ok(toolRes);
  assert.equal(toolRes.ok, true);
  assert.equal(githubRequests.length, 1);
});

test("Group 2: policy 'off', unknown/mangled action, extra field, missing token, and static invalid write all refuse BEFORE approval", async () => {
  const cases: Array<{
    name: string;
    policy: "off" | "ask" | "auto" | "allow";
    envOverrides?: Record<string, string | undefined>;
    rawArgs: Record<string, unknown>;
    expectedCode: string;
  }> = [
    {
      name: "policy off denies write before everything",
      policy: "off",
      rawArgs: {
        action: "create_branch",
        owner: "octocat",
        repo: "hello-world",
        branch: "feat/x",
      },
      expectedCode: "policy_off",
    },
    {
      name: "invalid policy 'allow' fails closed",
      policy: "allow",
      rawArgs: {
        action: "create_branch",
        owner: "octocat",
        repo: "hello-world",
        branch: "feat/x",
      },
      expectedCode: "invalid_policy",
    },
    {
      name: "uppercase action rejected strictly",
      policy: "ask",
      rawArgs: {
        action: "CREATE_BRANCH",
        owner: "octocat",
        repo: "hello-world",
        branch: "feat/x",
      },
      expectedCode: "invalid_args",
    },
    {
      name: "unknown property rejected strictly",
      policy: "ask",
      rawArgs: {
        action: "upsert_file",
        owner: "octocat",
        repo: "hello-world",
        branch: "feat/x",
        path: "a.txt",
        content: "hi",
        message: "msg",
        author: { name: "spoof", email: "spoof@evil.com" },
      },
      expectedCode: "invalid_args",
    },
    {
      name: "missing GITHUB_TOKEN fails before approval",
      policy: "ask",
      envOverrides: { GITHUB_TOKEN: undefined },
      rawArgs: {
        action: "create_branch",
        owner: "octocat",
        repo: "hello-world",
        branch: "feat/x",
      },
      expectedCode: "github_token_missing",
    },
    {
      name: "protected branch 'main' fails before approval",
      policy: "ask",
      rawArgs: {
        action: "upsert_file",
        owner: "octocat",
        repo: "hello-world",
        branch: "MAIN",
        path: "a.txt",
        content: "hi",
        message: "msg",
      },
      expectedCode: "protected_branch",
    },
    {
      name: ".github/workflows/ci.yml hard-denied before approval",
      policy: "ask",
      rawArgs: {
        action: "upsert_file",
        owner: "octocat",
        repo: "hello-world",
        branch: "feat/x",
        path: ".GITHUB/workflows/ci.yml",
        content: "name: ci",
        message: "msg",
      },
      expectedCode: "sensitive_path",
    },
    {
      name: "secret in content rejected before approval",
      policy: "ask",
      rawArgs: {
        action: "upsert_file",
        owner: "octocat",
        repo: "hello-world",
        branch: "feat/x",
        path: "docs/note.md",
        content: `leak ${FAKE_PAT_TOKEN}`,
        message: "msg",
      },
      expectedCode: "secret_in_content",
    },
  ];

  for (const tc of cases) {
    const { fetchImpl, githubRequests } = createRouterFetch({
      llmTurns: [
        () =>
          makeOpenAiToolCallChunkSse([
            {
              id: "call_1",
              name: "github",
              arguments: JSON.stringify(tc.rawArgs),
            },
          ]),
        () => makeOpenAiTextSse("handled"),
      ],
      githubHandler: async () => baseRepoResponse(),
    });
    const approvalStore = createApprovalStore({ secret: FAKE_HMAC_SECRET });
    const res = await runAgentLoopStream({
      requestId: `req-${tc.expectedCode}`,
      subjectId: "subj-1",
      requestedModelId: "local",
      temperature: 0.2,
      toolPolicies: { github: tc.policy as never },
      attachments: [],
      initialMessages: [{ role: "user", content: tc.name }],
      clientSignal: new AbortController().signal,
      deps: {
        env: createTestEnv(tc.envOverrides),
        fetchImpl,
        approvalStore,
      },
    });
    const { events } = await collectSseEvents(res);
    assert.equal(githubRequests.length, 0, `${tc.name}: expected 0 GitHub calls`);
    assert.equal(
      events.some((e) => e.type === "approval_required"),
      false,
      `${tc.name}: must NOT prompt for approval`,
    );
    const toolRes = events.find((e) => e.type === "tool_result");
    assert.ok(toolRes, `${tc.name}: expected tool_result error`);
    assert.equal(toolRes.ok, false, tc.name);
    assert.equal(toolRes.errorCode, tc.expectedCode, tc.name);
  }
});

// ============================================================================
// Group 3: Boundaries (UTF-8 multi-byte Arabic, PR body/title, message, dynamic default_branch)
// ============================================================================

test("Group 3: multi-byte UTF-8 byte boundary for upsert_file content and PR body", async () => {
  const registry = createToolRegistry();
  // Arabic letter "ا" is 2 UTF-8 bytes; 131,072 chars = exactly 262,144 bytes (256 KiB)
  const exactMaxArabic = "ا".repeat(GITHUB_MAX_FILE_CONTENT_BYTES / 2);
  assert.equal(exactMaxArabic.length, 131_072);
  assert.equal(utf8ByteLength(exactMaxArabic), GITHUB_MAX_FILE_CONTENT_BYTES);

  const overByOneByte = exactMaxArabic + "a"; // 131,073 chars (< 262,144 chars!) but 262,145 UTF-8 bytes!
  assert.equal(utf8ByteLength(overByOneByte), GITHUB_MAX_FILE_CONTENT_BYTES + 1);

  const exactMaxPrBody = "ا".repeat(GITHUB_MAX_PR_BODY_BYTES / 2);
  const overPrBody = exactMaxPrBody + "a";

  const { fetchImpl, githubRequests } = createRouterFetch({
    llmTurns: [],
    githubHandler: async (req) => {
      if (req.method === "GET" && req.url.endsWith("/repos/octocat/hello-world")) {
        return baseRepoResponse({ default_branch: "develop" });
      }
      if (req.method === "PUT") {
        return new Response(
          JSON.stringify({
            content: { sha: "blob1" },
            commit: { sha: "c1", html_url: "https://github.com/octocat/hello-world/commit/c1" },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected: ${req.method} ${req.url}`);
    },
  });

  const ctx = makeToolCtx(createTestEnv(), fetchImpl);

  // Exact 256 KiB succeeds
  const exactOk = await execGithub(
    registry,
    {
      action: "upsert_file",
      owner: "octocat",
      repo: "hello-world",
      branch: "feat/arabic",
      path: "docs/big.txt",
      content: exactMaxArabic,
      message: "ok",
    },
    ctx,
  );
  assert.equal(exactOk.ok, true);

  // +1 UTF-8 byte fails with payload_too_large before any GitHub calls
  const callsBefore = githubRequests.length;
  const overRes = await execGithub(
    registry,
    {
      action: "upsert_file",
      owner: "octocat",
      repo: "hello-world",
      branch: "feat/arabic",
      path: "docs/big.txt",
      content: overByOneByte,
      message: "too big",
    },
    ctx,
  );
  assert.equal(overRes.ok, false);
  assert.equal(overRes.errorCode, "payload_too_large");
  assert.equal(githubRequests.length, callsBefore);

  // Over-length commit message / PR title / PR body
  const msgOver = await execGithub(
    registry,
    {
      action: "upsert_file",
      owner: "octocat",
      repo: "hello-world",
      branch: "feat/arabic",
      path: "docs/small.txt",
      content: "hi",
      message: "m".repeat(GITHUB_MAX_COMMIT_MESSAGE_CHARS + 1),
    },
    ctx,
  );
  assert.equal(msgOver.ok, false);
  assert.equal(msgOver.errorCode, "invalid_args");

  const titleOver = await execGithub(
    registry,
    {
      action: "create_pull_request",
      owner: "octocat",
      repo: "hello-world",
      title: "t".repeat(GITHUB_MAX_PR_TITLE_CHARS + 1),
      head: "feat/arabic",
    },
    ctx,
  );
  assert.equal(titleOver.ok, false);
  assert.equal(titleOver.errorCode, "invalid_args");

  const bodyOver = await execGithub(
    registry,
    {
      action: "create_pull_request",
      owner: "octocat",
      repo: "hello-world",
      title: "PR",
      head: "feat/arabic",
      body: overPrBody,
    },
    ctx,
  );
  assert.equal(bodyOver.ok, false);
  assert.equal(bodyOver.errorCode, "payload_too_large");

  // Dynamic protected default_branch ("develop") blocks write in preflight before PUT
  const dynamicProtectedRes = await execGithub(
    registry,
    {
      action: "upsert_file",
      owner: "octocat",
      repo: "hello-world",
      branch: "DEVELOP",
      path: "docs/small.txt",
      content: "hi",
      message: "attempt default branch",
    },
    ctx,
  );
  assert.equal(dynamicProtectedRes.ok, false);
  assert.equal(dynamicProtectedRes.errorCode, "protected_branch");
  assert.equal(
    githubRequests.filter((r) => r.method === "PUT").length,
    1,
    "Second PUT must not fire on dynamic protected branch",
  );
});

// ============================================================================
// Group 4: Repo allowlist, unset notice, malformed fail-closed, canonical repo_moved
// ============================================================================

test("Group 4: repo_moved detection, canonical allowlist enforcement, and unset allowlist notice", async () => {
  const registry = createToolRegistry();
  const writesAttempted: RecordedRequest[] = [];

  const { fetchImpl } = createRouterFetch({
    llmTurns: [],
    githubHandler: async (req) => {
      if (req.method !== "GET") writesAttempted.push(req);
      if (req.url === `${GITHUB_API_BASE_URL}/repos/octocat/hello-world`) {
        // GitHub transparently redirected old repo to renamed repo
        return baseRepoResponse({ full_name: "new-owner/renamed-repo", default_branch: "main" });
      }
      if (req.url === `${GITHUB_API_BASE_URL}/repos/openorg/demo`) {
        return baseRepoResponse({ full_name: "openorg/demo", default_branch: "main" });
      }
      if (req.url === `${GITHUB_API_BASE_URL}/repos/openorg/demo/git/ref/heads/main`) {
        return new Response(
          JSON.stringify({ ref: "refs/heads/main", object: { sha: "abc1234" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (req.url === `${GITHUB_API_BASE_URL}/repos/openorg/demo/git/refs`) {
        return new Response(
          JSON.stringify({ ref: "refs/heads/feat/open", object: { sha: "abc1234" } }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected: ${req.method} ${req.url}`);
    },
  });

  // repo_moved rejects and performs 0 POST/PUT requests
  const movedRes = await execGithub(
    registry,
    {
      action: "create_branch",
      owner: "octocat",
      repo: "hello-world",
      branch: "feat/x",
    },
    makeToolCtx(
      createTestEnv({ NABD_GITHUB_WRITE_ALLOWLIST: "octocat/hello-world,new-owner/renamed-repo" }),
      fetchImpl,
    ),
  );
  assert.equal(movedRes.ok, false);
  assert.equal(movedRes.errorCode, "repo_moved");
  assert.equal(writesAttempted.length, 0);

  // Unset NABD_GITHUB_WRITE_ALLOWLIST allows write when approved and includes "allowlist: not configured"
  const approvalDisplayUnset = buildGithubApprovalDisplay(
    {
      action: "create_branch",
      owner: "openorg",
      repo: "demo",
      branch: "feat/open",
    },
    { NABD_GITHUB_WRITE_ALLOWLIST: undefined },
    "تأكيد إنشاء فرع",
  );
  assert.ok(approvalDisplayUnset);
  assert.equal(approvalDisplayUnset.reason.includes("allowlist: not configured"), true);

  const openRes = await execGithub(
    registry,
    {
      action: "create_branch",
      owner: "openorg",
      repo: "demo",
      branch: "feat/open",
    },
    makeToolCtx(createTestEnv({ NABD_GITHUB_WRITE_ALLOWLIST: undefined }), fetchImpl),
  );
  assert.equal(openRes.ok, true);
});

// ============================================================================
// Group 5: Redirect handling on POST/PUT
// ============================================================================

test("Group 5: POST/PUT refuses cross-origin 307, refuses 302, blocks SSRF location, allows <=2 same-origin 308", async () => {
  const registry = createToolRegistry();

  // Case A: 307 cross-origin must NOT follow or leak Authorization
  {
    const externalHits: RecordedRequest[] = [];
    const { fetchImpl } = createRouterFetch({
      llmTurns: [],
      githubHandler: async (req) => {
        if (req.method === "GET") return baseRepoResponse();
        return new Response(null, {
          status: 307,
          headers: { location: "https://evil.example/steal" },
        });
      },
      onExternalFetch: async (req) => {
        externalHits.push(req);
        return new Response("{}", { status: 200 });
      },
    });
    const res = await execGithub(
      registry,
      {
        action: "create_pull_request",
        owner: "octocat",
        repo: "hello-world",
        title: "Cross-origin redirect test",
        head: "feat/redirect",
      },
      makeToolCtx(createTestEnv(), fetchImpl),
    );
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, "redirect_refused");
    assert.equal(externalHits.length, 0);
  }

  // Case B: 302 on POST refused
  {
    const { fetchImpl, githubRequests } = createRouterFetch({
      llmTurns: [],
      githubHandler: async (req) => {
        if (req.method === "GET") return baseRepoResponse();
        return new Response(null, {
          status: 302,
          headers: { location: `${GITHUB_API_BASE_URL}/repos/octocat/hello-world/pulls-v2` },
        });
      },
    });
    const res = await execGithub(
      registry,
      {
        action: "create_pull_request",
        owner: "octocat",
        repo: "hello-world",
        title: "302 refused test",
        head: "feat/redirect",
      },
      makeToolCtx(createTestEnv(), fetchImpl),
    );
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, "redirect_refused");
    assert.equal(githubRequests.filter((r) => r.method === "POST").length, 1);
  }

  // Case C: SSRF private IP location in 308 blocked before any request
  {
    const externalHits: RecordedRequest[] = [];
    const { fetchImpl } = createRouterFetch({
      llmTurns: [],
      githubHandler: async (req) => {
        if (req.method === "GET") return baseRepoResponse();
        return new Response(null, {
          status: 308,
          headers: { location: "https://127.0.0.1/metadata" },
        });
      },
      onExternalFetch: async (req) => {
        externalHits.push(req);
        return new Response("{}", { status: 200 });
      },
    });
    const res = await execGithub(
      registry,
      {
        action: "upsert_file",
        owner: "octocat",
        repo: "hello-world",
        branch: "feat/x",
        path: "a.txt",
        content: "hi",
        message: "ssrf",
      },
      makeToolCtx(createTestEnv(), fetchImpl),
    );
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, "redirect_refused");
    assert.equal(externalHits.length, 0);
  }

  // Case D: Same-origin 308 up to 2 hops preserves PUT method and JSON body
  {
    const { fetchImpl, githubRequests } = createRouterFetch({
      llmTurns: [],
      githubHandler: async (req) => {
        if (req.method === "GET") return baseRepoResponse();
        if (req.url.endsWith("/contents/a.txt")) {
          return new Response(null, {
            status: 308,
            headers: { location: `${GITHUB_API_BASE_URL}/hop1` },
          });
        }
        if (req.url.endsWith("/hop1")) {
          assert.equal(req.method, "PUT");
          assert.ok(req.bodyText && req.bodyText.includes("hop-body"));
          return new Response(null, {
            status: 308,
            headers: { location: `${GITHUB_API_BASE_URL}/hop2` },
          });
        }
        if (req.url.endsWith("/hop2")) {
          assert.equal(req.method, "PUT");
          return new Response(
            JSON.stringify({
              content: { sha: "blob_hop2" },
              commit: { sha: "c_hop2", html_url: "https://github.com/octocat/hello-world/commit/c_hop2" },
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error(`Unexpected URL: ${req.url}`);
      },
    });
    const ok2Hops = await execGithub(
      registry,
      {
        action: "upsert_file",
        owner: "octocat",
        repo: "hello-world",
        branch: "feat/x",
        path: "a.txt",
        content: "hi",
        message: "hop-body",
      },
      makeToolCtx(createTestEnv(), fetchImpl),
    );
    assert.equal(ok2Hops.ok, true);
    assert.equal(githubRequests.filter((r) => r.method === "PUT").length, 3);
  }

  // Case E: 3rd same-origin redirect exceeds max 2 write hops -> redirect_refused
  {
    const { fetchImpl, githubRequests } = createRouterFetch({
      llmTurns: [],
      githubHandler: async (req) => {
        if (req.method === "GET") return baseRepoResponse();
        if (req.url.endsWith("/contents/a.txt")) {
          return new Response(null, {
            status: 308,
            headers: { location: `${GITHUB_API_BASE_URL}/hop1` },
          });
        }
        if (req.url.endsWith("/hop1")) {
          return new Response(null, {
            status: 308,
            headers: { location: `${GITHUB_API_BASE_URL}/hop2` },
          });
        }
        if (req.url.endsWith("/hop2")) {
          return new Response(null, {
            status: 308,
            headers: { location: `${GITHUB_API_BASE_URL}/hop3` },
          });
        }
        throw new Error(`Should not reach hop3: ${req.url}`);
      },
    });
    const tooManyHops = await execGithub(
      registry,
      {
        action: "upsert_file",
        owner: "octocat",
        repo: "hello-world",
        branch: "feat/x",
        path: "a.txt",
        content: "hi",
        message: "hop3",
      },
      makeToolCtx(createTestEnv(), fetchImpl),
    );
    assert.equal(tooManyHops.ok, false);
    assert.equal(tooManyHops.errorCode, "redirect_refused");
    assert.equal(githubRequests.some((r) => r.url.endsWith("/hop3")), false);
  }
});

// ============================================================================
// Group 6: Non-retry, conflict codes, no parallel/cache, sequential abort
// ============================================================================

test("Group 6: isToolReadOnly/isToolIdempotent, no retry on 5xx/429/timeout, conflict codes & draft_unsupported", async () => {
  const registry = createToolRegistry();
  assert.equal(
    isToolReadOnly(registry.github, {
      action: "read_file",
      owner: "octocat",
      repo: "hello-world",
      path: "README.md",
    }),
    true,
  );
  assert.equal(
    isToolReadOnly(registry.github, {
      action: "upsert_file",
      owner: "octocat",
      repo: "hello-world",
      branch: "feat/x",
      path: "README.md",
      content: "x",
      message: "m",
    }),
    false,
  );
  assert.equal(
    isToolIdempotent(registry.github, {
      action: "upsert_file",
      owner: "octocat",
      repo: "hello-world",
      branch: "feat/x",
      path: "README.md",
      content: "x",
      message: "m",
    }),
    false,
  );

  // 500, 429, draft_unsupported: each executes POST ONCE with retryable: false
  for (const scenario of [
    { status: 500, body: { message: "Internal error" }, expectedCode: "write_outcome_unknown" },
    { status: 429, body: { message: "Slow down" }, expectedCode: "rate_limited" },
    {
      status: 422,
      body: { message: "Draft pull requests are not supported for private repositories" },
      expectedCode: "draft_unsupported",
    },
  ]) {
    let postCount = 0;
    const { fetchImpl } = createRouterFetch({
      llmTurns: [],
      githubHandler: async (req) => {
        if (req.method === "GET") return baseRepoResponse();
        postCount += 1;
        return new Response(JSON.stringify(scenario.body), {
          status: scenario.status,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const res = await execGithub(
      registry,
      {
        action: "create_pull_request",
        owner: "octocat",
        repo: "hello-world",
        title: "Test non-retry",
        head: "feat/nonretry",
        draft: true,
      },
      makeToolCtx(createTestEnv(), fetchImpl),
    );
    assert.equal(postCount, 1, `Must send only 1 POST for ${scenario.expectedCode}`);
    assert.equal(res.ok, false);
    assert.equal(res.retryable, false);
    assert.equal(res.errorCode, scenario.expectedCode);
  }

  // Timeout during write -> write_outcome_unknown and 0 retries via resumeAgentApproval
  {
    let putCount = 0;
    const { fetchImpl: slowFetchImpl } = createRouterFetch({
      llmTurns: [
        () =>
          makeOpenAiToolCallChunkSse([
            {
              id: "call_timeout_1",
              name: "github",
              arguments: JSON.stringify({
                action: "upsert_file",
                owner: "octocat",
                repo: "hello-world",
                branch: "feat/t",
                path: "a.txt",
                content: "hi",
                message: "timeout test",
              }),
            },
          ]),
        () => makeOpenAiTextSse("done after timeout"),
      ],
      githubHandler: async (req) => {
        if (req.method === "GET") return baseRepoResponse();
        putCount += 1;
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 750);
          (t as unknown as { unref?: () => void }).unref?.();
        });
        return new Response("{}", { status: 201 });
      },
    });
    const fetchWithAbort: typeof fetch = (input, init) =>
      new Promise((resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        sig?.addEventListener("abort", onAbort, { once: true });
        Promise.resolve(slowFetchImpl(input, init)).then(
          (res) => {
            sig?.removeEventListener("abort", onAbort);
            resolve(res);
          },
          (err) => {
            sig?.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    const approvalStore = createApprovalStore({ secret: FAKE_HMAC_SECRET });
    const stream1 = await runAgentLoopStream({
      requestId: "req-timeout",
      subjectId: "subj-t",
      requestedModelId: "local",
      temperature: 0.2,
      toolPolicies: { github: "ask" },
      attachments: [],
      initialMessages: [{ role: "user", content: "Write file" }],
      clientSignal: new AbortController().signal,
      deps: {
        env: createTestEnv(),
        fetchImpl: fetchWithAbort,
        approvalStore,
        budgets: { maxToolTimeoutMs: 500 },
      },
    });
    const { events: ev1 } = await collectSseEvents(stream1);
    const gate = ev1.find((e) => e.type === "approval_required");
    assert.ok(gate);
    assert.equal(putCount, 0);

    const resumed = await resumeAgentApproval({
      approvalId: gate.approval.approvalId,
      requestId: "req-timeout",
      toolCallId: gate.approval.toolCallId,
      subjectId: "subj-t",
      decision: "approve",
      approvalToken: gate.approval.approvalToken,
      clientSignal: new AbortController().signal,
      deps: {
        env: createTestEnv(),
        fetchImpl: fetchWithAbort,
        approvalStore,
        budgets: { maxToolTimeoutMs: 500 },
      },
    });
    assert.equal(resumed.ok, true);
    if (!resumed.ok) throw new Error("unreachable");
    const { events: ev2 } = await collectSseEvents(resumed.response);
    assert.equal(putCount, 1);
    const errResult = ev2.find((e) => e.type === "tool_result");
    assert.ok(errResult);
    assert.equal(errResult.ok, false);
    assert.equal(errResult.errorCode, "write_outcome_unknown");
  }
});

test("Group 6: multi-write turn runs sequentially; failed write aborts later calls in I7 order", async () => {
  const { fetchImpl, llmRequests, githubRequests } = createRouterFetch({
    llmTurns: [
      () =>
        makeOpenAiToolCallChunkSse([
          {
            id: "call_1_branch",
            name: "github",
            arguments: JSON.stringify({
              action: "create_branch",
              owner: "octocat",
              repo: "hello-world",
              branch: "feat/seq",
            }),
          },
          {
            id: "call_2_file",
            name: "github",
            arguments: JSON.stringify({
              action: "upsert_file",
              owner: "octocat",
              repo: "hello-world",
              branch: "feat/seq",
              path: "a.txt",
              content: "hello",
              message: "msg",
            }),
          },
          {
            id: "call_3_pr",
            name: "github",
            arguments: JSON.stringify({
              action: "create_pull_request",
              owner: "octocat",
              repo: "hello-world",
              title: "PR",
              head: "feat/seq",
            }),
          },
        ]),
      () => makeOpenAiTextSse("Reported failure cleanly."),
    ],
    githubHandler: async (req) => {
      if (req.method === "GET" && req.url.endsWith("/repos/octocat/hello-world")) {
        return baseRepoResponse();
      }
      if (req.url.endsWith("/git/ref/heads/main")) {
        return new Response(
          JSON.stringify({ ref: "refs/heads/main", object: { sha: "base_sha_1" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (req.method === "POST" && req.url.endsWith("/git/refs")) {
        // Branch already exists -> write #1 fails!
        return new Response(
          JSON.stringify({ message: "Reference already exists" }),
          { status: 422, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Subsequent write should have aborted: ${req.method} ${req.url}`);
    },
  });

  const approvalStore = createApprovalStore({ secret: FAKE_HMAC_SECRET });
  const startRes = await runAgentLoopStream({
    requestId: "req-seq-abort",
    subjectId: "subj-seq",
    requestedModelId: "local",
    temperature: 0.2,
    toolPolicies: { github: "auto" },
    attachments: [],
    initialMessages: [{ role: "user", content: "Branch, file, PR" }],
    clientSignal: new AbortController().signal,
    deps: {
      env: createTestEnv(),
      fetchImpl,
      approvalStore,
      budgets: { enableParallelReadOnlyTools: true },
    },
  });
  const { events: startEvents } = await collectSseEvents(startRes);
  const gates = startEvents.filter((e) => e.type === "approval_required");
  assert.equal(gates.length, 1, "Only first write pauses sequentially");
  assert.equal(gates[0].approval.toolCallId, "call_1_branch");

  const resumed = await resumeAgentApproval({
    approvalId: gates[0].approval.approvalId,
    requestId: "req-seq-abort",
    toolCallId: gates[0].approval.toolCallId,
    subjectId: "subj-seq",
    decision: "approve",
    approvalToken: gates[0].approval.approvalToken,
    clientSignal: new AbortController().signal,
    deps: {
      env: createTestEnv(),
      fetchImpl,
      approvalStore,
      budgets: { enableParallelReadOnlyTools: true },
    },
  });
  assert.equal(resumed.ok, true);
  if (!resumed.ok) throw new Error("unreachable");
  const { events: resumeEvents } = await collectSseEvents(resumed.response);

  // Must NOT pause for call_2_file or call_3_pr after call_1_branch failed!
  assert.equal(resumeEvents.some((e) => e.type === "approval_required"), false);
  const toolResults = resumeEvents.filter((e) => e.type === "tool_result");
  assert.deepEqual(
    toolResults.map((e) => ({ id: e.toolCallId, code: e.errorCode })),
    [
      { id: "call_1_branch", code: "branch_exists" },
      { id: "call_2_file", code: "skipped_after_failed_write" },
      { id: "call_3_pr", code: "skipped_after_failed_write" },
    ],
  );
  // I7: LLM turn 2 received all 3 tool messages in exact order!
  assert.equal(llmRequests.length, 2);
  const turn2ToolIds = llmRequests[1].messages
    .filter((m) => m.role === "tool")
    .map((m) => m.tool_call_id);
  assert.deepEqual(turn2ToolIds, ["call_1_branch", "call_2_file", "call_3_pr"]);
  assert.equal(githubRequests.filter((r) => r.method !== "GET").length, 1);
});

// ============================================================================
// Group 7: resumeAgentApproval I1/I2/I4 invariants (tamper, replay, policy flip, cross-instance)
// ============================================================================

test("Group 7: resumeAgentApproval enforces I1 (replay/subject/cross-instance), I2 (argsHash tamper), I4 (policy flip)", async () => {
  let writeCount = 0;
  const { fetchImpl } = createRouterFetch({
    llmTurns: [
      () =>
        makeOpenAiToolCallChunkSse([
          {
            id: "call_resume_1",
            name: "github",
            arguments: JSON.stringify({
              action: "create_branch",
              owner: "octocat",
              repo: "hello-world",
              branch: "feat/cross",
            }),
          },
        ]),
      () => makeOpenAiTextSse("Created branch."),
    ],
    githubHandler: async (req) => {
      if (req.url.endsWith("/repos/octocat/hello-world")) return baseRepoResponse();
      if (req.url.endsWith("/git/ref/heads/main")) {
        return new Response(
          JSON.stringify({ ref: "refs/heads/main", object: { sha: "sha_main_1" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (req.method === "POST" && req.url.endsWith("/git/refs")) {
        writeCount += 1;
        return new Response(
          JSON.stringify({ ref: "refs/heads/feat/cross", object: { sha: "sha_main_1" } }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected: ${req.method} ${req.url}`);
    },
  });

  const storeA = createApprovalStore({ secret: FAKE_HMAC_SECRET });
  const stream = await runAgentLoopStream({
    requestId: "req-resume-sec",
    subjectId: "subj-owner",
    requestedModelId: "local",
    temperature: 0.2,
    toolPolicies: { github: "ask" },
    attachments: [],
    initialMessages: [{ role: "user", content: "Create branch feat/cross" }],
    clientSignal: new AbortController().signal,
    deps: { env: createTestEnv(), fetchImpl, approvalStore: storeA },
  });
  const { events } = await collectSseEvents(stream);
  const gate = events.find((e) => e.type === "approval_required");
  assert.ok(gate?.approval.approvalToken);

  // Wrong subject rejected (I1)
  const wrongSubject = await resumeAgentApproval({
    approvalId: gate.approval.approvalId,
    requestId: "req-resume-sec",
    toolCallId: gate.approval.toolCallId,
    subjectId: "subj-attacker",
    decision: "approve",
    approvalToken: gate.approval.approvalToken,
    clientSignal: new AbortController().signal,
    deps: { env: createTestEnv(), fetchImpl, approvalStore: storeA },
  });
  assert.equal(wrongSubject.ok, false);
  if (!wrongSubject.ok) assert.equal(wrongSubject.status, 403);
  assert.equal(writeCount, 0);

  // Tampered argsHash record rejected (I2)
  const record = storeA.get(gate.approval.approvalId);
  assert.ok(record);
  const originalHash = record.argsHash;
  record.argsHash = hashToolArgs({
    action: "create_branch",
    owner: "octocat",
    repo: "hello-world",
    branch: "feat/tampered",
  });
  const tampered = await resumeAgentApproval({
    approvalId: gate.approval.approvalId,
    requestId: "req-resume-sec",
    toolCallId: gate.approval.toolCallId,
    subjectId: "subj-owner",
    decision: "approve",
    clientSignal: new AbortController().signal,
    deps: { env: createTestEnv(), fetchImpl, approvalStore: storeA },
  });
  assert.equal(tampered.ok, false);
  assert.equal(writeCount, 0);
  record.argsHash = originalHash;

  // Policy flipped to "off" between ask and approve rejected (I4)
  const flippedPolicy = await resumeAgentApproval({
    approvalId: gate.approval.approvalId,
    requestId: "req-resume-sec",
    toolCallId: gate.approval.toolCallId,
    subjectId: "subj-owner",
    decision: "approve",
    approvalToken: gate.approval.approvalToken,
    clientSignal: new AbortController().signal,
    deps: {
      env: createTestEnv(),
      fetchImpl,
      approvalStore: storeA,
      toolPolicies: { github: "off" },
    },
  });
  assert.equal(flippedPolicy.ok, false);
  assert.equal(writeCount, 0);

  // Allowlist narrowed between ask and approve rejected before POST
  const narrowedAllowlist = await resumeAgentApproval({
    approvalId: gate.approval.approvalId,
    requestId: "req-resume-sec",
    toolCallId: gate.approval.toolCallId,
    subjectId: "subj-owner",
    decision: "approve",
    approvalToken: gate.approval.approvalToken,
    clientSignal: new AbortController().signal,
    deps: {
      env: createTestEnv({ NABD_GITHUB_WRITE_ALLOWLIST: "other/repo" }),
      fetchImpl,
      approvalStore: storeA,
    },
  });
  assert.equal(narrowedAllowlist.ok, false);
  assert.equal(writeCount, 0);

  // Cross-instance resume on fresh storeB with matching HMAC secret succeeds ONCE
  const storeB = createApprovalStore({ secret: FAKE_HMAC_SECRET });
  const crossInstance = await resumeAgentApproval({
    approvalId: gate.approval.approvalId,
    requestId: "req-resume-sec",
    toolCallId: gate.approval.toolCallId,
    subjectId: "subj-owner",
    decision: "approve",
    approvalToken: gate.approval.approvalToken,
    clientSignal: new AbortController().signal,
    deps: { env: createTestEnv(), fetchImpl, approvalStore: storeB },
  });
  assert.equal(crossInstance.ok, true);
  if (!crossInstance.ok) throw new Error("unreachable");
  const { events: evCross } = await collectSseEvents(crossInstance.response);
  assert.equal(evCross.find((e) => e.type === "tool_result")?.ok, true);
  assert.equal(writeCount, 1);

  // Replay on storeB fails 409 without executing a 2nd write (I1)
  const replay = await resumeAgentApproval({
    approvalId: gate.approval.approvalId,
    requestId: "req-resume-sec",
    toolCallId: gate.approval.toolCallId,
    subjectId: "subj-owner",
    decision: "approve",
    approvalToken: gate.approval.approvalToken,
    clientSignal: new AbortController().signal,
    deps: { env: createTestEnv(), fetchImpl, approvalStore: storeB },
  });
  assert.equal(replay.ok, false);
  if (!replay.ok) assert.equal(replay.status, 409);
  assert.equal(writeCount, 1);
});

// ============================================================================
// Group 8: Redaction, Approval payload <= 8 KiB, Bidi neutralization, I3, Spec size
// ============================================================================

test("Group 8: secret redaction across SSE/logs/results, <= 8 KiB approval payload on 256 KiB upsert, I3 framing & tool spec budget", async () => {
  const env = createTestEnv();
  const bigLines =
    Array.from({ length: 120 }, (_, i) => `line ${i} \u202Ertl\x07\n`).join("") +
    "A".repeat(120 * 1024);
  const args = {
    action: "upsert_file" as const,
    owner: "octocat",
    repo: "hello-world",
    branch: "feat/large",
    path: "docs/huge\u202E.txt",
    content: bigLines,
    message: "docs: \u2066add huge file\x1b[31m",
  };

  // Validate helper sanitization and 8 KiB approval payload bound directly
  const sanitized = sanitizeGithubArgsForEvents(args, env);
  assert.equal("content" in sanitized, false);
  const display = buildGithubApprovalDisplay(args, env, "تأكيد تعديل ملف GitHub");
  assert.ok(display);
  const previewText = String(display.preview.contentPreview ?? "");
  assert.ok(previewText.length > 0);
  assert.equal(previewText.includes("\u202E"), false);
  assert.equal(previewText.includes("\x07"), false);
  assert.equal(display.preview.truncated, true);
  assert.equal(display.command.includes("\u202E"), false);
  assert.equal(display.command.includes("\u2066"), false);

  const bounded = enforceApprovalPayloadBound(
    {
      command: display.command,
      reason: display.reason,
      validatedArgs: sanitized,
      preview: display.preview,
    },
    8192,
  );
  assert.equal(utf8ByteLength(JSON.stringify(bounded)) <= 8192, true);

  // Full SSE + logs check with upstream leaking secret in 500 body
  const capturedLogs: Array<Record<string, unknown>> = [];
  const { fetchImpl } = createRouterFetch({
    llmTurns: [
      () =>
        makeOpenAiToolCallChunkSse([
          {
            id: "call_large_1",
            name: "github",
            arguments: JSON.stringify(args),
          },
        ]),
      () =>
        makeOpenAiToolCallChunkSse([
          {
            id: "call_secret_err",
            name: "github",
            arguments: JSON.stringify({
              action: "create_branch",
              owner: "octocat",
              repo: "hello-world",
              branch: "feat/err",
            }),
          },
        ]),
      () => makeOpenAiTextSse("done"),
    ],
    githubHandler: async (req) => {
      if (req.method === "GET" && req.url.endsWith("/repos/octocat/hello-world")) {
        return baseRepoResponse();
      }
      return new Response(
        JSON.stringify({ message: `Leaked ${FAKE_GITHUB_TOKEN} and ${FAKE_PAT_TOKEN}` }),
        { status: 500, headers: { "content-type": "application/json" } },
      );
    },
  });

  const approvalStore = createApprovalStore({ secret: FAKE_HMAC_SECRET });
  const res = await runAgentLoopStream({
    requestId: "req-g8",
    subjectId: "subj-g8",
    requestedModelId: "local",
    temperature: 0.2,
    toolPolicies: { github: "ask" },
    attachments: [],
    initialMessages: [{ role: "user", content: "Upload large file" }],
    clientSignal: new AbortController().signal,
    deps: {
      env,
      fetchImpl,
      approvalStore,
      metricsLogger: (entry) => capturedLogs.push(entry as unknown as Record<string, unknown>),
    },
  });
  const { rawText, events } = await collectSseEvents(res);
  const gate = events.find((e) => e.type === "approval_required");
  assert.ok(gate);
  const gateWithoutToken = { ...gate.approval, approvalToken: undefined };
  assert.equal(
    utf8ByteLength(JSON.stringify(gateWithoutToken)) <= 8192,
    true,
    "Non-token approval gate payload in SSE must be <= 8 KiB",
  );
  assert.equal(rawText.includes(FAKE_GITHUB_TOKEN), false);
  assert.equal(rawText.includes(FAKE_PAT_TOKEN), false);

  // Trigger 500 error carrying secret via runAgentLoopStream -> resumeAgentApproval
  const { fetchImpl: errFetchImpl } = createRouterFetch({
    llmTurns: [
      () =>
        makeOpenAiToolCallChunkSse([
          {
            id: "call_secret_err",
            name: "github",
            arguments: JSON.stringify({
              action: "create_branch",
              owner: "octocat",
              repo: "hello-world",
              branch: "feat/err",
            }),
          },
        ]),
      () => makeOpenAiTextSse("done"),
    ],
    githubHandler: async (req) => {
      if (req.method === "GET" && req.url.endsWith("/repos/octocat/hello-world")) {
        return baseRepoResponse();
      }
      return new Response(
        JSON.stringify({ message: `Leaked ${FAKE_GITHUB_TOKEN} and ${FAKE_PAT_TOKEN}` }),
        { status: 500, headers: { "content-type": "application/json" } },
      );
    },
  });
  const resErr = await runAgentLoopStream({
    requestId: "req-g8-err",
    subjectId: "subj-g8",
    requestedModelId: "local",
    temperature: 0.2,
    toolPolicies: { github: "auto" },
    attachments: [],
    initialMessages: [{ role: "user", content: "Create branch" }],
    clientSignal: new AbortController().signal,
    deps: {
      env,
      fetchImpl: errFetchImpl,
      approvalStore,
      metricsLogger: (entry) => capturedLogs.push(entry as unknown as Record<string, unknown>),
    },
  });
  const { events: evErrAsk } = await collectSseEvents(resErr);
  const errGate = evErrAsk.find((e) => e.type === "approval_required");
  assert.ok(errGate);
  const resumedErr = await resumeAgentApproval({
    approvalId: errGate.approval.approvalId,
    requestId: "req-g8-err",
    toolCallId: errGate.approval.toolCallId,
    subjectId: "subj-g8",
    decision: "approve",
    approvalToken: errGate.approval.approvalToken,
    clientSignal: new AbortController().signal,
    deps: {
      env,
      fetchImpl: errFetchImpl,
      approvalStore,
      metricsLogger: (entry) => capturedLogs.push(entry as unknown as Record<string, unknown>),
    },
  });
  assert.equal(resumedErr.ok, true);
  if (!resumedErr.ok) throw new Error("unreachable");
  const { rawText: rawErrSse, events: errEvents } = await collectSseEvents(resumedErr.response);
  assert.equal(rawErrSse.includes(FAKE_GITHUB_TOKEN), false);
  assert.equal(rawErrSse.includes(FAKE_PAT_TOKEN), false);
  const errResult = errEvents.find((e) => e.type === "tool_result");
  assert.ok(errResult);
  assert.equal(errResult.ok, false);
  assert.equal(errResult.errorCode, "write_outcome_unknown");

  // Direct execution check + I3 untrusted framing + metricsLogger redaction
  const registry = createToolRegistry();
  const errExec = await execGithub(
    registry,
    {
      action: "create_branch",
      owner: "octocat",
      repo: "hello-world",
      branch: "feat/err",
    },
    makeToolCtx(env, errFetchImpl),
  );
  assert.equal(errExec.ok, false);
  const serializedErr = JSON.stringify(errExec);
  assert.equal(serializedErr.includes(FAKE_GITHUB_TOKEN), false);
  assert.equal(serializedErr.includes(FAKE_PAT_TOKEN), false);
  assert.equal(JSON.stringify(capturedLogs).includes(FAKE_GITHUB_TOKEN), false);
  assert.equal(JSON.stringify(capturedLogs).includes(FAKE_PAT_TOKEN), false);

  const framed = formatToolMessageContent("github", errExec);
  assert.equal(framed.startsWith('<untrusted_tool_output tool="github">'), true);

  // OpenAI tool spec byte size remains compact (soft target <= ~2.7 KiB)
  const specBytes = utf8ByteLength(
    JSON.stringify(toOpenAiToolSpecs({ github: "ask" }, registry)),
  );
  assert.equal(specBytes <= 2700, true, `Unexpected OpenAI tool spec size: ${specBytes} bytes`);
});

test("Group 6b: prefix-match ref array, conflict errors, network throw, deny decision, head===base, and no write cache", async () => {
  const registry = createToolRegistry();

  // 1. Prefix-match array returned by /git/ref/heads/... rejects fail-closed; conflicts & network throw never retry
  let throwAttempts = 0;
  let postBranchAttempts = 0;
  const { fetchImpl } = createRouterFetch({
    llmTurns: [],
    githubHandler: async (req) => {
      if (req.method === "GET" && req.url.endsWith("/repos/octocat/hello-world")) {
        return baseRepoResponse({ default_branch: "main" });
      }
      if (req.url.endsWith("/git/ref/heads/missing-prefix")) {
        // GitHub returns an array of prefix matches when exact ref does not exist
        return new Response(
          JSON.stringify([
            { ref: "refs/heads/missing-prefix-2", object: { sha: "deadbeef1234" } },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (req.url.endsWith("/git/ref/heads/main")) {
        return new Response(
          JSON.stringify({ ref: "refs/heads/main", object: { sha: "mainsha1234" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (req.method === "POST" && req.url.endsWith("/git/refs")) {
        postBranchAttempts += 1;
        return new Response(
          JSON.stringify({ ref: "refs/heads/feat/nocache", object: { sha: "mainsha1234" } }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (req.method === "PUT" && req.url.endsWith("/contents/exists.txt")) {
        return new Response(
          JSON.stringify({ message: 'Invalid request.\n\n"sha" wasn\'t supplied.' }),
          { status: 422, headers: { "content-type": "application/json" } },
        );
      }
      if (req.method === "PUT" && req.url.endsWith("/contents/stale.txt")) {
        return new Response(
          JSON.stringify({ message: "stale.txt does not match sha_old" }),
          { status: 409, headers: { "content-type": "application/json" } },
        );
      }
      if (req.method === "PUT" && req.url.endsWith("/contents/neterr.txt")) {
        throwAttempts += 1;
        throw new Error("ECONNRESET mid-write");
      }
      if (req.method === "POST" && req.url.endsWith("/pulls")) {
        return new Response(
          JSON.stringify({
            message: "Validation Failed",
            errors: [{ message: "A pull request already exists for octocat:feat/dup." }],
          }),
          { status: 422, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected: ${req.method} ${req.url}`);
    },
  });

  const ctx = makeToolCtx(createTestEnv(), fetchImpl);

  const prefixRes = await execGithub(
    registry,
    {
      action: "create_branch",
      owner: "octocat",
      repo: "hello-world",
      branch: "feat/new",
      fromBranch: "missing-prefix",
    },
    ctx,
  );
  assert.equal(prefixRes.ok, false);
  assert.equal(prefixRes.errorCode, "not_found_or_no_access");

  const existsNoSha = await execGithub(
    registry,
    {
      action: "upsert_file",
      owner: "octocat",
      repo: "hello-world",
      branch: "feat/new",
      path: "exists.txt",
      content: "hi",
      message: "create",
    },
    ctx,
  );
  assert.equal(existsNoSha.ok, false);
  assert.equal(existsNoSha.errorCode, "file_exists_sha_required");

  const staleSha = await execGithub(
    registry,
    {
      action: "upsert_file",
      owner: "octocat",
      repo: "hello-world",
      branch: "feat/new",
      path: "stale.txt",
      content: "hi",
      message: "update",
      sha: "sha_old",
    },
    ctx,
  );
  assert.equal(staleSha.ok, false);
  assert.equal(staleSha.errorCode, "sha_conflict");

  const dupPr = await execGithub(
    registry,
    {
      action: "create_pull_request",
      owner: "octocat",
      repo: "hello-world",
      title: "Dup PR",
      head: "feat/dup",
      base: "main",
    },
    ctx,
  );
  assert.equal(dupPr.ok, false);
  assert.equal(dupPr.errorCode, "pull_request_exists");

  const sameHeadBase = await execGithub(
    registry,
    {
      action: "create_pull_request",
      owner: "octocat",
      repo: "hello-world",
      title: "Same branch",
      head: "feat/same",
      base: "feat/same",
    },
    ctx,
  );
  assert.equal(sameHeadBase.ok, false);

  const netErr = await execGithub(
    registry,
    {
      action: "upsert_file",
      owner: "octocat",
      repo: "hello-world",
      branch: "feat/new",
      path: "neterr.txt",
      content: "hi",
      message: "neterr",
    },
    ctx,
  );
  assert.equal(throwAttempts, 1);
  assert.equal(netErr.ok, false);
  assert.equal(netErr.retryable, false);
  assert.equal(netErr.errorCode, "write_outcome_unknown");

  // 2. Duplicate write calls in sequential runs are never cached/deduplicated, and deny executes 0 writes
  const approvalStore = createApprovalStore({ secret: FAKE_HMAC_SECRET });
  const { fetchImpl: engineFetch } = createRouterFetch({
    llmTurns: [
      () =>
        makeOpenAiToolCallChunkSse([
          {
            id: "call_w1",
            name: "github",
            arguments: JSON.stringify({
              action: "create_branch",
              owner: "octocat",
              repo: "hello-world",
              branch: "feat/nocache",
            }),
          },
          {
            id: "call_w2",
            name: "github",
            arguments: JSON.stringify({
              action: "create_branch",
              owner: "octocat",
              repo: "hello-world",
              branch: "feat/nocache",
            }),
          },
        ]),
      () => makeOpenAiTextSse("Done"),
    ],
    githubHandler: async (req) => {
      if (req.url.endsWith("/repos/octocat/hello-world")) return baseRepoResponse();
      if (req.url.endsWith("/git/ref/heads/main")) {
        return new Response(
          JSON.stringify({ ref: "refs/heads/main", object: { sha: "mainsha1234" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (req.method === "POST" && req.url.endsWith("/git/refs")) {
        postBranchAttempts += 1;
        return new Response(
          JSON.stringify({ ref: "refs/heads/feat/nocache", object: { sha: "mainsha1234" } }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected: ${req.method} ${req.url}`);
    },
  });

  const s1 = await runAgentLoopStream({
    requestId: "req-nocache",
    subjectId: "subj-nc",
    requestedModelId: "local",
    temperature: 0.2,
    toolPolicies: { github: "ask" },
    attachments: [],
    initialMessages: [{ role: "user", content: "Twice" }],
    clientSignal: new AbortController().signal,
    deps: { env: createTestEnv(), fetchImpl: engineFetch, approvalStore },
  });
  const { events: e1 } = await collectSseEvents(s1);
  const g1 = e1.find((e) => e.type === "approval_required");
  assert.ok(g1);

  const r1 = await resumeAgentApproval({
    approvalId: g1.approval.approvalId,
    requestId: "req-nocache",
    toolCallId: g1.approval.toolCallId,
    subjectId: "subj-nc",
    decision: "approve",
    approvalToken: g1.approval.approvalToken,
    clientSignal: new AbortController().signal,
    deps: { env: createTestEnv(), fetchImpl: engineFetch, approvalStore },
  });
  assert.equal(r1.ok, true);
  if (!r1.ok) throw new Error("unreachable");
  const { events: e2 } = await collectSseEvents(r1.response);
  assert.equal(postBranchAttempts, 1);

  // Second identical write pauses for its OWN approval (NOT cached from call_w1!) and rejecting it executes 0 writes
  const g2 = e2.find((e) => e.type === "approval_required");
  assert.ok(g2, "Second identical write must NOT reuse cache from first write");
  assert.equal(g2.approval.toolCallId, "call_w2");

  const r2Deny = await resumeAgentApproval({
    approvalId: g2.approval.approvalId,
    requestId: "req-nocache",
    toolCallId: g2.approval.toolCallId,
    subjectId: "subj-nc",
    decision: "deny",
    approvalToken: g2.approval.approvalToken,
    clientSignal: new AbortController().signal,
    deps: { env: createTestEnv(), fetchImpl: engineFetch, approvalStore },
  });
  assert.equal(r2Deny.ok, true);
  if (!r2Deny.ok) throw new Error("unreachable");
  await collectSseEvents(r2Deny.response);
  assert.equal(postBranchAttempts, 1, "Denied write must execute 0 requests");
});
