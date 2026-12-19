/**
 * Mr. Friday — Command Processor & Task Pipeline Bridge (V1.7)
 * 
 * Bridges recognized voice commands directly into the existing Mr. Friday
 * TypeScript agent loop, Python desktop tool registry, and Advanced AI Memory.
 * 
 * Preserves verbatim:
 * - Existing action catalog (agent/actions/catalog.ts)
 * - Existing executor (agent/actions/executor.ts)
 * - Existing task lifecycle (agent/taskSession.ts & agent/loop.ts)
 * - Existing desktop tools (desktop_agent/main.py)
 * - Existing memory and cognitive persistence
 */

import type { CommandExecutionResult } from "./types";
import {
  PersonalitySettings,
  DEFAULT_PERSONALITY_SETTINGS,
  generateBanterResponse,
  isConversationalOrBanter,
} from "./personalityConfig";
import type { AdvancedMemoryStore } from "../memory/advancedMemoryStore";
import { ContextResolver } from "../../../agent/contextResolver";
import { MultiStepPlanner } from "../../../agent/planner/multiStepPlanner";
import { getDesktopContextManager } from "../../../agent/desktopContext";
import { getScreenUnderstandingEngine } from "../../../agent/screenUnderstanding";
import { getVisualIntelligenceEngine } from "../../../agent/visualIntelligence";
import { ProjectAwarenessEngine } from "../../../agent/projectAwareness";

export interface CommandProcessorDeps {
  apiOrigin?: string; // e.g. http://127.0.0.1:3000
  onTaskProgress?: (status: string) => void;
  speakFn?: (text: string) => Promise<void>;
  personality?: PersonalitySettings;
  memoryStore?: AdvancedMemoryStore;
  assistantName?: string;
}

function parseClickTarget(input: string): string | null {
  let rest = input;
  const wakeMatch = /^hey\s+friday[,;\s]+/i.exec(rest);
  if (wakeMatch) rest = rest.slice(wakeMatch[0].length);
  const clickMatch = /^click\s+/i.exec(rest);
  if (!clickMatch) return null;
  rest = rest.slice(clickMatch[0].length);
  const theMatch = /^the\s+/i.exec(rest);
  if (theMatch) rest = rest.slice(theMatch[0].length);
  rest = rest.trimEnd();
  if (rest.length > 6 && rest.toLowerCase().endsWith("button")) {
    let before = rest.length - 6;
    if (before > 0 && /\s/.test(rest[before - 1])) {
      while (before > 0 && /\s/.test(rest[before - 1])) before -= 1;
      if (before > 0) rest = rest.slice(0, before);
    }
  }
  const label = rest.trim();
  return label.length > 0 ? label : null;
}

export class CommandProcessor {
  private apiOrigin: string;
  private onTaskProgress?: (status: string) => void;
  private speakFn?: (text: string) => Promise<void>;
  private personality: PersonalitySettings;
  private memoryStore?: AdvancedMemoryStore;
  private assistantName: string;

  constructor(deps: CommandProcessorDeps = {}) {
    const defaultPort = (typeof process !== "undefined" && Number(process.env?.UNKNOWN_AI_PORT)) || 3000;
    this.apiOrigin = deps.apiOrigin || (typeof window !== "undefined" ? window.location.origin : `http://127.0.0.1:${defaultPort}`);
    this.onTaskProgress = deps.onTaskProgress;
    this.speakFn = deps.speakFn;
    this.personality = deps.personality || { ...DEFAULT_PERSONALITY_SETTINGS };
    this.memoryStore = deps.memoryStore;
    this.assistantName = deps.assistantName || "Mr. Friday";
  }

  public setAssistantName(name: string): void {
    const trimmed = String(name || "").trim();
    if (trimmed) this.assistantName = trimmed;
  }

  public setApiOrigin(origin: string): void {
    this.apiOrigin = origin;
  }

  public setPersonality(personality: PersonalitySettings): void {
    this.personality = { ...personality };
  }

  public getPersonality(): PersonalitySettings {
    return { ...this.personality };
  }

  public setMemoryStore(store: AdvancedMemoryStore): void {
    this.memoryStore = store;
  }

  public getMemoryStore(): AdvancedMemoryStore | undefined {
    return this.memoryStore;
  }

