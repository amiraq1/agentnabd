import path from "node:path";
import { redactSecretsInText, sanitizeErrorText } from "../chat.server.ts";
import { truncateUtf8Safe, utf8ByteLength } from "../context.ts";
import { z } from "zod";
import {
  SecretGateBlockedError,
  finalizeGithubWriteRequestBody,
  isSensitiveNormalizedPath,
  normalizeAndValidateRepoPath,
  prepareGithubWritePayload,
  scanTextForSecrets,
  type FrozenGithubWritePayload,
} from "./secret-gate.server.ts";

export { SecretGateBlockedError, type FrozenGithubWritePayload };

export const GITHUB_API_BASE_URL = "https://api.github.com";
export const GITHUB_API_VERSION = "2022-11-28";
export const GITHUB_ACCEPT_HEADER = "application/vnd.github+json";
export const GITHUB_USER_AGENT = "nabd-agent";

export const GITHUB_READ_ACTIONS = ["repo_info", "list_issues", "read_file"] as const;
export const GITHUB_WRITE_ACTIONS = [
  "create_branch",
  "upsert_file",
  "create_pull_request",
] as const;

export type GithubReadAction = (typeof GITHUB_READ_ACTIONS)[number];
export type GithubWriteAction = (typeof GITHUB_WRITE_ACTIONS)[number];

export const STATIC_PROTECTED_BRANCHES = new Set(["main", "master"]);

export const GITHUB_MAX_FILE_CONTENT_BYTES = 256 * 1024;
export const GITHUB_MIN_COMMIT_MESSAGE_CHARS = 1;
export const GITHUB_MAX_COMMIT_MESSAGE_CHARS = 500;
export const GITHUB_MAX_BRANCH_CHARS = 200;
export const GITHUB_MAX_PATH_CHARS = 512;
export const GITHUB_MAX_PR_TITLE_CHARS = 256;
export const GITHUB_MAX_PR_BODY_BYTES = 16 * 1024;
export const GITHUB_RAW_ERROR_MAX_CHARS = 500;

export const GITHUB_APPROVAL_CONTENT_PREVIEW_MAX_BYTES = 2 * 1024;
export const GITHUB_APPROVAL_CONTENT_PREVIEW_MAX_LINES = 40;
export const GITHUB_APPROVAL_BODY_PREVIEW_MAX_BYTES = 1024;
export const GITHUB_APPROVAL_PAYLOAD_MAX_BYTES = 8 * 1024;

export type GithubErrorCode =
  | "policy_off"
  | "invalid_args"
  | "github_token_missing"
  | "protected_branch"
  | "repo_not_allowed"
  | "write_allowlist_misconfigured"
  | "sensitive_path"
  | "payload_too_large"
  | "secret_in_content"
  | "repo_moved"
  | "branch_exists"
  | "file_exists_sha_required"
  | "sha_conflict"
  | "pull_request_exists"
  | "draft_unsupported"
  | "redirect_refused"
  | "auth_failed"
  | "forbidden"
  | "rate_limited"
  | "not_found_or_no_access"
  | "validation_failed"
  | "service_unavailable"
  | "write_outcome_unknown";

const GITHUB_WRITE_ACTION_SET: ReadonlySet<string> = new Set(GITHUB_WRITE_ACTIONS);
const WRITE_OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;
const READ_OWNER_RE = /^[a-zA-Z0-9._-]{1,60}$/;
const REPO_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
const BRANCH_ASCII_RE = /^[A-Za-z0-9._/-]+$/;
const GIT_SHA_RE = /^[A-Za-z0-9_-]{1,128}$/;

function hasControlChars(text: string, allowLineControls = false): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (allowLineControls && (code === 0x09 || code === 0x0a || code === 0x0d)) {
      continue;
    }
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Pure single-source-of-truth classifier for GitHub write actions.
 * Must only be applied to strictly validated args (exact enum match, no coercion).
 */
export function isGithubWriteAction(validatedArgs: unknown): boolean {
  if (!validatedArgs || typeof validatedArgs !== "object") return false;
  const action = (validatedArgs as { action?: unknown }).action;
  return typeof action === "string" && GITHUB_WRITE_ACTION_SET.has(action);
}

export function isValidGithubWriteOwner(owner: string): boolean {
  return typeof owner === "string" && WRITE_OWNER_RE.test(owner);
}

export function isValidGithubReadOwner(owner: string): boolean {
  return (
    typeof owner === "string" &&
    owner !== "." &&
    owner !== ".." &&
    READ_OWNER_RE.test(owner)
  );
}

export function isValidGithubRepo(repo: string): boolean {
  return (
    typeof repo === "string" &&
    repo !== "." &&
    repo !== ".." &&
    REPO_NAME_RE.test(repo)
  );
}

