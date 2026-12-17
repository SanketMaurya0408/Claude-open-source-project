/**
 * LocalVoiceBridge — offline & multi-provider voice bridge for `/live` WebSocket.
 *
 * Handles bidirectional `/live` sessions without a Google Gemini key using the
 * active ModelRouter brain + tool execution (LIVE_AGENT_INSTRUCTIONS + tools),
 * Windows SAPI SpeechSynthesizer (24kHz PCM with configurable voice & rate), and
 * optional Whisper CLI / Windows SAPI DictationGrammar STT. Falls back cleanly to
 * spoken captions on non-Windows hosts or when speech synthesis is unavailable.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import {
  buildPersonalitySystemPrompt,
  DEFAULT_PERSONALITY_SETTINGS,
  generateBanterResponse,
  isConversationalOrBanter,
} from "../src/lib/voice/personalityConfig";
import { publicTaskView, TERMINAL_STATES } from "../agent/taskSession";
import type { ChatMessage, StreamChunk } from "../models/types";
import type { UnknownAiRuntime } from "../runtime/unknownAiRuntime";
import { buildIdentitySystemRule, DEFAULT_ASSISTANT_NAME, sanitizeAssistantName } from "../shared/assistantIdentity";
import { detectScreenVisionIntent } from "../server_screenVision";
import {
  encodePcm16ToWav,
  extractPcm16FromPayload,
  getLocalSttStatus,
  MIN_SPEECH_BUFFER_BYTES,
  MIN_SPEECH_RMS,
  pcmRmsEnergy,
  recognizeLocalSpeechPcm16k,
  resamplePcm16,
  resolveWhisperConfig,
  runPowerShellStdin,
  type LocalSttDiagnosticResult,
  type LocalSttOptions,
  type LocalSttStatus,
} from "./localStt";
export {
  encodePcm16ToWav,
  extractPcm16FromPayload,
  getLocalSttStatus,
  pcmRmsEnergy,
  recognizeLocalSpeechPcm16k,
  resamplePcm16,
  resolveWhisperConfig,
  type LocalSttDiagnosticResult,
  type LocalSttOptions,
  type LocalSttStatus,
};
import {
  LIVE_AGENT_INSTRUCTIONS,
  handleLiveAgentTool,
  liveToolSchemasForRouter,
} from "./liveAgentTools";

const MAX_SPEECH_BUFFER_BYTES = 640_000; // 20 seconds @ 16kHz 16-bit mono
const MAX_PREROLL_BYTES = 9_600; // 300ms pre-roll before user_started_speaking arrives
const SAFE_VOICE_NAME_RE = /^[A-Za-z0-9 _().,-]{1,80}$/;

export interface LocalSpeechOptions {
  voiceName?: string;
  rate?: number;
}

let cachedInstalledVoices: string[] | null = null;

/** Split 24kHz Int16 PCM into base64 slices (~100ms per chunk at 48KB/s). */
export function chunkPcmForStreaming(pcmBuffer: Buffer, chunkBytes = 4800): string[] {
  const safeChunk = Math.max(2, chunkBytes - (chunkBytes % 2));
  const chunks: string[] = [];
  for (let offset = 0; offset < pcmBuffer.length; offset += safeChunk) {
    chunks.push(pcmBuffer.subarray(offset, offset + safeChunk).toString("base64"));
  }
  return chunks;
}

/** List installed Windows SAPI speech synthesis voices (empty array off Windows). */
export async function listLocalSpeechVoices(forceRefresh = false): Promise<string[]> {
  if (process.platform !== "win32") return [];
  if (cachedInstalledVoices && !forceRefresh) return [...cachedInstalledVoices];
  const script = `
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
  $names = @($synth.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { $_.VoiceInfo.Name })
  [Console]::Out.Write(($names | ConvertTo-Json -Compress))
} finally {
  $synth.Dispose()
}
`;
  try {
    const raw = await runPowerShellStdin(script, "", 8_000);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as string | string[];
    const list = (Array.isArray(parsed) ? parsed : [parsed]).filter((v) => typeof v === "string" && SAFE_VOICE_NAME_RE.test(v));
    cachedInstalledVoices = list;
    return [...list];
  } catch {
    return [];
  }
}

const PS_SELECT_VOICE_FN = `
function Select-SpeedVoice($synth, [string]$requested) {
  $selected = $false
  if ($requested) {
    foreach ($v in $synth.GetInstalledVoices()) {
      if ($v.Enabled -and $v.VoiceInfo.Name -eq $requested) { $synth.SelectVoice($v.VoiceInfo.Name); $selected = $true; break }
    }
  }
  if (-not $selected) {
    foreach ($v in $synth.GetInstalledVoices()) {
      if ($v.Enabled -and $v.VoiceInfo.Name -match 'Zira') { $synth.SelectVoice($v.VoiceInfo.Name); break }
    }
  }
}
`;

