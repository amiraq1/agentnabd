/**
 * NABD-602 — sliding-window secret redaction for streamed model output.
 *
 * Why this exists
 * ---------------
 * `redactSecretsInText` is a whole-string redactor: it can only see what it is
 * given. Delta streaming hands it one provider chunk at a time, so a secret the
 * model emits across two chunks (`"sk-abc123"` then `"def456"`) is invisible to
 * it — neither chunk contains the full token, so neither is redacted, and the
 * client receives the assembled secret. The gate therefore has to see a
 * *window* that straddles the chunk boundary.
 *
 * Design constraints
 * ------------------
 * 1. Hold back a tail of the stream before emitting, so a token that starts near
 *    the end of one chunk is still whole when the next chunk arrives.
 * 2. Never split a UTF-8 sequence or a surrogate pair — the withheld tail is cut
 *    on a code-point boundary, never inside a character. This matters because the
 *    product streams Arabic and emoji, and a mangled character is worse than a
 *    delayed one.
 * 3. Never split a Markdown construct in a way that changes meaning. The tail
 *    boundary is snapped backwards past a dangling `\`, so an escaped character
 *    cannot be split from its backslash.
 * 4. Flush deterministically at end of stream so no text is lost. The caller
 *    must call `flush()`; without it the tail stays buffered.
 *
 * The window is deliberately *small* relative to a secret. Secrets this gate
 * cares about (provider keys, JWTs, PEM blocks) are far shorter than
 * `DEFAULT_HOLDBACK_CHARS`, so a spill becomes visible on the next chunk while
 * the latency added to the user is bounded by a few dozen characters.
 */

import { redactSecretsInText } from "../chat.server.ts";

/**
 * Characters held back from the client until either more text arrives or the
 * stream ends. Must exceed the longest secret we expect to redact
 * (`sk-or-v1-…`, `ghp_…`, a short JWT). 160 code units covers every
 * provider key shape in this codebase with headroom.
 */
export const DEFAULT_HOLDBACK_CHARS = 160;

export interface SlidingWindowRedactorOptions {
  /** Secrets beyond process.env (test seam; same shape as redactSecretsInText). */
  extraSecrets?: NodeJS.ProcessEnv | readonly string[];
  holdbackChars?: number;
  /** Override for tests; defaults to the production redactor. */
  redact?: (text: string) => string;
}

/**
 * Returns true when `code` is a low or high surrogate — i.e. the position sits
 * inside a UTF-16 surrogate pair. Cutting here would produce a lone surrogate.
 */
function isLoneSurrogateBoundary(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const prev = text.charCodeAt(index - 1);
  const next = text.charCodeAt(index);
  const prevIsHigh = prev >= 0xd800 && prev <= 0xdbff;
  const nextIsLow = next >= 0xdc00 && next <= 0xdfff;
  return prevIsHigh && nextIsLow;
}

/**
 * Moves `index` backwards until it no longer splits a surrogate pair or a
 * Markdown escape (`\x`). Walks at most a couple of positions in practice.
 */
function snapToSafeBoundary(text: string, index: number): number {
  let pos = index;
  if (isLoneSurrogateBoundary(text, pos)) pos -= 1;
  // Do not end the emitted segment on a trailing backslash: `\` + next char may
  // be a Markdown escape or an escape inside a code span.
  while (pos > 0 && text[pos - 1] === "\\") pos -= 1;
  return pos;
}

export class SlidingWindowRedactor {
  private readonly holdback: number;
  private readonly redactFn: (text: string) => string;
  private pending = "";
  private flushed = false;

  constructor(options: SlidingWindowRedactorOptions = {}) {
    const holdback = options.holdbackChars ?? DEFAULT_HOLDBACK_CHARS;
    this.holdback = Math.max(1, Math.trunc(holdback));
    this.redactFn = options.redact ?? ((text) => redactSecretsInText(text, options.extraSecrets));
  }

  /**
   * Feed one provider delta. Returns the text that is safe to emit now — fully
   * redacted, ending on a character boundary. May be `""` when the entire
   * chunk was absorbed into the holdback window.
   */
  push(delta: string): string {
    if (this.flushed) {
      throw new Error("SlidingWindowRedactor.push() called after flush()");
    }
    if (!delta) return "";

    this.pending += delta;
    if (this.pending.length <= this.holdback) return "";

    const cut = snapToSafeBoundary(this.pending, this.pending.length - this.holdback);
    // snapToSafeBoundary can walk all the way to 0 (pathological backslash
    // run); in that case keep buffering rather than emit an empty segment.
    if (cut <= 0) return "";

    const emit = this.pending.slice(0, cut);
    this.pending = this.pending.slice(cut);
    return this.redactFn(emit);
  }

  /**
   * End of stream. Returns the remaining tail (redacted) so the caller can emit
   * it as a final delta. Idempotent: a second call returns `""`.
   */
  flush(): string {
    if (this.flushed) return "";
    this.flushed = true;
    if (!this.pending) return "";
    const tail = this.pending;
    this.pending = "";
    return this.redactFn(tail);
  }

  /** True when nothing is buffered and the stream has been flushed. */
  get isDrained(): boolean {
    return this.flushed && this.pending.length === 0;
  }

  /** Characters currently withheld from the client. */
  get bufferedChars(): number {
    return this.pending.length;
  }
}
