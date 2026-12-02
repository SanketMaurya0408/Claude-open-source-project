/**
 * Mr. Friday V2.0 – Unified Context Intelligence Engine
 * 
 * Aggregates, scores, and reconciles:
 * 1. Current conversation history
 * 2. Long-term memory records (preferences, profile, episodic)
 * 3. Recent task history and active checkpoints
 * 4. Active foreground application & window geometry
 * 5. Active project disk state (git branch, modified files)
 * 6. Physical OS state revalidation before action dispatch
 * 
 * Every context element maintains strict provenance, timestamp, confidence,
 * and freshness metrics to eliminate stale assumptions.
 */

import { DesktopContextManager, getDesktopContextManager, DesktopSituationalContext } from "../desktopContext";
import { AdvancedMemoryStore } from "../../src/lib/memory/advancedMemoryStore";
import { TaskCheckpointStore, getTaskCheckpointStore, DurableCheckpoint } from "../taskCheckpoint";

export type ContextProvenance =
  | "conversation"
  | "long_term_memory"
  | "task_checkpoint"
  | "win32_os_api"
  | "physical_disk"
  | "visual_inspection";

export interface ContextItem<T = unknown> {
  id: string;
  provenance: ContextProvenance;
  timestamp: number;
  confidence: number; // 0.0 - 1.0
  freshnessMs: number;
  verified: boolean;
  data: T;
}

export interface UnifiedContextPacket {
  query?: string;
  assembledAt: number;
  activeWindow: ContextItem<{
    appName: string;
    title: string;
    pid: number;
    hwnd: number;
  }> | null;
  activeProject: ContextItem<{
    projectName: string;
    projectPath?: string;
    gitBranch?: string;
    uncommittedCount: number;
    activeFile?: string;
  }> | null;
  relevantMemories: ContextItem<string[]>;
  resolvedPreferences: ContextItem<Record<string, string>>;
  activeCheckpoints: ContextItem<DurableCheckpoint[]>;
  summary: string;
}

export class UnifiedContextEngine {
  private static instance: UnifiedContextEngine;
  private desktopContext: DesktopContextManager;
  private checkpointStore: TaskCheckpointStore;
  private memoryStore?: AdvancedMemoryStore;

  // Cache duration for physical state
  private readonly maxFreshnessMs = 5000;

  constructor(deps?: {
    desktopContext?: DesktopContextManager;
    checkpointStore?: TaskCheckpointStore;
    memoryStore?: AdvancedMemoryStore;
  }) {
    this.desktopContext = deps?.desktopContext || getDesktopContextManager();
    this.checkpointStore = deps?.checkpointStore || getTaskCheckpointStore();
    this.memoryStore = deps?.memoryStore;
  }

  public static getInstance(deps?: {
    desktopContext?: DesktopContextManager;
    checkpointStore?: TaskCheckpointStore;
    memoryStore?: AdvancedMemoryStore;
  }): UnifiedContextEngine {
    if (!UnifiedContextEngine.instance || deps) {
      UnifiedContextEngine.instance = new UnifiedContextEngine(deps);
    }
    return UnifiedContextEngine.instance;
  }

  public setMemoryStore(store: AdvancedMemoryStore): void {
    this.memoryStore = store;
  }

