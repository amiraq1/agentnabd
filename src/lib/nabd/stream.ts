import { IDLE_TIMEOUT_MS } from "./catalog.ts";
import { NabdStreamError, type SseEvent } from "./sse-types.ts";

export { NabdStreamError, type SseEvent };

function firstString(...vals: unknown[]): string {
  for (const value of vals) if (typeof value === "string" && value) return value;
  return "";
}

function extractEmbeddedError(data: unknown): { message: string; code?: string; status?: number } | null {
  if (!data || typeof data !== "object") return null;
  const obj = data as Record<string, unknown>;
  if (obj.error !== undefined && obj.error !== null) {
    if (typeof obj.error === "string" && obj.error.trim()) {
      return { message: obj.error.trim(), code: "provider_error" };
    }
    if (typeof obj.error === "object") {
      const errObj = obj.error as Record<string, unknown>;
      const msg = firstString(errObj.message, errObj.detail, errObj.error);
      return {
        message: msg || "خطأ من مزوّد الخدمة أثناء البث",
        code: typeof errObj.code === "string" ? errObj.code : "provider_error",
        status: typeof errObj.status === "number" ? errObj.status : undefined,
      };
    }
  }
  if (obj.type === "error") {
    const msg = firstString(obj.message, obj.detail);
    return {
      message: msg || "خطأ من الخادم أثناء البث",
      code: typeof obj.code === "string" ? obj.code : "stream_error",
      status: typeof obj.status === "number" ? obj.status : undefined,
    };
  }
  return null;
}

/** Extract a text chunk from a JSON-encoded or plain-text SSE payload. */
export function extractDelta(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return raw;
  try {
    const data = JSON.parse(trimmed) as {
      type?: string;
      delta?: string | { text?: string };
      text?: string;
      content?: string;
      response?: string;
      choices?: { delta?: { content?: string }; text?: string }[];
    };
    const err = data.type === "tool_result" ? null : extractEmbeddedError(data);
    if (err) {
      throw new NabdStreamError(err.message, { code: err.code, status: err.status });
    }
    const choice = data.choices?.[0];
    const deltaText = typeof data.delta === "string" ? data.delta : data.delta?.text;
    return firstString(
      deltaText,
      data.text,
      data.content,
      data.response,
      choice?.delta?.content,
      choice?.text,
    );
  } catch (err) {
    if (err instanceof NabdStreamError) throw err;
    return raw;
  }
}