export function validateGithubBranchName(
  branch: string,
): { ok: true; value: string } | { ok: false; reason: string } {
  if (typeof branch !== "string" || branch.length === 0 || branch.length > GITHUB_MAX_BRANCH_CHARS) {
    return {
      ok: false,
      reason: `اسم الفرع يجب أن يكون بين 1 و ${GITHUB_MAX_BRANCH_CHARS} حرفاً`,
    };
  }
  if (!BRANCH_ASCII_RE.test(branch)) {
    return {
      ok: false,
      reason: "اسم الفرع يحتوي على أحرف غير مسموحة (يُسمح بـ ASCII A-Za-z0-9._/- فقط)",
    };
  }
  if (
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.includes("//") ||
    branch.includes("..") ||
    branch.startsWith("-") ||
    branch === "HEAD" ||
    branch.toLowerCase().startsWith("refs/")
  ) {
    return { ok: false, reason: "تنسيق اسم الفرع غير صالح أمنياً" };
  }
  const segments = branch.split("/");
  if (segments.some((s) => !s || s.startsWith(".") || s.toLowerCase().endsWith(".lock"))) {
    return { ok: false, reason: "مقطع اسم الفرع غير صالح (نقطة بادئة أو لاحقة .lock)" };
  }
  return { ok: true, value: branch };
}

export function validateGithubFilePath(
  filePath: string,
): { ok: true; value: string; segments: string[] } | { ok: false; reason: string } {
  if (
    typeof filePath !== "string" ||
    filePath.length === 0 ||
    filePath.length > GITHUB_MAX_PATH_CHARS
  ) {
    return {
      ok: false,
      reason: `مسار الملف يجب أن يكون بين 1 و ${GITHUB_MAX_PATH_CHARS} حرفاً`,
    };
  }
  if (
    filePath.startsWith("/") ||
    filePath.endsWith("/") ||
    filePath.includes("//") ||
    filePath.includes("\\") ||
    hasControlChars(filePath)
  ) {
    return { ok: false, reason: "مسار الملف غير صالح (شرطة مائلة أو أحرف تحكم غير مسموحة)" };
  }
  const rawSegments = filePath.split("/");
  if (
    rawSegments.some(
      (s) => !s || s === ".." || s.toLowerCase() === ".git",
    )
  ) {
    return { ok: false, reason: "مسار الملف يحتوي على مقطع محظور (.. أو .git)" };
  }
  if (filePath === ".") {
    return { ok: false, reason: "مسار الملف يحتوي على مقطع محظور (.)" };
  }
  let normalized = path.posix.normalize(filePath);
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    return { ok: false, reason: "مسار الملف غير صالح بعد التطبيع" };
  }
  const segments = normalized.split("/");
  if (segments.some((s) => !s || s === "." || s === ".." || s.toLowerCase() === ".git")) {
    return { ok: false, reason: "مسار الملف يحتوي على مقطع محظور (. أو .. أو .git)" };
  }
  return { ok: true, value: normalized, segments };
}

export function isSensitiveGithubPath(filePath: string): boolean {
  if (typeof filePath !== "string" || filePath.trim() === "") return false;
  const checked = normalizeAndValidateRepoPath(filePath);
  if (!checked.ok) {
    if (checked.errorCode === "sensitive_path") return true;
    const stripped = filePath
      .replaceAll("\\", "/")
      .split("/")
      .filter((s) => s && s !== "." && s !== "..")
      .join("/");
    return isSensitiveNormalizedPath(stripped);
  }
  return isSensitiveNormalizedPath(checked.normalizedPath);
}

export function isProtectedBranchName(
  branch: string,
  dynamicDefaultBranch?: string,
): boolean {
  const lower = branch.toLowerCase();
  if (STATIC_PROTECTED_BRANCHES.has(lower)) return true;
  if (dynamicDefaultBranch && lower === dynamicDefaultBranch.toLowerCase()) return true;
  return false;
}

export function encodeGithubPathSegments(pathOrBranch: string): string {
  return pathOrBranch.split("/").map(encodeURIComponent).join("/");
}

export type AllowlistParseResult =
  | { configured: false; valid: true; repos: Set<string>; label: "not configured" }
  | { configured: true; valid: true; repos: Set<string>; label: "configured" }
  | { configured: true; valid: false; repos: Set<string>; label: "misconfigured"; error: string };

