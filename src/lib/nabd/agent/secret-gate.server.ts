import { createHash } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { utf8ByteLength } from "../context.ts";
import { SECRET_ENV_KEYS } from "../providers.server.ts";

export const GATE_MAX_PATH_CHARS = 512;
export const GATE_MAX_FILE_CONTENT_BYTES = 256 * 1024;
export const GATE_MAX_PR_BODY_BYTES = 16 * 1024;
export const MIN_ENV_SECRET_LENGTH = 8;

const SENSITIVE_ENV_KEY_RE =
  /(?:^|_)(?:KEY|TOKEN|TOKENS|SECRET|PASSWORD|PASS|AUTH_TOKEN|AUTH_KEY|AUTH_SECRET|CREDENTIAL|CREDENTIALS|PRIVATE_KEY|API_KEY)$|^(?:DATABASE_URL|POSTGRES_URL|NEON_DATABASE_URL)$/i;
const PUBLIC_ENV_PREFIX_RE = /^(?:VITE_|NEXT_PUBLIC_|PUBLIC_)/i;
const BENIGN_NON_SECRET_VALUES = new Set([
  "true",
  "false",
  "null",
  "none",
  "undefined",
  "localhost",
  "development",
  "production",
]);

const EXPLICIT_SECRET_ENV_KEYS: ReadonlySet<string> = new Set([
  ...SECRET_ENV_KEYS,
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "LOCAL_LLM_API_KEY",
  "TAVILY_API_KEY",
  "FIRECRAWL_API_KEY",
  "GITHUB_TOKEN",
  "UPSTASH_REDIS_REST_TOKEN",
  "KV_REST_API_TOKEN",
  "UNOROUTER_API_KEY",
  "NABD_ACCESS_TOKENS",
  "DATABASE_URL",
  "POSTGRES_URL",
  "NEON_DATABASE_URL",
]);

const PEM_PRIVATE_KEY_RE = /-----BEGIN\s+(?:[A-Z0-9]+\s+)*PRIVATE\s+KEY-----/i;
const GITHUB_TOKEN_RE = /(?<![A-Za-z0-9])(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{4,}/i;
const GITHUB_SHIFTED_TOKEN_RE = /(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{8,}/i;
const SK_KEY_RE = /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9._-]{8,}/;
const SK_SHIFTED_KEY_RE =
  /sk-(?:proj-|ant-|or-|svcacct-|live-|test-)?(?=[A-Za-z0-9._-]*[0-9A-Z_])[A-Za-z0-9._-]{8,}/;
const PROVIDER_KEY_RE = /(?<![A-Za-z0-9_-])(?:unorouter|tvly|fc)-[A-Za-z0-9._-]{8,}/i;
const GOOGLE_API_KEY_RE = /\bAIza[A-Za-z0-9_-]{20,}/;
const JWT_CANDIDATE_RE =
  /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{4,})\.([A-Za-z0-9_-]{4,})\.([A-Za-z0-9_-]{4,})(?![A-Za-z0-9_-])/g;

const B64_STD_RE = /[A-Za-z0-9+/]{12,}={0,2}/g;
const B64_URL_RE = /[A-Za-z0-9_-]{12,}={0,2}/g;
const B64_ALNUM_RE = /[A-Za-z0-9+]{12,}={0,2}/g;
const B64_CHUNK_RE = /^[A-Za-z0-9+/=_-]{12,}$/;

const WORKSPACE_ALLOWED_ROOTS = new Set([
  "src",
  "migrations",
  "package.json",
  "tsconfig.json",
  "README.md",
]);

export const WORKSPACE_FORBIDDEN_SEGMENT_RE =
  /^(?:\.env(?:\..*)?|\.git|node_modules|\.grok|\.vercel|.*secret.*|.*credential.*|.*\.pem|.*\.key)$/i;

export class SecretGateBlockedError extends Error {
  readonly errorCode: "secret_in_content" | "sensitive_path" | "payload_too_large" | "invalid_args";
  readonly rule: string;

  constructor(
    errorCode: "secret_in_content" | "sensitive_path" | "payload_too_large" | "invalid_args",
    rule: string,
    message: string,
  ) {
    super(message);
    this.name = "SecretGateBlockedError";
    this.errorCode = errorCode;
    this.rule = rule;
  }
}

export function isSensitiveSecretEnvKey(key: string): boolean {
  if (!key || PUBLIC_ENV_PREFIX_RE.test(key)) return false;
  return EXPLICIT_SECRET_ENV_KEYS.has(key) || SENSITIVE_ENV_KEY_RE.test(key);
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function addCandidateSecret(set: Set<string>, raw: string | undefined): void {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.length < MIN_ENV_SECRET_LENGTH) return;
  if (BENIGN_NON_SECRET_VALUES.has(trimmed.toLowerCase())) return;
  set.add(trimmed);
}

/**
 * Extract the full URL, password component, and user:password component from a
 * DATABASE_URL in raw, URL-decoded, and URL-encoded forms (>= 8 chars).
 */