function isJsonText(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

function emitDataLines(dataLines: string[]): string[] {
  if (dataLines.length === 0) return [];
  if (dataLines.length === 1) {
    const delta = extractDelta(dataLines[0]!);
    return delta ? [delta] : [];
  }
  const joined = dataLines.join("\n");
  if (isJsonText(joined)) {
    const delta = extractDelta(joined);
    return delta ? [delta] : [];
  }
  const nonEmpty = dataLines.filter((line) => line.trim().length > 0);
  if (nonEmpty.length > 0 && nonEmpty.every(isJsonText)) {
    return nonEmpty.map(extractDelta).filter(Boolean);
  }
  return joined ? [joined] : [];
}

/**
 * Normalize SSE line endings (`\r\n` / `\r`) to `\n`.
 * During active streaming, a trailing `\r` is held back so a `\r\n` split across
 * chunks is not mistaken for a lone `\r` followed by `\n`.
 */
function normalizeSseBuffer(text: string, flush: boolean): string {
  const withCrLf = text.replace(/\r\n/g, "\n");
  return flush ? withCrLf.replace(/\r/g, "\n") : withCrLf.replace(/\r(?!$)/g, "\n");
}

function parseSseFrame(frame: string): { done: boolean; deltas: string[] } {
  const dataLines: string[] = [];
  for (const line of frame.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const afterColon = line.slice(5);
    const payload = afterColon.startsWith(" ") ? afterColon.slice(1) : afterColon;
    if (payload.trim() === "[DONE]") {
      return { done: true, deltas: emitDataLines(dataLines) };
    }
    dataLines.push(payload);
  }
  return { done: false, deltas: emitDataLines(dataLines) };
}

interface ParsedStructuredFrame {
  done: boolean;
  events: SseEvent[];
  sawOpenAiShape: boolean;
  sawFinishReason: boolean;
  malformedJson: boolean;
}

function parseStructuredPayload(raw: string): Omit<ParsedStructuredFrame, "done"> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { events: [], sawOpenAiShape: false, sawFinishReason: false, malformedJson: false };
  }
  if (trimmed[0] !== "{" && trimmed[0] !== "[") {
    return {
      events: [{ type: "delta", text: raw }],
      sawOpenAiShape: false,
      sawFinishReason: false,
      malformedJson: false,
    };
  }

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return { events: [], sawOpenAiShape: false, sawFinishReason: false, malformedJson: true };
  }

  if (typeof data.type === "string") {
    switch (data.type) {
      case "message_start":
      case "delta":
      case "agent_plan":
      case "tool_call":
      case "approval_required":
      case "approval_resolved":
      case "tool_result":
      case "error":
      case "done":
        return {
          events: [data as unknown as SseEvent],
          sawOpenAiShape: false,
          sawFinishReason: data.type === "done",
          malformedJson: false,
        };
      default:
        break;
    }
  }

  const embeddedErr = extractEmbeddedError(data);
  if (embeddedErr) {
    return {
      events: [
        {
          type: "error",
          code: embeddedErr.code ?? "provider_error",
          message: embeddedErr.message,
          status: embeddedErr.status,
          partial: true,
        },
      ],
      sawOpenAiShape: Array.isArray(data.choices),
      sawFinishReason: false,
      malformedJson: false,
    };
  }

  const choices = Array.isArray(data.choices)
    ? (data.choices as { delta?: { content?: string }; text?: string; finish_reason?: string | null }[])
    : null;
  const choice = choices?.[0];
  const deltaText =
    typeof data.delta === "string"
      ? data.delta
      : data.delta && typeof data.delta === "object"
        ? (data.delta as { text?: string }).text
        : undefined;
  const text = firstString(
    deltaText,
    data.text,
    data.content,
    data.response,
    choice?.delta?.content,
    choice?.text,
  );
  const finishReason = choice?.finish_reason ?? (typeof data.finish_reason === "string" ? data.finish_reason : null);

  return {
    events: text ? [{ type: "delta", text }] : [],
    sawOpenAiShape: Boolean(choices),
    sawFinishReason: Boolean(finishReason),
    malformedJson: false,
  };
}

function parseStructuredSseFrame(frame: string): ParsedStructuredFrame {
  const dataLines: string[] = [];
  for (const line of frame.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const afterColon = line.slice(5);
    const payload = afterColon.startsWith(" ") ? afterColon.slice(1) : afterColon;
    if (payload.trim() === "[DONE]") {
      const prior = dataLines.length > 0 ? parseStructuredPayload(dataLines.join("\n")) : null;
      const events = prior ? [...prior.events] : [];
      events.push({ type: "done", status: "completed", finishReason: "stop" });
      return {
        done: true,
        events,
        sawOpenAiShape: Boolean(prior?.sawOpenAiShape),
        sawFinishReason: true,
        malformedJson: Boolean(prior?.malformedJson),
      };
    }
    dataLines.push(payload);
  }

  if (dataLines.length === 0) {
    return { done: false, events: [], sawOpenAiShape: false, sawFinishReason: false, malformedJson: false };
  }
  if (dataLines.length === 1) {
    const res = parseStructuredPayload(dataLines[0]!);
    return { done: res.events.some((e) => e.type === "done"), ...res };
  }
  const joined = dataLines.join("\n");
  if (isJsonText(joined)) {
    const res = parseStructuredPayload(joined);
    return { done: res.events.some((e) => e.type === "done"), ...res };
  }
  const nonEmpty = dataLines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length > 0 && nonEmpty.every(isJsonText)) {
    const events: SseEvent[] = [];
    let sawOpenAiShape = false;
    let sawFinishReason = false;
    let done = false;
    for (const line of nonEmpty) {
      const res = parseStructuredPayload(line);
      events.push(...res.events);
      if (res.sawOpenAiShape) sawOpenAiShape = true;
      if (res.sawFinishReason) sawFinishReason = true;
      if (res.events.some((e) => e.type === "done")) done = true;
    }
    return { done, events, sawOpenAiShape, sawFinishReason, malformedJson: false };
  }

  return {
    done: false,
    events: joined ? [{ type: "delta", text: joined }] : [],
    sawOpenAiShape: false,
    sawFinishReason: false,
    malformedJson: false,
  };
}

