/**
 * NABD-401 — hex-encoded secret detection in the secret gate.
 *
 * The gate already re-scanned Base64/Base64URL payloads. A secret can leave the
 * workspace hex-encoded just as easily (`printf '%s' "$TOKEN" | xxd -p`), and
 * that path was previously invisible: the Base64 pass produced binary noise, the
 * direct pass found no literal match, and the value was written out.
 *
 * These tests go through the production `scanTextForSecrets` — no stubbing.
 * They also assert the false-positive boundaries, because a gate that flags
 * every commit SHA is worse than useless: it trains users to ignore blocks.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MIN_HEX_CANDIDATE_CHARS, scanTextForSecrets } from "./agent/secret-gate.server.ts";

const TEST_TOKEN = ["ghp", ["hexEncoded", "TokenValue", "012345", "6789ab"].join("")].join("_");
const TEST_API_KEY = ["sk", "proj", ["hexEncoded", "ProbeValue", "987654", "3210"].join("")].join("-");

function makeEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "test",
    GITHUB_TOKEN: TEST_TOKEN,
    OPENAI_API_KEY: TEST_API_KEY,
    ...overrides,
  };
}

function hex(text: string): string {
  return Buffer.from(text, "utf8").toString("hex");
}

describe("NABD-401 — hex-encoded payload detection", () => {
  it("detects an env secret supplied as a hex string", () => {
    const env = makeEnv();
    const encoded = hex(TEST_TOKEN);
    assert.ok(encoded.length >= MIN_HEX_CANDIDATE_CHARS);

    const direct = scanTextForSecrets(TEST_TOKEN, env);
    assert.equal(direct.ok, false, "sanity: the plain token must be blocked");

    const viaHex = scanTextForSecrets(`النتيجة: ${encoded}`, env);
    assert.equal(viaHex.ok, false, "the hex-encoded token must be blocked");
    if (!viaHex.ok) assert.equal(viaHex.encoding, "hex");
  });

  it("detects a second, differently-shaped secret the same way", () => {
    const env = makeEnv();
    const viaHex = scanTextForSecrets(hex(TEST_API_KEY), env);
    assert.equal(viaHex.ok, false);
    if (!viaHex.ok) assert.equal(viaHex.encoding, "hex");
  });

  it("detects hex that decodes to a JSON blob containing the secret", () => {
    const env = makeEnv();
    const payload = JSON.stringify({ token: TEST_TOKEN, note: "transfer" });
    const viaHex = scanTextForSecrets(hex(payload), env);
    assert.equal(viaHex.ok, false, "hex-wrapped JSON payload must be decoded and re-scanned");
  });

  it("does not flag ordinary hex-looking identifiers", () => {
    const env = makeEnv();

    // Full 40-char commit SHA (very common in tool output and diffs).
    const sha = "356a192b7913b04c54574d18c28d46e6395428ab";
    assert.equal(sha.length % 2, 0);
    assert.equal(scanTextForSecrets(`commit ${sha}`, env).ok, true, `SHA flagged: ${sha}`);

    // Colour codes and UUID fragments.
    assert.equal(scanTextForSecrets("#1a2b3c4d #ffffff00", env).ok, true);

    // A 32-char hex run that decodes to binary noise, not text.
    const noise = "f0e1d2c3b4a5968778695a4b3c2d1e0f";
    assert.equal(scanTextForSecrets(`hash ${noise}`, env).ok, true, `noise flagged: ${noise}`);

    // Odd-length hex cannot be a byte string.
    assert.equal(scanTextForSecrets(`odd 356a192b7913b04c54574d18c28d46e6395428a`, env).ok, true);

    // Short hex (below the plausibility floor) must not be decoded.
    assert.equal(scanTextForSecrets("id deadbeef", env).ok, true);
  });

  it("does not decode hex that is shorter than the minimum candidate length", () => {
    const shortSecret = ["012345", "6789ab"].join("");
    const env = makeEnv({ SHORT_SECRET: shortSecret });
    // "0123456789ab" is 12 chars — 6 bytes — too short to be a real secret.
    assert.equal(hex(shortSecret).length < MIN_HEX_CANDIDATE_CHARS, true);
    assert.equal(scanTextForSecrets(hex(shortSecret), env).ok, true);
  });

  it("rejects an all-zero hex run instead of treating padding as a payload", () => {
    const env = makeEnv();
    // 64 zero chars = 32 zero bytes. Uniform, so it is padding, not a secret.
    assert.equal(scanTextForSecrets("0".repeat(64), env).ok, true);
  });

  it("keeps reporting the plain-text path's encoding as direct", () => {
    const env = makeEnv();
    const res = scanTextForSecrets(TEST_TOKEN, env);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.encoding, "direct");
  });
});
