import { spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { redactSecretsInText, sanitizeErrorText, type RateLimiter } from "../chat.server.ts";
import { truncateUtf8Safe, utf8ByteLength } from "../context.ts";
import {
  checkEndpointRateLimit,
  defaultOperationRateLimiter,
  type OperationRateLimiter,
} from "../ratelimit.server.ts";
import { isProductionEnvironment, neutralizeControlAndBidiChars } from "./github-write.server.ts";
import {
  WORKSPACE_FORBIDDEN_SEGMENT_RE,
  isSensitiveNormalizedPath,
  scanTextForSecrets,
  validateWorkspaceDirectoryPath,
} from "./secret-gate.server.ts";

export const TERMINAL_DEFAULT_TIMEOUT_MS = 10_000;
export const TERMINAL_MAX_TIMEOUT_MS = 15_000;
export const TERMINAL_MIN_TIMEOUT_MS = 200;
export const TERMINAL_MAX_OUTPUT_BYTES = 16 * 1024;
export const TERMINAL_MAX_ARGS = 24;
export const TERMINAL_MAX_ARG_CHARS = 512;
const TERMINAL_KILL_GRACE_MS = 250;

export const TERMINAL_ENV_ALLOWLIST = ["PATH", "LANG", "LC_ALL", "TZ"] as const;

const TERMINAL_COMMAND_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const FORBIDDEN_SHELL_BINARIES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ash",
  "ksh",
  "csh",
  "tcsh",
  "fish",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
]);

export const TerminalInputSchema = z
  .object({
    command: z.string().trim().min(1).max(64),
    args: z.array(z.string().max(TERMINAL_MAX_ARG_CHARS)).max(TERMINAL_MAX_ARGS).optional().default([]),
    cwd: z.string().trim().min(1).max(256).optional(),
    timeoutMs: z.number().int().min(TERMINAL_MIN_TIMEOUT_MS).max(TERMINAL_MAX_TIMEOUT_MS).optional(),
  })
  .strict();

export type TerminalInput = z.infer<typeof TerminalInputSchema>;

export interface TerminalValidationFailure {
  ok: false;
  errorCode:
    | "terminal_disabled"
    | "terminal_disabled_serverless"
    | "command_not_allowed"
    | "shell_injection_blocked"
    | "sensitive_path"
    | "symlink_blocked"
    | "secret_in_content"
    | "invalid_args";
  summary: string;
  error: string;
  retryable: false;
}

export interface TerminalRuntimeConfig {
  enabled: boolean;
  serverlessBlocked: boolean;
  commands: Set<string>;
  reason?: string;
}

/**
 * Detect Vercel / AWS Lambda / Netlify / Cloudflare serverless runtimes where
 * spawning local terminal commands is unconditionally prohibited (fail-closed).
 */
export function isServerlessRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  const vercel = env.VERCEL?.trim().toLowerCase();
  if (vercel === "1" || vercel === "true") return true;
  if (env.VERCEL_ENV?.trim()) return true;
  if (env.VERCEL_URL?.trim()) return true;
  if (env.VERCEL_REGION?.trim()) return true;
  if (env.AWS_LAMBDA_FUNCTION_NAME?.trim()) return true;
  if (env.AWS_EXECUTION_ENV?.trim()) return true;
  if (env.NETLIFY?.trim()) return true;
  if (env.CF_PAGES?.trim()) return true;
  return false;
}

export function parseTerminalAllowlist(raw: string | undefined): {
  configured: boolean;
  valid: boolean;
  commands: Set<string>;
  error?: string;
} {
  if (raw === undefined || raw.trim() === "") {
    return { configured: false, valid: true, commands: new Set() };
  }

  const parts = raw.split(",");
  const commands = new Set<string>();
  for (const part of parts) {
    const cmd = part.trim();
    if (!cmd) {
      return {
        configured: true,
        valid: false,
        commands: new Set(),
        error: "قائمة NABD_TERMINAL_ALLOWLIST تحتوي على عنصر فارغ",
      };
    }
    if (
      cmd === "*" ||
      cmd.includes("/") ||
      cmd.includes("\\") ||
      cmd.includes("..") ||
      cmd.endsWith(".") ||
      !TERMINAL_COMMAND_NAME_RE.test(cmd) ||
      FORBIDDEN_SHELL_BINARIES.has(cmd.toLowerCase())
    ) {
      return {
        configured: true,
        valid: false,
        commands: new Set(),
        error: `الأمر "${cmd}" غير مسموح في NABD_TERMINAL_ALLOWLIST`,
      };
    }
    commands.add(cmd);
  }
  return { configured: true, valid: true, commands };
}