export function parseGithubWriteAllowlist(raw: string | undefined): AllowlistParseResult {
  if (raw === undefined || raw.trim() === "") {
    return { configured: false, valid: true, repos: new Set(), label: "not configured" };
  }
  const entries = raw.split(",");
  const repos = new Set<string>();
  for (const entry of entries) {
    const trimmed = entry.trim();
    if (!trimmed) {
      return {
        configured: true,
        valid: false,
        repos: new Set(),
        label: "misconfigured",
        error: "قائمة NABD_GITHUB_WRITE_ALLOWLIST تحتوي على عنصر فارغ",
      };
    }
    const parts = trimmed.split("/");
    if (parts.length !== 2) {
      return {
        configured: true,
        valid: false,
        repos: new Set(),
        label: "misconfigured",
        error: "قائمة NABD_GITHUB_WRITE_ALLOWLIST غير صالحة: يجب أن يكون كل عنصر بصيغة owner/repo",
      };
    }
    const [owner, repo] = parts as [string, string];
    if (!isValidGithubWriteOwner(owner) || !isValidGithubRepo(repo)) {
      return {
        configured: true,
        valid: false,
        repos: new Set(),
        label: "misconfigured",
        error: "قائمة NABD_GITHUB_WRITE_ALLOWLIST تحتوي على اسم مستودع غير صالح",
      };
    }
    repos.add(`${owner}/${repo}`.toLowerCase());
  }
  return { configured: true, valid: true, repos, label: "configured" };
}

export function containsGithubSecret(
  fields: readonly (string | undefined)[],
  env: NodeJS.ProcessEnv,
): boolean {
  for (const field of fields) {
    if (typeof field !== "string" || field.length === 0) continue;
    if (!scanTextForSecrets(field, env).ok) return true;
  }
  return false;
}

// ─── Strict Discriminated-Union Input Schema ─────────────────────────────────

const ReadOwnerSchema = z
  .string()
  .refine(isValidGithubReadOwner, "اسم مالك المستودع غير صالح");
const WriteOwnerSchema = z
  .string()
  .refine(isValidGithubWriteOwner, "اسم مالك المستودع غير صالح للكتابة");
const RepoSchema = z.string().refine(isValidGithubRepo, "اسم المستودع غير صالح");
const BranchSchema = z
  .string()
  .refine((v) => validateGithubBranchName(v).ok, "اسم الفرع غير صالح");
const WritePathSchema = z
  .string()
  .refine((v) => validateGithubFilePath(v).ok, "مسار الملف غير صالح");
const Utf8NoNulSchema = z
  .string()
  .refine((v) => !v.includes("\0"), "النص يحتوي على بايت NUL غير مسموح");
const CommitMessageSchema = z
  .string()
  .refine(
    (v) =>
      !hasControlChars(v, true) &&
      v.trim().length >= GITHUB_MIN_COMMIT_MESSAGE_CHARS &&
      v.length <= GITHUB_MAX_COMMIT_MESSAGE_CHARS,
    `رسالة الاعتماد يجب أن تكون بين 1 و ${GITHUB_MAX_COMMIT_MESSAGE_CHARS} حرفاً دون أحرف تحكم`,
  );
const GitShaSchema = z
  .string()
  .refine((v) => GIT_SHA_RE.test(v), "قيمة sha غير صالحة");
const PrTitleSchema = z
  .string()
  .refine(
    (v) =>
      !hasControlChars(v) &&
      v.trim().length >= 1 &&
      v.length <= GITHUB_MAX_PR_TITLE_CHARS,
    `عنوان طلب السحب يجب أن يكون بين 1 و ${GITHUB_MAX_PR_TITLE_CHARS} حرفاً`,
  );

const RepoInfoSchema = z
  .object({
    action: z.literal("repo_info"),
    owner: ReadOwnerSchema,
    repo: RepoSchema,
  })
  .strict();

const ListIssuesSchema = z
  .object({
    action: z.literal("list_issues"),
    owner: ReadOwnerSchema,
    repo: RepoSchema,
  })
  .strict();

const ReadFileSchema = z
  .object({
    action: z.literal("read_file"),
    owner: ReadOwnerSchema,
    repo: RepoSchema,
    path: z.string().trim().min(1).max(240).optional(),
  })
  .strict();

const CreateBranchSchema = z
  .object({
    action: z.literal("create_branch"),
    owner: WriteOwnerSchema,
    repo: RepoSchema,
    branch: BranchSchema,
    fromBranch: BranchSchema.optional(),
  })
  .strict();

const UpsertFileSchema = z
  .object({
    action: z.literal("upsert_file"),
    owner: WriteOwnerSchema,
    repo: RepoSchema,
    branch: BranchSchema,
    path: WritePathSchema,
    content: Utf8NoNulSchema,
    message: CommitMessageSchema,
    sha: GitShaSchema.optional(),
  })
  .strict();

const CreatePullRequestSchema = z
  .object({
    action: z.literal("create_pull_request"),
    owner: WriteOwnerSchema,
    repo: RepoSchema,
    title: PrTitleSchema,
    head: BranchSchema,
    base: BranchSchema.optional(),
    body: Utf8NoNulSchema.optional(),
    draft: z.boolean().optional().default(true),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.base !== undefined && val.head === val.base) {
      ctx.addIssue({
        code: "custom",
        path: ["head"],
        message: "يجب أن يختلف الفرع head عن الفرع base",
      });
    }
  });

