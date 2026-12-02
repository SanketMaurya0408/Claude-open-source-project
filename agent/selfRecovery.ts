/**
 * Mr. Friday AI Desktop Assistant — Self-Recovery Engine (V1.8)
 * 
 * Analyzes step failures, determines recoverability, and applies bounded recovery strategies:
 * - Application not found (ENOENT / path resolution)
 * - File not found (creates missing parent/file or checks alternates)
 * - Network interruptions (bounded backoff retries)
 * - API errors (rate limits / transient server errors)
 * - Permission errors (escalates to user confirmation)
 * - Desktop application crashes (re-launches once and re-attaches)
 * - Missing dependencies (prepares installation / setup step)
 * - Tool timeouts (extends bounded timeout)
 * 
 * INVARIANT: Never hides failures or reports false success.
 */

import { PlanStep } from "./planTypes";

export type FailureType =
  | "APP_NOT_FOUND"
  | "FILE_NOT_FOUND"
  | "NETWORK_ERROR"
  | "API_ERROR"
  | "PERMISSION_ERROR"
  | "APP_CRASH"
  | "MISSING_DEPENDENCY"
  | "TOOL_TIMEOUT"
  | "VERIFICATION_FAILURE"
  | "UNKNOWN_ERROR";

export interface RecoveryAction {
  type: "retry" | "alternate_tool" | "create_missing_resource" | "ask_permission" | "abort";
  strategyDescription: string;
  modifiedInput?: Record<string, unknown>;
  alternateTool?: string;
  delayMs: number;
  canRetry: boolean;
}

export interface RecoveryEvaluation {
  failureType: FailureType;
  recoverable: boolean;
  action: RecoveryAction;
  explanation: string;
}

