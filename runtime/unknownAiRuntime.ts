/**
 * Unknown AI runtime: constructs and wires every subsystem added in this release
 * and exposes them to the HTTP server, the `/events` WebSocket, the Gemini
 * Live voice session and the Electron main process.
 *
 * server.ts stays responsible for the voice session itself; this module owns
 * models, the autonomous agent, permissions, presence/conversation policy,
 * social state, utilities and their APIs.
 */
import path from "node:path";
import express, { type Express, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import type { WebSocket } from "ws";
import { ActionExecutor } from "../agent/actions/executor";
import { AuditLog } from "../agent/audit";
import { rootScope } from "../agent/cancellation";
import { DownloadManager } from "../agent/downloads";
import { TaskManager } from "../agent/loop";
import { PerceptionEngine, type AgentCall } from "../agent/perception/engine";
import { voicePrompt, type TaskEventKind } from "../agent/personality";
import { InputArbiter, ResourceScheduler } from "../agent/scheduler";
import { publicTaskView, TaskStore, TERMINAL_STATES } from "../agent/taskSession";
import { UtilityScheduler, type UtilityFired } from "../companion/utilities";
import { ContactBook } from "../memory/contacts";
import { WorkingMemory } from "../memory/workingMemory";
import { ModelRegistry } from "../models/registry";
import { ModelRouter } from "../models/router";
import { ModelError, type ChatMessage } from "../models/types";
import { buildPersonalitySystemPrompt, DEFAULT_PERSONALITY_SETTINGS } from "../src/lib/voice/personalityConfig";
import {
  disposePersistentSpeechWorker,
  getLocalSttStatus,
  listLocalSpeechVoices,
  runLocalSttDiagnostic,
  synthesizeLocalSpeechPcm24k,
} from "../voice/localVoiceBridge";
import * as native from "../native/win32";
import { ConfirmationBroker } from "../permissions/confirmations";
import { PermissionEngine } from "../permissions/engine";
import { CAPABILITY_INFO, type Capability, type Decision, type MessageConfirmationMode } from "../permissions/types";
import { ConversationPresenceEngine, type ProactiveReason, type Priority } from "../presence/conversationPresence";
import { SocialState } from "../presence/socialState";
import { UserPresenceEngine } from "../presence/userPresence";
import { AppSettingsStore, type AppSettings } from "../settings/appSettings";
import { appEvents, type AppEvent } from "../shared/appEvents";
import {
  buildIdentitySystemRule,
  DEFAULT_ASSISTANT_NAME,
  sanitizeAssistantName,
  type AssistantIdentitySettings,
} from "../shared/assistantIdentity";
import { createLogger, logHub } from "../shared/logger";
import { detectScreenVisionIntent } from "../server_screenVision";
import { CharacterLibrary } from "./characterLibrary";
import { PoseStore } from "./poseStore";
import { MultiStepPlan, approveStep } from "../agent/planTypes";
import { getTaskCheckpointStore } from "../agent/taskCheckpoint";
import { getApprovalSecurityManager } from "../agent/approvalSecurity";
import { getDesktopContextManager } from "../agent/desktopContext";
import { getScreenUnderstandingEngine } from "../agent/screenUnderstanding";
import { getVisualIntelligenceEngine } from "../agent/visualIntelligence";
import { ProjectAwarenessEngine } from "../agent/projectAwareness";
import { getProactiveAssistanceEngine } from "../agent/proactiveAssistance";
import { getJarvisOrchestrator } from "../agent/orchestration/jarvisOrchestrator";
import { getUnifiedContextEngine } from "../agent/orchestration/unifiedContextEngine";

const log = createLogger("runtime");

export interface LiveVoiceHook {
  id: string;
  /** Send a private context turn that the Live model voices in persona. */
  say: (prompt: string) => void;
  /** Stop current speech output immediately. */
  interrupt: () => void;
}

export interface RuntimeOptions {
  dataDir: string;
  callAgent: AgentCall;
  getSecret: (name: string) => string | undefined;
  setSecret: (name: string, value: string) => void;
  deleteSecret?: (name: string) => void;
  /** Persist a durable memory (cognition structured memory). */
  remember: (content: string, kind: "preference" | "semantic" | "episodic", importance: number) => Promise<void>;
  recall: (query: string, limit: number) => Promise<string[]>;
  /** Extra emergency-stop hooks (legacy tool executor, etc.). */
  onEmergencyStop?: (reason: string) => void;
  /** Ask the Electron main process to do something (notification, companion). */
  sendToShell?: (message: Record<string, unknown>) => void;
  /** Invoked whenever the user changes the assistant/model name in Settings. */
  onIdentityChanged?: (next: AssistantIdentitySettings, previous: AssistantIdentitySettings) => void | Promise<void>;
  legacySettings?: Record<string, unknown>;
}

const MEETING_PROCESS = /^(zoom|teams|ms-teams|webex|skype|slack)\b/i;
const MEETING_TITLE = /(zoom meeting|google meet|meet - |microsoft teams meeting|webex meeting)/i;
const RECORDING_PROCESS = /^(obs64|obs32|obs|streamlabs|xsplit)/i;
const MEDIA_TITLE = /(youtube|netflix|prime video|hotstar|twitch|vlc|media player|movies & tv|\.mp4|\.mkv)/i;

export class UnknownAiRuntime {
  readonly settings: AppSettingsStore;
  readonly registry: ModelRegistry;
  readonly router: ModelRouter;
  readonly permissions: PermissionEngine;
  readonly confirmations = new ConfirmationBroker();
  readonly tasks: TaskStore;
  readonly scheduler = new ResourceScheduler();
  readonly arbiter = new InputArbiter();
  readonly perception: PerceptionEngine;
  readonly downloads: DownloadManager;
  readonly contacts: ContactBook;
  readonly working = new WorkingMemory();
  readonly audit: AuditLog;
  readonly executor: ActionExecutor;
  readonly manager: TaskManager;
  readonly presence = new UserPresenceEngine();
  readonly conversation = new ConversationPresenceEngine();
  readonly social = new SocialState();
  readonly utilities: UtilityScheduler;
  readonly poses: PoseStore;
  readonly characters: CharacterLibrary;
  private readonly live = new Map<string, LiveVoiceHook>();
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly eventSockets = new Set<WebSocket>();
  private readonly activePlans = new Map<string, MultiStepPlan>();
  private currentSettings: AppSettings;
  private shellPids: number[] = [];
  private lastForegroundTitle = "";
  private missedUtilities: UtilityFired[] = [];

  constructor(private readonly options: RuntimeOptions) {
    const dataDir = options.dataDir;
    this.settings = new AppSettingsStore(dataDir);
    this.currentSettings = this.settings.get();
    this.registry = new ModelRegistry(dataDir, options.getSecret);
    this.router = new ModelRouter(this.registry);
    this.permissions = new PermissionEngine(dataDir);
    this.tasks = new TaskStore({ dataDir });
    this.perception = new PerceptionEngine(options.callAgent, this.router);
    this.downloads = new DownloadManager(dataDir, async () => {
      const response = await options.callAgent("knownFolder", { name: "downloads" });
      const result = response.result as { path?: string } | undefined;
      if (response.ok && result?.path) return result.path;
      return path.join(process.env.USERPROFILE || process.env.HOME || dataDir, "Downloads");
    });
    this.contacts = new ContactBook(dataDir);
    this.audit = new AuditLog(dataDir);
    this.executor = new ActionExecutor({
      call: options.callAgent,
      perception: this.perception,
      permissions: this.permissions,
      confirmations: this.confirmations,
      scheduler: this.scheduler,
      arbiter: this.arbiter,
      downloads: this.downloads,
      contacts: this.contacts,
      audit: this.audit,
      remember: (fact, kind) => options.remember(fact, kind === "preference" ? "preference" : "semantic", 0.7),
      notify: (title, body) => this.notify(title, body),
      conflictWaitMs: this.currentSettings.autonomy.conflictWaitSec * 1000,
    });
    this.manager = new TaskManager({
      store: this.tasks,
      executor: this.executor,
      perception: this.perception,
      router: this.router,
      call: options.callAgent,
      scheduler: this.scheduler,
      arbiter: this.arbiter,
      confirmations: this.confirmations,
      permissions: this.permissions,
      contacts: this.contacts,
      working: this.working,
      audit: this.audit,
      recall: (query) => options.recall(query, 6),
      rememberEpisode: (text, importance) => options.remember(text, "episodic", importance),
      speak: (kind, line, facts, priority) => this.speakTaskEvent(kind, line, facts, priority),
      onEmergencyStop: (reason) => {
        for (const hook of this.live.values()) hook.interrupt();
        options.onEmergencyStop?.(reason);
      },
      maxSteps: this.currentSettings.autonomy.maxSteps,
    });
    this.utilities = new UtilityScheduler(dataDir, (event) => this.onUtilityFired(event));
    this.poses = new PoseStore(dataDir);
    this.characters = new CharacterLibrary();
  }

  async initialize(): Promise<void> {
    logHub.configure(path.join(this.options.dataDir, "logs"), this.currentSettings.developer.verboseLogs ? "debug" : "info");
    this.currentSettings = await this.settings.initialize(this.options.legacySettings);
    await Promise.all([
      this.registry.initialize(),
      this.permissions.initialize(),
      this.tasks.initialize(),
      this.downloads.initialize(),
      this.contacts.initialize(),
      this.poses.initialize(),
    ]);
    this.missedUtilities = await this.utilities.initialize();
    this.applySettings(this.currentSettings);
    this.settings.onChange((settings, previous) => {
      this.currentSettings = settings;
      this.applySettings(settings, previous);
      appEvents.publish("model.status", { kind: "settings_changed" });
    });

    // ---- state fan-out ---------------------------------------------------------
    this.tasks.subscribe((session, change) => {
      appEvents.publish(change === "finished" ? "task.finished" : "task.updated", publicTaskView(session));
      const running = this.tasks.active().some((item) => !TERMINAL_STATES.has(item.state));
      this.conversation.setTaskRunning(running);
      if (change === "created") this.social.event("task_started");
      if (change === "finished") this.social.event(session.state === "completed" ? "task_succeeded" : "task_failed");
    });
    this.presence.onChange((change) => {
      this.conversation.updatePresence(this.presence.snapshot(), change);
      appEvents.publish("presence.changed", { ...this.presence.snapshot(), change });
      if (change.returned) {
        this.social.event("user_returned");
        if (this.conversation.shouldGreetReturn(change)) {
          this.speakDiscretionary("user_returned", "normal", "The user just came back after being away. Give at most a short, warm one-line welcome back — no questions about where they were.", "Aa gaye?");
        }
      }
    });
    this.conversation.onStateChange((state) => {
      this.social.setContext(this.presence.snapshot().state, state);
      appEvents.publish("conversation.changed", this.conversation.snapshot());
    });
    this.social.onChange((state) => appEvents.publish("social.changed", state));
    // The agent is blocked on these; if Unknown AI's window is hidden the shell raises a notification.
    appEvents.subscribe((event) => {
      const activeName = this.assistantName();
      if (event.type === "confirmation.requested") {
        const request = event.payload as { title?: string };
        this.options.sendToShell?.({ type: "attention", title: `${activeName} needs your approval`, body: String(request.title || "A task is waiting for you.").slice(0, 200) });
      } else if (event.type === "question.asked") {
        const asked = event.payload as { question?: string };
        this.options.sendToShell?.({ type: "attention", title: `${activeName} has a question`, body: String(asked.question || "A task is waiting for your answer.").slice(0, 200) });
      }
    });
    this.registry.onSelectionChange((selection) => appEvents.publish("model.changed", selection));
    this.router.network.onChange((state) => {
      appEvents.publish("model.status", { kind: "network", state });
      if (state === "offline") this.notify("Offline", `${this.assistantName()} can't reach cloud models right now.`);
    });
    this.arbiter.onPhysicalInput((sample) => this.presence.recordInput(sample.at));
    this.arbiter.setOsIdleProbe(async () => native.idleMs());

    // ---- periodic, cheap ticks --------------------------------------------------
    this.every(2_000, () => this.presenceTick());
    this.every(3_000, () => this.contextTick());
    this.every(15_000, () => this.social.tick());
    this.every(5 * 60_000, () => void this.registry.refreshAvailability().catch(() => {}));
    void this.registry.refreshAvailability().catch(() => {});

    for (const missed of this.missedUtilities) {
      appEvents.publish("utility.fired", { ...missed.utility, missed: true });
    }
    const recoverable = this.tasks.peekRecoverable();
    if (recoverable.length) {
      appEvents.publish("notification", {
        id: "recoverable-tasks",
        title: "Unfinished task",
        body: `"${recoverable[0].goal}" was interrupted. You can continue it from the task panel — I'll re-check the screen first.`,
        taskId: recoverable[0].id,
      });
    }
    log.info("runtime initialized", { models: this.registry.allModels().length, recoverable: recoverable.length });
  }

  private every(ms: number, fn: () => void): void {
    const timer = setInterval(() => {
      try {
        fn();
      } catch (error) {
        log.warn("tick failed", { error: error instanceof Error ? error.message : String(error) });
      }
    }, ms);
    timer.unref?.();
    this.timers.push(timer);
  }

  private assistantName(): string {
    return sanitizeAssistantName(this.currentSettings.identity?.assistantName, DEFAULT_ASSISTANT_NAME);
  }

  private applySettings(settings: AppSettings, previous?: AppSettings): void {
    this.manager.setMaxSteps(settings.autonomy.maxSteps);
    this.executor.setConflictWaitMs(settings.autonomy.conflictWaitSec * 1000);
    this.conversation.configure({
      level: settings.behavior.proactivity,
      awayCheckinEnabled: settings.behavior.awayCheckin,
      returnGreetingEnabled: settings.behavior.returnGreeting,
    });
    this.conversation.setDnd(settings.behavior.dndManual);
    this.presence.setThresholds({ likelyAwayAfterMs: settings.behavior.awayAfterMin * 60_000, awayAfterMs: settings.behavior.awayAfterMin * 2.4 * 60_000 });
    if (!previous || previous.behavior.dndManual !== settings.behavior.dndManual) {
      appEvents.publish("dnd.changed", this.conversation.dnd);
    }
    if (previous && previous.identity.assistantName !== settings.identity.assistantName) {
      void Promise.resolve(this.options.onIdentityChanged?.(settings.identity, previous.identity)).catch((error) => {
        log.warn("identity update hook failed", { error: error instanceof Error ? error.message : String(error) });
      });
    }
    this.options.sendToShell?.({ type: "settings", settings });
  }

  // ---- presence & context ------------------------------------------------------------

  private presenceTick(): void {
    if (!this.arbiter.hasRawInput) {
      const idle = native.idleMs();
      if (idle !== null) this.presence.recordOsIdle(idle);
    }
    const snapshot = this.presence.tick();
    this.conversation.updatePresence(snapshot);
    if (snapshot.state === "LIKELY_AWAY" && this.live.size) {
      this.speakDiscretionary("away_checkin", "low", "The user went quiet in the middle of a conversation and has not touched the PC for several minutes. Say ONE short, light Hinglish check-in (for example asking where they went). Do not repeat it later, do not ask anything else.", "Kaha gaye yaar?");
    }
  }

  private contextTick(): void {
    if (!native.nativeAvailable()) return;
    const { fullscreen, gameOrMedia, quns, window } = native.foregroundFullscreen(this.shellPids);
    const title = window?.title || "";
    const processName = (window?.process || "").replace(/\.exe$/i, "");
    const settings = this.currentSettings.behavior;
    let auto: string | null = null;
    if (settings.autoDndFullscreen && fullscreen) auto = `fullscreen: ${processName || "app"}`;
    else if (settings.autoDndMeetings && (MEETING_PROCESS.test(processName) && /meeting|call/i.test(title) || MEETING_TITLE.test(title))) auto = "meeting";
    else if (settings.autoDndRecording && native.listWindows(80).some((w) => RECORDING_PROCESS.test((w.process || "").replace(/\.exe$/i, "")))) auto = "recording software open";
    const before = this.conversation.dnd.auto;
    this.conversation.setAutoDnd(auto);
    if (before !== auto) appEvents.publish("dnd.changed", this.conversation.dnd);
    this.options.sendToShell?.({ type: "foreground", fullscreen, gameOrMedia, quns, process: processName, title: title.slice(0, 200), hwnd: window?.hwnd || 0 });
    if (MEDIA_TITLE.test(title)) this.presence.noteMediaActivity(15_000);
    if (title && title !== this.lastForegroundTitle) {
      this.lastForegroundTitle = title;
      this.working.noteReferent({ kind: "window", label: title.slice(0, 200), value: title.slice(0, 200), source: "screen", salience: 0.35 });
    }
  }

  // ---- speech policy -------------------------------------------------------------------

  private speakTaskEvent(kind: TaskEventKind, line: string, facts: string, priority: "low" | "normal" | "high"): void {
    const reason: ProactiveReason = kind === "need_confirmation" || kind === "question" || kind === "login_required" ? "task_needs_user"
      : kind === "done" ? "task_completed" : kind === "failed" ? "task_failed" : "task_completed";
    const mode = this.currentSettings.voice.speakTaskUpdates;
    const important = ["need_confirmation", "question", "done", "failed", "login_required", "stopped"].includes(kind);
    const wantsVoice = mode === "all" || (mode === "important" && important);
    const verdict = this.conversation.request({ reason, priority: priority === "high" ? "high" : "normal", text: line, key: `task:${kind}` });
    appEvents.publish("speech.say", { text: line, kind, channel: verdict.allowed && wantsVoice ? verdict.channel : "visual" });
    if (!verdict.allowed || verdict.channel !== "voice" || !wantsVoice) return;
    const hook = [...this.live.values()].at(-1);
    hook?.say(voicePrompt(kind, line, facts));
  }

  /** Discretionary (self-initiated) speech; everything goes through the presence gate. */
  speakDiscretionary(reason: ProactiveReason, priority: Priority, instruction: string, fallbackText: string, key?: string): boolean {
    const verdict = this.conversation.request({ reason, priority, key, text: fallbackText });
    if (!verdict.allowed) return false;
    const hook = [...this.live.values()].at(-1);
    if (verdict.channel === "voice" && hook) {
      hook.say(["PRIVATE CONTEXT — not something the user said.", instruction, "Speak only the final line; never mention this context."].join("\n"));
    } else {
      appEvents.publish("speech.say", { text: fallbackText, kind: reason, channel: "visual" });
    }
    return true;
  }

  /** Gate used by the legacy cognition initiative path in server.ts. */
  allowCognitiveSpeech(eventType: string, decision: string): boolean {
    const reason: ProactiveReason = decision === "WARN" ? "critical_warning"
      : eventType === "internal.unfinished_topic" || eventType.startsWith("internal.conversation") ? "conversation_continuation"
        : eventType === "internal.visual_context_changed" ? "visual_event"
          : /download_completed/.test(eventType) ? "download_finished"
            : "casual";
    return this.conversation.request({ reason, priority: decision === "WARN" ? "high" : "low", key: eventType }).allowed;
  }

  // ---- live voice hooks --------------------------------------------------------------

  attachLive(hook: LiveVoiceHook): () => void {
    this.live.set(hook.id, hook);
    return () => this.live.delete(hook.id);
  }

  onUserSpeech(event: "start" | "stop"): void {
    if (event === "start") {
      this.conversation.userStartedSpeaking();
      this.presence.recordVoice();
      this.social.event("interaction");
    } else {
      this.conversation.userStoppedSpeaking();
    }
  }

  onUserTurn(text: string): void {
    this.conversation.userTurn();
    this.presence.recordVoice();
    this.working.noteUtterance("user", text);
    this.social.event("interaction");
  }

  onUnknownAiSpeech(speaking: boolean, text?: string): void {
    this.conversation.unknownAiSpeakingChanged(speaking);
    if (text) this.working.noteUtterance("unknown ai", text);
  }

  /** "Unknown AI stop" / Stop button / shortcut: halt every autonomous activity. */
  emergencyStop(reason: string): number {
    const count = this.manager.stopAll(reason);
    rootScope.cancelChildren(reason);
    this.audit.record(null, "system", `Emergency stop (${reason})`);
    return count;
  }

  // ---- Electron main-process messages ------------------------------------------------

  handleShellMessage(message: Record<string, unknown>): void {
    switch (message.type) {
      case "input.physical":
        this.arbiter.recordPhysicalInput({
          kind: message.kind === "keyboard" ? "keyboard" : "mouse",
          at: Number(message.at) || Date.now(),
          distance: Number(message.distance) || 0,
        });
        break;
      case "power":
        if (message.event === "lock-screen" || message.event === "suspend") this.presence.setSessionLocked(true);
        if (message.event === "unlock-screen" || message.event === "resume") this.presence.setSessionLocked(false);
        break;
      case "shortcut.emergency-stop":
        this.emergencyStop("keyboard_shortcut");
        break;
      case "shell.pids":
        this.shellPids = Array.isArray(message.pids) ? message.pids.map(Number).filter(Number.isFinite) : [];
        break;
      case "companion.interaction":
        if (message.kind === "poke" || message.kind === "head_pat") this.social.event("poked");
        else this.social.event("interaction");
        break;
      default:
        break;
    }
  }

  /** Ask the desktop companion to do something (voice: "put the icons back", "come here"…). */
  companionCommand(command: string): boolean {
    if (!this.options.sendToShell) return false;
    this.options.sendToShell({ type: "companion", command });
    return true;
  }

  private notify(title: string, body: string): void {
    appEvents.publish("notification", { id: `${Date.now()}`, title, body });
    this.options.sendToShell?.({ type: "notify", title, body });
  }

  private onUtilityFired(event: UtilityFired): void {
    const utility = event.utility;
    this.social.event("alarm");
    appEvents.publish("utility.fired", { ...utility, missed: event.missed });
    appEvents.publish("character.cue", { cue: "alarm", label: utility.label });
    this.notify(utility.kind === "timer" ? "Timer done" : utility.kind === "alarm" ? "Alarm" : "Reminder", utility.label);
    const verdict = this.conversation.request({ reason: utility.kind === "reminder" ? "reminder" : "alarm", priority: utility.kind === "alarm" ? "critical" : "high", key: `utility:${utility.id}:${utility.dueAt}` });
    const hook = [...this.live.values()].at(-1);
    if (verdict.allowed && verdict.channel === "voice" && hook) {
      hook.say(voicePrompt("done", utility.kind === "reminder" ? `Yaad dilana tha: ${utility.label}` : `${utility.label} — time ho gaya!`, `${utility.kind} "${utility.label}" is due now.`));
    }
  }

  // ---- /events WebSocket ----------------------------------------------------------------

  handleEventsSocket(socket: WebSocket): void {
    this.eventSockets.add(socket);
    const send = (event: AppEvent) => {
      if (socket.readyState === 1) socket.send(JSON.stringify(event));
    };
    send({ type: "presence.changed", at: new Date().toISOString(), payload: this.presence.snapshot() });
    send({ type: "conversation.changed", at: new Date().toISOString(), payload: this.conversation.snapshot() });
    send({ type: "social.changed", at: new Date().toISOString(), payload: this.social.snapshot() });
    send({ type: "model.changed", at: new Date().toISOString(), payload: this.registry.getSelection() });
    send({ type: "dnd.changed", at: new Date().toISOString(), payload: this.conversation.dnd });
    for (const session of this.tasks.active()) send({ type: "task.updated", at: session.updatedAt, payload: publicTaskView(session) });
    for (const request of this.confirmations.list()) send({ type: "confirmation.requested", at: request.createdAt, payload: request });
    send({ type: "utilities.changed", at: new Date().toISOString(), payload: this.utilities.list() });
    const unsubscribe = appEvents.subscribe((event) => {
      if (event.type === "debug.log" && !this.currentSettings.developer.debugView) return;
      send(event);
    });
    socket.on("message", (raw) => {
      try {
        const message = JSON.parse(String(raw)) as Record<string, unknown>;
        if (message.type === "companion.interaction") this.handleShellMessage(message);
        if (message.type === "ui.activity") this.presence.recordInput();
      } catch {
        /* ignore malformed client messages */
      }
    });
    socket.on("close", () => {
      unsubscribe();
      this.eventSockets.delete(socket);
    });
  }

  // ---- REST API ---------------------------------------------------------------------------

  registerRoutes(app: Express): void {
    const wrap = (handler: (req: Request, res: Response) => Promise<unknown> | unknown) => async (req: Request, res: Response) => {
      try {
        const result = await handler(req, res);
        if (!res.headersSent) res.json(result ?? { ok: true });
      } catch (error) {
        const declared = (error as { status?: number })?.status;
        const status = error instanceof ModelError ? 502 : typeof declared === "number" ? declared : 400;
        if (!res.headersSent) res.status(status).json({ error: error instanceof ModelError ? error.userMessage : error instanceof Error ? error.message : String(error) });
      }
    };

    const runtimeReadRateLimiter = rateLimit({
      windowMs: 60_000,
      limit: 600,
      standardHeaders: false,
      legacyHeaders: false,
    });
    const runtimeActionRateLimiter = rateLimit({
      windowMs: 60_000,
      limit: 120,
      standardHeaders: false,
      legacyHeaders: false,
    });

    app.use("/user-characters", express.static(this.characters.root, { fallthrough: true, index: false, dotfiles: "deny" }));

    // models
    app.get("/api/models", wrap(() => ({
      ...this.registry.publicCatalogue(),
      network: this.router.network.current,
      usage: this.router.usage.snapshot(),
      limits: this.router.limiter.snapshot(),
      health: this.router.healthSnapshot(),
    })));
    app.post("/api/models/select", wrap(async (req) => {
      const selection = await this.registry.setSelection(req.body || {});
      appEvents.publish("character.cue", { cue: "brain_switch" });
      return selection;
    }));
    app.post("/api/models/test", wrap((req) => this.router.test(String(req.body?.modelId || ""))));
    app.post("/api/models/test-all", wrap(async () => ({ ok: true, results: await this.router.testConfiguredProviders() })));
    app.post("/api/models/refresh", wrap(async () => {
      await this.registry.refreshAvailability();
      return this.registry.publicCatalogue();
    }));
    app.post("/api/models/custom", wrap(async (req) => {
      const raw = (req.body?.definition || {}) as Record<string, unknown>;
      const providerId = String(raw.provider || "").trim().slice(0, 64);
      const modelName = String(raw.modelName || "").trim().slice(0, 160);
      const id = (
        String(raw.id || "").trim()
        || `${providerId}:${modelName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "custom"}`
      ).slice(0, 120);
      if (!providerId || !modelName) throw new Error("provider and modelName are required.");
      if (!/^[a-zA-Z0-9._:-]{1,120}$/.test(id)) throw new Error("Custom model id contains unsupported characters.");
      const providerCfg = this.registry.getProviderConfig(providerId);
      if (!providerCfg) throw new Error(`Unknown provider ${providerId}.`);
      const requestedApiType = typeof raw.apiType === "string" && raw.apiType ? raw.apiType : providerCfg.apiType;
      if (!["gemini", "openai-compatible", "anthropic-compatible"].includes(requestedApiType)) {
        throw new Error(`Unsupported apiType ${requestedApiType}.`);
      }
      const rawCaps = (raw.capabilities && typeof raw.capabilities === "object" ? raw.capabilities : {}) as Record<string, unknown>;
      const locality = providerCfg.locality;
      await this.registry.saveUserModel({
        id,
        displayName: String(raw.displayName || "").trim().slice(0, 120) || `${providerCfg.displayName}: ${modelName}`,
        provider: providerId,
        modelName,
        apiType: requestedApiType as "gemini" | "openai-compatible" | "anthropic-compatible",
        locality,
        tier: (raw.tier === "fast" || raw.tier === "balanced" || raw.tier === "deep") ? raw.tier : "balanced",
        contextLength: typeof raw.contextLength === "number" && Number.isFinite(raw.contextLength) && raw.contextLength > 0 ? Math.min(2_000_000, Math.round(raw.contextLength)) : 32_768,
        capabilities: {
          vision: Boolean(rawCaps.vision),
          tools: rawCaps.tools !== false,
          structuredOutput: rawCaps.structuredOutput !== false,
          reasoning: Boolean(rawCaps.reasoning),
          streaming: rawCaps.streaming !== false,
          liveAudio: false,
          embedding: Boolean(rawCaps.embedding),
        },
        cost: raw.cost && typeof raw.cost === "object"
          ? raw.cost as { inputPerMTok?: number; outputPerMTok?: number; note?: string }
          : (locality === "local" ? { note: "Runs locally" } : {}),
        recommendedTasks: Array.isArray(raw.recommendedTasks) ? raw.recommendedTasks as any : ["conversation", "planning"],
        description: typeof raw.description === "string" ? raw.description.slice(0, 300) : `Custom ${providerCfg.displayName} model`,
        enabled: raw.enabled !== false,
      });
      return this.registry.publicCatalogue();
    }));
    app.post("/api/providers/:id/key", wrap(async (req) => {
      const provider = this.registry.getProviderConfig(String(req.params.id));
      if (!provider?.secretName) throw new Error("Unknown provider or provider does not use a key.");
      const key = String(req.body?.apiKey || "").trim();
      if (!key) throw new Error("API key is required.");
      this.options.setSecret(provider.secretName, key);
      const sample = this.registry.allModels().find(
        (m) => m.provider === provider.id && m.enabled && !m.capabilities.embedding && !(m.capabilities.liveAudio && !m.capabilities.tools),
      );
      if (!sample) return { ok: true, configured: true, verified: null, warning: null };
      const check = await this.router.test(sample.id);
      return { ok: true, configured: true, verified: check.ok, warning: check.ok ? null : (check.error || "Verification failed.") };
    }));
    app.delete("/api/providers/:id/key", wrap(async (req) => {
      const provider = this.registry.getProviderConfig(String(req.params.id));
      if (!provider?.secretName) throw new Error("Unknown provider or provider does not use a key.");
      if (!this.options.deleteSecret) throw new Error("Key removal is not enabled in this runtime.");
      this.options.deleteSecret(provider.secretName);
      return { ok: true, configured: false };
    }));
    app.get("/api/voice/local/voices", wrap(async (req) => ({
      ok: true,
      supported: process.platform === "win32",
      voices: await listLocalSpeechVoices(req.query?.refresh === "1"),
    })));
    app.get("/api/voice/local/stt-status", runtimeReadRateLimiter, wrap(() => ({
      ok: true,
      ...getLocalSttStatus(this.settings.get().voice),
    })));
    app.post("/api/voice/local/test", wrap(async (req) => {
      const voiceSettings = this.settings.get().voice;
      const text = String(req.body?.text || `${this.assistantName()} local voice check online.`).trim().slice(0, 240);
      const voiceName = typeof req.body?.voiceName === "string" ? req.body.voiceName : voiceSettings.localVoiceName;
      const rate = req.body?.rate !== undefined ? Number(req.body.rate) : voiceSettings.localRate;
      const pcm = await synthesizeLocalSpeechPcm24k(text, undefined, { voiceName, rate });
      return {
        ok: true,
        audioBase64: pcm.toString("base64"),
        sampleRate: 24000,
        text,
      };
    }));
    app.post("/api/voice/local/stt-test", wrap(async (req) => {
      const voiceSettings = this.settings.get().voice;
      return await runLocalSttDiagnostic(
        {
          audioBase64: typeof req.body?.audioBase64 === "string" ? req.body.audioBase64 : undefined,
          sampleRate: req.body?.sampleRate !== undefined ? Number(req.body.sampleRate) : undefined,
          loopbackText: typeof req.body?.loopbackText === "string" ? req.body.loopbackText : undefined,
          voiceName: voiceSettings.localVoiceName,
          rate: voiceSettings.localRate,
        },
        {
          whisperCliPath: voiceSettings.whisperCliPath,
          whisperModelPath: voiceSettings.whisperModelPath,
        },
      );
    }));
    app.post("/api/chat", wrap(async (req) => {
      const prepared = await this.prepareChatTurn(req.body);
      const response = await this.router.generate(
        prepared.task,
        prepared.request,
        { timeoutMs: 60_000 },
      );

      const reply = response.text.trim();
      if (reply) this.working.noteUtterance("unknown ai", reply);
      return {
        ok: true,
        reply,
        modelId: response.modelId,
        latencyMs: response.latencyMs,
        offline: this.router.network.current === "offline",
        visionRequested: prepared.visionRequested,
        visionUsed: prepared.visionUsed,
      };
    }));
    app.post("/api/chat/stream", async (req, res) => {
      let prepared: Awaited<ReturnType<UnknownAiRuntime["prepareChatTurn"]>>;
      try {
        prepared = await this.prepareChatTurn(req.body);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const status = /not configured|no key|missing|required|exceeds/i.test(message) ? 400 : 500;
        res.status(status).json({ error: message });
        return;
      }

      const controller = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.on("close", onClose);

      res.status(200);
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders?.();

      const writeEvent = (payload: Record<string, unknown>) => {
        if (res.writableEnded || res.destroyed) return;
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };

      const started = Date.now();
      let fullReply = "";
      let modelId = "";
      try {
        writeEvent({
          type: "meta",
          offline: this.router.network.current === "offline",
          visionRequested: prepared.visionRequested,
          visionUsed: prepared.visionUsed,
        });
        for await (const chunk of this.router.stream(
          prepared.task,
          prepared.request,
          { signal: controller.signal, timeoutMs: 60_000 },
        )) {
          if (controller.signal.aborted || res.writableEnded) break;
          if (chunk.modelId) modelId = chunk.modelId;
          if (chunk.textDelta) {
            fullReply += chunk.textDelta;
            writeEvent({ type: "delta", text: chunk.textDelta });
          }
        }
        if (!controller.signal.aborted && !res.writableEnded) {
          const reply = fullReply.trim();
          if (reply) this.working.noteUtterance("unknown ai", reply);
          writeEvent({
            type: "done",
            ok: true,
            reply,
            modelId,
            latencyMs: Date.now() - started,
            offline: this.router.network.current === "offline",
            visionRequested: prepared.visionRequested,
            visionUsed: prepared.visionUsed,
          });
        }
      } catch (error) {
        if (!controller.signal.aborted && !res.writableEnded) {
          const code = error instanceof ModelError ? error.code : undefined;
          writeEvent({
            type: "error",
            error: error instanceof Error ? error.message : String(error),
            ...(code ? { code } : {}),
          });
        }
      } finally {
        res.off("close", onClose);
        if (!res.writableEnded) res.end();
      }
    });

    // tasks
    app.get("/api/tasks", wrap((req) => this.tasks.list(Number(req.query.limit) || 30).map(publicTaskView)));
    app.get("/api/tasks/recoverable", wrap(() => this.tasks.peekRecoverable().map(publicTaskView)));
    app.get("/api/tasks/checkpoints", runtimeReadRateLimiter, wrap(async () => {
      const checkpointStore = getTaskCheckpointStore(this.options.dataDir);
      await checkpointStore.initialize();
      return checkpointStore.listCheckpoints();
    }));
    app.get("/api/tasks/:id/plan", wrap(async (req) => {
      const id = String(req.params.id);
      let plan = this.activePlans.get(id);
      if (!plan) {
        const checkpointStore = getTaskCheckpointStore(this.options.dataDir);
        await checkpointStore.initialize();
        plan = checkpointStore.getCheckpoint(id)?.plan;
      }
      if (!plan) throw new Error(`Plan not found for task ${id}`);
      return plan;
    }));
    app.get("/api/tasks/:id/approval-challenge", wrap(async (req) => {
      const id = String(req.params.id);
      const stepId = String(req.query.stepId || "");
      if (!stepId) throw new Error("stepId query parameter is required.");
      let plan = this.activePlans.get(id);
      if (!plan) {
        const checkpointStore = getTaskCheckpointStore(this.options.dataDir);
        await checkpointStore.initialize();
        plan = checkpointStore.getCheckpoint(id)?.plan;
      }
      if (!plan) throw new Error(`Plan not found for task ${id}`);
      const step = plan.steps.find((s) => s.id === stepId);
      if (!step) throw new Error(`Step not found: ${stepId}`);
      if (step.requiresApproval === false) {
        throw Object.assign(new Error(`Step ${stepId} does not require approval.`), { status: 400 });
      }
      if (step.status === "completed" || step.approvalGranted) {
        throw Object.assign(new Error(`Step ${stepId} is already approved or completed.`), { status: 409 });
      }

      const sessionId = String(req.headers["x-session-id"] || req.query.sessionId || "default_session");
      const challenge = getApprovalSecurityManager().createChallenge({
        taskId: id,
        stepId: step.id,
        tool: step.tool,
        input: step.input,
        sessionId,
      });
      return challenge;
    }));
    app.post("/api/tasks/:id/approve-step", runtimeActionRateLimiter, wrap(async (req) => {
      const id = String(req.params.id);
      const stepId = String(req.body?.stepId || "");
      if (!stepId) throw new Error("stepId is required.");
      let plan = this.activePlans.get(id);
      const checkpointStore = getTaskCheckpointStore(this.options.dataDir);
      await checkpointStore.initialize();
      if (!plan) {
        plan = checkpointStore.getCheckpoint(id)?.plan;
      }
      if (!plan) throw new Error(`Plan not found for task ${id}`);
      const step = plan.steps.find((s) => s.id === stepId);
      if (!step) throw new Error(`Step not found: ${stepId}`);
      if (step.status === "completed") {
        throw Object.assign(new Error(`Step ${stepId} is already completed.`), { status: 409 });
      }

      const sessionId = String(req.headers["x-session-id"] || req.body?.sessionId || "default_session");
      const nonce = req.body?.nonce ? String(req.body.nonce) : undefined;
      const signature = req.body?.signature ? String(req.body.signature) : undefined;
      const expiresAt = typeof req.body?.expiresAt === "number" ? req.body.expiresAt : undefined;

      if (step.requiresApproval !== false) {
        if (!signature || !nonce || expiresAt === undefined) {
          throw Object.assign(
            new Error("Cryptographic approval challenge (signature, nonce, expiresAt) is required."),
            { status: 403 },
          );
        }
        const authResult = getApprovalSecurityManager().verifyAndConsume({
          taskId: id,
          stepId,
          tool: step.tool,
          input: step.input,
          sessionId,
          nonce,
          expiresAt,
          signature,
        });
        if (!authResult.valid) {
          throw Object.assign(
            new Error(`Approval authorization failed (${authResult.errorCode}): ${authResult.reason}`),
            { status: 403 },
          );
        }
      }

      const ok = approveStep(plan, stepId, { signature, sessionId, nonce, expiresAt });
      if (!ok) throw new Error(`Step approval failed for: ${stepId}`);
      this.activePlans.set(id, plan);
      await checkpointStore.saveCheckpoint(plan, plan.goal);
      appEvents.publish("task.step_approved" as any, { taskId: id, stepId, at: Date.now() });
      return { ok: true, plan };
    }));
    app.get("/api/tasks/:id", wrap((req) => {
      const session = this.tasks.get(String(req.params.id));
      if (!session) throw new Error("Task not found.");
      return publicTaskView(session);
    }));
    app.post("/api/tasks", wrap(async (req) => {
      const goal = String(req.body?.goal || "").trim();
      if (!goal) throw new Error("goal is required.");
      const session = this.manager.start(goal, req.body?.origin === "voice" ? "voice" : "text");
      if (req.body?.plan) {
        this.activePlans.set(session.id, req.body.plan);
        const checkpointStore = getTaskCheckpointStore(this.options.dataDir);
        await checkpointStore.initialize();
        await checkpointStore.saveCheckpoint(req.body.plan, goal);
      }
      return publicTaskView(session);
    }));
    app.post("/api/tasks/:id/:action", wrap((req) => {
      const id = String(req.params.id);
      switch (req.params.action) {
        case "stop": return { ok: this.manager.stop(id) };
        case "pause": return { ok: this.manager.pause(id) };
        case "resume": return { ok: this.manager.resume(id) };
        case "takeover": return { ok: this.manager.takeOver(id) };
        case "return": return { ok: this.manager.returnControl(id) };
        case "answer": return { ok: this.manager.answer(id, String(req.body?.text || "")) };
        case "continue": return publicTaskView(this.manager.continueInterrupted(id));
        default: throw new Error("Unknown task action.");
      }
    }));
    app.post("/api/autonomy/stop", wrap((req) => ({ stopped: this.emergencyStop(String(req.body?.reason || "stop_button")) })));

    // confirmations & permissions
    app.get("/api/confirmations", wrap(() => this.confirmations.list()));
    app.post("/api/confirmations/:id", wrap((req) => ({
      ok: this.confirmations.resolve(String(req.params.id), { approved: req.body?.approved === true, remember: req.body?.remember === "session" ? "session" : "once", via: "ui" }),
    })));
    app.get("/api/permissions", wrap(() => ({ policy: this.permissions.getPolicy(), info: CAPABILITY_INFO })));
    app.post("/api/permissions/messaging", wrap(async (req) => {
      await this.permissions.setMessageConfirmation(String(req.body?.mode) as MessageConfirmationMode);
      return this.permissions.getPolicy();
    }));
    app.post("/api/permissions/trusted", wrap(async (req) => {
      await this.permissions.setTrustedContact(String(req.body?.contactId || ""), req.body?.trusted === true);
      return this.permissions.getPolicy();
    }));
    app.post("/api/permissions/:capability", wrap((req) => this.permissions.setDecision(String(req.params.capability) as Capability, String(req.body?.decision) as Decision)));

    // contacts
    app.get("/api/contacts", wrap(() => this.contacts.list()));
    app.post("/api/contacts", wrap((req) => this.contacts.upsert(req.body || {})));
    app.delete("/api/contacts/:id", wrap(async (req) => ({ ok: await this.contacts.remove(String(req.params.id)) })));

    // desktop companion: icon positions for her icon game (local Shell API,
    // no file or Explorer changes beyond an icon's position)
    app.get("/api/companion/icons", wrap(async () => {
      const response = await this.options.callAgent("desktopIcons", {});
      if (!response.ok) throw new Error(response.error || "Desktop icons are unavailable.");
      return response.result;
    }));
    app.post("/api/companion/command", wrap((req) => {
      const command = String(req.body?.command || "");
      if (!["come_here", "restore_icons", "sit", "stand", "stretch", "wave", "hide", "walk_taskbar", "sit_on_window", "return_to_taskbar", "play_with_icons"].includes(command)) throw new Error("Unknown companion command.");
      return { ok: this.companionCommand(command) };
    }));
    app.post("/api/companion/icons/move", wrap(async (req) => {
      const name = String(req.body?.name || "");
      const x = Math.round(Number(req.body?.x));
      const y = Math.round(Number(req.body?.y));
      if (!name || !Number.isFinite(x) || !Number.isFinite(y)) throw new Error("name, x and y are required.");
      const response = await this.options.callAgent("moveDesktopIcon", { name, x, y });
      if (!response.ok) throw new Error(response.error || "Could not move the icon.");
      return response.result;
    }));

    // settings & presence
    app.get("/api/app-settings", wrap(() => this.settings.get()));
    app.post("/api/app-settings", wrap((req) => this.settings.update(req.body || {})));
    app.get("/api/presence", wrap(() => ({ presence: this.presence.snapshot(), conversation: this.conversation.snapshot(), social: this.social.snapshot() })));
    app.post("/api/dnd", wrap(async (req) => {
      await this.settings.update({ behavior: { dndManual: req.body?.active === true } });
      return this.conversation.dnd;
    }));

    // utilities
    app.get("/api/utilities", wrap(() => this.utilities.list()));
    app.post("/api/utilities", wrap(async (req) => {
      const created = await this.utilities.add(req.body || {});
      appEvents.publish("utilities.changed", this.utilities.list());
      return created;
    }));
    app.delete("/api/utilities/:id", wrap(async (req) => {
      const ok = await this.utilities.cancel(String(req.params.id));
      appEvents.publish("utilities.changed", this.utilities.list());
      return { ok };
    }));
    app.post("/api/utilities/:id/dismiss", wrap(async (req) => {
      await this.utilities.dismiss(String(req.params.id));
      appEvents.publish("utilities.changed", this.utilities.list());
      return { ok: true };
    }));
    app.post("/api/utilities/:id/snooze", wrap(async (req) => {
      await this.utilities.snooze(String(req.params.id), Number(req.body?.minutes) || 5);
      appEvents.publish("utilities.changed", this.utilities.list());
      return { ok: true };
    }));

    // history
    app.get("/api/audit", wrap((req) => this.audit.recent(Number(req.query.limit) || 200, typeof req.query.taskId === "string" ? req.query.taskId : undefined)));
    app.get("/api/downloads", wrap(() => this.downloads.list()));

    // character
    app.get("/api/characters", runtimeReadRateLimiter, wrap(() => this.characters.list()));
    app.get("/api/characters/:id", wrap((req) => this.characters.get(String(req.params.id))));
    app.patch("/api/characters/:id", wrap((req) => this.characters.update(String(req.params.id), req.body || {})));
    app.delete("/api/characters/:id", wrap(async (req) => ({ ok: await this.characters.remove(String(req.params.id)) })));
    app.post("/api/characters/import", wrap(async (req) => {
      const body = req.body || {};
      const result = await this.characters.import(String(body.source || ""), {
        displayName: typeof body.displayName === "string" ? body.displayName : undefined,
        modelFile: typeof body.modelFile === "string" ? body.modelFile : undefined,
        id: typeof body.id === "string" ? body.id : undefined,
      });
      this.audit.record(null, "system", `Imported character ${result.profile.displayName}`, { id: result.profile.id, replaced: result.replaced });
      return { profile: result.profile, warnings: result.warnings, replaced: result.replaced };
    }));
    app.post("/api/characters/:id/tests", wrap((req) => this.characters.recordTests(String(req.params.id), (req.body || {}).results || {})));
    app.get("/api/poses", wrap((req) => this.poses.list(typeof req.query.characterId === "string" ? req.query.characterId : undefined)));
    app.post("/api/poses", wrap((req) => this.poses.save(req.body || {})));
    app.delete("/api/poses/:id", wrap(async (req) => ({ ok: await this.poses.remove(String(req.params.id)) })));

    // desktop situational awareness & intelligence (V1.9)
    app.get("/api/desktop/context", wrap(async () => {
      const desktop = getDesktopContextManager();
      const ctx = await desktop.getSituationalContext();
      return { ok: true, context: ctx };
    }));
    app.get("/api/desktop/project", wrap(async () => {
      const engine = new ProjectAwarenessEngine();
      const plan = await engine.buildContinuationPlan();
      return { ok: true, project: plan };
    }));
    app.post("/api/desktop/capture", wrap(async (req) => {
      const screen = getScreenUnderstandingEngine();
      const frame = await screen.captureFrame(req.body || {});
      return { ok: true, frame };
    }));
    app.post("/api/desktop/ui-elements", wrap(async (req) => {
      const visual = getVisualIntelligenceEngine();
      const elements = await visual.inspectElements();
      return { ok: true, elements };
    }));
    app.get("/api/desktop/proactive-suggestions", wrap(() => {
      const proactive = getProactiveAssistanceEngine();
      return { ok: true, suggestions: proactive.getPendingSuggestions(), settings: proactive.getSettings() };
    }));
    app.post("/api/desktop/proactive-config", wrap((req) => {
      const proactive = getProactiveAssistanceEngine();
      if (req.body) proactive.updateSettings(req.body);
      return { ok: true, settings: proactive.getSettings() };
    }));
    app.post("/api/desktop/proactive-dismiss", wrap((req) => {
      const proactive = getProactiveAssistanceEngine();
      if (req.body?.id) proactive.dismissSuggestion(String(req.body.id));
      return { ok: true };
    }));

    // unified JARVIS orchestration (V2.0)
    app.get("/api/orchestration/telemetry", wrap(() => {
      const orchestrator = getJarvisOrchestrator();
      return { ok: true, telemetry: orchestrator.getTelemetry() };
    }));
    app.post("/api/orchestration/input", wrap(async (req) => {
      const orchestrator = getJarvisOrchestrator();
      const result = await orchestrator.handleInput(req.body || { type: "text", utterance: "" });
      return { ok: true, result };
    }));
    app.get("/api/orchestration/context", wrap(async (req) => {
      const query = req.query.q ? String(req.query.q) : undefined;
      const contextEngine = getUnifiedContextEngine();
      const packet = await contextEngine.assembleContext(query);
      return { ok: true, context: packet };
    }));

    // developer view
    app.get("/api/debug/state", wrap(() => {
      const latest = this.perception.latest;
      return {
        task: this.manager.status(),
        activeTasks: this.tasks.active().map(publicTaskView),
        perception: latest ? {
          capturedAt: latest.capturedAt,
          activeWindow: latest.activeWindow,
          browser: latest.browser,
          change: latest.change,
          notes: latest.notes,
          timings: latest.timings,
          elementCount: latest.elements.length,
          formatted: PerceptionEngineFormat(latest),
        } : null,
        perceptionStats: this.perception.stats,
        models: { selection: this.registry.getSelection(), usage: this.router.usage.snapshot(), limits: this.router.limiter.snapshot(), health: this.router.healthSnapshot(), network: this.router.network.current },
        scheduler: { leases: this.scheduler.status(), queue: this.scheduler.queueLength },
        input: this.arbiter.status(),
        presence: this.presence.snapshot(),
        conversation: this.conversation.snapshot(),
        social: this.social.snapshot(),
        confirmations: this.confirmations.list(),
        working: this.working.snapshot(),
        logs: logHub.recent(120),
      };
    }));
  }

  private async prepareChatTurn(body: unknown) {
    const payload = (body && typeof body === "object" ? body : {}) as { message?: unknown; history?: unknown };
    const rawMessage = typeof payload.message === "string" ? payload.message.trim() : "";
    if (!rawMessage) throw new Error("message is required.");
    if (rawMessage.length > 8_000) throw new Error("message exceeds maximum length (8000 characters).");

    const rawHistory = Array.isArray(payload.history) ? payload.history.slice(-12) : [];
    const messages: ChatMessage[] = [];
    for (const entry of rawHistory) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as { role?: unknown; text?: unknown };
      const role = item.role === "model" || item.role === "assistant" ? "model" : item.role === "user" ? "user" : null;
      const text = typeof item.text === "string" ? item.text.trim().slice(0, 4_000) : "";
      if (role && text) messages.push({ role, parts: [{ type: "text", text }] });
    }
    const wantsScreenVision = detectScreenVisionIntent(rawMessage);
    const screenFrame = await this.captureScreenVisionForPrompt(rawMessage);
    const userParts: ChatMessage["parts"] = screenFrame
      ? [
          { type: "text", text: rawMessage },
          { type: "image", mimeType: screenFrame.mimeType, data: screenFrame.data },
        ]
      : [{ type: "text", text: rawMessage }];
    messages.push({ role: "user", parts: userParts });

    this.onUserTurn(rawMessage);
    const memories = await this.options.recall(rawMessage, 5).catch(() => [] as string[]);
    const activeSettings = this.settings.get();
    const personalityConfig = activeSettings.personality || DEFAULT_PERSONALITY_SETTINGS;
    const identity = activeSettings.identity || { assistantName: DEFAULT_ASSISTANT_NAME, nameHistory: [] };
    const assistantName = sanitizeAssistantName(identity.assistantName, DEFAULT_ASSISTANT_NAME);
    const personalityPrompt = buildPersonalitySystemPrompt(personalityConfig, assistantName);
    const identityRule = buildIdentitySystemRule({
      assistantName,
      nameHistory: identity.nameHistory || [],
    });
    const memoryBlock = memories.length ? `\n\nRELEVANT MEMORIES:\n${memories.map((m) => `- ${m}`).join("\n")}` : "";
    const system = [
      `You are ${assistantName}: a composed, warm, intelligent desktop presence replying in text chat.`,
      "Reply directly and concisely in the user's language (English, Hindi, or Hinglish) without generic assistant filler.",
      `${personalityPrompt}\n\n${identityRule}${memoryBlock}`,
    ].join("\n\n");

    const selection = this.registry.getSelection();
    const task: "vision" | "conversation" = screenFrame ? "vision" : "conversation";
    return {
      task,
      visionRequested: wantsScreenVision,
      visionUsed: Boolean(screenFrame),
      request: {
        purpose: "chat.text",
        system,
        messages,
        maxOutputTokens: 1024,
        reasoning: selection.mode === "quality" ? ("medium" as const) : ("off" as const),
      },
    };
  }

  /** Capture an ephemeral privacy-filtered screen image when screen capture permission allows. */
  async captureScreenVisionFrame(signal?: AbortSignal): Promise<{ data: string; mimeType: string } | null> {
    try {
      const captureDecision = this.permissions.getPolicy().capabilities.SCREEN_CAPTURE?.decision;
      if (captureDecision === "deny") return null;
      if (native.nativeAvailable()) {
        const { window } = native.foregroundFullscreen(this.shellPids);
        if (window && getScreenUnderstandingEngine().isSensitiveWindow(window.title, window.process || undefined)) {
          log.info("screen capture skipped for sensitive window", { title: window.title?.slice(0, 60) });
          return null;
        }
      }
      const response = await this.options.callAgent(
        "captureForVision",
        { target: "screen", max_dim: 1280, quality: 62 },
        signal,
      );
      if (!response.ok || !response.result || typeof response.result !== "object") return null;
      const res = response.result as Record<string, unknown>;
      const data = typeof res.image_base64 === "string" ? res.image_base64.trim() : "";
      if (!data) return null;
      const mimeType = typeof res.image_mime === "string" && res.image_mime.startsWith("image/")
        ? res.image_mime
        : "image/jpeg";
      return { data, mimeType };
    } catch (error) {
      log.warn("on-demand screen capture failed", { error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  /** Capture a screen frame automatically when user text expresses screen-vision intent and a vision model is enabled. */
  async captureScreenVisionForPrompt(text: string, signal?: AbortSignal): Promise<{ data: string; mimeType: string } | null> {
    if (!detectScreenVisionIntent(text)) return null;
    if (!this.registry.allModels().some((model) => model.enabled && model.capabilities.vision)) return null;
    return this.captureScreenVisionFrame(signal);
  }

  shutdown(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.confirmations.cancelAll();
    this.utilities.dispose();
    disposePersistentSpeechWorker();
    void this.tasks.flush();
  }
}

function PerceptionEngineFormat(state: NonNullable<PerceptionEngine["latest"]>): string {
  return PerceptionEngine.format(state, { maxElements: 80 });
}
