import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test, { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildApprovalPreviewViewModel,
  clipWithMarker,
  renderArgvForDisplay,
  sanitizeApprovalGateForStore,
  sanitizeApprovalGatePreview,
  scrubClientSecrets,
} from "./approval-preview.ts";
import { buildTerminalApprovalDisplay } from "./agent/terminal.server.ts";
import type { ApprovalGate, ApprovalGatePreview } from "./catalog.ts";
import { formatSseEvent, type SseEvent } from "./sse-types.ts";
import { activeConversation, useNabd } from "./store.ts";
import { readStructuredStream } from "./stream.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const APPROVAL_PREVIEW_TSX_PATH = resolve(
  TEST_DIR,
  "../../components/nabd/ApprovalPreview.tsx",
);
const WORKSPACE_TSX_PATH = resolve(
  TEST_DIR,
  "../../components/nabd/Workspace.tsx",
);

function installBrowserShims() {
  const mem = new Map<string, string>();
  const g = globalThis as Record<string, unknown>;
  const prevStorage = g.localStorage;
  const prevRaf = g.requestAnimationFrame;
  const prevCaf = g.cancelAnimationFrame;

  g.localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, String(v));
    },
    removeItem: (k: string) => {
      mem.delete(k);
    },
    clear: () => mem.clear(),
  };
  g.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0) as unknown as number;
  g.cancelAnimationFrame = (id: number) => clearTimeout(id);

  return () => {
    if (prevStorage === undefined) delete g.localStorage;
    else g.localStorage = prevStorage;
    if (prevRaf === undefined) delete g.requestAnimationFrame;
    else g.requestAnimationFrame = prevRaf;
    if (prevCaf === undefined) delete g.cancelAnimationFrame;
    else g.cancelAnimationFrame = prevCaf;
  };
}

function makeSseResponse(events: SseEvent[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const ev of events) {
          controller.enqueue(encoder.encode(formatSseEvent(ev)));
        }
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
  );
}

