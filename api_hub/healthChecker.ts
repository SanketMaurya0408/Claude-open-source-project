import net from "node:net";
import { isPrivateAddress, readResponseTextWithLimit } from "../shared/netSafety";
import type { ApiProvider } from "./types";

export { readResponseTextWithLimit };

export interface HealthCheckResult {
  state: "healthy" | "degraded" | "broken";
  checkedAt: string;
  statusCode: number | null;
  latencyMs: number | null;
  error: string | null;
}

export interface SafeRedirectFetchOptions {
  maxRedirects?: number;
  label?: string;
}

export async function checkProviderDocumentation(
  provider: ApiProvider,
  options: { timeoutMs?: number; fetcher?: typeof fetch } = {},
): Promise<HealthCheckResult> {
  const checkedAt = new Date().toISOString();
  if (!isSafePublicUrl(provider.documentationUrl)) {
    return { state: "broken", checkedAt, statusCode: null, latencyMs: null, error: "Unsafe or unsupported documentation URL." };
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort("timeout"), clamp(options.timeoutMs ?? 8_000, 1_000, 30_000));
  timeout.unref?.();
  const started = Date.now();
  try {
    const response = await fetchWithSafeRedirects(
      options.fetcher || fetch,
      provider.documentationUrl,
      {
        method: "HEAD",
        signal: controller.signal,
        headers: { "user-agent": "UnknownAI-ApiHub/1.0" },
      },
      { label: "Documentation endpoint" },
    );
    await response.body?.cancel?.().catch(() => undefined);
    const latencyMs = Date.now() - started;
    const state = response.status >= 200 && response.status < 400
      ? "healthy"
      : response.status === 401 || response.status === 403 || response.status === 405 || response.status === 429
        ? "degraded"
        : "broken";
    return { state, checkedAt, statusCode: response.status, latencyMs, error: state === "broken" ? `HTTP ${response.status}` : null };
  } catch (error) {
    return {
      state: "broken",
      checkedAt,
      statusCode: null,
      latencyMs: Date.now() - started,
      error: controller.signal.aborted ? "Health check timed out." : safeError(error),
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchWithSafeRedirects(
  fetcher: typeof fetch,
  initialUrl: string,
  init: RequestInit,
  options: SafeRedirectFetchOptions = {},
): Promise<Response> {
  const label = options.label || "API provider";
  if (!isSafePublicUrl(initialUrl)) {
    throw new Error(`${label} resolved to an unsafe URL.`);
  }
  const maxRedirects = clamp(options.maxRedirects ?? 3, 0, 5);
  let current = initialUrl;
  let nextInit: RequestInit = { ...init, redirect: "manual" };
  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    const response = await fetcher(current, nextInit);
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel?.().catch(() => undefined);
    if (redirects === maxRedirects) throw new Error(`${label} exceeded the redirect limit.`);
    const location = response.headers.get("location");
    if (!location) throw new Error(`${label} returned an invalid redirect.`);
    current = new URL(location, current).toString();
    if (!isSafePublicUrl(current)) throw new Error(`${label} redirected to an unsafe URL.`);
    if (response.status === 303 && nextInit.method && !["GET", "HEAD"].includes(nextInit.method.toUpperCase())) {
      nextInit = { ...nextInit, method: "GET", body: undefined };
    }
  }
  throw new Error("API redirect failed.");
}

export function isSafePublicUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return false;
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (
      !host ||
      host === "localhost" ||
      host === "0.0.0.0" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    ) {
      return false;
    }
    if (net.isIP(host)) return !isPrivateAddress(host);
    return true;
  } catch {
    return false;
  }
}

function safeError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/https?:\/\/\S+/gi, "remote provider").slice(0, 240);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.floor(value)));
}
