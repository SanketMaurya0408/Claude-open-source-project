/**
 * Mr. Friday — Voice State Machine & Interaction Controller
 * 
 * Implements the 11-state voice lifecycle:
 *   DISABLED -> IDLE_LISTENING -> WAKE_DETECTED -> ACKNOWLEDGING
 *   -> CAPTURING_COMMAND -> PROCESSING_COMMAND -> EXECUTING_TASK
 *   -> SPEAKING_RESPONSE -> FOLLOW_UP_LISTENING -> RETURNING_TO_IDLE
 *   -> ERROR_RECOVERY
 * 
 * Strict Guarantees:
 * - Anti-Duplicate Triggering: Locks against re-entrant wake events while active.
 * - Automatic Silence & Timeout Fallbacks: Prevents hanging in capturing or processing states.
 * - Natural Voice Interaction:
 *   - "Friday, are you listening?" -> "Yes, sir. I'm listening. How can I help you?"
 *   - "Hey Friday, open Chrome" -> immediate wake acknowledgment + command dispatch.
 */

import type {
  VoiceState,
  VoiceStateEvent,
  WakeDetectionResult,
  CommandExecutionResult
} from "./types";

export interface StateMachineHandlers {
  onStateChange?: (event: VoiceStateEvent) => void;
  onAcknowledgeWake?: (phrase: string, hasEmbeddedCommand: boolean) => Promise<void>;
  onExecuteCommand?: (command: string) => Promise<CommandExecutionResult>;
  onSpeakResponse?: (text: string) => Promise<void>;
  playChime?: (type: "wake" | "acknowledge" | "ready" | "complete" | "error") => void;
}

export class VoiceStateMachine {
  private currentState: VoiceState = "DISABLED";
  private previousState: VoiceState = "DISABLED";

  private handlers: StateMachineHandlers;
  private stateTimer: ReturnType<typeof setTimeout> | null = null;
  private lastWakeTime = 0;
  private debounceWindowMs = 2500;

  // Track active utterance context
  private activeWakePhrase = "Hey Friday";
  private pendingCommand = "";
  private currentTaskId: string | null = null;

  constructor(handlers: StateMachineHandlers = {}) {
    this.handlers = handlers;
  }

  public getState(): VoiceState {
    return this.currentState;
  }

  public getPreviousState(): VoiceState {
    return this.previousState;
  }

  public isListening(): boolean {
    return (
      this.currentState === "IDLE_LISTENING" ||
      this.currentState === "CAPTURING_COMMAND" ||
      this.currentState === "FOLLOW_UP_LISTENING"
    );
  }

  public isBusy(): boolean {
    return (
      this.currentState === "PROCESSING_COMMAND" ||
      this.currentState === "EXECUTING_TASK" ||
      this.currentState === "ACKNOWLEDGING" ||
      this.currentState === "SPEAKING_RESPONSE"
    );
  }

  /**
   * Safe state transition with event dispatch and watchdog timers.
   */
  public transitionTo(
    nextState: VoiceState,
    reason?: string,
    metadata?: Record<string, unknown>
  ): boolean {
    if (this.currentState === nextState) return false;

    // Clear any previous state watchdog timer
    if (this.stateTimer) {
      clearTimeout(this.stateTimer);
      this.stateTimer = null;
    }

    const event: VoiceStateEvent = {
      previousState: this.currentState,
      currentState: nextState,
      reason,
      timestamp: Date.now(),
      metadata
    };

    this.previousState = this.currentState;
    this.currentState = nextState;

    this.handlers.onStateChange?.(event);

    // Arm state-specific watchdog timeouts
    this.setupWatchdogTimer(nextState);

    return true;
  }

  /**
   * Watchdog timeouts prevent the assistant from getting stuck in transient states.
   */
  private setupWatchdogTimer(state: VoiceState): void {
    let timeoutMs = 0;

    switch (state) {
      case "WAKE_DETECTED":
        timeoutMs = 3000;
        break;
      case "ACKNOWLEDGING":
        timeoutMs = 6000;
        break;
      case "CAPTURING_COMMAND":
        timeoutMs = 12000; // if no speech received, return to idle
        break;
      case "PROCESSING_COMMAND":
        timeoutMs = 18000;
        break;
      case "EXECUTING_TASK":
        timeoutMs = 300000; // 5 min max for complex desktop task
        break;
      case "SPEAKING_RESPONSE":
        timeoutMs = 25000;
        break;
      case "FOLLOW_UP_LISTENING":
        timeoutMs = 7000; // wait 7s for follow-up before returning to idle
        break;
      case "RETURNING_TO_IDLE":
        timeoutMs = 1500;
        break;
      case "ERROR_RECOVERY":
        timeoutMs = 5000;
        break;
      default:
        return;
    }

    this.stateTimer = setTimeout(() => {
      this.onWatchdogTimeout(state);
    }, timeoutMs);
    (this.stateTimer as any)?.unref?.();
  }

