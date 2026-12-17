import { useState, useEffect, useRef, type FormEvent } from "react";
import { UnknownAiAudioSession, LiveState } from "./lib/audio";
import { UnknownAiCoreVisualizer, UnknownAiEmotion } from "./components/UnknownAiCoreVisualizer";
import { CharacterStudio } from "./components/character/CharacterStudio";
import {
  Compass,
  CircleAlert,
  X,
  Brain,
  Play,
} from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import { Memory, MemoryCategory } from "./lib/memoryTypes";
import { MemoryDashboard } from "./components/MemoryDashboard";
import { ChatDrawer } from "./components/ChatDrawer";
import { ScreenShareHub } from "./components/ScreenShareHub";
import { TopBar } from "./components/TopBar";
import { VoiceDock } from "./components/VoiceDock";
import { loadStoredChatHistory, persistChatHistory, type ChatEntry } from "./lib/chatHistory";
import { SettingsPanel, type SettingsSection } from "./components/SettingsPanel";
import { TaskHud } from "./components/TaskHud";
import { Onboarding } from "./components/Onboarding";
import { api, type AppSettings, type AppSettingsPatch } from "./lib/appApi";
import { useAppEvents } from "./lib/useAppEvents";
import { setCharacterRealism } from "./character/materials/AnimeMaterial";
import { UnknownAiSettings, loadSettings, saveSettings } from "./lib/settingsStore";
import { UnknownAiWakeWordDetector } from "./lib/wakeWord";
import { playJarvisSound } from "./lib/jarvisSounds";