  /**
   * Assembles unified context combining real-time OS state, disk state, memories, and checkpoints.
   */
  public async assembleContext(query?: string): Promise<UnifiedContextPacket> {
    const now = Date.now();

    // 1. Physical OS active window query
    const sitCtx = await this.desktopContext.getSituationalContext();
    const activeWinItem: ContextItem<{ appName: string; title: string; pid: number; hwnd: number }> | null = sitCtx.activeWindow
      ? {
          id: `win_${sitCtx.activeWindow.hwnd}`,
          provenance: "win32_os_api",
          timestamp: sitCtx.timestamp,
          confidence: 0.99,
          freshnessMs: now - sitCtx.timestamp,
          verified: true,
          data: {
            appName: sitCtx.activeWindow.appName,
            title: sitCtx.activeWindow.title,
            pid: sitCtx.activeWindow.pid,
            hwnd: sitCtx.activeWindow.hwnd,
          },
        }
      : null;

    // 2. Physical disk project inspection
    const projItem: ContextItem<{
      projectName: string;
      projectPath?: string;
      gitBranch?: string;
      uncommittedCount: number;
      activeFile?: string;
    }> | null = sitCtx.activeProject
      ? {
          id: `proj_${sitCtx.activeProject.projectName}`,
          provenance: "physical_disk",
          timestamp: sitCtx.timestamp,
          confidence: 0.95,
          freshnessMs: now - sitCtx.timestamp,
          verified: true,
          data: {
            projectName: sitCtx.activeProject.projectName,
            projectPath: sitCtx.activeProject.projectPath,
            gitBranch: sitCtx.activeProject.gitBranch,
            uncommittedCount: sitCtx.activeProject.uncommittedChangesCount || 0,
            activeFile: sitCtx.activeProject.activeFile,
          },
        }
      : null;

    // 3. Relevant long-term memory queries
    let memoryTexts: string[] = [];
    const prefRecord: Record<string, string> = {};

    if (this.memoryStore) {
      if (query) {
        const found = await this.memoryStore.searchMemories(query, 5);
        memoryTexts = found.map((m) => m.text);
      } else {
        const recent = this.memoryStore.listMemories().slice(0, 5);
        memoryTexts = recent.map((m) => m.text);
      }

      // Check key domains
      const browserPref = this.memoryStore.resolvePreference("browser");
      if (browserPref) prefRecord["browser"] = browserPref;
      const idePref = this.memoryStore.resolvePreference("editor");
      if (idePref) prefRecord["editor"] = idePref;
    }

    const memoryItem: ContextItem<string[]> = {
      id: "mem_query",
      provenance: "long_term_memory",
      timestamp: now,
      confidence: 0.90,
      freshnessMs: 0,
      verified: true,
      data: memoryTexts,
    };

    const prefItem: ContextItem<Record<string, string>> = {
      id: "pref_resolved",
      provenance: "long_term_memory",
      timestamp: now,
      confidence: 0.95,
      freshnessMs: 0,
      verified: true,
      data: prefRecord,
    };

    // 4. Active Checkpoints & task history
    const allCheckpoints = this.checkpointStore.listCheckpoints();
    const activeCheckpoints = allCheckpoints.filter(
      (cp) => cp.plan.lifecycle === "EXECUTING" || cp.plan.lifecycle === "AWAITING_APPROVAL" || cp.plan.lifecycle === "PAUSED"
    );

    const cpItem: ContextItem<DurableCheckpoint[]> = {
      id: "cp_active",
      provenance: "task_checkpoint",
      timestamp: now,
      confidence: 0.98,
      freshnessMs: 0,
      verified: true,
      data: activeCheckpoints,
    };

    // 5. Construct summary
    const summaryParts: string[] = [];
    if (activeWinItem) {
      summaryParts.push(`Foreground app: ${activeWinItem.data.appName} ("${activeWinItem.data.title}")`);
    }
    if (projItem) {
      summaryParts.push(`Project: ${projItem.data.projectName} on branch ${projItem.data.gitBranch || "main"}`);
    }
    if (activeCheckpoints.length > 0) {
      summaryParts.push(`Active interrupted tasks: ${activeCheckpoints.length}`);
    }
    if (prefRecord["browser"]) {
      summaryParts.push(`Preferred browser: ${prefRecord["browser"]}`);
    }

    return {
      query,
      assembledAt: now,
      activeWindow: activeWinItem,
      activeProject: projItem,
      relevantMemories: memoryItem,
      resolvedPreferences: prefItem,
      activeCheckpoints: cpItem,
      summary: summaryParts.join(" | ") || "Desktop idle. No active project detected.",
    };
  }

  /**
   * Revalidates physical state before executing an action.
   * Eliminates stale window, process, or focus assumptions.
   */
  public async revalidatePhysicalState(expected: {
    appName?: string;
    hwnd?: number;
    pid?: number;
  }): Promise<{ valid: boolean; reason?: string; currentWindow?: any }> {
    const freshWin = await this.desktopContext.getActiveWindow();
    if (!freshWin) {
      return { valid: false, reason: "No active foreground window found on desktop." };
    }

    if (expected.hwnd && freshWin.hwnd !== expected.hwnd) {
      return {
        valid: false,
        reason: `Window focus changed: expected hwnd ${expected.hwnd}, but foreground is ${freshWin.hwnd} (${freshWin.appName}).`,
        currentWindow: freshWin,
      };
    }

    if (expected.appName && !freshWin.appName.toLowerCase().includes(expected.appName.toLowerCase())) {
      return {
        valid: false,
        reason: `Foreground application changed: expected "${expected.appName}", but found "${freshWin.appName}".`,
        currentWindow: freshWin,
      };
    }

    return { valid: true, currentWindow: freshWin };
  }
}

export function getUnifiedContextEngine(deps?: {
  desktopContext?: DesktopContextManager;
  checkpointStore?: TaskCheckpointStore;
  memoryStore?: AdvancedMemoryStore;
}): UnifiedContextEngine {
  return UnifiedContextEngine.getInstance(deps);
}