export function extractDatabaseUrlSecrets(rawDatabaseUrl: string): string[] {
  const trimmed = rawDatabaseUrl.trim();
  if (!trimmed) return [];

  const out = new Set<string>();
  addCandidateSecret(out, trimmed);

  const collectUserPass = (rawUser: string, rawPass: string) => {
    if (!rawPass) return;
    const decodedUser = safeDecodeURIComponent(rawUser);
    const decodedPass = safeDecodeURIComponent(rawPass);
    const encodedUser = encodeURIComponent(decodedUser);
    const encodedPass = encodeURIComponent(decodedPass);

    addCandidateSecret(out, rawPass);
    addCandidateSecret(out, decodedPass);
    addCandidateSecret(out, encodedPass);

    if (rawUser) {
      addCandidateSecret(out, `${rawUser}:${rawPass}`);
      addCandidateSecret(out, `${decodedUser}:${decodedPass}`);
      addCandidateSecret(out, `${encodedUser}:${encodedPass}`);
    }
  };

  let extracted = false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.password) {
      collectUserPass(parsed.username, parsed.password);
      extracted = true;
    }
  } catch {
    // Fall back to authority parsing below (e.g., multi-host or unencoded '#' in password).
  }

  // Also inspect authority before host/path so passwords containing unencoded '#', '/', or '@'
  // still have their userinfo decomposed cleanly.
  const authMatch = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/(.+)@([A-Za-z0-9._:,-]+)(?:[/?#]|$)/.exec(
    trimmed,
  );
  if (authMatch) {
    const userinfo = authMatch[1] ?? "";
    const colonIdx = userinfo.indexOf(":");
    if (colonIdx !== -1) {
      const rawUser = userinfo.slice(0, colonIdx);
      const rawPass = userinfo.slice(colonIdx + 1);
      if (rawPass || !extracted) {
        collectUserPass(rawUser, rawPass);
      }
    }
  } else {
    const schemeIdx = trimmed.indexOf("://");
    if (schemeIdx !== -1) {
      const rest = trimmed.slice(schemeIdx + 3);
      const slashIdx = rest.indexOf("/");
      const queryIdx = rest.indexOf("?");
      let authorityEnd = rest.length;
      if (slashIdx !== -1) authorityEnd = Math.min(authorityEnd, slashIdx);
      if (queryIdx !== -1) authorityEnd = Math.min(authorityEnd, queryIdx);
      const authority = rest.slice(0, authorityEnd);
      const atIdx = authority.lastIndexOf("@");
      if (atIdx !== -1) {
        const userinfo = authority.slice(0, atIdx);
        const colonIdx = userinfo.indexOf(":");
        if (colonIdx !== -1) {
          const rawUser = userinfo.slice(0, colonIdx);
          const rawPass = userinfo.slice(colonIdx + 1);
          if (rawPass || !extracted) {
            collectUserPass(rawUser, rawPass);
          }
        }
      }
    }
  }

  return [...out].sort((a, b) => b.length - a.length);
}

export interface SecretEnvEntry {
  rule: string;
  value: string;
}

export function extractMultiUserAccessTokens(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const out: string[] = [];
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const v of Object.values(parsed as Record<string, unknown>)) {
          if (typeof v === "string" && v.trim().length >= MIN_ENV_SECRET_LENGTH) {
            out.push(v.trim());
          }
        }
      }
    } catch {
      /* ignore malformed JSON */
    }
    return out;
  }
  for (const item of trimmed.split(",")) {
    const sep = item.indexOf(":");
    if (sep <= 0) continue;
    const tok = item.slice(sep + 1).trim();
    if (tok.length >= MIN_ENV_SECRET_LENGTH) out.push(tok);
  }
  return out;
}

export function collectActiveEnvSecrets(
  env: NodeJS.ProcessEnv = process.env,
): SecretEnvEntry[] {
  const seen = new Set<string>();
  const entries: SecretEnvEntry[] = [];

  const push = (rule: string, value: string | undefined) => {
    const trimmed = value?.trim();
    if (!trimmed || trimmed.length < MIN_ENV_SECRET_LENGTH) return;
    if (BENIGN_NON_SECRET_VALUES.has(trimmed.toLowerCase())) return;
    if (seen.has(trimmed)) return;
    seen.add(trimmed);
    entries.push({ rule, value: trimmed });
  };

  for (const [key, val] of Object.entries(env)) {
    if (!val || !isSensitiveSecretEnvKey(key)) continue;
    const upper = key.toUpperCase();
    if (
      upper === "DATABASE_URL" ||
      upper === "POSTGRES_URL" ||
      upper === "NEON_DATABASE_URL"
    ) {
      const fullTrimmed = val.trim();
      push(`env:${upper}`, fullTrimmed);
      for (const piece of extractDatabaseUrlSecrets(fullTrimmed)) {
        push(`env:${upper}_COMPONENT`, piece);
      }
    } else if (upper === "NABD_ACCESS_TOKENS") {
      push("env:NABD_ACCESS_TOKENS", val);
      for (const tok of extractMultiUserAccessTokens(val)) {
        push("env:NABD_ACCESS_TOKENS_ENTRY", tok);
      }
    } else {
      push(`env:${key}`, val);
    }
  }

  return entries.sort((a, b) => b.value.length - a.value.length);
}

function isLikelyJsonObjectSegment(b64UrlSeg: string): boolean {
  try {
    const json = Buffer.from(b64UrlSeg, "base64url").toString("utf8");
    if (!json.startsWith("{") || !json.endsWith("}")) return false;
    const parsed: unknown = JSON.parse(json);
    return Boolean(parsed) && typeof parsed === "object" && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

function containsJwtToken(text: string): boolean {
  JWT_CANDIDATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = JWT_CANDIDATE_RE.exec(text)) !== null) {
    const header = match[1] ?? "";
    const payload = match[2] ?? "";
    if (isLikelyJsonObjectSegment(header) && isLikelyJsonObjectSegment(payload)) {
      return true;
    }
  }
  return false;
}

function isDecodedTextPlausible(buf: Buffer, utf8: string): boolean {
  if (utf8.length === 0) return false;
  let printable = 0;
  for (let i = 0; i < utf8.length; i += 1) {
    const code = utf8.charCodeAt(i);
    if (code === 0xfffd) continue;
    if (code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code <= 0x7e)) {
      printable += 1;
    } else if (code >= 0xa0) {
      printable += 1;
    }
  }
  return printable / Math.max(1, utf8.length) >= 0.55 && buf.length >= 6;
}