describe("Approval preview — stream parsing & store state transitions", () => {
  const realFetch = globalThis.fetch;
  let restoreShims: (() => void) | null = null;

  beforeEach(() => {
    restoreShims = installBrowserShims();
    useNabd.getState().resetDemo();
  });

  afterEach(() => {
    useNabd.getState().resetDemo();
    globalThis.fetch = realFetch;
    restoreShims?.();
    restoreShims = null;
  });

  it("preserves GitHub write preview through SSE stream parsing and forward-compatible extensions", async () => {
    const upsertPreview: ApprovalGatePreview = {
      action: "upsert_file",
      repo: "octocat/hello-world",
      branch: "feat/arabic-docs",
      path: "docs/guide.md",
      mode: "update",
      sha: "blob_sha_1234",
      message: "docs: add Arabic guide",
      contentBytes: 2048,
      contentSha256: "abcdef0123456789abcdef0123456789",
      contentPreview: "# مرحبا\nconst ok = true;\n",
      truncated: true,
      allowlist: "configured (matched)",
      extraFutureFlag: true,
    };

    const res = makeSseResponse([
      {
        type: "message_start",
        requestId: "req-prev-1",
        provider: "local",
        model: "llama3",
        requestedModel: "local",
        fallback: false,
      },
      {
        type: "approval_required",
        approval: {
          tool: "github",
          reason: "سياسة الأداة مضبوطة على موافقة",
          command:
            "github.upsert_file(octocat/hello-world@feat/arabic-docs update docs/guide.md, 2048B)",
          approvalId: "appr-prev-1",
          requestId: "req-prev-1",
          toolCallId: "tc-prev-1",
          argsHash: "hash1234",
          expiresAt: Date.now() + 60_000,
          preview: upsertPreview,
        },
      },
      { type: "done", status: "awaiting_approval" },
    ]);

    const parsed: SseEvent[] = [];
    for await (const ev of readStructuredStream(res, new AbortController().signal)) {
      parsed.push(ev);
    }
    const gateEv = parsed.find((e) => e.type === "approval_required");
    assert.ok(gateEv);
    assert.deepEqual(gateEv.approval.preview, upsertPreview);
  });

  it("preserves preview across approval_required -> awaiting agent_plan -> recoverable 429 retry, and clears on approval_resolved", async () => {
    let fetchAttempt = 0;
    const fakeSecret = "ghp_0123456789abcdef0123456789abcdef0123";
    const maliciousPreview: ApprovalGatePreview = {
      action: "create_pull_request",
      repo: "octocat/hello-world",
      title: "Add RTL UI \u202Espoof\x07",
      head: "feat/rtl-preview",
      base: "main",
      headToBase: "feat/rtl-preview -> main",
      draft: true,
      bodyPreview: `## Summary\n\nIncludes <script>alert(1)</script> and token ${fakeSecret}`,
      bodyTruncated: true,
      allowlist: "not configured",
    };

    globalThis.fetch = (async () => {
      fetchAttempt += 1;
      if (fetchAttempt === 1) {
        return makeSseResponse([
          {
            type: "message_start",
            requestId: "req-store-1",
            provider: "local",
            model: "llama3",
            requestedModel: "local",
            fallback: false,
          },
          {
            type: "approval_required",
            approval: {
              tool: "github",
              reason: "يتطلب موافقة",
              command: `github.create_pull_request(octocat/hello-world ${fakeSecret})`,
              approvalId: "appr-pr-1",
              requestId: "req-store-1",
              toolCallId: "tc-pr-1",
              argsHash: "hash-pr-1",
              expiresAt: Date.now() + 300_000,
              preview: maliciousPreview,
            },
          },
          // Subsequent agent_plan omits preview on pendingApproval -> store retains the preview!
          {
            type: "agent_plan",
            plan: {
              status: "awaiting",
              steps: [
                {
                  title: "بانتظار الموافقة: GitHub",
                  tool: "github",
                  status: "awaiting",
                  duration: "",
                  detail: "github.create_pull_request",
                },
              ],
              pendingApproval: {
                tool: "github",
                reason: "يتطلب موافقة",
                command: "github.create_pull_request(octocat/hello-world)",
                approvalId: "appr-pr-1",
                requestId: "req-store-1",
                toolCallId: "tc-pr-1",
                argsHash: "hash-pr-1",
                expiresAt: Date.now() + 300_000,
              },
            },
          },
          { type: "done", status: "awaiting_approval" },
        ]);
      }
      if (fetchAttempt === 2) {
        return new Response("Rate limit reached", { status: 429 });
      }
      return makeSseResponse([
        {
          type: "approval_resolved",
          approvalId: "appr-pr-1",
          toolCallId: "tc-pr-1",
          approved: false,
          reason: "رفض المستخدم",
        },
        {
          type: "agent_plan",
          plan: {
            status: "denied",
            steps: [
              {
                title: "تم رفض طلب السحب",
                tool: "github",
                status: "denied",
                duration: "0ms",
                detail: "denied",
              },
            ],
            pendingApproval: null,
          },
        },
        { type: "delta", text: "تم إلغاء العملية." },
        { type: "done", status: "completed" },
      ]);
    }) as typeof fetch;

    useNabd.getState().setMode("agent");
    await useNabd.getState().sendMessage("افتح طلب سحب");

    let conv = activeConversation(useNabd.getState())!;
    let pending = conv.messages[1]?.agentPlan?.pendingApproval;
    assert.ok(pending);
    assert.ok(pending.preview, "Preview must remain attached across awaiting agent_plan");
    assert.equal(pending.preview.action, "create_pull_request");
    assert.equal(pending.preview.bodyPreview?.includes(fakeSecret), false);
    assert.equal(pending.preview.bodyPreview?.includes("[REDACTED_GITHUB_TOKEN]"), true);
    assert.equal(pending.preview.title?.includes("\u202E"), false);
    assert.equal(conv.terminalLog.includes(fakeSecret), false);

    // Recoverable 429 preserves pendingApproval & its preview for retry
    await useNabd.getState().resolveApproval(conv.id, conv.messages[1]!.id, true);
    conv = activeConversation(useNabd.getState())!;
    pending = conv.messages[1]?.agentPlan?.pendingApproval;
    assert.equal(conv.messages[1]?.agentPlan?.status, "awaiting");
    assert.ok(pending?.preview, "Recoverable approval retry must preserve preview");
    assert.equal(pending?.preview?.head, "feat/rtl-preview");

    // Denial resolves and clears pendingApproval
    await useNabd.getState().resolveApproval(conv.id, conv.messages[1]!.id, false);
    conv = activeConversation(useNabd.getState())!;
    assert.equal(conv.messages[1]?.agentPlan?.pendingApproval, null);
    assert.equal(conv.messages[1]?.agentPlan?.status, "denied");
  });

  it("leaves gates without preview completely unchanged across store normalization and view-model", () => {
    const plainGate: ApprovalGate = {
      tool: "web",
      reason: "طلب موافقة",
      command: 'web({"url":"https://example.com"})',
      approvalId: "ap-plain",
      requestId: "req-plain",
      toolCallId: "tc-plain",
      argsHash: "abc123",
      expiresAt: Date.now() + 60_000,
    };
    const stored = sanitizeApprovalGateForStore(plainGate);
    assert.equal("preview" in stored, false);
    assert.equal(buildApprovalPreviewViewModel(stored.preview), null);
    assert.equal(buildApprovalPreviewViewModel({}), null);
    assert.equal(buildApprovalPreviewViewModel({ unrelatedOnly: "x" }), null);
  });
});

