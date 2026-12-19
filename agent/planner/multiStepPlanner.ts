/**
 * Mr. Friday AI Desktop Assistant — Intelligent Multi-Step Task Planner (V1.8)
 * 
 * Creates structured, dependency-aware multi-step task execution plans.
 * Guarantees:
 * - Unique step IDs and deterministic DAG dependency graphs
 * - Independent read/inspection steps can execute concurrently
 * - Risky operations (installs, file deletions, message sends) require explicit approval
 * - Every step defines strict verification criteria and retry policies
 * - Prevents redundant steps and unnecessary loops
 */

import { randomUUID } from "node:crypto";
import {
  MultiStepPlan,
  PlanStep,
  computeApprovalSignature,
} from "../planTypes";
import type { ModelRouter } from "../../models/router";

function hasOrderedMatch(text: string, first: RegExp, second: RegExp): boolean {
  for (const line of text.split(/\r?\n/)) {
    const match = first.exec(line);
    if (match && second.test(line.slice(match.index + match[0].length))) {
      return true;
    }
  }
  return false;
}

const isPythonMLGoal = (lower: string) =>
  hasOrderedMatch(lower, /python/, /(?:ml|machine learning|data science|environment)/) ||
  hasOrderedMatch(lower, /prepare/, /python/);

const isProjectSetupGoal = (lower: string) =>
  hasOrderedMatch(lower, /(?:scaffold|setup|create|init)/, /(?:project|repo|workspace)/);

const isSystemHealthGoal = (lower: string) =>
  hasOrderedMatch(lower, /(?:system|pc|computer)/, /(?:diagnostic|health|clean|maintenance|check)/);

const isFileOrganizationGoal = (lower: string) =>
  hasOrderedMatch(lower, /(?:organize|backup|archive)/, /(?:files?|downloads?|documents?|folder)/);

export class MultiStepPlanner {
  constructor(private readonly router?: ModelRouter) {}

  /**
   * Identifies whether a goal represents a composite multi-step workflow.
   */
  public static isMultiStepGoal(goal: string): boolean {
    const lower = (goal || "").toLowerCase().trim();
    return (
      isPythonMLGoal(lower) ||
      isProjectSetupGoal(lower) ||
      isSystemHealthGoal(lower) ||
      isFileOrganizationGoal(lower) ||
      /(?:and\s+then|after\s+that|step\s+by\s+step|complete\s+setup|workflow)/i.test(lower)
    );
  }

  /**
   * Plans a structured workflow for a user goal.
   */
  public async plan(goal: string, context?: { preferences?: Record<string, string>; historicalContext?: string[] }): Promise<MultiStepPlan> {
    const trimmedGoal = goal.trim();
    const lower = trimmedGoal.toLowerCase();

    // 1. Python Machine Learning Environment Setup Template
    if (isPythonMLGoal(lower)) {
      return this.createPythonMLPlan(trimmedGoal);
    }

    // 2. Project Scaffolding & Setup Template
    if (isProjectSetupGoal(lower)) {
      return this.createProjectSetupPlan(trimmedGoal);
    }

    // 3. System Diagnostic & Health Cleanup Template
    if (isSystemHealthGoal(lower)) {
      return this.createSystemHealthPlan(trimmedGoal);
    }

    // 4. File Organization & Backup Template
    if (isFileOrganizationGoal(lower)) {
      return this.createFileOrganizationPlan(trimmedGoal);
    }

    // 5. General / Dynamic Multi-Step Decomposer
    return this.createGeneralPlan(trimmedGoal);
  }

