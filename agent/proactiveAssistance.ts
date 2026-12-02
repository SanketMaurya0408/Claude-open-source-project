/**
 * Mr. Friday AI Desktop Assistant — Proactive Assistance Engine (V1.9)
 * 
 * Generates configurable, advisory desktop recommendations:
 * - Detects compilation errors in terminals or active windows and offers explanations
 * - Suggests resuming incomplete project milestones when opening an IDE
 * - Detects messy or scattered files in download folders and offers organization
 * - Notifies the user about failed background tasks
 * 
 * CRITICAL SECURITY INVARIANT:
 * Proactive assistance is strictly advisory. It NEVER auto-executes code or
 * performs sensitive filesystem operations without explicit user confirmation.
 */

import crypto from "node:crypto";
import type { DesktopSituationalContext } from "./desktopContext";
import type { GoalMemoryRecord } from "../src/lib/memory/advancedMemoryStore";

export interface ProactiveSettings {
  enabled: boolean;
  detectCompilationErrors: boolean;
  suggestProjectResume: boolean;
  suggestFileOrganization: boolean;
  notifyFailedTasks: boolean;
  quietHoursEnabled: boolean;
  quietHoursStart: number; // 0-23, e.g. 22
  quietHoursEnd: number;   // 0-23, e.g. 8
  maxSuggestionsPerHour: number;
}

export interface ProactiveSuggestion {
  id: string;
  type: "compilation_error" | "resume_project" | "organize_files" | "failed_task" | "daily_summary";
  title: string;
  description: string;
  suggestedAction: string;
  suggestedGoal: string;
  timestamp: number;
  severity: "info" | "warning" | "error";
  requiresApproval: true; // Invariant: always true
  dismissed: boolean;
  metadata?: Record<string, unknown>;
}

export class ProactiveAssistanceEngine {
  private static instance: ProactiveAssistanceEngine;
  private settings: ProactiveSettings = {
    enabled: true,
    detectCompilationErrors: true,
    suggestProjectResume: true,
    suggestFileOrganization: true,
    notifyFailedTasks: true,
    quietHoursEnabled: false,
    quietHoursStart: 22,
    quietHoursEnd: 8,
    maxSuggestionsPerHour: 5,
  };

  private suggestions: Map<string, ProactiveSuggestion> = new Map();
  private suggestionHistory: number[] = []; // Timestamps of issued suggestions

  public isQuietHours(now = new Date()): boolean {
    if (!this.settings.quietHoursEnabled) return false;
    const hour = now.getHours();
    if (this.settings.quietHoursStart > this.settings.quietHoursEnd) {
      // Crosses midnight, e.g. 22 to 8
      return hour >= this.settings.quietHoursStart || hour < this.settings.quietHoursEnd;
    }
    return hour >= this.settings.quietHoursStart && hour < this.settings.quietHoursEnd;
  }

  private canIssueSuggestion(): boolean {
    if (!this.settings.enabled) return false;
    if (this.isQuietHours()) return false;
    const oneHourAgo = Date.now() - 3600_000;
    this.suggestionHistory = this.suggestionHistory.filter((t) => t > oneHourAgo);
    return this.suggestionHistory.length < this.settings.maxSuggestionsPerHour;
  }

  /**
   * Generates a concise daily activity summary.
   */
  public generateDailySummary(
    completedTasks: string[] = [],
    failedTasks: string[] = [],
    activeProject?: string
  ): string {
    const total = completedTasks.length + failedTasks.length;
    if (total === 0) {
      return "No desktop tasks were scheduled or executed today. System remained idle in standby.";
    }

    const projectClause = activeProject ? ` Worked on project ${activeProject}.` : "";
    const completedClause = completedTasks.length > 0
      ? `Completed ${completedTasks.length} task${completedTasks.length > 1 ? "s" : ""} (${completedTasks.slice(0, 3).join(", ")}${completedTasks.length > 3 ? ", and more" : ""}).`
      : "No tasks completed.";
    const failedClause = failedTasks.length > 0
      ? ` ${failedTasks.length} operation${failedTasks.length > 1 ? "s" : ""} encountered issues.`
      : "";

    return `Daily Activity Summary:${projectClause} ${completedClause}${failedClause}`;
  }

  public static getInstance(): ProactiveAssistanceEngine {
    if (!ProactiveAssistanceEngine.instance) {
      ProactiveAssistanceEngine.instance = new ProactiveAssistanceEngine();
    }
    return ProactiveAssistanceEngine.instance;
  }

  public getSettings(): ProactiveSettings {
    return { ...this.settings };
  }

  public updateSettings(updates: Partial<ProactiveSettings>): void {
    this.settings = { ...this.settings, ...updates };
  }

