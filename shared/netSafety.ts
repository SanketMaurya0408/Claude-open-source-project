/**
 * Outbound URL safety. Server-side fetches (web.fetch, downloads, the legacy
 * proxy) may only reach public http(s) hosts: no loopback, private ranges,
 * link-local/metadata addresses or URLs carrying credentials.
 */
import { timingSafeEqual } from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import path from "node:path";

/** Constant-time UTF-8 token comparison. */
export function timingSafeEqualToken(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function normalizePort(rawPort: string, protocol: string): string {
  if (rawPort) return rawPort;
  return protocol === "https:" ? "443" : "80";
}

/** Allow same-port loopback HTTP requests from Unknown AI windows; reject cross-port origins and sandboxed `Origin: null` frames unless authenticated. */
export function isAuthorizedLocalHttpOrigin(params: {
  host: string;
  origin: string;
  internalTokenHeader?: string;
  expectedInternalToken?: string;
}): boolean {
  const hostMatch = /^(localhost|127\.0\.0\.1)(?::(\d+))?$/i.exec((params.host || "").trim());
  if (!hostMatch) return false;
  const hostPort = hostMatch[2] || "80";
  const origin = (params.origin || "").trim();
  if (!origin) {
    return true;
  }
  if (params.expectedInternalToken && timingSafeEqualToken(params.internalTokenHeader || "", params.expectedInternalToken)) {
    return true;
  }
  if (origin === "null") {
    return false;
  }
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const hostname = parsed.hostname.toLowerCase();
    if (hostname !== "localhost" && hostname !== "127.0.0.1") return false;
    return normalizePort(parsed.port, parsed.protocol) === hostPort;
  } catch {
    return false;
  }
}

/** Validate and normalize an external website URL before passing it to OS browser launch. */
export function parseSafeWebLaunchUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed || /\s/.test(trimmed)) throw new Error("Invalid website URL.");
  const hasHostPort = /^[a-z0-9.-]+:\d+(?:[/?#]|$)/i.test(trimmed);
  if (!/^https?:\/\//i.test(trimmed) && !hasHostPort && /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    throw new Error("Only http and https websites may be opened.");
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http and https websites may be opened.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("URLs with embedded credentials are not allowed.");
  }
  return parsed.toString();
}

export async function assertSafeExternalUrl(value: string): Promise<URL> {
  const parsed = new URL(value);
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Only HTTP and HTTPS URLs are supported.");
  }
  if (parsed.username || parsed.password) throw new Error("URLs with embedded credentials are not allowed.");
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    throw new Error("Local network addresses are not allowed.");
  }
  const addresses = net.isIP(hostname)
    ? [hostname]
    : (await dns.lookup(hostname, { all: true })).map((entry) => entry.address);
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new Error("Private, loopback, or link-local destinations are not allowed.");
  }
  return parsed;
}

export function isPrivateAddress(address: string): boolean {
  const normalized = address.toLowerCase();
  if (normalized.includes(":")) {
    if (normalized.startsWith("::ffff:")) {
      const mapped = normalized.slice("::ffff:".length);
      if (net.isIPv4(mapped)) return isPrivateAddress(mapped);
      const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
      if (hexPair) {
        const hi = parseInt(hexPair[1], 16);
        const lo = parseInt(hexPair[2], 16);
        return isPrivateAddress(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
      }
    }
    return (
      normalized === "::1" ||
      normalized === "::" ||
      /^0+(:0+)*(:0*1)?$/.test(normalized) ||
      normalized.startsWith("fc") ||
      normalized.startsWith("fd") ||
      normalized.startsWith("fe8") ||
      normalized.startsWith("fe9") ||
      normalized.startsWith("fea") ||
      normalized.startsWith("feb") ||
      normalized.startsWith("ff")
    );
  }
  if (net.isIP(normalized) !== 4) return false;
  const [a, b] = normalized.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

/** Stream-read a Fetch Response body as UTF-8 while enforcing a strict byte ceiling. */
export async function readResponseTextWithLimit(
  response: Response,
  maxBytes: number,
  label = "Response",
): Promise<string> {
  const limit = Math.max(256, Math.min(25 * 1024 * 1024, Math.floor(maxBytes)));
  const declaredLength = Number(response.headers.get("content-length") || 0);
  if (Number.isFinite(declaredLength) && declaredLength > limit) {
    await response.body?.cancel?.().catch(() => undefined);
    throw new Error(`${label} exceeds the ${limit}-byte size limit.`);
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > limit) {
      throw new Error(`${label} exceeds the ${limit}-byte size limit.`);
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > limit) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`${label} exceeds the ${limit}-byte size limit.`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(
    chunks.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)),
    total,
  ).toString("utf8");
}

const NATIVE_EXECUTABLE_EXT = /\.(exe|msi|msix|appx|bat|cmd|ps1|vbs|vbe|js|jse|wsf|wsh|scr|com|jar|reg|lnk|hta|cpl|pif)$/i;

/** Validate a local filesystem path before passing it to OS shell launch fallbacks. */
export function validateNativeFallbackPath(
  rawPath: string,
  options: { allowExecutable?: boolean } = {},
): string {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("A valid local path is required.");
  }
  if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) {
    throw new Error("Network and UNC paths are not allowed without confirmation.");
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    throw new Error("URI schemes are not allowed for openPath; use openWebsite for http(s) URLs.");
  }
  const resolved = path.resolve(trimmed);
  if (NATIVE_EXECUTABLE_EXT.test(resolved) && options.allowExecutable !== true) {
    throw new Error(
      "CONFIRMATION_REQUIRED: this is an executable, installer or script. It will only be opened after the user explicitly confirms.",
    );
  }
  return resolved;
}

/** Follow redirects manually so every hop is re-validated. */
export async function safeFetch(url: string, init: RequestInit & { maxRedirects?: number } = {}): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= (init.maxRedirects ?? 5); hop += 1) {
    await assertSafeExternalUrl(current);
    const response = await fetch(current, { ...init, redirect: "manual" });
    if (response.status >= 300 && response.status < 400 && response.headers.get("location")) {
      current = new URL(response.headers.get("location")!, current).toString();
      await response.body?.cancel().catch(() => {});
      continue;
    }
    Object.defineProperty(response, "finalUrl", { value: current });
    return response;
  }
  throw new Error("Too many redirects.");
}
