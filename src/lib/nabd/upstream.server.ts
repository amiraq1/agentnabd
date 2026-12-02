import { randomUUID } from "node:crypto";
import { sanitizeErrorText } from "./chat.server.ts";
import {
  STREAM_IDLE_TIMEOUT_MS,
  TOTAL_REQUEST_DEADLINE_MS,
  UPSTREAM_CONNECT_TIMEOUT_MS,
  UPSTREAM_TTFB_TIMEOUT_MS,
} from "./limits.ts";
import { formatSseEvent } from "./sse-types.ts";

const MAX_UPSTREAM_SSE_BUFFER_CHARS = 2 * 1024 * 1024;

export interface UpstreamTimeouts {
  connectTimeoutMs?: number;
  ttfbTimeoutMs?: number;
  idleTimeoutMs?: number;
  totalDeadlineMs?: number;
}

export interface UpstreamAttemptTarget {
  url: string;
  provider: string;
  model: string;
  requestedModel: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export interface ParsedProviderChunk {
  deltas: string[];
  toolCallDeltas: {
    index: number;
    id?: string;
    name?: string;
    argumentsDelta?: string;
  }[];
  finishReason?: string;
  providerError?: { message: string; status?: number; code?: string };
  sawDone: boolean;
  /** True if frame looked like JSON (even malformed/unparseable). */
  malformedJson?: boolean;
}

function firstNonEmptyString(...vals: unknown[]): string {
  for (const v of vals) if (typeof v === "string" && v.length > 0) return v;
  return "";
}

export function extractProviderError(data: unknown): { message: string; status?: number; code?: string } | null {
  if (!data || typeof data !== "object") return null;
  const obj = data as Record<string, unknown>;

  if (obj.error !== undefined && obj.error !== null) {
    if (typeof obj.error === "string" && obj.error.trim()) {
      return { message: sanitizeErrorText(obj.error), code: "provider_error" };
    }
    if (typeof obj.error === "object") {
      const errObj = obj.error as Record<string, unknown>;
      const msg = firstNonEmptyString(errObj.message, errObj.detail, errObj.error);
      const status =
        typeof errObj.status === "number"
          ? errObj.status
          : typeof errObj.code === "number"
            ? errObj.code
            : undefined;
      const code = typeof errObj.code === "string" ? errObj.code : typeof errObj.type === "string" ? errObj.type : "provider_error";
      return {
        message: sanitizeErrorText(msg || "خطأ من مزوّد الخدمة أثناء البث."),
        status,
        code,
      };
    }
  }

  if (obj.type === "error") {
    const msg = firstNonEmptyString(obj.message, obj.detail);
    return {
      message: sanitizeErrorText(msg || "خطأ من مزوّد الخدمة أثناء البث."),
      status: typeof obj.status === "number" ? obj.status : undefined,
      code: typeof obj.code === "string" ? obj.code : "provider_error",
    };
  }

  return null;
}

/**
 * تحليل حمولة سطر `data:` من مزوّد متوافق مع OpenAI أو بث نصي مباشر.
 */
export function parseUpstreamDataPayload(raw: string): Omit<ParsedProviderChunk, "sawDone"> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { deltas: [], toolCallDeltas: [] };
  }

  if (trimmed[0] !== "{" && trimmed[0] !== "[") {
    return { deltas: [raw], toolCallDeltas: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { deltas: [], toolCallDeltas: [], malformedJson: true };
  }

  const providerError = extractProviderError(parsed);
  if (providerError) {
    return { deltas: [], toolCallDeltas: [], providerError };
  }

  const data = parsed as {
    delta?: string | { text?: string };
    text?: string;
    content?: string;
    response?: string;
    finish_reason?: string | null;
    choices?: {
      delta?: {
        content?: string | null;
        tool_calls?: {
          index?: number;
          id?: string;
          function?: { name?: string; arguments?: string };
        }[];
      };
      message?: {
        content?: string | null;
        tool_calls?: {
          id?: string;
          function?: { name?: string; arguments?: string };
        }[];
      };
      text?: string;
      finish_reason?: string | null;
    }[];
  };

  const choice = data.choices?.[0];
  const deltaText = typeof data.delta === "string" ? data.delta : data.delta?.text;
  const text = firstNonEmptyString(
    deltaText,
    data.text,
    data.content,
    data.response,
    choice?.delta?.content ?? undefined,
    choice?.message?.content ?? undefined,
    choice?.text,
  );

  const toolCallDeltas: ParsedProviderChunk["toolCallDeltas"] = [];
  const rawCalls = choice?.delta?.tool_calls ?? choice?.message?.tool_calls;
  if (Array.isArray(rawCalls)) {
    rawCalls.forEach((tc, idx) => {
      toolCallDeltas.push({
        index: typeof (tc as { index?: number }).index === "number" ? (tc as { index: number }).index : idx,
        id: tc.id,
        name: tc.function?.name,
        argumentsDelta: tc.function?.arguments,
      });
    });
  }

  const finishReason = choice?.finish_reason ?? data.finish_reason ?? undefined;

  return {
    deltas: text ? [text] : [],
    toolCallDeltas,
    finishReason: finishReason || undefined,
  };
}

