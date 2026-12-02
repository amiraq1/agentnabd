import { lookup } from "node:dns/promises";
import net from "node:net";

export interface ResolvedIpRecord {
  address: string;
  family: number;
}

export type SafeUrlResult =
  | {
      ok: true;
      url: URL;
      address: string;
      family: number;
      addresses: ResolvedIpRecord[];
    }
  | { ok: false; reason: string };

export type SafeUrlSyntaxResult =
  | { ok: true; url: URL; normalizedHost: string }
  | { ok: false; reason: string };

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let out = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    out = (out << 8) | n;
  }
  return out >>> 0;
}

function isBlockedIpv4Int(n: number): boolean {
  const first = (n >>> 24) & 0xff;
  const second = (n >>> 16) & 0xff;
  const third = (n >>> 8) & 0xff;
  if (first === 0) return true; // 0.0.0.0/8 ("this network")
  if (first === 10) return true; // 10.0.0.0/8 RFC 1918
  if (first === 100 && second >= 64 && second <= 127) return true; // 100.64.0.0/10 CGNAT
  if (first === 127) return true; // 127.0.0.0/8 loopback
  if (first === 169 && second === 254) return true; // 169.254.0.0/16 link-local / cloud IMDS
  if (first === 172 && second >= 16 && second <= 31) return true; // 172.16.0.0/12 RFC 1918
  if (first === 192 && second === 0 && third === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (first === 192 && second === 0 && third === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (first === 192 && second === 88 && third === 99) return true; // 192.88.99.0/24 deprecated 6to4 relay
  if (first === 192 && second === 168) return true; // 192.168.0.0/16 RFC 1918
  if (first === 198 && (second === 18 || second === 19)) return true; // 198.18.0.0/15 benchmarking
  if (first === 198 && second === 51 && third === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (first === 203 && second === 0 && third === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (first >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

/**
 * Parse any valid IPv6 literal (including `::` compression and trailing embedded IPv4)
 * into eight 16-bit big-endian words so prefix checks cannot be bypassed by expanded notation.
 */
function parseIpv6Words(ip: string): number[] | null {
  if (!net.isIPv6(ip)) return null;
  let working = ip;
  let embeddedIpv4Words: [number, number] | null = null;

  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const v4Part = working.slice(lastColon + 1);
    const v4Int = ipv4ToInt(v4Part);
    if (v4Int === null) return null;
    embeddedIpv4Words = [(v4Int >>> 16) & 0xffff, v4Int & 0xffff];
    working = working.slice(0, lastColon);
    if (!working) working = ":";
  }

  const doubleColonParts = working.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseHextets = (segment: string): number[] | null => {
    if (!segment) return [];
    const parts = segment.split(":");
    const out: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
      out.push(Number.parseInt(part, 16));
    }
    return out;
  };

  let words: number[];
  if (doubleColonParts.length === 2) {
    const left = parseHextets(doubleColonParts[0] ?? "");
    const right = parseHextets(doubleColonParts[1] ?? "");
    if (!left || !right) return null;
    const targetLen = embeddedIpv4Words ? 6 : 8;
    const missing = targetLen - (left.length + right.length);
    if (missing < 1) return null;
    words = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const all = parseHextets(working);
    if (!all) return null;
    const targetLen = embeddedIpv4Words ? 6 : 8;
    if (all.length !== targetLen) return null;
    words = all;
  }

  if (embeddedIpv4Words) {
    words.push(embeddedIpv4Words[0], embeddedIpv4Words[1]);
  }
  return words.length === 8 ? words : null;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!ip) return true;
  const zoneIdx = ip.indexOf("%");
  // Any scoped/zone-qualified address is local to an interface.
  if (zoneIdx !== -1) return true;

  if (net.isIPv4(ip)) {
    const n = ipv4ToInt(ip);
    return n === null ? true : isBlockedIpv4Int(n);
  }

  if (net.isIPv6(ip)) {
    const w = parseIpv6Words(ip);
    if (!w) return true;
    const w0 = w[0]!;
    const w1 = w[1]!;
    const w2 = w[2]!;
    const w3 = w[3]!;
    const w4 = w[4]!;
    const w5 = w[5]!;
    const w6 = w[6]!;
    const w7 = w[7]!;

    // :: (unspecified) and ::1 (loopback)
    if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0 && w6 === 0 && (w7 === 0 || w7 === 1)) {
      return true;
    }
    // ::ffff:0:0/96 (IPv4-mapped) and ::/96 (IPv4-compatible)
    if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && (w5 === 0xffff || w5 === 0)) {
      const mappedV4 = ((w6 << 16) | w7) >>> 0;
      return isBlockedIpv4Int(mappedV4);
    }
    // ::ffff:0:0:0/96 (IPv4-translated)
    if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0xffff && w5 === 0) {
      const translatedV4 = ((w6 << 16) | w7) >>> 0;
      return isBlockedIpv4Int(translatedV4);
    }
    // 64:ff9b::/96 & 64:ff9b:1::/48 (NAT64)
    if (w0 === 0x0064 && w1 === 0xff9b && ((w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) || w2 === 0x0001)) {
      return true;
    }
    // 100::/64 (Discard-Only)
    if (w0 === 0x0100 && w1 === 0 && w2 === 0 && w3 === 0) return true;
    // 2001::/32 (Teredo), 2001:2::/48 (BMWG), 2001:db8::/32 (Documentation)
    if (w0 === 0x2001 && (w1 === 0 || (w1 === 0x0002 && w2 === 0) || w1 === 0x0db8)) return true;
    // 2002::/16 (6to4)
    if (w0 === 0x2002) return true;
    // fc00::/7 (Unique Local, includes fd00::/8 AWS/cloud metadata)
    if ((w0 & 0xfe00) === 0xfc00) return true;
    // fec0::/10 (Site-Local) and fe80::/10 (Link-Local)
    if ((w0 & 0xffc0) === 0xfec0 || (w0 & 0xffc0) === 0xfe80) return true;
    // ff00::/8 (Multicast)
    if ((w0 & 0xff00) === 0xff00) return true;

    return false;
  }

  return true;
}

