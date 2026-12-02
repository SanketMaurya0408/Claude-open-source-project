/**
 * Mr. Friday AI Desktop Assistant — Project Awareness & Continuation Engine (V1.9)
 * 
 * Provides verified situational understanding of development projects:
 * - Detects active project from VS Code, Windows Terminal, File Explorer, or memory
 * - Inspects actual disk state (Git branch, uncommitted modifications, recent files)
 * - Cross-references physical disk state against recorded goals in AdvancedMemoryStore
 * - Builds verified, actionable continuation plans without blind assumptions
 */

import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { getDesktopContextManager, ActiveProjectInfo } from "./desktopContext";
import type { AdvancedMemoryStore, GoalMemoryRecord } from "../src/lib/memory/advancedMemoryStore";
import type { PlanStep } from "./planTypes";

export interface VerifiedProjectState {
  projectName: string;
  projectPath: string;
  existsOnDisk: boolean;
  isGitRepo: boolean;
  gitBranch?: string;
  uncommittedFiles: string[];
  recentModifiedFiles: string[];
  activeFile?: string;
  lastDiskActivity: number;
}

export interface ProjectContinuationPlan {
  projectName: string;
  projectPath: string;
  verifiedDiskState: VerifiedProjectState;
  associatedGoal?: GoalMemoryRecord | null;
  pendingWorkSummary: string;
  recommendedSteps: string[];
  suggestedPlanSteps: PlanStep[];
  explanation: string;
}

export class ProjectAwarenessEngine {
  constructor(private readonly memoryStore?: AdvancedMemoryStore) {}

  /**
   * Performs end-to-end project awareness and builds a verified continuation plan.
   */
  public async buildContinuationPlan(customQuery?: string): Promise<ProjectContinuationPlan> {
    const desktop = getDesktopContextManager();

    // 1. Identify active project from desktop context or memory
    let activeProject = await desktop.getActiveProject();
    if (!activeProject || !activeProject.projectName) {
      activeProject = await this.resolveProjectFromMemory();
    }

    const projectName = activeProject?.projectName || path.basename(process.cwd());
    const projectPath = activeProject?.projectPath || process.cwd();

    // 2. Inspect actual physical disk state
    const diskState = this.inspectPhysicalDiskState(projectPath, projectName, activeProject?.activeFile);

    // 3. Retrieve relevant project memories and goals from AdvancedMemoryStore
    let associatedGoal: GoalMemoryRecord | null = null;
    if (this.memoryStore) {
      const activeGoals = this.memoryStore.queryGoals({ status: "active" });
      const inProgressGoals = this.memoryStore.queryGoals({ status: "in_progress" });
      const allActive = [...activeGoals, ...inProgressGoals];

      // Find goal matching project name
      associatedGoal =
        allActive.find(
          (g) =>
            g.goalDescription.toLowerCase().includes(projectName.toLowerCase()) ||
            g.id.toLowerCase().includes(projectName.toLowerCase())
        ) || allActive[0] || null;
    }

    // 4. Synthesize pending work based on actual disk evidence + memory
    const recommendedSteps: string[] = [];
    const suggestedPlanSteps: PlanStep[] = [];

    if (diskState.uncommittedFiles.length > 0) {
      recommendedSteps.push(`Review ${diskState.uncommittedFiles.length} uncommitted modifications (${diskState.uncommittedFiles.slice(0, 3).join(", ")})`);
      suggestedPlanSteps.push({
        id: "step_review_uncommitted",
        description: `Review uncommitted changes in ${projectName}`,
        tool: "runShellCommand",
        input: { command: "git status --short" },
        status: "pending",
        dependencies: [],
        expectedOutput: "M file status",
        retryPolicy: { maxRetries: 2, backoffMs: 500, currentRetry: 0 },
        verificationCriteria: { method: "exit_code_zero" },
      });
    }

    if (diskState.activeFile) {
      recommendedSteps.push(`Resume editing active file: ${diskState.activeFile}`);
    }

    if (associatedGoal && associatedGoal.milestones) {
      const pendingMilestones = associatedGoal.milestones.filter((m) => !m.completed);
      for (const m of pendingMilestones.slice(0, 3)) {
        recommendedSteps.push(`Continue milestone: ${m.description}`);
        suggestedPlanSteps.push({
          id: `step_milestone_${m.id}`,
          description: m.description,
          tool: "runShellCommand",
          input: { command: "npm test" },
          status: "pending",
          dependencies: suggestedPlanSteps.length > 0 ? [suggestedPlanSteps[suggestedPlanSteps.length - 1].id] : [],
          expectedOutput: "test suite passes",
          retryPolicy: { maxRetries: 2, backoffMs: 500, currentRetry: 0 },
          verificationCriteria: { method: "exit_code_zero" },
        });
      }
    }

    if (recommendedSteps.length === 0) {
      recommendedSteps.push("Run test suite to verify project stability", "Check git status for new commits");
      suggestedPlanSteps.push({
        id: "step_verify_suite",
        description: "Run automated tests",
        tool: "runShellCommand",
        input: { command: "npm test" },
        status: "pending",
        dependencies: [],
        expectedOutput: "test suite passes",
        retryPolicy: { maxRetries: 2, backoffMs: 500, currentRetry: 0 },
        verificationCriteria: { method: "exit_code_zero" },
      });
    }

    const pendingSummary = [
      `Active Project: ${projectName} at ${projectPath}`,
      `Branch: ${diskState.gitBranch || "N/A"} (${diskState.uncommittedFiles.length} uncommitted files)`,
      diskState.activeFile ? `Active File: ${diskState.activeFile}` : null,
      associatedGoal ? `Goal: ${associatedGoal.goalDescription} (${associatedGoal.completedSteps}/${associatedGoal.totalSteps} steps completed)` : null,
    ]
      .filter(Boolean)
      .join(" | ");

    const explanation = `I verified project "${projectName}" on disk at ${projectPath}. It is on branch ${diskState.gitBranch || "main"} with ${diskState.uncommittedFiles.length} modified files. Here is the verified plan to continue your work.`;

    return {
      projectName,
      projectPath,
      verifiedDiskState: diskState,
      associatedGoal,
      pendingWorkSummary: pendingSummary,
      recommendedSteps,
      suggestedPlanSteps,
      explanation,
    };
  }