/**
 * Resolve fail-closed terminal availability:
 * - Always disabled on serverless runtimes (`VERCEL=1`, etc.)
 * - Disabled unless `NABD_TERMINAL_ENABLED === "true"` AND `NABD_TERMINAL_ALLOWLIST` is valid & non-empty.
 */
export function resolveTerminalConfig(env: NodeJS.ProcessEnv = process.env): TerminalRuntimeConfig {
  if (isServerlessRuntime(env)) {
    return {
      enabled: false,
      serverlessBlocked: true,
      commands: new Set(),
      reason: "أداة الطرفية محظورة نهائياً في بيئة Serverless/Vercel (fail-closed).",
    };
  }
  if (env.NABD_TERMINAL_ENABLED?.trim() !== "true") {
    return {
      enabled: false,
      serverlessBlocked: false,
      commands: new Set(),
      reason: "أداة الطرفية معطّلة افتراضياً (يتطلب تفعيل NABD_TERMINAL_ENABLED=true).",
    };
  }
  const allowlist = parseTerminalAllowlist(env.NABD_TERMINAL_ALLOWLIST);
  if (!allowlist.configured || !allowlist.valid || allowlist.commands.size === 0) {
    return {
      enabled: false,
      serverlessBlocked: false,
      commands: new Set(),
      reason:
        allowlist.error ??
        "أداة الطرفية معطّلة لأن NABD_TERMINAL_ALLOWLIST غير مضبوطة أو فارغة (fail-closed).",
    };
  }
  return {
    enabled: true,
    serverlessBlocked: false,
    commands: allowlist.commands,
  };
}

/**
 * Construct a minimal child environment containing ONLY safe localization/PATH
 * variables, guaranteeing that server secrets (`DATABASE_URL`, `OPENAI_API_KEY`,
 * `FIRECRAWL_API_KEY`, `UPSTASH_*`, etc.) are never exposed to subprocesses.
 */
export function buildSanitizedTerminalEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const key of TERMINAL_ENV_ALLOWLIST) {
    const val = sourceEnv[key];
    if (typeof val === "string" && val.length > 0 && !val.includes("\0")) {
      clean[key] = val;
    }
  }
  if (!clean.PATH) {
    clean.PATH = "/usr/local/bin:/usr/bin:/bin";
  }
  if (!clean.LANG) {
    clean.LANG = "C.UTF-8";
  }
  if (!clean.TZ) {
    clean.TZ = "UTC";
  }
  return clean;
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasShellInjectionSyntax(arg: string): boolean {
  return (
    arg.includes(";") ||
    arg.includes("&") ||
    arg.includes("|") ||
    arg.includes("$(") ||
    arg.includes("${") ||
    arg.includes("`") ||
    arg.includes("<") ||
    arg.includes(">")
  );
}

function isSensitiveOrUnsafeArg(arg: string): { code: "invalid_args" | "sensitive_path"; reason: string } | null {
  if (arg.includes("\\")) {
    return { code: "invalid_args", reason: "الوسائط التي تحتوي على شرطة مائلة عكسية (\\) مرفوضة" };
  }
  if (arg.startsWith("/") || arg === "~" || arg.startsWith("~/") || /^[a-zA-Z]:/.test(arg)) {
    return { code: "invalid_args", reason: "المسارات المطلقة أو مسارات المنزل (~/) مرفوضة في الطرفية" };
  }
  if (arg === ".." || /(?:^|[/:=])\.\.(?:$|\/)/.test(arg)) {
    return { code: "invalid_args", reason: "ممنوع استخدام مقطع التجاوز (..) في معاملات الطرفية" };
  }
  if (
    /(?:^|[/:=])(?:\.\/)?\.env(?:\.[a-z0-9_-]+)?$/i.test(arg) ||
    /(?:^|[/:=])\.env(?:\.|\/|$)/i.test(arg) ||
    /(?:^|[/:=])\.github\/workflows(?:$|\/)/i.test(arg) ||
    /(?:^|[/:=])\.git(?:$|\/)/i.test(arg)
  ) {
    return {
      code: "sensitive_path",
      reason: "ممنوع تمرير مسارات .env* أو .github/workflows أو .git إلى الطرفية",
    };
  }
  return null;
}