export default function App() {
  const [state, setState] = useState<LiveState>("disconnected");

  // Real-time Screen Sharing states
  const [isScreenSharing, setIsScreenSharing] = useState<boolean>(false);
  const [isScreenSharingPaused, setIsScreenSharingPaused] = useState<boolean>(false);
  const [screenVisionMode, setScreenVisionMode] = useState<boolean>(true);
  // On-demand screen-vision lifecycle (e.g. "what is on my screen?"). Distinct
  // from the manual SHARE SCREEN flow — this is Unknown AI briefly peeking.
  const [screenVisionLiveState, setScreenVisionLiveState] = useState<"idle" | "capturing" | "ready" | "error">("idle");

  // References to preserve state across intervals
  const screenStreamRef = useRef<MediaStream | null>(null);
  const screenVideoRef = useRef<HTMLVideoElement | null>(null);
  const screenCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const screenDiffCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastScreenLumaRef = useRef<Uint8Array | null>(null);
  const lastScreenFrameSentAtRef = useRef<number>(0);
  const lastScreenChangeScoreRef = useRef<number>(0);
  const lastScreenHeartbeatRef = useRef<boolean>(false);
  const screenIntervalRef = useRef<any>(null);

  const isPausedRef = useRef<boolean>(false);
  const screenVisionRef = useRef<boolean>(true);
  const stateRef = useRef<LiveState>("disconnected");

  // Sync state changes with refs to totally prevent stale closures in callbacks
  useEffect(() => {
    isPausedRef.current = isScreenSharingPaused;
  }, [isScreenSharingPaused]);

  useEffect(() => {
    screenVisionRef.current = screenVisionMode;
  }, [screenVisionMode]);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  // Clean up streaming intervals on unmount
  useEffect(() => {
    return () => {
      if (screenIntervalRef.current) {
        clearInterval(screenIntervalRef.current);
      }
    };
  }, []);

  const shouldSendChangedScreenFrame = (video: HTMLVideoElement): boolean => {
    if (!screenDiffCanvasRef.current) screenDiffCanvasRef.current = document.createElement("canvas");
    const diffCanvas = screenDiffCanvasRef.current;
    diffCanvas.width = 32;
    diffCanvas.height = 18;
    const diffContext = diffCanvas.getContext("2d", { willReadFrequently: true });
    if (!diffContext) return true;
    diffContext.drawImage(video, 0, 0, diffCanvas.width, diffCanvas.height);
    const pixels = diffContext.getImageData(0, 0, diffCanvas.width, diffCanvas.height).data;
    const luminance = new Uint8Array(diffCanvas.width * diffCanvas.height);
    for (let source = 0, target = 0; source < pixels.length; source += 4, target += 1) {
      luminance[target] = Math.round(
        pixels[source] * 0.2126 + pixels[source + 1] * 0.7152 + pixels[source + 2] * 0.0722,
      );
    }

    const previous = lastScreenLumaRef.current;
    const heartbeatDue = Date.now() - lastScreenFrameSentAtRef.current >= 30_000;
    let changed = !previous;
    let changeScore = previous ? 0 : 100;
    if (previous) {
      let totalDelta = 0;
      for (let i = 0; i < luminance.length; i++) totalDelta += Math.abs(luminance[i] - previous[i]);
      changeScore = totalDelta / luminance.length;
      changed = changeScore >= 7;
    }
    if (!changed && !heartbeatDue) return false;
    lastScreenLumaRef.current = luminance;
    lastScreenFrameSentAtRef.current = Date.now();
    lastScreenChangeScoreRef.current = changeScore;
    lastScreenHeartbeatRef.current = !changed && heartbeatDue;
    return true;
  };

  const captureFrameAndSend = () => {
    const video = screenVideoRef.current;
    if (!video || isPausedRef.current || !screenVisionRef.current) {
      return;
    }

    if (stateRef.current === "disconnected") {
      return;
    }

    try {
      if (video.videoWidth === 0 || video.videoHeight === 0) return;

      if (!screenCanvasRef.current) {
        screenCanvasRef.current = document.createElement("canvas");
      }
      const canvas = screenCanvasRef.current;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      // Restrict maximum resolution size to keep payload light for Gemini Live
      const maxDim = 720;
      let width = video.videoWidth;
      let height = video.videoHeight;

      if (width > maxDim || height > maxDim) {
        if (width > height) {
          height = Math.round((height * maxDim) / width);
          width = maxDim;
        } else {
          width = Math.round((width * maxDim) / height);
          height = maxDim;
        }
      }

      canvas.width = width;
      canvas.height = height;

      ctx.drawImage(video, 0, 0, width, height);

      // Local frame-difference gating prevents unchanged screens from being
      // uploaded every two seconds. A sparse heartbeat keeps long static views
      // available when screen sharing is explicitly enabled.
      if (!shouldSendChangedScreenFrame(video)) return;

      // Continuous awareness uses a compact frame. Exact click/OCR tools always
      // take a fresh native screenshot, so this saves bandwidth without reducing
      // mouse-targeting accuracy.
      const dataUrl = canvas.toDataURL("image/jpeg", 0.45);
      const base64 = dataUrl.split(",")[1];

      if (sessionRef.current) {
        sessionRef.current.sendVideoFrame(base64, {
          changeScore: lastScreenChangeScoreRef.current,
          heartbeat: lastScreenHeartbeatRef.current,
        });
      }
    } catch (err) {
      console.error("[Screen Capture] Failed drawing frame to canvas:", err);
    }
  };

  const startScreenSharing = async () => {
    setErrorText(null);
    try {
      // Keep the MediaStream in the renderer where it was created. Live DOM
      // objects cannot cross Electron's contextBridge; returning one from the
      // preload produces an object that video.srcObject correctly rejects.
      // The Electron main process supplies the selected desktop source through
      // setDisplayMediaRequestHandler, while a normal browser shows its picker.
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 2 }
        },
        audio: false
      });

      const videoTrack = stream.getVideoTracks()[0];
      if (!videoTrack) {
        stream.getTracks().forEach((track) => track.stop());
        throw new Error("The selected screen did not provide a video track.");
      }

      screenStreamRef.current = stream;

      const video = document.createElement("video");
      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;
      video.play().catch(e => console.error("Video play warning:", e));
      screenVideoRef.current = video;

      setIsScreenSharing(true);
      setIsScreenSharingPaused(false);

      // Stop handling when native stop sharing bar button ends
      videoTrack.onended = () => {
        stopScreenSharing();
      };

      // Sample locally every 2.5 seconds; frame-difference gating sends only
      // meaningful changes plus a sparse heartbeat.
      if (screenIntervalRef.current) {
        clearInterval(screenIntervalRef.current);
      }
      screenIntervalRef.current = setInterval(() => {
        captureFrameAndSend();
      }, 2500);

      // Promptly capture first frame immediately
      setTimeout(() => {
        captureFrameAndSend();
      }, 500);

    } catch (e: any) {
      console.error("Screen sharing permission declined or missing API:", e);
      const message = e?.message || String(e);
      // Suppress the user-cancel error (they dismissed the picker). Show a
      // helpful hint for the "not supported" case so the user knows to use
      // voice/text on-demand vision instead.
      if (e?.name === "NotAllowedError" || /denied|cancel/i.test(message)) {
        return; // user cancelled
      }
      if (/not supported/i.test(message)) {
        setErrorText("Continuous screen sharing isn't supported in this build, but you can still ask Unknown AI to look at your screen by saying 'what is on my screen?' or clicking SHARE SCREEN again.");
      } else {
        setErrorText(`Could not capture screen: ${message}`);
      }
    }
  };

  const stopScreenSharing = () => {
    if (screenIntervalRef.current) {
      clearInterval(screenIntervalRef.current);
      screenIntervalRef.current = null;
    }

    if (screenStreamRef.current) {
      screenStreamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch (e) {}
      });
      screenStreamRef.current = null;
    }

    if (screenVideoRef.current) {
      screenVideoRef.current.pause();
      screenVideoRef.current = null;
    }

    setIsScreenSharing(false);
    setIsScreenSharingPaused(false);
    lastScreenLumaRef.current = null;
    lastScreenFrameSentAtRef.current = 0;
    lastScreenChangeScoreRef.current = 0;
    lastScreenHeartbeatRef.current = false;
  };

  const pauseScreenSharing = () => {
    setIsScreenSharingPaused(true);
  };

  const resumeScreenSharing = () => {
    setIsScreenSharingPaused(false);
    // Refresh first frame immediately
    setTimeout(() => {
      captureFrameAndSend();
    }, 100);
  };

  const switchScreenShare = async () => {
    if (screenStreamRef.current) {
      screenStreamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch (e) {}
      });
    }
    await startScreenSharing();
  };

  const [activeEmotion, setActiveEmotion] = useState<UnknownAiEmotion>("idle");
  const [themeColor, setThemeColor] = useState<string>("charcoal");
  const [userCaption, setUserCaption] = useState<string>("");
  const [characterState, setCharacterState] = useState<"idle" | "thinking" | "talking">("idle");
  // Which character Unknown AI appears as (built-in or locally imported), and the studio.
  const [activeCharacterId, setActiveCharacterId] = useState<string | undefined>(undefined);
  const [showStudio, setShowStudio] = useState(false);

  // UI Mode: JARVIS Arc Reactor Core vs 3D Character
  const [uiMode, setUiMode] = useState<"jarvis" | "character">(() => {
    return (localStorage.getItem("unknown_ai_ui_mode") as "jarvis" | "character") || "jarvis";
  });

  const handleModeChange = (mode: "jarvis" | "character") => {
    setUiMode(mode);
    localStorage.setItem("unknown_ai_ui_mode", mode);
  };

  // Server-side settings (agent, presence, companion, onboarding…) and live runtime events.
  const [appSettings, setAppSettings] = useState<AppSettings | null>(null);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const assistantName = appSettings?.identity?.assistantName || "Unknown AI";
  const events = useAppEvents();
  const reloadAppSettings = () =>
    api.appSettings()
      .then((s) => {
        setAppSettings(s);
        setActiveCharacterId(s.character?.activeCharacterId || undefined);
        return s;
      })
      .catch(() => null);
  useEffect(() => {
    void reloadAppSettings().then((s) => {
      if (s && !s.onboardingComplete) setShowOnboarding(true);
    });
    const bridge = (window as unknown as { unknownAi?: { onOpenStudio?: (cb: () => void) => () => void } }).unknownAi;
    return bridge?.onOpenStudio?.(() => setShowStudio(true));
  }, []);
  // Realism and cloth settings apply live to the character in this window.
  const realism = appSettings?.graphics?.realism;
  useEffect(() => {
    if (typeof realism === "number") setCharacterRealism(realism);
  }, [realism]);
  const voicePitch = appSettings?.voice?.pitch;
  useEffect(() => {
    if (typeof voicePitch === "number") sessionRef.current?.setPitchSemitones(voicePitch);
  }, [voicePitch]);
  useEffect(() => {
    if (typeof document !== "undefined") document.title = assistantName;
  }, [assistantName]);
  const clothEnabled = appSettings?.physics?.clothEnabled;
  const clothLooseness = appSettings?.physics?.clothLooseness;
  const stageSeatKey = JSON.stringify(appSettings?.character?.seat ?? null);
  const stagePoseSnapshotKey = JSON.stringify(appSettings?.character?.stagePose ?? null);
  useEffect(() => {
    if (!appSettings) return;
    window.dispatchEvent(new CustomEvent("unknown-ai:app-settings", { detail: appSettings }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clothEnabled, clothLooseness, stageSeatKey, stagePoseSnapshotKey]);
  const handleAppSettingsChange = (patch: AppSettingsPatch) => {
    // Optimistic shallow-per-section merge so toggles respond instantly; the
    // server's validated copy replaces it a moment later.
    setAppSettings((current) => {
      if (!current) return current;
      const next = { ...current } as Record<string, unknown>;
      for (const [key, value] of Object.entries(patch)) {
        const base = (current as unknown as Record<string, unknown>)[key];
        next[key] = value && typeof value === "object" && base && typeof base === "object" ? { ...(base as object), ...(value as object) } : value;
      }
      return next as unknown as AppSettings;
    });
    void api.updateAppSettings(patch).then(setAppSettings).catch((error) => {
      setErrorText(error instanceof Error ? error.message : "Could not save the setting.");
      void reloadAppSettings();
    });
  };

  const detectEmotionFromText = (text: string): UnknownAiEmotion => {
    const lower = text.toLowerCase();
    if (lower.includes("haha") || lower.includes("lol") || lower.includes("funny") || lower.includes("joke") || lower.includes("hehe") || lower.includes("wink")) return "playful";
    if (lower.includes("happy") || lower.includes("harmony") || lower.includes("glad") || lower.includes("joy") || lower.includes("wonderful") || lower.includes("love") || lower.includes("smile")) return "happy";
    if (lower.includes("wow") || lower.includes("awesome") || lower.includes("excited") || lower.includes("amazing") || lower.includes("yay") || lower.includes("incredible") || lower.includes("hype")) return "excited";
    if (lower.includes("really?") || lower.includes("curious") || lower.includes("interest") || lower.includes("tell me more") || lower.includes("why") || lower.includes("how") || lower.includes("wonder")) return "curious";
    if (lower.includes("think") || lower.includes("calculat") || lower.includes("analyz") || lower.includes("hmmm") || lower.includes("process") || lower.includes("let me see") || lower.includes("conclude")) return "thinking";
    if (lower.includes("proud") || lower.includes("achieved") || lower.includes("expert") || lower.includes("skill") || lower.includes("confidence") || lower.includes("succeed")) return "proud";
    if (lower.includes("sad") || lower.includes("sorry") || lower.includes("unfortunate") || lower.includes("grief") || lower.includes("bad") || lower.includes("regret") || lower.includes("alas") || lower.includes("cry")) return "sad";
    if (lower.includes("shock") || lower.includes("surprise") || lower.includes("gasp") || lower.includes("unexpected") || lower.includes("seriously") || lower.includes("oh my")) return "surprised";
    if (lower.includes("blush") || lower.includes("shy") || lower.includes("embarrass") || lower.includes("nervous") || lower.includes("oops") || lower.includes("sorry about")) return "embarrassed";
    if (lower.includes("what?") || lower.includes("confus") || lower.includes("puzzled") || lower.includes("dont know") || lower.includes("not sure") || lower.includes("wait")) return "confused";
    return "idle";
  };
  const [modelCaption, setModelCaption] = useState<string>("");
  const [textMessage, setTextMessage] = useState<string>("");
  const [showGuide, setShowGuide] = useState<boolean>(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  // Unknown AI recollections database core state
  const [memories, setMemories] = useState<Memory[]>([]);
  const [showMemoryDashboard, setShowMemoryDashboard] = useState<boolean>(false);

  // V2: Settings + wake word state
  const [settings, setSettings] = useState<UnknownAiSettings>(() => loadSettings());
  const [showSettings, setShowSettings] = useState<boolean>(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("general");
  const openSettings = (section: SettingsSection = "general") => {
    setShowChatDrawer(false);
    setShowMemoryDashboard(false);
    setShowGuide(false);
    setSettingsSection(section);
    setShowSettings(true);
  };
  const showSettingsRef = useRef<boolean>(false);
  useEffect(() => { showSettingsRef.current = showSettings; }, [showSettings]);

  // V2: Wake word detector instance (Web Speech API, lives for the app lifetime)
  const wakeDetectorRef = useRef<UnknownAiWakeWordDetector | null>(null);
  // Ref indirection so the wake-word callback always calls the latest connect
  // handler, regardless of where it's declared in the component body.
  const connectHandlerRef = useRef<() => void>(() => {});

  // Initialize wake detector once on mount.
  useEffect(() => {
    const det = new UnknownAiWakeWordDetector();
    wakeDetectorRef.current = det;
    return () => {
      det.stop();
    };
  }, []);

  // Start / stop wake word detection when the setting changes.
  useEffect(() => {
    const det = wakeDetectorRef.current;
    if (!det) return;

    // In Electron desktop environment, the dedicated background voice worker window
    // handles continuous wake-word listening with backgroundThrottling: false.
    // Sync user wake/mic settings with Electron and suppress redundant renderer mic capture.
    const unknown aiBridge = window.unknownAi;
    if (unknown aiBridge?.isDesktop) {
      unknown aiBridge.syncVoiceSettings?.({
        wakeWordEnabled: settings.wakeWordEnabled,
        alwaysListen: settings.alwaysListen ?? true,
        wakePhrase: settings.wakePhrase || "Hey Friday",
        micDeviceId: settings.micDeviceId || "",
        sensitivity: settings.sensitivity,
      });
      det.stop();
      return;
    }

    if (settings.wakeWordEnabled && state === "disconnected") {
      det.start({
        phrase: settings.wakePhrase || "Hey Friday",
        sensitivity: settings.sensitivity,
        onTriggered: () => {
          // Play wake-word activation sound and awaken Mr. Friday
          playJarvisSound("wake");
          setUserCaption(`${settings.wakePhrase || "Hey Friday"}...`);
          setCharacterState("thinking");
          det.stop();
          connectHandlerRef.current();
        },
      });
    } else {
      det.stop();
    }
  }, [settings.wakeWordEnabled, settings.alwaysListen, settings.wakePhrase, settings.micDeviceId, settings.sensitivity, state]);

  // Handle settings changes: persist to localStorage + update state.
  const handleSettingsChange = (patch: Partial<UnknownAiSettings>) => {
    const next = saveSettings(patch);
    setSettings(next);
  };

  const sessionRef = useRef<UnknownAiAudioSession | null>(null);
  const [chatMessages, setChatMessages] = useState<ChatEntry[]>(() => loadStoredChatHistory());
  const chatHistoryRef = useRef<ChatEntry[]>(chatMessages);
  useEffect(() => {
    chatHistoryRef.current = chatMessages;
  }, [chatMessages]);
  const [showChatDrawer, setShowChatDrawer] = useState<boolean>(false);
  const [streamingReply, setStreamingReply] = useState<string>("");
  const [isSendingText, setIsSendingText] = useState(false);
  const [isOnline, setIsOnline] = useState<boolean>(() => (typeof navigator !== "undefined" ? navigator.onLine : true));
  const chatAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);
  // State mirrors the ref so the 3D renderer receives new audio analysers immediately.
  const [audioSession, setAudioSession] = useState<UnknownAiAudioSession | null>(null);

  // Fetch initial recollections from backend database
  useEffect(() => {
    fetch("/api/memories")
      .then(res => res.json())
      .then(data => {
        if (Array.isArray(data)) {
          setMemories(data);
        }
      })
      .catch(err => console.error("Initial persistent recollections load failure:", err));
  }, []);

  const handleAddManualMemory = async (category: MemoryCategory, text: string) => {
    try {
      const resp = await fetch("/api/memories", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ category, text })
      });
      const saved = await resp.json();
      if (saved && saved.id) {
        setMemories((prev) => [...prev, saved]);
      }
    } catch (err) {
      console.error("Manual database recollect upload error:", err);
    }
  };

  const handleDeleteMemory = async (id: string) => {
    try {
      const resp = await fetch(`/api/memories/${id}`, {
        method: "DELETE"
      });
      const resObj = await resp.json();
      if (resObj && resObj.success) {
        setMemories((prev) => prev.filter(m => m.id !== id));
      }
    } catch (err) {
      console.error("Manual memory delete execution failed:", err);
    }
  };

  // Initialize the audio session handlers once on mount
  useEffect(() => {
    const session = new UnknownAiAudioSession({
      onStateChange: (newState) => {
        setState(newState);
        if (newState === "disconnected") {
          // Reset captions on disconnect
          setUserCaption("");
          setModelCaption("");
          setActiveEmotion("idle");
          setCharacterState("idle");
        } else if (newState === "listening") {
          // Return to receptive resting state
          setActiveEmotion("idle");
          setCharacterState("idle");
        } else if (newState === "speaking") {
          setCharacterState("talking");
        }
      },
      onTranscription: (role, text) => {
        if (role === "user") {
          setUserCaption(text);
          // Auto-clear the other caption when user starts talking
          setModelCaption("");
          setCharacterState("thinking");
        } else if (role === "model") {
          setModelCaption((prev) => {
            const next = prev + text;
            const newEmotion = detectEmotionFromText(next);
            setActiveEmotion(newEmotion);
            return next;
          });
          // Clear user caption when model replies
          setUserCaption("");
        }
      },
      onToolCall: (name, args, callback) => {
        console.log(`[App] Tool call triggered: ${name}`, args);
        
        if (name === "changeBackground") {
          const colorName = args.color?.toLowerCase();
          const validColors = ["violet", "crimson", "emerald", "celestial", "gold", "rose", "charcoal"];
          
          if (colorName && validColors.includes(colorName)) {
            setThemeColor(colorName);
            callback({ result: `Successfully shifted aesthetic atmosphere to ${colorName}.` });
          } else {
            callback({ error: `Unsupported color '${colorName}'. Supported themes are: ${validColors.join(", ")}` });
          }
        } else {
          callback({ error: `Unsupported client tool '${name}'.` });
        }
      },
      onError: (err) => {
        setErrorText(err);
      },
      onMemorySync: (updatedMemories) => {
        console.log("[App] WebSocket memories sync triggered:", updatedMemories);
        if (Array.isArray(updatedMemories)) {
          setMemories(updatedMemories);
        }
      },
      onScreenVisionState: (visionState, info) => {
        setScreenVisionLiveState(visionState);
        if (info?.error) {
          setErrorText(`Unknown AI couldn't see your screen: ${info.error}`);
        } else if (visionState === "ready" && info?.activeWindow) {
          console.log(`[ScreenVision] Looking at: ${info.activeWindow}`);
        }
      }
    });
    sessionRef.current = session;
    setAudioSession(session);

    return () => {
      session.disconnect();
      if (sessionRef.current === session) sessionRef.current = null;
    };
  }, []);

  const handleToggleConnection = async () => {
    setErrorText(null);
    if (!sessionRef.current) return;

    if (state === "disconnected") {
      playJarvisSound("startup");
      await sessionRef.current.connect(true, settings.micDeviceId);
    } else {
      playJarvisSound("standby");
      sessionRef.current.disconnect();
    }
  };

  const handleStopTextStream = () => {
    chatAbortRef.current?.abort();
  };

  const handleClearChatHistory = () => {
    const empty = persistChatHistory([]);
    chatHistoryRef.current = empty;
    setChatMessages(empty);
    setStreamingReply("");
    setModelCaption("");
    setUserCaption("");
  };

  const submitTypedMessage = async (rawText: string) => {
    const text = rawText.trim();
    if (!text || isSendingText) return;

    playJarvisSound("task_start");
    setErrorText(null);
    setTextMessage("");

    const session = sessionRef.current;
    if (session && state !== "disconnected") {
      session.sendText(text);
      return;
    }

    // Typed chat works offline (Ollama) and with any configured Brain model
    // (Groq / NVIDIA / Hugging Face / Gemini) via /api/chat/stream without requiring Gemini Live.
    const abortController = new AbortController();
    chatAbortRef.current = abortController;
    const userAt = new Date().toISOString();
    setIsSendingText(true);
    setUserCaption(text);
    setModelCaption("");
    setStreamingReply("");
    setCharacterState("thinking");
    let streamed = "";
    try {
      const historyPayload = chatHistoryRef.current.slice(-12).map(({ role, text: msg }) => ({ role, text: msg }));
      const res = await api.chatStream(text, historyPayload, {
        signal: abortController.signal,
        onDelta: (delta) => {
          streamed += delta;
          setStreamingReply(streamed);
          setCharacterState("talking");
          setModelCaption(streamed);
        },
      });
      const reply = res.reply || streamed || "(empty response)";
      const nextHistory = persistChatHistory([
        ...chatHistoryRef.current,
        { role: "user", text, at: userAt },
        {
          role: "model",
          text: reply,
          at: new Date().toISOString(),
          modelId: res.modelId || undefined,
          latencyMs: res.latencyMs,
          offline: res.offline,
          visionUsed: res.visionUsed,
        },
      ]);
      chatHistoryRef.current = nextHistory;
      setChatMessages(nextHistory);
      setStreamingReply("");
      setUserCaption("");
      setModelCaption(reply);
      setActiveEmotion(detectEmotionFromText(reply));
      setCharacterState("idle");
    } catch (err) {
      const aborted = abortController.signal.aborted || (err instanceof Error && /abort/i.test(`${err.name} ${err.message}`));
      if (aborted && streamed.trim()) {
        const partial = streamed.trim();
        const nextHistory = persistChatHistory([
          ...chatHistoryRef.current,
          { role: "user", text, at: userAt },
          { role: "model", text: `${partial}\n\n[stopped]`, at: new Date().toISOString() },
        ]);
        chatHistoryRef.current = nextHistory;
        setChatMessages(nextHistory);
        setModelCaption(partial);
      } else if (!aborted) {
        setErrorText(err instanceof Error ? err.message : "Could not send message.");
      }
      setStreamingReply("");
      setUserCaption("");
      setCharacterState("idle");
    } finally {
      if (chatAbortRef.current === abortController) chatAbortRef.current = null;
      setIsSendingText(false);
    }
  };

  const handleSendText = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    await submitTypedMessage(textMessage);
  };

  // V2: keep the ref in sync so the wake-word callback calls this exact handler.
  connectHandlerRef.current = handleToggleConnection;

  // Maps theme colors to CSS ambient light spots
  const getAmbientStyles = () => {
    switch (themeColor) {
      case "violet":
        return "from-purple-950/40 via-violet-950/20 to-slate-950";
      case "crimson":
        return "from-red-950/40 via-orange-950/20 to-slate-950";
      case "emerald":
        return "from-emerald-950/40 via-teal-950/20 to-slate-950";
      case "celestial":
        return "from-sky-950/45 via-indigo-950/25 to-slate-950";
      case "gold":
        return "from-amber-950/30 via-yellow-950/15 to-slate-950";
      case "rose":
        return "from-rose-950/40 via-pink-950/20 to-slate-950";
      case "charcoal":
      default:
        return "from-slate-900/50 via-slate-950/30 to-slate-950";
    }
  };

  return (
    <div
      id="unknown-ai-holographic-desktop"
      className={`relative w-full h-screen overflow-hidden bg-[#020205] text-white ${getAmbientStyles()} theme-transition flex flex-col justify-between px-5 py-4 sm:px-8 sm:py-5 select-none`}
    >
      {showStudio && (
        <CharacterStudio
          initialCharacterId={activeCharacterId}
          initialActiveCharacterId={activeCharacterId}
          onClose={() => {
            setShowStudio(false);
            void reloadAppSettings();
          }}
          onActiveCharacterChange={(id) => setActiveCharacterId(id)}
        />
      )}

      {/* Ambient Background Gradients matching Frosted Glass theme */}
      <div className="absolute top-[-10%] left-[-10%] w-[500px] h-[500px] bg-purple-900/15 rounded-full blur-[120px] pointer-events-none" />
      <div className="absolute bottom-[-10%] right-[-10%] w-[600px] h-[600px] bg-cyan-900/15 rounded-full blur-[150px] pointer-events-none" />
      <div className="absolute top-[20%] right-[10%] w-[300px] h-[300px] bg-indigo-800/10 rounded-full blur-[100px] pointer-events-none" />

      {/* Decorative grid pattern background */}
      <div className="absolute inset-0 bg-[linear-gradient(rgba(255,255,255,0.012)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,0.012)_1px,transparent_1px)] bg-[size:32px_32px] pointer-events-none opacity-40" />

      {/* FULL VIEWPORT HOLOGRAPHIC STAGE: Unknown AI materializes across the entire screen */}
      <div className="absolute inset-0 z-0 pointer-events-auto select-none">
        <UnknownAiCoreVisualizer
          session={audioSession}
          state={state}
          themeColor={themeColor}
          activeEmotion={activeEmotion}
          characterState={characterState}
          reflectionStrength={settings.characterShine / 50}
          characterId={activeCharacterId}
          uiMode={uiMode}
          brainLabel={events.selection ? `${events.selection.brain}${events.selection.mode ? ` · ${events.selection.mode}` : ""}` : "auto"}
          onUiModeChange={handleModeChange}
        />
      </div>

      {/* HEADER SECTION */}
      <TopBar
        assistantName={assistantName}
        state={state}
        isOnline={isOnline}
        uiMode={uiMode}
        showGuide={showGuide}
        showChatDrawer={showChatDrawer}
        showMemoryDashboard={showMemoryDashboard}
        showSettings={showSettings}
        chatCount={chatMessages.length}
        isScreenSharing={isScreenSharing}
        isScreenSharingPaused={isScreenSharingPaused}
        screenVisionLiveState={screenVisionLiveState}
        eventsSelection={events.selection}
        onModeChange={handleModeChange}
        onToggleGuide={() => {
          setShowChatDrawer(false);
          setShowMemoryDashboard(false);
          setShowGuide((v) => !v);
        }}
        onToggleChat={() => {
          setShowSettings(false);
          setShowMemoryDashboard(false);
          setShowGuide(false);
          setShowChatDrawer((v) => !v);
        }}
        onToggleMemories={() => {
          setShowChatDrawer(false);
          setShowGuide(false);
          setShowSettings(false);
          setShowMemoryDashboard((v) => !v);
        }}
        onOpenStudio={() => setShowStudio(true)}
        onToggleScreenShare={isScreenSharing ? stopScreenSharing : startScreenSharing}
        onOpenAiKeys={() => openSettings("ai")}
        onToggleSettings={() => (showSettings ? setShowSettings(false) : openSettings("general"))}
      />

      {/* CORE AVATAR AND VISUALS */}
      <main className="relative z-10 flex-1 min-h-0 w-full max-w-4xl mx-auto flex flex-col items-center justify-end pb-2">

        {/* Cinematic dialogue layer overlay - Positioned cleanly beneath the holographic core */}
        <div id="cinematic-subtitles" className="w-full max-w-2xl flex flex-col items-center justify-center text-center px-4 relative z-25 pointer-events-none min-h-[2.75rem]">
          <AnimatePresence mode="wait">
            {(() => {
              const textType = modelCaption 
                ? "model" 
                : userCaption 
                  ? "user" 
                  : "status";

              const activeText = modelCaption 
                ? modelCaption 
                : userCaption 
                  ? userCaption 
                  : state === "listening" 
                    ? "I am listening. Speak freely..." 
                    : state === "connecting" 
                      ? "Materializing presence links..." 
                      : isOnline
                        ? "Connect memory core to awaken my voice, or type below."
                        : "Offline mode — local models & Windows speech ready, or type below.";

              return (
                <motion.div
                  key={textType}
                  initial={{ opacity: 0, y: 10, filter: "blur(6px)" }}
                  animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
                  exit={{ opacity: 0, y: -10, filter: "blur(6px)" }}
                  transition={{ duration: 0.4, ease: [0.16, 1, 0.3, 1] }}
                  className="flex flex-col items-center justify-center w-full"
                >
                  {textType === "model" && (
                    <h2 className="rounded-2xl bg-black/55 px-4 py-2 backdrop-blur-md text-base sm:text-xl font-light text-white leading-relaxed tracking-wide font-display max-w-2xl border border-white/5 shadow-lg">
                      {activeText}
                    </h2>
                  )}

                  {textType === "user" && (
                    <p className="text-cyan-300 font-mono text-xs sm:text-sm tracking-wider flex items-center justify-center gap-2 drop-shadow-[0_1px_10px_rgba(0,0,0,0.85)] font-medium">
                      <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 animate-pulse" />
                      <span>&ldquo;{activeText}&rdquo;</span>
                    </p>
                  )}

                  {textType === "status" && (
                    <span className="text-[11px] sm:text-xs uppercase tracking-[0.26em] font-medium text-white/60 font-sans drop-shadow-[0_1px_6px_rgba(0,0,0,0.9)]">
                      {activeText}
                    </span>
                  )}
                </motion.div>
              );
            })()}
          </AnimatePresence>
        </div>

        {/* Interactive suggestions prompt guide */}
        <AnimatePresence>
          {showGuide && (
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              className="mt-6 p-5 rounded-2xl border border-white/10 bg-slate-900/85 backdrop-blur-2xl max-w-md text-left w-full absolute z-40 shadow-2xl"
            >
              <div className="flex items-center justify-between mb-3 text-white">
                <div className="flex items-center gap-1.5 font-display text-sm font-bold tracking-wide">
                  <Compass size={16} className="text-indigo-400" />
                  <span>PLAYFUL CORE SUGGESTIONS</span>
                </div>
                <button 
                  onClick={() => setShowGuide(false)}
                  className="text-slate-400 hover:text-white transition"
                >
                  <X size={14} />
                </button>
              </div>
              <p className="text-xs text-slate-400 mb-4 font-mono leading-relaxed">
                {assistantName} controls your real Windows apps and default PC browser. Click any prompt or speak aloud:
              </p>
              <div className="space-y-2 text-xs font-serif italic text-indigo-300">
                <button
                  type="button"
                  onClick={() => {
                    setShowGuide(false);
                    setThemeColor("crimson");
                  }}
                  className="w-full text-left p-2.5 rounded-xl bg-white/5 border border-white/5 hover:bg-white/10 transition cursor-pointer font-sans normal-case text-slate-200"
                >
                  ⚡ &quot;{assistantName}, change atmosphere of your core to crimson&quot; <span className="text-[10px] font-mono text-indigo-400 block mt-0.5 font-medium">Shifts theme color background</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowGuide(false);
                    void submitTypedMessage("What is on my screen right now?");
                  }}
                  className="w-full text-left p-2.5 rounded-xl bg-white/5 border border-white/5 hover:bg-white/10 transition cursor-pointer font-sans normal-case text-slate-200"
                >
                  ⚡ &quot;What is on my screen right now?&quot; <span className="text-[10px] font-mono text-indigo-400 block mt-0.5 font-medium">Captures screen safely on demand</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowGuide(false);
                    void submitTypedMessage("Tell me a witty joke and explain what works offline");
                  }}
                  className="w-full text-left p-2.5 rounded-xl bg-white/5 border border-white/5 hover:bg-white/10 transition cursor-pointer font-sans normal-case text-slate-200"
                >
                  ⚡ &quot;Tell me a witty joke and explain what works offline&quot; <span className="text-[10px] font-mono text-indigo-400 block mt-0.5 font-medium">Runs via your active AI Brain</span>
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Global Error Banner */}
        <AnimatePresence>
          {errorText && (
            <motion.div
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 15 }}
              className="mt-6 flex items-start gap-3 p-4 rounded-2xl border border-rose-500/20 bg-rose-950/40 backdrop-blur-xl max-w-md w-full text-left"
            >
              <CircleAlert className="text-rose-400 shrink-0 mt-0.5" size={18} />
              <div>
                <h4 className="text-xs font-bold uppercase tracking-widest text-rose-300 font-mono">Core Error Protocol</h4>
                <p className="text-xs text-rose-200 mt-1 leading-relaxed">{errorText}</p>
                <button
                  onClick={() => setErrorText(null)}
                  className="mt-2 text-[10px] font-bold text-rose-400 underline font-mono uppercase"
                >
                  Dismiss Code
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

      </main>

      {/* FOOTER INTERFACE WITH WAVEFORM AND CONTROLS */}
      <VoiceDock
        assistantName={assistantName}
        state={state}
        textMessage={textMessage}
        isSendingText={isSendingText}
        errorText={errorText}
        onTextChange={setTextMessage}
        onSendText={handleSendText}
        onStopTextStream={handleStopTextStream}
        onToggleConnection={handleToggleConnection}
        onDismissError={() => setErrorText(null)}
      />

      {/* Dynamic Floating Glassmorphic Screen Sharing Control Hub */}
      <ScreenShareHub
        isScreenSharing={isScreenSharing}
        isScreenSharingPaused={isScreenSharingPaused}
        screenVisionMode={screenVisionMode}
        screenStream={screenStreamRef.current}
        onStop={stopScreenSharing}
        onPause={pauseScreenSharing}
        onResume={resumeScreenSharing}
        onSwitch={switchScreenShare}
        onToggleVisionMode={() => setScreenVisionMode(!screenVisionMode)}
      />

      {/* Interactive conversation transcript drawer */}
      <ChatDrawer
        assistantName={assistantName}
        isOpen={showChatDrawer}
        onClose={() => setShowChatDrawer(false)}
        messages={chatMessages}
        streamingReply={streamingReply}
        isStreaming={isSendingText}
        isOnline={isOnline}
        onClear={handleClearChatHistory}
        onQuickPrompt={(prompt) => void submitTypedMessage(prompt)}
      />

      {/* Recollections sliding core panel */}
      <MemoryDashboard
        isOpen={showMemoryDashboard}
        onClose={() => setShowMemoryDashboard(false)}
        memories={memories}
        onAddMemory={handleAddManualMemory}
        onDeleteMemory={handleDeleteMemory}
        themeColor={themeColor}
      />

      {/* What Unknown AI is doing on the PC, plus approval requests (always shown). */}
      <TaskHud
        events={events}
        showHud={appSettings?.autonomy.showTaskHud ?? true}
        emergencyShortcut={appSettings?.autonomy.emergencyShortcut}
      />

      {/* V2: Settings sliding core panel */}
      <SettingsPanel
        isOpen={showSettings}
        onClose={() => setShowSettings(false)}
        settings={settings}
        onChange={handleSettingsChange}
        appSettings={appSettings}
        onAppSettingsChange={handleAppSettingsChange}
        initialSection={settingsSection}
        onOpenStudio={() => {
          setShowSettings(false);
          setShowStudio(true);
        }}
        onRestartOnboarding={() => {
          setShowSettings(false);
          setShowOnboarding(true);
        }}
        themeColor={themeColor}
      />

      <AnimatePresence>
        {showOnboarding && appSettings && (
          <Onboarding
            appSettings={appSettings}
            onAppSettingsChange={handleAppSettingsChange}
            settings={settings}
            onChange={handleSettingsChange}
            onActiveCharacterChange={(id) => setActiveCharacterId(id)}
            onFinish={() => setShowOnboarding(false)}
          />
        )}
      </AnimatePresence>
    </div>
  );
}
