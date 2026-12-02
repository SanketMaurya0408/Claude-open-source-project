/**
 * Mr. Friday AI Desktop Assistant — Autonomous Multi-Step Executor (V1.8)
 * 
 * Orchestrates multi-step workflow execution with:
 * - Sequential execution for state-changing operations
 * - Safe parallel execution for independent read/stat checks
 * - Dependency DAG scheduling
 * - Durable task checkpointing at each stage transition
 * - Bounded self-recovery engine integration
 * - Strict parameter-bound approval enforcement
 * - Real-time progress events for UI and voice synthesis
 * 
 * SECURITY INVARIANT:
 * All operations pass through the existing ActionExecutor authorization pipeline.
 * Nothing bypasses permission checks or confirmation brokers.
 */

import fs from "node:fs/promises";
import {
  MultiStepPlan,
  PlanStep,
  getExecutableSteps,
  isPlanCompleted,
  isPlanFailed,
  isApprovalValid,
  computeApprovalSignature,
  validatePlanDAG,
} from "./planTypes";
import { SelfRecoveryEngine } from "./selfRecovery";
import type { TaskCheckpointStore } from "./taskCheckpoint";
import type { ActionExecutor } from "./actions/executor";
import { appEvents } from "../shared/appEvents";
import { ACTION_MAP } from "./actions/catalog";

export interface MultiStepExecutionContext {
  taskId: string;
  scope?: { cancelled: boolean; throwIfCancelled: () => void; sleep: (ms: number) => Promise<void> };
  onStatus?: (text: string) => void;
  onVoiceUpdate?: (line: string) => void;
  onStepProgress?: (step: PlanStep, total: number, index: number) => void;
}

export interface MultiStepExecutionResult {
  ok: boolean;
  lifecycle: MultiStepPlan["lifecycle"];
  completedSteps: number;
  totalSteps: number;
  error?: string;
  summary: string;
  plan: MultiStepPlan;
}

export class MultiStepExecutor {
  private recovery = new SelfRecoveryEngine();

  constructor(
    private readonly executor?: ActionExecutor,
    private readonly checkpointStore?: TaskCheckpointStore,
    private readonly options: { allowMockExecution?: boolean } = {}
  ) {}