function matchPatternInCleanSpan(text: string, re: RegExp): boolean {
  const m = re.exec(text);
  if (!m) return false;
  const matched = m[0];
  // Reject matches containing replacement characters or control bytes
  for (let i = 0; i < matched.length; i += 1) {
    const code = matched.charCodeAt(i);
    if (code === 0xfffd || code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function scanDirectText(
  text: string,
  envEntries: readonly SecretEnvEntry[],
  requirePrintableForGeneric: boolean,
  decodedBuf?: Buffer,
): string | null {
  for (const entry of envEntries) {
    if (text.includes(entry.value)) {
      return entry.rule;
    }
  }

  if (PEM_PRIVATE_KEY_RE.test(text)) {
    return "pattern:pem_private_key";
  }

  if (requirePrintableForGeneric && decodedBuf && !isDecodedTextPlausible(decodedBuf, text)) {
    return null;
  }

  if (matchPatternInCleanSpan(text, GITHUB_TOKEN_RE)) {
    return "pattern:github_token";
  }
  if (requirePrintableForGeneric && matchPatternInCleanSpan(text, GITHUB_SHIFTED_TOKEN_RE)) {
    return "pattern:github_token";
  }
  if (matchPatternInCleanSpan(text, SK_KEY_RE)) {
    return "pattern:sk_key";
  }
  if (requirePrintableForGeneric && matchPatternInCleanSpan(text, SK_SHIFTED_KEY_RE)) {
    return "pattern:sk_key";
  }
  if (matchPatternInCleanSpan(text, PROVIDER_KEY_RE) || matchPatternInCleanSpan(text, GOOGLE_API_KEY_RE)) {
    return "pattern:provider_token";
  }
  if (containsJwtToken(text)) {
    return "pattern:jwt";
  }
  if (
    requirePrintableForGeneric &&
    ((text.length > 16 && containsJwtToken(text.slice(1))) ||
      (text.length > 17 && containsJwtToken(text.slice(2))))
  ) {
    return "pattern:jwt";
  }
  return null;
}

function extractBase64Candidates(text: string): string[] {
  const candidates = new Set<string>();
  const collect = (re: RegExp) => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const tok = m[0];
      if (tok.length >= 12) candidates.add(tok);
    }
  };

  collect(B64_STD_RE);
  collect(B64_URL_RE);
  collect(B64_ALNUM_RE);

  // Also join contiguous whitespace-wrapped Base64 blocks (e.g. 64/76-col wrapped blobs)
  const tokens = text.split(/\s+/);
  let run: string[] = [];
  let runLen = 0;
  const flushRun = () => {
    if (run.length >= 2 && runLen <= 512 * 1024) {
      candidates.add(run.join(""));
    }
    run = [];
    runLen = 0;
  };
  for (const tok of tokens) {
    if (B64_CHUNK_RE.test(tok)) {
      run.push(tok);
      runLen += tok.length;
    } else {
      flushRun();
    }
  }
  flushRun();

  return [...candidates];
}

function isLowEntropyUniform(token: string): boolean {
  if (token.length < 32) return false;
  const sample = token.slice(0, 64);
  const chars = new Set<string>();
  for (const ch of sample) {
    chars.add(ch);
    if (chars.size > 2) return false;
  }
  // If entire token only uses <= 2 unique characters (e.g. "A".repeat(262144)), skip expensive decode.
  for (let i = 64; i < token.length; i += 1) {
    chars.add(token[i]!);
    if (chars.size > 2) return false;
  }
  return true;
}

function decodeBase64Candidate(slice: string, urlSafe: boolean): Buffer | null {
  const normalized = urlSafe ? slice.replaceAll("-", "+").replaceAll("_", "/") : slice;
  const stripped = normalized.replace(/=+$/, "");
  if (stripped.length < 8 || stripped.length % 4 === 1) return null;
  if (!/^[A-Za-z0-9+/]+$/.test(stripped)) return null;
  const padLen = (4 - (stripped.length % 4)) % 4;
  const padded = stripped + "=".repeat(padLen);
  return Buffer.from(padded, "base64");
}

export type SecretScanResult =
  | { ok: true }
  | { ok: false; rule: string; encoding: "direct" | "base64" | "base64url" | "hex" };

/**
 * NABD-401 — hex-encoded payload detection.
 *
 * A secret can leave the workspace hex-encoded just as easily as Base64-encoded
 * (`echo -n "$TOKEN" | xxd -p`). The Base64 pass cannot see these: a hex string
 * of even length is alphabet-disjoint from Base64 only by accident, and decoding
 * it as Base64 yields binary noise. This helper collects candidate hex runs so
 * the scanner can decode and re-scan them.
 *
 * Thresholds are deliberately strict to avoid flagging ordinary hex-looking text
 * (commit SHAs, colour codes, UUID fragments):
 *  - even length only (odd-length hex cannot be a byte string),
 *  - at least 32 hex chars = 16 decoded bytes, which is the shortest plausible
 *    secret (a 128-bit token); shorter runs are overwhelmingly identifiers,
 *  - must decode to mostly-printable text, checked by the caller.
 */
const HEX_CANDIDATE_RE = /(?<![0-9a-fA-F])[0-9a-fA-F]{32,}(?![0-9a-fA-F])/g;

export const MIN_HEX_CANDIDATE_CHARS = 32;

function extractHexCandidates(text: string): string[] {
  const candidates = new Set<string>();
  HEX_CANDIDATE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HEX_CANDIDATE_RE.exec(text)) !== null) {
    const tok = m[0];
    if (tok.length < MIN_HEX_CANDIDATE_CHARS) continue;
    if (tok.length % 2 !== 0) continue;
    candidates.add(tok);
  }
  return [...candidates];
}

