import type { FormEvent } from "react";
import { Mic, Power, Send, Square, Volume2, X } from "lucide-react";
import type { LiveState } from "../lib/audio";

interface VoiceDockProps {
  assistantName?: string;
  state: LiveState;
  textMessage: string;
  isSendingText: boolean;
  errorText: string | null;
  onTextChange: (value: string) => void;
  onSendText: (event: FormEvent<HTMLFormElement>) => void;
  onStopTextStream: () => void;
  onToggleConnection: () => void;
  onDismissError: () => void;
}

/** Bottom interaction dock: typed chat input, live speech waveform, and primary connection orb. */
export function VoiceDock({
  assistantName = "Unknown AI",
  state,
  textMessage,
  isSendingText,
  errorText,
  onTextChange,
  onSendText,
  onStopTextStream,
  onToggleConnection,
  onDismissError,
}: VoiceDockProps) {
  return (
    <footer className="relative z-10 w-full max-w-lg mx-auto flex flex-col items-center gap-2.5 pt-1">
      <form
        onSubmit={onSendText}
        className="flex w-full max-w-lg items-center gap-2 rounded-2xl border border-white/10 bg-black/55 p-1.5 shadow-lg backdrop-blur-xl"
      >
        <input
          value={textMessage}
          onChange={(event) => onTextChange(event.target.value)}
          aria-label={`Message ${assistantName}`}
          placeholder={`Type a message to ${assistantName}...`}
          className="min-w-0 flex-1 bg-transparent px-3 py-1.5 text-sm text-white outline-none placeholder:text-white/40"
        />
        {isSendingText ? (
          <button
            type="button"
            onClick={onStopTextStream}
            aria-label="Stop response"
            title="Stop generating"
            className="flex h-9 w-9 items-center justify-center rounded-xl bg-rose-500/20 text-rose-200 ring-1 ring-rose-400/35 transition hover:bg-rose-500/30 cursor-pointer"
          >
            <Square size={14} />
          </button>
        ) : (
          <button
            type="submit"
            aria-label="Send message"
            disabled={!textMessage.trim() || state === "connecting"}
            className="flex h-9 w-9 items-center justify-center rounded-xl bg-cyan-500/15 text-cyan-200 ring-1 ring-cyan-400/30 transition hover:bg-cyan-500/25 disabled:cursor-not-allowed disabled:opacity-35 cursor-pointer"
          >
            <Send size={15} />
          </button>
        )}
      </form>

      {/* Dynamic Minimalist Waveform Visualizer */}
      <div className="flex items-center justify-center gap-1 h-4 w-36">
        {[12, 28, 16, 32, 20, 8].map((baseHeight, idx) => {
          const restingFactor = idx % 2 === 0 ? 0.25 : 0.12;
          const active = state === "speaking" || state === "listening";
          const calculatedHeight = Math.max(3, baseHeight * (active ? 0.5 : restingFactor));
          const animClass =
            state === "speaking"
              ? "bg-purple-400 animate-waveform-speaking"
              : state === "listening"
                ? "bg-cyan-400 animate-waveform-listening"
                : "bg-white/15";

          return (
            <div
              key={idx}
              className={`w-0.5 rounded-full transition-all duration-300 ${animClass}`}
              style={{
                height: `${calculatedHeight}px`,
                animationDelay: active ? `${idx * 95}ms` : undefined,
              }}
            />
          );
        })}
      </div>

      {/* Primary Connector Core Node */}
      <div className="flex items-center justify-center relative mb-1">
        <button
          onClick={onToggleConnection}
          className={`w-14 h-14 sm:w-16 sm:h-16 rounded-full flex items-center justify-center transition-all duration-500 cursor-pointer ${
            state === "disconnected"
              ? "bg-white/10 hover:bg-white/15 border border-white/15 text-white shadow-[0_0_20px_rgba(255,255,255,0.02)] hover:scale-105 active:scale-95"
              : state === "listening"
                ? "bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-400/80 text-cyan-200 shadow-[0_0_35px_rgba(34,211,238,0.3)] animate-pulse scale-105"
                : state === "speaking"
                  ? "bg-purple-500/90 hover:bg-purple-600 border border-purple-400/95 text-white shadow-[0_0_35px_rgba(168,85,247,0.4)] scale-105"
                  : "bg-amber-600 border border-amber-300 text-white animate-spin"
          }`}
          title={state === "disconnected" ? `Awake ${assistantName}` : "Sleep core"}
        >
          {state === "disconnected" ? (
            <Power className="opacity-80" size={20} />
          ) : state === "connecting" ? (
            <div className="w-5 h-5 border-2 border-white border-t-transparent rounded-full animate-spin" />
          ) : state === "listening" ? (
            <Mic size={20} className="text-cyan-200" />
          ) : (
            <Volume2 size={20} className="text-white" />
          )}
        </button>

        {errorText && (
          <button
            onClick={onDismissError}
            className="absolute right-[-60px] p-2 rounded-full hover:bg-white/5 text-slate-400 hover:text-white transition duration-150 cursor-pointer"
            title="Dismiss Error"
          >
            <X size={16} />
          </button>
        )}
      </div>
    </footer>
  );
}