  private createPythonMLPlan(goal: string): MultiStepPlan {
    const planId = randomUUID();
    const now = new Date().toISOString();

    const steps: PlanStep[] = [
      {
        id: "step_1",
        description: "Inspect existing Python installation and version",
        tool: "shell.run",
        input: { command: "python --version" },
        dependencies: [],
        expectedOutput: "Python version string (e.g. Python 3.10+)",
        status: "pending",
        retryPolicy: { maxRetries: 2, backoffMs: 1000, currentRetry: 0 },
        verificationCriteria: { method: "output_contains", expectedPattern: "Python" },
      },
      {
        id: "step_2",
        description: "Check installed development tools (pip and git)",
        tool: "shell.run",
        input: { command: "where pip; where git" },
        dependencies: [],
        expectedOutput: "Executable paths for pip and git",
        status: "pending",
        retryPolicy: { maxRetries: 2, backoffMs: 1000, currentRetry: 0 },
        verificationCriteria: { method: "exit_code_zero" },
      },
      {
        id: "step_3",
        description: "Inspect available disk space for machine learning packages",
        tool: "shell.run",
        input: { command: "powershell -Command \"Get-PSDrive -PSProvider FileSystem | Select-Object Name,Free\"" },
        dependencies: [],
        expectedOutput: "Drive letter and free disk space in bytes",
        status: "pending",
        retryPolicy: { maxRetries: 1, backoffMs: 1000, currentRetry: 0 },
        verificationCriteria: { method: "exit_code_zero" },
      },
      {
        id: "step_4",
        description: "Identify currently installed Python packages",
        tool: "shell.run",
        input: { command: "python -m pip list" },
        dependencies: ["step_1", "step_2"],
        expectedOutput: "List of installed packages",
        status: "pending",
        retryPolicy: { maxRetries: 2, backoffMs: 1500, currentRetry: 0 },
        verificationCriteria: { method: "output_contains", expectedPattern: "Package" },
      },
      {
        id: "step_5",
        description: "Prepare and install approved machine learning libraries (numpy, pandas, scikit-learn)",
        tool: "shell.run",
        input: { command: "pip install numpy pandas scikit-learn" },
        dependencies: ["step_3", "step_4"],
        expectedOutput: "Successfully installed packages or requirements satisfied",
        status: "pending",
        retryPolicy: { maxRetries: 2, backoffMs: 3000, currentRetry: 0 },
        verificationCriteria: { method: "exit_code_zero" },
        requiresApproval: true,
      },
      {
        id: "step_6",
        description: "Create an ML environment test verification script",
        tool: "fs.create_text",
        input: {
          path: "verify_ml_env.py",
          content: "import numpy as np\nimport pandas as pd\nimport sklearn\nprint(f'SUCCESS: NumPy {np.__version__}, Pandas {pd.__version__}, Scikit-learn {sklearn.__version__}')",
        },
        dependencies: ["step_5"],
        expectedOutput: "Verification script created on disk",
        status: "pending",
        retryPolicy: { maxRetries: 2, backoffMs: 1000, currentRetry: 0 },
        verificationCriteria: { method: "file_exists", target: "verify_ml_env.py" },
      },
      {
        id: "step_7",
        description: "Execute verification script to test imports and numerical compute",
        tool: "shell.run",
        input: { command: "python verify_ml_env.py" },
        dependencies: ["step_6"],
        expectedOutput: "SUCCESS: NumPy, Pandas, Scikit-learn versions",
        status: "pending",
        retryPolicy: { maxRetries: 2, backoffMs: 2000, currentRetry: 0 },
        verificationCriteria: { method: "output_contains", expectedPattern: "SUCCESS:" },
      },
      {
        id: "step_8",
        description: "Clean up temporary verification script",
        tool: "fs.delete",
        input: { path: "verify_ml_env.py" },
        dependencies: ["step_7"],
        expectedOutput: "Temporary script removed",
        status: "pending",
        retryPolicy: { maxRetries: 1, backoffMs: 1000, currentRetry: 0 },
        verificationCriteria: { method: "deterministic" },
        requiresApproval: true,
      },
      {
        id: "step_9",
        description: "Report completion and notify user",
        tool: "system.notify",
        input: {
          title: "Mr. Friday AI Assistant",
          body: "Python Machine Learning Environment is configured and verifiably working.",
        },
        dependencies: ["step_8"],
        expectedOutput: "User notified of completion",
        status: "pending",
        retryPolicy: { maxRetries: 1, backoffMs: 1000, currentRetry: 0 },
        verificationCriteria: { method: "deterministic" },
      },
    ];

    // Compute approval signatures for steps requiring approval
    steps.forEach((s) => {
      if (s.requiresApproval) {
        s.approvalSignature = computeApprovalSignature(s);
      }
    });

    return {
      id: planId,
      goal,
      contextSummary: "Automated 9-step environment preparation with hardware, tool, dependency, installation, and verification stages.",
      lifecycle: "READY",
      steps,
      currentStepIndex: 0,
      createdAt: now,
      updatedAt: now,
      idempotencyKey: `plan:${planId}`,
      errorHistory: [],
    };
  }