  /**
   * Executes a multi-step plan autonomously to completion or escalation.
   */
  public async executePlan(
    plan: MultiStepPlan,
    context: MultiStepExecutionContext
  ): Promise<MultiStepExecutionResult> {
    const totalSteps = plan.steps.length;

    // Phase 4: Pre-execution DAG integrity validation (detect cycles & missing dependencies early)
    const dagCheck = validatePlanDAG(plan);
    if (!dagCheck.valid) {
      plan.lifecycle = "FAILED";
      const errMsg = dagCheck.error || "Invalid plan DAG.";
      plan.errorHistory.push({
        stepId: "root",
        error: errMsg,
        timestamp: new Date().toISOString(),
        recovered: false,
      });
      return {
        ok: false,
        lifecycle: "FAILED",
        completedSteps: 0,
        totalSteps,
        error: errMsg,
        summary: `Plan execution rejected: ${errMsg}`,
        plan,
      };
    }

    plan.lifecycle = "EXECUTING";
    context.onStatus?.(`Executing workflow: ${plan.goal}`);

    // Initial checkpoint
    if (this.checkpointStore) {
      await this.checkpointStore.saveCheckpoint(plan, plan.goal);
    }

    while (!isPlanCompleted(plan) && !isPlanFailed(plan)) {
      context.scope?.throwIfCancelled();

      // Get all steps whose dependencies have completed
      const executable = getExecutableSteps(plan);
      if (executable.length === 0) {
        if (isPlanCompleted(plan)) break;
        // Check if any step is awaiting approval
        const awaitingApproval = plan.steps.find((s) => s.requiresApproval && !s.approvalGranted);
        if (awaitingApproval) {
          plan.lifecycle = "AWAITING_APPROVAL";
          context.onStatus?.(`Awaiting approval for step: ${awaitingApproval.description}`);
          context.onVoiceUpdate?.(`I need your approval before I ${awaitingApproval.description.toLowerCase()}.`);
          appEvents.publish("task.approval_required", {
            taskId: context.taskId,
            stepId: awaitingApproval.id,
            description: awaitingApproval.description,
            tool: awaitingApproval.tool,
            input: awaitingApproval.input,
          });
          return {
            ok: false,
            lifecycle: "AWAITING_APPROVAL",
            completedSteps: plan.steps.filter((s) => s.status === "completed").length,
            totalSteps,
            summary: `Paused: step '${awaitingApproval.id}' requires explicit approval.`,
            plan,
          };
        }

        // Deadlock / unmet dependencies
        plan.lifecycle = "FAILED";
        return {
          ok: false,
          lifecycle: "FAILED",
          completedSteps: plan.steps.filter((s) => s.status === "completed").length,
          totalSteps,
          error: "Unresolvable step dependencies or cyclic graph.",
          summary: "Plan execution halted due to unmet dependencies.",
          plan,
        };
      }

      // Safe Parallel Partitioning:
      // Steps that are independent, read-only, and have no side effects can run in parallel
      const parallelCandidates = executable.filter((s) => this.isSafeParallelStep(s));

      if (parallelCandidates.length > 1) {
        context.onStatus?.(`Executing ${parallelCandidates.length} independent inspection steps in parallel (bounded)…`);
        // Bounded concurrency pool (max 4 concurrent steps) to prevent resource exhaustion
        const MAX_CONCURRENCY = 4;
        for (let i = 0; i < parallelCandidates.length; i += MAX_CONCURRENCY) {
          context.scope?.throwIfCancelled();
          const batch = parallelCandidates.slice(i, i + MAX_CONCURRENCY);
          await Promise.all(batch.map((step) => this.executeSingleStep(plan, step, context)));
          if (isPlanFailed(plan) || (plan.lifecycle as MultiStepPlan["lifecycle"]) === "FAILED") break;
        }
      } else {
        // Execute the next ready step sequentially
        const nextStep = executable[0];
        await this.executeSingleStep(plan, nextStep, context);
      }

      // Checkpoint after step batch
      if (this.checkpointStore) {
        await this.checkpointStore.saveCheckpoint(plan, plan.goal);
      }

      // Check if plan encountered a fatal failure
      if (isPlanFailed(plan) || (plan.lifecycle as MultiStepPlan["lifecycle"]) === "FAILED") {
        const lastErr = plan.errorHistory[plan.errorHistory.length - 1]?.error || "Step execution failed.";
        return {
          ok: false,
          lifecycle: "FAILED",
          completedSteps: plan.steps.filter((s) => s.status === "completed").length,
          totalSteps,
          error: lastErr,
          summary: `Workflow failed: ${lastErr}`,
          plan,
        };
      }
    }

    const allSucceeded = isPlanCompleted(plan);
    plan.lifecycle = allSucceeded ? "COMPLETED" : "FAILED";
    plan.completedAt = new Date().toISOString();
    plan.verificationSummary = allSucceeded
      ? `All ${totalSteps} workflow steps verifiably executed and confirmed.`
      : "Some workflow steps could not be verified.";

    if (this.checkpointStore) {
      await this.checkpointStore.saveCheckpoint(plan, plan.goal);
    }

    const summary = allSucceeded
      ? `Successfully completed all ${totalSteps} steps for "${plan.goal}".`
      : `Workflow for "${plan.goal}" did not complete successfully.`;

    context.onStatus?.(summary);
    if (allSucceeded) {
      context.onVoiceUpdate?.(`I've completed all ${totalSteps} steps for your task, sir.`);
    }

    return {
      ok: allSucceeded,
      lifecycle: plan.lifecycle,
      completedSteps: plan.steps.filter((s) => s.status === "completed").length,
      totalSteps,
      summary,
      plan,
    };
  }

  /**
   * Approves a gated plan step with an exact parameter signature.
   */
  public approveStep(plan: MultiStepPlan, stepId: string): boolean {
    const step = plan.steps.find((s) => s.id === stepId);
    if (!step) return false;
    step.approvalSignature = computeApprovalSignature(step);
    step.approvalGranted = true;
    if (plan.lifecycle === "AWAITING_APPROVAL") {
      plan.lifecycle = "READY";
    }
    return true;
  }

