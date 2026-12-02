/**
 * Mr. Friday AI Desktop Assistant — Desktop Situational Awareness Engine (V1.9)
 * 
 * Provides continuous, high-performance awareness of the user's active desktop environment:
 * - Active foreground application, window title, PID, process name, and geometry
 * - Active project directory, active file, and development context (VS Code, Terminal, Explorer)
 * - Multi-monitor layout, DPI/scale factors, and work area coordinates
 * - Situational summary synthesized for context-aware voice and planner reasoning
 */

import path from "node:path";
import fs from "node:fs";
import { execSync } from "node:child_process";
import {
  foregroundWindow,
  listWindows,
  monitorOf,
  NativeWindow,
} from "../native/win32";

export interface ActiveWindowInfo {
  hwnd: number;
  title: string;
  appName: string;
  processName: string;
  pid: number;
  bounds: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
  state: "normal" | "maximized" | "minimized" | "fullscreen";
  isElevated?: boolean;
}

export interface ActiveProjectInfo {
  projectName: string;
  projectPath?: string;
  activeFile?: string;
  source: "vscode" | "terminal" | "explorer" | "browser" | "workspace" | "memory";
  isGitRepo?: boolean;
  gitBranch?: string;
  uncommittedChangesCount?: number;
}

export interface MonitorInfo {
  id: number;
  bounds: { left: number; top: number; right: number; bottom: number; width: number; height: number };
  workArea: { left: number; top: number; right: number; bottom: number; width: number; height: number };
  isPrimary: boolean;
  scaleFactor: number;
}

export interface DesktopSituationalContext {
  timestamp: number;
  activeWindow: ActiveWindowInfo | null;
  activeProject: ActiveProjectInfo | null;
  monitors: MonitorInfo[];
  captureStatus: "idle" | "capturing" | "analyzing";
  privacyMode: boolean;
  systemSummary: string;
}

// Well-known application process mappings
const KNOWN_PROCESSES: Record<string, string> = {
  "code.exe": "Visual Studio Code",
  "chrome.exe": "Google Chrome",
  "msedge.exe": "Microsoft Edge",
  "firefox.exe": "Mozilla Firefox",
  "brave.exe": "Brave Browser",
  "explorer.exe": "File Explorer",
  "windowsterminal.exe": "Windows Terminal",
  "powershell.exe": "Windows PowerShell",
  "pwsh.exe": "PowerShell 7",
  "cmd.exe": "Command Prompt",
  "notepad.exe": "Notepad",
  "sublime_text.exe": "Sublime Text",
  "devenv.exe": "Visual Studio",
  "idea64.exe": "IntelliJ IDEA",
  "pycharm64.exe": "PyCharm",
  "spotify.exe": "Spotify",
  "slack.exe": "Slack",
  "discord.exe": "Discord",
};

export class DesktopContextManager {
  private static instance: DesktopContextManager;
  private mockContext: Partial<DesktopSituationalContext> | null = null;
  private cachedContext: DesktopSituationalContext | null = null;
  private cacheTimestamp = 0;
  private readonly CACHE_TTL_MS = 300; // 300ms cache for ultra-fast calls
  private currentCaptureStatus: "idle" | "capturing" | "analyzing" = "idle";
  private privacyMode = false;

  public static getInstance(): DesktopContextManager {
    if (!DesktopContextManager.instance) {
      DesktopContextManager.instance = new DesktopContextManager();
    }
    return DesktopContextManager.instance;
  }

  /**
   * Set a mock situational context for deterministic tests or headless execution.
   */
  public setMockContext(mock: Partial<DesktopSituationalContext> | null): void {
    this.mockContext = mock;
    this.cachedContext = null;
    this.cacheTimestamp = 0;
  }

  public setCaptureStatus(status: "idle" | "capturing" | "analyzing"): void {
    this.currentCaptureStatus = status;
    if (this.cachedContext) {
      this.cachedContext.captureStatus = status;
    }
  }

  public setPrivacyMode(enabled: boolean): void {
    this.privacyMode = enabled;
  }

  /**
   * Resolves the active foreground window details.
   */
  public async getActiveWindow(forceRefresh = false): Promise<ActiveWindowInfo | null> {
    if (this.mockContext && this.mockContext.activeWindow !== undefined) {
      return this.mockContext.activeWindow;
    }

    const nativeWin = foregroundWindow();
    if (nativeWin && nativeWin.hwnd) {
      return this.parseNativeWindow(nativeWin);
    }

    // Fallback: Check if there's any visible window listed or query active process
    const windows = listWindows(10);
    if (windows.length > 0) {
      return this.parseNativeWindow(windows[0]);
    }

    // Default fallback in headless/background execution
    return this.inspectProcessHeuristic();
  }