export const GitHubInputSchema = z.discriminatedUnion("action", [
  RepoInfoSchema,
  ListIssuesSchema,
  ReadFileSchema,
  CreateBranchSchema,
  UpsertFileSchema,
  CreatePullRequestSchema,
]);

export type GitHubInput = z.infer<typeof GitHubInputSchema>;
export type GitHubWriteInput =
  | z.infer<typeof CreateBranchSchema>
  | z.infer<typeof UpsertFileSchema>
  | z.infer<typeof CreatePullRequestSchema>;

// ─── Pre-Approval & Execution Static Checks ──────────────────────────────────

export interface GithubWriteCheckFailure {
  ok: false;
  errorCode: GithubErrorCode;
  summary: string;
  error: string;
  retryable: false;
}

function writeFail(
  errorCode: GithubErrorCode,
  summary: string,
  error: string,
  env?: NodeJS.ProcessEnv,
): GithubWriteCheckFailure {
  return {
    ok: false,
    errorCode,
    summary: sanitizeErrorText(summary, 280, env),
    error: sanitizeErrorText(error, GITHUB_RAW_ERROR_MAX_CHARS, env),
    retryable: false,
  };
}

export function isProductionEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.NODE_ENV === "production" ||
    env.VERCEL === "1" ||
    env.VERCEL_ENV === "production"
  );
}

export function checkGithubWriteAllowlistForRepo(
  owner: string,
  repo: string,
  env: NodeJS.ProcessEnv,
): GithubWriteCheckFailure | null {
  const allowlist = parseGithubWriteAllowlist(env.NABD_GITHUB_WRITE_ALLOWLIST);
  if (!allowlist.valid) {
    return writeFail(
      "write_allowlist_misconfigured",
      "إعداد قائمة السماح لـ GitHub غير صالح",
      allowlist.error,
      env,
    );
  }
  if (!allowlist.configured && isProductionEnvironment(env)) {
    return writeFail(
      "write_allowlist_misconfigured",
      "قائمة السماح للكتابة على GitHub غير مضبوطة في بيئة الإنتاج",
      "في بيئة الإنتاج، يجب ضبط NABD_GITHUB_WRITE_ALLOWLIST بقائمة المستودعات المصرّح بها (owner/repo)؛ الكتابة معطّلة تلقائياً (fail-closed).",
      env,
    );
  }
  if (allowlist.configured && !allowlist.repos.has(`${owner}/${repo}`.toLowerCase())) {
    return writeFail(
      "repo_not_allowed",
      "المستودع غير مدرج في قائمة السماح للكتابة",
      `المستودع ${owner}/${repo} غير مسموح به في NABD_GITHUB_WRITE_ALLOWLIST.`,
      env,
    );
  }
  return null;
}

export function protectedBranchError(
  branch: string,
  env?: NodeJS.ProcessEnv,
): GithubWriteCheckFailure {
  return writeFail(
    "protected_branch",
    `الفرع "${branch}" محمي ولا يُسمح بالكتابة إليه مباشرة`,
    `الكتابة المباشرة أو إنشاء فرع باسم محمي (${branch}) ممنوعة. أنشئ فرع ميزة أولاً عبر create_branch، ثم نفّذ upsert_file عليه، ثم افتح طلب سحب عبر create_pull_request.`,
    env,
  );
}

/**
 * Validate a parsed GitHub write call before approval and again before execution.
 * Follows the strict order: production allowlist -> token present -> allowlist -> protected branch -> single secret & path gate.
 */
export function validateGithubWritePreExecution(
  args: GitHubInput,
  env: NodeJS.ProcessEnv,
): GithubWriteCheckFailure | null {
  if (!isGithubWriteAction(args)) return null;
  const writeArgs = args as GitHubWriteInput;

  // Fail closed in production before approval/network if allowlist is missing or malformed.
  const prodAllowErr = isProductionEnvironment(env)
    ? checkGithubWriteAllowlistForRepo(writeArgs.owner, writeArgs.repo, env)
    : null;
  if (prodAllowErr) return prodAllowErr;

  const token = env.GITHUB_TOKEN?.trim();
  if (!token) {
    return writeFail(
      "github_token_missing",
      "رمز GitHub مفقود لتنفيذ الكتابة",
      "عمليات الكتابة على GitHub تتطلب ضبط GITHUB_TOKEN على الخادم.",
      env,
    );
  }

  const allowErr = checkGithubWriteAllowlistForRepo(writeArgs.owner, writeArgs.repo, env);
  if (allowErr) return allowErr;

  if (writeArgs.action === "create_branch" || writeArgs.action === "upsert_file") {
    if (isProtectedBranchName(writeArgs.branch)) {
      return protectedBranchError(writeArgs.branch, env);
    }
  } else if (writeArgs.action === "create_pull_request") {
    if (isProtectedBranchName(writeArgs.head)) {
      return protectedBranchError(writeArgs.head, env);
    }
  }

  const gated = prepareGithubWritePayload(writeArgs, env);
  if (!gated.ok) {
    return writeFail(
      gated.failure.errorCode,
      gated.failure.summary,
      gated.failure.error,
      env,
    );
  }

  return null;
}