  private async executeSingleStep(
    plan: MultiStepPlan,
    step: PlanStep,
    context: MultiStepExecutionContext
  ): Promise<void> {
    context.scope?.throwIfCancelled();

    // Check approval requirement
    if (step.requiresApproval && !step.approvalGranted) {
      step.status = "awaiting_approval";
      return;
    }

    // Verify approval signature is strictly bound to current input parameters
    if (step.requiresApproval && !isApprovalValid(step)) {
      step.status = "awaiting_approval";
      step.approvalGranted = false;
      return;
    }

    step.status = "in_progress";
    const stepIdx = plan.steps.findIndex((s) => s.id === step.id);
    context.onStatus?.(`[${stepIdx + 1}/${plan.steps.length}] ${step.description}`);
    context.onStepProgress?.(step, plan.steps.length, stepIdx + 1);

    const t0 = performance.now();
    let stepOk = false;
    let stepOutput = "";
    let stepError: string | undefined;

    try {
      if (this.executor) {
        // Run through the strict ActionExecutor pipeline
        const actionResult = await this.executor.execute(
          { tool: step.tool, args: step.input },
          {
            taskId: context.taskId,
            goal: plan.goal,
            state: null,
            scope: context.scope as any,
            onStatus: context.onStatus,
          }
        );
        stepOk = actionResult.ok;
        stepOutput = actionResult.summary || JSON.stringify(actionResult.data || "");
        stepError = actionResult.error;
      } else if (this.options.allowMockExecution) {
        // Explicit unit-test simulation mode only.
        stepOk = true;
        stepOutput = `Executed ${step.tool} with input ${JSON.stringify(step.input)}`;
      } else {
        stepOk = false;
        stepError = "ActionExecutor is not configured for MultiStepExecutor; refusing unbacked step execution.";
      }

      // Step Verification
      if (stepOk) {
        const verified = await this.verifyStepCriteria(step, stepOutput);
        if (!verified.ok) {
          stepOk = false;
          stepError = `Verification failed: ${verified.reason}`;
        }
      }
    } catch (err: any) {
      stepOk = false;
      stepError = err?.message || String(err);
    }

    step.durationMs = performance.now() - t0;

    if (stepOk) {
      step.status = "completed";
      step.result = { ok: true, evidence: stepOutput };
      appEvents.publish("task.step_completed", {
        taskId: context.taskId,
        stepId: step.id,
        durationMs: step.durationMs,
      });
    } else {
      // Failure encountered: invoke bounded Self-Recovery Engine
      const recoveryEval = this.recovery.evaluate(step, stepError || "Unknown step error");
      plan.errorHistory.push({
        stepId: step.id,
        error: stepError || "Unknown error",
        timestamp: new Date().toISOString(),
        recovered: recoveryEval.recoverable,
      });

      if (recoveryEval.recoverable && recoveryEval.action.canRetry) {
        step.retryPolicy.currentRetry += 1;
        step.status = "pending";
        context.onStatus?.(`Recovery (${recoveryEval.failureType}): ${recoveryEval.action.strategyDescription}`);
        if (recoveryEval.action.delayMs > 0 && context.scope?.sleep) {
          await context.scope.sleep(recoveryEval.action.delayMs);
        }
      } else {
        step.status = "failed";
        step.result = { ok: false, error: stepError };
        plan.lifecycle = "FAILED";
      }
    }
  }

  private async verifyStepCriteria(
    step: PlanStep,
    output: string
  ): Promise<{ ok: boolean; reason?: string }> {
    const criteria = step.verificationCriteria;

    if (criteria.method === "deterministic" || criteria.method === "exit_code_zero") {
      return { ok: true };
    }

    if (criteria.method === "output_contains" && criteria.expectedPattern) {
      const contains = output.toLowerCase().includes(criteria.expectedPattern.toLowerCase());
      return contains
        ? { ok: true }
        : { ok: false, reason: `Output did not contain expected pattern '${criteria.expectedPattern}'. Got: ${output.slice(0, 100)}` };
    }

    if (criteria.method === "file_exists" && criteria.target) {
      try {
        await fs.stat(criteria.target);
        return { ok: true };
      } catch {
        return { ok: false, reason: `Target file '${criteria.target}' was not found after execution.` };
      }
    }

    return { ok: true };
  }

  private isSafeParallelStep(step: PlanStep): boolean {
    const definition = ACTION_MAP.get(step.tool);
    if (!definition) return false;
    // Safe parallel steps are read-only, non-modifying, and lease no physical input locks
    const isReadOnlyCmd = definition.capability === "RUN_COMMAND" &&
      typeof step.input?.command === "string" &&
      /^(?:python\s+--version|where\s+|powershell.*Get-PSDrive|systeminfo|ipconfig|hostname)/i.test(step.input.command);
    const isReadOnly = definition.capability === "READ_FILE" || definition.capability === "SCREEN_CAPTURE" || isReadOnlyCmd;
    const noPointerLocks = definition.resources(step.input).length === 0;
    return isReadOnly && noPointerLocks && !step.requiresApproval;
  }
}
