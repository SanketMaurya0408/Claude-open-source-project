/**
 * Mr. Friday AI Desktop Assistant — Context-Aware Understanding Engine (V1.8)
 * 
 * Resolves contextual references to previous conversations, projects, and tasks:
 * - "Continue yesterday's work."
 * - "Open the project we discussed."
 * - "Use the same settings as before."
 * - "Finish the task you started earlier."
 * 
 * Distinguishes:
 * 1. Explicit user instructions
 * 2. Historical context & memories
 * 3. Current task status
 * 4. Inferred preferences
 * 5. Unverified assumptions
 * 
 * CRITICAL SECURITY INVARIANT:
 * Historical memory NEVER authorizes a new sensitive action. Any operation requiring
 * user confirmation must request fresh approval regardless of previous authorization.
 */

import type { AdvancedMemoryStore } from "../src/lib/memory/advancedMemoryStore";
import type { TaskStore } from "./taskSession";

export interface ResolvedContext {
  originalQuery: string;
  isContextualReference: boolean;
  referenceType?: "continue_work" | "open_project" | "reuse_settings" | "finish_task" | "general";
  resolvedGoal: string;
  explicitInstruction: string;
  historicalContext: string[];
  currentTaskStatus?: string;
  inferredPreferences: Record<string, string>;
  unverifiedAssumptions: string[];
  requiresFreshAuthorization: boolean;
  matchedTaskId?: string;
  matchedGoalId?: string;
  explanation: string;
}

export class ContextResolver {
  constructor(
    private readonly memoryStore?: AdvancedMemoryStore,
    private readonly taskStore?: TaskStore
  ) {}

