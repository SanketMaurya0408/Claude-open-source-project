/**
 * Settings — one place for everything Unknown AI can be configured to do.
 *
 * Two stores back this page:
 *  - local renderer settings (src/lib/settingsStore.ts): wake word, mic,
 *    startup, animations, character shine;
 *  - server settings (/api/app-settings, settings/appSettings.ts) plus the
 *    permission policy (/api/permissions), which the agent enforces.
 * Only settings that the app actually honours are shown here.
 */
import { useEffect, useState } from "react";
import { motion, AnimatePresence } from "motion/react";
import {
  Settings, X, Power, Mic, Cpu, Info, Check, AlertTriangle, Sparkles, Loader2, Brain, ShieldCheck,
  Bell, Eye, MonitorSmartphone, Lock, Wrench, Flame, Database, Volume2,
} from "lucide-react";
import type { UnknownAiSettings } from "../lib/settingsStore";
import { api, type AppSettings, type AppSettingsPatch } from "../lib/appApi";
import { DEFAULT_ASSISTANT_NAME } from "../../shared/assistantIdentity";
import {
  FEMALE_GEMINI_VOICES,
  GEMINI_VOICES,
  MALE_GEMINI_VOICES,
  VOICE_PITCH_OPTIONS,
  VOICE_STYLE_OPTIONS,
} from "../../shared/voiceCatalog";
import { MemorySection } from "./settings/MemorySection";
import { Choice, Group, Note, Row, SliderRow, ToggleRow } from "./settings/SettingsUi";
import { AiSection } from "./settings/AiSection";
import { AgentSection, PermissionRows, PrivacySection, SystemSection, usePermissions } from "./settings/AgentPermissionsSection";
import { IdentityGroup } from "./settings/IdentityGroup";
import { PersonalitySection } from "./settings/PersonalitySection";

export { usePermissions, PermissionRows };

export type SettingsSection = "general" | "ai" | "voice" | "personality" | "memory" | "agent" | "privacy" | "presence" | "character" | "system" | "about";

interface SettingsPanelProps {
  isOpen: boolean;
  onClose: () => void;
  /** Local renderer settings (owned by App so wake-word state stays in sync). */
  settings: UnknownAiSettings;
  onChange: (patch: Partial<UnknownAiSettings>) => void;
  /** Server-side settings (owned by App; null while loading). */
  appSettings: AppSettings | null;
  onAppSettingsChange: (patch: AppSettingsPatch) => void;
  initialSection?: SettingsSection;
  onOpenStudio: () => void;
  onRestartOnboarding: () => void;
  themeColor: string;
}

const SECTIONS: { id: SettingsSection; label: string; icon: typeof Power }[] = [
  { id: "general", label: "General", icon: Power },
  { id: "ai", label: "AI models & keys", icon: Brain },
  { id: "voice", label: "Voice", icon: Mic },
  { id: "personality", label: "Personality & Tone", icon: Flame },
  { id: "memory", label: "Memory & Intelligence", icon: Database },
  { id: "agent", label: "PC control & safety", icon: ShieldCheck },
  { id: "privacy", label: "Privacy", icon: Lock },
  { id: "presence", label: "Presence", icon: Bell },
  { id: "character", label: "Character & companion", icon: Sparkles },
  { id: "system", label: "System", icon: Cpu },
  { id: "about", label: "About", icon: Info },
];

// ---- panel ----------------------------------------------------------------------------------

