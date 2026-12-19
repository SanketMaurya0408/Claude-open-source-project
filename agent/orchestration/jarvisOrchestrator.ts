/**
 * Mr. Friday V2.0 – Unified JARVIS Orchestrator
 * 
 * Central coordinator combining:
 * 1. Voice processing & wake-word lifecycle
 * 2. Conversational personality & natural banter
 * 3. Long-term memory & preference resolution
 * 4. Context awareness (active app, active project, physical disk state)
 * 5. Visual intelligence & UI element grounding
 * 6. Multi-step DAG task planning & execution
 * 7. Durable checkpointing & cancellation
 * 8. Cryptographic HMAC approval security
 * 9. Intelligent self-recovery & backoff
 * 10. Proactive personal assistance & advisory alerts
 * 11. Real-time telemetry for Stark Arc Reactor HUD
 */

import path from "node:path";
import {
  JarvisState,
  JarvisTelemetry,
  OrchestratorInput,
  OrchestratorResult,
  JarvisEventListener,
} from "./orchestratorTypes";
import {
  PersonalitySettings,
  DEFAULT_PERSONALITY_SETTINGS,
  generateBanterResponse,
  isConversationalOrBanter,
} from "../../src/lib/voice/personalityConfig";
import { AdvancedMemoryStore } from "../../src/lib/memory/advancedMemoryStore";
import { DesktopContextManager, getDesktopContextManager } from "../desktopContext";
import { ScreenUnderstandingEngine, getScreenUnderstandingEngine } from "../screenUnderstanding";
import { VisualIntelligenceEngine, getVisualIntelligenceEngine } from "../visualIntelligence";
import { ProactiveAssistanceEngine, getProactiveAssistanceEngine } from "../proactiveAssistance";
import { ContextResolver } from "../contextResolver";
import { MultiStepPlanner } from "../planner/multiStepPlanner";
import { MultiStepExecutor } from "../multiStepExecutor";
import type { ActionExecutor } from "../actions/executor";
import { SelfRecoveryEngine, getSelfRecoveryEngine } from "../selfRecovery";
import { ApprovalSecurityManager, getApprovalSecurityManager } from "../approvalSecurity";
import { TaskCheckpointStore, getTaskCheckpointStore } from "../taskCheckpoint";
import { CommandProcessor } from "../../src/lib/voice/commandProcessor";
import { MultiStepPlan } from "../planTypes";

export interface JarvisOrchestratorDeps {
  memoryStore?: AdvancedMemoryStore;
  desktopContext?: DesktopContextManager;
  screenUnderstanding?: ScreenUnderstandingEngine;
  visualIntelligence?: VisualIntelligenceEngine;
  proactiveAssistance?: ProactiveAssistanceEngine;
  recoveryEngine?: SelfRecoveryEngine;
  approvalSecurity?: ApprovalSecurityManager;
  checkpointStore?: TaskCheckpointStore;
  executor?: ActionExecutor;
  personality?: PersonalitySettings;
  assistantName?: string;
  apiOrigin?: string;
  speakFn?: (text: string) => Promise<void>;
  interruptFn?: () => void;
}

function isClickCommand(input: string): boolean {
  const clickMatch = /^click\s+/i.exec(input);
  if (!clickMatch) return false;
  let rest = input.slice(clickMatch[0].length);
  const theMatch = /^the\s+/i.exec(rest);
  if (theMatch) rest = rest.slice(theMatch[0].length);
  return rest.trim().length > 0;
}

export class JarvisOrchestrator {
  private state: JarvisState = "IDLE";
  private personality: PersonalitySettings;
  private assistantName: string;
  private memoryStore?: AdvancedMemoryStore;
  private desktopContext: DesktopContextManager;
  private screenUnderstanding: ScreenUnderstandingEngine;
  private visualIntelligence: VisualIntelligenceEngine;
  private proactiveAssistance: ProactiveAssistanceEngine;
  private recoveryEngine: SelfRecoveryEngine;
  private approvalSecurity: ApprovalSecurityManager;
  private checkpointStore: TaskCheckpointStore;
  private executor?: ActionExecutor;
  private commandProcessor: CommandProcessor;
  private apiOrigin: string;
  private speakFn?: (text: string) => Promise<void>;
  private interruptFn?: () => void;

