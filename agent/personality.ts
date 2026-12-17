/**
 * Personality layer for task events.
 *
 * Turns factual task state ("File transfer complete") into a short line in
 * Unknown AI's voice ("Ho gaya."). It only phrases; it never changes what is
 * reported. Lines are suggestions: with a live voice session the Live model
 * voices them naturally, otherwise they are shown as a bubble. Recent lines
 * are not repeated back-to-back.
 */

export type TaskEventKind =
  | "started"
  | "need_confirmation"
  | "question"
  | "done"
  | "failed"
  | "login_required"
  | "waiting_for_user_input"
  | "stopped"
  | "recovered";

export type PersonalityMode = "unfiltered_companion" | "balanced" | "professional";

const LINES_UNFILTERED: Record<TaskEventKind, string[]> = {
  started: ["On it boss, dekh raha hoon.", "Haan bhai, kar raha hoon.", "Chill kar, ek sec.", "Dekhta hoon bhai."],
  need_confirmation: ["{detail} — kar doon boss?", "{detail}. Bhej doon?", "Bas confirm kar de bhai: {detail}"],
  question: ["{detail}"],
  done: ["Ho gaya boss.", "Done, sorted hai. {detail}", "Ye le, ho gaya.", "Kaam ho gaya — {detail}"],
  failed: ["Nahi hua yaar — {detail}", "Hmm, yahan atak gaya: {detail}", "Ye nahi hua bhai: {detail}"],
  login_required: ["Wait, {detail} mein login nahi hai boss.", "{detail} login maang raha hai — zara login kar de?"],
  waiting_for_user_input: ["Tu use kar raha hai na, main rukta hoon.", "Theek hai, tu kar le — main wait karta hoon."],
  stopped: ["Ruk gaya boss.", "Okay, band kar diya.", "Theek hai, chhod diya."],
  recovered: ["Ruk dusre tareeke se try karta hoon.", "Wait, doosra jugaad dekhta hoon."],
};

const LINES_PROFESSIONAL: Record<TaskEventKind, string[]> = {
  started: ["Processing your request, sir.", "Working on it now.", "Initiating task."],
  need_confirmation: ["Confirmation required: {detail}. Should I proceed?", "Please confirm: {detail}"],
  question: ["{detail}"],
  done: ["Task completed, sir.", "Completed: {detail}", "Done."],
  failed: ["Task failed: {detail}", "Execution encountered an error: {detail}"],
  login_required: ["Authentication required: {detail}.", "Please log in to proceed: {detail}"],
  waiting_for_user_input: ["System is currently in use. Pausing task.", "Standing by for user input."],
  stopped: ["Task stopped.", "Operation cancelled."],
  recovered: ["Attempting secondary execution path.", "Recovering operation."],
};

const LINES: Record<TaskEventKind, string[]> = {
  started: ["Ek sec, dekh rahi hoon.", "Haan, kar rahi hoon.", "Okay, ek minute.", "Dekhti hoon."],
  need_confirmation: ["{detail} — kar doon?", "{detail}. Bhej doon?", "Bas confirm kar do: {detail}"],
  question: ["{detail}"],
  done: ["Ho gaya.", "Ho gaya — {detail}", "Done. {detail}", "Ye lo, ho gaya."],
  failed: ["Nahi ho paaya — {detail}", "Hmm, atak gayi: {detail}", "Ye nahi hua: {detail}"],
  login_required: ["Wait, {detail} mein login nahi hai.", "{detail} login maang raha hai — tum login kar do?"],
  waiting_for_user_input: ["Tum use kar rahe ho, main ruk jaati hoon.", "Theek hai, tum karo — main wait karti hoon."],
  stopped: ["Ruk gayi.", "Okay, band kar diya.", "Theek hai, chhod diya."],
  recovered: ["Ek aur tareeke se try karti hoon.", "Wait, dusra rasta dekhti hoon."],
};

export class PersonalityVoice {
  private readonly recent: string[] = [];
  private mode: PersonalityMode = "unfiltered_companion";

  constructor(
    private readonly random: () => number = Math.random,
    mode: PersonalityMode = "unfiltered_companion"
  ) {
    this.mode = mode;
  }

  setMode(mode: PersonalityMode): void {
    this.mode = mode;
  }

  getMode(): PersonalityMode {
    return this.mode;
  }

  line(kind: TaskEventKind, detail = ""): string {
    const linesDict =
      this.mode === "unfiltered_companion"
        ? LINES_UNFILTERED
        : this.mode === "professional"
        ? LINES_PROFESSIONAL
        : LINES;
    const templates = linesDict[kind].filter((template) => detail || !template.includes("{detail}"));
    const pool = templates.length ? templates : linesDict[kind];
    const fresh = pool.filter((template) => !this.recent.includes(template));
    const choices = fresh.length ? fresh : pool;
    const template = choices[Math.floor(this.random() * choices.length) % choices.length];
    this.recent.push(template);
    if (this.recent.length > 6) this.recent.shift();
    return template.replace("{detail}", trimDetail(detail)).replace(/\s+—\s*$/, "").trim();
  }
}

function trimDetail(detail: string): string {
  const text = detail.replace(/\s+/g, " ").trim().replace(/\.$/, "");
  return text.length > 140 ? `${text.slice(0, 137)}…` : text;
}

/**
 * Instruction handed to the Live voice model so it voices a task event in
 * persona without inventing facts. The factual line is authoritative.
 */
export function voicePrompt(kind: TaskEventKind, suggested: string, facts: string): string {
  return [
    "PRIVATE TASK UPDATE — not something the user said.",
    `Event: ${kind}. Facts (authoritative, do not add or change facts): ${facts}`,
    `Say one short natural line in your own Hinglish voice, close to: "${suggested}"`,
    "No questions unless the event is a question or confirmation. Do not call tools in response to this update.",
  ].join("\n");
}