  private onWatchdogTimeout(stuckState: VoiceState): void {
    console.warn(`[VoiceStateMachine] Watchdog timeout triggered in state: ${stuckState}`);

    if (stuckState === "FOLLOW_UP_LISTENING" || stuckState === "CAPTURING_COMMAND" || stuckState === "RETURNING_TO_IDLE") {
      this.transitionTo("IDLE_LISTENING", "Watchdog timeout returning to idle");
    } else if (stuckState === "WAKE_DETECTED" || stuckState === "ACKNOWLEDGING") {
      this.transitionTo("CAPTURING_COMMAND", "Watchdog transitioning to command capture");
    } else {
      this.transitionTo("ERROR_RECOVERY", `Watchdog recovered from ${stuckState}`);
      setTimeout(() => {
        this.transitionTo("IDLE_LISTENING", "Recovered from error state");
      }, 1000);
    }
  }

  /**
   * Wake-Word Trigger Entrypoint.
   * Enforces debouncing, deduplication, and handles embedded command extraction.
   */
  public async handleWakeWordDetected(result: WakeDetectionResult): Promise<void> {
    const now = Date.now();

    // Deduplication check: ignore if not in idle listening or follow-up listening
    if (this.currentState !== "IDLE_LISTENING" && this.currentState !== "FOLLOW_UP_LISTENING") {
      return;
    }

    // Debounce check
    if (now - this.lastWakeTime < this.debounceWindowMs) {
      return;
    }

    this.lastWakeTime = now;
    this.activeWakePhrase = result.keyword || "Hey Friday";
    const remaining = (result.remainingText || "").trim();

    this.transitionTo("WAKE_DETECTED", "Wake word recognized", {
      keyword: this.activeWakePhrase,
      remainingText: remaining
    });

    this.handlers.playChime?.("wake");

    // Check specific query: "Friday, are you listening?"
    const lowerRemaining = remaining.toLowerCase();
    if (lowerRemaining === "are you listening" || lowerRemaining.includes("are you listening")) {
      await this.handleAreYouListeningQuery();
      return;
    }

    // If a full command was spoken along with the wake phrase (e.g. "Hey Friday, open Chrome")
    if (remaining.length > 2) {
      this.transitionTo("ACKNOWLEDGING", "Acknowledging wake phrase with embedded command");
      this.pendingCommand = remaining;

      if (this.handlers.onAcknowledgeWake) {
        await this.handlers.onAcknowledgeWake(this.activeWakePhrase, true);
      }

      await this.executeCommand(remaining);
      return;
    }

    // Otherwise, wake word was spoken standalone: acknowledge and capture command
    this.transitionTo("ACKNOWLEDGING", "Acknowledging standalone wake phrase");
    if (this.handlers.onAcknowledgeWake) {
      await this.handlers.onAcknowledgeWake(this.activeWakePhrase, false);
    }

    this.transitionTo("CAPTURING_COMMAND", "Ready for voice command");
    this.handlers.playChime?.("ready");
  }

  /**
   * Barge-in interruption handler.
   * If speech or task output is active and user speaks or requests stop, aborts speaking immediately
   * and transitions cleanly to CAPTURING_COMMAND or IDLE_LISTENING.
   */
  public handleBargeIn(userUtterance?: string): void {
    if (this.currentState === "SPEAKING_RESPONSE" || this.currentState === "ACKNOWLEDGING") {
      console.log("[VoiceStateMachine] Barge-in triggered. Halting speech output.");
      if (userUtterance && userUtterance.trim().length > 0) {
        this.transitionTo("CAPTURING_COMMAND", "Barge-in with new utterance", { userUtterance });
        void this.handleCommandCaptured(userUtterance);
      } else {
        this.transitionTo("CAPTURING_COMMAND", "Barge-in speech interruption");
      }
    }
  }