function failValidation(
  errorCode: TerminalValidationFailure["errorCode"],
  summary: string,
  error: string,
  env: NodeJS.ProcessEnv,
): TerminalValidationFailure {
  return {
    ok: false,
    errorCode,
    summary: sanitizeErrorText(summary, 280, env),
    error: sanitizeErrorText(error, 400, env),
    retryable: false,
  };
}

/**
 * Static pre-approval & pre-execution validation for terminal calls.
 */
export function validateTerminalStatic(
  input: TerminalInput,
  env: NodeJS.ProcessEnv,
): TerminalValidationFailure | null {
  const cfg = resolveTerminalConfig(env);
  if (!cfg.enabled) {
    return failValidation(
      cfg.serverlessBlocked ? "terminal_disabled_serverless" : "terminal_disabled",
      cfg.serverlessBlocked ? "الطرفية محظورة في بيئة Serverless" : "الطرفية غير مفعّلة",
      cfg.reason ?? "أداة الطرفية معطّلة",
      env,
    );
  }

  const cmd = input.command;
  if (
    !TERMINAL_COMMAND_NAME_RE.test(cmd) ||
    cmd.endsWith(".") ||
    FORBIDDEN_SHELL_BINARIES.has(cmd.toLowerCase()) ||
    !cfg.commands.has(cmd)
  ) {
    return failValidation(
      "command_not_allowed",
      `الأمر "${cmd}" غير مسموح به`,
      `الأمر "${cmd}" غير مدرج حرفياً في NABD_TERMINAL_ALLOWLIST أو محظور.`,
      env,
    );
  }

  for (const arg of input.args ?? []) {
    if (hasControlChars(arg)) {
      return failValidation(
        "invalid_args",
        "معامل طرفية يحتوي على أحرف تحكم غير مسموحة",
        "تُرفض أحرف التحكم أو أسطر الأوامر المتعددة في معاملات الطرفية.",
        env,
      );
    }
    if (hasShellInjectionSyntax(arg)) {
      return failValidation(
        "shell_injection_blocked",
        "تم حظر محاولة حقن أو ربط أوامر Shell",
        "المعاملات التي تحتوي على رموز ربط أو حقن Shell (مثل ; أو && أو | أو $(...)) مرفوضة.",
        env,
      );
    }
    const unsafe = isSensitiveOrUnsafeArg(arg);
    if (unsafe) {
      return failValidation(unsafe.code, unsafe.reason, unsafe.reason, env);
    }
  }

  if (input.cwd !== undefined) {
    const cwd = input.cwd.trim();
    if (
      !cwd ||
      hasControlChars(cwd) ||
      cwd.includes("\\") ||
      cwd.startsWith("/") ||
      cwd === "~" ||
      cwd.startsWith("~/") ||
      /^[a-zA-Z]:/.test(cwd) ||
      cwd.includes("//")
    ) {
      return failValidation(
        "invalid_args",
        "مسار العمل (cwd) غير صالح",
        "يجب أن يكون cwd مساراً نسبياً آمناً داخل مساحة العمل.",
        env,
      );
    }
    const rawSegs = cwd.split("/").filter(Boolean);
    if (rawSegs.some((s) => s === "..")) {
      return failValidation(
        "invalid_args",
        "مسار cwd يحتوي على تجاوز (..) محظور",
        "ممنوع استخدام .. في cwd.",
        env,
      );
    }
    let normalized = path.posix.normalize(cwd);
    while (normalized.startsWith("./") || normalized.startsWith("/")) {
      normalized = normalized.replace(/^(?:\.\/|\/)+/, "");
    }
    normalized = normalized.replace(/\/+$/, "");
    if (normalized && normalized !== ".") {
      const segs = normalized.split("/").filter(Boolean);
      if (
        normalized === ".." ||
        normalized.startsWith("../") ||
        isSensitiveNormalizedPath(normalized) ||
        segs.some((s) => WORKSPACE_FORBIDDEN_SEGMENT_RE.test(s))
      ) {
        return failValidation(
          "sensitive_path",
          "مسار cwd محظور أمنياً",
          "ممنوع تحديد cwd داخل .env* أو .github/workflows أو .git أو المجلدات المحظورة.",
          env,
        );
      }
    }
  }

  const secretScan = scanTextForSecrets(JSON.stringify(input), env);
  if (!secretScan.ok) {
    const ruleTag =
      secretScan.encoding === "direct" ? secretScan.rule : `${secretScan.encoding}:${secretScan.rule}`;
    return failValidation(
      "secret_in_content",
      `تم رفض أمر الطرفية لاحتوائه على سرّ محظور (${ruleTag})`,
      `رفضت بوابة الأسرار معاملات الطرفية وفق القاعدة (${ruleTag}).`,
      env,
    );
  }

  return null;
}

