import { formatBytes, type ApprovalGate, type ApprovalGatePreview } from "./catalog.ts";

const GITHUB_TOKEN_PATTERNS = [
  /github_pat_[A-Za-z0-9_]{4,}/g,
  /gh[pousr]_[A-Za-z0-9_]{4,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/gi,
];

const BIDI_CODE_POINTS = new Set([
  0x061c,
  0x200e,
  0x200f,
  0x202a,
  0x202b,
  0x202c,
  0x202d,
  0x202e,
  0x2066,
  0x2067,
  0x2068,
  0x2069,
]);

const MAX_SNIPPET_DISPLAY_CHARS = 2400;
const MAX_SNIPPET_DISPLAY_LINES = 40;

function isControlCodePoint(cp: number, allowLineControls: boolean): boolean {
  if (allowLineControls && (cp === 0x0a || cp === 0x09)) return false;
  if (cp <= 0x1f || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) return true;
  return BIDI_CODE_POINTS.has(cp);
}

function escapeControlCodePoint(cp: number): string {
  return cp <= 0xff
    ? `\\x${cp.toString(16).padStart(2, "0")}`
    : `\\u${cp.toString(16).padStart(4, "0")}`;
}

export function scrubClientSecrets(text: string): string {
  let out = text;
  out = out.replace(GITHUB_TOKEN_PATTERNS[0]!, "[REDACTED_GITHUB_PAT]");
  out = out.replace(GITHUB_TOKEN_PATTERNS[1]!, "[REDACTED_GITHUB_TOKEN]");
  out = out.replace(GITHUB_TOKEN_PATTERNS[2]!, "Bearer [REDACTED_TOKEN]");
  return out;
}

/**
 * Visible truncation marker (NABD-301/G4). A silent `slice()` makes a clipped
 * preview look complete, so the user approves one thing while another runs —
 * the exact preview/execution mismatch the approval gate exists to prevent.
 * The marker states how many characters were removed.
 */
export function truncationMarker(omittedChars: number): string {
  return `… (+${Math.max(0, omittedChars)} chars omitted)`;
}

/**
 * Clip display text to `maxChars`, appending an explicit omission marker.
 * Trailing whitespace is dropped before the marker so it never reads as
 * "the text ended here".
 */
export function clipWithMarker(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const kept = text.slice(0, maxChars).replace(/\s+$/, "");
  return `${kept} ${truncationMarker(text.length - kept.length)}`;
}

/**
 * Render an argv array unambiguously. Joining with a space makes
 * `["a","b"]` and `["a b"]` look identical, and those two argv vectors are
 * *different executions*; each element is quoted so the boundary is visible.
 */
export function renderArgvForDisplay(argv: readonly string[]): string {
  return argv
    .map((arg) => {
      const escaped = arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      return `"${escaped}"`;
    })
    .join(" ");
}

export function sanitizePreviewText(
  raw: string,
  options: { singleLine?: boolean; maxChars?: number } = {},
): { text: string; truncated: boolean } {
  const singleLine = options.singleLine ?? false;
  const maxChars = options.maxChars ?? 600;
  const normalizedInput = scrubClientSecrets(raw).replace(/\r\n?/g, "\n");

  let cleaned = "";
  let prevSpace = false;
  for (const ch of normalizedInput) {
    const cp = ch.codePointAt(0) ?? 0;
    if (singleLine && (cp === 0x0a || cp === 0x09 || cp === 0x20)) {
      if (!prevSpace && cleaned.length > 0) {
        cleaned += " ";
        prevSpace = true;
      }
      continue;
    }
    prevSpace = false;
    cleaned += isControlCodePoint(cp, !singleLine) ? escapeControlCodePoint(cp) : ch;
  }
  if (singleLine) {
    cleaned = cleaned.trim();
  }

  let truncated = false;
  if (!singleLine) {
    const lines = cleaned.split("\n");
    if (lines.length > MAX_SNIPPET_DISPLAY_LINES) {
      cleaned = lines.slice(0, MAX_SNIPPET_DISPLAY_LINES).join("\n");
      truncated = true;
    }
  }

  if (cleaned.length > maxChars) {
    // Slice without splitting a surrogate pair at the cutoff index.
    let end = maxChars;
    const codeBefore = cleaned.charCodeAt(end - 1);
    if (codeBefore >= 0xd800 && codeBefore <= 0xdbff) {
      end -= 1;
    }
    cleaned = singleLine && end > 1 ? `${cleaned.slice(0, end - 1)}…` : cleaned.slice(0, end);
    truncated = true;
  }

  return { text: cleaned, truncated };
}

function readOptionalString(
  source: Record<string, unknown>,
  key: string,
  maxChars: number,
  singleLine = true,
): { value: string; truncated: boolean } | undefined {
  const v = source[key];
  if (typeof v !== "string") return undefined;
  const safe = sanitizePreviewText(v, { singleLine, maxChars });
  return { value: safe.text, truncated: safe.truncated };
}

/**
 * Sanitize and normalize an `ApprovalGate.preview` object so untrusted fields,
 * control/bidi characters, and oversized snippets stay bounded across store transitions.
 */
export function sanitizeApprovalGatePreview(
  rawPreview: unknown,
): ApprovalGatePreview | undefined {
  if (!rawPreview || typeof rawPreview !== "object" || Array.isArray(rawPreview)) {
    return undefined;
  }
  const src = rawPreview as Record<string, unknown>;
  const out: ApprovalGatePreview = {};

  const stringSpecs: Array<[keyof ApprovalGatePreview & string, number, boolean]> = [
    ["action", 64, true],
    ["repo", 240, true],
    ["branch", 260, true],
    ["fromBranch", 260, true],
    ["path", 600, true],
    ["mode", 32, true],
    ["sha", 160, true],
    ["message", 600, true],
    ["contentSha256", 128, true],
    ["payloadSha256", 128, true],
    ["title", 400, true],
    ["head", 260, true],
    ["base", 260, true],
    ["headToBase", 540, true],
    ["allowlist", 64, true],
    ["command", 128, true],
    ["args", 300, true],
    ["cwd", 256, true],
    ["mcpServer", 64, true],
    ["mcpTool", 128, true],
    ["metadataHash", 128, true],
  ];

  for (const [key, limit, singleLine] of stringSpecs) {
    const entry = readOptionalString(src, key, limit, singleLine);
    if (entry !== undefined && entry.value.length > 0) {
      out[key] = entry.value;
    }
  }

  if (typeof src.contentBytes === "number" && Number.isFinite(src.contentBytes) && src.contentBytes >= 0) {
    out.contentBytes = Math.floor(src.contentBytes);
  }
  if (typeof src.draft === "boolean") {
    out.draft = src.draft;
  }

  let contentWasTruncated = src.truncated === true;
  const contentPrev = readOptionalString(src, "contentPreview", MAX_SNIPPET_DISPLAY_CHARS, false);
  if (contentPrev !== undefined) {
    out.contentPreview = contentPrev.value;
    contentWasTruncated = contentWasTruncated || contentPrev.truncated;
  }
  if (typeof src.truncated === "boolean" || contentWasTruncated) {
    out.truncated = contentWasTruncated;
  }

  let bodyWasTruncated = src.bodyTruncated === true;
  const bodyPrev = readOptionalString(src, "bodyPreview", MAX_SNIPPET_DISPLAY_CHARS, false);
  if (bodyPrev !== undefined) {
    out.bodyPreview = bodyPrev.value;
    bodyWasTruncated = bodyWasTruncated || bodyPrev.truncated;
  }
  if (typeof src.bodyTruncated === "boolean" || bodyWasTruncated) {
    out.bodyTruncated = bodyWasTruncated;
  }

  // Preserve compact primitive extension keys forward-compatibly without bloat.
  const knownKeys = new Set(Object.keys(out));
  for (const [key, val] of Object.entries(src)) {
    if (key in out || knownKeys.has(key)) continue;
    if (
      key === "contentBytes" ||
      key === "draft" ||
      key === "truncated" ||
      key === "bodyTruncated" ||
      key === "contentPreview" ||
      key === "bodyPreview" ||
      stringSpecs.some(([specKey]) => specKey === key)
    ) {
      continue;
    }
    if (typeof val === "string") {
      out[key] = sanitizePreviewText(val, { singleLine: true, maxChars: 240 }).text;
    } else if (typeof val === "number" && Number.isFinite(val)) {
      out[key] = val;
    } else if (typeof val === "boolean") {
      out[key] = val;
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Normalize an `ApprovalGate` before persisting it into Zustand state.
 * Gates without `preview` retain their original property shape unchanged.
 */
export function sanitizeApprovalGateForStore(gate: ApprovalGate): ApprovalGate {
  if (gate.preview === undefined) {
    return { ...gate };
  }
  const normalizedPreview = sanitizeApprovalGatePreview(gate.preview);
  if (!normalizedPreview) {
    const rest: ApprovalGate = { ...gate };
    delete rest.preview;
    return rest;
  }
  return { ...gate, preview: normalizedPreview };
}

export interface ApprovalPreviewField {
  key: string;
  label: string;
  value: string;
  dir: "ltr" | "rtl" | "auto";
  mono?: boolean;
}

export interface ApprovalPreviewViewModel {
  action: string | null;
  actionLabel: string;
  summary: string;
  fields: ApprovalPreviewField[];
  snippetLabel: string | null;
  snippet: string | null;
  snippetTruncated: boolean;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${formatBytes(bytes)} (${bytes} B)`;
}

function formatAllowlistLabel(value: string): string {
  if (value === "not configured") return "غير مقيّدة (not configured)";
  if (value === "configured (matched)") return "مفعّلة ومطابقة (configured)";
  if (value === "misconfigured") return "إعداد غير صالح (misconfigured)";
  return value;
}

function resolveActionLabel(action: string | null, mode?: string): string {
  if (action === "create_branch") return "إنشاء فرع جديد";
  if (action === "upsert_file") {
    if (mode === "update") return "تحديث ملف";
    if (mode === "create") return "إنشاء ملف";
    return "تعديل أو إنشاء ملف";
  }
  if (action === "create_pull_request") return "إنشاء طلب سحب (PR)";
  if (action === "terminal_exec") return "تنفيذ أمر طرفية معزول";
  if (action === "mcp_call") return "استدعاء أداة MCP معزولة";
  return "معاينة العملية";
}

/**
 * Map a sanitized `ApprovalGate.preview` into structured RTL-ready metadata rows
 * and a bounded LTR snippet without inventing fields absent from `preview`.
 */
export function buildApprovalPreviewViewModel(
  rawPreview?: ApprovalGatePreview | null,
): ApprovalPreviewViewModel | null {
  const preview = sanitizeApprovalGatePreview(rawPreview);
  if (!preview) return null;

  const hasKnownField =
    preview.action !== undefined ||
    preview.repo !== undefined ||
    preview.branch !== undefined ||
    preview.fromBranch !== undefined ||
    preview.path !== undefined ||
    preview.mode !== undefined ||
    preview.sha !== undefined ||
    preview.message !== undefined ||
    preview.contentBytes !== undefined ||
    preview.contentSha256 !== undefined ||
    preview.contentPreview !== undefined ||
    preview.truncated !== undefined ||
    preview.title !== undefined ||
    preview.head !== undefined ||
    preview.base !== undefined ||
    preview.headToBase !== undefined ||
    preview.draft !== undefined ||
    preview.bodyPreview !== undefined ||
    preview.bodyTruncated !== undefined ||
    preview.allowlist !== undefined;

  if (!hasKnownField) return null;

  const action = typeof preview.action === "string" ? preview.action : null;
  const actionLabel = resolveActionLabel(action, preview.mode);
  const byteSizeText =
    typeof preview.contentBytes === "number" ? formatByteSize(preview.contentBytes) : null;

  let summaryParts: string[] = [];
  if (action === "create_branch") {
    const refPart =
      preview.branch && preview.fromBranch
        ? `${preview.branch} <- ${preview.fromBranch}`
        : preview.branch ?? preview.fromBranch ?? "";
    summaryParts = [preview.repo ?? "", refPart];
  } else if (action === "upsert_file") {
    const loc =
      preview.repo && preview.branch
        ? `${preview.repo}@${preview.branch}`
        : preview.repo ?? preview.branch ?? "";
    summaryParts = [loc, preview.path ?? "", byteSizeText ?? ""];
  } else if (action === "create_pull_request") {
    const refs =
      preview.headToBase ??
      (preview.head && preview.base ? `${preview.head} -> ${preview.base}` : preview.head ?? preview.base ?? "");
    const draftNote =
      typeof preview.draft === "boolean" ? (preview.draft ? "مسودة" : "جاهز") : "";
    summaryParts = [preview.repo ?? "", refs, draftNote];
  } else if (action === "terminal_exec") {
    summaryParts = [
      typeof preview.command === "string" ? preview.command : "",
      typeof preview.args === "string" ? preview.args : "",
      typeof preview.cwd === "string" ? `cwd=${preview.cwd}` : "",
    ];
  } else if (action === "mcp_call") {
    summaryParts = [
      typeof preview.mcpServer === "string" && typeof preview.mcpTool === "string"
        ? `mcp.${preview.mcpServer}.${preview.mcpTool}`
        : typeof preview.mcpTool === "string"
          ? preview.mcpTool
          : "",
    ];
  } else {
    summaryParts = [
      preview.repo ?? "",
      preview.path ?? "",
      preview.branch ?? preview.headToBase ?? "",
      preview.title ?? "",
      byteSizeText ?? "",
    ];
  }

  const summary = summaryParts.filter((part) => part.length > 0).join(" · ") || actionLabel;

  const fields: ApprovalPreviewField[] = [];
  if (preview.repo) {
    fields.push({ key: "repo", label: "المستودع", value: preview.repo, dir: "ltr", mono: true });
  }
  if (preview.mode) {
    fields.push({
      key: "mode",
      label: "نوع التعديل",
      value:
        preview.mode === "update"
          ? "تحديث ملف موجود (update)"
          : preview.mode === "create"
            ? "إنشاء ملف جديد (create)"
            : preview.mode,
      dir: "auto",
    });
  }
  if (preview.branch) {
    fields.push({ key: "branch", label: "الفرع", value: preview.branch, dir: "ltr", mono: true });
  }
  if (preview.fromBranch) {
    fields.push({
      key: "fromBranch",
      label: "الفرع المصدر",
      value: preview.fromBranch,
      dir: "ltr",
      mono: true,
    });
  }
  if (preview.head) {
    fields.push({
      key: "head",
      label: "الفرع المصدر (head)",
      value: preview.head,
      dir: "ltr",
      mono: true,
    });
  }
  if (preview.base) {
    fields.push({
      key: "base",
      label: "الفرع الهدف (base)",
      value: preview.base,
      dir: "ltr",
      mono: true,
    });
  }
  if (preview.headToBase && !preview.head && !preview.base) {
    fields.push({
      key: "headToBase",
      label: "اتجاه الدمج",
      value: preview.headToBase,
      dir: "ltr",
      mono: true,
    });
  }
  if (typeof preview.draft === "boolean") {
    fields.push({
      key: "draft",
      label: "حالة الطلب",
      value: preview.draft ? "مسودة (draft: true)" : "عادي (draft: false)",
      dir: "auto",
    });
  }
  if (preview.title) {
    fields.push({ key: "title", label: "العنوان", value: preview.title, dir: "auto" });
  }
  if (preview.path) {
    fields.push({ key: "path", label: "المسار", value: preview.path, dir: "ltr", mono: true });
  }
  if (preview.message) {
    fields.push({
      key: "message",
      label: "رسالة الاعتماد",
      value: preview.message,
      dir: "auto",
    });
  }
  if (byteSizeText) {
    fields.push({
      key: "contentBytes",
      label: "الحجم",
      value: byteSizeText,
      dir: "ltr",
      mono: true,
    });
  }
  if (preview.sha) {
    fields.push({ key: "sha", label: "SHA الأساس", value: preview.sha, dir: "ltr", mono: true });
  }
  if (preview.contentSha256) {
    fields.push({
      key: "contentSha256",
      label: "بصمة SHA-256",
      value:
        preview.contentSha256.length > 16
          ? `${preview.contentSha256.slice(0, 16)}…`
          : preview.contentSha256,
      dir: "ltr",
      mono: true,
    });
  }
  if (preview.mcpServer) {
    fields.push({ key: "mcpServer", label: "خادم MCP", value: preview.mcpServer, dir: "ltr", mono: true });
  }
  if (preview.mcpTool) {
    fields.push({ key: "mcpTool", label: "أداة MCP", value: preview.mcpTool, dir: "ltr", mono: true });
  }
  if (preview.command) {
    fields.push({ key: "command", label: "الأمر", value: preview.command, dir: "ltr", mono: true });
  }
  if (preview.args) {
    fields.push({ key: "args", label: "المعاملات", value: preview.args, dir: "ltr", mono: true });
  }
  if (preview.cwd) {
    fields.push({ key: "cwd", label: "مجلد العمل", value: preview.cwd, dir: "ltr", mono: true });
  }
  if (preview.metadataHash) {
    fields.push({
      key: "metadataHash",
      label: "بصمة التعريف",
      value:
        preview.metadataHash.length > 16
          ? `${preview.metadataHash.slice(0, 16)}…`
          : preview.metadataHash,
      dir: "ltr",
      mono: true,
    });
  }
  if (preview.allowlist) {
    fields.push({
      key: "allowlist",
      label: "قائمة السماح",
      value: formatAllowlistLabel(preview.allowlist),
      dir: "auto",
    });
  }

  let snippetLabel: string | null = null;
  let snippet: string | null = null;
  let snippetTruncated = false;

  if (preview.contentPreview !== undefined) {
    snippetLabel = "معاينة محتوى الملف";
    snippet = preview.contentPreview;
    snippetTruncated = preview.truncated === true;
  } else if (preview.bodyPreview !== undefined) {
    snippetLabel = "معاينة وصف طلب السحب";
    snippet = preview.bodyPreview;
    snippetTruncated = preview.bodyTruncated === true;
  } else if (preview.truncated === true || preview.bodyTruncated === true) {
    snippetLabel =
      preview.bodyTruncated === true ? "معاينة وصف طلب السحب" : "معاينة محتوى الملف";
    snippet = "";
    snippetTruncated = true;
  }

  return {
    action,
    actionLabel,
    summary,
    fields,
    snippetLabel,
    snippet,
    snippetTruncated,
  };
}
