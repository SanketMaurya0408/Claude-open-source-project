/**
 * Pure persistence and Markdown export helpers for Unknown AI's typed chat transcript.
 */
export const CHAT_HISTORY_STORAGE_KEY = "unknown-ai.chatHistory.v1";
export const MAX_STORED_CHAT_ENTRIES = 30;

export interface ChatEntry {
  role: "user" | "model";
  text: string;
  at?: string;
  modelId?: string;
  latencyMs?: number;
  offline?: boolean;
  visionUsed?: boolean;
}

/**
 * Loads and sanitizes saved chat history entries from Web Storage.
 */
export function loadStoredChatHistory(
  storage: Pick<Storage, "getItem"> | null | undefined = typeof localStorage !== "undefined" ? localStorage : null,
): ChatEntry[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(CHAT_HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Record<string, unknown> =>
        Boolean(item && typeof item === "object" && (item.role === "user" || item.role === "model") && typeof item.text === "string" && item.text.trim().length > 0),
      )
      .map((item): ChatEntry => ({
        role: item.role as "user" | "model",
        text: String(item.text),
        ...(typeof item.at === "string" ? { at: item.at } : {}),
        ...(typeof item.modelId === "string" && item.modelId ? { modelId: item.modelId } : {}),
        ...(typeof item.latencyMs === "number" && Number.isFinite(item.latencyMs) ? { latencyMs: item.latencyMs } : {}),
        ...(typeof item.offline === "boolean" ? { offline: item.offline } : {}),
        ...(typeof item.visionUsed === "boolean" ? { visionUsed: item.visionUsed } : {}),
      }))
      .slice(-MAX_STORED_CHAT_ENTRIES);
  } catch {
    return [];
  }
}

/**
 * Capped write of conversation entries back to Web Storage (or removes key when empty).
 */
export function persistChatHistory(
  entries: ChatEntry[],
  storage: Pick<Storage, "setItem" | "removeItem"> | null | undefined = typeof localStorage !== "undefined" ? localStorage : null,
): ChatEntry[] {
  const capped = entries.slice(-MAX_STORED_CHAT_ENTRIES);
  if (storage) {
    try {
      if (capped.length === 0) {
        storage.removeItem(CHAT_HISTORY_STORAGE_KEY);
      } else {
        storage.setItem(CHAT_HISTORY_STORAGE_KEY, JSON.stringify(capped));
      }
    } catch {
      /* ignore quota / storage restrictions */
    }
  }
  return capped;
}

/**
 * Formats conversation turns into clean Markdown for user export.
 */
export function formatChatTranscriptMarkdown(entries: ChatEntry[], assistantName = "Unknown AI"): string {
  const safeName = assistantName.trim() || "Unknown AI";
  const lines: string[] = [
    `# ${safeName} Conversation Transcript`,
    "",
    `Exported: ${new Date().toISOString()}`,
    "",
  ];
  for (const entry of entries) {
    const speaker = entry.role === "user" ? "You" : safeName;
    const meta: string[] = [];
    if (entry.modelId) meta.push(entry.modelId);
    if (typeof entry.latencyMs === "number") meta.push(`${entry.latencyMs}ms`);
    if (entry.offline) meta.push("offline");
    if (entry.visionUsed) meta.push("saw screen");
    lines.push(`## ${speaker}${meta.length ? ` (${meta.join(" · ")})` : ""}`);
    lines.push("");
    lines.push(entry.text);
    lines.push("");
  }
  return lines.join("\n");
}