  /**
   * Fallback: looks up recent project goals in memory if no active IDE window is found.
   */
  private async resolveProjectFromMemory(): Promise<ActiveProjectInfo | null> {
    if (!this.memoryStore) return null;
    const goals = this.memoryStore.queryGoals();
    if (goals.length === 0) return null;

    const recent = goals[0];
    const cwd = process.cwd();
    const isGitRepo = fs.existsSync(path.join(cwd, ".git"));
    return {
      projectName: recent?.goalDescription ? `${path.basename(cwd)} (${recent.goalDescription.slice(0, 40)})` : path.basename(cwd),
      projectPath: cwd,
      source: "memory",
      isGitRepo,
    };
  }

  /**
   * Inspects physical files and git status on disk.
   */
  public inspectPhysicalDiskState(projectPath: string, projectName: string, activeFile?: string): VerifiedProjectState {
    const exists = fs.existsSync(projectPath);
    if (!exists) {
      return {
        projectName,
        projectPath,
        existsOnDisk: false,
        isGitRepo: false,
        uncommittedFiles: [],
        recentModifiedFiles: [],
        activeFile,
        lastDiskActivity: 0,
      };
    }

    let isGit = false;
    let gitBranch: string | undefined;
    const uncommittedFiles: string[] = [];

    const gitDir = path.join(projectPath, ".git");
    if (fs.existsSync(gitDir)) {
      isGit = true;
      try {
        gitBranch = execSync("git branch --show-current", { cwd: projectPath, encoding: "utf8", timeout: 1500 }).trim();
      } catch {
        gitBranch = "HEAD";
      }

      try {
        const porcelain = execSync("git status --porcelain", { cwd: projectPath, encoding: "utf8", timeout: 2000 }).trim();
        if (porcelain) {
          const lines = porcelain.split("\n");
          for (const line of lines) {
            const filePart = line.trim().slice(2).trim();
            if (filePart) uncommittedFiles.push(filePart);
          }
        }
      } catch {
        // Status failed
      }
    }

    // Inspect recent file modification times
    const recentModifiedFiles: string[] = [];
    let lastActivity = 0;
    try {
      const entries = fs.readdirSync(projectPath, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const full = path.join(projectPath, entry.name);
        try {
          const stat = fs.statSync(full);
          if (stat.mtimeMs > lastActivity) {
            lastActivity = stat.mtimeMs;
          }
          if (Date.now() - stat.mtimeMs < 24 * 60 * 60 * 1000) {
            recentModifiedFiles.push(entry.name);
          }
        } catch {
          // Ignore
        }
      }
    } catch {
      // Ignore
    }

    return {
      projectName,
      projectPath,
      existsOnDisk: true,
      isGitRepo: isGit,
      gitBranch,
      uncommittedFiles,
      recentModifiedFiles,
      activeFile,
      lastDiskActivity: lastActivity,
    };
  }
}