  private activeTaskId: string | null = null;
  private currentStepProgress: { currentStep: number; totalSteps: number; status: string; stepTitle?: string } | null = null;
  private voiceListeningActive = false;
  private lastRecoveryEvent: string | null = null;
  private lastActiveTimestamp = Date.now();
  private lastKnownApp = "Desktop";
  private lastKnownProject = path.basename(process.cwd());
  private eventListeners = new Set<JarvisEventListener>();

  constructor(deps: JarvisOrchestratorDeps = {}) {
    this.personality = deps.personality || { ...DEFAULT_PERSONALITY_SETTINGS };
    this.assistantName = (deps.assistantName || "Mr. Friday").trim() || "Mr. Friday";
    this.memoryStore = deps.memoryStore;
    this.desktopContext = deps.desktopContext || getDesktopContextManager();
    this.screenUnderstanding = deps.screenUnderstanding || getScreenUnderstandingEngine();
    this.visualIntelligence = deps.visualIntelligence || getVisualIntelligenceEngine();
    this.proactiveAssistance = deps.proactiveAssistance || getProactiveAssistanceEngine();
    this.recoveryEngine = deps.recoveryEngine || getSelfRecoveryEngine();
    this.approvalSecurity = deps.approvalSecurity || getApprovalSecurityManager();
    this.checkpointStore = deps.checkpointStore || getTaskCheckpointStore();
    this.executor = deps.executor;
    const defaultPort = Number(process.env.UNKNOWN_AI_PORT) || 3000;
    this.apiOrigin = deps.apiOrigin || `http://127.0.0.1:${defaultPort}`;
    this.speakFn = deps.speakFn;
    this.interruptFn = deps.interruptFn;

    this.commandProcessor = new CommandProcessor({
      apiOrigin: this.apiOrigin,
      personality: this.personality,
      assistantName: this.assistantName,
      memoryStore: this.memoryStore,
      speakFn: this.speakFn,
    });
  }

  // --- State & Telemetry ---

  public getState(): JarvisState {
    return this.state;
  }

  public setState(newState: JarvisState): void {
    if (this.state === newState) return;
    const oldState = this.state;
    this.state = newState;
    this.lastActiveTimestamp = Date.now();
    this.emitEvent("state_change", { from: oldState, to: newState });
    this.emitTelemetry();
  }

  public getTelemetry(): JarvisTelemetry {
    const memoryRecords = this.memoryStore ? this.memoryStore.listMemories() : [];
    return {
      state: this.state,
      activeApp: this.lastKnownApp,
      activeProject: this.lastKnownProject,
      activeTaskId: this.activeTaskId,
      taskProgress: this.currentStepProgress,
      voiceListening: this.voiceListeningActive,
      memoryCount: memoryRecords.length,
      screenShieldActive: this.screenUnderstanding.isShieldActive(),
      pendingApproval: this.state === "AWAITING_APPROVAL",
      personalityMode: this.personality.mode,
      lastRecoveryEvent: this.lastRecoveryEvent,
      lastActiveTimestamp: this.lastActiveTimestamp,
    };
  }