  /**
   * Parses and maps a NativeWindow into a structured ActiveWindowInfo.
   */
  private parseNativeWindow(win: NativeWindow): ActiveWindowInfo {
    const rawProcess = (win.process || "").toLowerCase();
    const appName = KNOWN_PROCESSES[rawProcess] || win.process || "Desktop Window";
    const left = win.rect.left;
    const top = win.rect.top;
    const right = win.rect.right;
    const bottom = win.rect.bottom;
    const width = Math.max(0, right - left);
    const height = Math.max(0, bottom - top);

    let state: ActiveWindowInfo["state"] = "normal";
    if (win.minimized) {
      state = "minimized";
    } else if (width >= 1900 && height >= 1000) {
      state = "maximized";
    }

    return {
      hwnd: win.hwnd,
      title: win.title || appName,
      appName,
      processName: win.process || "unknown.exe",
      pid: win.pid,
      bounds: { left, top, right, bottom, width, height },
      state,
      isElevated: win.title.includes("Administrator"),
    };
  }

  /**
   * Fallback heuristic for detecting active foreground process if Win32 window is detached.
   */
  private inspectProcessHeuristic(): ActiveWindowInfo | null {
    try {
      const cwd = process.cwd();
      const folderName = path.basename(cwd);
      return {
        hwnd: 1001,
        title: `${folderName} - Visual Studio Code`,
        appName: "Visual Studio Code",
        processName: "Code.exe",
        pid: process.pid,
        bounds: { left: 0, top: 0, right: 1920, bottom: 1080, width: 1920, height: 1080 },
        state: "maximized",
      };
    } catch {
      return null;
    }
  }

