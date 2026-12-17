import path from "path";
import { randomUUID } from "node:crypto";
import type { WebSocketServer } from "ws";
import { GoogleGenAI, Modality, type LiveServerMessage } from "@google/genai";
import type { CognitiveRuntime, TaskCritic, ToolExecutor, ToolRegistry } from "./cognition";
import { SpeechOrchestrator } from "./cognition";
import type { UnknownAiRuntime } from "./runtime/unknownAiRuntime";
import { buildOnboardingConfig } from "./runtime/onboarding";
import {
  buildInitiativePrompt,
  classifyUserEventType,
  isPauseAutonomyIntent,
  isResumeAutonomyIntent,
  isStopIntent,
  isTalkNormallyIntent,
  legacyCategoryForKind,
  parseQuietIntent,
  sanitizeSpokenModelText,
  withRetrievedMemory,
} from "./server_cognition_prompts";
import { dispatchLiveToolCall } from "./server_live_dispatch";
import { buildLiveSystemInstruction } from "./server_live_prompts";
import { ALL_GEMINI_LIVE_TOOL_DECLARATIONS } from "./server_live_tools";
import { getAdvancedMemoryStore, processConversationSlice } from "./server_memory";
import { clearGeminiApiKey, getGeminiApiKey } from "./server_paths";
import { detectScreenVisionIntent, ScreenVisionPipeline } from "./server_screenVision";
import { buildIdentitySystemRule, DEFAULT_ASSISTANT_NAME, sanitizeAssistantName } from "./shared/assistantIdentity";
import type { Memory } from "./src/lib/memoryTypes";
import { DEFAULT_PERSONALITY_SETTINGS } from "./src/lib/voice/personalityConfig";
import { attachLocalVoiceSession, selectLiveVoiceBackend } from "./voice/localVoiceBridge";

