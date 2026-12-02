/**
 * Mr. Friday V2.0 – Unified JARVIS Orchestrator Types
 * 
 * Type definitions, state models, telemetry events, and orchestration contracts
 * unifying Voice, Memory, Desktop Awareness, Visual Intelligence, Task Planning,
 * Execution, Self-Recovery, and Proactive Assistance.
 */

import type { MultiStepPlan } from "../planTypes";
import type { ApprovalChallenge } from "../approvalSecurity";
import type { ProactiveSuggestion } from "../proactiveAssistance";

export type JarvisState =
  | "IDLE"
  | "WAKING"
  | "LISTENING"
  | "PROCESSING"
  | "SPEAKING"
  | "PLANNING_TASK"
  | "EXECUTING_TASK"
  | "AWAITING_APPROVAL"
  | "RECOVERING"
  | "ERROR";

export interface JarvisTelemetry {
  state: JarvisState;
  activeApp: string;
  activeProject: string;
  activeFile?: string;
  activeTaskId: string | null;
  taskProgress: {
    currentStep: number;
    totalSteps: number;
    status: string;
    stepTitle?: string;
  } | null;
  voiceListening: boolean;
  memoryCount: number;
  screenShieldActive: boolean;
  pendingApproval: boolean;
  personalityMode: "unfiltered_companion" | "balanced" | "professional";
  lastRecoveryEvent: string | null;
  lastActiveTimestamp: number;
}

export interface OrchestratorInput {
  type: "voice" | "text" | "proactive" | "system";
  utterance: string;
  sessionId?: string;
  userId?: string;
  explicitConsent?: boolean;
  contextOverride?: Record<string, unknown>;
}

export interface OrchestratorResult {
  success: boolean;
  state: JarvisState;
  acknowledgementSpeech?: string;
  responseSpeech?: string;
  responseContent?: string;
  taskId?: string;
  plan?: MultiStepPlan;
  executed?: boolean;
  requiresApproval?: boolean;
  approvalChallenge?: ApprovalChallenge;
  proactiveSuggestions?: ProactiveSuggestion[];
  recoveryAttempted?: boolean;
  error?: string;
}

export interface JarvisEventListener {
  (event: {
    type: "state_change" | "telemetry" | "speech" | "task_progress" | "approval_required" | "recovery" | "proactive";
    payload: unknown;
    timestamp: number;
  }): void;
}