export function SettingsPanel({ isOpen, onClose, settings, onChange, appSettings, onAppSettingsChange, initialSection = "general", onOpenStudio, onRestartOnboarding, themeColor }: SettingsPanelProps) {
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [voiceGenderFilter, setVoiceGenderFilter] = useState<"all" | "female" | "male">("all");
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [localVoices, setLocalVoices] = useState<string[]>([]);
  const [localVoicesSupported, setLocalVoicesSupported] = useState(true);
  const [testingVoice, setTestingVoice] = useState(false);
  const [voiceTestStatus, setVoiceTestStatus] = useState<string | null>(null);
  const [testingStt, setTestingStt] = useState(false);
  const [testingMic, setTestingMic] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [sttTestStatus, setSttTestStatus] = useState<string | null>(null);
  const [sttStatus, setSttStatus] = useState<{
    activeEngine: "whisper_cli" | "windows_sapi" | "none";
    whisperCliPath: string;
    whisperModelPath: string;
    whisperCliExists: boolean;
    whisperModelExists: boolean;
  } | null>(null);

  useEffect(() => {
    if (isOpen) setSection(initialSection);
  }, [isOpen, initialSection]);

  useEffect(() => {
    if (!isOpen || section !== "voice") return;
    if (navigator.mediaDevices?.enumerateDevices) {
      void navigator.mediaDevices.enumerateDevices().then((d) => setMics(d.filter((x) => x.kind === "audioinput"))).catch(() => undefined);
    }
    void api.localVoices().then((d) => {
      setLocalVoicesSupported(d.supported);
      setLocalVoices(d.voices || []);
    }).catch(() => undefined);
    void api.localSttStatus().then((d) => setSttStatus(d)).catch(() => undefined);
  }, [isOpen, section, appSettings?.voice.whisperCliPath, appSettings?.voice.whisperModelPath]);

  const previewLocalVoice = async () => {
    if (testingVoice || !app) return;
    setTestingVoice(true);
    setVoiceTestStatus(null);
    try {
      const res = await api.testLocalVoice({
        voiceName: app.voice.localVoiceName || "",
        rate: app.voice.localRate ?? 0,
      });
      if (!res.audioBase64) {
        setVoiceTestStatus(localVoicesSupported ? "No voice installed" : "Windows SAPI only");
        return;
      }
      const bin = atob(res.audioBase64);
      const buf = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
      const pcm = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 2));
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (AudioCtx && pcm.length > 0) {
        const ctx = new AudioCtx({ sampleRate: res.sampleRate || 24000 });
        const audioBuf = ctx.createBuffer(1, pcm.length, res.sampleRate || 24000);
        const ch = audioBuf.getChannelData(0);
        for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
        const src = ctx.createBufferSource();
        src.buffer = audioBuf;
        src.connect(ctx.destination);
        src.onended = () => { void ctx.close().catch(() => {}); };
        src.start();
      }
      setVoiceTestStatus(`Played (${Math.round((pcm.length / (res.sampleRate || 24000)) * 10) / 10}s)`);
    } catch (err) {
      setVoiceTestStatus(err instanceof Error ? err.message : "Preview failed");
    } finally {
      setTestingVoice(false);
    }
  };

  const runSttLoopbackTest = async () => {
    if (testingStt || testingMic) return;
    setTestingStt(true);
    setSttTestStatus("Running offline STT loopback…");
    try {
      const res = await api.testLocalStt({ loopbackText: "Open calculator please" });
      if (!res.ok) {
        setSttTestStatus("No offline STT engine available");
        return;
      }
      setSttTestStatus(
        res.transcript
          ? `${res.engine}: "${res.transcript}" (${res.latencyMs}ms)`
          : `${res.engine}: completed with empty transcript (${res.latencyMs}ms)`,
      );
    } catch (err) {
      setSttTestStatus(err instanceof Error ? err.message : "STT loopback test failed");
    } finally {
      setTestingStt(false);
    }
  };

  const runMicDiagnostic = async () => {
    if (testingMic || testingStt) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      setSttTestStatus("Microphone capture is unavailable in this browser");
      return;
    }
    setTestingMic(true);
    setMicLevel(0);
    setSttTestStatus("Listening for 2.5s — speak naturally…");

    let stream: MediaStream | null = null;
    let audioCtx: AudioContext | null = null;
    try {
      const baseConstraints: MediaTrackConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      };
      const selected = settings.micDeviceId?.trim();
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: selected ? { ...baseConstraints, deviceId: { exact: selected } } : baseConstraints,
        });
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({ audio: baseConstraints });
      }

      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx) throw new Error("Web Audio API unavailable");
      audioCtx = new AudioCtx({ sampleRate: 16000 });
      if (audioCtx.state === "suspended") await audioCtx.resume().catch(() => {});

      const src = audioCtx.createMediaStreamSource(stream);
      const proc = audioCtx.createScriptProcessor(1024, 1, 1);
      const frames: Float32Array[] = [];
      let peakRms = 0;

      proc.onaudioprocess = (evt) => {
        const input = evt.inputBuffer.getChannelData(0);
        const copy = new Float32Array(input.length);
        copy.set(input);
        frames.push(copy);
        let sumSq = 0;
        for (let i = 0; i < copy.length; i++) sumSq += copy[i] * copy[i];
        const rms = Math.sqrt(sumSq / Math.max(1, copy.length));
        if (rms > peakRms) peakRms = rms;
        setMicLevel(Math.min(100, Math.round(rms * 400)));
      };

      src.connect(proc);
      proc.connect(audioCtx.destination);
      await new Promise((resolve) => setTimeout(resolve, 2500));
      proc.disconnect();
      src.disconnect();

      const totalSamples = frames.reduce((acc, chunk) => acc + chunk.length, 0);
      const pcm = new Int16Array(totalSamples);
      let offset = 0;
      for (const chunk of frames) {
        for (let i = 0; i < chunk.length; i++, offset++) {
          const clamped = Math.max(-1, Math.min(1, chunk[i]));
          pcm[offset] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
        }
      }

      const bytes = new Uint8Array(pcm.buffer);
      let bin = "";
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      const res = await api.testLocalStt({
        audioBase64: btoa(bin),
        sampleRate: audioCtx.sampleRate || 16000,
      });
      if (peakRms < 0.005) {
        setSttTestStatus(`Mic silent (peak ${Math.round(peakRms * 1000) / 1000}) — check input level or mute switch`);
      } else {
        setSttTestStatus(
          res.transcript
            ? `${res.engine} (peak ${Math.round(peakRms * 1000) / 1000}): "${res.transcript}"`
            : `${res.engine} (peak ${Math.round(peakRms * 1000) / 1000}): captured audio, no words recognized`,
        );
      }
    } catch (err) {
      setSttTestStatus(err instanceof Error ? err.message : "Microphone check failed");
    } finally {
      if (stream) stream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
      if (audioCtx) void audioCtx.close().catch(() => {});
      setMicLevel(0);
      setTestingMic(false);
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    const escape = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [isOpen, onClose]);

  const app = appSettings;
  const patch = onAppSettingsChange;
  const assistantName = app?.identity?.assistantName || DEFAULT_ASSISTANT_NAME;
  const accent = themeColor === "crimson" || themeColor === "rose" ? "text-rose-300" : themeColor === "emerald" ? "text-emerald-300" : themeColor === "gold" ? "text-amber-300" : "text-cyan-300";
  const needsApp = section !== "general" && section !== "about" && section !== "ai" && section !== "privacy";

  return (
    <AnimatePresence>
      {isOpen && (
        <>
          <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={onClose} className="absolute inset-0 z-40 bg-black/60 backdrop-blur-sm" />
          <motion.div
            initial={{ x: "100%" }} animate={{ x: 0 }} exit={{ x: "100%" }}
            transition={{ type: "spring", damping: 25, stiffness: 200 }}
            role="dialog" aria-modal="true" aria-label="Settings"
            className="absolute inset-y-0 right-0 z-50 flex w-full max-w-3xl flex-col border-l border-white/15 bg-[#020206]/95 shadow-[0_0_50px_rgba(0,0,0,0.8)] backdrop-blur-2xl"
          >
            <div className="flex items-center justify-between border-b border-white/10 px-6 py-4">
              <div className="flex items-center gap-3">
                <Settings size={18} className={accent} />
                <div>
                  <h3 className="font-display text-lg font-medium tracking-tight text-white">Settings</h3>
                  <p className="text-[11px] text-slate-500">Changes save automatically</p>
                </div>
              </div>
              <button type="button" onClick={onClose} aria-label="Close settings" className="rounded-xl border border-white/5 bg-white/5 p-2 text-slate-400 hover:bg-white/10 hover:text-white cursor-pointer">
                <X size={18} />
              </button>
            </div>

            <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
              <nav aria-label="Settings sections" className="flex shrink-0 gap-1 overflow-x-auto border-b border-white/5 p-3 sm:w-52 sm:flex-col sm:overflow-visible sm:border-b-0 sm:border-r">
                {SECTIONS.map(({ id, label, icon: Icon }) => (
                  <button key={id} type="button" onClick={() => setSection(id)} aria-current={section === id ? "page" : undefined}
                    className={`flex shrink-0 items-center gap-2 rounded-lg px-3 py-2 text-left text-xs transition cursor-pointer ${section === id ? "bg-white/10 text-white" : "text-slate-400 hover:bg-white/5 hover:text-slate-200"}`}>
                    <Icon size={14} className={section === id ? accent : ""} />
                    <span className="whitespace-nowrap">{label}</span>
                  </button>
                ))}
              </nav>

              <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-6">
                {needsApp && !app && <Loader2 size={16} className="animate-spin text-slate-400" />}

                {section === "general" && (
                  <div className="space-y-5">
                    {app && <IdentityGroup app={app} patch={patch} onLocalChange={onChange} />}
                    <Group title="Startup & appearance">
                      <ToggleRow label="Launch at Windows startup" description={`Start ${assistantName} quietly when you log in.`} checked={settings.autoStart}
                        onChange={(v) => {
                          onChange({ autoStart: v });
                          void fetch("/api/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ autoStart: v }) }).catch(() => {});
                        }} />
                      <ToggleRow label="Animations" description="Motion and transitions in the interface." checked={settings.animations} onChange={(v) => onChange({ animations: v })} />
                    </Group>
                    {app && (
                      <Group title={`How chatty ${assistantName} is`}>
                        <Row label="Talks on its own" description="Quiet: only answers. Lively: comments and checks in more often.">
                          <Choice label="Proactivity" value={app.behavior.proactivity} options={[["quiet", "Quiet"], ["balanced", "Balanced"], ["lively", "Lively"]]} onChange={(v) => patch({ behavior: { proactivity: v } })} />
                        </Row>
                        <ToggleRow label="Do not disturb" description="No spoken interruptions until you turn this off. Alarms still ring." checked={app.behavior.dndManual} onChange={(v) => patch({ behavior: { dndManual: v } })} />
                      </Group>
                    )}
                  </div>
                )}

                {section === "ai" && <AiSection />}

                {section === "voice" && (
                  <div className="space-y-5">
                    {app && (
                      <Group
                        title={`${assistantName}'s Google voice`}
                        hint="All 30 official Google Gemini Studio voices (14 female, 16 male). Voice & style apply on the next live connection; pitch tuning works immediately."
                      >
                        <Row label="Voice catalog filter" description="Browse all Google voices or narrow by female / male.">
                          <Choice
                            label="Voice gender filter"
                            value={voiceGenderFilter}
                            options={[
                              ["all", `All (${GEMINI_VOICES.length})`],
                              ["female", `Female (${FEMALE_GEMINI_VOICES.length})`],
                              ["male", `Male (${MALE_GEMINI_VOICES.length})`],
                            ]}
                            onChange={(v) => setVoiceGenderFilter(v)}
                          />
                        </Row>
                        <Row label="Voice" description="Used from the next time you connect.">
                          <select aria-label="Voice" value={app.voice.voiceName} onChange={(e) => patch({ voice: { voiceName: e.target.value } })}
                            className="max-w-[16rem] rounded-lg border border-white/10 bg-black/40 px-2 py-1.5 text-[11px] text-white outline-none cursor-pointer">
                            {voiceGenderFilter === "all" ? (
                              <>
                                <optgroup label={`Female — Google Studio (${FEMALE_GEMINI_VOICES.length})`}>
                                  {FEMALE_GEMINI_VOICES.map((v) => (
                                    <option key={v.name} value={v.name}>{`${v.name} — ${v.tone} (female)`}</option>
                                  ))}
                                </optgroup>
                                <optgroup label={`Male — Google Studio (${MALE_GEMINI_VOICES.length})`}>
                                  {MALE_GEMINI_VOICES.map((v) => (
                                    <option key={v.name} value={v.name}>{`${v.name} — ${v.tone} (male)`}</option>
                                  ))}
                                </optgroup>
                              </>
                            ) : (
                              (voiceGenderFilter === "female" ? FEMALE_GEMINI_VOICES : MALE_GEMINI_VOICES).map((v) => (
                                <option key={v.name} value={v.name}>{`${v.name} — ${v.tone} (${v.gender})`}</option>
                              ))
                            )}
                            {voiceGenderFilter !== "all" && !(voiceGenderFilter === "female" ? FEMALE_GEMINI_VOICES : MALE_GEMINI_VOICES).some((v) => v.name === app.voice.voiceName) && (
                              <option value={app.voice.voiceName}>{`${app.voice.voiceName} (current)`}</option>
                            )}
                          </select>
                        </Row>
                        <Row label="Speaking style" description="Natural conversational, bright Anime delivery, or Neutral / Androgynous balanced tone. Used from the next time you connect.">
                          <Choice label="Speaking style" value={app.voice.style} options={[...VOICE_STYLE_OPTIONS]} onChange={(v) => patch({ voice: { style: v } })} />
                        </Row>
                        <Row label="Voice pitch" description="Shift pitch deeper (-5..-1) or higher (+1..+5). Helps shape masculine, feminine, or androgynous registers.">
                          <select aria-label="Voice pitch" value={String(app.voice.pitch ?? 0)} onChange={(e) => patch({ voice: { pitch: Number(e.target.value) } })}
                            className="rounded-lg border border-white/10 bg-black/40 px-2 py-1.5 text-[11px] text-white outline-none cursor-pointer">
                            {VOICE_PITCH_OPTIONS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
                          </select>
                        </Row>
                        <Row label="Spoken task updates" description={`What ${assistantName} says out loud while working on your PC.`}>
                          <Choice label="Spoken task updates" value={app.voice.speakTaskUpdates} options={[["all", "Everything"], ["important", "Important"], ["none", "Nothing"]]} onChange={(v) => patch({ voice: { speakTaskUpdates: v } })} />
                        </Row>
                        <div className="px-4 py-2.5 text-[11px] leading-snug text-slate-400">
                          Google provides 30 Female &amp; Male studio voices with no dedicated &ldquo;trans&rdquo; preset tag yet. You can combine any voice above with <b>Neutral / Androgynous</b> style and <b>Voice pitch (-5 to +5)</b> for an androgynous, transfeminine, or transmasculine sound.
                        </div>
                      </Group>
                    )}
                    {app && (
                      <Group title="Local offline voice (when Gemini Live is absent)" hint={localVoicesSupported ? "Synthesized natively via Windows SAPI when using Ollama, Groq, or NVIDIA without a Gemini key." : "Local SAPI synthesis is available on Windows."}>
                        <Row label="Local SAPI voice" description={localVoices.length ? `${localVoices.length} installed voice(s)` : "Uses system default voice"}>
                          <select
                            aria-label="Local SAPI voice"
                            value={app.voice.localVoiceName || ""}
                            onChange={(e) => patch({ voice: { localVoiceName: e.target.value } })}
                            className="max-w-[14rem] rounded-lg border border-white/10 bg-black/40 px-2 py-1.5 text-[11px] text-white outline-none cursor-pointer"
                          >
                            <option value="">System default (Auto)</option>
                            {localVoices.map((name) => (
                              <option key={name} value={name}>{name}</option>
                            ))}
                          </select>
                        </Row>
                        <Row label="Speaking speed" description="Adjust offline speech tempo (-5 slower to +5 faster).">
                          <select
                            aria-label="Local speaking speed"
                            value={String(app.voice.localRate ?? 0)}
                            onChange={(e) => patch({ voice: { localRate: Number(e.target.value) } })}
                            className="rounded-lg border border-white/10 bg-black/40 px-2 py-1.5 text-[11px] text-white outline-none cursor-pointer"
                          >
                            {[[-3, "-3 (slow)"], [-2, "-2"], [-1, "-1"], [0, "0 (normal)"], [1, "+1"], [2, "+2 (crisp)"], [3, "+3 (fast)"]].map(([v, label]) => (
                              <option key={v} value={v}>{label}</option>
                            ))}
                          </select>
                        </Row>
                        <Row label="Preview local voice" description={voiceTestStatus || "Speaks a short sample using the selected Windows voice and speed."}>
                          <button
                            type="button"
                            onClick={() => void previewLocalVoice()}
                            disabled={testingVoice}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-400/25 bg-cyan-500/15 px-3 py-1.5 text-[11px] text-cyan-200 hover:bg-cyan-500/25 disabled:opacity-40 cursor-pointer"
                          >
                            {testingVoice ? <Loader2 size={12} className="animate-spin" /> : <Volume2 size={12} />}
                            <span>{testingVoice ? "Speaking…" : "Preview voice"}</span>
                          </button>
                        </Row>
                        <Row
                          label="Offline speech recognition"
                          description={
                            sttStatus?.activeEngine === "whisper_cli"
                              ? "Active: Whisper CLI (local neural STT)"
                              : sttStatus?.activeEngine === "windows_sapi"
                                ? "Active: Windows SAPI Dictation (set optional Whisper CLI below for better Hinglish accuracy)"
                                : "No offline STT engine detected"
                          }
                        >
                          <span className={`rounded-full border px-2 py-0.5 text-[10px] font-mono uppercase ${
                            sttStatus?.activeEngine === "whisper_cli"
                              ? "border-emerald-400/25 bg-emerald-400/10 text-emerald-300"
                              : "border-amber-400/25 bg-amber-400/10 text-amber-300"
                          }`}>
                            {sttStatus?.activeEngine === "whisper_cli" ? "Whisper CLI" : sttStatus?.activeEngine === "windows_sapi" ? "Windows SAPI" : "Offline"}
                          </span>
                        </Row>
                        <Row
                          label="Whisper CLI binary (optional)"
                          description={
                            app.voice.whisperCliPath
                              ? (sttStatus?.whisperCliExists ? "Found on disk" : "File not found")
                              : sttStatus?.whisperCliExists && sttStatus.whisperCliPath
                                ? `Auto-detected: ${sttStatus.whisperCliPath}`
                                : "Leave empty for Windows SAPI (or place in %APPDATA%\\Unknown AI\\whisper)"
                          }
                        >
                          <div className="flex items-center gap-1.5">
                            <input
                              type="text"
                              aria-label="Whisper CLI path"
                              value={app.voice.whisperCliPath || ""}
                              onChange={(e) => patch({ voice: { whisperCliPath: e.target.value } })}
                              placeholder={sttStatus?.whisperCliPath || "C:\\tools\\whisper\\whisper-cli.exe"}
                              spellCheck={false}
                              className="w-48 rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 font-mono text-[11px] text-white outline-none focus:border-cyan-400/50"
                            />
                            {window.unknownAi?.pickFile && (
                              <button
                                type="button"
                                onClick={async () => {
                                  const picked = await window.unknownAi?.pickFile?.("whisper-cli");
                                  if (picked) patch({ voice: { whisperCliPath: picked } });
                                }}
                                className="rounded-lg border border-white/10 bg-white/5 px-2 py-1.5 text-[10px] text-slate-200 hover:bg-white/10 cursor-pointer"
                              >
                                Browse…
                              </button>
                            )}
                          </div>
                        </Row>
                        <Row
                          label="Whisper model file (optional)"
                          description={
                            app.voice.whisperModelPath
                              ? (sttStatus?.whisperModelExists ? "Found on disk" : "Model file not found")
                              : sttStatus?.whisperModelExists && sttStatus.whisperModelPath
                                ? `Auto-detected: ${sttStatus.whisperModelPath}`
                                : "GGML .bin/.gguf model path"
                          }
                        >
                          <div className="flex items-center gap-1.5">
                            <input
                              type="text"
                              aria-label="Whisper model path"
                              value={app.voice.whisperModelPath || ""}
                              onChange={(e) => patch({ voice: { whisperModelPath: e.target.value } })}
                              placeholder={sttStatus?.whisperModelPath || "C:\\tools\\whisper\\ggml-base.bin"}
                              spellCheck={false}
                              className="w-48 rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 font-mono text-[11px] text-white outline-none focus:border-cyan-400/50"
                            />
                            {window.unknownAi?.pickFile && (
                              <button
                                type="button"
                                onClick={async () => {
                                  const picked = await window.unknownAi?.pickFile?.("whisper-model");
                                  if (picked) patch({ voice: { whisperModelPath: picked } });
                                }}
                                className="rounded-lg border border-white/10 bg-white/5 px-2 py-1.5 text-[10px] text-slate-200 hover:bg-white/10 cursor-pointer"
                              >
                                Browse…
                              </button>
                            )}
                          </div>
                        </Row>
                        <Row
                          label="Verify microphone & STT"
                          description={sttTestStatus || "Run a 2.5s live mic check or test offline speech recognition without speaking."}
                        >
                          <div className="flex flex-col items-end gap-1.5">
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => void runMicDiagnostic()}
                                disabled={testingMic || testingStt}
                                className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-[11px] text-slate-200 hover:bg-white/10 disabled:opacity-40 cursor-pointer"
                              >
                                {testingMic ? <Loader2 size={12} className="animate-spin" /> : <Mic size={12} />}
                                <span>{testingMic ? "Listening…" : "Test mic"}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => void runSttLoopbackTest()}
                                disabled={testingStt || testingMic}
                                className="inline-flex items-center gap-1 rounded-lg border border-cyan-400/25 bg-cyan-500/15 px-2.5 py-1.5 text-[11px] text-cyan-200 hover:bg-cyan-500/25 disabled:opacity-40 cursor-pointer"
                              >
                                {testingStt ? <Loader2 size={12} className="animate-spin" /> : null}
                                <span>{testingStt ? "Testing…" : "Test STT"}</span>
                              </button>
                            </div>
                            {testingMic && (
                              <div className="h-1.5 w-36 overflow-hidden rounded-full bg-white/10">
                                <div
                                  className="h-full bg-cyan-400 transition-[width] duration-75"
                                  style={{ width: `${micLevel}%` }}
                                />
                              </div>
                            )}
                          </div>
                        </Row>
                      </Group>
                    )}
                    <Group title="Wake word & background listening">
                      <ToggleRow label="Wake word listening" description={`Listen for the wake phrase while ${assistantName} is in the background.`} checked={settings.wakeWordEnabled} onChange={(v) => onChange({ wakeWordEnabled: v })} />
                      <ToggleRow label="Always listen in background" description="Keep listening even when this dashboard window is minimized or closed." checked={settings.alwaysListen ?? true} onChange={(v) => onChange({ alwaysListen: v })} />
                      <Row label="Wake phrase">
                        <input type="text" aria-label="Wake phrase" value={settings.wakePhrase} onChange={(e) => onChange({ wakePhrase: e.target.value })} placeholder={`Hey ${assistantName}`}
                          className="w-40 rounded-lg border border-white/10 bg-black/30 px-2 py-1.5 text-xs text-white outline-none focus:border-cyan-400/50" />
                      </Row>
                      <Row label="Engine provider" description="Select wake-word engine. Porcupine requires valid AccessKey & model.">
                        <select aria-label="Wake word engine" value={settings.wakeEngine || "local_vad_keyword"} onChange={(e) => onChange({ wakeEngine: e.target.value as any })}
                          className="max-w-[14rem] rounded-lg border border-white/10 bg-black/40 px-2 py-1.5 text-[11px] text-white outline-none cursor-pointer">
                          <option value="local_vad_keyword">Local VAD Keyword Recognizer (Default)</option>
                          <option value="porcupine">Picovoice Porcupine (Custom .ppn)</option>
                          <option value="openwakeword">openWakeWord (ONNX)</option>
                        </select>
                      </Row>
                      <Row label="Microphone" description={mics.length ? `${mics.length} found` : "Allow microphone access to list devices"}>
                        <select aria-label="Microphone" value={settings.micDeviceId} onChange={(e) => onChange({ micDeviceId: e.target.value })}
                          className="max-w-[12rem] rounded-lg border border-white/10 bg-black/40 px-2 py-1.5 text-[11px] text-white outline-none cursor-pointer">
                          <option value="">System default</option>
                          {mics.map((m, i) => <option key={m.deviceId || i} value={m.deviceId}>{m.label || `Microphone ${i + 1}`}</option>)}
                        </select>
                      </Row>
                      <SliderRow label="Wake-word sensitivity" description="Higher reacts faster; lower avoids false activations." value={settings.sensitivity} min={0} max={100} onChange={(v) => onChange({ sensitivity: v })} />
                    </Group>
                    <Note>{assistantName} monitors audio 100% locally in the background. Audio is never continuously streamed to cloud services until a command is given.</Note>
                  </div>
                )}

                {section === "personality" && app && (
                  <PersonalitySection app={app} patch={patch} settings={settings} onLocalChange={onChange} assistantName={assistantName} />
                )}

                {section === "memory" && (
                  <MemorySection settings={settings} onChange={onChange} themeColor={themeColor} />
                )}

                {section === "agent" && app && <AgentSection app={app} patch={patch} />}

                {section === "privacy" && <PrivacySection />}

                {section === "presence" && app && (
                  <div className="space-y-5">
                    <Group title="When you step away">
                      <SliderRow label="Count me as away after" value={app.behavior.awayAfterMin} min={2} max={60} unit=" min" onChange={(v) => patch({ behavior: { awayAfterMin: v } })} />
                      <ToggleRow label="Check in when I'm away" description="A gentle one-line check after a long break." checked={app.behavior.awayCheckin} onChange={(v) => patch({ behavior: { awayCheckin: v } })} />
                      <ToggleRow label="Welcome me back" description="A short greeting when you return." checked={app.behavior.returnGreeting} onChange={(v) => patch({ behavior: { returnGreeting: v } })} />
                    </Group>
                    <Group title="Automatic do not disturb">
                      <ToggleRow label="During full-screen apps and games" checked={app.behavior.autoDndFullscreen} onChange={(v) => patch({ behavior: { autoDndFullscreen: v } })} />
                      <ToggleRow label="During meetings and calls" checked={app.behavior.autoDndMeetings} onChange={(v) => patch({ behavior: { autoDndMeetings: v } })} />
                      <ToggleRow label="While recording software runs" checked={app.behavior.autoDndRecording} onChange={(v) => patch({ behavior: { autoDndRecording: v } })} />
                    </Group>
                  </div>
                )}

                {section === "character" && (
                  <div className="space-y-5">
                    <Group title="Character">
                      <Row label="Character Studio" description="Change character, import your own models, pose, fingers and hair/cloth physics.">
                        <button type="button" onClick={onOpenStudio} className="flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-[11px] text-slate-200 hover:bg-white/10 cursor-pointer">
                          <Wrench size={12} /> Open
                        </button>
                      </Row>
                      {app && (
                        <Row label="Graphics quality" description="Lower = less GPU memory and fewer crashes. Optimized: smaller textures, 30 fps, no cloth. Potato PC: lowest resolution, no shadows, 24 fps, and she is drawn only once (on the desktop) when the desktop companion is on. Auto picks for your PC and steps down by itself if she crashes.">
                          <select aria-label="Graphics quality" value={app.graphics?.quality ?? "auto"}
                            onChange={(e) => {
                              const quality = e.target.value as AppSettings["graphics"]["quality"];
                              // Re-create her right away with the new budget (both windows reload).
                              void api.updateAppSettings({ graphics: { quality, autoStep: 0 } }).catch(() => undefined).then(() => window.location.reload());
                            }}
                            className="rounded-lg border border-white/10 bg-black/40 px-2 py-1.5 text-[11px] text-white outline-none cursor-pointer">
                            <option value="auto">Auto (recommended)</option>
                            <option value="high">High</option>
                            <option value="balanced">Medium</option>
                            <option value="low">Optimized</option>
                            <option value="potato">Potato PC</option>
                          </select>
                        </Row>
                      )}
                      {app && (
                        <SliderRow label="Realism" description="0% is flat anime shading. Higher adds skin depth, fabric sheen and soft studio reflections."
                          value={Math.round((app.graphics?.realism ?? 0.85) * 100)} min={0} max={100} step={5} unit="%"
                          onChange={(v) => patch({ graphics: { realism: v / 100 } })} />
                      )}
                      {app && <ToggleRow label="Eyes follow the mouse" checked={app.character.eyeFollowCursor} onChange={(v) => patch({ character: { eyeFollowCursor: v } })} />}
                      {app && (
                        <ToggleRow label="Real cloth" description="Clothes move like fabric: they swing and trail when she moves, and you can drag them with the mouse. They always stay on."
                          checked={app.physics.clothEnabled ?? true} onChange={(v) => patch({ physics: { clothEnabled: v } })} />
                      )}
                      {app && (app.physics.clothEnabled ?? true) && (
                        <SliderRow label="Cloth looseness" description="How much the fabric swings away from her body."
                          value={Math.round((app.physics.clothLooseness ?? 1) * 100)} min={0} max={200} step={10} unit="%"
                          onChange={(v) => patch({ physics: { clothLooseness: v / 100 } })} />
                      )}
                      <SliderRow label="Shine" description="Reflection highlights on the character (not scene brightness)." value={settings.characterShine} min={0} max={100} unit="%" onChange={(v) => onChange({ characterShine: v })} />
                    </Group>
                    {app && (
                      <Group title="Desktop companion" hint="Unknown AI standing on your desktop or taskbar outside this window. Drag her around; right-click for options.">
                        <ToggleRow label="Show on the desktop" checked={app.companion.enabled} onChange={(v) => patch({ companion: { enabled: v } })} />
                        <SliderRow label="Size" value={Math.round(app.companion.scale * 100)} min={40} max={250} step={5} unit="%" onChange={(v) => patch({ companion: { scale: v / 100 } })} />
                        <Row label="In full-screen apps and games" description="What the companion does when something goes full screen.">
                          <select aria-label="Full-screen behaviour" value={app.companion.fullscreenBehavior} onChange={(e) => patch({ companion: { fullscreenBehavior: e.target.value as AppSettings["companion"]["fullscreenBehavior"] } })}
                            className="rounded-lg border border-white/10 bg-black/40 px-2 py-1.5 text-[11px] text-white outline-none cursor-pointer">
                            <option value="game_aware">Hide in games</option>
                            <option value="hide">Always hide</option>
                            <option value="notifications_only">Only for alerts</option>
                            <option value="always">Stay visible</option>
                          </select>
                        </Row>
                        <Row label="How lively" description="How often she does things on her own: walks, sits on window edges, stretches, peeks in from the screen edge.">
                          <select aria-label="Companion liveliness" value={app.companion.interactionLevel} onChange={(e) => patch({ companion: { interactionLevel: e.target.value as AppSettings["companion"]["interactionLevel"] } })}
                            className="rounded-lg border border-white/10 bg-black/40 px-2 py-1.5 text-[11px] text-white outline-none cursor-pointer">
                            <option value="minimal">Calm</option>
                            <option value="normal">Normal</option>
                            <option value="playful">Playful</option>
                          </select>
                        </Row>
                        <ToggleRow label="Walk around" description="She strolls along the taskbar and window tops." checked={app.companion.walkAround} onChange={(v) => patch({ companion: { walkAround: v } })} />
                        <ToggleRow label="Hide and peek" description="Now and then she slips behind a screen edge, then peeks back in, hands first. Talking to her calls her out." checked={app.companion.hideAndPeek ?? true} onChange={(v) => patch({ companion: { hideAndPeek: v } })} />
                        <ToggleRow label="Play with desktop icons" description="She may tug an icon out of place. Its old spot is saved; say “put the icons back” (or use her right-click menu) and she restores every icon she moved." checked={app.companion.iconPlay ?? false} onChange={(v) => patch({ companion: { iconPlay: v } })} />
                        <SliderRow label="Stand out from the wallpaper" description="A thin outline and soft shadow so she never blends into a busy background." value={Math.round((app.companion.standOut ?? 0.7) * 100)} min={0} max={100} step={5} unit="%" onChange={(v) => patch({ companion: { standOut: v / 100 } })} />
                      </Group>
                    )}
                  </div>
                )}

                {section === "system" && app && <SystemSection app={app} patch={patch} onRestartOnboarding={onRestartOnboarding} />}

                {section === "about" && (
                  <div className="space-y-5">
                    <Group title={assistantName}>
                      <Row label="Active model name"><span className="font-mono text-[11px] text-cyan-300">{assistantName}</span></Row>
                      <Row label="Version"><span className="font-mono text-[11px] text-slate-300">{__APP_VERSION__}</span></Row>
                      <Row label="AI"><span className="text-[11px] text-slate-300">Multi-provider (Gemini, Ollama Local, Groq, NVIDIA NIM, Hugging Face)</span></Row>
                      <Row label="PC control"><span className="text-[11px] text-slate-300">Local desktop agent, permission-checked</span></Row>
                    </Group>
                    <Note tone="warn">
                      <AlertTriangle size={12} className="mr-1 inline" />
                      Characters you import stay on this PC. Many fan-made models forbid redistribution, so {assistantName} never uploads or shares them.
                    </Note>
                    <Note tone="ok"><Check size={12} className="mr-1 inline" /><Eye size={12} className="mr-1 inline" /> Everything runs locally except requests to the AI provider you chose.</Note>
                    <Note><MonitorSmartphone size={12} className="mr-1 inline" /> Tip: in the main view, WASD rotates the camera and Q/E zooms.</Note>
                  </div>
                )}
              </div>
            </div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}