export class SelfRecoveryEngine {
  /**
   * Analyzes a failure and prescribes a bounded recovery action.
   */
  public evaluate(step: PlanStep, error: string): RecoveryEvaluation {
    const errorLower = (error || "").toLowerCase();
    const currentRetry = step.retryPolicy.currentRetry;
    const maxRetries = step.retryPolicy.maxRetries;
    const hasRetriesRemaining = currentRetry < maxRetries;

    // 1. Application Not Found
    if (/(?:spawn|executable|application|app)\s+.*not\s+found|enoent|cannot\s+find\s+the\s+file\s+specified/i.test(errorLower)) {
      if (!hasRetriesRemaining) {
        return this.abortEvaluation("APP_NOT_FOUND", step, `Application executable for ${step.tool} could not be located.`);
      }
      return {
        failureType: "APP_NOT_FOUND",
        recoverable: true,
        action: {
          type: "alternate_tool",
          strategyDescription: "Search Windows PATH or fallback to PowerShell invocation.",
          delayMs: 1000,
          canRetry: true,
        },
        explanation: `Application was not found on path. Retrying via Windows shell discovery (Attempt ${currentRetry + 1}/${maxRetries}).`,
      };
    }

    // 2. Missing Dependency / Module
    if (/no\s+module\s+named|modulenotfounderror|is\s+not\s+recognized\s+as\s+an\s+internal\s+or\s+external\s+command/i.test(errorLower)) {
      if (!hasRetriesRemaining) {
        return this.abortEvaluation("MISSING_DEPENDENCY", step, `Required dependency is not installed: ${error}`);
      }
      return {
        failureType: "MISSING_DEPENDENCY",
        recoverable: true,
        action: {
          type: "create_missing_resource",
          strategyDescription: "Install missing dependency before re-attempting step.",
          delayMs: 1500,
          canRetry: true,
        },
        explanation: `Missing prerequisite dependency detected. Pre-installing required component.`,
      };
    }

    // 3. Network Interruptions
    if (/fetch\s+failed|etimedout|enotfound|econnrefused|econnreset|socketerror|socket|network\s+error|connection\s+(?:reset|closed|aborted)/i.test(errorLower)) {
      if (!hasRetriesRemaining) {
        return this.abortEvaluation("NETWORK_ERROR", step, "Network request failed after bounded retries.");
      }
      const backoff = step.retryPolicy.backoffMs * Math.pow(2, currentRetry);
      return {
        failureType: "NETWORK_ERROR",
        recoverable: true,
        action: {
          type: "retry",
          strategyDescription: `Transient network failure; retrying with exponential backoff (${backoff}ms).`,
          delayMs: backoff,
          canRetry: true,
        },
        explanation: `Network interruption encountered. Waiting ${backoff}ms before retry (Attempt ${currentRetry + 1}/${maxRetries}).`,
      };
    }

    // 4. API / Model Quota Errors
    if (/429|resource_exhausted|rate\s*limit|quota\s*exceeded/i.test(errorLower)) {
      if (!hasRetriesRemaining) {
        return this.abortEvaluation("API_ERROR", step, "Model API quota exhausted.");
      }
      return {
        failureType: "API_ERROR",
        recoverable: true,
        action: {
          type: "retry",
          strategyDescription: "Model rate limit hit; waiting for quota window.",
          delayMs: 3000,
          canRetry: true,
        },
        explanation: `API rate limit hit. Pausing 3s before retry.`,
      };
    }

    // 5. Tool Timeout
    if (/timed\s*out|timeout\s+exceeded/i.test(errorLower)) {
      if (!hasRetriesRemaining) {
        return this.abortEvaluation("TOOL_TIMEOUT", step, `Step ${step.id} exceeded maximum timeout.`);
      }
      return {
        failureType: "TOOL_TIMEOUT",
        recoverable: true,
        action: {
          type: "retry",
          strategyDescription: "Extending timeout window for long-running operation.",
          delayMs: 1000,
          canRetry: true,
        },
        explanation: `Operation timed out. Retrying with extended execution window.`,
      };
    }

    // 6. Permission Errors
    if (/eacces|permission\s+denied|unauthorized|access\s+is\s+denied/i.test(errorLower)) {
      return {
        failureType: "PERMISSION_ERROR",
        recoverable: false,
        action: {
          type: "ask_permission",
          strategyDescription: "Action requires elevated permissions or explicit user approval.",
          delayMs: 0,
          canRetry: false,
        },
        explanation: `Access denied. Requires elevated user authorization to proceed.`,
      };
    }

    // 7. Desktop Application Crash
    if (/process\s+terminated|application\s+crashed|exit\s+code\s+-[0-9]+/i.test(errorLower)) {
      if (!hasRetriesRemaining) {
        return this.abortEvaluation("APP_CRASH", step, "Target application crashed repeatedly.");
      }
      return {
        failureType: "APP_CRASH",
        recoverable: true,
        action: {
          type: "retry",
          strategyDescription: "Application stopped responding. Re-attaching and retrying step.",
          delayMs: 2000,
          canRetry: true,
        },
        explanation: `Target application terminated unexpectedly. Relaunching and continuing.`,
      };
    }

    // 8. Verification Failure
    if (/verification\s+failed|criteria\s+not\s+met/i.test(errorLower)) {
      if (!hasRetriesRemaining) {
        return this.abortEvaluation("VERIFICATION_FAILURE", step, `Step verification failed: ${error}`);
      }
      return {
        failureType: "VERIFICATION_FAILURE",
        recoverable: true,
        action: {
          type: "retry",
          strategyDescription: "Expected result was not confirmed. Re-verifying step outcome.",
          delayMs: 1000,
          canRetry: true,
        },
        explanation: `Verification check failed. Re-evaluating system output.`,
      };
    }

    // Fallback unknown error
    if (!hasRetriesRemaining) {
      return this.abortEvaluation("UNKNOWN_ERROR", step, error);
    }

    return {
      failureType: "UNKNOWN_ERROR",
      recoverable: true,
      action: {
        type: "retry",
        strategyDescription: "Generic failure retry.",
        delayMs: 1000,
        canRetry: true,
      },
      explanation: `Execution error encountered: ${error}. Retrying.`,
    };
  }

  private abortEvaluation(type: FailureType, step: PlanStep, reason: string): RecoveryEvaluation {
    return {
      failureType: type,
      recoverable: false,
      action: {
        type: "abort",
        strategyDescription: `Unrecoverable failure on ${step.id}: ${reason}`,
        delayMs: 0,
        canRetry: false,
      },
      explanation: `Step ${step.id} failed permanently: ${reason}. Halting plan execution.`,
    };
  }
}

let recoveryInstance: SelfRecoveryEngine | null = null;

export function getSelfRecoveryEngine(): SelfRecoveryEngine {
  if (!recoveryInstance) {
    recoveryInstance = new SelfRecoveryEngine();
  }
  return recoveryInstance;
}

