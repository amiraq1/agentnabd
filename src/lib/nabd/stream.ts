import { IDLE_TIMEOUT_MS } from "./catalog.ts";

function firstString(...vals: unknown[]): string {
  for (const value of vals) if (typeof value === "string" && value) return value;
  return "";
}

/** Extract a text chunk from a JSON-encoded or plain-text SSE payload. */
export function extractDelta(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return raw;
  try {
    const data = JSON.parse(trimmed) as {
      delta?: string | { text?: string };
      text?: string;
      content?: string;
      response?: string;
      choices?: { delta?: { content?: string }; text?: string }[];
    };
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
  } catch {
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

function idleTimeoutError(idleTimeoutMs: number): Error {
  return new Error(`انتهت مهلة الخمول (${Math.round(idleTimeoutMs / 1000)} ثانية) دون بيانات من الخادم`);
}

export interface StreamEndpointOptions {
  endpoint: string;
  payload: unknown;
  signal: AbortSignal;
  idleTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * POST a chat payload to `endpoint` and stream text chunks with a per-chunk
 * idle watchdog (`IDLE_TIMEOUT_MS`, 45s by default) and caller abort support.
 */
export async function* streamEndpoint(options: StreamEndpointOptions) {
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
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (!res.body) throw new Error("الخادم لا يدعم البث التدريجي");
    kick();
    for await (const chunk of readHttpStream(res, localCtl.signal, kick)) {
      if (chunk) yield chunk;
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
