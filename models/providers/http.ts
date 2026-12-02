/** Shared HTTP plumbing for REST-based providers. */
import { readResponseTextWithLimit } from "../../shared/netSafety";
import { redactText } from "../../shared/redact";
import { ModelError } from "../types";
import { composeSignal } from "./gemini/client";

function assertHttpEndpoint(url: string): URL {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ModelError("BAD_REQUEST", `Unsupported model endpoint scheme: ${parsed.protocol}`, { retryable: false });
  }
  return parsed;
}

export async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  context: { signal?: AbortSignal; timeoutMs?: number },
  modelId: string,
): Promise<Response> {
  assertHttpEndpoint(url);
  const { signal, timedOut, cleanup, cancelledByCaller } = composeSignal(context);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) throw await httpError(response, modelId);
    return response;
  } catch (error) {
    if (error instanceof ModelError) throw error;
    if (cancelledByCaller()) throw new ModelError("CANCELLED", "Cancelled.", { retryable: false, modelId });
    if (timedOut()) throw new ModelError("TIMEOUT", "Model request timed out.", { modelId });
    const message = redactText(error instanceof Error ? error.message : String(error), 240);
    throw new ModelError("NETWORK", `Could not reach ${new URL(url).host}: ${message}`, { modelId });
  } finally {
    cleanup();
  }
}

export async function getJson<T>(url: string, headers: Record<string, string>, context: { signal?: AbortSignal; timeoutMs?: number }): Promise<T> {
  assertHttpEndpoint(url);
  const { signal, cleanup } = composeSignal({ timeoutMs: 10_000, ...context });
  try {
    const response = await fetch(url, { headers, signal });
    if (!response.ok) throw await httpError(response, "list");
    return await response.json() as T;
  } catch (error) {
    if (error instanceof ModelError) throw error;
    throw new ModelError("NETWORK", redactText(error instanceof Error ? error.message : String(error), 240));
  } finally {
    cleanup();
  }
}

export function parseRetryAfterMs(headers: Headers, body = ""): number | undefined {
  const msHeader = Number(headers.get("retry-after-ms"));
  if (Number.isFinite(msHeader) && msHeader > 0) return Math.round(msHeader);

  const rawRetryAfter = headers.get("retry-after")?.trim();
  if (rawRetryAfter) {
    const secs = Number(rawRetryAfter);
    if (Number.isFinite(secs) && secs > 0) return Math.round(secs * 1000);
    const dateMs = Date.parse(rawRetryAfter);
    if (Number.isFinite(dateMs) && dateMs > Date.now()) return dateMs - Date.now();
  }

  for (const name of ["x-ratelimit-reset-requests", "x-ratelimit-reset-tokens"]) {
    const raw = headers.get(name)?.trim();
    if (!raw) continue;
    const match = raw.match(/^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/i);
    if (match && (match[1] || match[2] || match[3] || match[4])) {
      const total = (Number(match[1] || 0) * 3_600_000) + (Number(match[2] || 0) * 60_000) + (Number(match[3] || 0) * 1000) + Number(match[4] || 0);
      if (total > 0) return Math.round(total);
    }
  }

  const bodyMatch = body.match(/(?:retry|try again)\s+in\s+(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds|m|min|minutes)\b/i);
  if (bodyMatch) {
    const value = Number(bodyMatch[1]);
    const unit = bodyMatch[2].toLowerCase();
    const mult = unit === "ms" ? 1 : unit.startsWith("m") ? 60_000 : 1000;
    if (Number.isFinite(value) && value > 0) return Math.round(value * mult);
  }
  return undefined;
}

export async function httpError(response: Response, modelId: string): Promise<ModelError> {
  const raw = await readResponseTextWithLimit(response, 32_768, "Model error response").catch(() => "");
  const text = redactText(raw.slice(0, 400), 400);
  const retryAfterMs = parseRetryAfterMs(response.headers, text);
  const status = response.status;
  if (status === 401 || status === 403) {
    if (status === 403 && /permission|scope|inference providers/i.test(text)) {
      const clean = text.replace(/[{}"\\]+/g, " ").replace(/^(error|message)\s*:\s*/i, "").replace(/\s+/g, " ").trim().slice(0, 140);
      return new ModelError("AUTH", `API key lacks required permissions (403): ${clean}`, { status, modelId, retryable: false });
    }
    return new ModelError("AUTH", "API key rejected.", { status, modelId, retryable: false });
  }
  if (status === 404) return new ModelError("NOT_FOUND", `Model or endpoint not found (${modelId}).`, { status, modelId, retryable: false });
  if (status === 429) return new ModelError("RATE_LIMIT", "Rate limited.", { status, modelId, retryAfterMs });
  if (status === 413 || (status === 400 && /context|too long|token/i.test(text))) {
    return new ModelError("CONTEXT_LIMIT", "Request too large for the model.", { status, modelId, retryable: false });
  }
  if (status >= 500) return new ModelError(status === 503 ? "UNAVAILABLE" : "SERVER", `Server error ${status}.`, { status, modelId, retryAfterMs });
  return new ModelError("BAD_REQUEST", `Request rejected (${status}): ${text}`, { status, modelId, retryable: false });
}

function parseSseDataBlock(block: string): string {
  return block
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .join("\n");
}

/** Parse a text/event-stream body into `data:` payloads (handles CRLF and EOF flush). */
export async function* sseEvents(response: Response): AsyncIterable<string> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    let index: number;
    while ((index = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const data = parseSseDataBlock(block);
      if (data) yield data;
    }
  }
  buffer += decoder.decode().replace(/\r\n/g, "\n");
  if (buffer.trim()) {
    const trailing = parseSseDataBlock(buffer);
    if (trailing) yield trailing;
  }
}