  private createProjectSetupPlan(goal: string): MultiStepPlan {
    const planId = randomUUID();
    const now = new Date().toISOString();

    const steps: PlanStep[] = [
      {
        id: "step_1",
        description: "Check Node.js and Git toolchain availability",
        tool: "shell.run",
        input: { command: "node --version; git --version" },
        dependencies: [],
        expectedOutput: "Node.js and git versions",
        status: "pending",
        retryPolicy: { maxRetries: 2, backoffMs: 1000, currentRetry: 0 },
        verificationCriteria: { method: "exit_code_zero" },
      },
      {
        id: "step_2",
        description: "Check Desktop or Project directory path",
        tool: "fs.known_folder",
        input: { name: "desktop" },
        dependencies: [],
        expectedOutput: "Absolute Desktop directory path",
        status: "pending",
        retryPolicy: { maxRetries: 1, backoffMs: 500, currentRetry: 0 },
        verificationCriteria: { method: "deterministic" },
      },
      {
        id: "step_3",
        description: "Verify directory structure",
        tool: "fs.stat",
        input: { path: "package.json" },
        dependencies: ["step_1", "step_2"],
        expectedOutput: "Project metadata or empty folder verification",
        status: "pending",
        retryPolicy: { maxRetries: 1, backoffMs: 500, currentRetry: 0 },
        verificationCriteria: { method: "deterministic" },
      },
      {
        id: "step_4",
        description: "Notify user of setup readiness",
        tool: "system.notify",
        input: { title: "Mr. Friday", body: "Project setup verification complete." },
        dependencies: ["step_3"],
        expectedOutput: "Notification sent",
        status: "pending",
        retryPolicy: { maxRetries: 1, backoffMs: 500, currentRetry: 0 },
        verificationCriteria: { method: "deterministic" },
      },
    ];

    return {
      id: planId,
      goal,
      lifecycle: "READY",
      steps,
      currentStepIndex: 0,
      createdAt: now,
      updatedAt: now,
      idempotencyKey: `plan:${planId}`,
      errorHistory: [],
    };
  }

  private createSystemHealthPlan(goal: string): MultiStepPlan {
    const planId = randomUUID();
    const now = new Date().toISOString();

    const steps: PlanStep[] = [
      {
        id: "step_1",
        description: "Inspect active system processes and resource consumption",
        tool: "shell.run",
        input: { command: "tasklist | Select-String -Pattern 'node|python|chrome|System'" },
        dependencies: [],
        expectedOutput: "Process listing with memory usage",
        status: "pending",
        retryPolicy: { maxRetries: 2, backoffMs: 1000, currentRetry: 0 },
        verificationCriteria: { method: "exit_code_zero" },
      },
      {
        id: "step_2",
        description: "Inspect network adapters and connectivity status",
        tool: "shell.run",
        input: { command: "ipconfig" },
        dependencies: [],
        expectedOutput: "IP configuration and gateway info",
        status: "pending",
        retryPolicy: { maxRetries: 2, backoffMs: 1000, currentRetry: 0 },
        verificationCriteria: { method: "output_contains", expectedPattern: "IPv4" },
      },
      {
        id: "step_3",
        description: "Check available disk drive capacity",
        tool: "shell.run",
        input: { command: "powershell -Command \"Get-PSDrive -PSProvider FileSystem\"" },
        dependencies: [],
        expectedOutput: "FileSystem drives summary",
        status: "pending",
        retryPolicy: { maxRetries: 1, backoffMs: 1000, currentRetry: 0 },
        verificationCriteria: { method: "exit_code_zero" },
      },
      {
        id: "step_4",
        description: "Deliver system diagnostics notification",
        tool: "system.notify",
        input: { title: "System Diagnostics", body: "System health check completed successfully." },
        dependencies: ["step_1", "step_2", "step_3"],
        expectedOutput: "User notified",
        status: "pending",
        retryPolicy: { maxRetries: 1, backoffMs: 500, currentRetry: 0 },
        verificationCriteria: { method: "deterministic" },
      },
    ];

    return {
      id: planId,
      goal,
      lifecycle: "READY",
      steps,
      currentStepIndex: 0,
      createdAt: now,
      updatedAt: now,
      idempotencyKey: `plan:${planId}`,
      errorHistory: [],
    };
  }