/**
 * Rejects hex runs that decode to something no secret would look like: all-zero
 * padding, pure identifier-ish lowercase, or high-entropy binary noise. A real
 * encoded secret decodes to printable text (a token, a key, a JSON blob).
 */
function isPlausibleHexPayload(buf: Buffer, utf8: string): boolean {
  if (buf.length < 16) return false;
  if (!isDecodedTextPlausible(buf, utf8)) return false;
  // All one byte value (e.g. "00" repeated) is padding, not a secret.
  const first = buf[0]!;
  let uniform = true;
  for (const byte of buf) {
    if (byte !== first) {
      uniform = false;
      break;
    }
  }
  if (uniform) return false;
  return true;
}


/**
 * Scan arbitrary text for configured environment secrets (including decomposed
 * DATABASE_URL passwords/credentials), generic secret patterns (sk-, PEM, JWT,
 * GitHub/provider tokens), and offset-shifted Base64/Base64URL payloads.
 *
 * Fail-closed: returns only rule identifiers, NEVER any secret value or slice.
 */
export function scanTextForSecrets(
  text: string,
  env: NodeJS.ProcessEnv = process.env,
): SecretScanResult {
  if (!text) return { ok: true };
  const envEntries = collectActiveEnvSecrets(env);
  const visited = new Set<string>();

  const scanRecursive = (
    input: string,
    depth: number,
    encoding: "direct" | "base64" | "base64url" | "hex",
    decodedBuf?: Buffer,
  ): SecretScanResult => {
    const directHit = scanDirectText(input, envEntries, depth > 0, decodedBuf);
    if (directHit) {
      return { ok: false, rule: directHit, encoding };
    }
    if (depth >= 2) return { ok: true };

    // NABD-401: hex-encoded payloads. Tried before Base64 because a hex run is
    // alphabet-exclusive — running it through the Base64 pass would only produce
    // noise and waste the decode budget.
    for (const cand of extractHexCandidates(input)) {
      const buf = Buffer.from(cand, "hex");
      if (buf.length * 2 !== cand.length) continue;
      const utf8 = buf.toString("utf8");
      if (utf8.includes("\ufffd")) continue;
      if (visited.has(utf8)) continue;
      if (!isPlausibleHexPayload(buf, utf8)) continue;
      visited.add(utf8);

      // `utf8` as a substring is deliberately NOT scanned for the raw secret:
      // the decoded value is the payload, and re-scanning it directly is what
      // makes `hex(token)` equivalent to `token`.
      const hexHit = scanDirectText(utf8, envEntries, true, buf);
      if (hexHit) {
        return { ok: false, rule: hexHit, encoding: "hex" };
      }
      if (depth + 1 < 2 && utf8.length >= 12) {
        const deeper = scanRecursive(utf8, depth + 1, "hex", buf);
        if (!deeper.ok) return deeper;
      }
    }

    const candidates = extractBase64Candidates(input);
    for (const cand of candidates) {
      if (isLowEntropyUniform(cand)) continue;
      for (let offset = 0; offset < 4; offset += 1) {
        const slice = cand.slice(offset);
        if (slice.length < 11) break;

        const hasUrlChars = slice.includes("-") || slice.includes("_");
        const hasStdChars = slice.includes("+") || slice.includes("/");
        const modes: Array<{ urlSafe: boolean; label: "base64" | "base64url" }> = [];
        if (!hasUrlChars) modes.push({ urlSafe: false, label: "base64" });
        if (!hasStdChars) modes.push({ urlSafe: true, label: "base64url" });

        for (const mode of modes) {
          const buf = decodeBase64Candidate(slice, mode.urlSafe);
          if (!buf || buf.length < 6) continue;
          const utf8 = buf.toString("utf8");
          if (visited.has(utf8)) continue;
          visited.add(utf8);

          const nestedHit = scanDirectText(utf8, envEntries, true, buf);
          if (nestedHit) {
            return { ok: false, rule: nestedHit, encoding: mode.label };
          }
          if (depth + 1 < 2 && isDecodedTextPlausible(buf, utf8) && utf8.length >= 12) {
            const deeper = scanRecursive(utf8, depth + 1, mode.label, buf);
            if (!deeper.ok) return deeper;
          }
        }
      }
    }

    return { ok: true };
  };

  visited.add(text);
  return scanRecursive(text, 0, "direct");
}

function hasPathControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function isSensitiveNormalizedPath(normalizedPath: string): boolean {
  const clean = normalizedPath.replace(/^(?:\.\/|\/)+/, "");
  if (!clean) return false;
  const segments = clean.split("/").filter(Boolean);
  if (segments.some((s) => s.toLowerCase() === ".git")) return true;
  if (segments.some((s) => s.toLowerCase().startsWith(".env"))) return true;
  const first = segments[0]?.toLowerCase();
  const second = segments[1]?.toLowerCase();
  if (first === ".github" && second === "workflows") return true;
  return false;
}

export type RepoPathValidationResult =
  | { ok: true; normalizedPath: string; segments: string[] }
  | {
      ok: false;
      errorCode: "invalid_args" | "sensitive_path";
      reason: string;
      normalizedPath?: string;
    };

/**
 * Normalize a repository file path with `path.posix.normalize`, strip leading `./`
 * and `/`, reject traversal (`..`), control chars, backslashes, and block
 * case-insensitive `.env*`, `.github/workflows/**`, and `.git` paths.
 */
