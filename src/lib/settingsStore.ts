/**
 * Unknown AI Settings Store — persistent user preferences (V2).
 *
 * Establishes the persistence pattern for Unknown AI: settings are mirrored to
 * localStorage (instant local read) AND synced to the backend (settings.json)
 * so auto-start / wake-word preferences survive across browsers and the
 * Python desktop agent can read them too.
 *
 * Pattern follows the existing codebase conventions: plain state + ref mirrors.
 * No Context/Zustand — this is deliberately lightweight to match audio.ts/memoryTypes.ts.
 */

import type { PersonalityMode } from "./voice/personalityConfig";

export interface UnknownAiSettings {
  /** Launch Mr. Friday (backends + browser tab) silently on Windows login. */
  autoStart: boolean;
  /** Enable the always-listening wake-word detector. */
  wakeWordEnabled: boolean;
  /** Continue listening in background even when dashboard is minimized or closed. */
  alwaysListen: boolean;
  /** Wake word engine: "porcupine" | "openwakeword" | "local_vad_keyword". */
  wakeEngine: "porcupine" | "openwakeword" | "local_vad_keyword";
  /** Phrase that activates Mr. Friday (case-insensitive match, default "Hey Friday"). */
  wakePhrase: string;
  /** Preferred microphone device id ("" = system default). */
  micDeviceId: string;
  /** Wake-word sensitivity: 0 (strict) .. 100 (loose). Affects debounce window. */
  sensitivity: number;
  /** Master toggle for UI animations. */
  animations: boolean;
  /** Reflected character highlight amount: 0 (matte) .. 100 (strong). */
  characterShine: number;
  /** Personality mode: "unfiltered_companion" | "balanced" | "professional". */
  personalityMode: PersonalityMode;
  /** Allow casual profanity and swear words in casual contexts. */
  profanityEnabled: boolean;
  /** Allow friendly insults and playful roasting comebacks. */
  friendlyRoasting: boolean;
  /** Allow sarcasm and dry wit. */
  sarcasmEnabled: boolean;
  /** Allow dark humor. */
  darkHumorEnabled: boolean;
  /** Allow adult conversation, relationship discussions, and adult site navigation (18+). */
  adultConversationMode: boolean;
  /** Allow natural language, Hindi, English, and Hinglish slang. */
  naturalLanguageMode: boolean;
  /** Match user tone and conversational style. */
  toneMatching: boolean;
  /** Remove unnecessary application-level refusals. */
  unnecessaryRefusals: boolean;
  /** Automatically extract and persist important facts, user preferences & projects. */
  autoMemoryEnabled: boolean;
  /** Persist and query desktop task history outcomes. */
  taskMemoryEnabled: boolean;
  /** Opt-in cloud cognitive memory consolidation via Gemini Flash (default false / local-only). */
  cloudMemorySync: boolean;
}

export const DEFAULT_SETTINGS: UnknownAiSettings = {
  autoStart: false,
  wakeWordEnabled: true,
  alwaysListen: true,
  wakeEngine: "local_vad_keyword",
  wakePhrase: "Hey Friday",
  micDeviceId: "",
  sensitivity: 65,
  animations: true,
  characterShine: 50,
  personalityMode: "unfiltered_companion",
  profanityEnabled: true,
  friendlyRoasting: true,
  sarcasmEnabled: true,
  darkHumorEnabled: true,
  adultConversationMode: true,
  naturalLanguageMode: true,
  toneMatching: true,
  unnecessaryRefusals: false,
  autoMemoryEnabled: true,
  taskMemoryEnabled: true,
  cloudMemorySync: false,
};

const STORAGE_KEY = "unknown-ai.settings.v2";

/** Settings keys that the browser should never persist (security). */
const NEVER_PERSIST: ReadonlySet<keyof UnknownAiSettings> = new Set([]);

/**
 * Load settings from localStorage, merged over defaults so new keys always
 * have a sane value even when an older payload is present.
 */
export function loadSettings(): UnknownAiSettings {
  if (typeof window === "undefined") return { ...DEFAULT_SETTINGS };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<UnknownAiSettings>;
    const merged = { ...DEFAULT_SETTINGS, ...parsed };
    if (!merged.wakePhrase || merged.wakePhrase === "hey unknown ai" || merged.wakePhrase === "hey speed") {
      merged.wakePhrase = "Hey Friday";
    }
    const shine = Number(merged.characterShine);
    return {
      ...merged,
      characterShine: Number.isFinite(shine) ? Math.max(0, Math.min(100, shine)) : 50,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/**
 * Persist a full or partial settings update to localStorage.
 * Returns the fully merged settings object.
 */
export function saveSettings(patch: Partial<UnknownAiSettings>): UnknownAiSettings {
  const current = loadSettings();
  const next: UnknownAiSettings = { ...current, ...patch };
  if (typeof window !== "undefined") {
    try {
      // Strip any sensitive keys before writing to localStorage.
      const safe: Record<string, unknown> = {};
      (Object.keys(next) as (keyof UnknownAiSettings)[]).forEach((k) => {
        if (!NEVER_PERSIST.has(k)) safe[k] = next[k];
      });
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(safe));
    } catch {
      /* localStorage may be unavailable (private mode) — fail silently. */
    }
  }
  // Best-effort sync to backend so the Python agent can read auto-start state.
  void syncSettingsToBackend(next).catch(() => {});
  return next;
}

/** Push settings to the backend (server.ts persists to settings.json). */
async function syncSettingsToBackend(settings: UnknownAiSettings): Promise<void> {
  try {
    await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(settings),
    });
  } catch {
    /* Backend may be briefly unavailable during boot — non-fatal. */
  }
}
