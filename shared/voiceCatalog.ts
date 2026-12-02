/**
 * Complete catalog of Google Gemini Studio / Live prebuilt voices and delivery styles.
 *
 * Google natively classifies all 30 prebuilt voices across Female (14) and Male (16)
 * categories without a separate "trans" preset tag. Combining any voice with the
 * Neutral / Androgynous delivery style and bidirectional pitch control (-5..+5)
 * lets users tailor transfeminine, transmasculine, or androgynous vocal registers.
 */

export type VoiceGender = "female" | "male";

export type VoiceStyle = "natural" | "anime" | "androgynous";

export interface GeminiVoiceEntry {
  readonly name: string;
  readonly gender: VoiceGender;
  readonly tone: string;
}

export const GEMINI_VOICES: readonly GeminiVoiceEntry[] = [
  // Female Google studio voices (14)
  { name: "Aoede", gender: "female", tone: "breezy" },
  { name: "Leda", gender: "female", tone: "youthful" },
  { name: "Zephyr", gender: "female", tone: "bright" },
  { name: "Autonoe", gender: "female", tone: "bright" },
  { name: "Laomedeia", gender: "female", tone: "upbeat" },
  { name: "Achernar", gender: "female", tone: "soft" },
  { name: "Kore", gender: "female", tone: "firm" },
  { name: "Callirrhoe", gender: "female", tone: "easy-going" },
  { name: "Vindemiatrix", gender: "female", tone: "gentle" },
  { name: "Sulafat", gender: "female", tone: "warm" },
  { name: "Despina", gender: "female", tone: "smooth" },
  { name: "Erinome", gender: "female", tone: "clear" },
  { name: "Gacrux", gender: "female", tone: "mature" },
  { name: "Pulcherrima", gender: "female", tone: "forward" },

  // Male Google studio voices (16)
  { name: "Puck", gender: "male", tone: "upbeat" },
  { name: "Charon", gender: "male", tone: "informative" },
  { name: "Fenrir", gender: "male", tone: "excitable" },
  { name: "Orus", gender: "male", tone: "firm" },
  { name: "Achird", gender: "male", tone: "friendly" },
  { name: "Algenib", gender: "male", tone: "gravelly" },
  { name: "Algieba", gender: "male", tone: "smooth" },
  { name: "Alnilam", gender: "male", tone: "firm" },
  { name: "Enceladus", gender: "male", tone: "breathy" },
  { name: "Iapetus", gender: "male", tone: "clear" },
  { name: "Rasalgethi", gender: "male", tone: "informative" },
  { name: "Sadachbia", gender: "male", tone: "lively" },
  { name: "Sadaltager", gender: "male", tone: "knowledgeable" },
  { name: "Schedar", gender: "male", tone: "even" },
  { name: "Umbriel", gender: "male", tone: "easy-going" },
  { name: "Zubenelgenubi", gender: "male", tone: "casual" },
] as const;

export const FEMALE_GEMINI_VOICES = GEMINI_VOICES.filter((v) => v.gender === "female");
export const MALE_GEMINI_VOICES = GEMINI_VOICES.filter((v) => v.gender === "male");

export const GEMINI_VOICE_NAMES: readonly string[] = GEMINI_VOICES.map((v) => v.name);

export const VOICE_PITCH_OPTIONS: ReadonlyArray<readonly [number, string]> = [
  [-5, "-5 (deepest)"],
  [-4, "-4 (very deep)"],
  [-3, "-3 (low / resonant)"],
  [-2, "-2 (deeper / warm)"],
  [-1, "-1 (slightly deeper)"],
  [0, "0 (Normal)"],
  [1, "+1 (slightly higher)"],
  [2, "+2 (bright / cute)"],
  [3, "+3 (very bright)"],
  [4, "+4 (higher)"],
  [5, "+5 (highest)"],
];

export const VOICE_STYLE_OPTIONS: ReadonlyArray<readonly [VoiceStyle, string]> = [
  ["natural", "Natural"],
  ["anime", "Anime"],
  ["androgynous", "Neutral / Androgynous"],
];

export function findGeminiVoice(name: string): GeminiVoiceEntry | undefined {
  const lower = String(name || "").trim().toLowerCase();
  return GEMINI_VOICES.find((v) => v.name.toLowerCase() === lower);
}