function normalizeSseBuffer(text: string, flush: boolean): string {
  const withCrLf = text.replace(/\r\n/g, "\n");
  return flush ? withCrLf.replace(/\r/g, "\n") : withCrLf.replace(/\r(?!$)/g, "\n");
}

function parseSseFrame(frame: string): ParsedProviderChunk {
  const dataLines: string[] = [];
  for (const line of frame.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const afterColon = line.slice(5);
    const payload = afterColon.startsWith(" ") ? afterColon.slice(1) : afterColon;
    if (payload.trim() === "[DONE]") {
      const partial = dataLines.length > 0 ? parseUpstreamDataPayload(dataLines.join("\n")) : { deltas: [], toolCallDeltas: [] };
      return { ...partial, sawDone: true };
    }
    dataLines.push(payload);
  }
  if (dataLines.length === 0) {
    return { deltas: [], toolCallDeltas: [], sawDone: false };
  }
  const joined = dataLines.join("\n");
  return { ...parseUpstreamDataPayload(joined), sawDone: false };
}

/**
 * قراءة دفعة واحدة من `ReadableStreamDefaultReader` مع قطع فوري عند إجهاض `signal`
 * حتى لا تتعلق القراءة بانتظار دفعة جديدة من المزوّد عند الإلغاء أو انتهاء المهلة.
 */
export async function readStreamChunkWithSignal(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!signal) {
    return await reader.read();
  }
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("Aborted", "AbortError");
  }
  return await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException("Aborted", "AbortError"),
      );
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
 * قراءة رسالة الخطأ من جسم استجابة فاشلة ضمن حد 4 كيلوبايت مع إغلاق/إلغاء الـ Stream حتماً.
 */
export async function readBoundedErrorBody(
  res: Response,
  maxBytes = 4096,
  signal?: AbortSignal,
): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await readStreamChunkWithSignal(reader, signal);
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const take = Math.min(value.byteLength, maxBytes - total);
      chunks.push(value.subarray(0, take));
      total += take;
      if (take < value.byteLength) break;
    }
  } catch {
    return "";
  } finally {
    await reader.cancel().catch(() => {
      /* ignore */
    });
  }

  const raw = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)))
    .toString("utf8")
    .trim();
  if (!raw) return "";

  try {
    const parsed = JSON.parse(raw) as unknown;
    const extracted = extractProviderError(parsed);
    if (extracted?.message) return extracted.message;
    if (typeof parsed === "object" && parsed !== null) {
      const obj = parsed as Record<string, unknown>;
      const msg = firstNonEmptyString(obj.message, obj.detail);
      if (msg) return sanitizeErrorText(msg);
    }
  } catch {
    // Plain text error body
  }
  return sanitizeErrorText(raw);
}

