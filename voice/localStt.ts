import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const MIN_SPEECH_BUFFER_BYTES = 9_600; // 300ms minimum utterance
export const MIN_SPEECH_RMS = 0.006;

export interface LocalSttOptions {
  whisperCliPath?: string;
  whisperModelPath?: string;
}

export interface LocalSttStatus {
  activeEngine: "whisper_cli" | "windows_sapi" | "none";
  whisperCliPath: string;
  whisperModelPath: string;
  whisperCliExists: boolean;
  whisperModelExists: boolean;
  sapiAvailable: boolean;
}

export interface LocalSttDiagnosticResult {
  ok: boolean;
  engine: "whisper_cli" | "windows_sapi" | "none";
  transcript: string;
  rms: number;
  byteLength: number;
  latencyMs: number;
  loopback?: boolean;
}

/** Run an encoded PowerShell script reading UTF-8 input from stdin. */
export function runPowerShellStdin(
  script: string,
  stdinUtf8: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  if (process.platform !== "win32") {
    return Promise.reject(new Error("Windows SAPI local speech requires Windows."));
  }
  if (signal?.aborted) {
    return Promise.reject(new Error("Aborted"));
  }
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const child = execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 12 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return reject(err);
        resolve(stdout.trim());
      },
    );
    const onAbort = () => {
      try { child.kill(); } catch { /* ignore */ }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.once("exit", () => signal?.removeEventListener("abort", onAbort));
    child.stdin?.end(stdinUtf8, "utf8");
  });
}

/** Build a valid RIFF/WAVE container around raw signed 16-bit PCM frames. */
export function encodePcm16ToWav(pcmBuffer: Buffer, sampleRate = 16000, channels = 1): Buffer {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * 2;
  const blockAlign = channels * 2;
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcmBuffer.length, 40);
  return Buffer.concat([header, pcmBuffer]);
}

/** Root-mean-square normalized amplitude in [0, 1] for signed 16-bit PCM. */
export function pcmRmsEnergy(pcmBuffer: Buffer): number {
  const sampleCount = Math.floor(pcmBuffer.length / 2);
  if (sampleCount === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = pcmBuffer.readInt16LE(i * 2) / 32768;
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / sampleCount);
}

/** Auto-discover whisper-cli binary and ggml model path. */
export function resolveWhisperConfig(
  options: LocalSttOptions = {},
  searchDirs?: string[],
): { cliPath: string; modelPath: string } {
  let cliPath = (options.whisperCliPath || process.env.UNKNOWN_AI_WHISPER_CLI || "").trim();
  let modelPath = (options.whisperModelPath || process.env.UNKNOWN_AI_WHISPER_MODEL || "").trim();

  if (!cliPath || !modelPath) {
    const candidates = searchDirs ?? [
      process.env.UNKNOWN_AI_DATA_DIR ? path.join(process.env.UNKNOWN_AI_DATA_DIR, "whisper") : "",
      process.env.APPDATA ? path.join(process.env.APPDATA, "Unknown AI", "whisper") : "",
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "whisper") : "",
      path.join(process.cwd(), "whisper"),
      "C:\\tools\\whisper",
    ].filter(Boolean);

    const exeName = process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli";
    const modelPriority = [
      "ggml-base.en.bin",
      "ggml-base.bin",
      "ggml-small.en.bin",
      "ggml-small.bin",
      "ggml-tiny.en.bin",
      "ggml-tiny.bin",
    ];

    for (const dir of candidates) {
      if (!dir || !fs.existsSync(dir)) continue;
      if (!cliPath) {
        const exeCandidate = path.join(dir, exeName);
        if (fs.existsSync(exeCandidate)) cliPath = exeCandidate;
      }
      if (!modelPath) {
        for (const modelName of modelPriority) {
          const modelCandidate = path.join(dir, modelName);
          if (fs.existsSync(modelCandidate)) {
            modelPath = modelCandidate;
            break;
          }
        }
        if (!modelPath) {
          try {
            const entries = fs.readdirSync(dir).filter((name) => /\.(bin|gguf)$/i.test(name)).sort();
            const ggmlMatch = entries.find((name) => /^ggml-/i.test(name)) || entries[0];
            if (ggmlMatch) modelPath = path.join(dir, ggmlMatch);
          } catch {
            /* ignore unreadable candidate dir */
          }
        }
      }
      if (cliPath && modelPath) break;
    }
  }

  return { cliPath, modelPath };
}

/** Report active offline speech-recognition backend without spawning audio hardware. */
export function getLocalSttStatus(options: LocalSttOptions = {}): LocalSttStatus {
  const { cliPath, modelPath } = resolveWhisperConfig(options);
  const whisperCliExists = Boolean(cliPath && fs.existsSync(cliPath));
  const whisperModelExists = Boolean(modelPath && fs.existsSync(modelPath));
  const sapiAvailable = process.platform === "win32";
  const activeEngine = whisperCliExists && whisperModelExists
    ? "whisper_cli"
    : sapiAvailable
      ? "windows_sapi"
      : "none";
  return {
    activeEngine,
    whisperCliPath: cliPath,
    whisperModelPath: modelPath,
    whisperCliExists,
    whisperModelExists,
    sapiAvailable,
  };
}