export function normalizeAndValidateRepoPath(rawPath: string): RepoPathValidationResult {
  if (typeof rawPath !== "string" || rawPath.length === 0 || rawPath.length > GATE_MAX_PATH_CHARS) {
    return {
      ok: false,
      errorCode: "invalid_args",
      reason: `مسار الملف يجب أن يكون بين 1 و ${GATE_MAX_PATH_CHARS} حرفاً`,
    };
  }
  if (
    rawPath.includes("\\") ||
    hasPathControlChars(rawPath) ||
    /^[a-zA-Z]:/.test(rawPath) ||
    rawPath.endsWith("/") ||
    rawPath.includes("//")
  ) {
    return {
      ok: false,
      errorCode: "invalid_args",
      reason: "مسار الملف غير صالح (شرطة مائلة أو أحرف تحكم غير مسموحة)",
    };
  }

  const rawSegments = rawPath.split("/");
  if (rawSegments.some((s) => s === "..")) {
    const strippedForDisplay = rawSegments.filter((s) => s !== "." && s !== "..").join("/");
    if (isSensitiveNormalizedPath(strippedForDisplay)) {
      return {
        ok: false,
        errorCode: "sensitive_path",
        reason: "مسار الملف يحتوي على تجاوز (..) نحو مسار حساس محظور",
        normalizedPath: strippedForDisplay,
      };
    }
    return {
      ok: false,
      errorCode: "invalid_args",
      reason: "مسار الملف يحتوي على مقطع تجاوز (..) محظور",
    };
  }

  let normalized = path.posix.normalize(rawPath);
  while (normalized.startsWith("./") || normalized.startsWith("/")) {
    normalized = normalized.replace(/^(?:\.\/|\/)+/, "");
  }

  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.split("/").some((s) => !s || s === "." || s === "..")
  ) {
    return {
      ok: false,
      errorCode: "invalid_args",
      reason: "مسار الملف غير صالح بعد التطبيع",
    };
  }

  if (isSensitiveNormalizedPath(normalized)) {
    return {
      ok: false,
      errorCode: "sensitive_path",
      reason: `المسار (${normalized}) محظور أمنياً (.env* أو .github/workflows/** أو .git)`,
      normalizedPath: normalized,
    };
  }

  return {
    ok: true,
    normalizedPath: normalized,
    segments: normalized.split("/"),
  };
}

/**
 * Validate and resolve a workspace file path on disk with `path.posix.normalize`,
 * blocking `.env*`, `.github/workflows/**`, traversal (`..`), and symlinks at
 * every path prefix segment via `lstat`.
 */
export async function validateWorkspaceFilesystemPath(
  relPath: string,
  workspaceRoot: string,
): Promise<{ ok: true; targetReal: string; normalizedPath: string } | { ok: false; error: string }> {
  const trimmed = relPath.trim();
  if (
    !trimmed ||
    trimmed.includes("\0") ||
    trimmed.includes("\\") ||
    hasPathControlChars(trimmed) ||
    trimmed.startsWith("/") ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    return { ok: false, error: "مسار غير مسموح: يجب أن يكون نسبياً داخل مساحة العمل" };
  }

  const rawSegments = trimmed.split("/").filter(Boolean);
  if (rawSegments.some((s) => s === "..")) {
    return { ok: false, error: "ممنوع تجاوز حدود المجلد باستخدام .." };
  }

  let normalized = path.posix.normalize(trimmed);
  while (normalized.startsWith("./") || normalized.startsWith("/")) {
    normalized = normalized.replace(/^(?:\.\/|\/)+/, "");
  }
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    return { ok: false, error: "مسار غير صالح بعد التطبيع" };
  }

  const segments = normalized.split("/").filter(Boolean);
  if (!WORKSPACE_ALLOWED_ROOTS.has(segments[0] ?? "")) {
    return { ok: false, error: "ممنوع الوصول خارج المسارات المصرّح بها (src/ أو package.json)" };
  }
  if (
    isSensitiveNormalizedPath(normalized) ||
    segments.some((s) => WORKSPACE_FORBIDDEN_SEGMENT_RE.test(s))
  ) {
    return { ok: false, error: "ممنوع قراءة ملفات الأسرار أو البيئة أو مسارات سير العمل" };
  }

  try {
    const rootLink = await lstat(workspaceRoot);
    if (rootLink.isSymbolicLink()) {
      return { ok: false, error: "ممنوع الخروج من مساحة العمل عبر الروابط الرمزية" };
    }
    const rootReal = await realpath(workspaceRoot);
    let current = rootReal;
    for (const seg of segments) {
      current = path.join(current, seg);
      const segStat = await lstat(current);
      if (segStat.isSymbolicLink()) {
        return { ok: false, error: "ممنوع الوصول إلى الروابط الرمزية (symlinks)" };
      }
    }
    const targetReal = await realpath(current);
    const rel = path.relative(rootReal, targetReal);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      return { ok: false, error: "ممنوع الخروج من مساحة العمل عبر الروابط الرمزية" };
    }
    const st = await stat(targetReal);
    if (!st.isFile()) {
      return { ok: false, error: "الهدف المطلوب ليس ملفاً نصياً" };
    }
    if (st.size > 128 * 1024) {
      return { ok: false, error: "حجم الملف يتجاوز حد القراءة الآمنة (128 KB)" };
    }
    return { ok: true, targetReal, normalizedPath: normalized };
  } catch {
    return { ok: false, error: "تعذّرت قراءة الملف المطلوب من مساحة العمل" };
  }
}

/**
 * Validate and resolve a working directory inside `workspaceRoot`, blocking `..`,
 * `.env*`, `.github/workflows/**`, `.git`, forbidden segments, and symlinks at
 * every path prefix segment via `lstat`.
 */