async function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  return await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
    const onAbort = () => {
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Stream text chunks from either an SSE (`text/event-stream`) or plain-text HTTP
 * response body, handling CRLF frames, multi-line `data:` blocks, and trailing
 * data at EOF while rejecting promptly when `signal` aborts.
 */
export async function* readHttpStream(
  res: Response,
  signal: AbortSignal,
  onActivity?: () => void,
) {
  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  const sse = contentType.includes("text/event-stream");
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { done, value } = await readChunk(reader, signal);
      if (done) break;
      if (value && value.byteLength > 0) onActivity?.();
      buf += decoder.decode(value, { stream: true });
      if (!sse) {
        if (buf) {
          yield buf;
          buf = "";
        }
        continue;
      }
      buf = normalizeSseBuffer(buf, false);
      let sep = buf.indexOf("\n\n");
      while (sep !== -1) {
        const frame = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        const parsed = parseSseFrame(frame);
        for (const delta of parsed.deltas) yield delta;
        if (parsed.done) return;
        sep = buf.indexOf("\n\n");
      }
    }
    const tail = buf + decoder.decode();
    if (!tail) return;
    if (!sse) {
      yield tail;
      return;
    }
    const normalizedTail = normalizeSseBuffer(tail, true);
    for (const frame of normalizedTail.split("\n\n")) {
      if (!frame.trim()) continue;
      const parsed = parseSseFrame(frame);
      for (const delta of parsed.deltas) yield delta;
      if (parsed.done) return;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
  }
}

/**
 * قراءة بث SSE المنظم (`SseEvent`) أو نصوص SSE/عادية مع كشف أخطاء المزوّد والانقطاع المبتور.
 */
export async function* readStructuredStream(
  res: Response,
  signal: AbortSignal,
  onActivity?: () => void,
): AsyncGenerator<SseEvent> {
  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  const sse = contentType.includes("text/event-stream");
  if (!res.body) return;

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let sawStructuredStart = false;
  let sawOpenAiShape = false;
  let sawDone = false;
  let sawFinishReason = false;
  let sawAnyDelta = false;

  const handleFrame = (frame: string): SseEvent[] => {
    const parsed = parseStructuredSseFrame(frame);
    if (parsed.malformedJson) {
      throw new NabdStreamError("تعذّرت قراءة حزمة JSON غير مكتملة من البث.", {
        code: "malformed_frame",
        partial: sawAnyDelta,
      });
    }
    if (parsed.sawOpenAiShape) sawOpenAiShape = true;
    if (parsed.sawFinishReason) sawFinishReason = true;
    if (parsed.done) sawDone = true;

    for (const ev of parsed.events) {
      if (ev.type === "message_start") sawStructuredStart = true;
      if (ev.type === "delta" && ev.text) sawAnyDelta = true;
      if (ev.type === "done") sawDone = true;
      if (ev.type === "error") {
        throw new NabdStreamError(ev.message, {
          code: ev.code,
          status: ev.status,
          partial: Boolean(ev.partial || sawAnyDelta),
        });
      }
    }
    return parsed.events;
  };

  try {
    while (true) {
      const { done, value } = await readChunk(reader, signal);
      if (done) break;
      if (value && value.byteLength > 0) onActivity?.();
      buf += decoder.decode(value, { stream: true });
      if (!sse) {
        if (buf) {
          sawAnyDelta = true;
          yield { type: "delta", text: buf };
          buf = "";
        }
        continue;
      }
      buf = normalizeSseBuffer(buf, false);
      let sep = buf.indexOf("\n\n");
      while (sep !== -1) {
        const frame = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        if (frame.trim()) {
          for (const ev of handleFrame(frame)) {
            yield ev;
          }
          if (sawDone) return;
        }
        sep = buf.indexOf("\n\n");
      }
    }

    const tail = buf + decoder.decode();
    if (tail) {
      if (!sse) {
        sawAnyDelta = true;
        yield { type: "delta", text: tail };
        return;
      }
      const normalizedTail = normalizeSseBuffer(tail, true);
      for (const frame of normalizedTail.split("\n\n")) {
        if (!frame.trim()) continue;
        for (const ev of handleFrame(frame)) {
          yield ev;
        }
        if (sawDone) return;
      }
    }

    if (sse && ((sawStructuredStart && !sawDone) || (sawOpenAiShape && !sawDone && !sawFinishReason))) {
      throw new NabdStreamError("انقطع الاتصال بالخادم قبل اكتمال الرد (نهاية غير متوقعة).", {
        code: "unexpected_eof",
        partial: sawAnyDelta,
      });
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
  }
}

function idleTimeoutError(idleTimeoutMs: number): NabdStreamError {
  return new NabdStreamError(
    `انتهت مهلة الخمول (${Math.round(idleTimeoutMs / 1000)} ثانية) دون بيانات من الخادم`,
    { code: "idle_timeout", partial: true },
  );
}

async function readErrorText(res: Response, maxBytes = 4096): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const take = value.subarray(0, Math.min(value.byteLength, maxBytes - total));
      out += decoder.decode(take, { stream: true });
      total += take.byteLength;
      if (take.byteLength < value.byteLength) break;
    }
    out += decoder.decode();
  } catch {
    return out.trim();
  } finally {
    await reader.cancel().catch(() => {
      /* ignore */
    });
  }
  return out.trim();
}