// ─── Control & Bidi Neutralization + Approval Preview Builder ────────────────

function formatVisibleEscape(codePoint: number): string {
  if (codePoint === 0x09) return "\\t";
  if (codePoint === 0x0a) return "\\n";
  if (codePoint === 0x0d) return "\\r";
  if (codePoint <= 0xff) {
    return `\\x${codePoint.toString(16).padStart(2, "0")}`;
  }
  return `\\u${codePoint.toString(16).padStart(4, "0")}`;
}

function isSpoofingOrControlCodePoint(cp: number, preserveNewlines: boolean): boolean {
  if (cp === 0x0a && preserveNewlines) return false;
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return true;
  if (
    cp === 0x061c ||
    (cp >= 0x200b && cp <= 0x200f) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069) ||
    cp === 0xfeff
  ) {
    return true;
  }
  return false;
}

/**
 * Replace control characters, zero-width stealth marks, and Unicode bidi overrides/isolates
 * with visible backslash escapes so approval previews cannot visually spoof reviewers.
 */
export function neutralizeControlAndBidiChars(
  text: string,
  options?: { preserveNewlines?: boolean },
): string {
  const preserveNewlines = options?.preserveNewlines === true;
  let out = "";
  const chars = [...text];
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    if (preserveNewlines && ch === "\r" && chars[i + 1] === "\n") {
      out += "\r\n";
      i += 1;
      continue;
    }
    const cp = ch.codePointAt(0)!;
    if (isSpoofingOrControlCodePoint(cp, preserveNewlines)) {
      out += formatVisibleEscape(cp);
    } else {
      out += ch;
    }
  }
  return out;
}

function scrubAndNeutralizeSingleLine(text: string, env: NodeJS.ProcessEnv, maxChars = 400): string {
  const redacted = redactSecretsInText(text, env);
  const neutralized = neutralizeControlAndBidiChars(redacted, { preserveNewlines: false });
  return neutralized.length > maxChars ? `${neutralized.slice(0, maxChars)}…` : neutralized;
}

function neutralizeDisplaySingleLine(text: string, maxChars = 400): string {
  const neutralized = neutralizeControlAndBidiChars(text, { preserveNewlines: false });
  return neutralized.length > maxChars ? `${neutralized.slice(0, maxChars)}…` : neutralized;
}

function buildBoundedMultilinePreviewFromFrozen(
  raw: string,
  maxBytes: number,
  maxLines?: number,
): { text: string; truncated: boolean } {
  let linesTruncated = false;
  let working = raw;
  if (maxLines !== undefined) {
    const lines = raw.split(/\r?\n/);
    if (lines.length > maxLines) {
      working = lines.slice(0, maxLines).join("\n");
      linesTruncated = true;
    }
  }
  const neutralized = neutralizeControlAndBidiChars(working, { preserveNewlines: true });
  const byteTrim = truncateUtf8Safe(neutralized, neutralized.length, maxBytes);
  return {
    text: byteTrim.text,
    truncated: linesTruncated || byteTrim.truncated,
  };
}

export interface GithubApprovalDisplay {
  command: string;
  reason: string;
  validatedArgs: Record<string, unknown>;
  preview: Record<string, unknown>;
}

function safeArgsFromFrozenPayload(payload: FrozenGithubWritePayload): Record<string, unknown> {
  const src = payload.previewSource;
  if (src.action === "create_branch") {
    return {
      action: src.action,
      owner: neutralizeDisplaySingleLine(src.owner, 60),
      repo: neutralizeDisplaySingleLine(src.repo, 120),
      branch: neutralizeDisplaySingleLine(src.branch ?? "", 220),
      ...(src.fromBranch
        ? { fromBranch: neutralizeDisplaySingleLine(src.fromBranch, 220) }
        : {}),
    };
  }
  if (src.action === "upsert_file") {
    return {
      action: src.action,
      owner: neutralizeDisplaySingleLine(src.owner, 60),
      repo: neutralizeDisplaySingleLine(src.repo, 120),
      branch: neutralizeDisplaySingleLine(src.branch ?? "", 220),
      path: neutralizeDisplaySingleLine(src.path ?? "", 320),
      message: neutralizeDisplaySingleLine(src.message ?? "", 260),
      ...(src.sha ? { sha: neutralizeDisplaySingleLine(src.sha, 128) } : {}),
      contentBytes: src.contentBytes ?? 0,
      contentSha256: src.contentSha256 ?? "",
      payloadSha256: payload.payloadSha256,
    };
  }
  return {
    action: src.action,
    owner: neutralizeDisplaySingleLine(src.owner, 60),
    repo: neutralizeDisplaySingleLine(src.repo, 120),
    title: neutralizeDisplaySingleLine(src.title ?? "", 280),
    head: neutralizeDisplaySingleLine(src.head ?? "", 220),
    ...(src.base ? { base: neutralizeDisplaySingleLine(src.base, 220) } : {}),
    draft: src.draft,
    ...(src.bodyUtf8 !== undefined
      ? {
          bodyBytes: src.bodyBytes ?? utf8ByteLength(src.bodyUtf8),
          bodyPreview: buildBoundedMultilinePreviewFromFrozen(src.bodyUtf8, 256).text,
        }
      : {}),
    payloadSha256: payload.payloadSha256,
  };
}

