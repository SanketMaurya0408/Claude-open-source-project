/**
 * Outbound URL safety. Server-side fetches (web.fetch, downloads, the legacy
 * proxy) may only reach public http(s) hosts: no loopback, private ranges,
 * link-local/metadata addresses or URLs carrying credentials.
 */
import { timingSafeEqual } from "node:crypto";
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import tls from "node:tls";
import zlib from "node:zlib";

export interface ResolvedSafeUrl {
  url: URL;
  protocol: "http:" | "https:";
  hostname: string;
  host: string;
  port: number;
  path: string;
  address: string;
  family: 4 | 6;
}

export type SafeFetchTransport = (target: ResolvedSafeUrl, init: RequestInit) => Promise<Response>;

export type SafeFetchInit = RequestInit & {
  maxRedirects?: number;
  transport?: SafeFetchTransport;
};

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

function expandIpv6Hextets(raw: string): number[] | null {
  const clean = raw.split("%")[0].toLowerCase();
  const doubleColonParts = clean.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.includes(".")) {
        if (i !== tokens.length - 1 || net.isIP(token) !== 4) return null;
        const [a, b, c, d] = token.split(".").map(Number);
        out.push(((a << 8) | b) & 0xffff, ((c << 8) | d) & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        out.push(parseInt(token, 16));
      }
    }
    return out;
  };

  const left = parseSide(doubleColonParts[0]);
  if (!left) return null;
  if (doubleColonParts.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSide(doubleColonParts[1]);
  if (!right) return null;
  const fill = 8 - left.length - right.length;
  if (fill < 1) return null;
  return [...left, ...new Array<number>(fill).fill(0), ...right];
}

function isPrivateIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (![a, b, c, d].every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return true;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  );
}

function canonicalizePublicIp(raw: string): { address: string; family: 4 | 6 } {
  const clean = raw.trim().toLowerCase().split("%")[0];
  if (isPrivateAddress(clean)) {
    throw new Error("Private, loopback, or link-local destinations are not allowed.");
  }
  const family = net.isIP(clean);
  if (family === 4) {
    const [a, b, c, d] = clean.split(".").map(Number);
    if (isPrivateIpv4Octets(a, b, c, d)) {
      throw new Error("Private, loopback, or link-local destinations are not allowed.");
    }
    return { address: `${a}.${b}.${c}.${d}`, family: 4 };
  }
  if (family === 6) {
    const hextets = expandIpv6Hextets(clean);
    if (!hextets) {
      throw new Error("Private, loopback, or link-local destinations are not allowed.");
    }
    return { address: hextets.map((h) => h.toString(16)).join(":"), family: 6 };
  }
  throw new Error("Private, loopback, or link-local destinations are not allowed.");
}

async function resolveSafeExternalUrl(value: string): Promise<ResolvedSafeUrl> {
  const parsed = new URL(value);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only HTTP and HTTPS URLs are supported.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("URLs with embedded credentials are not allowed.");
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new Error("Local network addresses are not allowed.");
  }
  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === "https:" ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Invalid destination port.");
  }
  const addresses = net.isIP(hostname)
    ? [hostname]
    : (await dns.lookup(hostname, { all: true })).map((entry) => entry.address);
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new Error("Private, loopback, or link-local destinations are not allowed.");
  }
  const pinned = canonicalizePublicIp(addresses[0]);
  return {
    url: parsed,
    protocol: parsed.protocol,
    hostname,
    host: parsed.host,
    port,
    path: `${parsed.pathname || "/"}${parsed.search}`,
    address: pinned.address,
    family: pinned.family,
  };
}

export async function assertSafeExternalUrl(value: string): Promise<URL> {
  return (await resolveSafeExternalUrl(value)).url;
}

