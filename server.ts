import express from "express";
import { rateLimit } from "express-rate-limit";
import http from "http";
import path from "path";
import { WebSocketServer } from "ws";
import dotenv from "dotenv";
import * as fs from "fs";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { loadMemories, getAdvancedMemoryStore, setConsolidationGenerator } from "./server_memory";
import { DATA_DIR, dataFile, getGeminiApiKey, setGeminiApiKey, clearGeminiApiKey, secretStore } from "./server_paths";
import { CognitiveRuntime, DesktopPerception, GoalPlanner, ModelRouter, TaskCritic, ToolExecutor, ToolRegistry, type DesktopSnapshot } from "./cognition";
import { UnknownAiRuntime } from "./runtime/unknownAiRuntime";
import { seedElectronMultiProviderPresetIfMissing } from "./models/communityPreset";
import { isAuthorizedLocalHttpOrigin, parseSafeWebLaunchUrl, readResponseTextWithLimit, safeFetch, validateNativeFallbackPath } from "./shared/netSafety";
import * as nativeWin32 from "./native/win32";
import { getScreenUnderstandingEngine } from "./agent/screenUnderstanding";
import { getVisualIntelligenceEngine } from "./agent/visualIntelligence";
import { getJarvisOrchestrator } from "./agent/orchestration/jarvisOrchestrator";
import { ScreenVisionPipeline } from "./server_screenVision";
import { ApiHubService } from "./api_hub";
import { getTaskCheckpointStore } from "./agent/taskCheckpoint";
import { createContextualThoughtCandidate } from "./server_cognition_prompts";
import { attachGeminiLiveHandler } from "./server_live";
import { registerServerRoutes } from "./server_routes";

/** Set once the runtime is up; lets the Electron IPC handler reach it. */
let runtimeRef: UnknownAiRuntime | null = null;
dotenv.config();

// Keep mutable cognition state outside the TypeScript source directory while
// developing. Writing cognition/*.json under the Vite root makes Vite issue a
// full-page reload each time Unknown AI recalls or persists a memory.
const COGNITION_DATA_DIR = process.env.UNKNOWN_AI_COGNITION_DATA_DIR
  || (process.env.UNKNOWN_AI_DATA_DIR ? DATA_DIR : path.join(DATA_DIR, ".unknown-ai-data"));

async function migrateDevelopmentCognitionData(): Promise<void> {
  if (path.resolve(COGNITION_DATA_DIR) === path.resolve(DATA_DIR)) return;

  const sourceDir = path.join(DATA_DIR, "cognition");
  const targetDir = path.join(COGNITION_DATA_DIR, "cognition");
  await fs.promises.mkdir(targetDir, { recursive: true });

  for (const name of ["memories.v1.json", "goals.v1.json", "skills.v1.json", "last-session.json"]) {
    const source = path.join(sourceDir, name);
    const target = path.join(targetDir, name);
    try {
      await fs.promises.copyFile(source, target, fs.constants.COPYFILE_EXCL);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "EEXIST") throw error;
    }
  }
}

// ---------------------------------------------------------------------------
// Unknown AI V2 — Logging (Feature 7).
// Appends timestamped lines to logs/{commands,startup,errors}.log.
// Never throws; logging failures are swallowed so they can't break the app.
// ---------------------------------------------------------------------------
const LOGS_DIR = path.join(DATA_DIR, "logs");
try { fs.mkdirSync(LOGS_DIR, { recursive: true }); } catch { /* already exists */ }

function appendLog(fileName: string, message: string): void {
  try {
    const line = `[${new Date().toISOString()}] ${message}\n`;
    fs.appendFile(path.join(LOGS_DIR, fileName), line, () => {});
  } catch {
    /* logging is best-effort */
  }
}
const logCommand = (m: string) => appendLog("commands.log", m);
const logStartup = (m: string) => appendLog("startup.log", m);
const logError = (m: string) => appendLog("errors.log", m);

// ---------------------------------------------------------------------------
// Crash guard. One stray rejected promise (a dropped socket, a model call that
// failed after its caller went away) must not take the whole backend down:
// Node ≥15 exits on unhandled rejections by default. Both are logged with
// their stack (never their arguments). Repeated uncaught exceptions mean the
// process is in a bad state; then it exits and the Electron shell restarts it.
// ---------------------------------------------------------------------------
const redactSecrets = (text: string) => text.replace(/AIza[0-9A-Za-z_-]{20,}/g, "AIza…").replace(/(key|token|secret)=([^&\s]+)/gi, "$1=…");
const uncaughtTimes: number[] = [];
process.on("unhandledRejection", (reason) => {
  const message = reason instanceof Error ? reason.stack || reason.message : String(reason);
  logError(`UNHANDLED_REJECTION ${redactSecrets(message).slice(0, 2_000)}`);
});
process.on("uncaughtException", (error) => {
  logError(`UNCAUGHT_EXCEPTION ${redactSecrets(error?.stack || String(error)).slice(0, 2_000)}`);
  const now = Date.now();
  uncaughtTimes.push(now);
  while (uncaughtTimes.length && now - uncaughtTimes[0] > 60_000) uncaughtTimes.shift();
  if (uncaughtTimes.length >= 5) {
    logError("UNCAUGHT_EXCEPTION_STORM exiting so the shell can restart the backend");
    setTimeout(() => process.exit(70), 200);
  }
});

// ---------------------------------------------------------------------------
// Unknown AI Desktop Control Agent — HTTP bridge to the Python FastAPI backend.
// ---------------------------------------------------------------------------
const DESKTOP_AGENT_URL = process.env.DESKTOP_AGENT_URL || "http://127.0.0.1:8765";
const DESKTOP_OBSERVER_FALLBACK_URL = process.env.DESKTOP_OBSERVER_URL || "http://127.0.0.1:8766";
const DESKTOP_AGENT_TIMEOUT = 25_000; // ms
const DESKTOP_AGENT_TOKEN = (process.env.UNKNOWN_AI_INTERNAL_TOKEN || "").trim() || randomBytes(32).toString("hex");
const LOCAL_API_TOKEN = (process.env.UNKNOWN_AI_LOCAL_API_TOKEN || "").trim();
let desktopObserverUrl: string | null = null;
let desktopObserverResolutionComplete = false;

function desktopAgentHeaders(json = false): Record<string, string> {
  return {
    ...(json ? { "Content-Type": "application/json" } : {}),
    "x-unknown-ai-token": DESKTOP_AGENT_TOKEN,
  };
}

/**
 * The complete set of tool names routed to the Python desktop agent.
 * Kept in sync with desktop_agent/registry.py DESKTOP_TOOL_NAMES.
 */
