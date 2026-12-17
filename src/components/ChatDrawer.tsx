/**
 * Slide-over conversation transcript drawer for Unknown AI.
 *
 * Displays persisted typed conversation turns (`unknown-ai.chatHistory.v1`),
 * live streamed tokens while Unknown AI is answering, per-turn model/offline/vision
 * metadata, and one-click Copy, Export (.md), and Clear actions.
 */
import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  Check,
  Copy,
  Download,
  Eye,
  MessageSquare,
  Sparkles,
  Trash2,
  WifiOff,
  X,
} from "lucide-react";
import {
  CHAT_HISTORY_STORAGE_KEY,
  MAX_STORED_CHAT_ENTRIES,
  formatChatTranscriptMarkdown,
  loadStoredChatHistory,
  persistChatHistory,
  type ChatEntry,
} from "../lib/chatHistory";

export {
  CHAT_HISTORY_STORAGE_KEY,
  MAX_STORED_CHAT_ENTRIES,
  formatChatTranscriptMarkdown,
  loadStoredChatHistory,
  persistChatHistory,
  type ChatEntry,
};

interface ChatDrawerProps {
  assistantName?: string;
  isOpen: boolean;
  onClose: () => void;
  messages: ChatEntry[];
  streamingReply: string;
  isStreaming: boolean;
  isOnline: boolean;
  onClear: () => void;
  onQuickPrompt: (prompt: string) => void;
}

const QUICK_PROMPTS = [
  "What is on my screen right now?",
  "Summarize what we can do without internet",
  "Open Notepad and write a quick checklist",
];