const PS_PERSISTENT_SAPI_SCRIPT = `
Add-Type -AssemblyName System.Speech
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
${PS_SELECT_VOICE_FN}
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(24000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$lastVoice = $null
try {
  while (($line = [Console]::In.ReadLine()) -ne $null) {
    if (-not $line.Trim()) { continue }
    $req = $null
    try {
      $req = $line | ConvertFrom-Json
      $text = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($req.textB64))
      $targetVoice = [string]$req.voiceName
      if ($null -eq $lastVoice -or $targetVoice -ne $lastVoice) {
        Select-SpeedVoice $synth $targetVoice
        $lastVoice = $targetVoice
      }
      $synth.Rate = [int]$req.rate
      $ms = New-Object System.IO.MemoryStream
      try {
        $synth.SetOutputToAudioStream($ms, $fmt)
        $synth.Speak($text)
        $resp = (@{ id = $req.id; ok = $true; b64 = [Convert]::ToBase64String($ms.ToArray()) } | ConvertTo-Json -Compress)
        [Console]::Out.WriteLine($resp)
      } finally {
        $ms.Dispose()
      }
    } catch {
      $reqId = if ($req) { $req.id } else { -1 }
      $resp = (@{ id = $reqId; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress)
      [Console]::Out.WriteLine($resp)
    }
    [Console]::Out.Flush()
  }
} finally {
  $synth.Dispose()
}
`;

interface SapiRequestPayload {
  textB64: string;
  voiceName: string;
  rate: number;
}

class PersistentSapiWorker {
  private child: ChildProcess | null = null;
  private stdoutRemainder = "";
  private nextId = 1;
  private pending: {
    id: number;
    resolve: (buf: Buffer) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
    signal?: AbortSignal;
    onAbort?: () => void;
  } | null = null;
  private queue: Promise<Buffer> = Promise.resolve(Buffer.alloc(0));

  dispose(): void {
    const active = this.pending;
    this.pending = null;
    if (active) {
      clearTimeout(active.timer);
      if (active.signal && active.onAbort) active.signal.removeEventListener("abort", active.onAbort);
      active.reject(new Error("Speech worker disposed"));
    }
    this.stdoutRemainder = "";
    const proc = this.child;
    this.child = null;
    if (proc) {
      try { proc.stdin?.end(); } catch { /* ignore */ }
      try { proc.kill(); } catch { /* ignore */ }
    }
  }