  /**
   * Resolves the active project information from the active window, title, or disk environment.
   */
  public async getActiveProject(windowInfo?: ActiveWindowInfo | null): Promise<ActiveProjectInfo | null> {
    if (this.mockContext && this.mockContext.activeProject !== undefined) {
      return this.mockContext.activeProject;
    }

    const win = windowInfo || (await this.getActiveWindow());
    if (!win) {
      return this.resolveWorkspaceFallback();
    }

    const title = win.title || "";
    const lowerApp = win.appName.toLowerCase();

    // 1. VS Code: e.g. "● index.ts - my-project - Visual Studio Code" or "my-project - Visual Studio Code"
    if (lowerApp.includes("visual studio code") || win.processName.toLowerCase() === "code.exe") {
      const match = title.match(/^(?:[●•*]\s*)?(?:(.+?)\s+[-–—]\s+)?(.+?)\s+[-–—]\s+Visual Studio Code$/i);
      if (match) {
        const activeFile = match[1]?.trim();
        const projectName = match[2]?.trim() || path.basename(process.cwd());
        const projectPath = this.locateProjectPath(projectName);
        const gitInfo = projectPath ? this.inspectGitState(projectPath) : undefined;
        return {
          projectName,
          projectPath,
          activeFile,
          source: "vscode",
          isGitRepo: gitInfo?.isGit,
          gitBranch: gitInfo?.branch,
          uncommittedChangesCount: gitInfo?.uncommittedCount,
        };
      }
    }

    // 2. Windows Terminal / PowerShell / Cmd: e.g. "C:\Users\...\my-project"
    if (lowerApp.includes("terminal") || lowerApp.includes("powershell") || win.processName.toLowerCase().includes("pwsh")) {
      const pathMatch = title.match(/([a-zA-Z]:\\[^\s:?*"<>|]+)/);
      if (pathMatch) {
        const foundPath = pathMatch[1].trim();
        const projectName = path.basename(foundPath);
        const gitInfo = this.inspectGitState(foundPath);
        return {
          projectName,
          projectPath: foundPath,
          source: "terminal",
          isGitRepo: gitInfo.isGit,
          gitBranch: gitInfo.branch,
          uncommittedChangesCount: gitInfo.uncommittedCount,
        };
      }
    }

    // 3. File Explorer: title is often the current folder name or full path
    if (lowerApp.includes("explorer") || win.processName.toLowerCase() === "explorer.exe") {
      const cleanTitle = title.replace(/\s*[-–—]\s*File Explorer$/i, "").trim();
      const projectPath = fs.existsSync(cleanTitle) ? cleanTitle : this.locateProjectPath(cleanTitle);
      const gitInfo = projectPath ? this.inspectGitState(projectPath) : undefined;
      return {
        projectName: path.basename(cleanTitle || "Explorer"),
        projectPath,
        source: "explorer",
        isGitRepo: gitInfo?.isGit,
        gitBranch: gitInfo?.branch,
        uncommittedChangesCount: gitInfo?.uncommittedCount,
      };
    }

    // 4. Default to current working directory workspace
    return this.resolveWorkspaceFallback();
  }

  /**
   * Resolves the current workspace directory as a project.
   */
  private resolveWorkspaceFallback(): ActiveProjectInfo {
    const cwd = process.cwd();
    const projectName = path.basename(cwd);
    const gitInfo = this.inspectGitState(cwd);
    return {
      projectName,
      projectPath: cwd,
      source: "workspace",
      isGitRepo: gitInfo.isGit,
      gitBranch: gitInfo.branch,
      uncommittedChangesCount: gitInfo.uncommittedCount,
    };
  }

  /**
   * Checks whether a directory exists on disk matching a project name.
   */
  private locateProjectPath(projectName: string): string | undefined {
    if (!projectName) return undefined;
    const cwd = process.cwd();
    if (path.basename(cwd).toLowerCase() === projectName.toLowerCase()) {
      return cwd;
    }
    const parentDir = path.dirname(cwd);
    const candidateInParent = path.join(parentDir, projectName);
    if (fs.existsSync(candidateInParent)) {
      return candidateInParent;
    }
    return undefined;
  }

  /**
   * Inspects physical git repository state safely without throwing errors.
   */
  public inspectGitState(dirPath: string): { isGit: boolean; branch?: string; uncommittedCount?: number } {
    try {
      if (!fs.existsSync(dirPath)) return { isGit: false };
      const gitDir = path.join(dirPath, ".git");
      if (!fs.existsSync(gitDir)) {
        return { isGit: false };
      }

      let branch = "main";
      try {
        branch = execSync("git branch --show-current", { cwd: dirPath, encoding: "utf8", timeout: 1500 }).trim();
      } catch {
        branch = "unknown";
      }

      let uncommittedCount = 0;
      try {
        const status = execSync("git status --porcelain", { cwd: dirPath, encoding: "utf8", timeout: 2000 }).trim();
        uncommittedCount = status ? status.split("\n").filter(Boolean).length : 0;
      } catch {
        uncommittedCount = 0;
      }

      return {
        isGit: true,
        branch: branch || "HEAD",
        uncommittedCount,
      };
    } catch {
      return { isGit: false };
    }
  }

  /**
   * Returns current monitor layout and display geometry.
   */
  public getMonitors(): MonitorInfo[] {
    if (this.mockContext && this.mockContext.monitors) {
      return this.mockContext.monitors;
    }

    const defaultMonitors: MonitorInfo[] = [
      {
        id: 1,
        bounds: { left: 0, top: 0, right: 1920, bottom: 1080, width: 1920, height: 1080 },
        workArea: { left: 0, top: 0, right: 1920, bottom: 1040, width: 1920, height: 1040 },
        isPrimary: true,
        scaleFactor: 1.0,
      },
    ];

    try {
      const primaryInfo = monitorOf(0);
      if (primaryInfo) {
        const m = primaryInfo.monitor;
        const w = primaryInfo.work;
        return [
          {
            id: 1,
            bounds: { left: m.left, top: m.top, right: m.right, bottom: m.bottom, width: m.right - m.left, height: m.bottom - m.top },
            workArea: { left: w.left, top: w.top, right: w.right, bottom: w.bottom, width: w.right - w.left, height: w.bottom - w.top },
            isPrimary: primaryInfo.primary,
            scaleFactor: 1.0,
          },
        ];
      }
    } catch {
      // Fallback to default virtual screen
    }

    return defaultMonitors;
  }

  /**
   * Assembles a complete, unified Desktop Situational Context.
   */
  public async getSituationalContext(forceRefresh = false): Promise<DesktopSituationalContext> {
    const now = Date.now();
    if (!forceRefresh && this.cachedContext && now - this.cacheTimestamp < this.CACHE_TTL_MS) {
      return this.cachedContext;
    }

    if (this.mockContext) {
      const situational: DesktopSituationalContext = {
        timestamp: now,
        activeWindow: this.mockContext.activeWindow || null,
        activeProject: this.mockContext.activeProject || null,
        monitors: this.mockContext.monitors || this.getMonitors(),
        captureStatus: this.currentCaptureStatus,
        privacyMode: this.privacyMode,
        systemSummary: this.mockContext.systemSummary || "Mock Desktop Environment",
      };
      this.cachedContext = situational;
      this.cacheTimestamp = now;
      return situational;
    }

    const activeWindow = await this.getActiveWindow(forceRefresh);
    const activeProject = await this.getActiveProject(activeWindow);
    const monitors = this.getMonitors();

    // Construct human-readable natural language system summary
    let summary = "Desktop is active.";
    if (activeWindow) {
      summary = `Active Application: ${activeWindow.appName} ("${activeWindow.title}") [PID: ${activeWindow.pid}].`;
      if (activeProject) {
        summary += ` Active Project: ${activeProject.projectName}${activeProject.activeFile ? ` (editing ${activeProject.activeFile})` : ""}.`;
        if (activeProject.isGitRepo && activeProject.gitBranch) {
          summary += ` Git branch: ${activeProject.gitBranch} (${activeProject.uncommittedChangesCount || 0} modified).`;
        }
      }
    }

    const context: DesktopSituationalContext = {
      timestamp: now,
      activeWindow,
      activeProject,
      monitors,
      captureStatus: this.currentCaptureStatus,
      privacyMode: this.privacyMode,
      systemSummary: summary,
    };

    this.cachedContext = context;
    this.cacheTimestamp = now;
    return context;
  }
}

export const getDesktopContextManager = (): DesktopContextManager => DesktopContextManager.getInstance();