export function isNonRetryableStatus(status: number): boolean {
  return status === 400 || status === 401 || status === 403 || status === 422;
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * قراءة استجابة SSE أو نص صريح من المزوّد مع فصل المهلات:
 * - connectTimeoutMs: للاتصال ورؤوس HTTP فقط.
 * - ttfbTimeoutMs: لأول إطار بيانات قبل التزام الاستجابة للمستخدم.
 * - idleTimeoutMs: مهلة الخمول بين كل حزمة بيانات والأخرى (تتجدد باستمرار).
 * - totalDeadlineMs: السقف الأقصى الكلي للطلب.
 */
export async function openUpstreamWithFallback(options: {
  targets: UpstreamAttemptTarget[];
  allowFallback: boolean;
  clientSignal: AbortSignal;
  fetchImpl?: typeof fetch;
  timeouts?: UpstreamTimeouts;
  requestId?: string;
}): Promise<
  | { ok: true; response: Response; provider: string; model: string; fallback: boolean }
  | { ok: false; status: number; message: string; aborted?: boolean }
> {
  const {
    targets,
    allowFallback,
    clientSignal,
    fetchImpl = fetch,
    requestId = randomUUID(),
  } = options;
  const connectTimeoutMs = options.timeouts?.connectTimeoutMs ?? UPSTREAM_CONNECT_TIMEOUT_MS;
  const ttfbTimeoutMs = options.timeouts?.ttfbTimeoutMs ?? UPSTREAM_TTFB_TIMEOUT_MS;
  const idleTimeoutMs = options.timeouts?.idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS;
  const totalDeadlineMs = options.timeouts?.totalDeadlineMs ?? TOTAL_REQUEST_DEADLINE_MS;

  const totalCtl = new AbortController();
  const totalTimer = setTimeout(() => {
    totalCtl.abort(new Error("انتهى السقف الزمني الأقصى للطلب."));
  }, totalDeadlineMs);
  const onClientAbort = () => totalCtl.abort(clientSignal.reason);
  if (clientSignal.aborted) {
    clearTimeout(totalTimer);
    return { ok: false, status: 499, message: "تم إلغاء الطلب من العميل.", aborted: true };
  }
  clientSignal.addEventListener("abort", onClientAbort, { once: true });

  let lastStatus = 503;
  let lastErrorMessage = "تعذّر الاتصال بالنموذج حالياً — جرّب بعد قليل.";
  const primaryModel = targets[0]?.model ?? "";
  let fallbackReason: string | undefined;

  const cleanupTotal = () => {
    clearTimeout(totalTimer);
    clientSignal.removeEventListener("abort", onClientAbort);
  };

  for (let i = 0; i < targets.length; i += 1) {
    const target = targets[i]!;
    if (i > 0 && !allowFallback) break;
    if (clientSignal.aborted) {
      cleanupTotal();
      return { ok: false, status: 499, message: "تم إلغاء الطلب من العميل.", aborted: true };
    }
    if (totalCtl.signal.aborted) {
      lastStatus = 504;
      lastErrorMessage = "انتهى الوقت الإجمالي المسموح للطلب قبل بدء الاستجابة.";
      break;
    }

    // 1. Phase 1: Connection + HTTP Response Headers (connectTimeoutMs)
    const attemptCtl = new AbortController();
    const onTotalAbortAttempt = () => attemptCtl.abort(totalCtl.signal.reason);
    if (totalCtl.signal.aborted) {
      attemptCtl.abort(totalCtl.signal.reason);
    } else {
      totalCtl.signal.addEventListener("abort", onTotalAbortAttempt, { once: true });
    }

    let connectTimedOut = false;
    const connectTimer = setTimeout(() => {
      connectTimedOut = true;
      attemptCtl.abort(new Error("connect_timeout"));
    }, connectTimeoutMs);

    let upstream: Response;
    try {
      upstream = await fetchImpl(target.url, {
        method: "POST",
        headers: target.headers,
        body: JSON.stringify(target.body),
        signal: attemptCtl.signal,
      });
    } catch (err) {
      clearTimeout(connectTimer);
      totalCtl.signal.removeEventListener("abort", onTotalAbortAttempt);
      if (clientSignal.aborted) {
        cleanupTotal();
        return { ok: false, status: 499, message: "تم إلغاء الطلب من العميل.", aborted: true };
      }
      if (totalCtl.signal.aborted) {
        lastStatus = 504;
        lastErrorMessage = "انتهى الوقت الإجمالي المسموح للطلب قبل بدء الاستجابة.";
        break;
      }
      lastStatus = connectTimedOut ? 504 : 503;
      const errMsg = err instanceof Error ? err.message : String(err);
      lastErrorMessage = connectTimedOut
        ? `انتهت مهلة الاتصال بالنموذج (${Math.round(connectTimeoutMs / 1000)} ثانية).`
        : `تعذّر الاتصال بمزوّد الخدمة: ${sanitizeErrorText(errMsg)}`;
      fallbackReason = lastErrorMessage;
      console.error("[upstream] Connection phase failed", {
        provider: target.provider,
        model: target.model,
        connectTimedOut,
        error: errMsg,
      });
      if (!allowFallback) break;
      continue;
    }

    // تم فتح الاتصال واستلام الترويسات — ألغِ مؤقت الاتصال فوراً حتى لا يقطع البث اللاحق!
    clearTimeout(connectTimer);

    if (!upstream.ok || !upstream.body) {
      const upstreamStatus = upstream.status || 502;
      const bodyMsg = await readBoundedErrorBody(upstream, 4096, totalCtl.signal);
      totalCtl.signal.removeEventListener("abort", onTotalAbortAttempt);

      if (clientSignal.aborted) {
        cleanupTotal();
        return { ok: false, status: 499, message: "تم إلغاء الطلب من العميل.", aborted: true };
      }
      if (totalCtl.signal.aborted) {
        lastStatus = 504;
        lastErrorMessage = "انتهى الوقت الإجمالي المسموح للطلب قبل بدء الاستجابة.";
        break;
      }

      lastStatus = upstreamStatus;
      lastErrorMessage = bodyMsg
        ? `خطأ من المزوّد (${upstreamStatus}): ${bodyMsg}`
        : `أرجع المزوّد خطأ (HTTP ${upstreamStatus}).`;
      fallbackReason = lastErrorMessage;

      console.error("[upstream] Non-OK status", {
        provider: target.provider,
        model: target.model,
        status: upstreamStatus,
        message: bodyMsg,
      });

      // لا تعاود عند أخطاء المصادقة أو المعاملات غير الصحيحة!
      if (isNonRetryableStatus(upstreamStatus)) {
        cleanupTotal();
        const mappedStatus =
          upstreamStatus === 400 || upstreamStatus === 422 ? 400 : 502;
        return {
          ok: false,
          status: mappedStatus,
          message: lastErrorMessage,
        };
      }

      if (!allowFallback || !isRetryableStatus(upstreamStatus)) {
        cleanupTotal();
        return { ok: false, status: upstreamStatus >= 500 ? 503 : upstreamStatus, message: lastErrorMessage };
      }
      continue;
    }

    // 2. Phase 2: Time To First Byte (TTFB) — اقرأ أول إطار قبل الالتزام بـ HTTP 200
    // هذا يضمن: (أ) فصل مهلة TTFB عن البث الطويل، (ب) عدم التبديل بعد إرسال أول بايت للمستخدم،
    // (ج) التقاط الأخطاء الفورية داخل 200 SSE قبل بدء الإرسال.
    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    const contentType = (upstream.headers.get("content-type") || "").toLowerCase();
    const isSse = contentType.includes("text/event-stream");

    let ttfbTimedOut = false;
    const ttfbTimer = setTimeout(() => {
      ttfbTimedOut = true;
      attemptCtl.abort(new Error("ttfb_timeout"));
    }, ttfbTimeoutMs);

    let sseBuffer = "";
    let sawFirstFrame = false;
    let sawDone = false;
    let sawFinishReason = false;
    let sawJsonMode = false;
    const initialEvents: string[] = [];
    let preStreamError: { status: number; message: string; retryable: boolean } | null = null;

    try {
      while (!sawFirstFrame) {
        const { done, value } = await readStreamChunkWithSignal(reader, attemptCtl.signal);
        if (done) {
          const tail = sseBuffer + decoder.decode();
          if (isSse && tail.trim()) {
            const norm = normalizeSseBuffer(tail, true);
            for (const frame of norm.split("\n\n")) {
              if (!frame.trim()) continue;
              if (frame.includes("data: {") || frame.includes("data:{")) {
                sawJsonMode = true;
              }
              const parsed = parseSseFrame(frame);
              if (parsed.providerError) {
                const st = parsed.providerError.status ?? 502;
                preStreamError = {
                  status: st,
                  message: `خطأ من المزوّد: ${parsed.providerError.message}`,
                  retryable: !isNonRetryableStatus(st),
                };
                break;
              }
              if (parsed.malformedJson) {
                preStreamError = {
                  status: 502,
                  message: "أرسل المزوّد بيانات JSON غير مكتملة قبل إغلاق البث.",
                  retryable: true,
                };
                break;
              }
              for (const d of parsed.deltas) {
                initialEvents.push(formatSseEvent({ type: "delta", text: d }));
                sawFirstFrame = true;
              }
              if (parsed.finishReason) sawFinishReason = true;
              if (parsed.sawDone) {
                sawDone = true;
                sawFirstFrame = true;
                break;
              }
            }
          } else if (!isSse && tail) {
            initialEvents.push(formatSseEvent({ type: "delta", text: tail }));
            sawFirstFrame = true;
            sawDone = true;
          }
          if (!sawFirstFrame && !preStreamError) {
            preStreamError = {
              status: 502,
              message: "أغلق المزوّد الاتصال دون إرسال أي محتوى.",
              retryable: true,
            };
          }
          break;
        }

        if (!value || value.byteLength === 0) continue;
        sseBuffer += decoder.decode(value, { stream: true });

        if (!isSse) {
          if (sseBuffer) {
            initialEvents.push(formatSseEvent({ type: "delta", text: sseBuffer }));
            sseBuffer = "";
            sawFirstFrame = true;
          }
          continue;
        }

        if (sseBuffer.length > MAX_UPSTREAM_SSE_BUFFER_CHARS) {
          preStreamError = {
            status: 502,
            message: "تجاوزت حزمة البث الأولى من المزوّد الحد المسموح.",
            retryable: true,
          };
          break;
        }

        sseBuffer = normalizeSseBuffer(sseBuffer, false);
        let sep = sseBuffer.indexOf("\n\n");
        while (sep !== -1) {
          const frame = sseBuffer.slice(0, sep);
          sseBuffer = sseBuffer.slice(sep + 2);
          if (!frame.trim()) {
            sep = sseBuffer.indexOf("\n\n");
            continue;
          }
          if (frame.includes("data: {") || frame.includes("data:{")) {
            sawJsonMode = true;
          }
          const parsed = parseSseFrame(frame);
          if (parsed.providerError) {
            const st = parsed.providerError.status ?? 502;
            preStreamError = {
              status: st,
              message: `خطأ من المزوّد: ${parsed.providerError.message}`,
              retryable: !isNonRetryableStatus(st),
            };
            break;
          }
          if (parsed.malformedJson) {
            preStreamError = {
              status: 502,
              message: "تعذّرت قراءة استجابة المزوّد (JSON غير صالح).",
              retryable: true,
            };
            break;
          }
          for (const d of parsed.deltas) {
            initialEvents.push(formatSseEvent({ type: "delta", text: d }));
            sawFirstFrame = true;
          }
          if (parsed.finishReason) sawFinishReason = true;
          if (parsed.sawDone) {
            sawDone = true;
            sawFirstFrame = true;
            break;
          }
          sep = sseBuffer.indexOf("\n\n");
        }
        if (preStreamError) break;
      }
    } catch (err) {
      clearTimeout(ttfbTimer);
      await reader.cancel().catch(() => {
        /* ignore */
      });
      totalCtl.signal.removeEventListener("abort", onTotalAbortAttempt);

      if (clientSignal.aborted) {
        cleanupTotal();
        return { ok: false, status: 499, message: "تم إلغاء الطلب من العميل.", aborted: true };
      }
      if (totalCtl.signal.aborted) {
        lastStatus = 504;
        lastErrorMessage = "انتهى الوقت الإجمالي المسموح للطلب قبل بدء الاستجابة.";
        break;
      }
      lastStatus = ttfbTimedOut ? 504 : 502;
      lastErrorMessage = ttfbTimedOut
        ? `تجاوز المزوّد مهلة انتظار أول استجابة (${Math.round(ttfbTimeoutMs / 1000)} ثانية).`
        : `انقطع الاتصال أثناء انتظار أول استجابة: ${sanitizeErrorText(err instanceof Error ? err.message : String(err))}`;
      fallbackReason = lastErrorMessage;
      if (!allowFallback) break;
      continue;
    }

    // اكتملت مرحلة TTFB — ألغِ مؤقت TTFB نهائياً حتى لا يقطع البث النشط بعد 20 ثانية!
    clearTimeout(ttfbTimer);

    if (preStreamError) {
      await reader.cancel().catch(() => {
        /* ignore */
      });
      totalCtl.signal.removeEventListener("abort", onTotalAbortAttempt);
      lastStatus = preStreamError.status;
      lastErrorMessage = preStreamError.message;
      fallbackReason = preStreamError.message;
      if (!allowFallback || !preStreamError.retryable) {
        cleanupTotal();
        return {
          ok: false,
          status: isNonRetryableStatus(preStreamError.status) ? (preStreamError.status === 400 || preStreamError.status === 422 ? 400 : 502) : 503,
          message: preStreamError.message,
        };
      }
      continue;
    }

    // 3. Phase 3: Active Streaming (idleTimeoutMs + totalDeadlineMs فقط — لا fallback بعد الآن!)
    const isFallback = i > 0;
    const encoder = new TextEncoder();
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let streamClosed = false;
    let terminalEmitted = false;

    const outStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let idleTimedOut = false;

        const resetIdle = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            idleTimedOut = true;
            attemptCtl.abort(new Error("idle_timeout"));
          }, idleTimeoutMs);
        };

        const emit = (str: string) => {
          if (streamClosed) return;
          try {
            controller.enqueue(encoder.encode(str));
          } catch {
            streamClosed = true;
          }
        };

        const emitTerminalAndClose = (
          ev: Parameters<typeof formatSseEvent>[0],
        ) => {
          if (!streamClosed && !terminalEmitted) {
            terminalEmitted = true;
            try {
              controller.enqueue(encoder.encode(formatSseEvent(ev)));
            } catch {
              streamClosed = true;
            }
          }
          if (!streamClosed) {
            streamClosed = true;
            try {
              controller.close();
            } catch {
              /* already closed/cancelled */
            }
          }
        };

        const closeQuietly = () => {
          if (streamClosed) return;
          streamClosed = true;
          try {
            controller.close();
          } catch {
            /* already closed/cancelled */
          }
        };

        try {
          emit(
            formatSseEvent({
              type: "message_start",
              requestId,
              provider: target.provider,
              model: target.model,
              requestedModel: target.requestedModel,
              fallback: isFallback,
              ...(isFallback ? { fallbackFrom: primaryModel, fallbackReason } : {}),
            }),
          );
          for (const ev of initialEvents) {
            emit(ev);
          }

          if (sawDone) {
            emitTerminalAndClose({ type: "done", status: "completed", finishReason: "stop" });
            return;
          }

          resetIdle();

          while (true) {
            const { done, value } = await readStreamChunkWithSignal(reader, attemptCtl.signal);
            if (done) break;
            if (value && value.byteLength > 0) {
              resetIdle();
              sseBuffer += decoder.decode(value, { stream: true });

              if (!isSse) {
                if (sseBuffer) {
                  emit(formatSseEvent({ type: "delta", text: sseBuffer }));
                  sseBuffer = "";
                }
                continue;
              }

              if (sseBuffer.length > MAX_UPSTREAM_SSE_BUFFER_CHARS) {
                emitTerminalAndClose({
                  type: "error",
                  code: "frame_too_large",
                  message: "تجاوزت حزمة البث من المزوّد الحد المسموح.",
                  partial: true,
                });
                return;
              }

              sseBuffer = normalizeSseBuffer(sseBuffer, false);
              let sep = sseBuffer.indexOf("\n\n");
              while (sep !== -1) {
                const frame = sseBuffer.slice(0, sep);
                sseBuffer = sseBuffer.slice(sep + 2);
                if (!frame.trim()) {
                  sep = sseBuffer.indexOf("\n\n");
                  continue;
                }
                if (frame.includes("data: {") || frame.includes("data:{")) {
                  sawJsonMode = true;
                }
                const parsed = parseSseFrame(frame);
                if (parsed.providerError) {
                  emitTerminalAndClose({
                    type: "error",
                    code: parsed.providerError.code ?? "provider_error",
                    message: parsed.providerError.message,
                    partial: true,
                    status: parsed.providerError.status,
                  });
                  return;
                }
                if (parsed.malformedJson) {
                  emitTerminalAndClose({
                    type: "error",
                    code: "malformed_frame",
                    message: "تعذّرت قراءة جزء من استجابة المزوّد (JSON مبتور).",
                    partial: true,
                  });
                  return;
                }
                for (const d of parsed.deltas) {
                  emit(formatSseEvent({ type: "delta", text: d }));
                }
                if (parsed.finishReason) sawFinishReason = true;
                if (parsed.sawDone) {
                  sawDone = true;
                  emitTerminalAndClose({
                    type: "done",
                    status: "completed",
                    finishReason: parsed.finishReason ?? "stop",
                  });
                  return;
                }
                sep = sseBuffer.indexOf("\n\n");
              }
            }
          }

          // EOF processing
          const tail = sseBuffer + decoder.decode();
          if (isSse && tail.trim()) {
            const norm = normalizeSseBuffer(tail, true);
            for (const frame of norm.split("\n\n")) {
              if (!frame.trim()) continue;
              if (frame.includes("data: {") || frame.includes("data:{")) {
                sawJsonMode = true;
              }
              const parsed = parseSseFrame(frame);
              if (parsed.providerError) {
                emitTerminalAndClose({
                  type: "error",
                  code: parsed.providerError.code ?? "provider_error",
                  message: parsed.providerError.message,
                  partial: true,
                  status: parsed.providerError.status,
                });
                return;
              }
              if (parsed.malformedJson) {
                emitTerminalAndClose({
                  type: "error",
                  code: "truncated_frame",
                  message: "انقطع البث وسط حزمة JSON غير مكتملة.",
                  partial: true,
                });
                return;
              }
              for (const d of parsed.deltas) {
                emit(formatSseEvent({ type: "delta", text: d }));
              }
              if (parsed.finishReason) sawFinishReason = true;
              if (parsed.sawDone) {
                sawDone = true;
                break;
              }
            }
          } else if (!isSse && tail) {
            emit(formatSseEvent({ type: "delta", text: tail }));
          }

          // في وضع JSON SSE: إغلاق الاتصال دون [DONE] ودون finish_reason دليل على انقطاع مبتور!
          if (isSse && sawJsonMode && !sawDone && !sawFinishReason) {
            emitTerminalAndClose({
              type: "error",
              code: "unexpected_eof",
              message: "انقطع البث من المزوّد قبل وصول إشارة الاكتمال [DONE].",
              partial: true,
            });
            return;
          }

          emitTerminalAndClose({ type: "done", status: "completed", finishReason: "stop" });
        } catch (err) {
          if (clientSignal.aborted || streamClosed) {
            closeQuietly();
            return;
          }
          const msg = idleTimedOut
            ? `انقطع البث بسبب خمول المزوّد لأكثر من ${Math.round(idleTimeoutMs / 1000)} ثانية.`
            : totalCtl.signal.aborted
              ? "انتهى الحد الزمني الأقصى للبث."
              : `انقطع البث بسبب خطأ في الاتصال: ${sanitizeErrorText(err instanceof Error ? err.message : String(err))}`;
          emitTerminalAndClose({
            type: "error",
            code: idleTimedOut ? "idle_timeout" : "stream_aborted",
            message: msg,
            partial: true,
          });
        } finally {
          if (idleTimer) {
            clearTimeout(idleTimer);
            idleTimer = null;
          }
          await reader.cancel().catch(() => {
            /* ignore */
          });
          totalCtl.signal.removeEventListener("abort", onTotalAbortAttempt);
          cleanupTotal();
        }
      },
      async cancel() {
        streamClosed = true;
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        attemptCtl.abort(new Error("client_cancelled"));
        await reader.cancel().catch(() => {
          /* ignore */
        });
        totalCtl.signal.removeEventListener("abort", onTotalAbortAttempt);
        cleanupTotal();
      },
    });

    return {
      ok: true,
      provider: target.provider,
      model: target.model,
      fallback: isFallback,
      response: new Response(outStream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-nabd-provider": target.provider,
          "x-nabd-model": target.model,
          "x-nabd-fallback": isFallback ? "true" : "false",
          ...(isFallback ? { "x-nabd-fallback-from": primaryModel } : {}),
        },
      }),
    };
  }

  cleanupTotal();
  return {
    ok: false,
    status: lastStatus >= 500 ? lastStatus : 503,
    message: lastErrorMessage,
  };
}