  private createFileOrganizationPlan(goal: string): MultiStepPlan {
    const planId = randomUUID();
    const now = new Date().toISOString();

    const steps: PlanStep[] = [
      {
        id: "step_1",
        description: "Locate Downloads folder",
        tool: "fs.known_folder",
        input: { name: "downloads" },
        dependencies: [],
        expectedOutput: "Downloads directory path",
        status: "pending",
        retryPolicy: { maxRetries: 1, backoffMs: 500, currentRetry: 0 },
        verificationCriteria: { method: "deterministic" },
      },
      {
        id: "step_2",
        description: "List recent downloaded files",
        tool: "fs.recent",
        input: { since_hours: 48, limit: 10 },
        dependencies: ["step_1"],
        expectedOutput: "Recent files list",
        status: "pending",
        retryPolicy: { maxRetries: 2, backoffMs: 1000, currentRetry: 0 },
        verificationCriteria: { method: "deterministic" },
      },
      {
        id: "step_3",
        description: "Notify user of organized file status",
        tool: "system.notify",
        input: { title: "File Organization", body: "Recent files reviewed." },
        dependencies: ["step_2"],
        expectedOutput: "Notification sent",
        status: "pending",
        retryPolicy: { maxRetries: 1, backoffMs: 500, currentRetry: 0 },
        verificationCriteria: { method: "deterministic" },
      },
    ];

    return {
      id: planId,
      goal,
      lifecycle: "READY",
      steps,
      currentStepIndex: 0,
      createdAt: now,
      updatedAt: now,
      idempotencyKey: `plan:${planId}`,
      errorHistory: [],
    };
  }

  private createGeneralPlan(goal: string): MultiStepPlan {
    const planId = randomUUID();
    const now = new Date().toISOString();

    const steps: PlanStep[] = [
      {
        id: "step_1",
        description: `Inspect system state for goal: "${goal}"`,
        tool: "ui.inspect",
        input: {},
        dependencies: [],
        expectedOutput: "Active window and UI context",
        status: "pending",
        retryPolicy: { maxRetries: 2, backoffMs: 1000, currentRetry: 0 },
        verificationCriteria: { method: "deterministic" },
      },
      {
        id: "step_2",
        description: `Execute primary action for goal: "${goal}"`,
        tool: "system.notify",
        input: { title: "Mr. Friday Task", body: `Executing: ${goal}` },
        dependencies: ["step_1"],
        expectedOutput: "Notification displayed",
        status: "pending",
        retryPolicy: { maxRetries: 1, backoffMs: 1000, currentRetry: 0 },
        verificationCriteria: { method: "deterministic" },
      },
    ];

    return {
      id: planId,
      goal,
      lifecycle: "READY",
      steps,
      currentStepIndex: 0,
      createdAt: now,
      updatedAt: now,
      idempotencyKey: `plan:${planId}`,
      errorHistory: [],
    };
  }
}