export async function validateWorkspaceDirectoryPath(
  rawDir: string | undefined,
  workspaceRoot: string,
): Promise<
  | { ok: true; cwdReal: string; rootReal: string; normalizedCwd: string }
  | { ok: false; errorCode: "invalid_args" | "sensitive_path" | "symlink_blocked"; error: string }
> {
  let rootReal: string;
  try {
    const rootLink = await lstat(workspaceRoot);
    if (rootLink.isSymbolicLink()) {
      return {
        ok: false,
        errorCode: "symlink_blocked",
        error: "ممنوع الخروج من مساحة العمل عبر الروابط الرمزية",
      };
    }
    rootReal = await realpath(workspaceRoot);
    const rootStat = await stat(rootReal);
    if (!rootStat.isDirectory()) {
      return {
        ok: false,
        errorCode: "invalid_args",
        error: "جذر مساحة العمل غير صالح",
      };
    }
  } catch {
    return {
      ok: false,
      errorCode: "invalid_args",
      error: "تعذّر التحقق من جذر مساحة العمل",
    };
  }

  const trimmed = (rawDir ?? ".").trim();
  if (!trimmed || trimmed === "." || trimmed === "./") {
    return { ok: true, cwdReal: rootReal, rootReal, normalizedCwd: "." };
  }

  if (
    trimmed.includes("\0") ||
    trimmed.includes("\\") ||
    hasPathControlChars(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed === "~" ||
    trimmed.startsWith("~/") ||
    /^[a-zA-Z]:/.test(trimmed) ||
    trimmed.includes("//")
  ) {
    return {
      ok: false,
      errorCode: "invalid_args",
      error: "مسار العمل (cwd) غير صالح: يجب أن يكون مساراً نسبياً داخل مساحة العمل",
    };
  }

  const rawSegments = trimmed.split("/").filter(Boolean);
  if (rawSegments.some((s) => s === "..")) {
    return {
      ok: false,
      errorCode: "invalid_args",
      error: "ممنوع تجاوز حدود المجلد باستخدام .. في cwd",
    };
  }

  let normalized = path.posix.normalize(trimmed);
  while (normalized.startsWith("./") || normalized.startsWith("/")) {
    normalized = normalized.replace(/^(?:\.\/|\/)+/, "");
  }
  normalized = normalized.replace(/\/+$/, "");
  if (!normalized || normalized === ".") {
    return { ok: true, cwdReal: rootReal, rootReal, normalizedCwd: "." };
  }
  if (normalized === ".." || normalized.startsWith("../")) {
    return {
      ok: false,
      errorCode: "invalid_args",
      error: "مسار العمل (cwd) غير صالح بعد التطبيع",
    };
  }

  const segments = normalized.split("/").filter(Boolean);
  if (
    isSensitiveNormalizedPath(normalized) ||
    segments.some((s) => WORKSPACE_FORBIDDEN_SEGMENT_RE.test(s))
  ) {
    return {
      ok: false,
      errorCode: "sensitive_path",
      error: "ممنوع تعيين مسار العمل داخل .env* أو .github/workflows أو .git",
    };
  }

  try {
    let current = rootReal;
    for (const seg of segments) {
      current = path.join(current, seg);
      const segStat = await lstat(current);
      if (segStat.isSymbolicLink()) {
        return {
          ok: false,
          errorCode: "symlink_blocked",
          error: "ممنوع استخدام الروابط الرمزية (symlinks) في cwd",
        };
      }
    }
    const cwdReal = await realpath(current);
    const rel = path.relative(rootReal, cwdReal);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      return {
        ok: false,
        errorCode: "symlink_blocked",
        error: "ممنوع الخروج من مساحة العمل عبر الروابط الرمزية",
      };
    }
    const st = await stat(cwdReal);
    if (!st.isDirectory()) {
      return {
        ok: false,
        errorCode: "invalid_args",
        error: "المسار المحدد في cwd ليس مجلداً",
      };
    }
    return { ok: true, cwdReal, rootReal, normalizedCwd: normalized };
  } catch {
    return {
      ok: false,
      errorCode: "invalid_args",
      error: "تعذّر التحقق من مجلد العمل المطلوب",
    };
  }
}

export type GithubWriteActionKind = "create_branch" | "upsert_file" | "create_pull_request";

export type GithubWriteArgsLike =
  | {
      action: "create_branch";
      owner: string;
      repo: string;
      branch: string;
      fromBranch?: string;
    }
  | {
      action: "upsert_file";
      owner: string;
      repo: string;
      branch: string;
      path: string;
      content: string;
      message: string;
      sha?: string;
    }
  | {
      action: "create_pull_request";
      owner: string;
      repo: string;
      title: string;
      head: string;
      base?: string;
      body?: string;
      draft: boolean;
    };

export interface FrozenGithubPreviewFields {
  readonly action: GithubWriteActionKind;
  readonly owner: string;
  readonly repo: string;
  readonly branch?: string;
  readonly fromBranch?: string;
  readonly path?: string;
  readonly sha?: string;
  readonly message?: string;
  readonly contentUtf8?: string;
  readonly contentBytes?: number;
  readonly contentSha256?: string;
  readonly title?: string;
  readonly head?: string;
  readonly base?: string;
  readonly bodyUtf8?: string;
  readonly bodyBytes?: number;
  readonly draft?: boolean;
}

export interface FrozenGithubWritePayload {
  readonly action: GithubWriteActionKind;
  readonly owner: string;
  readonly repo: string;
  readonly method: "POST" | "PUT";
  readonly normalizedPath?: string;
  readonly hasExplicitBase?: boolean;
  /** Exact serialized JSON payload produced ONCE by the gate and frozen before preview or send. */
  readonly serializedBody: string;
  readonly payloadSha256: string;
  /** Exact fields extracted strictly from `serializedBody` (never re-read from un-frozen args). */
  readonly previewSource: FrozenGithubPreviewFields;
}