export function isPrivateAddress(address: string): boolean {
  const normalized = address.trim().toLowerCase().split("%")[0];
  if (normalized.includes(":")) {
    const hextets = expandIpv6Hextets(normalized);
    if (!hextets) return true;
    const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets;
    const allZeroPrefix = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0;
    // Unspecified (::) and loopback (::1)
    if (allZeroPrefix && h5 === 0 && h6 === 0 && (h7 === 0 || h7 === 1)) return true;
    // IPv4-mapped (::ffff:a.b.c.d) and deprecated IPv4-compatible (::a.b.c.d)
    if (allZeroPrefix && (h5 === 0xffff || h5 === 0)) {
      return isPrivateIpv4Octets((h6 >> 8) & 0xff, h6 & 0xff, (h7 >> 8) & 0xff, h7 & 0xff);
    }
    // NAT64 (64:ff9b::/96, 64:ff9b:1::/48) and 6to4 (2002::/16) may embed private IPv4 targets
    if (h0 === 0x0064 && h1 === 0xff9b) return true;
    if (h0 === 0x2002) return true;
    // Discard-only (0100::/64) and documentation (2001:db8::/32)
    if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
    if (h0 === 0x2001 && h1 === 0x0db8) return true;
    // Unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
    if ((h0 & 0xfe00) === 0xfc00) return true;
    if ((h0 & 0xffc0) === 0xfe80) return true;
    if ((h0 & 0xff00) === 0xff00) return true;
    return false;
  }
  if (net.isIP(normalized) !== 4) return true;
  const [a, b, c, d] = normalized.split(".").map(Number);
  return isPrivateIpv4Octets(a, b, c, d);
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

function normalizeRequestHeaders(raw: HeadersInit | undefined): Headers {
  return new Headers(raw);
}

function toOutgoingBody(body: RequestInit["body"]): Buffer | null {
  if (body == null) return null;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8");
  if (Buffer.isBuffer(body)) return body;
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  throw new Error("Unsupported request body type for safeFetch.");
}

function pinnedHttpRequest(target: ResolvedSafeUrl, init: RequestInit): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const headers = normalizeRequestHeaders(init.headers);
    if (!headers.has("accept-encoding")) {
      headers.set("accept-encoding", "gzip, deflate, br");
    }
    headers.delete("host");
    const outgoingHeaders: Record<string, string> = {};
    headers.forEach((value, key) => {
      outgoingHeaders[key] = value;
    });
    outgoingHeaders.Host = target.host;

    const method = (init.method || "GET").toUpperCase();
    const isHttps = target.protocol === "https:";
    const requestOptions: https.RequestOptions = {
      protocol: target.protocol,
      hostname: target.address,
      port: target.port,
      family: target.family,
      path: target.path,
      method,
      headers: outgoingHeaders,
      lookup: (_hostname, _options, callback) => {
        callback(null, target.address, target.family);
      },
      ...(isHttps
        ? {
            servername: net.isIP(target.hostname) ? undefined : target.hostname,
            rejectUnauthorized: true,
            checkServerIdentity: (_host, cert) => tls.checkServerIdentity(target.hostname, cert),
          }
        : {}),
    };

    const transport = isHttps ? https : http;
    const req = transport.request(requestOptions, (res) => {
      const status = res.statusCode ?? 502;
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) responseHeaders.append(key, item);
        } else {
          responseHeaders.set(key, value);
        }
      }

      const nullBody = method === "HEAD" || status === 204 || status === 205 || status === 304 || (status >= 100 && status < 200);
      if (nullBody) {
        res.resume();
        resolve(new Response(null, { status, statusText: res.statusMessage || "", headers: responseHeaders }));
        return;
      }

      const encoding = (responseHeaders.get("content-encoding") || "").toLowerCase().trim();
      let stream: NodeJS.ReadableStream = res;
      if (encoding === "gzip" || encoding === "x-gzip") {
        stream = res.pipe(zlib.createGunzip());
        responseHeaders.delete("content-encoding");
        responseHeaders.delete("content-length");
      } else if (encoding === "deflate") {
        stream = res.pipe(zlib.createInflate());
        responseHeaders.delete("content-encoding");
        responseHeaders.delete("content-length");
      } else if (encoding === "br") {
        stream = res.pipe(zlib.createBrotliDecompress());
        responseHeaders.delete("content-encoding");
        responseHeaders.delete("content-length");
      }

      const webBody = Readable.toWeb(stream as Readable) as unknown as ReadableStream<Uint8Array>;
      resolve(new Response(webBody, { status, statusText: res.statusMessage || "", headers: responseHeaders }));
    });

    const onAbort = () => {
      req.destroy(init.signal?.reason instanceof Error ? init.signal.reason : new Error("Request aborted."));
    };
    if (init.signal) {
      if (init.signal.aborted) {
        onAbort();
        return;
      }
      init.signal.addEventListener("abort", onAbort, { once: true });
      req.once("close", () => init.signal?.removeEventListener("abort", onAbort));
    }

    req.once("error", reject);
    const body = toOutgoingBody(init.body);
    if (body) req.write(body);
    req.end();
  });
}

/** Validate DNS once per hop and connect directly to the validated public IP to block SSRF and DNS rebinding. */
export async function safeFetch(url: string, init: SafeFetchInit = {}): Promise<Response> {
  const { maxRedirects = 5, transport = pinnedHttpRequest, ...requestInit } = init;
  let current = url;
  let currentHeaders = normalizeRequestHeaders(requestInit.headers);
  let previousOrigin: string | null = null;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const target = await resolveSafeExternalUrl(current);
    if (previousOrigin && previousOrigin !== target.url.origin) {
      currentHeaders.delete("authorization");
      currentHeaders.delete("proxy-authorization");
      currentHeaders.delete("cookie");
    }
    const response = await transport(target, { ...requestInit, headers: currentHeaders, redirect: "manual" });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      previousOrigin = target.url.origin;
      current = new URL(location, target.url).toString();
      await response.body?.cancel().catch(() => {});
      continue;
    }
    Object.defineProperty(response, "finalUrl", { value: target.url.toString() });
    return response;
  }
  throw new Error("Too many redirects.");
}