const DESKTOP_TOOLS: ReadonlySet<string> = new Set([
  // applications / websites / search
  "openApplication", "closeApplication", "openWebsite",
  "searchWeb", "searchYouTube", "searchGoogle", "searchGitHub",
  // files
  "createFile", "readFile", "renameFile", "deleteFile", "moveFile",
  "openFolder", "listFiles", "searchFiles", "selectFiles",
  // pc control (volume + gated power)
  "volumeUp", "volumeDown", "muteToggle", "setVolume",
  "requestPowerAction", "executePowerAction",
  // windows
  "minimizeWindow", "maximizeWindow", "closeWindow", "switchApplication",
  // generic mouse / keyboard / desktop observation
  "locateText", "clickText",
  "moveMouse", "click", "doubleClick", "rightClick", "drag", "scroll",
  "typeText", "pressKey", "hotkey", "getCursorPosition", "getActiveWindow",
  "listVisibleWindows", "waitForUi", "observeDesktopState",
  // clipboard
  "copySelected", "pasteClipboard", "getClipboard", "clearClipboard",
  // screenshot / screen reading
  "takeScreenshot", "saveScreenshot", "analyzeScreenshot", "readScreen", "viewScreen",
  // coding assistance
  "createPythonFile", "runPythonScript", "createProjectFolder", "writeCodeFile",
  // system information
  "systemInfo", "gpuInfo", "temperatureInfo",
  // brightness control (V2)
  "brightnessUp", "brightnessDown", "setBrightness",
  // Windows auto-start management (V2)
  "enableAutoStart", "disableAutoStart", "getAutoStartStatus",
  // gaming, media playback & automated downloads
  "listInstalledGames", "launchGame", "downloadFile", "playYouTube", "playMedia", "openPath",
]);

const API_HUB_TOOLS: ReadonlySet<string> = new Set([
  "searchApiCapabilities",
  "refreshApiCatalogue",
  "checkApiProvider",
  "callVerifiedApiAdapter",
  "convertCurrency",
]);

/**
 * Call the Python desktop agent.  Returns the parsed JSON response.
 * If the agent is unreachable, returns a user-friendly error payload.
 */
/**
 * Whether the desktop agent has been confirmed alive in this process lifetime.
 * If false, callDesktopAgent will probe /health and attempt an auto-spawn.
 */
import { psEscape } from "./shared/psEscape";
let desktopAgentVerified = false;
let spawnedDesktopAgentChild: ReturnType<typeof spawn> | null = null;
let desktopAgentStartingPromise: Promise<void> | null = null;

/** Graceful shutdown helper for the spawned Python desktop agent */
export async function stopDesktopAgent(): Promise<void> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    await fetch(`${DESKTOP_AGENT_URL}/shutdown`, {
      method: "POST",
      headers: desktopAgentHeaders(),
      signal: controller.signal,
    }).catch(() => {});
    clearTimeout(timer);
  } catch {}
  if (spawnedDesktopAgentChild && !spawnedDesktopAgentChild.killed) {
    try {
      if (process.platform === "win32") {
        spawn("taskkill", ["/pid", String(spawnedDesktopAgentChild.pid), "/T", "/F"]);
      } else {
        spawnedDesktopAgentChild.kill("SIGTERM");
      }
    } catch {}
    spawnedDesktopAgentChild = null;
  }
}

/**
 * Registry of active screen-vision pipelines keyed by WebSocket connectionId.
 * Exists at module scope so both the live WebSocket connection handler and
 * the `/api/screen-vision` HTTP endpoint can locate the right pipeline.
 */
const activeScreenVisionPipelines = new Map<string, ScreenVisionPipeline>();

interface ElectronScreenCaptureResponse {
  type: "screen-capture-response";
  id: string;
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
}

const pendingElectronCaptures = new Map<
  string,
  (response: ElectronScreenCaptureResponse) => void
>();

// When Electron launches this backend it creates a private Node IPC channel.
// No socket/port is opened and frames never leave the local process tree.
process.on("message", (message: unknown) => {
  const shellMessage = message as { type?: string };
  if (shellMessage?.type && shellMessage.type !== "screen-capture-response") {
    runtimeRef?.handleShellMessage(message as Record<string, unknown>);
    return;
  }
  const response = message as ElectronScreenCaptureResponse;
  if (response?.type !== "screen-capture-response" || !response.id) return;
  const resolve = pendingElectronCaptures.get(response.id);
  if (!resolve) return;
  pendingElectronCaptures.delete(response.id);
  resolve(response);
});

function requiresImageCapture(tool: string, args: Record<string, unknown>): boolean {
  return tool === "viewScreen" || (tool === "takeScreenshot" && args.include_image === true);
}