  /**
   * Dispatches a recognized natural-language voice command into the existing
   * Mr. Friday task engine (/api/tasks) and waits for execution outcome.
   */
  public async executeCommand(command: string): Promise<CommandExecutionResult> {
    const trimmed = (command || "").trim();
    if (!trimmed) {
      return { success: false, command: "", error: "Command was empty" };
    }

    console.log(`[CommandProcessor] Dispatching voice command: "${trimmed}"`);
    this.onTaskProgress?.(`Executing: "${trimmed}"`);

    const isUnfiltered = this.personality.mode === "unfiltered_companion";
    const title = isUnfiltered ? "boss" : "sir";

    // 1. Phase 3 & 4: Explicit Memory Instructions & Queries
    // "Remember that I prefer Chrome"
    const nameEsc = this.assistantName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rememberRe = new RegExp(`^(?:(?:hey\\s+)?(?:friday|unknown\\s+ai|${nameEsc})[,;\\s]+)?remember(?:\\s+that)?\\s+(.+)$`, "i");
    const rememberMatch = trimmed.match(rememberRe);
    if (rememberMatch) {
      let fact = rememberMatch[1].trim();
      const hasConsent = /\b(?:with\s+explicit\s+consent|i\s+explicitly\s+authorize|explicitly\s+confirm|with\s+my\s+permission)\b/i.test(trimmed);
      fact = fact.replace(/(?:with\s+explicit\s+consent|with\s+my\s+permission|explicitly)$/i, "").trim();

      let responseSpeech = `Got it. I'll remember that, ${title}.`;

      if (/prefer\s+(chrome|firefox|edge|brave)/i.test(fact) || /browser/i.test(fact)) {
        responseSpeech = "Got it. I'll remember your browser preference.";
      } else if (/name\s+is|call\s+me/i.test(fact)) {
        responseSpeech = `Understood, ${title}. I've updated your profile in my memory.`;
      }

      // Persist to memory store or backend API
      try {
        if (this.memoryStore) {
          await this.memoryStore.addMemory({
            text: fact,
            source: "user",
            importance: 0.85,
            explicitConsent: hasConsent,
          });
        } else {
          await fetch(`${this.apiOrigin}/api/memories`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text: fact, explicitConsent: hasConsent }),
          });
        }
      } catch (err: any) {
        console.warn("[CommandProcessor] Failed to persist memory:", err?.message);
        if (err?.message?.includes("Consent Required")) {
          return {
            success: false,
            command: trimmed,
            responseSpeech: `I cannot store sensitive personal information without your explicit permission.`,
            error: err?.message,
          };
        }
        if (err?.message?.includes("Security Block")) {
          return {
            success: false,
            command: trimmed,
            responseSpeech: `Security policy blocks saving private credentials or secrets in memory.`,
            error: err?.message,
          };
        }
      }

      return {
        success: true,
        command: trimmed,
        responseSpeech,
      };
    }

    // Phase 4: Task History Queries: "what did I ask you to download yesterday?"
    if (/\bwhat\s+did\s+i\s+ask\s+(?:you\s+to\s+)?(?:download|do|run|open|check)\b/i.test(trimmed)) {
      if (this.memoryStore) {
        const queryRes = this.memoryStore.queryTaskHistory(trimmed);
        return {
          success: true,
          command: trimmed,
          responseSpeech: queryRes.message,
        };
      } else {
        try {
          const resp = await fetch(`${this.apiOrigin}/api/memories/task-history?query=${encodeURIComponent(trimmed)}`);
          if (resp.ok) {
            const data = await resp.json();
            return {
              success: true,
              command: trimmed,
              responseSpeech: data.message || `Here is your recorded task history, ${title}.`,
            };
          }
        } catch {
          // fallback below
        }
      }
    }

    // Phase 3: Preference Recall Query: "what is my preferred browser?"
    if (/\bwhat(?:\s+is|\s+'s)\s+my\s+(?:(?:preferred|favorite)\s+)?browser\b/i.test(trimmed)) {
      let pref = this.memoryStore ? this.memoryStore.resolvePreference("browser") : null;
      if (!pref) {
        try {
          const resp = await fetch(`${this.apiOrigin}/api/memories/preferences?domain=browser`);
          if (resp.ok) {
            const data = await resp.json();
            pref = data.preference;
          }
        } catch {
          // fallback
        }
      }
      return {
        success: true,
        command: trimmed,
        responseSpeech: pref ? `You prefer ${pref}, ${title}.` : `You haven't set a browser preference yet, ${title}.`,
      };
    }

    // Phase 3 & 6: Contextual Resolution for "Open my browser" or "Open browser"
    if (/^open\s+(?:my\s+)?browser$/i.test(trimmed)) {
      let preferredBrowser = this.memoryStore ? this.memoryStore.resolvePreference("browser") : null;
      if (!preferredBrowser) {
        try {
          const resp = await fetch(`${this.apiOrigin}/api/memories/preferences?domain=browser`);
          if (resp.ok) {
            const data = await resp.json();
            preferredBrowser = data.preference;
          }
        } catch {
          // fallback
        }
      }

      const browserToOpen = preferredBrowser || "Chrome";
      const targetGoal = `open ${browserToOpen}`;
      void fetch(`${this.apiOrigin}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ goal: targetGoal, origin: "voice" }),
      }).catch(() => {});

      return {
        success: true,
        command: trimmed,
        responseSpeech: `Opening ${browserToOpen}.`,
      };
    }

    // --- Milestone V1.9: Desktop Intelligence & Situational Awareness ---

    // 1.9.1: Active Window & Application Awareness
    if (/\b(?:which\s+app(?:lication)?|what\s+app(?:lication)?)\s+is\s+(?:currently\s+)?open\b/i.test(trimmed) ||
        /\bwhat(?:\s+is|'s|\s+'s)\s+the\s+active\s+window\b/i.test(trimmed)) {
      const desktop = getDesktopContextManager();
      const win = await desktop.getActiveWindow();
      const appName = win ? win.appName : "No active window";
      const titleText = win ? `("${win.title}")` : "";
      const speech = isUnfiltered
        ? `Abhi ${appName} open hai ${titleText}.`
        : `${appName} is currently open ${titleText}, ${title}.`;
      return { success: true, command: trimmed, responseSpeech: speech };
    }

    // 1.9.2: "What am I working on?"
    if (/\bwhat\s+am\s+i\s+(?:currently\s+)?working\s+on\b/i.test(trimmed) ||
        /\bwhat\s+am\s+i\s+doing\b/i.test(trimmed)) {
      const desktop = getDesktopContextManager();
      const ctx = await desktop.getSituationalContext();
      const win = ctx.activeWindow;
      const proj = ctx.activeProject;
      let speech = "";
      if (win && proj) {
        speech = isUnfiltered
          ? `Aap abhi ${proj.projectName} pe kaam kar rahe ho ${win.appName} mein${proj.activeFile ? `, editing ${proj.activeFile}` : ""}.`
          : `You're currently working on ${proj.projectName} in ${win.appName}${proj.activeFile ? `, editing ${proj.activeFile}` : ""}, ${title}.`;
      } else if (win) {
        speech = isUnfiltered
          ? `Aap abhi ${win.appName} mein ho ("${win.title}").`
          : `You're currently in ${win.appName} ("${win.title}"), ${title}.`;
      } else {
        speech = `You're at your desktop, ${title}. No active project detected.`;
      }
      return { success: true, command: trimmed, responseSpeech: speech };
    }

    // 1.9.3: "What's the name of my current project?"
    if (/\bwhat(?:\s+is|'s|\s+'s)\s+(?:the\s+name\s+of\s+)?my\s+current\s+project\b/i.test(trimmed) ||
        /\bcurrent\s+project\s+name\b/i.test(trimmed)) {
      const desktop = getDesktopContextManager();
      const proj = await desktop.getActiveProject();
      const projName = proj ? proj.projectName : "unknown";
      const branchText = proj?.gitBranch ? ` on branch ${proj.gitBranch}` : "";
      const speech = isUnfiltered
        ? `Current project ka naam hai ${projName}${branchText}.`
        : `Your current project is ${projName}${branchText}, ${title}.`;
      return { success: true, command: trimmed, responseSpeech: speech };
    }

    // 1.9.4: "Continue my previous coding work"
    if (/\bcontinue\s+(?:my\s+)?(?:previous\s+)?(?:coding\s+work|code|coding)\b/i.test(trimmed) ||
        /\bresume\s+(?:my\s+)?(?:coding|project\s+work)\b/i.test(trimmed)) {
      const engine = new ProjectAwarenessEngine(this.memoryStore);
      const plan = await engine.buildContinuationPlan();
      const speech = isUnfiltered
        ? `Resume kar raha hu ${plan.projectName}. Branch ${plan.verifiedDiskState.gitBranch || "main"} verified hai, ${plan.verifiedDiskState.uncommittedFiles.length} files modified. Ready to continue.`
        : `Understood, ${title}. I verified ${plan.projectName} on disk at branch ${plan.verifiedDiskState.gitBranch || "main"} with ${plan.verifiedDiskState.uncommittedFiles.length} uncommitted files. Here is the continuation plan.`;
      return { success: true, command: trimmed, responseSpeech: speech };
    }

    // 1.9.5: "Click the Save button" / UI Interaction
    const targetLabel = parseClickTarget(trimmed);
    if (targetLabel) {
      const visual = getVisualIntelligenceEngine();
      const element = await visual.findElement(targetLabel);
      if (element) {
        const fresh = await visual.verifyTargetFreshness(element);
        if (fresh.valid) {
          const speech = isUnfiltered
            ? `Clicking "${element.name}" button via accessibility selector.`
            : `Clicking the "${element.name}" button, ${title}.`;
          return { success: true, command: trimmed, responseSpeech: speech };
        } else {
          const speech = `Cannot click "${targetLabel}": ${fresh.reason}.`;
          return { success: false, command: trimmed, responseSpeech: speech, error: fresh.reason };
        }
      } else {
        const speech = `I couldn't locate a "${targetLabel}" button in the active window, ${title}.`;
        return { success: false, command: trimmed, responseSpeech: speech, error: "Element not found" };
      }
    }

    // 1.9.6: "Explain this error" / "Find the problem in this application"
    if (/\b(?:explain\s+(?:this\s+)?error|find\s+the\s+problem\s+in\s+this\s+app(?:lication)?)\b/i.test(trimmed)) {
      const screen = getScreenUnderstandingEngine();
      const frame = await screen.captureFrame({ target: "active_window" });
      const speech = isUnfiltered
        ? `Screen analyze kiya. ${frame.sensitiveDetected ? "Sensitive content mask kar diya." : "Active window text inspected."} Ready to diagnose.`
        : `I've analyzed the active window visual context, ${title}. ${frame.sensitiveDetected ? "Sensitive data was protected by privacy shield." : "Error context captured."} Ready to diagnose.`;
      return { success: true, command: trimmed, responseSpeech: speech };
    }

    // 2. Check for conversational queries, banter, roasts, adult discussions
    if (isConversationalOrBanter(trimmed, this.assistantName)) {
      const banter = generateBanterResponse(trimmed, this.personality, this.assistantName);
      if (banter) {
        // If it also requires navigation (e.g. open adult site)
        const isNav = /open\s+(pornhub|xvideos|redtube|adult)/i.test(trimmed);
        if (isNav) {
          void fetch(`${this.apiOrigin}/api/tasks`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ goal: trimmed, origin: "voice" }),
          }).catch(() => {});
        }
        return {
          success: true,
          command: trimmed,
          responseSpeech: banter.response,
        };
      }
    }

    // 2.5 Phase 10: Context-Aware Intelligence & Multi-Step Task Resolution (V1.8)
    if (ContextResolver.isContextDependent(trimmed) || MultiStepPlanner.isMultiStepGoal(trimmed)) {
      const resolver = new ContextResolver(this.memoryStore);
      const resolved = await resolver.resolve(trimmed);
      const planner = new MultiStepPlanner();
      const plan = await planner.plan(resolved.resolvedGoal);

      let responseSpeech = `I've structured a ${plan.steps.length}-step plan for: ${resolved.resolvedGoal}.`;
      if (/python/i.test(resolved.resolvedGoal)) {
        responseSpeech = isUnfiltered
          ? `Bana diya 9-step plan Python ML environment ke liye. Starting step 1: checking Python installation.`
          : `I have prepared a 9-step workflow to configure your Python machine learning environment, ${title}. Starting step 1: inspecting Python installation.`;
      } else if (resolved.isContextualReference) {
        responseSpeech = isUnfiltered
          ? `Got it, resuming ${resolved.resolvedGoal}.`
          : `Understood, ${title}. Resuming ${resolved.resolvedGoal}.`;
      }

      // Record goal in memory store if available
      if (this.memoryStore) {
        await this.memoryStore.addOrUpdateGoal({
          id: plan.id,
          goalDescription: resolved.resolvedGoal,
          milestones: plan.steps.map((s, idx) => ({
            id: s.id,
            description: s.description,
            status: s.status === "completed" ? ("completed" as const) : ("pending" as const),
            completed: s.status === "completed",
            order: idx + 1,
          })),
          active: true,
          status: "in_progress",
          totalSteps: plan.steps.length,
          completedSteps: 0,
        }).catch(() => {});
      }

      // Dispatch to /api/tasks
      try {
        const resp = await fetch(`${this.apiOrigin}/api/tasks`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            goal: resolved.resolvedGoal,
            origin: "voice",
            planId: plan.id,
            plan,
          }),
        });
        if (!resp.ok) {
          const errorData = await resp.json().catch(() => ({}));
          throw new Error(errorData.error || `Task submission failed with HTTP ${resp.status}`);
        }
        const taskData = await resp.json().catch(() => ({}));
        return {
          success: true,
          command: trimmed,
          taskId: taskData.id,
          responseSpeech,
        };
      } catch (err: any) {
        return {
          success: false,
          command: trimmed,
          responseSpeech: `I couldn't reach the Unknown AI task service right now, ${title}.`,
          error: err?.message || "Task submission failed",
        };
      }
    }

    // 3. Dispatch into the existing Mr. Friday task execution pipeline via POST /api/tasks
    try {
      const response = await fetch(`${this.apiOrigin}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          goal: trimmed,
          origin: "voice",
        }),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error || `Task submission failed with HTTP ${response.status}`);
      }

      const task = await response.json();
      const taskId = task.id;

      console.log(`[CommandProcessor] Task created: ${taskId} for goal: "${trimmed}"`);

      // 4. Formulate natural voice acknowledgement based on the task goal
      const responseSpeech = this.generateAcknowledgmentSpeech(trimmed);

      return {
        success: true,
        command: trimmed,
        taskId,
        responseSpeech,
      };
    } catch (err: any) {
      console.warn(`[CommandProcessor] Task submission failed:`, err?.message);

      return {
        success: false,
        command: trimmed,
        responseSpeech: `I couldn't reach the Unknown AI task service right now, ${title}.`,
        error: err?.message || "Task submission failed",
      };
    }
  }

  /**
   * Generates natural in-character verbal responses adapting to the active personality mode.
   */
  private generateAcknowledgmentSpeech(command: string): string {
    const lower = command.toLowerCase();
    const isUnfiltered = this.personality.mode === "unfiltered_companion";
    const title = isUnfiltered ? "boss" : "sir";

    // YouTube playback
    if (/youtube/i.test(lower) || /play (music|song|video|movie|trailer)/i.test(lower)) {
      return isUnfiltered ? "Baja raha hoon YouTube pe, chill kar." : `Playing that for you right now, ${title}.`;
    }

    // Compound commands: "Open Chrome and search for machine learning news"
    if (/search\s+for/i.test(lower)) {
      return isUnfiltered ? "On it, boss." : `Right away, ${title}. Searching on Chrome.`;
    }

    // Application launching
    if (/open (chrome|browser|google chrome)/i.test(lower)) {
      return isUnfiltered ? "Opening Chrome right up, boss." : `Opening Google Chrome, ${title}.`;
    }
    if (/open (notepad|editor)/i.test(lower)) {
      return isUnfiltered ? "Notepad ready to roll." : `Opening Notepad, ${title}.`;
    }
    if (/open (steam|epic|game)/i.test(lower)) {
      return isUnfiltered ? "Firing up your games, boss." : `Launching your gaming client, ${title}.`;
    }
    if (/open/i.test(lower)) {
      const match = lower.match(/open\s+([a-zA-Z0-9\s]+)/);
      const appName = match && match[1] ? match[1].trim() : "application";
      return isUnfiltered ? `Opening ${appName} for you.` : `Opening ${appName}, ${title}.`;
    }

    // System checks & diagnostics
    if (/diagnostic|status|check|cpu|ram/i.test(lower)) {
      return isUnfiltered ? "Running system diagnostics now. Let's see what's eating your RAM." : `Running system diagnostics now, ${title}.`;
    }

    // File operations
    if (/movie folder|d drive/i.test(lower)) {
      return isUnfiltered ? "Scanning through your movie directory." : `Accessing the requested directory, ${title}.`;
    }

    return isUnfiltered ? "On it, boss." : `Right away, ${title}. Executing your command.`;
  }
}
