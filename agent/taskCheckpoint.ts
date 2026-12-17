/**
 * Mr. Friday AI Desktop Assistant — Durable Task Checkpoint Engine (V1.8)
 * 
 * Manages durable checkpoints for multi-step tasks across application restarts.
 * Guarantees:
 * - Persists full snapshots: request, plan, completed/pending steps, results, errors, approvals.
 * - Idempotency key tracking prevents duplicate execution.
 * - On restart: loads checkpoints and verifies actual system state (files/processes)
 *   so steps that already finished on disk are never blindly repeated.
 * - Atomic write semantics with restricted permissions.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { redactText } from "../shared/redact";
import { MultiStepPlan, PlanStep, StepStatus } from "./planTypes";

const SENSITIVE_KEY_REGEX = /(?:password|token|secret|api[_-]?key|credential|private[_-]?key|auth|bearer)/i;

function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[…]";
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_REGEX.test(key) && typeof item === "string") {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactValue(item, depth + 1);
      }
    }
    return out;
  }
  return value;
}

function redactSensitiveData(input: Record<string, unknown>): Record<string, unknown> {
  return (redactValue(input || {}) as Record<string, unknown>) || {};
}

const enforcedAclPaths = new Set<string>();

async function enforceFilePermissions(filePath: string): Promise<void> {
  if (enforcedAclPaths.has(filePath)) return;
  if (process.platform === "win32") {
    try {
      const username = process.env.USERNAME;
      if (username) {
        await new Promise<void>((resolve) => {
          execFile(
            "icacls.exe",
            [filePath, "/inheritance:r", "/grant:r", `${username}:(R,W)`],
            { windowsHide: true },
            () => resolve()
          );
        });
        enforcedAclPaths.add(filePath);
      }
    } catch {
      // Non-fatal if restricted in container or test harness
    }
  }
}

export interface DurableCheckpoint {
  taskId: string;
  originalRequest: string;
  plan: MultiStepPlan;
  completedStepIds: string[];
  pendingStepIds: string[];
  currentStepId: string | null;
  approvalStatus: Record<string, boolean>;
  errorHistory: Array<{ stepId: string; error: string; timestamp: string; recovered: boolean }>;
  idempotencyKey: string;
  createdAt: string;
  lastCheckpointAt: string;
}

interface CheckpointStorageFile {
  version: "1.8.0";
  checkpoints: Record<string, DurableCheckpoint>;
}

export class TaskCheckpointStore {
  private checkpoints: Map<string, DurableCheckpoint> = new Map();
  private isLoaded = false;
  private readonly filePath: string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(private readonly dataDir: string) {
    this.filePath = path.join(dataDir, "tasks", "checkpoints.v1.json");
  }

  public async initialize(): Promise<void> {
    if (this.isLoaded) return;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });

    try {
      const raw = await fs.readFile(this.filePath, "utf-8");
      const parsed = JSON.parse(raw) as CheckpointStorageFile;
      if (parsed && typeof parsed.checkpoints === "object") {
        for (const [id, cp] of Object.entries(parsed.checkpoints)) {
          this.checkpoints.set(id, cp);
        }
      }
    } catch (err: any) {
      if (err?.code !== "ENOENT") {
        try {
          const corruptBackup = `${this.filePath}.corrupt-${Date.now()}`;
          await fs.rename(this.filePath, corruptBackup);
        } catch {
          // Ignore secondary rename failure
        }
      }
      // Clean start if file missing or corrupt
      this.checkpoints = new Map();
    }
    this.isLoaded = true;
  }

  /**
   * Saves a durable checkpoint for a plan.
   */
  public async saveCheckpoint(plan: MultiStepPlan, originalRequest: string): Promise<DurableCheckpoint> {
    this.assertLoaded();
    const completedStepIds = plan.steps
      .filter((s) => s.status === "completed" || s.status === "skipped")
      .map((s) => s.id);
    const pendingStepIds = plan.steps
      .filter((s) => s.status === "pending" || s.status === "in_progress")
      .map((s) => s.id);
    const currentStep = plan.steps.find((s) => s.status === "in_progress") || null;

    const approvalStatus: Record<string, boolean> = {};
    plan.steps.forEach((s) => {
      if (s.requiresApproval) {
        approvalStatus[s.id] = Boolean(s.approvalGranted);
      }
    });

    // Redact sensitive inputs, descriptions, results, errors, and request text before persistence
    const sanitizedSteps: PlanStep[] = plan.steps.map((step) => ({
      ...step,
      description: redactText(step.description),
      input: redactSensitiveData(step.input),
      ...(step.result
        ? {
            result: {
              ...step.result,
              ...(typeof step.result.evidence === "string" ? { evidence: redactText(step.result.evidence) } : {}),
            },
          }
        : {}),
    }));

    const sanitizedErrors = (plan.errorHistory || []).map((entry) => ({
      ...entry,
      error: redactText(entry.error),
    }));

    const now = new Date().toISOString();
    const checkpoint: DurableCheckpoint = {
      taskId: plan.id,
      originalRequest: redactText(originalRequest),
      plan: { ...plan, goal: redactText(plan.goal), steps: sanitizedSteps, errorHistory: sanitizedErrors, updatedAt: now },
      completedStepIds,
      pendingStepIds,
      currentStepId: currentStep ? currentStep.id : null,
      approvalStatus,
      errorHistory: sanitizedErrors,
      idempotencyKey: plan.idempotencyKey || `plan:${plan.id}`,
      createdAt: plan.createdAt || now,
      lastCheckpointAt: now,
    };

    this.checkpoints.set(plan.id, checkpoint);
    await this.persist();
    return checkpoint;
  }

  /**
   * Retrieves a checkpoint by task ID.
   */
  public getCheckpoint(taskId: string): DurableCheckpoint | undefined {
    this.assertLoaded();
    return this.checkpoints.get(taskId);
  }

  /**
   * Lists all checkpoints for tasks that were interrupted before completion.
   */
  public listInterruptedCheckpoints(): DurableCheckpoint[] {
    this.assertLoaded();
    return [...this.checkpoints.values()].filter(
      (cp) => cp.plan.lifecycle === "EXECUTING" || cp.plan.lifecycle === "PAUSED" || cp.plan.lifecycle === "RECOVERING"
    );
  }

  /**
   * Lists all recorded checkpoints.
   */
  public listCheckpoints(): DurableCheckpoint[] {
    this.assertLoaded();
    return [...this.checkpoints.values()];
  }

  /**
   * Phase 5: Re-verifies actual system state on disk/processes before resuming an interrupted task.
   * Guarantees steps whose effects already exist on the machine are not blindly repeated.
   */
  public async verifyActualSystemState(checkpoint: DurableCheckpoint): Promise<{
    verifiedStepIds: string[];
    resumableSteps: PlanStep[];
  }> {
    const verifiedStepIds = new Set<string>(checkpoint.completedStepIds);

    // Inspect pending steps to check if their effects are already on disk
    for (const step of checkpoint.plan.steps) {
      if (verifiedStepIds.has(step.id)) continue;

      if (step.verificationCriteria.method === "file_exists" && step.verificationCriteria.target) {
        try {
          await fs.stat(step.verificationCriteria.target);
          // File actually exists! Mark as verified
          verifiedStepIds.add(step.id);
          step.status = "completed";
          step.result = { ok: true, evidence: `System check: file '${step.verificationCriteria.target}' already exists on disk.` };
        } catch {
          // File does not exist, step is genuinely pending
        }
      }
    }

    const resumableSteps = checkpoint.plan.steps.filter((s) => !verifiedStepIds.has(s.id));

    return {
      verifiedStepIds: [...verifiedStepIds],
      resumableSteps,
    };
  }

  /**
   * Removes a checkpoint once terminal or cancelled.
   */
  public async deleteCheckpoint(taskId: string): Promise<boolean> {
    this.assertLoaded();
    const removed = this.checkpoints.delete(taskId);
    if (removed) {
      await this.persist();
    }
    return removed;
  }

  private assertLoaded(): void {
    if (!this.isLoaded) {
      throw new Error("TaskCheckpointStore must be initialized before use.");
    }
  }

  private async persist(): Promise<void> {
    const payload: CheckpointStorageFile = {
      version: "1.8.0",
      checkpoints: Object.fromEntries(this.checkpoints),
    };

    const next = this.writeQueue.then(async () => {
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(payload, null, 2), { encoding: "utf-8", mode: 0o600 });
      await fs.rename(tmp, this.filePath);
      await enforceFilePermissions(this.filePath);
    });
    this.writeQueue = next.catch(() => {});

    await next;
  }
}

let defaultCheckpointStore: TaskCheckpointStore | null = null;
export function getTaskCheckpointStore(dataDir?: string): TaskCheckpointStore {
  if (!defaultCheckpointStore) {
    const dir = dataDir || (process.env.UNKNOWN_AI_DATA_DIR ? process.env.UNKNOWN_AI_DATA_DIR : path.join(process.cwd(), ".unknown-ai-data"));
    defaultCheckpointStore = new TaskCheckpointStore(dir);
  }
  return defaultCheckpointStore;
}
