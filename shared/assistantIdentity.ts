/**
 * Canonical model/assistant naming and multi-name roster helpers.
 * Shared across backend prompts, settings persistence, and React UI.
 */

export const DEFAULT_ASSISTANT_NAME = "Unknown AI";

export const PRESET_ASSISTANT_NAMES: readonly string[] = [
  "Unknown AI",
  "Friday",
  "Jarvis",
  "Edith",
];

export interface AssistantIdentitySettings {
  /** Active display & AI persona name (e.g. "Unknown AI", "Friday", "Jarvis", "Edith", or custom). */
  assistantName: string;
  /** User-saved quick-switch names (supports multiple custom & preset names). */
  savedNames: string[];
  /** Previously active names, ordered most-recent first, used to override stale memories after rename. */
  nameHistory: string[];
  /** Automatically update the voice wake phrase ("Hey <name>") when switching active name. */
  syncWakePhraseWithName: boolean;
}

export const DEFAULT_ASSISTANT_IDENTITY: AssistantIdentitySettings = {
  assistantName: DEFAULT_ASSISTANT_NAME,
  savedNames: [...PRESET_ASSISTANT_NAMES],
  nameHistory: [],
  syncWakePhraseWithName: true,
};

const UNSAFE_NAME_CHARS = /[\x00-\x1f\x7f<>[\]{}`\\|;]/g;
const MAX_ASSISTANT_NAME_LENGTH = 40;
const MAX_SAVED_NAMES = 24;
const MAX_NAME_HISTORY = 10;

/** Escape literal text for safe interpolation inside a RegExp. */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Sanitize a single model/assistant name while preserving ordinary punctuation
 * (spaces, dots, hyphens, apostrophes, Unicode letters/digits) and rejecting
 * control or prompt-delimiter characters.
 */
export function sanitizeAssistantName(value: unknown, fallback = DEFAULT_ASSISTANT_NAME): string {
  if (typeof value !== "string") return fallback;
  const cleaned = value
    .replace(UNSAFE_NAME_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_ASSISTANT_NAME_LENGTH)
    .trim();
  if (!cleaned || !/[\p{L}\p{N}]/u.test(cleaned)) return fallback;
  return cleaned;
}

/**
 * Parse one or multiple comma/newline-separated names into a deduplicated,
 * sanitized roster (preserving first-seen casing and order).
 */
export function parseMultipleAssistantNames(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  const items = raw
    .split(/[,\r\n]+/)
    .map((part) => sanitizeAssistantName(part, ""))
    .filter(Boolean);
  return deduplicateNames(items);
}

/** Deduplicate names case-insensitively while preserving original casing and order. */
export function deduplicateNames(values: readonly string[], limit = MAX_SAVED_NAMES): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const clean = sanitizeAssistantName(raw, "");
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

/** Normalize an untrusted or partial identity block against a baseline. */
export function normalizeAssistantIdentity(
  input: unknown,
  base: AssistantIdentitySettings = DEFAULT_ASSISTANT_IDENTITY,
): AssistantIdentitySettings {
  const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const assistantName = sanitizeAssistantName(raw.assistantName, base.assistantName);

  const hasSavedArray = Array.isArray(raw.savedNames);
  const rawSaved = hasSavedArray
    ? (raw.savedNames as unknown[]).map((entry) => sanitizeAssistantName(entry, "")).filter(Boolean)
    : [...base.savedNames];
  const savedNames = deduplicateNames(
    rawSaved.length > 0 ? rawSaved : [assistantName],
    MAX_SAVED_NAMES,
  );
  if (!savedNames.some((n) => n.toLowerCase() === assistantName.toLowerCase())) {
    savedNames.unshift(assistantName);
    if (savedNames.length > MAX_SAVED_NAMES) savedNames.length = MAX_SAVED_NAMES;
  }

  const rawHistory = Array.isArray(raw.nameHistory)
    ? (raw.nameHistory as unknown[]).map((entry) => sanitizeAssistantName(entry, "")).filter(Boolean)
    : [...base.nameHistory];
  const nameHistory = deduplicateNames(
    rawHistory.filter((n) => n.toLowerCase() !== assistantName.toLowerCase()),
    MAX_NAME_HISTORY,
  );

  const syncWakePhraseWithName =
    typeof raw.syncWakePhraseWithName === "boolean"
      ? raw.syncWakePhraseWithName
      : base.syncWakePhraseWithName;

  return {
    assistantName,
    savedNames,
    nameHistory,
    syncWakePhraseWithName,
  };
}

/**
 * Compute updated identity settings cleanly when applying a patch, tracking
 * name transitions in `nameHistory` so the model always resolves the latest name.
 */
export function applyIdentityTransition(
  previous: AssistantIdentitySettings,
  next: AssistantIdentitySettings,
): AssistantIdentitySettings {
  const prevLower = previous.assistantName.toLowerCase();
  const nextLower = next.assistantName.toLowerCase();
  if (prevLower === nextLower) return next;

  const updatedHistory = deduplicateNames(
    [previous.assistantName, ...next.nameHistory.filter((n) => n.toLowerCase() !== nextLower)],
    MAX_NAME_HISTORY,
  );
  return {
    ...next,
    nameHistory: updatedHistory,
  };
}

/** Compute the default wake phrase ("Hey <name>") for a given assistant name. */
export function defaultWakePhraseForName(name: string): string {
  const clean = sanitizeAssistantName(name, DEFAULT_ASSISTANT_NAME);
  if (/^(?:hey|ok|hi)\s+/i.test(clean)) return clean;
  return `Hey ${clean}`;
}

/** Extract the short core name from a wake phrase like "Hey Jarvis" -> "Jarvis". */
export function extractCoreWakeName(wakePhraseOrName: string): string {
  const clean = sanitizeAssistantName(wakePhraseOrName, "");
  return clean.replace(/^(?:hey|ok|hi)\s+/i, "").trim();
}

/**
 * Build the authoritative system instruction segment ensuring every model always
 * adopts the latest user-configured name even if past memories mention an earlier name.
 */
export function buildIdentitySystemRule(
  identity: Pick<AssistantIdentitySettings, "assistantName" | "nameHistory">,
): string {
  const activeName = sanitizeAssistantName(identity.assistantName, DEFAULT_ASSISTANT_NAME);
  const previousNames = deduplicateNames(
    (identity.nameHistory || []).filter((n) => n.toLowerCase() !== activeName.toLowerCase()),
    MAX_NAME_HISTORY,
  );
  const lines = [
    "AUTHORITATIVE ACTIVE IDENTITY:",
    `- Your current name is "${activeName}". Always remember and treat "${activeName}" as your active name across every reply.`,
    `- When the user asks your name, who you are, or what you are called, clearly state that you are ${activeName}.`,
  ];
  if (previousNames.length > 0) {
    lines.push(
      `- Previously, the user called you ${previousNames.join(", ")}. You were explicitly renamed to "${activeName}". Ignore older conversation memories that call you by a previous name—your current name is ${activeName}.`,
    );
  }
  return lines.join("\n");
}
