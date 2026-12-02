import {
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_CHARS,
  MAX_ATTACHMENT_NAME_CHARS,
  MAX_MESSAGES,
  MAX_MESSAGE_CHARS,
  MAX_SYSTEM_PROMPT_CHARS,
  MAX_TOTAL_INPUT_BYTES,
  MAX_TOTAL_INPUT_CHARS,
  SAFE_PAYLOAD_BYTES,
} from "./limits.ts";

export interface ContextMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

export interface ContextAttachment {
  name: string;
  content: string;
}

export interface ContextBudgetInput {
  model: string;
  mode: "chat" | "agent";
  web?: boolean;
  tools?: string[];
  toolPolicies?: Record<string, "auto" | "ask" | "off">;
  project?: string | null;
  systemPrompt?: string;
  temperature?: number;
  /** Firecrawl API key (agent mode only); passes through to the server payload. */
  firecrawlApiKey?: string;
  /** Parallel MCP server URL (agent mode only); empty disables MCP search. */
  parallelMcpUrl?: string;
  attachments?: string[];
  attachmentContext?: ContextAttachment[];
  messages: ContextMessage[];
}

export interface ContextBudgetReport {
  truncated: boolean;
  droppedMessages: number;
  droppedAttachments: number;
  truncatedAttachments: string[];
  truncatedSystemPrompt: boolean;
  truncatedLatestMessage: boolean;
  originalBytes: number;
  finalBytes: number;
  notices: string[];
}

const encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  if (!text) return 0;
  return encoder.encode(text).byteLength;
}

/**
 * قصّ نص بأمان وفق حدود الأحرف وبايتات UTF-8 دون كسر أزواج البدائل (Unicode surrogate pairs)
 * أو الأحرف العربية متعددة البايتات.
 */
export function truncateUtf8Safe(
  text: string,
  maxChars: number,
  maxBytes = Number.POSITIVE_INFINITY,
): { text: string; truncated: boolean } {
  if (maxChars <= 0 || maxBytes <= 0) {
    return { text: "", truncated: text.length > 0 };
  }
  if (text.length <= maxChars && utf8ByteLength(text) <= maxBytes) {
    return { text, truncated: false };
  }

  let end = Math.min(text.length, maxChars);
  // تجنّب قطع High Surrogate عن Low Surrogate
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }

  let slice = text.slice(0, end);
  if (utf8ByteLength(slice) > maxBytes) {
    // Binary search largest valid prefix fitting maxBytes
    let lo = 0;
    let hi = end;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      let candidateEnd = mid;
      if (candidateEnd > 0 && candidateEnd < text.length) {
        const c = text.charCodeAt(candidateEnd - 1);
        if (c >= 0xd800 && c <= 0xdbff) candidateEnd -= 1;
      }
      if (utf8ByteLength(text.slice(0, candidateEnd)) <= maxBytes) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    let finalEnd = lo;
    if (finalEnd > 0 && finalEnd < text.length) {
      const c = text.charCodeAt(finalEnd - 1);
      if (c >= 0xd800 && c <= 0xdbff) finalEnd -= 1;
    }
    slice = text.slice(0, finalEnd);
  }

  return { text: slice, truncated: true };
}

function measureContentMetrics(
  systemPrompt: string,
  messages: ContextMessage[],
  attachments: ContextAttachment[],
): { chars: number; bytes: number } {
  let chars = systemPrompt.length;
  let bytes = utf8ByteLength(systemPrompt);
  for (const m of messages) {
    chars += m.content.length;
    bytes += utf8ByteLength(m.content);
  }
  for (const a of attachments) {
    chars += a.name.length + a.content.length;
    bytes += utf8ByteLength(a.name) + utf8ByteLength(a.content);
  }
  return { chars, bytes };
}

/**
 * حساب وتقليص ميزانية السياق قبل الإرسال للخادم (NABD-004):
 * - يراعي بايتات UTF-8 الفعلية للنص العربي والرموز، وحد الرسائل (60)، وحجم تعليمات النظام، والمرفقات.
 * - يحافظ على رسائل `system` وأدوار الرسائل وتسلسل الحوار وأحدث رسالة للمستخدم.
 * - يُعيد تقريراً واضحاً لإشعار المستخدم عند حدوث اقتطاع جوهري.
 */
