import { Brain, Compass, MessageSquare, Monitor, Settings as SettingsIcon, Sparkles, WifiOff } from "lucide-react";
import type { LiveState } from "../lib/audio";
import type { AppEventsState } from "../lib/useAppEvents";
import { ModelChip } from "./ModelSelector";

interface TopBarProps {
  assistantName?: string;
  state: LiveState;
  isOnline: boolean;
  uiMode: "jarvis" | "character";
  showGuide: boolean;
  showChatDrawer: boolean;
  showMemoryDashboard: boolean;
  showSettings: boolean;
  chatCount: number;
  isScreenSharing: boolean;
  isScreenSharingPaused: boolean;
  screenVisionLiveState: "idle" | "capturing" | "ready" | "error";
  eventsSelection: AppEventsState["selection"];
  onModeChange: (mode: "jarvis" | "character") => void;
  onToggleGuide: () => void;
  onToggleChat: () => void;
  onToggleMemories: () => void;
  onOpenStudio: () => void;
  onToggleScreenShare: () => void;
  onOpenAiKeys: () => void;
  onToggleSettings: () => void;
}

/** Top HUD bar containing brand indicator, view mode switch, and quick drawer controls. */
export function TopBar({
  assistantName = "Unknown AI",
  state,
  isOnline,
  uiMode,
  showGuide,
  showChatDrawer,
  showMemoryDashboard,
  showSettings,
  chatCount,
  isScreenSharing,
  isScreenSharingPaused,
  screenVisionLiveState,
  eventsSelection,
  onModeChange,
  onToggleGuide,
  onToggleChat,
  onToggleMemories,
  onOpenStudio,
  onToggleScreenShare,
  onOpenAiKeys,
  onToggleSettings,
}: TopBarProps) {
  return (
    <header className="relative z-30 flex items-center justify-between gap-3 w-full max-w-7xl mx-auto select-none">
      <div className="flex items-center gap-2 shrink-0">
        <span className="text-sm font-semibold tracking-[0.4em] text-white/80 uppercase font-sans">
          {assistantName}
        </span>
        <div
          className={`w-1.5 h-1.5 rounded-full ${
            state === "listening" || state === "speaking" ? "bg-cyan-400" : "bg-amber-400/40"
          }`}
        />
        {!isOnline && (
          <span
            className="flex items-center gap-1 rounded-full border border-amber-400/35 bg-amber-500/15 px-2 py-0.5 text-[10px] font-mono uppercase tracking-wider text-amber-200"
            title="Offline mode — local Ollama models and offline Windows speech still work"
          >
            <WifiOff size={10} />
            <span className="hidden md:inline">OFFLINE</span>
          </span>
        )}
      </div>

      {/* View Mode Switcher: Unknown AI Core vs 3D Character */}
      <div className="flex items-center p-0.5 rounded-full border border-cyan-500/25 bg-black/60 backdrop-blur-md text-[10px] font-mono tracking-wider shadow-lg shrink-0">
        <button
          type="button"
          onClick={() => onModeChange("jarvis")}
          className={`flex items-center gap-1.5 px-3 py-1 rounded-full transition-all duration-200 cursor-pointer ${
            uiMode === "jarvis"
              ? "bg-cyan-500/25 text-cyan-200 border border-cyan-400/40 shadow-[0_0_10px_rgba(56,189,248,0.3)]"
              : "text-slate-400 hover:text-white"
          }`}
        >
          <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 animate-pulse" />
          <span>{assistantName.toUpperCase()} CORE</span>
        </button>
        <button
          type="button"
          onClick={() => onModeChange("character")}
          className={`flex items-center gap-1.5 px-3 py-1 rounded-full transition-all duration-200 cursor-pointer ${
            uiMode === "character"
              ? "bg-purple-500/25 text-purple-200 border border-purple-400/40 shadow-[0_0_10px_rgba(192,132,252,0.3)]"
              : "text-slate-400 hover:text-white"
          }`}
        >
          <span>3D CHARACTER</span>
        </button>
      </div>

      <div className="flex items-center gap-4 shrink-0">
        <button
          type="button"
          onClick={onToggleGuide}
          className={`flex items-center gap-1 transition text-xs font-mono tracking-widest cursor-pointer ${
            showGuide ? "text-cyan-400 opacity-100 font-semibold" : "opacity-70 hover:opacity-100 text-white"
          }`}
          title="Sway Themes and Info"
        >
          <Compass size={14} />
          <span className="hidden lg:inline">TOPICS</span>
        </button>

        <button
          type="button"
          onClick={onToggleChat}
          className={`flex items-center gap-1 transition text-xs font-mono tracking-widest cursor-pointer ${
            showChatDrawer ? "text-cyan-400 opacity-100 font-semibold" : "opacity-70 hover:opacity-100 text-white"
          }`}
          title="Conversation Log & Export"
        >
          <MessageSquare size={14} />
          <span className="hidden lg:inline">CHAT</span>
          {chatCount > 0 && (
            <span className="rounded-full bg-white/10 px-1.5 text-[9px] text-cyan-300">
              {chatCount}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={onToggleMemories}
          className={`flex items-center gap-1 transition text-xs font-mono tracking-widest cursor-pointer ${
            showMemoryDashboard ? "text-cyan-400 opacity-100 font-semibold" : "opacity-70 hover:opacity-100 text-white"
          }`}
          title="Recollections Database"
        >
          <Brain size={14} />
          <span className="hidden lg:inline">RECALLS</span>
        </button>

        <button
          onClick={onOpenStudio}
          className="flex items-center gap-1 opacity-70 hover:opacity-100 text-white transition text-xs font-mono tracking-widest cursor-pointer"
          title="Character Studio: change character, pose, physics"
        >
          <Sparkles size={14} />
          <span className="hidden lg:inline">CHARACTER</span>
        </button>

        <button
          onClick={onToggleScreenShare}
          className={`flex items-center gap-1.5 transition text-xs font-mono tracking-widest cursor-pointer ${
            isScreenSharing ? "text-cyan-400 opacity-100 font-semibold" : "opacity-70 hover:opacity-100 text-white"
          }`}
          title={`Share Screen with ${assistantName}`}
        >
          <Monitor size={14} className={isScreenSharing && !isScreenSharingPaused ? "animate-pulse text-cyan-400" : ""} />
          <span>{isScreenSharing ? "SHARING" : "SHARE SCREEN"}</span>
          {screenVisionLiveState === "capturing" && (
            <span className="ml-1 inline-block w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" title="Unknown AI is looking at your screen" />
          )}
          {screenVisionLiveState === "ready" && (
            <span className="ml-1 inline-block w-1.5 h-1.5 rounded-full bg-cyan-400" title="Unknown AI just saw your screen" />
          )}
          {screenVisionLiveState === "error" && (
            <span className="ml-1 inline-block w-1.5 h-1.5 rounded-full bg-rose-400" title="Could not see your screen" />
          )}
        </button>

        <ModelChip selection={eventsSelection} onOpenKeys={onOpenAiKeys} />

        <button
          onClick={onToggleSettings}
          className={`flex items-center gap-1.5 transition text-xs font-mono tracking-widest cursor-pointer ${
            showSettings ? "text-cyan-400 opacity-100 font-semibold" : "opacity-70 hover:opacity-100 text-white"
          }`}
          title="Unknown AI Configuration"
        >
          <SettingsIcon size={14} className={showSettings ? "animate-spin [animation-duration:6s]" : ""} />
          <span>SETTINGS</span>
        </button>
      </div>
    </header>
  );
}
