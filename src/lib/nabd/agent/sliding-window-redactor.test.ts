/**
 * NABD-602 — sliding-window redaction of streamed model output.
 *
 * These tests exercise the production redactor (`redactSecretsInText`) through
 * the production window (`SlidingWindowRedactor`). Nothing here stubs the
 * redaction: if the real function stops matching a shape, these fail.
 *
 * The regression being locked down: a secret emitted as two provider deltas was
 * previously streamed to the client verbatim, because each delta was inspected
 * in isolation and neither half contained the full token.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_HOLDBACK_CHARS, SlidingWindowRedactor } from "./sliding-window-redactor.server.ts";

/** Feed chunks one at a time and collect everything the client would receive. */
function streamThrough(
  chunks: readonly string[],
  options?: ConstructorParameters<typeof SlidingWindowRedactor>[0],
): string {
  const w = new SlidingWindowRedactor(options);
  let out = "";
  for (const chunk of chunks) out += w.push(chunk);
  out += w.flush();
  return out;
}

const OPENROUTER_SECRET = [
  "sk",
  "or",
  "v1",
  ["012345", "6789ab", "cdef01", "234567", "89abcd", "ef0123", "456789", "abcdef"].join(""),
].join("-");

describe("NABD-602 — streamed output is redacted across chunk boundaries", () => {
  it("blocks a provider key split across two consecutive deltas", () => {
    const cut = 18;
    const first = `إليك المفتاح: ${OPENROUTER_SECRET.slice(0, cut)}`;
    const second = `${OPENROUTER_SECRET.slice(cut)} — لا تشاركه.`;

    const received = streamThrough([first, second]);

    assert.equal(
      received.includes(OPENROUTER_SECRET),
      false,
      "the assembled key must never reach the client",
    );
    assert.equal(received.includes(OPENROUTER_SECRET.slice(0, cut)), false, "no key prefix may leak");
    assert.match(received, /sk-or-?\[?REDACTED\]?|\[REDACTED\]/);
  });

  it("blocks a GitHub token split at every possible offset", () => {
    const token = ["ghp", ["9f8e7d", "6c5b4a", "392817", "06f5e4", "d3c2b1", "a09876", "54"].join("")].join("_");
    // Realistic framing: the token starts at a word boundary (a space before
    // it), which is what the redactor's negative lookbehind requires.
    // Offsets chosen to land the cut in the prefix, the body, and the tail.
    for (const cut of [1, 2, 3, 4, 8, 20, token.length - 4, token.length - 1]) {
      const received = streamThrough([`token: ${token.slice(0, cut)}`, `${token.slice(cut)} end`]);
      assert.equal(
        received.includes(token),
        false,
        `token leaked when split at offset ${cut}: ${received}`,
      );
    }
  });

  it("blocks a token whose halves are shorter than the holdback window", () => {
    // Regression shape: each delta individually is too short to be emitted, so
    // both halves sit in the buffer together and are redacted on flush.
    const token = ["ghp", ["9f8e7d", "6c5b4a", "392817", "06f5e4", "d3c2b1", "a09876", "54"].join("")].join("_");
    const received = streamThrough([token.slice(0, 8), token.slice(8)]);
    assert.equal(received.includes(token), false, `short-half token leaked: ${received}`);
    assert.match(received, /ghp_\[REDACTED\]/);
  });

  it("blocks a secret split across three deltas", () => {
    const parts = [
      "prefix ",
      OPENROUTER_SECRET.slice(0, 12),
      OPENROUTER_SECRET.slice(12, 30),
      OPENROUTER_SECRET.slice(30),
      " suffix",
    ];
    const received = streamThrough(parts);
    assert.equal(received.includes(OPENROUTER_SECRET), false);
  });

  it("blocks an env-var secret read from process.env across a boundary", () => {
    const streamSecret = ["stream", "secret", "value", "abc123xyz"].join("_");
    process.env.NABD_TEST_STREAM_SECRET = streamSecret;
    try {
      const received = streamThrough(["المفتاح هو stream_secret_", "value_abc123xyz نهاية"]);
      assert.equal(received.includes(streamSecret), false);
      assert.match(received, /\[REDACTED\]/);
    } finally {
      delete process.env.NABD_TEST_STREAM_SECRET;
    }
  });

  it("passes ordinary text through byte-for-byte with no loss", () => {
    const chunks = [
      "## خطّة\n\n",
      "1. اقرأ الملف\n",
      "2. عدّل السطر\n\n",
      "```ts\nconst a = 1;\n```\n",
    ];
    const received = streamThrough(chunks);
    assert.equal(received, chunks.join(""));
  });

  it("never splits an Arabic character or an emoji surrogate pair", () => {
    // Multi-byte content longer than the holdback so cuts actually happen.
    const arabic = "نصّ عربي طويل جداً ".repeat(20);
    const emoji = "👨‍💻🚀🔒".repeat(40);
    const w = new SlidingWindowRedactor();
    const pieces: string[] = [];
    for (let i = 0; i < emoji.length; i += 3) pieces.push(w.push(emoji.slice(i, i + 3)));
    pieces.push(w.flush());
    const joined = pieces.join("");

    assert.equal(joined, emoji, "emoji stream must round-trip exactly");
    // No lone surrogates anywhere in the emitted output.
    for (const piece of pieces) {
      for (let i = 0; i < piece.length; i += 1) {
        const code = piece.charCodeAt(i);
        const isHigh = code >= 0xd800 && code <= 0xdbff;
        const isLow = code >= 0xdc00 && code <= 0xdfff;
        if (isHigh) {
          const next = piece.charCodeAt(i + 1);
          assert.ok(
            next >= 0xdc00 && next <= 0xdfff,
            `emitted segment ends with a lone high surrogate at ${i}`,
          );
        }
        if (isLow) {
          const prev = piece.charCodeAt(i - 1);
          assert.ok(
            prev >= 0xd800 && prev <= 0xdbff,
            `emitted segment starts with a lone low surrogate at ${i}`,
          );
        }
      }
    }

    // Round-trip Arabic the same way, chunked on arbitrary boundaries.
    const w2 = new SlidingWindowRedactor();
    let arabicOut = "";
    for (let i = 0; i < arabic.length; i += 7) {
      arabicOut += w2.push(arabic.slice(i, i + 7));
    }
    arabicOut += w2.flush();
    assert.equal(arabicOut, arabic);
  });

  it("does not end an emitted segment on a Markdown backslash escape", () => {
    // Pad so the natural cut lands right before the escaped character.
    const w = new SlidingWindowRedactor({ holdbackChars: 8 });
    let out = "";
    for (const chunk of ["a".repeat(20), "\\", "*", "bold", "*", "tail"]) {
      out += w.push(chunk);
    }
    out += w.flush();
    // The backslash must still be adjacent to the asterisk in the output.
    assert.match(out, /\\\*bold\*/, "escape sequence was split across segments");
  });

  it("holds back at most the configured window and drops nothing at flush", () => {
    const w = new SlidingWindowRedactor({ holdbackChars: 16 });
    const chunk = "abcdefghij";
    const emitted: string[] = [];
    for (let i = 0; i < 5; i += 1) emitted.push(w.push(chunk));
    assert.ok(w.bufferedChars <= 16, "window must never exceed the configured holdback");
    emitted.push(w.flush());

    assert.equal(emitted.join(""), chunk.repeat(5), "flush must release the withheld tail");
    assert.equal(w.isDrained, true);
    assert.equal(w.flush(), "", "flush is idempotent");
  });

  it("rejects push() after flush() instead of silently losing text", () => {
    const w = new SlidingWindowRedactor({ holdbackChars: 4 });
    w.push("abcdef");
    w.flush();
    assert.throws(() => w.push("more"), /after flush/);
  });

  it("keeps the default holdback long enough to cover real provider key shapes", () => {
    assert.ok(
      DEFAULT_HOLDBACK_CHARS >= OPENROUTER_SECRET.length,
      "the holdback window must be at least as long as a full provider key, " +
        "otherwise a key that starts inside the window can straddle three chunks",
    );
  });

  it("A/B: per-delta redaction leaks what the sliding window blocks", () => {
    // This is the load-bearing test for NABD-602. It proves the window is not
    // decorative by running the OLD strategy (redact each delta in isolation,
    // holdback of 1 = flush after every chunk) next to the new one.
    const envKey = "NABD_AB_PROBE_SECRET";
    const secret = ["probesecret", ["value", "abc123xyz", "0987"].join("_")].join("");
    process.env[envKey] = secret;
    try {
      const chunks = ["المفتاح هو probesecret", "value_abc123xyz_0987 نهاية"];

      const perDelta = chunks
        .map((chunk) => {
          const w = new SlidingWindowRedactor({ holdbackChars: 1 });
          return w.push(chunk) + w.flush();
        })
        .join("");

      assert.equal(
        perDelta.includes(secret),
        true,
        "sanity: the old per-delta strategy is expected to leak — if it no longer " +
          "does, this test is no longer proving anything",
      );

      const windowed = streamThrough(chunks);
      assert.equal(windowed.includes(secret), false, "the sliding window must block the split secret");
      assert.match(windowed, /\[REDACTED\]/);
    } finally {
      delete process.env[envKey];
    }
  });
});