export function ChatDrawer({
  assistantName = "Unknown AI",
  isOpen,
  onClose,
  messages,
  streamingReply,
  isStreaming,
  isOnline,
  onClear,
  onQuickPrompt,
}: ChatDrawerProps) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [isOpen, messages.length, streamingReply]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onClose]);

  const copyText = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((curr) => (curr === key ? null : curr)), 1600);
    } catch {
      /* ignore clipboard permission failures */
    }
  };

  const exportTranscript = () => {
    if (messages.length === 0) return;
    const md = formatChatTranscriptMarkdown(messages, assistantName);
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    const fileSlug = assistantName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "unknown-ai";
    link.download = `${fileSlug}-chat-${new Date().toISOString().slice(0, 10)}.md`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
            className="absolute inset-0 bg-black/60 z-40 backdrop-blur-sm"
          />

          <motion.div
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ type: "spring", damping: 25, stiffness: 200 }}
            role="dialog"
            aria-label="Conversation transcript"
            className="absolute inset-y-0 right-0 w-full max-w-lg bg-[#020206]/95 border-l border-white/15 backdrop-blur-2xl z-50 flex flex-col shadow-[0_0_50px_rgba(0,0,0,0.8)]"
          >
            <div className="p-5 border-b border-white/10 flex items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="p-2.5 rounded-xl border border-cyan-500/30 bg-cyan-500/15 text-cyan-300 shrink-0">
                  <MessageSquare size={18} />
                </div>
                <div className="min-w-0">
                  <h2 className="text-sm font-semibold tracking-wider uppercase text-white flex items-center gap-2">
                    <span>Conversation Log</span>
                    <span className="rounded-full bg-white/10 px-2 py-0.5 text-[10px] font-mono text-slate-300">
                      {messages.length}
                    </span>
                  </h2>
                  <p className="text-[11px] font-mono text-slate-400 flex items-center gap-1.5 mt-0.5 truncate">
                    {!isOnline ? (
                      <>
                        <WifiOff size={11} className="text-amber-300 shrink-0" />
                        <span className="text-amber-200">Offline mode — saved locally on this PC</span>
                      </>
                    ) : (
                      <span>Saved locally on this PC</span>
                    )}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={exportTranscript}
                  disabled={messages.length === 0}
                  title="Export conversation as Markdown"
                  aria-label="Export conversation"
                  className="p-2 rounded-lg border border-white/10 bg-white/5 text-slate-300 hover:bg-white/10 hover:text-white disabled:opacity-35 disabled:cursor-not-allowed transition cursor-pointer"
                >
                  <Download size={14} />
                </button>
                <button
                  type="button"
                  onClick={onClear}
                  disabled={messages.length === 0 || isStreaming}
                  title="Clear saved conversation history"
                  aria-label="Clear conversation"
                  className="p-2 rounded-lg border border-rose-500/20 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20 disabled:opacity-35 disabled:cursor-not-allowed transition cursor-pointer"
                >
                  <Trash2 size={14} />
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  title="Close conversation log"
                  aria-label="Close conversation log"
                  className="p-2 rounded-lg border border-white/10 bg-white/5 text-slate-300 hover:bg-white/10 hover:text-white transition cursor-pointer"
                >
                  <X size={14} />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-3 select-text">
              {messages.length === 0 && !isStreaming && (
                <div className="h-full flex flex-col items-center justify-center text-center px-4 py-8">
                  <Sparkles size={24} className="text-cyan-400/70 mb-3" />
                  <p className="text-sm text-slate-200 font-medium">No typed messages in this session yet</p>
                  <p className="text-xs text-slate-400 mt-1 max-w-xs leading-relaxed">
                    Type below anytime — {assistantName} keeps up to {MAX_STORED_CHAT_ENTRIES} turns locally so you can read, copy, or export replies later.
                  </p>
                  <div className="mt-5 w-full space-y-2">
                    {QUICK_PROMPTS.map((prompt) => (
                      <button
                        key={prompt}
                        type="button"
                        onClick={() => {
                          onClose();
                          onQuickPrompt(prompt);
                        }}
                        className="w-full text-left rounded-xl border border-white/10 bg-white/[0.04] hover:bg-cyan-500/10 hover:border-cyan-400/30 px-3.5 py-2.5 text-xs text-slate-200 transition cursor-pointer"
                      >
                        &ldquo;{prompt}&rdquo;
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {messages.map((entry, idx) => {
                const key = `${idx}-${entry.at || entry.role}`;
                const isUser = entry.role === "user";
                return (
                  <div
                    key={key}
                    className={`rounded-2xl border p-3.5 text-sm leading-relaxed ${
                      isUser
                        ? "ml-8 border-cyan-400/20 bg-cyan-500/10 text-cyan-50"
                        : "mr-4 border-white/10 bg-white/[0.04] text-slate-100"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1.5 text-[10px] font-mono uppercase tracking-wider">
                      <span className={isUser ? "text-cyan-300" : "text-purple-300"}>
                        {isUser ? "You" : assistantName}
                      </span>
                      <div className="flex items-center gap-2 text-slate-400">
                        {entry.visionUsed && (
                          <span className="inline-flex items-center gap-1 text-cyan-300" title="Used screen capture">
                            <Eye size={10} /> Screen
                          </span>
                        )}
                        {entry.offline && (
                          <span className="text-amber-300">Offline</span>
                        )}
                        {entry.modelId && <span className="max-w-[9rem] truncate">{entry.modelId}</span>}
                        {typeof entry.latencyMs === "number" && entry.latencyMs > 0 && (
                          <span>{entry.latencyMs}ms</span>
                        )}
                        <button
                          type="button"
                          onClick={() => void copyText(entry.text, key)}
                          title="Copy message"
                          aria-label="Copy message"
                          className="p-1 rounded hover:bg-white/10 text-slate-400 hover:text-white transition cursor-pointer"
                        >
                          {copiedKey === key ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />}
                        </button>
                      </div>
                    </div>
                    <p className="whitespace-pre-wrap break-words text-[13px] leading-relaxed">{entry.text}</p>
                  </div>
                );
              })}

              {isStreaming && (
                <div className="mr-4 rounded-2xl border border-purple-400/25 bg-purple-500/10 p-3.5 text-sm text-slate-100">
                  <div className="flex items-center justify-between gap-2 mb-1.5 text-[10px] font-mono uppercase tracking-wider text-purple-300">
                    <span>{assistantName} · Streaming…</span>
                    <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 animate-pulse" />
                  </div>
                  <p className="whitespace-pre-wrap break-words text-[13px] leading-relaxed">
                    {streamingReply || "Thinking…"}
                  </p>
                </div>
              )}

              <div ref={bottomRef} />
            </div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}