export function sanitizeGithubArgsForEvents(
  args: GitHubInput,
  env: NodeJS.ProcessEnv,
): Record<string, unknown> {
  if (!isGithubWriteAction(args)) {
    return Object.fromEntries(
      Object.entries(args).map(([k, v]) => [
        k,
        typeof v === "string" ? scrubAndNeutralizeSingleLine(v, env, 300) : v,
      ]),
    );
  }
  const gated = prepareGithubWritePayload(args as GitHubWriteInput, env);
  if (!gated.ok) {
    throw new SecretGateBlockedError(
      gated.failure.errorCode,
      gated.failure.rule,
      gated.failure.summary,
    );
  }
  return safeArgsFromFrozenPayload(gated.payload);
}

/**
 * Render the approval display & preview strictly from an already-gated
 * `FrozenGithubWritePayload` (which shares its exact `serializedBody` with HTTP execution).
 */
export function renderGithubWritePreview(
  payload: FrozenGithubWritePayload,
  env: NodeJS.ProcessEnv,
  baseReason: string,
): GithubApprovalDisplay {
  const src = payload.previewSource;
  const allowlist = parseGithubWriteAllowlist(env.NABD_GITHUB_WRITE_ALLOWLIST);
  const allowlistState = !allowlist.configured
    ? "not configured"
    : allowlist.valid
      ? "configured (matched)"
      : "misconfigured";

  const safeOwner = neutralizeDisplaySingleLine(src.owner, 60);
  const safeRepoName = neutralizeDisplaySingleLine(src.repo, 120);
  const safeRepo = `${safeOwner}/${safeRepoName}`;
  const safeArgs = safeArgsFromFrozenPayload(payload);
  const safeReason = scrubAndNeutralizeSingleLine(
    `${baseReason} (allowlist: ${allowlistState})`,
    env,
    280,
  );

  let preview: Record<string, unknown>;
  let commandSummary: string;

  if (src.action === "create_branch") {
    const branch = neutralizeDisplaySingleLine(src.branch ?? "", 220);
    const fromBranch = src.fromBranch
      ? neutralizeDisplaySingleLine(src.fromBranch, 220)
      : "(default branch)";
    preview = {
      action: "create_branch",
      repo: safeRepo,
      branch,
      fromBranch,
      payloadSha256: payload.payloadSha256,
      allowlist: allowlistState,
    };
    commandSummary = `github.create_branch(${safeRepo}: ${branch} <- ${fromBranch})`;
  } else if (src.action === "upsert_file") {
    const branch = neutralizeDisplaySingleLine(src.branch ?? "", 220);
    const filePath = neutralizeDisplaySingleLine(src.path ?? "", 320);
    const message = neutralizeDisplaySingleLine(src.message ?? "", 260);
    const contentBytes = src.contentBytes ?? 0;
    const contentSha256 = src.contentSha256 ?? "";
    const contentPrev = buildBoundedMultilinePreviewFromFrozen(
      src.contentUtf8 ?? "",
      GITHUB_APPROVAL_CONTENT_PREVIEW_MAX_BYTES,
      GITHUB_APPROVAL_CONTENT_PREVIEW_MAX_LINES,
    );
    const mode = src.sha ? "update" : "create";
    preview = {
      action: "upsert_file",
      repo: safeRepo,
      branch,
      path: filePath,
      mode,
      ...(src.sha ? { sha: neutralizeDisplaySingleLine(src.sha, 128) } : {}),
      message,
      contentBytes,
      contentSha256,
      payloadSha256: payload.payloadSha256,
      contentPreview: contentPrev.text,
      truncated: contentPrev.truncated,
      allowlist: allowlistState,
    };
    commandSummary = `github.upsert_file(${safeRepo}@${branch} ${mode} ${filePath}, ${contentBytes}B)`;
  } else {
    const title = neutralizeDisplaySingleLine(src.title ?? "", 280);
    const head = neutralizeDisplaySingleLine(src.head ?? "", 220);
    const base = src.base ? neutralizeDisplaySingleLine(src.base, 220) : "(default branch)";
    const bodyPrev =
      src.bodyUtf8 !== undefined
        ? buildBoundedMultilinePreviewFromFrozen(src.bodyUtf8, GITHUB_APPROVAL_BODY_PREVIEW_MAX_BYTES)
        : null;
    preview = {
      action: "create_pull_request",
      repo: safeRepo,
      title,
      head,
      base,
      headToBase: `${head} -> ${base}`,
      draft: src.draft,
      payloadSha256: payload.payloadSha256,
      ...(bodyPrev ? { bodyPreview: bodyPrev.text, bodyTruncated: bodyPrev.truncated } : {}),
      allowlist: allowlistState,
    };
    commandSummary = `github.create_pull_request(${safeRepo}: ${head} -> ${base}, draft=${String(src.draft)})`;
  }

  return {
    command: neutralizeDisplaySingleLine(commandSummary, 240),
    reason: safeReason,
    validatedArgs: safeArgs,
    preview,
  };
}