async function recognizeViaWhisperCli(wav: Buffer, signal?: AbortSignal, options: LocalSttOptions = {}): Promise<string> {
  if (signal?.aborted) return "";
  const { cliPath, modelPath } = resolveWhisperConfig(options);
  if (!cliPath || !modelPath || !fs.existsSync(cliPath) || !fs.existsSync(modelPath)) return "";

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-whisper-"));
  const wavPath = path.join(tempDir, "turn.wav");
  fs.writeFileSync(wavPath, wav);
  try {
    return await new Promise<string>((resolve) => {
      const child = execFile(
        cliPath,
        ["-m", modelPath, "-f", wavPath, "--no-timestamps", "-nt"],
        { windowsHide: true, timeout: 12_000 },
        (err, stdout) => {
          if (err) return resolve("");
          resolve(stdout.replace(/\[[^\]]*\]/g, " ").replace(/\s+/g, " ").trim());
        },
      );
      const onAbort = () => {
        try { child.kill(); } catch { /* ignore */ }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      child.once("exit", () => signal?.removeEventListener("abort", onAbort));
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/** Recognize 16kHz 16-bit mono PCM speech locally via optional Whisper CLI or Windows SAPI. */
export async function recognizeLocalSpeechPcm16k(
  pcmBuffer: Buffer,
  signal?: AbortSignal,
  options: LocalSttOptions = {},
): Promise<string> {
  if (pcmBuffer.length < MIN_SPEECH_BUFFER_BYTES || pcmRmsEnergy(pcmBuffer) < MIN_SPEECH_RMS) {
    return "";
  }
  const wav = encodePcm16ToWav(pcmBuffer, 16000, 1);

  const whisperTranscript = await recognizeViaWhisperCli(wav, signal, options);
  if (whisperTranscript) return whisperTranscript;

  if (process.platform !== "win32") return "";
  const script = `
Add-Type -AssemblyName System.Speech
$b64 = [Console]::In.ReadToEnd().Trim()
if (-not $b64) { exit 0 }
$bytes = [Convert]::FromBase64String($b64)
$ms = New-Object System.IO.MemoryStream(,$bytes)
$rec = New-Object System.Speech.Recognition.SpeechRecognitionEngine
try {
  $rec.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
  $rec.SetInputToWaveStream($ms)
  $res = $rec.Recognize()
  if ($res -and $res.Text) { [Console]::Out.Write($res.Text) }
} finally {
  $rec.Dispose()
  $ms.Dispose()
}
`;
  try {
    return await runPowerShellStdin(script, wav.toString("base64"), 10_000, signal);
  } catch {
    return "";
  }
}

/** Linearly resample signed 16-bit mono PCM between sample rates. */
export function resamplePcm16(pcmBuffer: Buffer, fromRate: number, toRate: number): Buffer {
  const srcRate = Math.max(1, Math.round(fromRate));
  const dstRate = Math.max(1, Math.round(toRate));
  const srcCount = Math.floor(pcmBuffer.length / 2);
  if (srcCount === 0 || srcRate === dstRate) {
    return pcmBuffer.subarray(0, srcCount * 2);
  }
  const dstCount = Math.max(1, Math.round((srcCount * dstRate) / srcRate));
  const out = Buffer.alloc(dstCount * 2);
  const ratio = srcRate / dstRate;
  for (let i = 0; i < dstCount; i++) {
    const pos = i * ratio;
    const idx0 = Math.min(srcCount - 1, Math.floor(pos));
    const idx1 = Math.min(srcCount - 1, idx0 + 1);
    const frac = pos - idx0;
    const s0 = pcmBuffer.readInt16LE(idx0 * 2);
    const s1 = pcmBuffer.readInt16LE(idx1 * 2);
    const val = Math.max(-32768, Math.min(32767, Math.round(s0 + (s1 - s0) * frac)));
    out.writeInt16LE(val, i * 2);
  }
  return out;
}

/** Strip a RIFF/WAVE header if present and enforce even 16-bit sample length. */
export function extractPcm16FromPayload(buffer: Buffer): { pcm: Buffer; headerSampleRate?: number } {
  if (
    buffer.length >= 44
    && buffer.toString("ascii", 0, 4) === "RIFF"
    && buffer.toString("ascii", 8, 12) === "WAVE"
  ) {
    const sampleRate = buffer.readUInt32LE(24);
    const dataIdx = buffer.indexOf(Buffer.from("data", "ascii"), 12);
    if (dataIdx >= 12 && dataIdx + 8 <= buffer.length) {
      const pcm = buffer.subarray(dataIdx + 8);
      return { pcm: pcm.subarray(0, pcm.length - (pcm.length % 2)), headerSampleRate: sampleRate };
    }
    const pcm = buffer.subarray(44);
    return { pcm: pcm.subarray(0, pcm.length - (pcm.length % 2)), headerSampleRate: sampleRate };
  }
  return { pcm: buffer.subarray(0, buffer.length - (buffer.length % 2)) };
}