/**
 * Synchronous pre-DNS check for public HTTPS URLs (blocks non-HTTPS, embedded credentials,
 * localhost/internal suffixes, trailing-dot bypasses, and private/reserved IP literals).
 */
export function validateSafeHttpsUrlSyntax(rawUrl: string): SafeUrlSyntaxResult {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "عنوان URL غير صالح" };
  }
  if (url.protocol !== "https:") {
    return { ok: false, reason: "يُسمح ببروتوكول https:// فقط" };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "غير مسموح ببيانات اعتماد داخل الرابط" };
  }
  const normalizedHost = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (
    !normalizedHost ||
    normalizedHost === "localhost" ||
    normalizedHost.endsWith(".localhost") ||
    normalizedHost.endsWith(".local") ||
    normalizedHost.endsWith(".internal")
  ) {
    return { ok: false, reason: "ممنوع الوصول إلى العناوين المحلية أو الداخلية (SSRF)" };
  }
  if (net.isIP(normalizedHost) && isBlockedIpAddress(normalizedHost)) {
    return { ok: false, reason: "ممنوع الوصول إلى عناوين IP الخاصة أو المحلية" };
  }
  return { ok: true, url, normalizedHost };
}

/**
 * يتحقق من رابط HTTPS عام ويُعيد **العنوان الذي تم التحقق منه** أيضاً، كي يتم
 * الجلب منه مباشرة بدل ترك `fetch` يعيد تحليل DNS (TOCTOU / DNS rebinding).
 */
export async function validateSafePublicHttpsUrl(
  rawUrl: string,
  dnsLookup: (hostname: string) => Promise<{ address: string; family: number }[]> = (h) =>
    lookup(h, { all: true }),
): Promise<SafeUrlResult> {
  const syntax = validateSafeHttpsUrlSyntax(rawUrl);
  if (!syntax.ok) return syntax;

  const { url, normalizedHost } = syntax;
  if (net.isIP(normalizedHost)) {
    const family = net.isIPv6(normalizedHost) ? 6 : 4;
    return {
      ok: true,
      url,
      address: normalizedHost,
      family,
      addresses: [{ address: normalizedHost, family }],
    };
  }

  try {
    const records = await dnsLookup(normalizedHost);
    if (!records.length) {
      return { ok: false, reason: "تعذّر تحليل DNS للنطاق المطلوب" };
    }
    const validated: ResolvedIpRecord[] = [];
    const seen = new Set<string>();
    for (const rec of records) {
      const cleanAddr = rec.address.trim().replace(/^\[|\]$/g, "");
      if (isBlockedIpAddress(cleanAddr)) {
        return { ok: false, reason: "النطاق يشير إلى عنوان IP داخلي أو محجوز (SSRF)" };
      }
      const detectedFamily = net.isIP(cleanAddr);
      if (detectedFamily !== 4 && detectedFamily !== 6) {
        return { ok: false, reason: "النطاق يشير إلى عنوان IP غير صالح" };
      }
      const key = cleanAddr.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        validated.push({ address: cleanAddr, family: detectedFamily });
      }
    }
    if (validated.length === 0) {
      return { ok: false, reason: "تعذّر تحليل DNS للنطاق المطلوب" };
    }
    // Order IPv4 (A) records ahead of IPv6 (AAAA) so IPv4-only serverless egress
    // connects cleanly without timing out on unreachable IPv6 addresses.
    const ordered = validated.sort((a, b) =>
      a.family === b.family ? 0 : a.family === 4 ? -1 : 1,
    );
    const pinned = ordered[0]!;
    return {
      ok: true,
      url,
      address: pinned.address,
      family: pinned.family,
      addresses: ordered,
    };
  } catch {
    return { ok: false, reason: "تعذّر فحص DNS للنطاق المطلوب" };
  }
}