export interface GateFailureInfo {
  ok: false;
  errorCode: "invalid_args" | "sensitive_path" | "payload_too_large" | "secret_in_content";
  rule: string;
  summary: string;
  error: string;
  retryable: false;
}

function makeGateFailure(
  errorCode: GateFailureInfo["errorCode"],
  rule: string,
  summary: string,
  error: string,
): GateFailureInfo {
  return {
    ok: false,
    errorCode,
    rule,
    summary,
    error,
    retryable: false,
  };
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Central Single Secret & Path Gate for GitHub write actions.
 *
 * Order:
 * 1. Normalize and validate paths (`path.posix.normalize`, no `..`, no `.env*`, no `.github/workflows/**`).
 * 2. Enforce strict byte bounds BEFORE scanning.
 * 3. Build the final serialized JSON body ONCE.
 * 4. Scan BOTH the serialized body and decoded UTF-8 text through `scanTextForSecrets`.
 * 5. Extract `previewSource` back out of `serializedBody` and deeply freeze the result
 *    so preview and HTTP execution consume the exact same immutable output (Zero TOCTOU).
 */
export function prepareGithubWritePayload(
  args: GithubWriteArgsLike,
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; payload: FrozenGithubWritePayload } | { ok: false; failure: GateFailureInfo } {
  if (args.action === "create_branch") {
    const bodyObj = { ref: `refs/heads/${args.branch}` };
    const serializedBody = JSON.stringify(bodyObj);
    const fieldsToScan = [serializedBody, args.owner, args.repo, args.branch, args.fromBranch ?? ""];
    for (const field of fieldsToScan) {
      const scan = scanTextForSecrets(field, env);
      if (!scan.ok) {
        const ruleTag = scan.encoding === "direct" ? scan.rule : `${scan.encoding}:${scan.rule}`;
        return {
          ok: false,
          failure: makeGateFailure(
            "secret_in_content",
            ruleTag,
            `تم رفض الحمولة لاحتوائها على سرّ محظور (${ruleTag})`,
            `رفضت بوابة الأسرار العملية وفق القاعدة (${ruleTag}). أزل أي أسرار وحاول مجدداً.`,
          ),
        };
      }
    }
    const wire = JSON.parse(serializedBody) as { ref: string };
    const payloadSha256 = sha256Hex(serializedBody);
    const payload: FrozenGithubWritePayload = Object.freeze({
      action: "create_branch",
      owner: args.owner,
      repo: args.repo,
      method: "POST",
      serializedBody,
      payloadSha256,
      previewSource: Object.freeze({
        action: "create_branch",
        owner: args.owner,
        repo: args.repo,
        branch: wire.ref.replace(/^refs\/heads\//, ""),
        ...(args.fromBranch ? { fromBranch: args.fromBranch } : {}),
      }),
    });
    return { ok: true, payload };
  }

  if (args.action === "upsert_file") {
    const pathCheck = normalizeAndValidateRepoPath(args.path);
    if (!pathCheck.ok) {
      return {
        ok: false,
        failure: makeGateFailure(
          pathCheck.errorCode,
          pathCheck.errorCode === "sensitive_path"
            ? `sensitive_path:${pathCheck.normalizedPath ?? "blocked"}`
            : "invalid_path",
          pathCheck.errorCode === "sensitive_path"
            ? `مسار حساس محظور (${pathCheck.normalizedPath ?? ""})`
            : "مسار الملف غير صالح",
          pathCheck.reason,
        ),
      };
    }

    const contentBytes = utf8ByteLength(args.content);
    if (contentBytes > GATE_MAX_FILE_CONTENT_BYTES) {
      return {
        ok: false,
        failure: makeGateFailure(
          "payload_too_large",
          "payload_too_large:file_content",
          "حجم محتوى الملف يتجاوز الحد الأقصى (256 KiB)",
          `حجم المحتوى (${contentBytes} بايت UTF-8) يتجاوز الحد الأقصى المسموح (${GATE_MAX_FILE_CONTENT_BYTES} بايت).`,
        ),
      };
    }

    const bodyObj = {
      message: args.message,
      content: Buffer.from(args.content, "utf8").toString("base64"),
      branch: args.branch,
      ...(args.sha !== undefined ? { sha: args.sha } : {}),
    };
    const serializedBody = JSON.stringify(bodyObj);

    const fieldsToScan = [
      serializedBody,
      pathCheck.normalizedPath,
      args.branch,
      args.message,
      args.content,
      args.sha ?? "",
    ];
    for (const field of fieldsToScan) {
      const scan = scanTextForSecrets(field, env);
      if (!scan.ok) {
        const ruleTag = scan.encoding === "direct" ? scan.rule : `${scan.encoding}:${scan.rule}`;
        return {
          ok: false,
          failure: makeGateFailure(
            "secret_in_content",
            ruleTag,
            `تم رفض الحمولة لاحتوائها على سرّ محظور (${ruleTag})`,
            `رفضت بوابة الأسرار العملية وفق القاعدة (${ruleTag}). أزل أي أسرار وحاول مجدداً.`,
          ),
        };
      }
    }

    const wire = JSON.parse(serializedBody) as {
      message: string;
      content: string;
      branch: string;
      sha?: string;
    };
    const decodedUtf8 = Buffer.from(wire.content, "base64").toString("utf8");
    const decodedBytes = utf8ByteLength(decodedUtf8);
    const decodedSha = sha256Hex(decodedUtf8);
    const payloadSha256 = sha256Hex(serializedBody);

    const payload: FrozenGithubWritePayload = Object.freeze({
      action: "upsert_file",
      owner: args.owner,
      repo: args.repo,
      method: "PUT",
      normalizedPath: pathCheck.normalizedPath,
      serializedBody,
      payloadSha256,
      previewSource: Object.freeze({
        action: "upsert_file",
        owner: args.owner,
        repo: args.repo,
        branch: wire.branch,
        path: pathCheck.normalizedPath,
        ...(wire.sha !== undefined ? { sha: wire.sha } : {}),
        message: wire.message,
        contentUtf8: decodedUtf8,
        contentBytes: decodedBytes,
        contentSha256: decodedSha,
      }),
    });
    return { ok: true, payload };
  }

  // create_pull_request
  if (args.body !== undefined) {
    const bodyBytes = utf8ByteLength(args.body);
    if (bodyBytes > GATE_MAX_PR_BODY_BYTES) {
      return {
        ok: false,
        failure: makeGateFailure(
          "payload_too_large",
          "payload_too_large:pr_body",
          "وصف طلب السحب يتجاوز الحد الأقصى (16 KiB)",
          `حجم body (${bodyBytes} بايت UTF-8) يتجاوز الحد الأقصى المسموح (${GATE_MAX_PR_BODY_BYTES} بايت).`,
        ),
      };
    }
  }

  const bodyObj = {
    title: args.title,
    head: args.head,
    ...(args.base !== undefined ? { base: args.base } : {}),
    ...(args.body !== undefined ? { body: args.body } : {}),
    draft: args.draft,
  };
  const serializedBody = JSON.stringify(bodyObj);

  const fieldsToScan = [
    serializedBody,
    args.title,
    args.head,
    args.base ?? "",
    args.body ?? "",
  ];
  for (const field of fieldsToScan) {
    const scan = scanTextForSecrets(field, env);
    if (!scan.ok) {
      const ruleTag = scan.encoding === "direct" ? scan.rule : `${scan.encoding}:${scan.rule}`;
      return {
        ok: false,
        failure: makeGateFailure(
          "secret_in_content",
          ruleTag,
          `تم رفض الحمولة لاحتوائها على سرّ محظور (${ruleTag})`,
          `رفضت بوابة الأسرار العملية وفق القاعدة (${ruleTag}). أزل أي أسرار وحاول مجدداً.`,
        ),
      };
    }
  }

  const wire = JSON.parse(serializedBody) as {
    title: string;
    head: string;
    base?: string;
    body?: string;
    draft: boolean;
  };
  const payloadSha256 = sha256Hex(serializedBody);
  const payload: FrozenGithubWritePayload = Object.freeze({
    action: "create_pull_request",
    owner: args.owner,
    repo: args.repo,
    method: "POST",
    hasExplicitBase: args.base !== undefined,
    serializedBody,
    payloadSha256,
    previewSource: Object.freeze({
      action: "create_pull_request",
      owner: args.owner,
      repo: args.repo,
      title: wire.title,
      head: wire.head,
      ...(wire.base !== undefined ? { base: wire.base } : {}),
      ...(wire.body !== undefined
        ? { bodyUtf8: wire.body, bodyBytes: utf8ByteLength(wire.body) }
        : {}),
      draft: wire.draft,
    }),
  });
  return { ok: true, payload };
}

/**
 * Produce the final HTTP request body from the already-gated frozen payload.
 * For `upsert_file` (and `create_pull_request` with explicit `base`), returns
 * `payload.serializedBody` byte-for-byte without rebuilding or reformatting.
 */
export function finalizeGithubWriteRequestBody(
  payload: FrozenGithubWritePayload,
  runtime: { sourceSha?: string; defaultBranch?: string },
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; bodyJson: string } | { ok: false; failure: GateFailureInfo } {
  if (payload.action === "upsert_file") {
    return { ok: true, bodyJson: payload.serializedBody };
  }

  if (payload.action === "create_pull_request") {
    if (payload.hasExplicitBase) {
      return { ok: true, bodyJson: payload.serializedBody };
    }
    const parsed = JSON.parse(payload.serializedBody) as Record<string, unknown>;
    const finalized = JSON.stringify({
      title: parsed.title,
      head: parsed.head,
      base: runtime.defaultBranch,
      ...(parsed.body !== undefined ? { body: parsed.body } : {}),
      draft: parsed.draft,
    });
    const scan = scanTextForSecrets(finalized, env);
    if (!scan.ok) {
      const ruleTag = scan.encoding === "direct" ? scan.rule : `${scan.encoding}:${scan.rule}`;
      return {
        ok: false,
        failure: makeGateFailure(
          "secret_in_content",
          ruleTag,
          `تم رفض الحمولة النهائية (${ruleTag})`,
          `رفضت بوابة الأسرار الحمولة النهائية وفق القاعدة (${ruleTag}).`,
        ),
      };
    }
    return { ok: true, bodyJson: finalized };
  }

  // create_branch
  const parsed = JSON.parse(payload.serializedBody) as { ref: string };
  const finalized = JSON.stringify({
    ref: parsed.ref,
    sha: runtime.sourceSha,
  });
  const scan = scanTextForSecrets(finalized, env);
  if (!scan.ok) {
    const ruleTag = scan.encoding === "direct" ? scan.rule : `${scan.encoding}:${scan.rule}`;
    return {
      ok: false,
      failure: makeGateFailure(
        "secret_in_content",
        ruleTag,
        `تم رفض الحمولة النهائية (${ruleTag})`,
        `رفضت بوابة الأسرار الحمولة النهائية وفق القاعدة (${ruleTag}).`,
      ),
    };
  }
  return { ok: true, bodyJson: finalized };
}
