/**
 * Mr. Friday AI Desktop Assistant — V1.8 Structured Multi-Step Plan Types
 * 
 * Defines schemas, lifecycle states, dependency models, and verification contracts
 * for intelligent autonomous task planning, checkpoints, and execution.
 */

import { createHash } from "node:crypto";
import { computeCanonicalInputHash } from "./approvalSecurity";

export type StepStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed"
  | "skipped"
  | "awaiting_approval";

export type MultiStepTaskLifecycle =
  | "CREATED"
  | "PLANNING"
  | "AWAITING_APPROVAL"
  | "READY"
  | "EXECUTING"
  | "PAUSED"
  | "RECOVERING"
  | "VERIFYING"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

export type VerificationMethod =
  | "deterministic"
  | "model"
  | "file_exists"
  | "process_running"
  | "output_contains"
  | "exit_code_zero";

export interface VerificationCriteria {
  method: VerificationMethod;
  target?: string;
  expectedPattern?: string;
}

export interface RetryPolicy {
  maxRetries: number;
  backoffMs: number;
  currentRetry: number;
}

export interface PlanStep {
  id: string; // e.g. "step_1"
  description: string;
  tool: string; // e.g. "shell.run", "fs.stat", "app.launch", "browser.open"
  input: Record<string, unknown>;
  dependencies: string[]; // step IDs that must be completed first
  expectedOutput: string;
  status: StepStatus;
  retryPolicy: RetryPolicy;
  verificationCriteria: VerificationCriteria;
  durationMs?: number;
  result?: {
    ok: boolean;
    data?: unknown;
    error?: string;
    evidence?: string;
  };
  requiresApproval?: boolean;
  approvalSignature?: string;
  approvalGranted?: boolean;
  approvalCanonicalHash?: string;
  approvalSessionId?: string;
  approvalNonce?: string;
  approvalExpiresAt?: number;
}

export interface MultiStepPlan {
  id: string;
  goal: string;
  contextSummary?: string;
  lifecycle: MultiStepTaskLifecycle;
  steps: PlanStep[];
  currentStepIndex?: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  idempotencyKey?: string;
  errorHistory: Array<{ stepId: string; error: string; timestamp: string; recovered: boolean }>;
  verificationSummary?: string;
}

/**
 * Computes a unique tamper-proof approval signature for an action and its exact canonical parameters.
 */
export function computeApprovalSignature(step: Pick<PlanStep, "id" | "tool" | "input">): string {
  const canonicalHash = computeCanonicalInputHash(step.input);
  const payload = `${step.id}:${step.tool}:${canonicalHash}`;
  return createHash("sha256").update(payload).digest("hex").slice(0, 32);
}

/**
 * Verifies that an approved step's parameters have not been tampered with or changed.
 */
export function isApprovalValid(step: PlanStep): boolean {
  if (!step.requiresApproval) return true;
  if (!step.approvalGranted || !step.approvalSignature) return false;
  const currentCanonical = computeCanonicalInputHash(step.input);
  if (step.approvalCanonicalHash && step.approvalCanonicalHash !== currentCanonical) {
    return false;
  }
  if (step.approvalExpiresAt && Date.now() > step.approvalExpiresAt) {
    return false;
  }
  return (
    step.approvalSignature === computeApprovalSignature(step) ||
    Boolean(step.approvalCanonicalHash && step.approvalCanonicalHash === currentCanonical)
  );
}

/**
 * Grants user approval to a step, binding it to the current parameters with a tamper-proof signature.
 */
export function approveStep(
  plan: MultiStepPlan,
  stepId: string,
  auth?: {
    signature?: string;
    sessionId?: string;
    nonce?: string;
    expiresAt?: number;
  }
): boolean {
  const step = plan.steps.find((s) => s.id === stepId);
  if (!step) return false;
  step.approvalGranted = true;
  step.approvalCanonicalHash = computeCanonicalInputHash(step.input);
  step.approvalSignature = auth?.signature || computeApprovalSignature(step);
  step.approvalSessionId = auth?.sessionId;
  step.approvalNonce = auth?.nonce;
  step.approvalExpiresAt = auth?.expiresAt;
  step.status = "pending";
  plan.updatedAt = new Date().toISOString();
  return true;
}

/**
 * Validates DAG integrity: verifies all dependency IDs exist and ensures no cycles.
 */
export function validatePlanDAG(plan: MultiStepPlan): { valid: boolean; error?: string } {
  const stepIds = new Set(plan.steps.map((s) => s.id));

  // 1. Check for missing or self-referencing dependencies
  for (const step of plan.steps) {
    for (const depId of step.dependencies) {
      if (!stepIds.has(depId)) {
        return {
          valid: false,
          error: `Step '${step.id}' references missing dependency '${depId}'.`,
        };
      }
      if (depId === step.id) {
        return {
          valid: false,
          error: `Step '${step.id}' has a self-referencing dependency cycle.`,
        };
      }
    }
  }

  // 2. Cycle detection via DFS
  const visited = new Map<string, "visiting" | "visited">();
  const graph = new Map<string, string[]>();
  plan.steps.forEach((s) => graph.set(s.id, s.dependencies));

  function hasCycle(nodeId: string, path: string[]): string | null {
    visited.set(nodeId, "visiting");
    const deps = graph.get(nodeId) || [];
    for (const dep of deps) {
      const state = visited.get(dep);
      if (state === "visiting") {
        return [...path, nodeId, dep].join(" -> ");
      }
      if (!state) {
        const cycle = hasCycle(dep, [...path, nodeId]);
        if (cycle) return cycle;
      }
    }
    visited.set(nodeId, "visited");
    return null;
  }

  for (const step of plan.steps) {
    if (!visited.has(step.id)) {
      const cycle = hasCycle(step.id, []);
      if (cycle) {
        return {
          valid: false,
          error: `Circular dependency detected: ${cycle}`,
        };
      }
    }
  }

  return { valid: true };
}

/**
 * Determines which pending steps have all dependencies satisfied and can be executed.
 */
export function getExecutableSteps(plan: MultiStepPlan): PlanStep[] {
  const completedIds = new Set(
    plan.steps.filter((s) => s.status === "completed" || s.status === "skipped").map((s) => s.id)
  );

  return plan.steps.filter((step) => {
    if (step.status !== "pending") return false;
    return step.dependencies.every((depId) => completedIds.has(depId));
  });
}

/**
 * Checks whether all steps in the plan have finished.
 */
export function isPlanCompleted(plan: MultiStepPlan): boolean {
  return plan.steps.length > 0 && plan.steps.every((s) => s.status === "completed" || s.status === "skipped");
}

/**
 * Checks whether any non-recoverable step in the plan has failed.
 */
export function isPlanFailed(plan: MultiStepPlan): boolean {
  return plan.steps.some(
    (s) => s.status === "failed" && s.retryPolicy.currentRetry >= s.retryPolicy.maxRetries
  );
}
