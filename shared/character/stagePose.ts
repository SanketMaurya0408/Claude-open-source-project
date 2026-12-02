/**
 * Shared types and validators for persisted 3D character seating and stage poses.
 * Used across AppSettings persistence, Character Studio, and the main 3D view.
 */

export type SeatKind = "chair" | "sofa" | "stool" | "cushion" | "edge";

export type SitStyle =
  | "upright"
  | "relaxed"
  | "crossed"
  | "sideSaddle"
  | "dangle"
  | "hugKnees"
  | "sideFold"
  | "perch"
  | "ankles"
  | "leanBack"
  | "handsOnKnees";

export type StagePoseOwnership = "AI" | "USER" | "BLENDED";

/** Valid styles per seat kind (first entry is the default style for that seat). */
export const STYLES_FOR_SEAT: Record<SeatKind, SitStyle[]> = {
  chair: ["upright", "relaxed", "crossed", "sideSaddle"],
  sofa: ["relaxed", "crossed", "sideSaddle", "upright"],
  stool: ["perch", "ankles", "dangle", "crossed", "upright"],
  cushion: ["sideFold", "hugKnees"],
  edge: ["perch", "handsOnKnees", "ankles", "leanBack", "crossed", "dangle"],
};

const VALID_SEATS = new Set<string>(Object.keys(STYLES_FOR_SEAT));

export interface CharacterSeatState {
  seat: SeatKind;
  style: SitStyle;
  side: 1 | -1;
}

export interface StagePoseData {
  version: 2;
  space: "bind";
  bones: Record<string, [number, number, number, number]>;
  translations?: Record<string, [number, number, number]>;
}

export interface CharacterStagePoseState {
  ownership: StagePoseOwnership;
  blendAmount: number;
  data?: StagePoseData;
}

const MAX_POSE_BONES = 512;

function clampUnit(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : fallback;
}

function sanitizeVectorTuple(raw: unknown, expectedLen: number): number[] | null {
  if (!Array.isArray(raw) || raw.length !== expectedLen) return null;
  const out: number[] = [];
  for (const item of raw) {
    const n = Number(item);
    if (!Number.isFinite(n)) return null;
    out.push(n);
  }
  return out;
}

/** Validate and normalize a seat selection, or null when standing. */
export function normalizeCharacterSeat(
  input: unknown,
  fallback: CharacterSeatState | null = null,
): CharacterSeatState | null {
  if (input === null) return null;
  if (!input || typeof input !== "object") return fallback;
  const raw = input as Record<string, unknown>;
  if (typeof raw.seat !== "string" || !VALID_SEATS.has(raw.seat)) return fallback;
  const seat = raw.seat as SeatKind;
  const allowed = STYLES_FOR_SEAT[seat];
  const style =
    typeof raw.style === "string" && allowed.includes(raw.style as SitStyle)
      ? (raw.style as SitStyle)
      : allowed[0];
  const side: 1 | -1 = Number(raw.side) === -1 ? -1 : 1;
  return { seat, style, side };
}

/** Validate and normalize a stage pose override, or null for default AI motion. */
export function normalizeCharacterStagePose(
  input: unknown,
  fallback: CharacterStagePoseState | null = null,
): CharacterStagePoseState | null {
  if (input === null) return null;
  if (!input || typeof input !== "object") return fallback;
  const raw = input as Record<string, unknown>;
  const ownership: StagePoseOwnership =
    raw.ownership === "AI" || raw.ownership === "USER" || raw.ownership === "BLENDED"
      ? raw.ownership
      : fallback?.ownership ?? "BLENDED";
  const blendAmount = clampUnit(raw.blendAmount, fallback?.blendAmount ?? 0.6);

  let data: StagePoseData | undefined;
  if (raw.data && typeof raw.data === "object") {
    const rawData = raw.data as Record<string, unknown>;
    const rawBones = rawData.bones && typeof rawData.bones === "object" ? (rawData.bones as Record<string, unknown>) : {};
    const bones: Record<string, [number, number, number, number]> = {};
    let boneCount = 0;
    for (const [k, v] of Object.entries(rawBones)) {
      if (boneCount >= MAX_POSE_BONES) break;
      if (typeof k !== "string" || !k || k.length > 160) continue;
      const q = sanitizeVectorTuple(v, 4);
      if (!q) continue;
      bones[k] = q as [number, number, number, number];
      boneCount += 1;
    }

    const translations: Record<string, [number, number, number]> = {};
    if (rawData.translations && typeof rawData.translations === "object") {
      let transCount = 0;
      for (const [k, v] of Object.entries(rawData.translations as Record<string, unknown>)) {
        if (transCount >= MAX_POSE_BONES) break;
        if (typeof k !== "string" || !k || k.length > 160) continue;
        const t = sanitizeVectorTuple(v, 3);
        if (!t) continue;
        translations[k] = t as [number, number, number];
        transCount += 1;
      }
    }

    data = {
      version: 2,
      space: "bind",
      bones,
      ...(Object.keys(translations).length > 0 ? { translations } : {}),
    };
  }

  return { ownership, blendAmount, ...(data ? { data } : {}) };
}

/** Stable comparison key for detecting changes in persisted seat/pose state. */
export function stagePoseKey(
  seat: CharacterSeatState | null | undefined,
  stagePose: CharacterStagePoseState | null | undefined,
): string {
  return JSON.stringify({ seat: seat ?? null, stagePose: stagePose ?? null });
}