test("buildApprovalPreviewViewModel maps actual preview fields cleanly without inventing omitted fields", () => {
  // 1. create_branch
  const branchVm = buildApprovalPreviewViewModel({
    action: "create_branch",
    repo: "octocat/hello-world",
    branch: "feat/rtl-audit",
    fromBranch: "main",
    allowlist: "configured (matched)",
  });
  assert.ok(branchVm);
  assert.equal(branchVm.action, "create_branch");
  assert.equal(branchVm.actionLabel, "إنشاء فرع جديد");
  assert.match(branchVm.summary, /octocat\/hello-world/);
  assert.match(branchVm.summary, /feat\/rtl-audit <- main/);
  assert.deepEqual(
    branchVm.fields.map((f) => [f.key, f.dir]),
    [
      ["repo", "ltr"],
      ["branch", "ltr"],
      ["fromBranch", "ltr"],
      ["allowlist", "auto"],
    ],
  );
  assert.equal(branchVm.snippet, null);

  // 2. upsert_file with XSS text, bidi/control chars, fake PAT token, size & truncation
  const pat = "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuv";
  const upsertVm = buildApprovalPreviewViewModel({
    action: "upsert_file",
    repo: "octocat/hello-world",
    branch: "feat/rtl-audit",
    path: "src/components/Demo.tsx",
    mode: "update",
    sha: "deadbeef1234",
    message: "feat: <img src=x onerror=alert(1)>\x07\u202E",
    contentBytes: 4096,
    contentSha256: "0123456789abcdef0123456789abcdef",
    contentPreview: `const leak = "${pat}";\nconst html = "<script>alert(1)</script>";\n`,
    truncated: true,
    allowlist: "not configured",
  });
  assert.ok(upsertVm);
  assert.equal(upsertVm.actionLabel, "تحديث ملف");
  assert.equal(upsertVm.snippetTruncated, true);
  assert.equal(upsertVm.snippetLabel, "معاينة محتوى الملف");
  assert.equal(upsertVm.snippet?.includes(pat), false);
  assert.equal(upsertVm.snippet?.includes("[REDACTED_GITHUB_PAT]"), true);
  assert.equal(upsertVm.snippet?.includes("<script>alert(1)</script>"), true);
  const msgField = upsertVm.fields.find((f) => f.key === "message");
  assert.ok(msgField);
  assert.equal(msgField.value.includes("\u202E"), false);
  assert.equal(msgField.value.includes("\x07"), false);
  assert.equal(
    upsertVm.fields.find((f) => f.key === "contentBytes")?.value,
    "4.0 KB (4096 B)",
  );

  // 3. create_pull_request with bodyPreview
  const prVm = buildApprovalPreviewViewModel({
    action: "create_pull_request",
    repo: "octocat/hello-world",
    title: "Add PR preview",
    head: "feat/pr",
    base: "main",
    headToBase: "feat/pr -> main",
    draft: false,
    bodyPreview: "Body snippet line 1",
    bodyTruncated: false,
  });
  assert.ok(prVm);
  assert.equal(prVm.actionLabel, "إنشاء طلب سحب (PR)");
  assert.equal(prVm.snippetLabel, "معاينة وصف طلب السحب");
  assert.equal(prVm.snippet, "Body snippet line 1");
  assert.equal(prVm.snippetTruncated, false);
  assert.equal(prVm.fields.find((f) => f.key === "allowlist"), undefined);

  // 4. terminal_exec structured fields
  const termVm = buildApprovalPreviewViewModel({
    action: "terminal_exec",
    command: "git",
    args: '"status" "--short"',
    cwd: "src",
    allowlist: "configured (matched)",
  });
  assert.ok(termVm);
  assert.equal(termVm.actionLabel, "تنفيذ أمر طرفية معزول");
  assert.deepEqual(
    termVm.fields.map((f) => [f.key, f.value, f.dir]),
    [
      ["command", "git", "ltr"],
      ["args", '"status" "--short"', "ltr"],
      ["cwd", "src", "ltr"],
      ["allowlist", "مفعّلة ومطابقة (configured)", "auto"],
    ],
  );

  // 5. mcp_call structured fields
  const mcpVm = buildApprovalPreviewViewModel({
    action: "mcp_call",
    mcpServer: "docs",
    mcpTool: "lookup_doc",
    metadataHash: "0123456789abcdef0123456789abcdef",
    allowlist: "configured (matched)",
  });
  assert.ok(mcpVm);
  assert.equal(mcpVm.actionLabel, "استدعاء أداة MCP معزولة");
  assert.deepEqual(
    mcpVm.fields.map((f) => [f.key, f.value, f.dir]),
    [
      ["mcpServer", "docs", "ltr"],
      ["mcpTool", "lookup_doc", "ltr"],
      ["metadataHash", "0123456789abcdef…", "ltr"],
      ["allowlist", "مفعّلة ومطابقة (configured)", "auto"],
    ],
  );
});