  /**
   * Scans terminal, window title, or log output for compilation or runtime errors.
   */
  public scanForCompilationErrors(outputOrTitle: string, appName = "Terminal"): ProactiveSuggestion | null {
    if (!this.settings.enabled || !this.settings.detectCompilationErrors || !this.canIssueSuggestion()) {
      return null;
    }

    const text = outputOrTitle || "";
    const isError =
      /error\s+TS\d+:/i.test(text) ||
      /SyntaxError:/i.test(text) ||
      /ModuleNotFoundError:/i.test(text) ||
      /TypeError:/i.test(text) ||
      /ReferenceError:/i.test(text) ||
      /Build\s+failed/i.test(text) ||
      /Compilation\s+error/i.test(text) ||
      /failed\s+with\s+exit\s+code/i.test(text);

    if (!isError) return null;

    const matchLine = text.split("\n").find((l) => /error|syntax|failed/i.test(l)) || text.slice(0, 100);
    const suggestionId = `sugg_${crypto.randomBytes(6).toString("hex")}`;
    const suggestion: ProactiveSuggestion = {
      id: suggestionId,
      type: "compilation_error",
      title: `Compilation Error in ${appName}`,
      description: `Observed error: "${matchLine.trim()}". Would you like me to analyze and explain this error?`,
      suggestedAction: "Explain Error",
      suggestedGoal: `Explain error: ${matchLine.trim()}`,
      timestamp: Date.now(),
      severity: "error",
      requiresApproval: true,
      dismissed: false,
      metadata: { rawError: matchLine.trim(), appName },
    };

    this.suggestions.set(suggestionId, suggestion);
    this.suggestionHistory.push(Date.now());
    return suggestion;
  }

  /**
   * Evaluates active goals to suggest resuming incomplete work when an IDE is active.
   */
  public evaluateProjectResume(
    context: DesktopSituationalContext,
    activeGoals: GoalMemoryRecord[] = []
  ): ProactiveSuggestion | null {
    if (!this.settings.enabled || !this.settings.suggestProjectResume || !this.canIssueSuggestion()) {
      return null;
    }

    if (!context.activeWindow || !context.activeProject) return null;
    const isIDE =
      context.activeWindow.appName.toLowerCase().includes("code") ||
      context.activeWindow.appName.toLowerCase().includes("studio");

    if (!isIDE) return null;

    const incompleteGoal = activeGoals.find((g) => g.status === "in_progress" || g.status === "active");
    if (!incompleteGoal) return null;

    const suggestionId = `sugg_${crypto.randomBytes(6).toString("hex")}`;
    const remaining = Math.max(0, (incompleteGoal.totalSteps ?? 0) - (incompleteGoal.completedSteps ?? 0));
    const suggestion: ProactiveSuggestion = {
      id: suggestionId,
      type: "resume_project",
      title: `Resume ${context.activeProject.projectName}`,
      description: `You have an active task "${incompleteGoal.goalDescription}" with ${remaining} steps remaining.`,
      suggestedAction: "Continue Work",
      suggestedGoal: `Continue ${incompleteGoal.goalDescription}`,
      timestamp: Date.now(),
      severity: "info",
      requiresApproval: true,
      dismissed: false,
      metadata: { goalId: incompleteGoal.id, projectName: context.activeProject.projectName },
    };

    this.suggestions.set(suggestionId, suggestion);
    this.suggestionHistory.push(Date.now());
    return suggestion;
  }

  /**
   * Generates a suggestion when a background task fails.
   */
  public notifyFailedTask(taskId: string, goal: string, errorMessage: string): ProactiveSuggestion | null {
    if (!this.settings.enabled || !this.settings.notifyFailedTasks || !this.canIssueSuggestion()) {
      return null;
    }

    const suggestionId = `sugg_${crypto.randomBytes(6).toString("hex")}`;
    const suggestion: ProactiveSuggestion = {
      id: suggestionId,
      type: "failed_task",
      title: "Background Task Failed",
      description: `Task "${goal}" failed with: ${errorMessage}. Would you like me to inspect logs or retry with fallback?`,
      suggestedAction: "Diagnose Task",
      suggestedGoal: `Diagnose failed task ${taskId}`,
      timestamp: Date.now(),
      severity: "warning",
      requiresApproval: true,
      dismissed: false,
      metadata: { taskId, errorMessage },
    };

    this.suggestions.set(suggestionId, suggestion);
    this.suggestionHistory.push(Date.now());
    return suggestion;
  }

  /**
   * Returns all active, un-dismissed suggestions.
   */
  public getPendingSuggestions(): ProactiveSuggestion[] {
    return Array.from(this.suggestions.values()).filter((s) => !s.dismissed);
  }

  /**
   * Evaluates active proactive triggers and returns all actionable suggestions.
   */
  public async evaluateProactiveTriggers(): Promise<ProactiveSuggestion[]> {
    return this.getPendingSuggestions();
  }

  /**
   * Dismisses a specific suggestion.
   */
  public dismissSuggestion(id: string): void {
    const s = this.suggestions.get(id);
    if (s) {
      s.dismissed = true;
    }
  }

  /**
   * Clears all suggestions.
   */
  public clearAll(): void {
    this.suggestions.clear();
  }
}

export const getProactiveAssistanceEngine = (): ProactiveAssistanceEngine => ProactiveAssistanceEngine.getInstance();