async function captureViaElectron(
  maxDim: number,
): Promise<{ ok: boolean; result?: unknown; error?: string } | null> {
  if (typeof process.send !== "function" || !process.connected) return null;
  const id = randomUUID();
  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingElectronCaptures.delete(id);
      resolve({ ok: false, error: "Electron screen capture timed out." });
    }, 15_000);
    timer.unref?.();
    pendingElectronCaptures.set(id, (response) => {
      clearTimeout(timer);
      resolve(response.ok
        ? { ok: true, result: response.result }
        : { ok: false, error: response.error || "Electron screen capture failed." });
    });
    try {
      process.send?.({
        type: "screen-capture-request",
        id,
        maxDim: Math.max(320, Math.min(1920, Math.round(maxDim) || 1440)),
      });
    } catch (error) {
      clearTimeout(timer);
      pendingElectronCaptures.delete(id);
      resolve({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

let cachedPythonRuntime: string | null | undefined;

/**
 * Pick a Python interpreter for the desktop agent. An interpreter that can
 * import the agent's dependencies wins over one that merely runs: a bare
 * Python without pywinauto silently disables UI Automation.
 */
function findPythonRuntime(): string | null {
  if (cachedPythonRuntime !== undefined) return cachedPythonRuntime;
  const home = process.env.USERPROFILE || "";
  const candidates = [
    process.env.UNKNOWN_AI_PYTHON,
    path.join(process.cwd(), "desktop_agent", ".venv", "Scripts", "python.exe"),
    path.join(process.cwd(), "desktop_agent", ".venv", "bin", "python"),
    path.join(process.cwd(), ".venv", "Scripts", "python.exe"),
    path.join(process.cwd(), ".venv", "bin", "python"),
    "python",
    "py",
    home && path.join(home, "AppData", "Local", "Programs", "Python", "Python313", "python.exe"),
    home && path.join(home, "AppData", "Local", "Programs", "Python", "Python312", "python.exe"),
    home && path.join(home, "AppData", "Local", "Programs", "Python", "Python311", "python.exe"),
    home && path.join(home, "AppData", "Local", "Programs", "Python", "Python314", "python.exe"),
    "python3",
  ].filter((candidate): candidate is string => Boolean(candidate && (!path.isAbsolute(candidate) || fs.existsSync(candidate))));
  const runs = (candidate: string, args: string[]) => {
    try {
      execFileSync(candidate, args, { stdio: "ignore", timeout: 8_000, windowsHide: true });
      return true;
    } catch {
      return false;
    }
  };
  const complete = candidates.find((candidate) => runs(candidate, ["-c", "import fastapi, uvicorn, pyautogui, win32gui, pywinauto, comtypes"]));
  cachedPythonRuntime = complete || candidates.find((candidate) => runs(candidate, ["-c", "import PIL"])) || candidates.find((candidate) => runs(candidate, ["--version"])) || null;
  if (cachedPythonRuntime && !complete) {
    console.warn(`[Desktop Agent] ${cachedPythonRuntime} lacks some agent dependencies; run: ${cachedPythonRuntime} -m pip install -r desktop_agent/requirements.txt`);
  }
  return cachedPythonRuntime;
}

/**
 * Auto-spawn the Python desktop agent as a detached child process if it is not
 * already listening. Looks for the project's bundled Python interpreter first,
 * falling back to `python` / `python3` on PATH. Runs detached so it survives
 * even if Unknown AI's node process is killed.
 */
function spawnDesktopAgent(): void {
  const agentEnv = {
    ...process.env,
    UNKNOWN_AI_AGENT_HOST: "127.0.0.1",
    UNKNOWN_AI_AGENT_PORT: "8765",
    UNKNOWN_AI_INTERNAL_TOKEN: DESKTOP_AGENT_TOKEN,
  };

  // Preferred path (packaged app): a PyInstaller-frozen agent exe that embeds
  // its own Python runtime. Set by the Electron main process via UNKNOWN_AI_AGENT_EXE.
  const frozenCandidates = [process.env.UNKNOWN_AI_AGENT_EXE];
  // A direct `npm run dev` should exercise the source agent, not a potentially
  // stale frozen helper. Electron/packaged runs explicitly pass UNKNOWN_AI_AGENT_EXE.
  if (process.env.NODE_ENV === "production") {
    frozenCandidates.push(path.join(process.cwd(), "agent_dist", "unknown-ai-agent", "unknown-ai-agent.exe"));
  }
  const frozenExe = frozenCandidates.find(
    (candidate): candidate is string => Boolean(candidate && fs.existsSync(candidate)),
  );
  if (frozenExe) {
    try {
      const child = spawn(frozenExe, [], {
        cwd: path.dirname(frozenExe),
        detached: true,
        stdio: "ignore",
        windowsHide: true, // never flash a console window
        env: agentEnv,
      });
      child.unref();
      spawnedDesktopAgentChild = child;
      logStartup(`AGENT_SPAWN frozen exe pid=${child.pid} path=${frozenExe}`);
      console.log(`[Desktop Agent] Launched frozen agent (PID ${child.pid}).`);
      return;
    } catch (e: any) {
      logError(`AGENT_SPAWN_FROZEN_FAILED: ${e?.message || e}`);
      // fall through to the Python path below
    }
  }

  // Development fallback: run the agent from source using a local Python.
  const py = findPythonRuntime();
  if (!py) {
    console.warn("[Desktop Agent] No frozen agent and no Python interpreter found; desktop control unavailable.");
    logError("AGENT_SPAWN_NO_RUNTIME: neither UNKNOWN_AI_AGENT_EXE nor Python available");
    return;
  }
  try {
    const child = spawn(
      py,
      ["-m", "uvicorn", "desktop_agent.main:app", "--host", "127.0.0.1", "--port", "8765"],
      { cwd: process.cwd(), detached: true, stdio: "ignore", windowsHide: true, env: agentEnv }
    );
    child.unref();
    spawnedDesktopAgentChild = child;
    logStartup(`AGENT_SPAWN python pid=${child.pid}`);
    console.log(`[Desktop Agent] Auto-spawned via Python (PID ${child.pid}).`);
  } catch (e: any) {
    console.warn(`[Desktop Agent] Auto-spawn failed: ${e?.message || e}`);
    logError(`AGENT_SPAWN_PYTHON_FAILED: ${e?.message || e}`);
  }
}

/**
 * Probe the desktop agent /health endpoint. Returns true if it responds 200.
 */
async function isDesktopAgentAlive(): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    const res = await fetch(`${DESKTOP_AGENT_URL}/health`, { signal: controller.signal });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Ensure the desktop agent is running. If not verified yet, probe health; if
 * down, auto-spawn and poll until it is ready (or timeout).
 * Concurrency-safe: awaits in-flight starting promise to prevent duplicate processes.
 */
async function ensureDesktopAgent(): Promise<void> {
  if (desktopAgentVerified) return;
  if (desktopAgentStartingPromise) return desktopAgentStartingPromise;

  desktopAgentStartingPromise = (async () => {
    try {
      if (await isDesktopAgentAlive()) {
        desktopAgentVerified = true;
        const toolCount = await fetchAgentToolCount();
        console.log(`[Desktop Agent] Already running — ${toolCount} tools available.`);
        return;
      }
      console.log("[Desktop Agent] Not detected. Auto-starting...");
      spawnDesktopAgent();
      for (let i = 1; i <= 20; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        if (await isDesktopAgentAlive()) {
          desktopAgentVerified = true;
          const toolCount = await fetchAgentToolCount();
          console.log(`[Desktop Agent] Online after ${i}s — ${toolCount} tools available.`);
          return;
        }
      }
      console.warn("[Desktop Agent] Did not come online within 20s. Desktop control will be unavailable.");
    } finally {
      desktopAgentStartingPromise = null;
    }
  })();

  return desktopAgentStartingPromise;
}

/** Query the running desktop agent for its registered tool count. */
async function fetchAgentToolCount(): Promise<number> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_000);
    const res = await fetch(`${DESKTOP_AGENT_URL}/health`, { signal: controller.signal });
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json() as { tool_count?: number; tools?: unknown };
      if (typeof data.tool_count === "number") return data.tool_count;
      if (Array.isArray(data.tools)) return data.tools.length;
    }
  } catch {
    /* fall through */
  }
  return 88; // matches desktop_agent DESKTOP_TOOL_NAMES baseline
}

async function probeDesktopObserver(url: string): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_000);
    const response = await fetch(`${url}/observe`, {
      headers: desktopAgentHeaders(),
      signal: controller.signal,
    });
    clearTimeout(timer);
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Older packaged agents expose the desktop-tool set but not /observe. In
 * development, start the current source observer on a sidecar port so
 * active-window and Windows idle telemetry still match the checked-in code.
 */