export interface LiveSessionDeps {
  runtime: UnknownAiRuntime;
  cognition: CognitiveRuntime;
  toolRegistry: ToolRegistry;
  toolExecutor: ToolExecutor;
  critic: TaskCritic;
  desktopTools: ReadonlySet<string>;
  apiHubTools: ReadonlySet<string>;
  callDesktopAgent: (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<any>;
  processCognitiveEvent: (event: Parameters<CognitiveRuntime["process"]>[0]) => Promise<unknown>;
  activeScreenVisionPipelines: Map<string, ScreenVisionPipeline>;
  logCommand: (message: string) => void;
  logStartup: (message: string) => void;
  logError: (message: string) => void;
  /** Optional overrides for isolated WebSocket integration tests. */
  getApiKeyOverride?: () => string | undefined;
  confirmationTimeoutMs?: number;
  connectLiveSession?: (params: Parameters<GoogleGenAI["live"]["connect"]>[0], apiKey: string) => Promise<any>;
}

/** Attach the Gemini Live / local voice WebSocket connection handler. */
export function attachGeminiLiveHandler(wss: WebSocketServer, deps: LiveSessionDeps): void {
  const {
    runtime,
    cognition,
    toolRegistry,
    toolExecutor,
    critic,
    desktopTools: DESKTOP_TOOLS,
    apiHubTools: API_HUB_TOOLS,
    callDesktopAgent,
    processCognitiveEvent,
    activeScreenVisionPipelines,
    logCommand,
    logStartup,
    logError,
    getApiKeyOverride,
    confirmationTimeoutMs,
    connectLiveSession,
  } = deps;

  // Handle client WebSocket Connection
  wss.on("connection", async (clientWs) => {
    console.log("Client WebSocket connected to /live");
    const connectionId = randomUUID();
    /**
     * One screen-vision pipeline per live connection. The pipeline is bound
     * to the Gemini Live session object (set below) once `ai.live.connect`
     * resolves, so calls before that point are dropped. The HTTP
     * `/api/screen-vision` endpoint looks up the most recent pipeline via
     * the module-level registry.
     */
    let screenVision: ScreenVisionPipeline | null = null;
    const rememberScreenVision = (pipeline: ScreenVisionPipeline) => {
      activeScreenVisionPipelines.set(connectionId, pipeline);
    };
    const forgetScreenVision = () => {
      activeScreenVisionPipelines.delete(connectionId);
    };
    let userCognitionTimer: NodeJS.Timeout | null = null;
    let pendingUserCognitionText = "";
    let voiceScreenIntentText = "";
    let voiceScreenVisionTriggered = false;
    let unknownAiSpeechObserved = false;
    let lastScreenObservationAt = 0;
    let lastVisualInitiativeAt = 0;
    let watchingScreenTimer: NodeJS.Timeout | null = null;
    let detachLiveHook: (() => void) | null = null;
    const speechOrchestrator = new SpeechOrchestrator();
    // Presence is owned by the runtime's ConversationPresenceEngine. Silence
    // alone never schedules speech any more (the old 10-15 s presence timer
    // was removed because it made Unknown AI talk whenever the user paused).
    const markUserPresenceActivity = () => {
      runtime.presence.recordVoice();
    };
    void processCognitiveEvent({
      type: "conversation.session_started",
      source: "conversation",
      importance: 0.48,
      correlationId: connectionId,
      metadata: { connectionId, activity: "live conversation" },
    });
    const apiKey = getApiKeyOverride ? getApiKeyOverride() : getGeminiApiKey();
    const attachOfflineLocalVoice = (reason: string) => {
      console.log(`[Voice] ${reason} — starting LocalVoiceBridge session.`);
      attachLocalVoiceSession({
        clientWs,
        runtime,
        recall: async (query, limit) => {
          const store = getAdvancedMemoryStore();
          const adv = await store.retrieve({ text: query, limit, minConfidence: 0.35 }).catch(() => []);
          const cog = await cognition.memories.retrieve({ text: query, limit, minConfidence: 0.35 }).catch(() => []);
          return [...new Set([...adv.map((m) => m.text), ...cog.map((m) => m.content)])].slice(0, limit || 5);
        },
        onClose: () => {
          runtime.conversation.setWatchingScreen(false);
        },
      });
    };

    const onboarding = await buildOnboardingConfig({
      registry: runtime.registry,
      hasGeminiKey: Boolean(apiKey),
    }).catch(() => ({ hasAnyBrain: false, availableLocal: { reachable: false, modelsCount: 0 } }));
    const netState = await runtime.router.network.probe().catch(() => runtime.router.network.current);
    const localOllamaReady = Boolean(onboarding.availableLocal?.reachable && onboarding.availableLocal?.modelsCount > 0);
    const liveDecision = selectLiveVoiceBackend({
      hasGeminiKey: Boolean(apiKey),
      networkState: netState,
      hasAnyBrain: onboarding.hasAnyBrain,
      localOllamaReady,
    });

    if (liveDecision.mode === "local") {
      attachOfflineLocalVoice(
        liveDecision.reason === "no_gemini_key"
          ? "No Gemini API key configured"
          : "Internet offline and local Ollama is ready",
      );
      return;
    }
    if (liveDecision.mode === "unavailable") {
      console.error(liveDecision.error);
      clientWs.send(JSON.stringify({ type: "error", error: liveDecision.error }));
      clientWs.close();
      return;
    }
    
    try {
      const geminiApiKey = apiKey || "";
      if (!geminiApiKey) {
        clientWs.send(JSON.stringify({ type: "error", error: "Gemini API key is unavailable." }));
        clientWs.close();
        return;
      }
      const openLiveSession = connectLiveSession
        ?? (async (params: Parameters<GoogleGenAI["live"]["connect"]>[0], key: string) => {
          const ai = new GoogleGenAI({
            apiKey: key,
            httpOptions: { headers: { "User-Agent": "aistudio-build" } },
          });
          return ai.live.connect(params);
        });
      
      clientWs.send(JSON.stringify({ type: "status", status: "connecting_gemini" }));

      // Retrieve a compact, relevant memory card instead of injecting the
      // complete memory archive into every model session.
      const initialSettings = runtime.settings.get();
      const initialName = sanitizeAssistantName(initialSettings.identity?.assistantName, DEFAULT_ASSISTANT_NAME);
      const relevantStructuredMemories = await cognition.memories.retrieve({
        text: `${initialName} assistant identity Unknown AI current project user preferences corrections active goals`,
        projectId: path.basename(process.env.UNKNOWN_AI_APP_ROOT || process.cwd()),
        limit: 16,
        minConfidence: 0.35,
      });
      const memories: Memory[] = relevantStructuredMemories.map((memory) => ({
        id: memory.id,
        category: legacyCategoryForKind(memory.kind),
        text: memory.content,
        createdAt: memory.createdAt,
        updatedAt: memory.updatedAt,
      }));
      const buildInstructions = (s = runtime.settings.get()) =>
        buildLiveSystemInstruction({
          memories,
          personalityConfig: s.personality || DEFAULT_PERSONALITY_SETTINGS,
          voiceStyle: s.voice.style,
          assistantName: s.identity?.assistantName,
          nameHistory: s.identity?.nameHistory,
        });
      const finalInstructions = buildInstructions(initialSettings);

      // Track running transcription state for auto memory consolidation
      let dialogueHistory: { role: string; text: string }[] = [];
      let currentModelResponseText = "";
      let lastConsolidatedIndex = 0;
      let lastConsolidationAt = Date.now();

      const queueCognitiveUserText = (text: string, origin: "voice" | "typed") => {
        pendingUserCognitionText = text.trim();
        if (userCognitionTimer) clearTimeout(userCognitionTimer);
        userCognitionTimer = setTimeout(() => {
          userCognitionTimer = null;
          const settledText = pendingUserCognitionText;
          pendingUserCognitionText = "";
          if (!settledText) return;

          const activeName = runtime.settings.get().identity?.assistantName;
          runtime.onUserTurn(settledText);
          const quietIntent = parseQuietIntent(settledText, activeName);
          if (quietIntent) {
            cognition.suppressCasualInitiative(quietIntent.durationMs);
            void runtime.settings.update({ behavior: { dndManual: true } });
            if (quietIntent.durationMs) {
              const quietTimer = setTimeout(() => void runtime.settings.update({ behavior: { dndManual: false } }), quietIntent.durationMs);
              quietTimer.unref?.();
            }
            return;
          }
          if (isTalkNormallyIntent(settledText, activeName)) {
            cognition.restoreCasualInitiative();
            void runtime.settings.update({ behavior: { dndManual: false } });
            return;
          }

          if (isPauseAutonomyIntent(settledText, activeName)) {
            toolExecutor.cancelAll();
            void cognition.pauseAutonomy("voice_command");
            return;
          }
          if (isResumeAutonomyIntent(settledText, activeName)) {
            void cognition.resumeAutonomy();
            return;
          }
          if (isStopIntent(settledText, activeName)) {
            // Guaranteed stop: tasks, actions, confirmations, queued speech, TTS.
            const stoppedTasks = runtime.emergencyStop(`voice_${origin}`);
            try {
              clientWs.send(JSON.stringify({ type: "interrupted" }));
            } catch {
              /* client gone */
            }
            speechOrchestrator.onInterrupted();
            const cancelled = toolExecutor.cancelAll() + stoppedTasks;
            void processCognitiveEvent({
              type: "task.cancel_requested",
              source: "conversation",
              importance: 0.92,
              correlationId: connectionId,
              metadata: { connectionId, origin, text: settledText, cancelledOperations: cancelled },
            });
            return;
          }

          void processCognitiveEvent({
            type: classifyUserEventType(settledText),
            source: "conversation",
            importance: /correction/.test(classifyUserEventType(settledText)) ? 0.86 : 0.58,
            correlationId: connectionId,
            metadata: { connectionId, origin, text: settledText },
          });
        }, origin === "voice" ? 150 : 0);
        userCognitionTimer.unref?.();
      };
      
      // Live voice model comes from the model registry (Settings → AI / Models).
      const liveSelection = runtime.registry.getModel(runtime.registry.getSelection().live);
      const liveModelName = liveSelection?.capabilities.liveAudio ? liveSelection.modelName : "gemini-3.1-flash-live-preview";
      const liveVoiceName = runtime.settings.get().voice.voiceName || String(liveSelection?.options?.voiceName || "Aoede");
      // Session resumption: Gemini Live sends GoAway before ending a session;
      // we reconnect with the latest resumption handle so long conversations
      // continue instead of dying.
      let resumeHandle: string | undefined;
      let replacingSession = false;
      let resumeAttempts = 0;
      let expectedCloses = 0;
      let clientGone = false;

      const liveConnectParams: Parameters<GoogleGenAI["live"]["connect"]>[0] = {
        model: liveModelName,
        config: {
          responseModalities: [Modality.AUDIO],
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: liveVoiceName } },
          },
          systemInstruction: finalInstructions,
          sessionResumption: {},
          contextWindowCompression: { slidingWindow: {} },
          tools: [
            {
              functionDeclarations: ALL_GEMINI_LIVE_TOOL_DECLARATIONS,
            }
          ]
        },
        callbacks: {
          onmessage: (message: LiveServerMessage) => {
            // ---- session lifetime -------------------------------------------
            const resumption = message.sessionResumptionUpdate;
            if (resumption?.resumable && resumption.newHandle) resumeHandle = resumption.newHandle;
            if (message.goAway) {
              console.log(`[Live] GoAway received (time left ${message.goAway.timeLeft || "?"}); resuming on a fresh connection.`);
              void replaceLiveSession("goaway");
            }

            // Audio Stream Chunk (model response audio play, 24kHz raw PCM)
            const audio = message.serverContent?.modelTurn?.parts?.[0]?.inlineData?.data;
            if (audio) {
              if (!unknownAiSpeechObserved) {
                runtime.onUnknownAiSpeech(true);
                unknownAiSpeechObserved = true;
                void processCognitiveEvent({
                  type: "conversation.unknown_ai_started_speaking",
                  source: "conversation",
                  importance: 0.42,
                  correlationId: connectionId,
                  metadata: { connectionId },
                });
              }
              clientWs.send(JSON.stringify({ type: "audio", audio }));
            }
            
            // Interruption flag
            if (message.serverContent?.interrupted) {
              console.log("[Unknown AI Interrupted!]");
              clientWs.send(JSON.stringify({ type: "interrupted" }));
              unknownAiSpeechObserved = false;
              runtime.onUnknownAiSpeech(false, currentModelResponseText.slice(-400));
              const interruptedSpeech = speechOrchestrator.onInterrupted();
              if (interruptedSpeech?.source === "conversation_continuation" || interruptedSpeech?.source === "casual_initiative") {
                cognition.markAutonomousSpeechInterrupted(currentModelResponseText.slice(-800));
              }
              void processCognitiveEvent({
                type: "conversation.user_interrupted_unknown_ai",
                source: "conversation",
                importance: 0.78,
                correlationId: connectionId,
                metadata: {
                  connectionId,
                  interruptedThought: currentModelResponseText.slice(-800),
                },
              });
            }
            
            // Turn Complete
            if (message.serverContent?.turnComplete) {
              clientWs.send(JSON.stringify({ type: "turnComplete" }));
              unknownAiSpeechObserved = false;
              const completedSpeech = speechOrchestrator.onTurnComplete();
              const completedResponseText = currentModelResponseText.trim();
              runtime.onUnknownAiSpeech(false, completedResponseText);
              if (completedResponseText) {
                dialogueHistory.push({ role: "model", text: completedResponseText });
                currentModelResponseText = "";
              }
              void processCognitiveEvent({
                type: "conversation.turn_completed",
                source: "conversation",
                importance: 0.5,
                correlationId: connectionId,
                metadata: { connectionId, text: completedResponseText.slice(0, 1_500) },
              });
              if (completedSpeech?.source === "conversation_continuation" || completedSpeech?.source === "casual_initiative") {
                cognition.markAutonomousSpeechCompleted();
                void processCognitiveEvent({
                  type: "internal.autonomous_speech_completed",
                  source: "internal",
                  importance: 0.45,
                  metadata: {
                    thoughtId: completedSpeech.thoughtId,
                    text: completedResponseText.slice(0, 1_500),
                    internalOnly: true,
                  },
                });
              }

              // Consolidate only the new bounded slice; never re-send an
              // ever-growing complete conversation to the memory model.
              // Batched: a model call every few exchanges (or after a lull), not
              // after every turn, so background memory work never starves the
              // task planner's quota.
              const unconsolidated = dialogueHistory.slice(lastConsolidatedIndex).slice(-12);
              const consolidationDue = unconsolidated.length >= 8
                || (unconsolidated.length >= 2 && Date.now() - lastConsolidationAt > 4 * 60_000);
              if (consolidationDue) {
                lastConsolidatedIndex = dialogueHistory.length;
                lastConsolidationAt = Date.now();
                (async () => {
                  try {
                    const updated = await processConversationSlice(
                      geminiApiKey,
                      unconsolidated,
                      runtime.settings.get().identity?.assistantName,
                    );
                    if (updated) {
                      await cognition.memories.importLegacy(updated);
                      console.log("[Memory Sync] Sending refreshed memory list to client.");
                      clientWs.send(JSON.stringify({ type: "memory_sync", memories: updated }));
                    }
                  } catch (err) {
                    console.error("[Memory Sync] Error running background consolidation:", err);
                  }
                })();
              }
              if (dialogueHistory.length > 80) {
                const removed = dialogueHistory.length - 60;
                dialogueHistory = dialogueHistory.slice(-60);
                lastConsolidatedIndex = Math.max(0, lastConsolidatedIndex - removed);
              }
            }
            
            // Transcription of model output (text chunk)
            const modelParts = ((message.serverContent as any)?.modelTurn?.parts || []) as Array<{
              text?: string;
              thought?: boolean;
            }>;
            const visibleModelPartText = modelParts
              .filter((part) => part.thought !== true && typeof part.text === "string")
              .map((part) => part.text)
              .join("");
            const rawModelText =
              (message.serverContent as any)?.outputTranscription?.text ??
              visibleModelPartText;
            const modelText = sanitizeSpokenModelText(rawModelText);
            if (modelText) {
              clientWs.send(JSON.stringify({ type: "transcription", role: "model", text: modelText }));
              currentModelResponseText += modelText;
            }
            
            // User input transcription (user speech text translated by Gemini)
            const userTextOutput =
              (message.serverContent as any)?.inputTranscription?.text ??
              (message.serverContent as any)?.userTurn?.parts?.[0]?.text;
            if (userTextOutput) {
              markUserPresenceActivity();
              speechOrchestrator.observeUserResponse();
              clientWs.send(JSON.stringify({ type: "transcription", role: "user", text: userTextOutput }));
              dialogueHistory.push({ role: "user", text: userTextOutput });
              queueCognitiveUserText(userTextOutput, "voice");
              // Input transcription can arrive in several chunks. Accumulate
              // the current spoken turn so split phrases such as "look at" +
              // "my screen" are still detected exactly once.
              const voiceChunk = String(userTextOutput).trim();
              if (voiceChunk.startsWith(voiceScreenIntentText)) {
                voiceScreenIntentText = voiceChunk;
              } else {
                voiceScreenIntentText = `${voiceScreenIntentText} ${voiceChunk}`.trim();
              }
              if (
                screenVision
                && !voiceScreenVisionTriggered
                && detectScreenVisionIntent(voiceScreenIntentText)
              ) {
                voiceScreenVisionTriggered = true;
                const spokenQuestion = voiceScreenIntentText;
                void (async () => {
                  const frame = await screenVision?.capture("intent");
                  if (!frame || !screenVision) return;
                  try {
                    const recalled = await cognition.memories.retrieve({
                      text: spokenQuestion,
                      projectId: cognition.situation.getSnapshot().currentProject,
                      limit: 6,
                      minConfidence: 0.35,
                    });
                    session.sendClientContent({
                      turns: [{
                        role: "user",
                        parts: [
                          {
                            text: withRetrievedMemory(
                              `${spokenQuestion}\n\nA fresh screenshot is attached. Analyze it and answer the spoken question directly.`,
                              recalled,
                            ),
                          },
                          { inlineData: { data: frame.imageBase64, mimeType: frame.mimeType } },
                        ],
                      }],
                      turnComplete: true,
                    });
                    screenVision.markFrameDelivered(frame);
                    console.log(`[ScreenVision] Ordered multimodal turn sent for voice input (${frame.width}x${frame.height}).`);
                  } catch (error) {
                    screenVision.reportError(
                      `Vision model delivery failed: ${error instanceof Error ? error.message : String(error)}`,
                    );
                  }
                })();
              }
            }
            
            // Function Calls (Gemini requesting server/client tool execution)
            if (message.toolCall?.functionCalls) {
              for (const fc of message.toolCall.functionCalls) {
                void dispatchLiveToolCall(fc, {
                  connectionId,
                  session,
                  clientWs,
                  runtime,
                  cognition,
                  toolRegistry,
                  toolExecutor,
                  critic,
                  desktopTools: DESKTOP_TOOLS,
                  apiHubTools: API_HUB_TOOLS,
                  screenVision,
                  confirmationTimeoutMs,
                  processCognitiveEvent,
                  logCommand,
                });
              }
            }
          },
          onerror: (event: ErrorEvent) => {
            const details = String((event as any)?.error?.message || (event as any)?.message || "Unknown Gemini Live error");
            console.error("Gemini Live session error:", details);
            logError(`GEMINI_LIVE_ERROR: ${details}`);
            try {
              clientWs.send(JSON.stringify({ type: "error", error: `Gemini Live error: ${details}` }));
            } catch {
              /* client already disconnected */
            }
          },
          onclose: (event: CloseEvent) => {
            if (expectedCloses > 0) {
              // An old session we replaced after GoAway/resumption.
              expectedCloses -= 1;
              return;
            }
            if (clientGone) return;
            const reason = event.reason || "No close reason provided";
            const details = `code=${event.code} reason=${reason}`;
            const authenticationRejected =
              event.code === 1008 && /authentication|credential|api.?key|unauthenticated/i.test(reason);
            console.error("Gemini Live session closed:", details);
            logError(`GEMINI_LIVE_CLOSED ${details}`);
            const quota = /quota|resource.?exhausted|rate/i.test(reason);
            if (!authenticationRejected && !quota && resumeAttempts < 3) {
              resumeAttempts += 1;
              void replaceLiveSession(`unexpected_close_${event.code}`);
              return;
            }
            if (authenticationRejected) {
              // Remove an unusable stored key and suppress an invalid .env fallback.
              // The client reloads so ApiKeyGate can securely request a replacement.
              clearGeminiApiKey();
            }
            try {
              clientWs.send(JSON.stringify(authenticationRejected
                ? {
                    type: "error",
                    code: "INVALID_API_KEY",
                    error: "Google rejected the saved Gemini API key. Enter a new key to continue.",
                  }
                : {
                    type: "error",
                    error: quota
                      ? "The voice model's quota is used up for now. You can keep typing — tasks still work."
                      : `Gemini Live closed (${details}). Open Settings → AI / Models to verify the key or pick another live model.`,
                  }));
            } catch {
              /* client already disconnected */
            }
          }
        }
      };

      let session = await openLiveSession(liveConnectParams, geminiApiKey);
      const replaceLiveSession = async (reason: string) => {
        if (replacingSession || clientGone) return;
        replacingSession = true;
        const previous = session;
        try {
          const config = { ...liveConnectParams.config, sessionResumption: resumeHandle ? { handle: resumeHandle } : {} };
          session = await openLiveSession({ ...liveConnectParams, config }, geminiApiKey);
          expectedCloses += 1;
          try {
            previous.close();
          } catch {
            expectedCloses = Math.max(0, expectedCloses - 1);
          }
          logStartup(`LIVE_SESSION_REPLACED reason=${reason} resumed=${Boolean(resumeHandle)}`);
          console.log(`[Live] Session ${resumeHandle ? "resumed" : "restarted"} (${reason}).`);
        } catch (error) {
          logError(`LIVE_SESSION_REPLACE_FAILED ${reason}: ${error instanceof Error ? error.message : String(error)}`);
          try {
            clientWs.send(JSON.stringify({ type: "error", error: "The voice connection dropped and could not be resumed. Tap the mic to reconnect." }));
          } catch {
            /* client gone */
          }
        } finally {
          replacingSession = false;
        }
      };

      // Wire the screen-vision pipeline to this live session. The pipeline
      // uses the same `callAgent` helper as the rest of the server, so the
      // function declarations and registration stay in lockstep.
      screenVision = new ScreenVisionPipeline({
        callAgent: callDesktopAgent,
        pushFrameToSession: ({ data, mimeType }) => {
          session.sendRealtimeInput({ video: { data, mimeType } });
        },
        log: (line) => logCommand(`SCREEN_VISION ${line}`),
        onStateChange: (state, info) => {
          try {
            clientWs.send(JSON.stringify({
              type: "screenVisionState",
              state,
              activeWindow: info?.activeWindow ?? null,
              error: info?.error ?? null,
            }));
          } catch {
            /* client already disconnected */
          }
        },
      });
      rememberScreenVision(screenVision);
      console.log(`[ScreenVision] Pipeline bound to connection ${connectionId}.`);

      const unsubscribeInitiative = cognition.onDecision((outcome) => {
        if (!outcome.decision.shouldGenerateSpeech) return;
        if (clientWs.readyState !== 1) return;
        // Every self-initiated line passes the conversation presence policy
        // (proactivity level, DND, cooldowns, no repetition).
        if (!runtime.allowCognitiveSpeech(outcome.event.type, outcome.decision.action)) return;
        const isInternal = outcome.event.type.startsWith("internal.");
        // Direct user turns already have a normal Gemini response path. An
        // approved endogenous turn is deliberately allowed even though it was
        // derived from the same conversation session.
        if (outcome.event.correlationId && !isInternal) return;
        if (cognition.config.debug) {
          clientWs.send(JSON.stringify({
            type: "cognitionDecision",
            eventType: outcome.event.type,
            attention: outcome.attention.score,
            decision: outcome.decision.action,
            reason: outcome.decision.reason,
          }));
        }
        const thoughtId = typeof outcome.event.metadata.thoughtId === "string"
          ? outcome.event.metadata.thoughtId
          : undefined;
        const source = outcome.decision.action === "WARN"
          ? "critical_warning"
          : outcome.event.type === "internal.unfinished_topic"
            ? "conversation_continuation"
            : "casual_initiative";
        speechOrchestrator.request({
          id: outcome.event.id,
          source,
          thoughtId,
          deliver: () => {
            if (isInternal) cognition.markAutonomousSpeechStarted(thoughtId);
            session.sendClientContent({
              turns: [{
                // Gemini Live exposes only user/model transport roles. The
                // typed internal turn is explicitly labelled at this boundary
                // so it is never represented as something TECH said.
                role: "user",
                parts: [{ text: buildInitiativePrompt(outcome, runtime.settings.get().identity?.assistantName) }],
              }],
              turnComplete: true,
            });
          },
        });
      });

      cognition.setSpeechAvailable(true);

      // Task updates and rare, policy-approved remarks are voiced through the
      // speech orchestrator so they never cut across Unknown AI's own sentence.
      detachLiveHook = runtime.attachLive({
        id: connectionId,
        say: (prompt) => {
          speechOrchestrator.request({
            id: randomUUID(),
            source: "task_result",
            deliver: () => {
              try {
                session.sendClientContent({ turns: [{ role: "user", parts: [{ text: prompt }] }], turnComplete: true });
              } catch (error) {
                logError(`LIVE_SAY_FAILED: ${error instanceof Error ? error.message : String(error)}`);
              }
            },
          });
        },
        interrupt: () => {
          try {
            clientWs.send(JSON.stringify({ type: "interrupted" }));
          } catch {
            /* client gone */
          }
          speechOrchestrator.onInterrupted();
        },
      });
      
      const unsubscribeSettings = runtime.settings.onChange((next, prev) => {
        liveConnectParams.config = {
          ...liveConnectParams.config,
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: next.voice.voiceName || liveVoiceName,
              },
            },
          },
          systemInstruction: buildInstructions(next),
        };
        if (next.identity.assistantName !== prev.identity.assistantName) {
          try {
            session.sendClientContent({
              turns: [{
                role: "user",
                parts: [{
                  text: `[SYSTEM IDENTITY UPDATE — NOT SPOKEN BY USER]\n${buildIdentitySystemRule(next.identity)}\nAcknowledge internally and wait silently until the user speaks.`,
                }],
              }],
              turnComplete: false,
            });
          } catch {
            /* session closed or mid-reconnect */
          }
        }
      });

      clientWs.send(JSON.stringify({ type: "status", status: "connected" }));
      
      clientWs.on("message", async (rawMsg) => {
        try {
          const msg = JSON.parse(rawMsg.toString());
          if (msg.type === "conversationEvent" && typeof msg.event === "string") {
            const allowed = new Set([
              "user_started_speaking",
              "user_stopped_speaking",
              "user_interrupted_unknown_ai",
            ]);
            if (allowed.has(msg.event)) {
              if (msg.event === "user_started_speaking") {
                markUserPresenceActivity();
                runtime.onUserSpeech("start");
                speechOrchestrator.onUserSpeechStarted();
                voiceScreenIntentText = "";
                voiceScreenVisionTriggered = false;
              } else if (msg.event === "user_stopped_speaking") {
                runtime.onUserSpeech("stop");
                speechOrchestrator.onUserSpeechStopped();
              } else if (msg.event === "user_interrupted_unknown_ai") {
                runtime.onUnknownAiSpeech(false);
              }
              void processCognitiveEvent({
                type: `conversation.${msg.event}`,
                source: "conversation",
                importance: msg.event === "user_interrupted_unknown_ai" ? 0.78 : 0.4,
                correlationId: connectionId,
                metadata: { connectionId, rms: msg.rms },
              });
            }
          } else if (msg.audio) {
            session.sendRealtimeInput({
              audio: { data: msg.audio, mimeType: "audio/pcm;rate=16000" }
            });
          } else if (msg.type === "video" && msg.video) {
            session.sendRealtimeInput({
              video: { data: msg.video, mimeType: "image/jpeg" }
            });
            const now = Date.now();
            const changeScore = Number(msg.changeScore);
            const heartbeat = msg.heartbeat === true;
            // Explicit screen sharing = "watching the screen together".
            runtime.conversation.setWatchingScreen(true);
            if (watchingScreenTimer) clearTimeout(watchingScreenTimer);
            watchingScreenTimer = setTimeout(() => runtime.conversation.setWatchingScreen(false), 60_000);
            watchingScreenTimer.unref?.();
            if (!heartbeat && Number.isFinite(changeScore) && changeScore >= 7) {
              runtime.presence.noteMediaActivity(10_000);
            }
            if (now - lastScreenObservationAt >= 10_000) {
              lastScreenObservationAt = now;
              void processCognitiveEvent({
                type: "screen.frame_received",
                source: "screen",
                importance: 0.08,
                correlationId: connectionId,
                metadata: { connectionId, changeScore, heartbeat },
              });
            }
            if (
              !heartbeat
              && Number.isFinite(changeScore)
              && changeScore >= 16
              && now - lastVisualInitiativeAt >= 30_000
            ) {
              lastVisualInitiativeAt = now;
              void processCognitiveEvent({
                type: "internal.visual_context_changed",
                source: "internal",
                importance: 0.74,
                confidence: 0.76,
                metadata: {
                  connectionId,
                  thoughtId: randomUUID(),
                  thought: "The shared screen changed substantially. Inspect the latest frame and react only if there is a concrete new result, error, risk, surprise, or genuinely useful observation.",
                  topic: "latest shared screen",
                  suggestedAction: "SPEAK",
                  relevance: 0.8,
                  novelty: 0.82,
                  urgency: 0.2,
                  userImpact: 0.62,
                  taskRelevance: 0.74,
                  interruptionCost: 0.2,
                  socialOpportunityScore: 0.76,
                  changeScore,
                },
              });
            }
          } else if (msg.type === "text" && typeof msg.text === "string") {
            const text = msg.text;
            const trimmed = text.trim();
            if (trimmed) {
              markUserPresenceActivity();
              speechOrchestrator.observeUserResponse();
              clientWs.send(JSON.stringify({ type: "transcription", role: "user", text: trimmed }));
              dialogueHistory.push({ role: "user", text: trimmed });
              queueCognitiveUserText(trimmed, "typed");
              // Keep screenshot and question in the same client-content turn.
              // The Gemini Live SDK explicitly gives no ordering guarantee
              // when realtime video and client text are sent separately.
              const isScreenRequest = detectScreenVisionIntent(trimmed);
              const screenFrame = screenVision && isScreenRequest
                ? await screenVision.capture("intent")
                : null;
              const recalled = await cognition.memories.retrieve({
                text: trimmed,
                projectId: cognition.situation.getSnapshot().currentProject,
                limit: 6,
                minConfidence: 0.35,
              });
              const promptText = isScreenRequest && !screenFrame
                ? `${trimmed}\n\nThe one-shot screen capture was unavailable. Say clearly that you could not access the screen, then ask the user to try again.`
                : trimmed;
              const parts: Array<Record<string, unknown>> = [
                { text: withRetrievedMemory(promptText, recalled) },
              ];
              if (screenFrame) {
                parts.push({
                  inlineData: {
                    data: screenFrame.imageBase64,
                    mimeType: screenFrame.mimeType,
                  },
                });
              }
              try {
                session.sendClientContent({
                  turns: [{ role: "user", parts }],
                  turnComplete: true,
                });
                if (screenFrame && screenVision) {
                  screenVision.markFrameDelivered(screenFrame);
                  console.log(`[ScreenVision] Ordered multimodal turn sent for typed input (${screenFrame.width}x${screenFrame.height}).`);
                }
              } catch (error) {
                if (screenVision && isScreenRequest) {
                  screenVision.reportError(
                    `Vision model delivery failed: ${error instanceof Error ? error.message : String(error)}`,
                  );
                }
                throw error;
              }
            }
          } else if (msg.type === "toolResponse") {
            session.sendToolResponse({
              functionResponses: [
                {
                  name: msg.name,
                  response: { output: msg.output },
                  id: msg.id
                }
              ]
            });
          }
        } catch (e) {
          console.error("Error editing/forwarding client frame message:", e);
        }
      });
      
      clientWs.on("close", () => {
        console.log("Client disconnected, closing Gemini session");
        unsubscribeSettings();
        unsubscribeInitiative();
        screenVision?.dispose();
        forgetScreenVision();
        screenVision = null;
        cognition.setSpeechAvailable(false);
        const interruptedSpeech = speechOrchestrator.onInterrupted();
        if (interruptedSpeech?.source === "conversation_continuation" || interruptedSpeech?.source === "casual_initiative") {
          cognition.markAutonomousSpeechInterrupted(currentModelResponseText.slice(-800));
        }
        if (userCognitionTimer) clearTimeout(userCognitionTimer);
        clientGone = true;
        detachLiveHook?.();
        if (watchingScreenTimer) clearTimeout(watchingScreenTimer);
        runtime.conversation.setWatchingScreen(false);
        void processCognitiveEvent({
          type: "conversation.session_ended",
          source: "conversation",
          importance: 0.45,
          correlationId: connectionId,
          metadata: { connectionId },
        });
        try {
          session.close();
        } catch { /* session already closed */ }
      });
      
    } catch (err: any) {
      console.error("Error connecting to Gemini Live API:", err);
      const afterFailNet = await runtime.router.network.markNetworkFailure().catch(() => runtime.router.network.current);
      if (afterFailNet === "offline" && localOllamaReady && clientWs.readyState === 1) {
        attachOfflineLocalVoice("Gemini Live unreachable while offline; switched seamlessly to Ollama local voice");
        return;
      }
      clientWs.send(JSON.stringify({
        type: "error",
        error: `Could not connect to Gemini: ${err.message || err}`
      }));
      clientWs.close();
    }
  });
}