  /**
   * Specific voice interaction required by Requirement 3:
   * When user says: "Friday, are you listening?"
   * Mr. Friday responds: "Yes, sir. I'm listening. How can I help you?"
   */
  public async handleAreYouListeningQuery(): Promise<void> {
    this.transitionTo("ACKNOWLEDGING", "Responding to listening check");
    const response = "Yes, sir. I'm listening. How can I help you?";

    if (this.handlers.onSpeakResponse) {
      this.transitionTo("SPEAKING_RESPONSE", "Speaking listening confirmation");
      await this.handlers.onSpeakResponse(response);
    }

    // Now listen for the follow-up command!
    this.transitionTo("FOLLOW_UP_LISTENING", "Waiting for command after listening confirmation");
    this.handlers.playChime?.("ready");
  }

  /**
   * Feed recognized voice command into the state machine and task pipeline.
   */
  public async handleCommandCaptured(commandText: string): Promise<void> {
    const cleanCommand = (commandText || "").trim();

    if (!cleanCommand) {
      this.transitionTo("RETURNING_TO_IDLE", "Empty command received");
      setTimeout(() => this.transitionTo("IDLE_LISTENING", "Returned to idle"), 300);
      return;
    }

    // Check if the user said "are you listening?" during follow-up
    if (cleanCommand.toLowerCase().includes("are you listening")) {
      await this.handleAreYouListeningQuery();
      return;
    }

    await this.executeCommand(cleanCommand);
  }

  /**
   * Executes the command via the registered desktop agent and task engine.
   */
  private async executeCommand(command: string): Promise<void> {
    this.transitionTo("PROCESSING_COMMAND", "Parsing and routing command", { command });

    try {
      this.transitionTo("EXECUTING_TASK", "Executing desktop action", { command });

      if (this.handlers.onExecuteCommand) {
        const result = await this.handlers.onExecuteCommand(command);
        this.currentTaskId = result.taskId || null;

        if (result.responseSpeech) {
          this.transitionTo("SPEAKING_RESPONSE", "Speaking task result", { speech: result.responseSpeech });
          if (this.handlers.onSpeakResponse) {
            await this.handlers.onSpeakResponse(result.responseSpeech);
          }
        }
      }

      this.handlers.playChime?.("complete");

      // Give a short follow-up listening window before returning to idle
      this.transitionTo("FOLLOW_UP_LISTENING", "Ready for follow-up conversation");
    } catch (err: any) {
      console.error("[VoiceStateMachine] Command execution error:", err);
      this.handlers.playChime?.("error");

      const errorMessage = `I encountered an issue executing that command, sir.`;
      this.transitionTo("SPEAKING_RESPONSE", "Speaking execution error", { error: err?.message });

      if (this.handlers.onSpeakResponse) {
        await this.handlers.onSpeakResponse(errorMessage);
      }

      this.transitionTo("RETURNING_TO_IDLE", "Error handled, returning to idle");
      setTimeout(() => this.transitionTo("IDLE_LISTENING", "Returned to idle after error"), 800);
    }
  }

  /**
   * User or system commands to change listener mode.
   */
  public startListening(): boolean {
    if (this.currentState === "DISABLED" || this.currentState === "ERROR_RECOVERY") {
      this.transitionTo("IDLE_LISTENING", "Listening started by user/system");
      return true;
    }
    return false;
  }

  public stopListening(): boolean {
    if (this.currentState !== "DISABLED") {
      this.transitionTo("DISABLED", "Listening stopped by user/system");
      return true;
    }
    return false;
  }

  public pause(): boolean {
    if (this.currentState === "IDLE_LISTENING" || this.currentState === "FOLLOW_UP_LISTENING") {
      this.transitionTo("DISABLED", "Assistant paused");
      return true;
    }
    return false;
  }

  public resume(): boolean {
    if (this.currentState === "DISABLED") {
      this.transitionTo("IDLE_LISTENING", "Assistant resumed");
      return true;
    }
    return false;
  }

  public triggerErrorRecovery(reason: string): void {
    this.transitionTo("ERROR_RECOVERY", reason);
    setTimeout(() => {
      this.transitionTo("IDLE_LISTENING", "Auto-recovered from error");
    }, 1200);
  }
}