  public onEvent(listener: JarvisEventListener): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  private emitEvent(type: "state_change" | "telemetry" | "speech" | "task_progress" | "approval_required" | "recovery" | "proactive", payload: unknown): void {
    const event = { type, payload, timestamp: Date.now() };
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch (err) {
        console.error("[JarvisOrchestrator] Error in event listener:", err);
      }
    }
  }

  private emitTelemetry(): void {
    this.emitEvent("telemetry", this.getTelemetry());
  }

  // --- Configuration ---

  public setPersonality(personality: PersonalitySettings): void {
    this.personality = { ...personality };
    this.commandProcessor.setPersonality(this.personality);
    this.emitTelemetry();
  }

  public getPersonality(): PersonalitySettings {
    return { ...this.personality };
  }

  public setAssistantName(name: string): void {
    const clean = String(name || "").trim();
    if (!clean) return;
    this.assistantName = clean;
    this.commandProcessor.setAssistantName(clean);
  }

  public setMemoryStore(store: AdvancedMemoryStore): void {
    this.memoryStore = store;
    this.commandProcessor.setMemoryStore(store);
    this.emitTelemetry();
  }

  public getMemoryStore(): AdvancedMemoryStore | undefined {
    return this.memoryStore;
  }

  public setVoiceListening(active: boolean): void {
    this.voiceListeningActive = active;
    if (active && this.state === "IDLE") {
      this.setState("LISTENING");
    } else if (!active && this.state === "LISTENING") {
      this.setState("IDLE");
    }
    this.emitTelemetry();
  }

  // --- Voice / Barge-in ---

  public interruptSpeech(): void {
    console.log("[JarvisOrchestrator] User interrupted speech (barge-in)");
    this.interruptFn?.();
    if (this.state === "SPEAKING") {
      this.setState(this.voiceListeningActive ? "LISTENING" : "IDLE");
    }
  }

  // --- Main Unified Input Handler ---

  public async handleInput(input: OrchestratorInput): Promise<OrchestratorResult> {
    const utterance = (input.utterance || "").trim();
    if (!utterance) {
      return { success: false, state: this.state, error: "Empty input" };
    }

    this.lastActiveTimestamp = Date.now();
    const liveCtx = await this.desktopContext.getSituationalContext().catch(() => null);
    if (liveCtx?.activeWindow?.appName) this.lastKnownApp = liveCtx.activeWindow.appName;
    if (liveCtx?.activeProject?.projectName) this.lastKnownProject = liveCtx.activeProject.projectName;
    const isUnfiltered = this.personality.mode === "unfiltered_companion";
    const title = isUnfiltered ? "boss" : "sir";

    const escapedName = this.assistantName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const wakePhraseRe = new RegExp(`^(?:hey\\s+(?:friday|unknown\\s+ai|${escapedName})|friday|unknown\\s+ai|${escapedName})[,;\\s]*$`, "i");
    const rememberCmdRe = new RegExp(`^(?:hey\\s+(?:friday|unknown\\s+ai|${escapedName})[,;\\s]+)?remember\\b`, "i");

    // 1. If waking up via wake-word ("Hey Friday" / "Hey <Name>")
    if (input.type === "voice" && wakePhraseRe.test(utterance)) {
      this.setState("WAKING");
      const ack = isUnfiltered ? "Haan boss, bol. Listening." : `Yes, ${title}. I'm listening.`;
      this.setState("SPEAKING");
      if (this.speakFn) await this.speakFn(ack);
      this.setState("LISTENING");
      return {
        success: true,
        state: "LISTENING",
        acknowledgementSpeech: ack,
        responseSpeech: ack,
      };
    }

    // 2. Active processing state
    this.setState("PROCESSING");

    // Immediate conversational acknowledgement for voice tasks
    let immediateAck: string | undefined;
    if (input.type === "voice") {
      immediateAck = isUnfiltered ? "On it, boss." : `Right away, ${title}.`;
      this.emitEvent("speech", { text: immediateAck, kind: "acknowledgement" });
    }

    // 3. Situational Awareness & Desktop Queries (V1.9)
    if (/\b(?:what\s+am\s+i\s+working\s+on|which\s+app(?:lication)?\s+is\s+open|what(?:\s+is|'s|\s+'s)\s+(?:the\s+name\s+of\s+)?my\s+current\s+project|explain\s+this\s+error)\b/i.test(utterance)) {
      const cmdResult = await this.commandProcessor.executeCommand(utterance);
      this.setState("SPEAKING");
      if (cmdResult.responseSpeech && this.speakFn) {
        await this.speakFn(cmdResult.responseSpeech);
      }
      this.setState(this.voiceListeningActive ? "LISTENING" : "IDLE");
      return {
        success: cmdResult.success,
        state: this.state,
        acknowledgementSpeech: immediateAck,
        responseSpeech: cmdResult.responseSpeech,
        error: cmdResult.error,
      };
    }

    // 4. Conversational / Banter / Roasting / Adult Discussion (Phase 9)
    if (isConversationalOrBanter(utterance, this.assistantName)) {
      const banter = generateBanterResponse(utterance, this.personality, this.assistantName);
      if (banter) {
        this.setState("SPEAKING");
        if (this.speakFn) await this.speakFn(banter.response);
        this.setState(this.voiceListeningActive ? "LISTENING" : "IDLE");
        return {
          success: true,
          state: this.state,
          responseSpeech: banter.response,
          responseContent: banter.response,
        };
      }
    }

    // 5. Memory Management Commands ("Remember that...", "What's my preference...")
    if (rememberCmdRe.test(utterance) || /\bwhat(?:\s+is|'s)\s+my\s+(?:preferred|favorite)\b/i.test(utterance)) {
      const cmdResult = await this.commandProcessor.executeCommand(utterance);
      this.setState("SPEAKING");
      if (cmdResult.responseSpeech && this.speakFn) {
        await this.speakFn(cmdResult.responseSpeech);
      }
      this.setState(this.voiceListeningActive ? "LISTENING" : "IDLE");
      return {
        success: cmdResult.success,
        state: this.state,
        acknowledgementSpeech: immediateAck,
        responseSpeech: cmdResult.responseSpeech,
        error: cmdResult.error,
      };
    }

    // 6. UI Element Grounding / Visual Interaction ("Click the Save button")
    if (isClickCommand(utterance)) {
      const cmdResult = await this.commandProcessor.executeCommand(utterance);
      this.setState("SPEAKING");
      if (cmdResult.responseSpeech && this.speakFn) {
        await this.speakFn(cmdResult.responseSpeech);
      }
      this.setState(this.voiceListeningActive ? "LISTENING" : "IDLE");
      return {
        success: cmdResult.success,
        state: this.state,
        acknowledgementSpeech: immediateAck,
        responseSpeech: cmdResult.responseSpeech,
        error: cmdResult.error,
      };
    }

    // 7. Multi-Step Task Planning & Autonomous Execution (V1.8 / V2.0 Phase 6)
    if (ContextResolver.isContextDependent(utterance) || MultiStepPlanner.isMultiStepGoal(utterance)) {
      this.setState("PLANNING_TASK");
      const resolver = new ContextResolver(this.memoryStore);
      const resolved = await resolver.resolve(utterance);
      const planner = new MultiStepPlanner();
      const plan = await planner.plan(resolved.resolvedGoal);

      this.activeTaskId = plan.id;
      this.currentStepProgress = {
        currentStep: 0,
        totalSteps: plan.steps.length,
        status: "planned",
      };
      this.emitTelemetry();

      // Check if any step requires sensitive approval
      const sensitiveSteps = plan.steps.filter((s) => s.requiresApproval);
      if (sensitiveSteps.length > 0) {
        this.setState("AWAITING_APPROVAL");
        const firstSensitive = sensitiveSteps[0];
        const challenge = this.approvalSecurity.createChallenge({
          taskId: plan.id,
          stepId: firstSensitive.id,
          tool: firstSensitive.tool,
          input: firstSensitive.input,
          sessionId: input.sessionId || "default-session",
        });

        const approvalSpeech = isUnfiltered
          ? `Boss, step "${firstSensitive.description}" needs your explicit confirmation before executing.`
          : `I have prepared a ${plan.steps.length}-step plan, ${title}. Step "${firstSensitive.description}" requires your cryptographic authorization.`;

        this.emitEvent("approval_required", { challenge, plan });
        return {
          success: true,
          state: "AWAITING_APPROVAL",
          acknowledgementSpeech: immediateAck,
          responseSpeech: approvalSpeech,
          plan,
          requiresApproval: true,
          approvalChallenge: challenge,
        };
      }

      // Execute task through real ActionExecutor-backed MultiStepExecutor
      this.setState("EXECUTING_TASK");
      this.emitTelemetry();

      const executor = new MultiStepExecutor(this.executor, this.checkpointStore);
      const execResult = await executor.executePlan(plan, {
        taskId: plan.id,
        onStatus: (st) => console.log(`[JarvisOrchestrator] ${st}`),
        onStepProgress: (s, tot, idx) => {
          this.currentStepProgress = {
            currentStep: idx + 1,
            totalSteps: tot,
            status: s.status,
            stepTitle: s.description,
          };
          this.emitTelemetry();
        },
      });

      if (!execResult.ok) {
        // Trigger self-recovery
        const failedStep = plan.steps.find((s) => s.status === "failed");
        if (failedStep) {
          this.setState("RECOVERING");
          this.lastRecoveryEvent = `Step ${failedStep.id} failed: ${execResult.error}`;
          this.emitTelemetry();

          const recoveryEval = this.recoveryEngine.evaluate(failedStep, execResult.error || "Execution step failed");
          if (recoveryEval.recoverable) {
            this.lastRecoveryEvent = `Recovery strategy: ${recoveryEval.action.strategyDescription}`;
            this.emitTelemetry();
          }
        }
      }

      this.currentStepProgress = {
        currentStep: plan.steps.length,
        totalSteps: plan.steps.length,
        status: execResult.ok ? "completed" : "failed",
      };
      this.emitTelemetry();

      const completionSpeech = execResult.ok
        ? (isUnfiltered ? "Kaam ho gaya, boss! All steps executed." : `Task completed successfully, ${title}.`)
        : (isUnfiltered ? `Kuch issue hua boss: ${execResult.error}` : `I encountered an issue executing the plan, ${title}: ${execResult.error}`);

      this.setState("SPEAKING");
      if (this.speakFn) await this.speakFn(completionSpeech);
      this.setState(this.voiceListeningActive ? "LISTENING" : "IDLE");

      return {
        success: execResult.ok,
        state: this.state,
        acknowledgementSpeech: immediateAck,
        responseSpeech: completionSpeech,
        taskId: plan.id,
        plan,
        executed: true,
        error: execResult.error,
      };
    }

    // 8. General Task / Fallback via Command Processor
    const cmdResult = await this.commandProcessor.executeCommand(utterance);
    this.setState("SPEAKING");
    if (cmdResult.responseSpeech && this.speakFn) {
      await this.speakFn(cmdResult.responseSpeech);
    }
    this.setState(this.voiceListeningActive ? "LISTENING" : "IDLE");

    return {
      success: cmdResult.success,
      state: this.state,
      acknowledgementSpeech: immediateAck,
      responseSpeech: cmdResult.responseSpeech,
      taskId: cmdResult.taskId,
      error: cmdResult.error,
    };
  }

  // --- Proactive Guidance Check ---

  public async evaluateProactiveAssistance(): Promise<OrchestratorResult> {
    const suggestions = await this.proactiveAssistance.evaluateProactiveTriggers();
    if (suggestions.length > 0) {
      this.emitEvent("proactive", { suggestions });
      const topSuggestion = suggestions[0];
      const isUnfiltered = this.personality.mode === "unfiltered_companion";
      const speech = isUnfiltered
        ? `Ek suggestion hai boss: ${topSuggestion.description}`
        : `Advisory notice, sir: ${topSuggestion.description}`;

      return {
        success: true,
        state: this.state,
        responseSpeech: speech,
        proactiveSuggestions: suggestions,
      };
    }
    return {
      success: true,
      state: this.state,
      proactiveSuggestions: [],
    };
  }
}

let instance: JarvisOrchestrator | null = null;

export function getJarvisOrchestrator(deps?: JarvisOrchestratorDeps): JarvisOrchestrator {
  if (!instance || deps) {
    instance = new JarvisOrchestrator(deps);
  }
  return instance;
}