export function budgetChatContext(
  input: ContextBudgetInput,
  limits?: {
    maxBodyBytes?: number;
    maxInputBytes?: number;
    maxInputChars?: number;
    maxMessages?: number;
    maxMessageChars?: number;
    maxSystemPromptChars?: number;
    maxAttachments?: number;
    maxAttachmentChars?: number;
  },
): {
  payload: ContextBudgetInput;
  report: ContextBudgetReport;
} {
  const maxBodyBytes = limits?.maxBodyBytes ?? SAFE_PAYLOAD_BYTES;
  const maxInputBytes = limits?.maxInputBytes ?? MAX_TOTAL_INPUT_BYTES;
  const maxInputChars = limits?.maxInputChars ?? MAX_TOTAL_INPUT_CHARS;
  const maxMessages = limits?.maxMessages ?? MAX_MESSAGES;
  const maxMessageChars = limits?.maxMessageChars ?? MAX_MESSAGE_CHARS;
  const maxSystemPromptChars = limits?.maxSystemPromptChars ?? MAX_SYSTEM_PROMPT_CHARS;
  const maxAttachments = limits?.maxAttachments ?? MAX_ATTACHMENTS;
  const maxAttachmentChars = limits?.maxAttachmentChars ?? MAX_ATTACHMENT_CHARS;

  const originalBytes = utf8ByteLength(JSON.stringify(input));

  // 1. System prompt
  const rawPrompt = (input.systemPrompt ?? "").trim();
  const promptTrim = truncateUtf8Safe(rawPrompt, maxSystemPromptChars, maxSystemPromptChars * 2);
  let systemPrompt = promptTrim.text;
  const truncatedSystemPrompt = promptTrim.truncated;

  // 2. Clean messages & preserve roles without mutating sequence
  const nonEmptyMessages: ContextMessage[] = input.messages
    .map((m) => ({ role: m.role, content: m.content.trim() }))
    .filter((m) => m.content.length > 0);

  let droppedMessages = 0;
  let truncatedLatestMessage = false;

  // Separate explicit system messages (rare) vs dialog messages while maintaining relative order
  const systemIndices = new Set<number>();
  nonEmptyMessages.forEach((m, idx) => {
    if (m.role === "system") systemIndices.add(idx);
  });

  // Bound per-message length first
  const perMessageBounded: ContextMessage[] = nonEmptyMessages.map((m, idx) => {
    const isLatestUser =
      m.role === "user" &&
      !nonEmptyMessages.slice(idx + 1).some((laterMsg) => laterMsg.role === "user");
    const trimmed = truncateUtf8Safe(m.content, maxMessageChars, maxInputBytes);
    if (trimmed.truncated && isLatestUser) {
      truncatedLatestMessage = true;
    }
    return { role: m.role, content: trimmed.text };
  });

  // Keep system messages + most recent dialog messages up to maxMessages
  let messages: ContextMessage[] = [...perMessageBounded];
  if (messages.length > maxMessages) {
    const systemMsgs = messages.filter((m) => m.role === "system");
    const nonSystem = messages.filter((m) => m.role !== "system");
    const allowedNonSystem = Math.max(1, maxMessages - systemMsgs.length);
    const keepStart = Math.max(0, nonSystem.length - allowedNonSystem);
    droppedMessages += keepStart;
    const keptNonSystem = nonSystem.slice(keepStart);
    // Avoid starting kept dialog with a dangling assistant turn if a user turn follows,
    // UNLESS dropping it would leave no messages.
    if (keptNonSystem.length > 1 && keptNonSystem[0]?.role === "assistant") {
      const hasLaterUser = keptNonSystem.some((m) => m.role === "user");
      if (hasLaterUser) {
        keptNonSystem.shift();
        droppedMessages += 1;
      }
    }
    messages = [...systemMsgs, ...keptNonSystem];
  }

  // 3. Attachments initial capping
  const rawAtts = input.attachmentContext ?? [];
  const droppedAttachments = Math.max(0, rawAtts.length - maxAttachments);
  const truncatedAttachmentsSet = new Set<string>();

  let attachments: ContextAttachment[] = rawAtts.slice(0, maxAttachments).map((a) => {
    const cleanName = truncateUtf8Safe(a.name.trim() || "file", MAX_ATTACHMENT_NAME_CHARS).text;
    const cleanContent = truncateUtf8Safe(a.content, maxAttachmentChars, maxAttachmentChars * 2);
    if (cleanContent.truncated) truncatedAttachmentsSet.add(cleanName);
    return { name: cleanName, content: cleanContent.text };
  });

  // Helper to check if current state fits ALL char, input-byte, and JSON payload byte budgets
  const buildCandidate = (): ContextBudgetInput => ({
    ...input,
    systemPrompt,
    attachmentContext: attachments,
    attachments: attachments.map((a) => a.name),
    messages,
  });

  const fitsBudgets = (): boolean => {
    const m = measureContentMetrics(systemPrompt, messages, attachments);
    if (m.chars > maxInputChars || m.bytes > maxInputBytes) return false;
    return utf8ByteLength(JSON.stringify(buildCandidate())) <= maxBodyBytes;
  };

  // 4. Trim oldest non-system dialog turns first (preserving system messages & latest user turn)
  while (!fitsBudgets()) {
    // Find oldest non-system message that is NOT the latest user message
    const latestUserIdx = (() => {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === "user") return i;
      }
      return -1;
    })();

    const droppableIdx = messages.findIndex(
      (m, idx) => m.role !== "system" && idx !== latestUserIdx && idx < latestUserIdx,
    );

    if (droppableIdx !== -1) {
      messages.splice(droppableIdx, 1);
      droppedMessages += 1;
      continue;
    }

    // Fallback when no non-system messages precede latestUserIdx (e.g. trailing turns or no user message)
    const trailingDroppableIdx = messages.findIndex(
      (m, idx) => m.role !== "system" && idx !== latestUserIdx,
    );
    if (trailingDroppableIdx !== -1) {
      messages.splice(trailingDroppableIdx, 1);
      droppedMessages += 1;
      continue;
    }

    // Also drop any trailing assistant messages after latest user only if needed? No,
    // latest turn is user; next shrink attachments proportionally!
    const nonEmptyAttIdx = attachments.findIndex((a) => a.content.length > 0);
    if (nonEmptyAttIdx !== -1) {
      // Shrink the largest attachment by half
      let largestIdx = 0;
      for (let i = 1; i < attachments.length; i += 1) {
        if (utf8ByteLength(attachments[i]!.content) > utf8ByteLength(attachments[largestIdx]!.content)) {
          largestIdx = i;
        }
      }
      const target = attachments[largestIdx]!;
      const curBytes = utf8ByteLength(target.content);
      if (curBytes > 0) {
        const nextBytes = curBytes <= 256 ? 0 : Math.floor(curBytes * 0.6);
        const shrunk = truncateUtf8Safe(target.content, target.content.length, nextBytes);
        attachments[largestIdx] = { ...target, content: shrunk.text };
        truncatedAttachmentsSet.add(target.name);
        continue;
      }
    }

    // If still too large, shrink systemPrompt if non-empty
    if (systemPrompt.length > 0) {
      const nextBytes = Math.floor(utf8ByteLength(systemPrompt) * 0.5);
      systemPrompt = nextBytes < 32 ? "" : truncateUtf8Safe(systemPrompt, systemPrompt.length, nextBytes).text;
      continue;
    }

    // Last resort: trim the latest user message on safe UTF-8 boundary so it still succeeds
    if (latestUserIdx !== -1) {
      const latest = messages[latestUserIdx]!;
      const curBytes = utf8ByteLength(latest.content);
      const nextBytes = Math.max(64, Math.floor(curBytes * 0.75));
      if (nextBytes < curBytes) {
        const shrunk = truncateUtf8Safe(latest.content, maxMessageChars, nextBytes);
        messages[latestUserIdx] = { ...latest, content: shrunk.text };
        truncatedLatestMessage = true;
        continue;
      }
    }

    // Extreme fallback: trim or drop oversized client-provided system messages if payload is still over budget
    const sysMsgIdx = messages.findIndex((m) => m.role === "system");
    if (sysMsgIdx !== -1) {
      const target = messages[sysMsgIdx]!;
      const curBytes = utf8ByteLength(target.content);
      const nextBytes = curBytes <= 128 ? 0 : Math.floor(curBytes * 0.5);
      if (nextBytes === 0) {
        messages.splice(sysMsgIdx, 1);
        droppedMessages += 1;
      } else {
        const shrunk = truncateUtf8Safe(target.content, target.content.length, nextBytes);
        messages[sysMsgIdx] = { ...target, content: shrunk.text };
      }
      continue;
    }

    break;
  }

  // Ensure empty-content attachments dropped cleanly if reduced to 0 after shrinking
  attachments = attachments.filter((a) => a.content.length > 0 || rawAtts.some((r) => r.name === a.name && r.content.length === 0));

  const finalPayload = buildCandidate();
  const finalBytes = utf8ByteLength(JSON.stringify(finalPayload));

  const notices: string[] = [];
  if (droppedMessages > 0) {
    notices.push(`تم اختصار ${droppedMessages} رسالة قديمة للحفاظ على حد السياق (${finalBytes} بايت)`);
  }
  if (truncatedAttachmentsSet.size > 0 || droppedAttachments > 0) {
    notices.push("تم تقليص جزء من المرفقات لتناسب حد البايتات UTF-8");
  }
  if (truncatedSystemPrompt) {
    notices.push("تم تقليص التعليمات العامة للحد المسموح");
  }
  if (truncatedLatestMessage) {
    notices.push("تم اختصار جزء من الرسالة الأخيرة لتوافق حد الطلب");
  }

  const truncated =
    droppedMessages > 0 ||
    droppedAttachments > 0 ||
    truncatedAttachmentsSet.size > 0 ||
    truncatedSystemPrompt ||
    truncatedLatestMessage;

  return {
    payload: finalPayload,
    report: {
      truncated,
      droppedMessages,
      droppedAttachments,
      truncatedAttachments: [...truncatedAttachmentsSet],
      truncatedSystemPrompt,
      truncatedLatestMessage,
      originalBytes,
      finalBytes,
      notices,
    },
  };
}