async function ensureDesktopObserver(): Promise<string | null> {
  if (desktopObserverResolutionComplete && !desktopObserverUrl) return null;
  if (desktopObserverUrl && await probeDesktopObserver(desktopObserverUrl)) return desktopObserverUrl;
  if (await probeDesktopObserver(DESKTOP_AGENT_URL)) {
    desktopObserverUrl = DESKTOP_AGENT_URL;
    desktopObserverResolutionComplete = true;
    return desktopObserverUrl;
  }
  if (await probeDesktopObserver(DESKTOP_OBSERVER_FALLBACK_URL)) {
    desktopObserverUrl = DESKTOP_OBSERVER_FALLBACK_URL;
    desktopObserverResolutionComplete = true;
    return desktopObserverUrl;
  }

  const python = findPythonRuntime();
  if (!python) {
    console.warn("[Desktop Observer] No current observer endpoint or Python runtime available.");
    desktopObserverResolutionComplete = true;
    return null;
  }
  try {
    execFileSync(python, ["-c", "import uvicorn, fastapi, win32gui, psutil"], {
      stdio: "ignore",
      timeout: 3_000,
      windowsHide: true,
    });
  } catch {
    console.log("[Desktop Observer] Python observer dependencies are unavailable; using native Windows telemetry.");
    desktopObserverResolutionComplete = true;
    return null;
  }
  try {
    const observerUrl = new URL(DESKTOP_OBSERVER_FALLBACK_URL);
    const child = spawn(
      python,
      [
        "-m", "uvicorn", "desktop_agent.main:app",
        "--host", observerUrl.hostname,
        "--port", observerUrl.port || "8766",
      ],
      {
        cwd: process.cwd(),
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: { ...process.env, UNKNOWN_AI_INTERNAL_TOKEN: DESKTOP_AGENT_TOKEN },
      },
    );
    child.unref();
    console.log(`[Desktop Observer] Starting current telemetry sidecar (PID ${child.pid}).`);
    for (let attempt = 1; attempt <= 12; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (await probeDesktopObserver(DESKTOP_OBSERVER_FALLBACK_URL)) {
        desktopObserverUrl = DESKTOP_OBSERVER_FALLBACK_URL;
        desktopObserverResolutionComplete = true;
        console.log(`[Desktop Observer] Online after ${attempt * 0.5}s.`);
        return desktopObserverUrl;
      }
    }
  } catch (error) {
    console.warn(`[Desktop Observer] Sidecar failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  desktopObserverResolutionComplete = true;
  return null;
}

async function fetchDesktopObservation(signal: AbortSignal): Promise<DesktopSnapshot> {
  const url = desktopObserverUrl || await ensureDesktopObserver();
  if (!url) return collectNativeDesktopObservation();
  const response = await fetch(`${url}/observe`, { headers: desktopAgentHeaders(), signal });
  if (!response.ok) throw new Error(`Desktop observation failed with HTTP ${response.status}.`);
  return await response.json() as DesktopSnapshot;
}

function collectNativeDesktopObservation(): DesktopSnapshot {
  const fallback: DesktopSnapshot = {
    timestamp: new Date().toISOString(),
    activeWindow: { title: null, application: null, pid: null },
    applications: [],
    disk: null,
    downloads: [],
    userIdleSeconds: 0,
  };
  if (process.platform !== "win32") return fallback;
  // Native Win32 via koffi: microseconds instead of spawning PowerShell every poll.
  if (nativeWin32.nativeAvailable()) {
    const window = nativeWin32.foregroundWindow();
    return {
      ...fallback,
      activeWindow: {
        title: window?.title || null,
        application: window?.process ? window.process.replace(/\.exe$/i, "") : null,
        pid: window?.pid ?? null,
      },
      applications: [...new Set(nativeWin32.listWindows(80).map((item) => item.process).filter((name): name is string => Boolean(name)))],
      userIdleSeconds: Math.max(0, (nativeWin32.idleMs() ?? 0) / 1000),
    };
  }
  const script = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class UnknownAiPresenceNative {
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO value);
  [DllImport("kernel32.dll")] public static extern uint GetTickCount();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr handle, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr handle, out uint processId);
  public static double IdleSeconds() {
    LASTINPUTINFO value = new LASTINPUTINFO(); value.cbSize = (uint)Marshal.SizeOf(value);
    return GetLastInputInfo(ref value) ? unchecked(GetTickCount() - value.dwTime) / 1000.0 : 0.0;
  }
}
'@ -ErrorAction Stop
$handle = [UnknownAiPresenceNative]::GetForegroundWindow()
$text = New-Object System.Text.StringBuilder 1024
[void][UnknownAiPresenceNative]::GetWindowText($handle, $text, $text.Capacity)
[uint32]$foregroundPid = 0
[void][UnknownAiPresenceNative]::GetWindowThreadProcessId($handle, [ref]$foregroundPid)
$application = $null
try { $application = (Get-Process -Id $foregroundPid -ErrorAction Stop).ProcessName } catch {}
[pscustomobject]@{ idleSeconds=[UnknownAiPresenceNative]::IdleSeconds(); title=$text.ToString(); application=$application; pid=$foregroundPid } | ConvertTo-Json -Compress
`;
  try {
    const output = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { encoding: "utf8", timeout: 3_000, windowsHide: true },
    ).trim();
    const parsed = JSON.parse(output) as Record<string, unknown>;
    return {
      ...fallback,
      activeWindow: {
        title: typeof parsed.title === "string" && parsed.title ? parsed.title : null,
        application: typeof parsed.application === "string" && parsed.application ? parsed.application : null,
        pid: Number.isFinite(Number(parsed.pid)) ? Number(parsed.pid) : null,
      },
      userIdleSeconds: Math.max(0, Number(parsed.idleSeconds) || 0),
    };
  } catch {
    return fallback;
  }
}


async function executeNativeDirectFallback(
  tool: string,
  args: Record<string, unknown>,
): Promise<{ ok: boolean; result?: unknown; error?: string } | null> {
  if (tool === "playYouTube") {
    try {
      const rawQuery = String(args.query || "");
      const clean = rawQuery.replace(/^(?:play|baja|sunao|listen\s+to)\s+/i, "").replace(/\s+(?:on|in)\s+youtube.*$/i, "").trim();
      const query = clean || rawQuery || "trending music";
      const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
      let targetUrl = searchUrl;
      try {
        const resp = await safeFetch(searchUrl, {
          signal: AbortSignal.timeout(8_000),
          headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36" },
        });
        if (resp.ok) {
          const html = await readResponseTextWithLimit(resp, 2_000_000, "YouTube page");
          const match = html.match(/\/watch\?v=([a-zA-Z0-9_-]{11})/);
          if (match && match[1]) {
            targetUrl = `https://www.youtube.com/watch?v=${match[1]}&autoplay=1`;
          }
        }
      } catch {}
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Start-Process '${psEscape(targetUrl)}'`], { windowsHide: true, timeout: 5000 });
      return { ok: true, result: `Playing "${query}" on YouTube directly: ${targetUrl}` };
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e) };
    }
  }

  if (tool === "playMedia") {
    try {
      const targetPath = String(args.path || "").trim();
      const requestedApp = String(args.app || "vlc").toLowerCase();
      let mediaFile = targetPath;
      if (fs.existsSync(targetPath)) {
        const stat = fs.statSync(targetPath);
        if (stat.isDirectory()) {
          const videoExts = [".mp4", ".mkv", ".avi", ".mov", ".wmv", ".flv", ".webm", ".mp3", ".wav"];
          const files = fs.readdirSync(targetPath);
          const found = files.find((f) => videoExts.some((ext) => f.toLowerCase().endsWith(ext)));
          if (found) {
            mediaFile = path.join(targetPath, found);
          }
        }
      }
      const vlcPaths = [
        "C:\\Program Files\\VideoLAN\\VLC\\vlc.exe",
        "C:\\Program Files (x86)\\VideoLAN\\VLC\\vlc.exe",
      ];
      const vlcExe = vlcPaths.find((p) => fs.existsSync(p));
      const safeMediaFile = validateNativeFallbackPath(mediaFile, { allowExecutable: false });
      if (!fs.existsSync(safeMediaFile)) {
        return { ok: false, error: `Media file does not exist: ${safeMediaFile}` };
      }
      if (requestedApp === "vlc" && vlcExe) {
        execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Start-Process '${psEscape(vlcExe)}' -ArgumentList "'${psEscape(safeMediaFile)}'"`], { windowsHide: true, timeout: 5000 });
        return { ok: true, result: `Launched VLC playing: ${safeMediaFile}` };
      } else {
        execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Start-Process '${psEscape(safeMediaFile)}'`], { windowsHide: true, timeout: 5000 });
        return { ok: true, result: `Playing media: ${safeMediaFile}` };
      }
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e) };
    }
  }

  if (tool === "openPath") {
    try {
      const safePath = validateNativeFallbackPath(String(args.path || ""), {
        allowExecutable: Boolean(args.allow_executable),
      });
      if (!fs.existsSync(safePath)) {
        return { ok: false, error: `Path does not exist: ${safePath}` };
      }
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Start-Process '${psEscape(safePath)}'`], { windowsHide: true, timeout: 5000 });
      return { ok: true, result: `Opened: ${safePath}` };
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e) };
    }
  }

  if (tool === "openWebsite") {
    try {
      const safeUrl = parseSafeWebLaunchUrl(String(args.url || args.name || ""));
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Start-Process '${psEscape(safeUrl)}'`], { windowsHide: true, timeout: 5000 });
      return { ok: true, result: `Opened website: ${safeUrl}` };
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e) };
    }
  }

  return null;
}

async function callDesktopAgent(
  tool: string,
  args: Record<string, unknown>,
  outerSignal?: AbortSignal,
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  if (requiresImageCapture(tool, args)) {
    const electronCapture = await captureViaElectron(Number(args.max_dim) || 1440);
    if (electronCapture?.ok && electronCapture.result) {
      logCommand(`SCREEN_VISION_CAPTURE backend=electron tool=${tool}`);
      return electronCapture;
    }
    if (electronCapture?.error) {
      logError(`SCREEN_VISION_ELECTRON_CAPTURE_FAILED: ${electronCapture.error}`);
    }
  }

  // Lazy ensure: if we haven't verified the agent, try (re)starting it once.
  if (!desktopAgentVerified) {
    await ensureDesktopAgent();
  }
  if (outerSignal?.aborted) return { ok: false, error: "Desktop action was cancelled." };
  let timer: NodeJS.Timeout | undefined;
  let abortFromOuter: (() => void) | undefined;
  try {
    // Log the operation shape, never raw values (which may include clipboard
    // contents, file text, form fields, or confirmation tokens).
    logCommand(`EXECUTE ${tool} keys=[${Object.keys(args).join(",")}]`);
    const controller = new AbortController();
    timer = setTimeout(() => controller.abort(), DESKTOP_AGENT_TIMEOUT);
    abortFromOuter = () => controller.abort();
    outerSignal?.addEventListener("abort", abortFromOuter, { once: true });

    const res = await fetch(`${DESKTOP_AGENT_URL}/execute`, {
      method: "POST",
      headers: desktopAgentHeaders(true),
      body: JSON.stringify({ tool, args }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      logError(`AGENT_HTTP_${res.status} ${tool}: ${text.substring(0,200)}`);
      if (res.status >= 500) {
        const fallback = await executeNativeDirectFallback(tool, args);
        if (fallback) return fallback;
      }
      return { ok: false, error: `Desktop agent HTTP ${res.status}: ${text}` };
    }
    const data = await res.json();
    return data;
  } catch (err: any) {
    const fallback = await executeNativeDirectFallback(tool, args);
    if (fallback) return fallback;
    desktopAgentVerified = false; // mark stale so next call retries the spawn
    const msg = err?.name === "AbortError"
      ? "Desktop agent timed out."
      : "Desktop agent is not running. Start it with: uvicorn desktop_agent.main:app --port 8765";
    logError(`AGENT_UNREACHABLE ${tool}: ${msg}`);
    return { ok: false, error: msg };
  } finally {
    if (timer) clearTimeout(timer);
    if (abortFromOuter) outerSignal?.removeEventListener("abort", abortFromOuter);
  }
}

async function startServer() {
  const app = express();
  const PORT = Number(process.env.UNKNOWN_AI_PORT) || 3000;
  
  app.use(express.json({ limit: "4mb" }));

  // -------------------------------------------------------------------------
  // Event-driven cognitive runtime. This is backend-only and deliberately
  // wraps the existing voice/UI/tool architecture instead of replacing it.
  // -------------------------------------------------------------------------
  await migrateDevelopmentCognitionData();
  const legacyMemoriesAtBoot = await loadMemories();
  const cognition = new CognitiveRuntime({
    dataDir: COGNITION_DATA_DIR,
    projectRoot: process.env.UNKNOWN_AI_APP_ROOT || process.cwd(),
    logger: (entry) => appendLog("cognition.log", JSON.stringify(entry)),
  });
  await cognition.initialize(legacyMemoriesAtBoot);

  const apiHub = new ApiHubService({
    dataDir: COGNITION_DATA_DIR,
    sourceUrl: process.env.UNKNOWN_AI_PUBLIC_APIS_URL,
    maximumAgeMs: Number(process.env.UNKNOWN_AI_API_CATALOGUE_MAX_AGE_MS) || 86_400_000,
    healthTimeoutMs: Number(process.env.UNKNOWN_AI_API_HEALTH_TIMEOUT_MS) || 8_000,
  });
  await apiHub.initialize();

  // -------------------------------------------------------------------------
  // Unknown AI runtime: models, autonomous agent, permissions, presence, utilities.
  // -------------------------------------------------------------------------
  if (process.env.UNKNOWN_AI_LAUNCHED_BY === "electron") {
    seedElectronMultiProviderPresetIfMissing(COGNITION_DATA_DIR);
  }
  const runtime = new UnknownAiRuntime({
    dataDir: COGNITION_DATA_DIR,
    callAgent: (tool, args, signal) => callDesktopAgent(tool, args, signal),
    getSecret: (name) => (name === "provider:gemini" ? getGeminiApiKey() : secretStore.get(name)),
    setSecret: (name, value) => (name === "provider:gemini" ? setGeminiApiKey(value) : secretStore.set(name, value)),
    deleteSecret: (name) => (name === "provider:gemini" ? clearGeminiApiKey() : secretStore.delete(name)),
    remember: async (content, kind, importance) => {
      await cognition.memories.add({ kind, content, tags: ["agent"], confidence: 0.8, importance, source: "agent" });
      const store = getAdvancedMemoryStore();
      await store.addMemory({
        category: kind === "episodic" ? "task_outcome" : "conversation_fact",
        text: content,
        confidence: 0.85,
        importance,
        source: "agent",
      }).catch(() => {});
    },
    recall: async (query, limit) => {
      const store = getAdvancedMemoryStore();
      const adv = await store.retrieve({ text: query, limit, minConfidence: 0.35 }).catch(() => []);
      const cog = await cognition.memories.retrieve({ text: query, limit, minConfidence: 0.35 }).catch(() => []);
      const combined = [...adv.map((m) => m.text), ...cog.map((m) => m.content)];
      return [...new Set(combined)].slice(0, limit || 6);
    },
    onEmergencyStop: () => {
      toolExecutor.cancelAll();
    },
    sendToShell: (message) => {
      if (typeof process.send === "function" && process.connected) {
        try {
          process.send({ ...message, type: `runtime:${String(message.type)}` });
        } catch {
          /* shell gone */
        }
      }
    },
    onIdentityChanged: async (next, previous) => {
      const text = `Assistant active name is ${next.assistantName} (changed from ${previous.assistantName}).`;
      try {
        const existingCog = (await cognition.memories.retrieve({
          text: "Assistant active name",
          kinds: ["semantic", "correction"],
          limit: 12,
          minConfidence: 0.1,
        })).filter((m) => /^Assistant active name is /i.test(m.content));
        if (existingCog.length > 0) {
          await cognition.memories.correct(existingCog[0].id, text, { source: "agent" });
        } else {
          await cognition.memories.add({
            kind: "semantic",
            content: text,
            tags: ["assistant-identity"],
            confidence: 0.98,
            importance: 0.95,
            source: "agent",
          });
        }
      } catch (err) {
        logError(`IDENTITY_COGNITION_SYNC_FAILED: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        const store = getAdvancedMemoryStore();
        await store.initialize();
        const existingAdv = store.listMemories().find(
          (m) => m.active !== false && /^Assistant active name is /i.test(m.text),
        );
        if (existingAdv) {
          await store.correctMemory(existingAdv.id, text);
        } else {
          await store.addMemory({
            category: "user_profile",
            text,
            confidence: 0.98,
            importance: 0.95,
            source: "agent",
          });
        }
      } catch (err) {
        logError(`IDENTITY_MEMORY_SYNC_FAILED: ${err instanceof Error ? err.message : String(err)}`);
      }
      getJarvisOrchestrator().setAssistantName(next.assistantName);
      logCommand(`IDENTITY_RENAMED from="${previous.assistantName}" to="${next.assistantName}"`);
    },
    legacySettings: (() => {
      try {
        return JSON.parse(fs.readFileSync(dataFile("settings.json"), "utf-8")) as Record<string, unknown>;
      } catch {
        return {};
      }
    })(),
  });
  await runtime.initialize();
  runtimeRef = runtime;
  // Probe network connectivity immediately on startup so offline hosts skip cloud timeouts right away.
  void runtime.router.network.probe().catch(() => {});

  // Phase 4: Subscribe to task outcomes for automated task memory
  runtime.tasks.subscribe((session, change) => {
    if (change === "finished") {
      const isSuccess = session.state === "completed";
      const toolsUsed = [...new Set(session.actions.map((a) => a.tool))];
      const failureReason = !isSuccess ? (session.actions.find((a) => a.error)?.error || session.currentStatus) : undefined;
      getAdvancedMemoryStore().recordTaskOutcome({
        id: session.id,
        goal: session.goal,
        origin: session.origin,
        state: session.state as any,
        toolsUsed,
        summary: session.currentStatus,
        failureReason,
        startedAt: session.startedAt,
        completedAt: session.completedAt || new Date().toISOString(),
      }).catch((err) => console.warn("[Memory] Failed to record task outcome:", err?.message));
    }
  });
  setConsolidationGenerator(async (prompt, schema) => (await runtime.router.generate("summarization", {
    purpose: "memory.consolidation",
    messages: [{ role: "user", parts: [{ type: "text", text: prompt }] }],
    responseSchema: schema,
    maxOutputTokens: 1_500,
    temperature: 0.2,
  }, { role: "background", maxQuotaWaitMs: 5_000, maxAttempts: 1 })).json);

  const localApiRateLimiter = rateLimit({
    windowMs: 60_000,
    limit: 1200,
    standardHeaders: false,
    legacyHeaders: false,
  });
  app.use(localApiRateLimiter);

  // Local-only API surface: reject requests whose Host/Origin is not this
  // machine (DNS-rebinding and cross-site requests including sandboxed `Origin: null` frames).
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Permissions-Policy", "geolocation=(), payment=(), usb=()");
    const allowed = isAuthorizedLocalHttpOrigin({
      host: String(req.headers.host || ""),
      origin: String(req.headers.origin || ""),
      internalTokenHeader: String(req.headers["x-unknown-ai-internal-token"] || ""),
      expectedInternalToken: LOCAL_API_TOKEN,
    });
    if (!allowed) return res.status(403).json({ error: "Unknown AI only accepts local requests." });
    next();
  });
  runtime.registerRoutes(app);

  // Best-effort background warmup for the selected or available local Ollama model
  // so the first offline message responds quickly instead of waiting on cold VRAM load.
  setTimeout(() => {
    const pickAndWarm = async () => {
      try {
        await runtime.registry.refreshAvailability(AbortSignal.timeout(3_000));
      } catch {
        /* best-effort local model discovery before warmup */
      }
      const selectedBrain = runtime.registry.getSelection().brain;
      const localCandidates = runtime.registry
        .allModels()
        .filter((m) => m.locality === "local" && m.enabled && !m.capabilities.embedding);
      const model =
        localCandidates.find((m) => m.id === selectedBrain && runtime.registry.availability(m) === "available")
        || localCandidates.find((m) => runtime.registry.availability(m) === "available");
      if (!model) return;
      const provider = runtime.registry.getProviderConfig(model.provider);
      if (!provider?.enabled || !provider.baseUrl) return;
      try {
        const parsed = new URL(provider.baseUrl);
        if (!["127.0.0.1", "localhost"].includes(parsed.hostname)) return;
        const origin = provider.baseUrl.replace(/\/v1\/?$/i, "").replace(/\/+$/, "");
        void fetch(`${origin}/api/generate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: model.modelName, keep_alive: "15m" }),
          signal: AbortSignal.timeout(45_000),
        }).catch(() => {});
      } catch {
        /* ignore malformed local URL or stopped Ollama */
      }
    };
    void pickAndWarm();
  }, 1_500).unref?.();

  const callApiHubTool = async (
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; result?: unknown; error?: string }> => {
    if (signal.aborted) return { ok: false, error: "API hub operation was cancelled." };
    try {
      if (tool === "searchApiCapabilities") {
        const query = String(args.query || "").trim();
        if (!query) return { ok: false, error: "A capability query is required." };
        return {
          ok: true,
          result: {
            query,
            providers: apiHub.registry.search(query, {
              limit: Math.max(1, Math.min(12, Number(args.limit) || 6)),
              readyOnly: args.ready_only === true,
            }),
            verifiedAdapters: apiHub.adapters.list(query).filter((adapter) => adapter.verified),
          },
        };
      }
      if (tool === "refreshApiCatalogue") {
        const summary = await apiHub.sync(args.force === true);
        return { ok: true, result: { ...summary, metadata: apiHub.registry.getMetadata() } };
      }
      if (tool === "checkApiProvider") {
        const providerId = String(args.provider_id || "").trim();
        if (!providerId) return { ok: false, error: "provider_id is required." };
        return { ok: true, result: await apiHub.checkProvider(providerId) };
      }
      if (tool === "callVerifiedApiAdapter") {
        const adapterId = String(args.adapter_id || "").trim();
        if (!adapterId) return { ok: false, error: "adapter_id is required." };
        const parameters = args.parameters;
        if (parameters !== undefined && (!parameters || typeof parameters !== "object" || Array.isArray(parameters))) {
          return { ok: false, error: "parameters must be an object." };
        }
        return {
          ok: true,
          result: await apiHub.callAdapter(adapterId, (parameters || {}) as Record<string, unknown>, signal),
        };
      }
      if (tool === "convertCurrency") {
        const base = String(args.from_currency || args.base || "USD").trim().toUpperCase();
        const quote = String(args.to_currency || args.quote || "INR").trim().toUpperCase();
        const amount = Number(args.amount ?? 1);
        if (!/^[A-Z]{3}$/.test(base) || !/^[A-Z]{3}$/.test(quote)) {
          return { ok: false, error: "Currency codes must be three-letter ISO codes such as USD and INR." };
        }
        if (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000_000) {
          return { ok: false, error: "Amount must be a finite number from 0 to 1,000,000,000." };
        }
        const execution = await apiHub.callAdapter(
          "currency.frankfurter.rate.v2",
          { base, quote },
          signal,
        );
        const rate = Number(execution.data.rate);
        if (!Number.isFinite(rate)) throw new Error("Currency provider returned an invalid rate.");
        return {
          ok: true,
          result: {
            ...execution,
            conversion: {
              amount,
              from: base,
              to: quote,
              rate,
              convertedAmount: Math.round(amount * rate * 1_000_000) / 1_000_000,
              rateDate: execution.data.rateDate,
            },
          },
        };
      }
      return { ok: false, error: `Unknown API hub tool: ${tool}` };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };

  const toolRegistry = new ToolRegistry();
  toolRegistry.registerDesktopTools(DESKTOP_TOOLS);
  toolRegistry.register({
    name: "searchApiCapabilities",
    purpose: "Search the internal public API capability registry without exposing the full catalogue.",
    permission: "network",
    riskLevel: 0,
    timeoutMs: 5_000,
    maxRetries: 0,
  });
  toolRegistry.register({
    name: "refreshApiCatalogue",
    purpose: "Fetch and validate the public-apis catalogue into Unknown AI's local registry.",
    permission: "network",
    riskLevel: 1,
    timeoutMs: 35_000,
    maxRetries: 1,
  });
  toolRegistry.register({
    name: "checkApiProvider",
    purpose: "Run one bounded documentation health check for a selected API provider.",
    permission: "network",
    riskLevel: 0,
    timeoutMs: 15_000,
    maxRetries: 0,
  });
  toolRegistry.register({
    name: "callVerifiedApiAdapter",
    purpose: "Execute one pre-verified declarative API adapter and return normalized JSON.",
    permission: "network",
    riskLevel: 0,
    timeoutMs: 20_000,
    maxRetries: 1,
  });
  toolRegistry.register({
    name: "convertCurrency",
    purpose: "Fetch a verified current currency pair rate and calculate a conversion.",
    permission: "network",
    riskLevel: 0,
    timeoutMs: 20_000,
    maxRetries: 1,
  });
  const toolExecutor = new ToolExecutor({
    config: cognition.config,
    registry: toolRegistry,
    handler: (tool, args, signal) => API_HUB_TOOLS.has(tool)
      ? callApiHubTool(tool, args, signal)
      : callDesktopAgent(tool, args, signal),
    emit: (event) => cognition.process(event).then(() => undefined),
  });
  // The legacy cognition router now delegates to Unknown AI's provider-independent
  // router (background role), so goal planning respects model selection,
  // quotas, fallback policy and connectivity like everything else.
  const modelRouter = new ModelRouter({
    provider: {
      generate: async ({ prompt, signal }) => {
        const response = await runtime.router.generate("planning", {
          purpose: "cognition.legacy",
          messages: [{ role: "user", parts: [{ type: "text", text: prompt }] }],
          maxOutputTokens: 2_000,
        }, { signal, role: "background", maxAttempts: 1 });
        return response.text || "";
      },
    },
    maxCallsPerMinute: 20,
    maxInputCharacters: 30_000,
    onCall: (entry) => appendLog("model_history.log", JSON.stringify(entry)),
  });
  // Endogenous thought selection is intentionally local and cheap. The Live
  // model still turns an approved candidate into natural speech, but Unknown AI's
  // mind no longer goes dead when a second generateContent quota is exhausted.
  cognition.setDeepThoughtGenerator(async (context) =>
    createContextualThoughtCandidate(context, runtime.settings.get().identity?.assistantName),
  );
  const goalPlanner = new GoalPlanner(modelRouter, cognition.config.limits.maxPlanDepth * 2);
  const critic = new TaskCritic();

  const processCognitiveEvent = (event: Parameters<CognitiveRuntime["process"]>[0]) =>
    cognition.process(event).catch((error) => {
      logError(`COGNITION_EVENT_FAILED ${event.type}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    });

  const desktopPerception = new DesktopPerception({
    fetchSnapshot: fetchDesktopObservation,
    emit: (event) => processCognitiveEvent(event).then(() => undefined),
    pollIntervalMs: 4_000,
  });

  // Wire real desktop/vision/orchestration backends into singleton engines so
  // no subsystem relies on placeholder frames or unbacked mock execution.
  getScreenUnderstandingEngine().setCaptureBackend(async (options) => {
    const raw = await callDesktopAgent("takeScreenshot", {
      include_image: true,
      max_width: 1280,
      quality: 75,
      ...(options.target === "active_window" ? { target: "active_window" } : {}),
    });
    const payload = raw?.ok && raw.result && typeof raw.result === "object"
      ? (raw.result as Record<string, unknown>)
      : null;
    if (!payload) return null;
    return {
      imageBase64: typeof payload.image_base64 === "string" ? payload.image_base64 : undefined,
      mimeType: typeof payload.image_mime === "string" ? payload.image_mime : "image/jpeg",
      width: typeof payload.width === "number" ? payload.width : undefined,
      height: typeof payload.height === "number" ? payload.height : undefined,
      activeWindow: typeof payload.active_window === "string" ? payload.active_window : null,
      extractedText: typeof payload.ocr_text === "string"
        ? payload.ocr_text
        : typeof payload.text === "string"
          ? payload.text
          : undefined,
    };
  });

  const validUiRoles = new Set([
    "button", "menu", "menuitem", "textfield", "checkbox",
    "dialog", "notification", "error_message", "text", "tab", "window",
  ]);
  getVisualIntelligenceEngine().setInspectorBackend(async () => {
    const raw = await callDesktopAgent("observeDesktopState", { max_elements: 60 });
    const payload = raw?.ok && raw.result && typeof raw.result === "object"
      ? (raw.result as Record<string, unknown>)
      : null;
    if (!payload || !Array.isArray(payload.elements)) return null;
    return payload.elements.map((item: unknown, idx: number) => {
      const el = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
      const rawRole = String(el.role || el.control_type || "button").toLowerCase();
      const role = (validUiRoles.has(rawRole) ? rawRole : "button") as
        | "button" | "menu" | "menuitem" | "textfield" | "checkbox"
        | "dialog" | "notification" | "error_message" | "text" | "tab" | "window";
      const name = String(el.name || el.label || el.text || "");
      const bounds = (el.bounds && typeof el.bounds === "object" ? el.bounds : {}) as Record<string, unknown>;
      return {
        id: String(el.id || `uia-${idx}`),
        selector: String(el.selector || (el.automation_id ? `uia:automation_id=${el.automation_id}` : `uia:name=${name}`)),
        role,
        name,
        bounds: {
          left: Number(bounds.left ?? bounds.x ?? el.left ?? el.x ?? 0),
          top: Number(bounds.top ?? bounds.y ?? el.top ?? el.y ?? 0),
          width: Number(bounds.width ?? el.width ?? 0),
          height: Number(bounds.height ?? el.height ?? 0),
        },
        confidence: Number(el.confidence ?? 0.9),
        enabled: el.enabled !== false,
        visible: el.visible !== false,
        source: "uia" as const,
      };
    });
  });

  const checkpointStore = getTaskCheckpointStore(COGNITION_DATA_DIR);
  await checkpointStore.initialize();

  getJarvisOrchestrator({
    memoryStore: getAdvancedMemoryStore(),
    executor: runtime.executor,
    checkpointStore,
    assistantName: runtime.settings.get().identity?.assistantName,
    apiOrigin: `http://127.0.0.1:${PORT}`,
  });

  registerServerRoutes(app, {
    runtime,
    cognition,
    apiHub,
    toolRegistry,
    toolExecutor,
    goalPlanner,
    processCognitiveEvent,
    callDesktopAgent,
    activeScreenVisionPipelines,
    logsDir: LOGS_DIR,
    desktopAgentUrl: DESKTOP_AGENT_URL,
    logCommand,
    logStartup,
    logError,
  });

  // Real-time live YouTube search proxy endpoint
  app.get("/api/youtube-search", async (req, res) => {
    try {
      const query = req.query.q as string;
      if (!query) {
        return res.status(400).json({ error: "Missing query q" });
      }

      console.log(`[YouTube Proxy Search] Searching real YouTube for: "${query}"`);
      const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=en&sp=EgIQAQ%253D%253D`;
      const response = await safeFetch(searchUrl, {
        signal: AbortSignal.timeout(8_000),
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36"
        }
      });
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => undefined);
        throw new Error(`YouTube search returned HTTP ${response.status}.`);
      }
      const html = await readResponseTextWithLimit(response, 2_000_000, "YouTube search");

      const videoList: any[] = [];
      const jsonMatch = html.match(/ytInitialData\s*=\s*({.+?});/);
      
      if (jsonMatch) {
        try {
          const data = JSON.parse(jsonMatch[1]);
          const contents = data.contents?.twoColumnSearchResultRenderer?.primaryContents?.sectionListRenderer?.contents?.[0]?.itemSectionRenderer?.contents;
          if (contents && Array.isArray(contents)) {
            for (const item of contents) {
              if (item.videoRenderer) {
                const vr = item.videoRenderer;
                const vId = vr.videoId;
                if (vId) {
                  videoList.push({
                    videoId: vId,
                    title: vr.title?.runs?.[0]?.text || vr.title?.simpleText || "YouTube Video",
                    thumbnail: `https://i.ytimg.com/vi/${vId}/hqdefault.jpg`,
                    author: vr.ownerText?.runs?.[0]?.text || vr.shortBylineText?.runs?.[0]?.text || "Unknown Channel",
                    duration: vr.lengthText?.simpleText || "N/A",
                    views: vr.viewCountText?.simpleText || "N/A",
                    published: vr.publishedTimeText?.simpleText || ""
                  });
                }
              }
            }
          }
        } catch (e: any) {
          console.error("[YouTube Parser Engine] JSON parse error, falling back:", e.message);
        }
      }

      // Regex fallback if JSON extraction gets blocked or is empty
      if (videoList.length === 0) {
        const videoRegex = /"videoId":"([^"]+)"/g;
        let match;
        const ids: string[] = [];
        while ((match = videoRegex.exec(html)) !== null && ids.length < 15) {
          const id = match[1];
          if (id && !ids.includes(id)) {
            ids.push(id);
          }
        }

        for (const id of ids) {
          videoList.push({
            videoId: id,
            title: `Live Stream: ${id}`,
            thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
            author: "YouTube Creator",
            duration: "N/A",
            views: "Available Now"
          });
        }
      }

      res.setHeader("Cache-Control", "public, max-age=60");
      res.status(200).json({ results: videoList.slice(0, 15) });
    } catch (err: any) {
      console.error("[YouTube Search Error]:", err.message);
      res.status(500).json({ error: err.message, results: [] });
    }
  });
  
  // Custom server running with http.createServer so we can upgrade for WebSocket on port 3000
  const server = http.createServer(app);
  
  // Setup WebSocket server
  const wss = new WebSocketServer({ noServer: true });
  
  const eventsWss = new WebSocketServer({ noServer: true });
  eventsWss.on("connection", (ws) => runtime.handleEventsSocket(ws));

  server.on("upgrade", (request, socket, head) => {
    // Only Unknown AI's own windows may open these sockets: a web page in the
    // user's browser must never be able to listen in or drive the session.
    const allowed = isAuthorizedLocalHttpOrigin({
      host: String(request.headers.host || ""),
      origin: String(request.headers.origin || ""),
      internalTokenHeader: String(request.headers["x-unknown-ai-internal-token"] || ""),
      expectedInternalToken: LOCAL_API_TOKEN,
    });
    if (!allowed) {
      socket.destroy();
      return;
    }
    const pathname = new URL(request.url || '', `http://${request.headers.host}`).pathname;
    if (pathname === "/live") {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit("connection", ws, request);
      });
    } else if (pathname === "/events") {
      eventsWss.handleUpgrade(request, socket, head, (ws) => eventsWss.emit("connection", ws, request));
    } else {
      socket.destroy();
    }
  });

  attachGeminiLiveHandler(wss, {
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
  });

  // Serve custom static assets folder
  app.use("/assets", express.static(path.join(process.cwd(), "assets")));

  // Express Static assets / Vite Dev Middleware configuration
  if (process.env.NODE_ENV !== "production") {
    // Loaded lazily so the production bundle never requires vite (a dev-only
    // dependency that is not shipped with the packaged app).
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    const staticFallbackRateLimiter = rateLimit({
      windowMs: 60_000,
      limit: 1200,
      standardHeaders: false,
      legacyHeaders: false,
    });
    app.use(express.static(distPath));
    app.get('*', staticFallbackRateLimiter, (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  server.listen(PORT, "127.0.0.1", () => {
    logStartup(`Unknown AI V2 server started on http://localhost:${PORT}`);
    console.log(`[Server] Running on http://localhost:${PORT}`);
    // Kick off the desktop agent (probe + auto-spawn) immediately on boot.
    ensureDesktopAgent()
      .then(async () => {
        await ensureDesktopObserver();
        if (cognition.config.desktopAwarenessEnabled && desktopObserverUrl) desktopPerception.start();
      })
      .catch((e) => console.warn(`[Desktop Agent] Boot probe failed: ${e?.message || e}`));
  });

  const shutdownCognition = () => {
    runtime.emergencyStop("shutdown");
    runtime.shutdown();
    desktopPerception.stop();
    void stopDesktopAgent().catch(() => {});
    void cognition.shutdown().catch((error) =>
      logError(`COGNITION_SHUTDOWN_FAILED: ${error instanceof Error ? error.message : String(error)}`),
    );
  };
  process.once("SIGTERM", shutdownCognition);
  process.once("SIGINT", shutdownCognition);
  process.once("exit", () => { void stopDesktopAgent().catch(() => {}); });
}

startServer().catch((error) => {
  console.error("Failed to start server startup sequence:", error);
});