export function buildGithubApprovalDisplay(
  args: GitHubInput,
  env: NodeJS.ProcessEnv,
  baseReason: string,
): GithubApprovalDisplay | null {
  if (!isGithubWriteAction(args)) return null;
  const writeArgs = args as GitHubWriteInput;
  if (isProductionEnvironment(env)) {
    const allowErr = checkGithubWriteAllowlistForRepo(writeArgs.owner, writeArgs.repo, env);
    if (allowErr) {
      throw new SecretGateBlockedError("invalid_args", allowErr.errorCode, allowErr.summary);
    }
  }
  const gated = prepareGithubWritePayload(writeArgs, env);
  if (!gated.ok) {
    throw new SecretGateBlockedError(
      gated.failure.errorCode,
      gated.failure.rule,
      gated.failure.summary,
    );
  }
  return renderGithubWritePreview(gated.payload, env, baseReason);
}

export { finalizeGithubWriteRequestBody, prepareGithubWritePayload };

/**
 * Enforce `GITHUB_APPROVAL_PAYLOAD_MAX_BYTES` (8 KiB) on the approval payload
 * (excluding the opaque `approvalToken`) by shrinking preview fields first.
 */
export function enforceApprovalPayloadBound<
  T extends {
    command: string;
    reason: string;
    validatedArgs?: Record<string, unknown>;
    preview?: Record<string, unknown>;
    approvalToken?: string;
  },
>(payload: T, maxBytes = GITHUB_APPROVAL_PAYLOAD_MAX_BYTES): T {
  const measureWithoutToken = (candidate: T): number => {
    const copy = { ...candidate };
    delete copy.approvalToken;
    return utf8ByteLength(JSON.stringify(copy));
  };

  if (measureWithoutToken(payload) <= maxBytes) {
    return payload;
  }

  const out: T = {
    ...payload,
    ...(payload.preview ? { preview: { ...payload.preview } } : {}),
    ...(payload.validatedArgs ? { validatedArgs: { ...payload.validatedArgs } } : {}),
  };

  const shrinkStringField = (obj: Record<string, unknown> | undefined, key: string, targetBytes: number) => {
    if (!obj || typeof obj[key] !== "string") return false;
    const trimmed = truncateUtf8Safe(obj[key] as string, (obj[key] as string).length, targetBytes);
    if (trimmed.text !== obj[key]) {
      obj[key] = trimmed.text;
      return true;
    }
    return false;
  };

  for (const cap of [1024, 512, 256, 128, 0]) {
    if (measureWithoutToken(out) <= maxBytes) break;
    if (shrinkStringField(out.preview, "contentPreview", cap) && out.preview) {
      out.preview.truncated = true;
    }
    if (shrinkStringField(out.preview, "bodyPreview", cap) && out.preview) {
      out.preview.bodyTruncated = true;
    }
    if (shrinkStringField(out.validatedArgs, "bodyPreview", cap)) {
      /* bounded */
    }
    if (shrinkStringField(out.preview, "message", Math.max(64, cap))) {
      /* bounded */
    }
    if (shrinkStringField(out.preview, "title", Math.max(64, cap))) {
      /* bounded */
    }
  }

  if (measureWithoutToken(out) > maxBytes && out.validatedArgs) {
    const minimal: Record<string, unknown> = {};
    for (const k of ["action", "owner", "repo", "branch", "path", "head", "base", "draft"]) {
      if (out.validatedArgs[k] !== undefined) minimal[k] = out.validatedArgs[k];
    }
    out.validatedArgs = minimal;
  }

  return out;
}

// ─── GitHub REST API Error Classification ────────────────────────────────────