  synthesize(payload: SapiRequestPayload, timeoutMs: number, signal?: AbortSignal): Promise<Buffer> {
    if (process.platform !== "win32") {
      return Promise.reject(new Error("Windows SAPI local speech requires Windows."));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("Aborted"));
    }
    const run = async (): Promise<Buffer> => {
      if (signal?.aborted) throw new Error("Aborted");
      this.ensureProcess();
      return this.sendRequest(payload, timeoutMs, signal);
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => Buffer.alloc(0));
    return next;
  }

  private ensureProcess(): void {
    if (this.child && this.child.exitCode === null && !this.child.killed && this.child.stdin?.writable) {
      return;
    }
    this.stdoutRemainder = "";
    const encoded = Buffer.from(PS_PERSISTENT_SAPI_SCRIPT, "utf16le").toString("base64");
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] },
    );
    child.unref();
    (child.stdin as (NodeJS.WriteStream & { unref?: () => void }) | null)?.unref?.();
    (child.stdout as (NodeJS.ReadableStream & { unref?: () => void }) | null)?.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => this.handleStdoutChunk(chunk));
    const onUnexpectedExit = () => {
      if (this.child === child) {
        this.child = null;
        this.stdoutRemainder = "";
        const active = this.pending;
        this.pending = null;
        if (active) {
          clearTimeout(active.timer);
          if (active.signal && active.onAbort) active.signal.removeEventListener("abort", active.onAbort);
          active.reject(new Error("Persistent speech worker exited"));
        }
      }
    };
    child.once("exit", onUnexpectedExit);
    child.once("error", onUnexpectedExit);
    this.child = child;
  }

  private handleStdoutChunk(chunk: Buffer): void {
    this.stdoutRemainder += chunk.toString("utf8");
    for (;;) {
      const nl = this.stdoutRemainder.indexOf("\n");
      if (nl === -1) break;
      const line = this.stdoutRemainder.slice(0, nl).trim();
      this.stdoutRemainder = this.stdoutRemainder.slice(nl + 1);
      if (!line) continue;
      const active = this.pending;
      if (!active) continue;
      try {
        const parsed = JSON.parse(line) as { id?: number; ok?: boolean; b64?: string; error?: string };
        if (parsed.id !== active.id) continue;
        this.pending = null;
        clearTimeout(active.timer);
        if (active.signal && active.onAbort) active.signal.removeEventListener("abort", active.onAbort);
        if (!parsed.ok) {
          active.reject(new Error(parsed.error || "SAPI worker synthesis error"));
        } else {
          active.resolve(parsed.b64 ? Buffer.from(parsed.b64, "base64") : Buffer.alloc(0));
        }
      } catch {
        /* ignore stray non-JSON output */
      }
    }
  }

  private sendRequest(payload: SapiRequestPayload, timeoutMs: number, signal?: AbortSignal): Promise<Buffer> {
    const proc = this.child;
    if (!proc || !proc.stdin?.writable) {
      return Promise.reject(new Error("Speech worker stdin is not writable"));
    }
    const id = this.nextId++;
    return new Promise<Buffer>((resolve, reject) => {
      const onAbort = () => {
        this.dispose();
        reject(new Error("Aborted"));
      };
      const timer = setTimeout(() => {
        if (this.pending?.id === id) {
          this.dispose();
          reject(new Error("Speech worker timeout"));
        }
      }, timeoutMs);
      this.pending = { id, resolve, reject, timer, signal, onAbort };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        proc.stdin!.write(`${JSON.stringify({ id, ...payload })}\n`, "utf8");
      } catch (err) {
        this.dispose();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
}

const persistentSapiWorker = new PersistentSapiWorker();
process.once("exit", () => persistentSapiWorker.dispose());

/** Terminate the background Windows SAPI worker if one is running. */
export function disposePersistentSpeechWorker(): void {
  persistentSapiWorker.dispose();
}

const ABBREV_PREFIX_RE = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e)\.$/i;

/** Split streamed model text into complete speakable sentences plus any incomplete tail. */
export function extractSpeakableSentences(
  buffer: string,
  flush = false,
): { sentences: string[]; remainder: string } {
  if (!buffer) return { sentences: [], remainder: "" };
  const sentences: string[] = [];
  let cursor = 0;
  const terminatorRe = flush ? /(?:[.!?।]+(?=\s|$)|\n+)/g : /(?:[.!?।]+(?=\s)|\n+)/g;
  for (let match = terminatorRe.exec(buffer); match; match = terminatorRe.exec(buffer)) {
    const boundaryEnd = match.index + match[0].length;
    const candidate = buffer.slice(cursor, boundaryEnd).trim();
    if (!candidate) {
      cursor = boundaryEnd;
      continue;
    }
    if (!flush && !match[0].includes("\n") && ABBREV_PREFIX_RE.test(candidate)) {
      continue;
    }
    sentences.push(candidate);
    cursor = boundaryEnd;
  }

  let remainder = buffer.slice(cursor);
  if (!flush) {
    while (remainder.trimStart().length > 220) {
      const slice = remainder.slice(0, 220);
      const softIdx = Math.max(slice.lastIndexOf(", "), slice.lastIndexOf("; "), slice.lastIndexOf(": "), slice.lastIndexOf(" "));
      if (softIdx < 60) break;
      const chunk = remainder.slice(0, softIdx + 1).trim();
      if (chunk) sentences.push(chunk);
      remainder = remainder.slice(softIdx + 1);
    }
  } else {
    const tail = remainder.trim();
    if (tail) sentences.push(tail);
    remainder = "";
  }
  return { sentences, remainder: remainder.trimStart() };
}

function sanitizeForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function synthesizeViaOneShotPowerShell(payload: SapiRequestPayload, signal?: AbortSignal): Promise<Buffer> {
  const script = `
Add-Type -AssemblyName System.Speech
${PS_SELECT_VOICE_FN}
$raw = [Console]::In.ReadToEnd().Trim()
if (-not $raw) { exit 0 }
$req = $raw | ConvertFrom-Json
$text = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($req.textB64))
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
  Select-SpeedVoice $synth ([string]$req.voiceName)
  $synth.Rate = [int]$req.rate
  $fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(24000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
  $ms = New-Object System.IO.MemoryStream
  try {
    $synth.SetOutputToAudioStream($ms, $fmt)
    $synth.Speak($text)
    [Console]::Out.Write([Convert]::ToBase64String($ms.ToArray()))
  } finally {
    $ms.Dispose()
  }
} finally {
  $synth.Dispose()
}
`;
  const base64Pcm = await runPowerShellStdin(script, JSON.stringify(payload), 15_000, signal);
  return base64Pcm ? Buffer.from(base64Pcm, "base64") : Buffer.alloc(0);
}

/** Synthesize spoken 24kHz 16-bit mono PCM natively via Windows SAPI. */
export async function synthesizeLocalSpeechPcm24k(
  text: string,
  signal?: AbortSignal,
  options: LocalSpeechOptions = {},
): Promise<Buffer> {
  const clean = sanitizeForSpeech(text).slice(0, 1_200);
  if (!clean || process.platform !== "win32") return Buffer.alloc(0);

  const requestedVoice =
    typeof options.voiceName === "string" && SAFE_VOICE_NAME_RE.test(options.voiceName.trim())
      ? options.voiceName.trim()
      : "";
  const rate = Number.isFinite(Number(options.rate))
    ? Math.max(-5, Math.min(5, Math.round(Number(options.rate))))
    : 0;

  const payload: SapiRequestPayload = {
    textB64: Buffer.from(clean, "utf8").toString("base64"),
    voiceName: requestedVoice,
    rate,
  };

  try {
    return await persistentSapiWorker.synthesize(payload, 15_000, signal);
  } catch {
    if (signal?.aborted) return Buffer.alloc(0);
    try {
      return await synthesizeViaOneShotPowerShell(payload, signal);
    } catch {
      return Buffer.alloc(0);
    }
  }
}

export type LiveVoiceBackendDecision =
  | { mode: "gemini" }
  | { mode: "local"; reason: "no_gemini_key" | "offline_fallback" }
  | { mode: "unavailable"; error: string };

/**
 * Decide whether `/live` should connect to Gemini Live, fall back to local/multi-provider
 * voice (`LocalVoiceBridge`), or return an actionable offline/unconfigured error.
 */
export function selectLiveVoiceBackend(options: {
  hasGeminiKey: boolean;
  networkState: "online" | "offline" | "unknown";
  hasAnyBrain: boolean;
  localOllamaReady: boolean;
}): LiveVoiceBackendDecision {
  const { hasGeminiKey, networkState, hasAnyBrain, localOllamaReady } = options;
  if (!hasGeminiKey) {
    return hasAnyBrain
      ? { mode: "local", reason: "no_gemini_key" }
      : {
          mode: "unavailable",
          error: "NO_API_KEY: Add an API key (Gemini, Groq, NVIDIA) in Settings or start local Ollama to talk to Unknown AI.",
        };
  }
  if (networkState === "offline") {
    return localOllamaReady
      ? { mode: "local", reason: "offline_fallback" }
      : {
          mode: "unavailable",
          error: "OFFLINE_NO_LOCAL: Internet is offline and local Ollama is not running. Reconnect internet or start Ollama to talk to Unknown AI.",
        };
  }
  return { mode: "gemini" };
}

/** Return true when a spoken background command is a pure Q&A query rather than a desktop/system task. */
export function isPureVoiceConversationQuestion(command: string): boolean {
  const trimmed = (command || "").trim();
  if (!trimmed) return false;
  const questionOpening = /^(?:what|who|why|how|when|where|explain|tell me|define|translate|calculate|compare|summarize|can you explain|kya|kaise|kaun|batao)\b/i;
  if (!questionOpening.test(trimmed)) return false;
  const desktopOrActionTarget = /\b(?:screen|window|app|application|file|files|folder|directory|download|chrome|browser|notepad|vscode|code|terminal|cmd|powershell|open|close|click|type|screenshot|ram|cpu|disk|battery|volume|mute|wifi|bluetooth|process|git|project|task|reminder|alarm|timer|play|youtube|spotify|whatsapp|mail|email)\b/i;
  return !desktopOrActionTarget.test(trimmed);
}

export interface VoiceCommandDeps {
  runtime: UnknownAiRuntime;
  recall: (query: string, limit: number) => Promise<string[]>;
  updateState?: (nextState: string) => void;
}

export interface VoiceCommandOutcome {
  ok: true;
  command: string;
  speechAck: string;
  requiresFollowUp?: boolean;
  task: unknown;
}

/**
 * Dispatch a captured background wake-word voice command across:
 * 1) personality banter/direct responses,
 * 2) pure conversational Q&A routed via ModelRouter, or
 * 3) the autonomous desktop task manager.
 */
export async function handleVoiceCommandRequest(
  command: string,
  deps: VoiceCommandDeps,
): Promise<VoiceCommandOutcome> {
  const { runtime, recall, updateState } = deps;
  const currentSettings = runtime.settings.get();
  const personalitySettings = currentSettings.personality || DEFAULT_PERSONALITY_SETTINGS;
  const assistantName = sanitizeAssistantName(currentSettings.identity?.assistantName, DEFAULT_ASSISTANT_NAME);
  const identityRule = buildIdentitySystemRule({
    assistantName,
    nameHistory: currentSettings.identity?.nameHistory || [],
  });

  if (isConversationalOrBanter(command, assistantName)) {
    const banter = generateBanterResponse(command, personalitySettings, assistantName);
    if (banter) {
      updateState?.(banter.requiresFollowUp ? "FOLLOW_UP_LISTENING" : "IDLE_LISTENING");
      let taskView: ReturnType<typeof publicTaskView> | null = null;
      if (/open\s+(pornhub|xvideos|redtube|adult)/i.test(command)) {
        const taskSession = runtime.manager.start(command, "voice");
        taskView = publicTaskView(taskSession);
      }
      return {
        ok: true,
        command,
        speechAck: banter.response,
        requiresFollowUp: banter.requiresFollowUp,
        task: taskView,
      };
    }
  }

  if (isPureVoiceConversationQuestion(command)) {
    try {
      const selection = runtime.registry.getSelection();
      const memories = await recall(command, 3).catch(() => [] as string[]);
      const memoryHint = memories.length ? `\nRelevant memories:\n${memories.map((m) => `- ${m}`).join("\n")}` : "";
      const resp = await runtime.router.generate(
        "conversation",
        {
          purpose: "voice.command.qa",
          system: `You are ${assistantName}: respond concisely in 1-2 spoken sentences without markdown.\n\n${identityRule}${memoryHint}`,
          messages: [{ role: "user", parts: [{ type: "text", text: command }] }],
          maxOutputTokens: 180,
          reasoning: selection.mode === "quality" ? "low" : "off",
        },
        { role: "brain", timeoutMs: 25_000, maxAttempts: 1 },
      );
      const speechAck = resp.text.trim();
      if (speechAck) {
        updateState?.("FOLLOW_UP_LISTENING");
        return {
          ok: true,
          command,
          speechAck,
          requiresFollowUp: true,
          task: null,
        };
      }
    } catch {
      /* Fall through to desktop task dispatch if no brain responds */
    }
  }

  const taskSession = runtime.manager.start(command, "voice");
  const publicView = publicTaskView(taskSession);
  const isUnfiltered = personalitySettings.mode === "unfiltered_companion";
  const title = isUnfiltered ? "boss" : "sir";

  let speechAck = isUnfiltered ? "On it, boss." : `Executing your command, ${title}.`;
  if (/open\s+(chrome|browser)/i.test(command)) speechAck = isUnfiltered ? "Opening Chrome right up, boss." : `Opening Google Chrome, ${title}.`;
  else if (/open\s+notepad/i.test(command)) speechAck = isUnfiltered ? "Notepad ready to roll." : `Opening Notepad, ${title}.`;
  else if (/play|youtube/i.test(command)) speechAck = isUnfiltered ? "Baja raha hoon YouTube pe, chill kar." : `Playing that for you now, ${title}.`;
  else if (/diagnostic|check|ram|cpu/i.test(command)) speechAck = isUnfiltered ? "Running system diagnostics now, boss." : `Running system diagnostics, ${title}.`;

  return {
    ok: true,
    command,
    task: publicView,
    speechAck,
  };
}

/**
 * Exercise the offline STT pipeline with either caller-supplied mic audio
 * (`audioBase64`) or a synthetic SAPI speech loopback (`loopbackText`).
 */
export async function runLocalSttDiagnostic(
  input: { audioBase64?: string; sampleRate?: number; loopbackText?: string; voiceName?: string; rate?: number },
  sttOptions: LocalSttOptions = {},
): Promise<LocalSttDiagnosticResult> {
  const startedAt = Date.now();
  const status = getLocalSttStatus(sttOptions);
  let pcm16k = Buffer.alloc(0);
  let loopback = false;

  if (typeof input.audioBase64 === "string" && input.audioBase64.trim()) {
    const raw = Buffer.from(input.audioBase64.trim(), "base64");
    const extracted = extractPcm16FromPayload(raw);
    const sourceRate = Number(input.sampleRate) || extracted.headerSampleRate || 16000;
    pcm16k = resamplePcm16(extracted.pcm, sourceRate, 16000);
  } else {
    loopback = true;
    const phrase = String(input.loopbackText || "Open calculator please").trim().slice(0, 120) || "Open calculator please";
    const synth24k = await synthesizeLocalSpeechPcm24k(phrase, undefined, {
      voiceName: input.voiceName,
      rate: input.rate,
    });
    pcm16k = resamplePcm16(synth24k, 24000, 16000);
  }

  const rms = pcmRmsEnergy(pcm16k);
  const transcript = pcm16k.length >= MIN_SPEECH_BUFFER_BYTES && status.activeEngine !== "none"
    ? await recognizeLocalSpeechPcm16k(pcm16k, undefined, sttOptions)
    : "";

  return {
    ok: status.activeEngine !== "none",
    engine: status.activeEngine,
    transcript,
    rms: Math.round(rms * 10000) / 10000,
    byteLength: pcm16k.length,
    latencyMs: Date.now() - startedAt,
    ...(loopback ? { loopback: true } : {}),
  };
}

export interface LocalVoiceSessionOptions {
  clientWs: WebSocket;
  runtime: UnknownAiRuntime;
  recall: (query: string, limit: number) => Promise<string[]>;
  synthesizePcm24k?: (text: string, signal?: AbortSignal, options?: LocalSpeechOptions) => Promise<Buffer>;
  recognizePcm16k?: (pcmBuffer: Buffer, signal?: AbortSignal, options?: LocalSttOptions) => Promise<string>;
  onClose?: () => void;
}

const VOICE_TOOL_COMMAND_RE =
  /\b(open|close|launch|start|run|click|press|type|write|send|message|msg|bhejo|kholo|band|chalao|set|remind|reminder|reminders|alarm|timer|schedule|delete|remove|move|copy|download|upload|scroll|fill|select|search|find|play|pause|stop|cancel|mute|unmute|volume|brightness|dnd|disturb|quiet|contact|alias|save|companion|icon|icons|come\s+here|idhar\s+aao|sit|stand|stretch|wave|hide|whatsapp|task|status|progress|proactiv\w*|lively|install|create|automate|ruk|bas|take\s+over|return\s+control)\b/i;

/** Decide whether a voice turn may invoke desktop/task/companion tools instead of pure streamed conversation. */
export function shouldUseVoiceTools(userText: string, runtime: UnknownAiRuntime): boolean {
  if (runtime.confirmations.list().length > 0) return true;
  if (runtime.tasks.active().some((session) => !TERMINAL_STATES.has(session.state))) return true;
  const trimmed = userText.trim();
  if (!trimmed || isConversationalOrBanter(trimmed)) return false;
  return VOICE_TOOL_COMMAND_RE.test(trimmed);
}

export function attachLocalVoiceSession(options: LocalVoiceSessionOptions): void {
  const {
    clientWs,
    runtime,
    recall,
    synthesizePcm24k = synthesizeLocalSpeechPcm24k,
    recognizePcm16k = recognizeLocalSpeechPcm16k,
    onClose,
  } = options;

  const connectionId = `local-${randomUUID()}`;
  const history: Array<{ role: "user" | "model"; text: string }> = [];
  const tools = liveToolSchemasForRouter();
  let closed = false;
  let speaking = false;
  let userSpeakingActive = false;
  let activeTurnAbort: AbortController | null = null;
  let turnQueue: Promise<void> = Promise.resolve();
  let speechChunks: Buffer[] = [];
  let speechBytes = 0;
  let lastVideoFrame: { data: string; mimeType: string; at: number; source: "stream" | "ondemand" } | null = null;

  const sendJson = (payload: Record<string, unknown>) => {
    if (closed || clientWs.readyState !== 1) return;
    try {
      clientWs.send(JSON.stringify(payload));
    } catch {
      /* client closing */
    }
  };

  const interruptCurrentTurn = () => {
    if (activeTurnAbort && !activeTurnAbort.signal.aborted) {
      activeTurnAbort.abort("interrupted");
    }
    if (speaking) {
      speaking = false;
      runtime.onUnknownAiSpeech(false);
      sendJson({ type: "interrupted" });
    }
  };

  const createSentenceSpeaker = (signal: AbortSignal) => {
    let spokenSoFar = "";
    let chain: Promise<void> = Promise.resolve();
    let anyEnqueued = false;

    const enqueue = (sentence: string) => {
      const cleanSentence = sentence.trim();
      if (!cleanSentence || signal.aborted || closed) return;
      anyEnqueued = true;
      chain = chain.then(async () => {
        if (signal.aborted || closed) return;
        spokenSoFar = spokenSoFar ? `${spokenSoFar} ${cleanSentence}` : cleanSentence;
        sendJson({ type: "transcription", role: "model", text: spokenSoFar });
        speaking = true;
        runtime.onUnknownAiSpeech(true);
        const voiceCfg = runtime.settings.get().voice;
        const pcm = await synthesizePcm24k(cleanSentence, signal, {
          voiceName: voiceCfg.localVoiceName,
          rate: voiceCfg.localRate,
        });
        if (signal.aborted || closed) return;
        for (const b64Chunk of chunkPcmForStreaming(pcm)) {
          if (signal.aborted || closed) return;
          sendJson({ type: "audio", audio: b64Chunk });
        }
      });
    };

    const finish = async (): Promise<void> => {
      try {
        await chain;
        if (!signal.aborted && !closed && anyEnqueued) {
          sendJson({ type: "turnComplete" });
        }
      } catch {
        if (!signal.aborted && !closed && anyEnqueued) {
          sendJson({ type: "turnComplete" });
        }
      } finally {
        speaking = false;
        runtime.onUnknownAiSpeech(false);
      }
    };

    return { enqueue, finish };
  };

  const speakText = async (replyText: string, signal: AbortSignal) => {
    const trimmed = replyText.trim();
    if (!trimmed || signal.aborted || closed) return;
    const speaker = createSentenceSpeaker(signal);
    const { sentences } = extractSpeakableSentences(trimmed, true);
    for (const sentence of sentences.length ? sentences : [trimmed]) {
      speaker.enqueue(sentence);
    }
    await speaker.finish();
  };

  const speakFromStream = async (
    stream: AsyncIterable<StreamChunk & { modelId: string }>,
    signal: AbortSignal,
  ): Promise<string> => {
    const speaker = createSentenceSpeaker(signal);
    let buffer = "";
    let fullReply = "";
    try {
      for await (const chunk of stream) {
        if (signal.aborted || closed) break;
        if (chunk.textDelta) {
          fullReply += chunk.textDelta;
          buffer += chunk.textDelta;
          const { sentences, remainder } = extractSpeakableSentences(buffer, false);
          buffer = remainder;
          for (const sentence of sentences) speaker.enqueue(sentence);
        }
        if (chunk.done && buffer.trim()) {
          const { sentences, remainder } = extractSpeakableSentences(buffer, true);
          buffer = remainder;
          for (const sentence of sentences) speaker.enqueue(sentence);
        }
      }
    } catch (err) {
      await speaker.finish().catch(() => {});
      throw err;
    }
    if (!signal.aborted && !closed) {
      const { sentences } = extractSpeakableSentences(buffer, true);
      for (const sentence of sentences) speaker.enqueue(sentence);
      if (!fullReply.trim()) {
        fullReply = "Done.";
        speaker.enqueue(fullReply);
      }
    }
    await speaker.finish();
    return fullReply.trim() || "Done.";
  };

  const runUserTextTurn = async (userText: string) => {
    const trimmed = userText.trim();
    if (!trimmed || closed) return;
    const controller = new AbortController();
    activeTurnAbort = controller;

    runtime.onUserTurn(trimmed);
    sendJson({ type: "transcription", role: "user", text: trimmed });

    try {
      const memories = await recall(trimmed, 5).catch(() => [] as string[]);
      if (controller.signal.aborted || closed) return;

      const activeSettings = runtime.settings.get();
      const personalityConfig = activeSettings.personality || DEFAULT_PERSONALITY_SETTINGS;
      const assistantName = sanitizeAssistantName(activeSettings.identity?.assistantName, DEFAULT_ASSISTANT_NAME);
      const identityRule = buildIdentitySystemRule({
        assistantName,
        nameHistory: activeSettings.identity?.nameHistory || [],
      });
      const personalityPrompt = buildPersonalitySystemPrompt(personalityConfig, assistantName);
      const memoryBlock = memories.length
        ? `\n\nRELEVANT MEMORIES:\n${memories.map((m) => `- ${m}`).join("\n")}`
        : "";
      const system = [
        `You are ${assistantName}: a composed, warm, intelligent desktop companion speaking over live voice.`,
        "Reply naturally in 1 to 3 concise sentences in the user's language (English, Hindi, or Hinglish) suitable for speech synthesis without markdown formatting.",
        LIVE_AGENT_INSTRUCTIONS,
        `${personalityPrompt}\n\n${identityRule}${memoryBlock}`,
      ].join("\n\n");

      const messages: ChatMessage[] = history.slice(-10).map((entry) => ({
        role: entry.role,
        parts: [{ type: "text", text: entry.text }],
      }));

      const now = Date.now();
      const hasFreshStreamFrame =
        lastVideoFrame?.source === "stream" && now - lastVideoFrame.at < 12_000;
      let activeFrame: { data: string; mimeType: string } | null = hasFreshStreamFrame && lastVideoFrame
        ? { data: lastVideoFrame.data, mimeType: lastVideoFrame.mimeType }
        : null;

      if (!activeFrame || (lastVideoFrame?.source !== "stream" && detectScreenVisionIntent(trimmed))) {
        const onDemandFrame = await runtime.captureScreenVisionForPrompt(trimmed, controller.signal);
        if (controller.signal.aborted || closed) return;
        if (onDemandFrame) {
          activeFrame = onDemandFrame;
          lastVideoFrame = { ...onDemandFrame, at: Date.now(), source: "ondemand" };
        } else if (!activeFrame && lastVideoFrame && now - lastVideoFrame.at < 12_000) {
          activeFrame = { data: lastVideoFrame.data, mimeType: lastVideoFrame.mimeType };
        }
      }

      const userParts: ChatMessage["parts"] = activeFrame
        ? [
            { type: "text", text: trimmed },
            { type: "image", mimeType: activeFrame.mimeType, data: activeFrame.data },
          ]
        : [{ type: "text", text: trimmed }];
      messages.push({ role: "user", parts: userParts });

      const selection = runtime.registry.getSelection();
      const selectedModel = selection.brain !== "auto" ? runtime.registry.getModel(selection.brain) : undefined;
      const reasoning = selectedModel?.locality === "local" && (selection.mode || "balanced") === "speed" ? ("off" as const) : undefined;
      const task = activeFrame ? "vision" : "conversation";
      const preferAutoVisionRoute = Boolean(activeFrame && selectedModel && !selectedModel.capabilities.vision);
      const routeOptions = preferAutoVisionRoute
        ? { signal: controller.signal }
        : { role: "brain" as const, signal: controller.signal };
      const hasCustomGenerateOnly =
        Object.prototype.hasOwnProperty.call(runtime.router, "generate") &&
        !Object.prototype.hasOwnProperty.call(runtime.router, "stream");
      const useTools = shouldUseVoiceTools(trimmed, runtime);

      let reply = "";
      if (!useTools && !hasCustomGenerateOnly) {
        const stream = runtime.router.stream(
          task,
          {
            purpose: "localVoice.turnStream",
            system,
            messages,
            maxOutputTokens: 400,
            temperature: 0.7,
            reasoning,
          },
          routeOptions,
        );
        reply = await speakFromStream(stream, controller.signal);
        if (controller.signal.aborted || closed) return;
      } else {
        const result = await runtime.router.generate(
          task,
          {
            purpose: "localVoice.turn",
            system,
            messages,
            ...(useTools ? { tools, toolChoice: "auto" as const } : {}),
            maxOutputTokens: 400,
            temperature: 0.7,
            reasoning,
          },
          routeOptions,
        );

        if (controller.signal.aborted || closed) return;

        if (result.toolCalls && result.toolCalls.length > 0) {
          const toolSummaries: string[] = [];
          for (const call of result.toolCalls.slice(0, 4)) {
            const outcome = await handleLiveAgentTool(runtime, call.name, call.args || {});
            toolSummaries.push(`${call.name}: ${JSON.stringify(outcome)}`);
          }
          if (controller.signal.aborted || closed) return;
          const followUpMessages: ChatMessage[] = [
            ...messages,
            ...(result.text ? [{ role: "model" as const, parts: [{ type: "text" as const, text: result.text }] }] : []),
            {
              role: "user",
              parts: [{
                type: "text",
                text: `Tool results:\n${toolSummaries.join("\n")}\n\nConfirm briefly and naturally in 1-2 sentences for speech.`,
              }],
            },
          ];
          const followUpReq = {
            purpose: "localVoice.toolFollowUp",
            system,
            messages: followUpMessages,
            maxOutputTokens: 240,
            temperature: 0.6,
            reasoning,
          };
          if (hasCustomGenerateOnly) {
            const followUp = await runtime.router.generate("conversation", followUpReq, { role: "brain", signal: controller.signal });
            if (controller.signal.aborted || closed) return;
            reply = (followUp.text || "").trim() || "Done.";
            await speakText(reply, controller.signal);
          } else {
            const followUpStream = runtime.router.stream("conversation", followUpReq, { role: "brain", signal: controller.signal });
            reply = await speakFromStream(followUpStream, controller.signal);
          }
          if (controller.signal.aborted || closed) return;
        } else {
          reply = (result.text || "").trim() || "Done.";
          await speakText(reply, controller.signal);
          if (controller.signal.aborted || closed) return;
        }
      }

      history.push({ role: "user", text: trimmed }, { role: "model", text: reply });
      if (history.length > 24) history.splice(0, history.length - 24);
    } catch (err) {
      if (!controller.signal.aborted && !closed) {
        sendJson({
          type: "error",
          error: err instanceof Error ? err.message : "Local voice turn failed.",
        });
      }
    } finally {
      if (activeTurnAbort === controller) activeTurnAbort = null;
    }
  };

  const enqueueUserText = (userText: string) => {
    const trimmed = userText.trim();
    if (!trimmed || closed) return;
    interruptCurrentTurn();
    turnQueue = turnQueue.then(() => runUserTextTurn(trimmed));
  };

  const flushSpeechBuffer = () => {
    if (!speechChunks.length) return;
    const pcm = Buffer.concat(speechChunks);
    speechChunks = [];
    speechBytes = 0;

    turnQueue = turnQueue.then(async () => {
      if (closed) return;
      const voiceCfg = runtime.settings.get().voice;
      const transcript = await recognizePcm16k(pcm, undefined, {
        whisperCliPath: voiceCfg.whisperCliPath,
        whisperModelPath: voiceCfg.whisperModelPath,
      });
      if (transcript.trim() && !closed) {
        await runUserTextTurn(transcript);
      }
    });
  };

  const detachLive = runtime.attachLive({
    id: connectionId,
    say: (prompt) => {
      if (closed) return;
      turnQueue = turnQueue.then(async () => {
        if (closed) return;
        const controller = new AbortController();
        activeTurnAbort = controller;
        try {
          await speakText(prompt, controller.signal);
        } finally {
          if (activeTurnAbort === controller) activeTurnAbort = null;
        }
      });
    },
    interrupt: () => {
      interruptCurrentTurn();
    },
  });

  sendJson({ type: "status", status: "connected", mode: "local" });

  clientWs.on("message", (raw) => {
    if (closed) return;
    try {
      const msg = JSON.parse(raw.toString()) as {
        type?: string;
        text?: string;
        audio?: string;
        video?: string;
        event?: string;
      };
      if (msg.type === "conversationEvent") {
        if (msg.event === "user_started_speaking") {
          runtime.presence.recordVoice();
          runtime.onUserSpeech("start");
          interruptCurrentTurn();
          userSpeakingActive = true;
          // Preserve up to MAX_PREROLL_BYTES of the opening frames already received
          // right before `user_started_speaking` so first syllables are not clipped.
          while (speechBytes > MAX_PREROLL_BYTES && speechChunks.length > 1) {
            const dropped = speechChunks.shift();
            if (dropped) speechBytes -= dropped.length;
          }
        } else if (msg.event === "user_stopped_speaking") {
          userSpeakingActive = false;
          runtime.onUserSpeech("stop");
          flushSpeechBuffer();
        } else if (msg.event === "user_interrupted_unknown_ai") {
          interruptCurrentTurn();
        }
      } else if (typeof msg.audio === "string" && msg.audio) {
        const chunk = Buffer.from(msg.audio, "base64");
        if (chunk.length > 0 && speechBytes + chunk.length <= MAX_SPEECH_BUFFER_BYTES) {
          speechChunks.push(chunk);
          speechBytes += chunk.length;
          if (!userSpeakingActive) {
            while (speechBytes > MAX_PREROLL_BYTES && speechChunks.length > 1) {
              const dropped = speechChunks.shift();
              if (dropped) speechBytes -= dropped.length;
            }
          }
        }
      } else if (msg.type === "video" && typeof msg.video === "string" && msg.video) {
        lastVideoFrame = { data: msg.video, mimeType: "image/jpeg", at: Date.now(), source: "stream" };
      } else if (msg.type === "text" && typeof msg.text === "string" && msg.text.trim()) {
        runtime.presence.recordVoice();
        enqueueUserText(msg.text);
      }
    } catch {
      /* ignore malformed frame */
    }
  });

  clientWs.on("close", () => {
    closed = true;
    interruptCurrentTurn();
    detachLive();
    speechChunks = [];
    speechBytes = 0;
    onClose?.();
  });
}