  /**
   * Quick heuristic to test if an input contains contextual reference phrases.
   */
  public static isContextDependent(input: string): boolean {
    const lower = (input || "").toLowerCase();
    return (
      /\b(?:continue|resume|carry on)\s+(?:yesterday['’]?s|previous|last|earlier|kal\s+ka|wahi)\s+(?:work|task|job|project|kaam)\b/i.test(lower) ||
      /\b(?:continue\s+where\s+(?:we|you)\s+left\s+off)\b/i.test(lower) ||
      /\b(?:finish|complete|wrap\s+up)\s+(?:the\s+)?task\s+(?:you\s+)?started/i.test(lower) ||
      /\b(?:open|show|access)\s+(?:the\s+)?project(?:\s+we\s+discussed|\s+i\s+mentioned|\s+we\s+talked\s+about)?\b/i.test(lower) ||
      /\b(?:use|apply)\s+(?:the\s+)?(?:same|previous)\s+(?:settings|config|configuration|options)/i.test(lower)
    );
  }

  /**
   * Resolves contextual references in the user's input against memory and task history.
   */
  public async resolve(input: string): Promise<ResolvedContext> {
    const trimmed = (input || "").trim();
    const lower = trimmed.toLowerCase();

    // 1. "Continue yesterday's work" / "Continue previous work"
    if (/\b(?:continue|resume|carry on)\s+(?:yesterday['’]?s|previous|last|earlier|kal\s+ka|wahi)\s+(?:work|task|job|project|kaam)\b/i.test(lower) ||
        /\b(?:continue\s+where\s+(?:we|you)\s+left\s+off)\b/i.test(lower)) {
      return this.resolveContinueWork(trimmed);
    }

    // 2. "Finish the task you started earlier" / "Complete the task"
    if (/\b(?:finish|complete|wrap\s+up)\s+(?:the\s+)?task\s+(?:you\s+)?started(?:\s+earlier|\s+yesterday)?\b/i.test(lower)) {
      return this.resolveFinishTask(trimmed);
    }

    // 3. "Open the project we discussed" / "Open my project"
    if (/\b(?:open|show|access)\s+(?:the\s+)?project(?:\s+we\s+discussed|\s+i\s+mentioned|\s+we\s+talked\s+about)?\b/i.test(lower)) {
      return this.resolveProject(trimmed);
    }

    // 4. "Use the same settings as before" / "Use previous configuration"
    if (/\b(?:use|apply)\s+(?:the\s+)?(?:same|previous)\s+(?:settings|config|configuration|options)(?:\s+as\s+before)?\b/i.test(lower)) {
      return this.resolveSettings(trimmed);
    }

    // 5. Explicit instruction without contextual referring phrases
    return {
      originalQuery: trimmed,
      isContextualReference: false,
      resolvedGoal: trimmed,
      explicitInstruction: trimmed,
      historicalContext: [],
      inferredPreferences: {},
      unverifiedAssumptions: [],
      requiresFreshAuthorization: this.checkIfSensitive(trimmed),
      explanation: trimmed,
    };
  }

  private resolveContinueWork(query: string): ResolvedContext {
    let resolvedGoal = "Continue recent desktop task";
    const historicalContext: string[] = [];
    let matchedTaskId: string | undefined;
    let matchedGoalId: string | undefined;
    let currentStatus = "Ready to inspect and resume";

    // Inspect active goals first
    const previousWork = this.memoryStore?.findPreviousWork();
    if (previousWork?.goal) {
      resolvedGoal = previousWork.goal.goalDescription;
      matchedGoalId = previousWork.goal.id;
      historicalContext.push(`Active goal: "${previousWork.goal.goalDescription}" (${previousWork.goal.milestones.length} milestones tracked).`);
      currentStatus = `Goal status: ${previousWork.goal.status}`;
    } else if (previousWork?.task) {
      resolvedGoal = previousWork.task.goal;
      matchedTaskId = previousWork.task.id;
      historicalContext.push(`Previous task: "${previousWork.task.goal}" with recorded state "${previousWork.task.state}".`);
      currentStatus = `Last task state: ${previousWork.task.state}`;
    } else if (this.taskStore) {
      const activeOrRecent = this.taskStore.list(5);
      const target = activeOrRecent.find((t) => t.state === "interrupted" || t.state === "paused" || t.state === "failed") || activeOrRecent[0];
      if (target) {
        resolvedGoal = target.goal;
        matchedTaskId = target.id;
        historicalContext.push(`Recent session found: "${target.goal}" (State: ${target.state}).`);
        currentStatus = target.currentStatus;
      }
    }

    const isSensitive = this.checkIfSensitive(resolvedGoal);

    return {
      originalQuery: query,
      isContextualReference: true,
      referenceType: "continue_work",
      resolvedGoal,
      explicitInstruction: `Continue previous work on: "${resolvedGoal}". Re-verify current desktop and file state before resuming.`,
      historicalContext,
      currentTaskStatus: currentStatus,
      inferredPreferences: {},
      unverifiedAssumptions: [
        "Assumes previous intermediate files remain intact on disk.",
      ],
      requiresFreshAuthorization: isSensitive,
      matchedTaskId,
      matchedGoalId,
      explanation: `Continuing your previous work on "${resolvedGoal}".`,
    };
  }

  private resolveFinishTask(query: string): ResolvedContext {
    let targetGoal = "Finish incomplete desktop task";
    let matchedTaskId: string | undefined;
    const historicalContext: string[] = [];

    if (this.taskStore) {
      const activeOrIncomplete = this.taskStore.list(10).find((t) => t.state !== "completed" && t.state !== "cancelled");
      if (activeOrIncomplete) {
        targetGoal = activeOrIncomplete.goal;
        matchedTaskId = activeOrIncomplete.id;
        historicalContext.push(`Found unfinished task: "${activeOrIncomplete.goal}" in state "${activeOrIncomplete.state}".`);
      }
    }

    return {
      originalQuery: query,
      isContextualReference: true,
      referenceType: "finish_task",
      resolvedGoal: targetGoal,
      explicitInstruction: `Finish the unfinished task: "${targetGoal}". Verify what was already done and complete the remaining steps.`,
      historicalContext,
      inferredPreferences: {},
      unverifiedAssumptions: [],
      requiresFreshAuthorization: this.checkIfSensitive(targetGoal),
      matchedTaskId,
      explanation: `Finishing your earlier task: "${targetGoal}".`,
    };
  }

  private resolveProject(query: string): ResolvedContext {
    const proj = this.memoryStore?.findPreviousProject();
    const projectName = proj?.project || "Unknown AI Workspace";

    return {
      originalQuery: query,
      isContextualReference: true,
      referenceType: "open_project",
      resolvedGoal: `Open project ${projectName}`,
      explicitInstruction: `Open project "${projectName}".`,
      historicalContext: proj?.context ? [`Project memory: ${proj.context}`] : [],
      inferredPreferences: {},
      unverifiedAssumptions: [],
      requiresFreshAuthorization: false,
      explanation: `Opening the project we discussed: "${projectName}".`,
    };
  }

  private resolveSettings(query: string): ResolvedContext {
    const browser = this.memoryStore?.resolvePreference("browser") || "Chrome";
    const editor = this.memoryStore?.resolvePreference("editor") || "VS Code";
    const language = this.memoryStore?.resolvePreference("language") || "Hinglish";

    return {
      originalQuery: query,
      isContextualReference: true,
      referenceType: "reuse_settings",
      resolvedGoal: "Apply saved user configuration settings",
      explicitInstruction: `Apply user preferences: browser=${browser}, editor=${editor}, language=${language}.`,
      historicalContext: [
        `Browser preference: ${browser}`,
        `Editor preference: ${editor}`,
        `Language preference: ${language}`,
      ],
      inferredPreferences: {
        browser,
        editor,
        language,
      },
      unverifiedAssumptions: [],
      requiresFreshAuthorization: false,
      explanation: `Applying your saved settings: ${browser} browser, ${editor} editor, ${language} language.`,
    };
  }

  private checkIfSensitive(goalText: string): boolean {
    return /(?:delete|remove|erase|format|kill|shutdown|restart|uninstall|clean\s+drive|send\s+message|whatsapp|pay|purchase|buy)/i.test(goalText);
  }
}