async function validateTerminalArgDiskPaths(
  args: readonly string[],
  rootReal: string,
  cwdReal: string,
): Promise<TerminalValidationFailure | null> {
  for (const arg of args) {
    if (!arg || arg.startsWith("-") || /\s/.test(arg)) continue;
    const candidate = path.resolve(cwdReal, arg);
    try {
      await lstat(candidate);
    } catch {
      continue;
    }

    const relFromRoot = path.relative(rootReal, candidate);
    if (!relFromRoot || relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
      return {
        ok: false,
        errorCode: "sensitive_path",
        summary: "مسار المعامل يخرج عن جذر مساحة العمل",
        error: "رُفض معامل يشير إلى مسار خارج جذر مساحة العمل.",
        retryable: false,
      };
    }

    const segments = relFromRoot.split(path.sep).filter(Boolean);
    const posixRel = segments.join("/");
    if (
      isSensitiveNormalizedPath(posixRel) ||
      segments.some((s) => WORKSPACE_FORBIDDEN_SEGMENT_RE.test(s))
    ) {
      return {
        ok: false,
        errorCode: "sensitive_path",
        summary: "المعامل يشير إلى ملف أو مجلد محظور",
        error: "ممنوع الوصول إلى .env* أو .github/workflows أو .git من الطرفية.",
        retryable: false,
      };
    }

    let current = rootReal;
    for (const seg of segments) {
      current = path.join(current, seg);
      const st = await lstat(current);
      if (st.isSymbolicLink()) {
        return {
          ok: false,
          errorCode: "symlink_blocked",
          summary: "ممنوع الوصول إلى الروابط الرمزية من الطرفية",
          error: "تم رفض المعامل لأنه يمر عبر رابط رمزي (symlink).",
          retryable: false,
        };
      }
    }

    const realTarget = await realpath(candidate);
    const realRel = path.relative(rootReal, realTarget);
    if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) {
      return {
        ok: false,
        errorCode: "symlink_blocked",
        summary: "ممنوع الخروج من مساحة العمل عبر الروابط الرمزية",
        error: "المسار الحقيقي للمعامل يخرج عن جذر مساحة العمل.",
        retryable: false,
      };
    }
  }
  return null;
}

export function buildTerminalApprovalDisplay(
  args: TerminalInput,
  env: NodeJS.ProcessEnv,
  baseReason: string,
): {
  command: string;
  reason: string;
  validatedArgs: Record<string, unknown>;
  preview: Record<string, unknown>;
} {
  const safeCmd = neutralizeControlAndBidiChars(redactSecretsInText(args.command, env), {
    preserveNewlines: false,
  }).slice(0, 64);
  const safeArgs = (args.args ?? []).map((a) =>
    neutralizeControlAndBidiChars(redactSecretsInText(a, env), { preserveNewlines: false }).slice(
      0,
      200,
    ),
  );
  const safeCwd = args.cwd
    ? neutralizeControlAndBidiChars(redactSecretsInText(args.cwd, env), {
        preserveNewlines: false,
      }).slice(0, 200)
    : ".";
  const commandSummary = `${safeCmd}${safeArgs.length > 0 ? ` ${safeArgs.join(" ")}` : ""}`.slice(
    0,
    240,
  );
  return {
    command: `terminal: ${commandSummary}`,
    reason: sanitizeErrorText(baseReason, 240, env),
    validatedArgs: {
      command: safeCmd,
      args: safeArgs,
      cwd: safeCwd,
      ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
    },
    preview: {
      action: "terminal_exec",
      command: safeCmd,
      args: safeArgs.join(" ").slice(0, 300),
      cwd: safeCwd,
      allowlist: "configured (matched)",
    },
  };
}