test("approval preview bounds and UI component accessibility/XSS hygiene invariants hold", () => {
  const longSnippet = Array.from({ length: 65 }, (_, i) => `line ${i}`).join("\n");
  const normalized = sanitizeApprovalGatePreview({
    action: "upsert_file",
    contentPreview: longSnippet,
    truncated: false,
  });
  assert.ok(normalized);
  assert.equal(normalized.truncated, true);
  assert.equal(String(normalized.contentPreview).split("\n").length, 40);
  assert.equal(
    scrubClientSecrets("Bearer abcdefgh12345678"),
    "Bearer [REDACTED_TOKEN]",
  );

  const componentSrc = readFileSync(APPROVAL_PREVIEW_TSX_PATH, "utf8");
  const workspaceSrc = readFileSync(WORKSPACE_TSX_PATH, "utf8");
  assert.equal(componentSrc.includes("dangerouslySetInnerHTML"), false);
  assert.equal(/\.server(?:\.ts)?["']/.test(componentSrc), false);
  assert.match(componentSrc, /aria-expanded=\{expanded\}/);
  assert.match(componentSrc, /aria-controls=\{panelId\}/);
  assert.match(componentSrc, /<pre[\s\S]*dir="ltr"/);
  assert.match(componentSrc, /<code>\{vm\.snippet\}<\/code>/);
  assert.match(
    workspaceSrc,
    /plan\.pendingApproval\.preview\s*\?\s*\(\s*<ApprovalPreview/,
  );
});

describe("NABD-301/303/401 — approval preview integrity", () => {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };

  it("G2: neutralizes bidi/control characters in the terminal approval preview", () => {
    const display = buildTerminalApprovalDisplay(
      {
        command: "echo",
        // U+202E reverses rendering; U+0007 is a control char; U+2066 isolates.
        args: ["safe\u202Etxt.exe", "bell\x07", "\u2066iso\u2069"],
      },
      env,
      "تشغيل أمر في الطرفية",
    );

    const serialized = JSON.stringify(display);
    for (const dangerous of ["\u202E", "\x07", "\u2066", "\u2069"]) {
      assert.equal(
        serialized.includes(dangerous),
        false,
        `Preview leaked a bidi/control char: U+${dangerous.codePointAt(0)!.toString(16)}`,
      );
    }
    // The text is still present, just neutralized — not silently dropped.
    assert.match(String(display.preview.args), /safe/);
  });

  it("G4: shows an explicit omission marker when the preview is clipped", () => {
    const longArg = "x".repeat(1200);
    const display = buildTerminalApprovalDisplay({ command: "echo", args: [longArg] }, env, "test");

    assert.match(String(display.preview.args), /… \(\+\d+ chars omitted\)/);
    assert.match(String(display.preview.args), /chars omitted/);
    // The marker must state the true number of omitted characters.
    const omitted = Number(/(\d+) chars omitted/.exec(String(display.preview.args))?.[1]);
    assert.ok(omitted > 0);

    // Under the limit there is no marker at all.
    const short = buildTerminalApprovalDisplay({ command: "echo", args: ["ok"] }, env, "test");
    assert.equal(String(short.preview.args).includes("chars omitted"), false);
  });

  it("G4: clipWithMarker keeps short text verbatim and reports exact omission", () => {
    assert.equal(clipWithMarker("short", 10), "short");
    const clipped = clipWithMarker("abcdefghij", 4);
    assert.equal(clipped, "abcd … (+6 chars omitted)");
  });

  it("NABD-301: argv display distinguishes ['a','b'] from ['a b']", () => {
    const twoArgs = renderArgvForDisplay(["a", "b"]);
    const oneArg = renderArgvForDisplay(["a b"]);
    assert.notEqual(twoArgs, oneArg);
    assert.equal(twoArgs, '"a" "b"');
    assert.equal(oneArg, '"a b"');
  });

  it("NABD-303: a whitespace-bearing argument is now resolved and checked", async () => {
    const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { createToolRegistry } = await import("./agent/tools.server.ts");

    const workspace = mkdtempSync(join(tmpdir(), "nabd-ws-"));
    try {
      // A *real* file whose name contains a space. Before NABD-303 the validator
      // did `\s`-test and skipped it, so the path was never resolved at all.
      writeFileSync(join(workspace, "config backup.json"), "{}");
      mkdirSync(join(workspace, "sub"), { recursive: true });
      writeFileSync(join(workspace, "sub", "a b.txt"), "x");

      const env303: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        NABD_TERMINAL_ENABLED: "true",
        NABD_TERMINAL_ALLOWLIST: "git",
      };
      const reg = createToolRegistry({ env: env303 });

      // The whitespace-named file lives *inside* the workspace ⇒ allowed.
      const inside = await reg.terminal!.execute!(
        { command: "git", args: ["hash-object", "config backup.json"] },
        {
          requestId: "req-ws-inside",
          subjectId: "user-ws",
          signal: new AbortController().signal,
          attachments: [],
          env: env303,
          fetchImpl: fetch,
          workspaceRoot: workspace,
        },
      );
      assert.equal(
        inside.ok,
        true,
        `Whitespace-named in-workspace file must be allowed, got ${inside.errorCode}`,
      );

      // The same trick with an escaping path must be *rejected* now that it is
      // actually resolved — the pre-fix code skipped it and let it through.
      const escaping = await reg.terminal!.execute!(
        { command: "git", args: ["hash-object", "link out/secret.txt"] },
        {
          requestId: "req-ws-escape",
          subjectId: "user-ws",
          signal: new AbortController().signal,
          attachments: [],
          env: env303,
          fetchImpl: fetch,
          workspaceRoot: workspace,
        },
      );
      assert.equal(escaping.ok, false);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