export interface StreamEndpointOptions {
  endpoint: string;
  payload: unknown;
  signal: AbortSignal;
  idleTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * POST إلى `endpoint` وبث أحداث SSE المنظمة مع مراقب الخمول وإبراز رسالة خطأ الخادم الحقيقية.
 */
export async function* streamSseEvents(
  options: StreamEndpointOptions,
): AsyncGenerator<SseEvent> {
  const {
    endpoint,
    payload,
    signal,
    idleTimeoutMs = IDLE_TIMEOUT_MS,
    fetchImpl = fetch,
  } = options;
  const localCtl = new AbortController();
  const onParentAbort = () => localCtl.abort();
  if (signal.aborted) {
    localCtl.abort();
  } else {
    signal.addEventListener("abort", onParentAbort, { once: true });
  }

  let watchdog: ReturnType<typeof setTimeout> | null = null;
  let idle = false;
  const kick = () => {
    if (watchdog) clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      idle = true;
      localCtl.abort();
    }, idleTimeoutMs);
  };
  kick();

  try {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      signal: localCtl.signal,
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream, text/plain" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const bodyMsg = await readErrorText(res);
      const errMsg = bodyMsg ? `${bodyMsg} (HTTP ${res.status})` : `HTTP ${res.status}`;
      throw new NabdStreamError(errMsg, {
        code: res.status === 401 ? "unauthorized" : "http_error",
        status: res.status,
        partial: false,
      });
    }
    if (!res.body) {
      throw new NabdStreamError("الخادم لا يدعم البث التدريجي", { code: "no_body" });
    }
    kick();
    for await (const event of readStructuredStream(res, localCtl.signal, kick)) {
      yield event;
    }
    if (idle) throw idleTimeoutError(idleTimeoutMs);
  } catch (err) {
    if (idle) throw idleTimeoutError(idleTimeoutMs);
    throw err;
  } finally {
    if (watchdog) clearTimeout(watchdog);
    signal.removeEventListener("abort", onParentAbort);
  }
}

/**
 * POST a chat payload to `endpoint` and stream text chunks with a per-chunk
 * idle watchdog (`IDLE_TIMEOUT_MS`, 45s by default) and caller abort support.
 */
export async function* streamEndpoint(options: StreamEndpointOptions) {
  for await (const ev of streamSseEvents(options)) {
    if (ev.type === "delta" && ev.text) {
      yield ev.text;
    }
  }
}