function isClientCancelSignal(signal: AbortSignal): boolean {
  if (!signal.aborted) return false;
  const reason = (signal as { reason?: unknown }).reason;
  if (reason instanceof Error && reason.message === "tool_timeout") return false;
  if (reason instanceof DOMException && reason.name === "TimeoutError") return false;
  return true;
}

export async function executeTerminalCommand(
  rawArgs: TerminalInput,
  ctx: {
    subjectId: string;
    signal: AbortSignal;
    env: NodeJS.ProcessEnv;
    workspaceRoot?: string;
    clientIp?: string | null;
    rateLimiter?: RateLimiter | OperationRateLimiter;
    terminalExecRateLimitChecked?: boolean;
  },
  scrubUntrustedOutput: (text: string, env: NodeJS.ProcessEnv) => string,
): Promise<{
  ok: boolean;
  summary: string;
  data?: unknown;
  error?: string;
  errorCode?: string;
  retryable?: boolean;
  retryAfterMs?: number;
}> {
  if (ctx.signal.aborted) {
    if (isClientCancelSignal(ctx.signal)) {
      throw new DOMException("Aborted", "AbortError");
    }
    return {
      ok: false,
      errorCode: "timed_out",
      summary: "انتهت مهلة تنفيذ أمر الطرفية قبل بدئه",
      error: "Timed out before terminal execution",
      retryable: false,
    };
  }

  const staticErr = validateTerminalStatic(rawArgs, ctx.env);
  if (staticErr) return staticErr;

  const workspaceRoot = ctx.workspaceRoot ?? process.cwd();
  const cwdCheck = await validateWorkspaceDirectoryPath(rawArgs.cwd, workspaceRoot);
  if (!cwdCheck.ok) {
    return {
      ok: false,
      errorCode: cwdCheck.errorCode,
      summary: sanitizeErrorText(cwdCheck.error, 280, ctx.env),
      error: sanitizeErrorText(cwdCheck.error, 400, ctx.env),
      retryable: false,
    };
  }

  const diskArgErr = await validateTerminalArgDiskPaths(
    rawArgs.args ?? [],
    cwdCheck.rootReal,
    cwdCheck.cwdReal,
  );
  if (diskArgErr) return diskArgErr;

  if (
    !ctx.terminalExecRateLimitChecked &&
    (isProductionEnvironment(ctx.env) ||
      Boolean(ctx.rateLimiter) ||
      Boolean(ctx.env.UPSTASH_REDIS_REST_URL && ctx.env.UPSTASH_REDIS_REST_TOKEN))
  ) {
    const limit = await checkEndpointRateLimit({
      operation: "terminal_exec",
      subjectId: ctx.subjectId,
      clientIp: ctx.clientIp ?? null,
      env: ctx.env,
      rateLimiter: ctx.rateLimiter,
      defaultLimiter: defaultOperationRateLimiter,
    });
    if (!limit.allowed) {
      return {
        ok: false,
        errorCode: limit.serviceUnavailable ? "service_unavailable" : "rate_limited",
        summary: limit.serviceUnavailable
          ? "خدمة تحديد المعدل الموزّعة غير متاحة لتنفيذ الطرفية (fail-closed)"
          : "تم تجاوز حد تنفيذ أوامر الطرفية المسموح به",
        error: limit.reason ?? "Terminal execution rate limited or unavailable",
        retryable: false,
        ...(limit.retryAfterSec > 0 ? { retryAfterMs: limit.retryAfterSec * 1000 } : {}),
      };
    }
  }

  const cleanEnv = buildSanitizedTerminalEnv(ctx.env);
  const effectiveTimeoutMs = Math.min(
    TERMINAL_MAX_TIMEOUT_MS,
    Math.max(TERMINAL_MIN_TIMEOUT_MS, rawArgs.timeoutMs ?? TERMINAL_DEFAULT_TIMEOUT_MS),
  );

  return await new Promise((resolve, reject) => {
    const child = spawn(rawArgs.command, rawArgs.args ?? [], {
      cwd: cwdCheck.cwdReal,
      env: cleanEnv,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let capturedBytes = 0;
    let rawTotalBytes = 0;
    let outputTruncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanupTimers = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      ctx.signal.removeEventListener("abort", onSignalAbort);
    };

    const terminateChild = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            /* ignore */
          }
        }, TERMINAL_KILL_GRACE_MS);
        (killTimer as unknown as { unref?: () => void }).unref?.();
      }
    };

    const onSignalAbort = () => {
      if (isClientCancelSignal(ctx.signal)) {
        cancelled = true;
      } else {
        timedOut = true;
      }
      terminateChild();
    };

    if (ctx.signal.aborted) {
      onSignalAbort();
    } else {
      ctx.signal.addEventListener("abort", onSignalAbort, { once: true });
    }

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, effectiveTimeoutMs);
    (timeoutTimer as unknown as { unref?: () => void }).unref?.();

    const pushChunk = (target: Buffer[], chunk: Buffer) => {
      rawTotalBytes += chunk.byteLength;
      if (capturedBytes < TERMINAL_MAX_OUTPUT_BYTES) {
        const remaining = TERMINAL_MAX_OUTPUT_BYTES - capturedBytes;
        const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
        target.push(slice);
        capturedBytes += slice.byteLength;
        if (slice.byteLength < chunk.byteLength) {
          outputTruncated = true;
        }
      } else {
        outputTruncated = true;
      }
      if (rawTotalBytes > TERMINAL_MAX_OUTPUT_BYTES * 4) {
        outputTruncated = true;
        terminateChild();
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      pushChunk(stdoutChunks, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      pushChunk(stderrChunks, chunk);
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      if (cancelled) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      resolve({
        ok: false,
        errorCode: "execution_failed",
        summary: sanitizeErrorText(`تعذّر تشغيل الأمر ${rawArgs.command}`, 280, ctx.env),
        error: sanitizeErrorText(err.message, 400, ctx.env),
        retryable: false,
      });
    });

    child.on("close", (exitCode) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      if (cancelled) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }

      const rawStdout = Buffer.concat(stdoutChunks).toString("utf8");
      const rawStderr = Buffer.concat(stderrChunks).toString("utf8");

      const scrubbedStdout = scrubUntrustedOutput(rawStdout, ctx.env);
      const scrubbedStderr = scrubUntrustedOutput(rawStderr, ctx.env);

      // Ensure UTF-8 safe byte bound even after redaction tags
      const boundedStdout = truncateUtf8Safe(
        scrubbedStdout,
        scrubbedStdout.length,
        TERMINAL_MAX_OUTPUT_BYTES,
      );
      const remainingBudget = Math.max(
        0,
        TERMINAL_MAX_OUTPUT_BYTES - utf8ByteLength(boundedStdout.text),
      );
      const boundedStderr = truncateUtf8Safe(
        scrubbedStderr,
        scrubbedStderr.length,
        remainingBudget,
      );
      const finalTruncated = outputTruncated || boundedStdout.truncated || boundedStderr.truncated;

      if (timedOut) {
        resolve({
          ok: false,
          errorCode: "timed_out",
          summary: `انتهت مهلة تنفيذ الأمر ${rawArgs.command}`,
          error: `انتهت مهلة تنفيذ الأمر بعد ${effectiveTimeoutMs} مللي ثانية.`,
          data: {
            command: rawArgs.command,
            args: rawArgs.args ?? [],
            cwd: cwdCheck.normalizedCwd,
            exitCode,
            stdout: boundedStdout.text,
            stderr: boundedStderr.text,
            truncated: finalTruncated,
            timedOut: true,
          },
          retryable: false,
        });
        return;
      }

      const ok = exitCode === 0;
      resolve({
        ok,
        ...(ok
          ? {}
          : {
              errorCode: "non_zero_exit",
              error: sanitizeErrorText(
                boundedStderr.text || `انتهى الأمر برمز خروج ${String(exitCode)}`,
                400,
                ctx.env,
              ),
            }),
        summary: ok
          ? `نُفّذ الأمر ${rawArgs.command} بنجاح (exit 0)`
          : `انتهى الأمر ${rawArgs.command} برمز خروج ${String(exitCode)}`,
        data: {
          command: rawArgs.command,
          args: rawArgs.args ?? [],
          cwd: cwdCheck.normalizedCwd,
          exitCode,
          stdout: boundedStdout.text,
          stderr: boundedStderr.text,
          truncated: finalTruncated,
          timedOut: false,
        },
        retryable: false,
      });
    });
  });
}