export function classifyGithubApiFailure(input: {
  action: GithubWriteAction;
  hasSha?: boolean;
  status: number;
  headers: Headers;
  rawBodyText: string;
  env: NodeJS.ProcessEnv;
}): GithubWriteCheckFailure {
  const { action, hasSha, status, headers, rawBodyText, env } = input;
  // Bound raw error inspection before redaction and cap output to <= 500 chars.
  const clippedRaw = rawBodyText.slice(0, 2048);
  const safeBodyMsg = sanitizeErrorText(clippedRaw, GITHUB_RAW_ERROR_MAX_CHARS, env);
  const lowerBody = rawBodyText.toLowerCase();

  const hasRateLimitHeaders =
    Boolean(headers.get("retry-after")) ||
    headers.get("x-ratelimit-remaining") === "0";

  if (status === 401) {
    return writeFail("auth_failed", "فشل توثيق GitHub (401)", safeBodyMsg || "HTTP 401 Unauthorized", env);
  }

  if (status === 429 || (status === 403 && (hasRateLimitHeaders || /rate\s*limit/i.test(lowerBody)))) {
    return writeFail(
      "rate_limited",
      `تم تقييد الطلبات من GitHub (HTTP ${status})`,
      safeBodyMsg || `HTTP ${status} rate limited`,
      env,
    );
  }

  if (status === 403) {
    return writeFail("forbidden", "رفضت GitHub الصلاحية (403)", safeBodyMsg || "HTTP 403 Forbidden", env);
  }

  if (status === 404) {
    return writeFail(
      "not_found_or_no_access",
      "المورد غير موجود أو لا توجد صلاحية وصول (404)",
      safeBodyMsg || "HTTP 404 Not Found",
      env,
    );
  }

  if (status === 409 || status === 422) {
    if (action === "upsert_file") {
      if (!hasSha && lowerBody.includes("sha")) {
        return writeFail(
          "file_exists_sha_required",
          "الملف موجود مسبقاً ويتطلب sha للتحديث",
          "الملف موجود مسبقاً على هذا الفرع ولم تُمرَّر sha. اقرأ الملف عبر read_file للحصول على blob sha ثم أعد الاستدعاء مع sha تحت موافقة جديدة.",
          env,
        );
      }
      if (hasSha && (status === 409 || (status === 422 && lowerBody.includes("sha")))) {
        return writeFail(
          "sha_conflict",
          "تعارض في نسخة الملف (sha_conflict)",
          safeBodyMsg
            ? `تعارض sha مع النسخة الحالية على الفرع: ${safeBodyMsg}`
            : "تعارض sha: تم تعديل الملف منذ آخر قراءة. أعد القراءة عبر read_file للحصول على sha الأحدث.",
          env,
        );
      }
    }

    if (action === "create_branch" && status === 422 && lowerBody.includes("exists")) {
      return writeFail(
        "branch_exists",
        "الفرع موجود مسبقاً",
        safeBodyMsg || "الفرع المطلوب موجود مسبقاً (Reference already exists).",
        env,
      );
    }

    if (action === "create_pull_request" && status === 422) {
      if (lowerBody.includes("already exists")) {
        return writeFail(
          "pull_request_exists",
          "يوجد طلب سحب مفتوح مسبقاً لهذا الفرع",
          safeBodyMsg || "A pull request already exists for this branch.",
          env,
        );
      }
      if (lowerBody.includes("draft")) {
        return writeFail(
          "draft_unsupported",
          "مسودة طلب السحب (draft) غير مدعومة لهذا المستودع",
          "رفضت GitHub إنشاء PR كمسودة (draft: true). لم تُعد المحاولة تلقائياً؛ يمكن إعادة الاستدعاء بـ draft: false تحت موافقة جديدة إذا رغب المستخدم.",
          env,
        );
      }
    }

    if (status === 422) {
      return writeFail(
        "validation_failed",
        "رفضت GitHub بيانات الطلب (422)",
        safeBodyMsg || "HTTP 422 Unprocessable Entity",
        env,
      );
    }
  }

  if (status >= 500 && status <= 599) {
    return writeFail(
      "write_outcome_unknown",
      `خطأ خادمي من GitHub (HTTP ${status}) — النتيجة غير مؤكدة`,
      "تعذّر تأكيد نتيجة عملية الكتابة بسبب خطأ خادمي (5xx). تحقّق عبر أدوات القراءة قبل أي إعادة محاولة.",
      env,
    );
  }

  if (status === 400) {
    return writeFail(
      "validation_failed",
      "رفضت GitHub صيغة الطلب (400)",
      safeBodyMsg || "HTTP 400 Bad Request",
      env,
    );
  }

  return writeFail(
    "write_outcome_unknown",
    `استجابة غير متوقعة من GitHub (HTTP ${status})`,
    safeBodyMsg || `HTTP ${status}`,
    env,
  );
}
