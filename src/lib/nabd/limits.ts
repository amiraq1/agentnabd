/**
 * حدود السياق والبايتات والمُهل المشتركة بين العميل والخادم.
 * لا يحتوي هذا الملف على أي استيرادات خاصة بـ Node.js ليعمل بأمان في المتصفح والخادم.
 */

export const MAX_BODY_BYTES = 128 * 1024;
/** ميزانية آمنة لإجمالي الحمولة JSON قبل الإرسال لتجنب تجاوز 128 كيلوبايت بسبب الترميز أو التغليف. */
export const SAFE_PAYLOAD_BYTES = 116 * 1024;
export const MAX_TOTAL_INPUT_BYTES = 112 * 1024;

export const MAX_MESSAGES = 60;
export const MAX_MESSAGE_CHARS = 16_000;
export const MAX_SYSTEM_PROMPT_CHARS = 2_000;
export const MAX_PROJECT_NAME_CHARS = 80;
export const MAX_PROJECT_DESC_CHARS = 240;
export const MAX_ATTACHMENTS = 8;
export const MAX_ATTACHMENT_NAME_CHARS = 160;
export const MAX_ATTACHMENT_CHARS = 10_000;
export const MAX_TOTAL_INPUT_CHARS = 80_000;
export const MAX_OUTPUT_TOKENS = 2048;

export const RATE_LIMIT_WINDOW_MS = 60_000;
export const RATE_LIMIT_MAX_REQUESTS = 15;
export const RATE_LIMIT_MAX_KEYS = 2_000;

/** مهلات البث المفصولة (NABD-003). */
export const UPSTREAM_CONNECT_TIMEOUT_MS = 12_000;
export const UPSTREAM_TTFB_TIMEOUT_MS = 20_000;
export const STREAM_IDLE_TIMEOUT_MS = 45_000;
export const TOTAL_REQUEST_DEADLINE_MS = 300_000;

/** حدود محرك الوكيل (NABD-001). */
export const MAX_AGENT_LOOPS = 5;
export const MAX_AGENT_TOOL_CALLS = 12;
export const MAX_AGENT_CONCURRENCY = 3;
export const DEFAULT_TOOL_TIMEOUT_MS = 10_000;
export const MAX_TOOL_TIMEOUT_MS = 25_000;
export const MAX_TOOL_RESULT_BYTES = 8_192;
export const MAX_TOTAL_TOOL_OUTPUT_BYTES = 32_768;
export const MAX_TOOL_RETRIES_PER_CALL = 2;
export const MAX_AGENT_TOTAL_RETRIES = 4;
export const MAX_TOOL_REPAIR_ATTEMPTS = 2;
export const APPROVAL_TTL_MS = 5 * 60_000;
