import path from "node:path";
import type { PermissionName, RiskLevel, ToolDescriptor } from "./types";

const READ_ONLY = new Set([
  "readFile", "listFiles", "searchFiles", "statPath", "knownFolder", "recentFiles",
  "getClipboard", "takeScreenshot", "analyzeScreenshot", "readScreen", "viewScreen",
  "screenFingerprint", "captureForVision", "getMonitors", "inputState",
  "inspectUi", "findUi", "browserState", "desktopIcons", "listInstalledGames",
  "systemInfo", "gpuInfo", "temperatureInfo", "getAutoStartStatus",
  "getCursorPosition", "getActiveWindow", "listVisibleWindows", "waitForUi",
  "observeDesktopState",
]);

const BROWSER = new Set([
  "openWebsite", "searchWeb", "searchYouTube", "searchGoogle", "searchGitHub", "playYouTube",
]);

const FILE_WRITE = new Set([
  "createFile", "renameFile", "deleteFile", "moveFile", "copyFile", "downloadFile",
  "createPythonFile", "createProjectFolder", "writeCodeFile",
]);

const SCREEN_TOOLS = new Set([
  "takeScreenshot", "saveScreenshot", "analyzeScreenshot", "readScreen",
  "viewScreen", "captureForVision", "screenFingerprint",
]);

const SYSTEM = new Set([
  "volumeUp", "volumeDown", "muteToggle", "setVolume", "requestPowerAction",
  "executePowerAction", "brightnessUp", "brightnessDown", "setBrightness",
  "enableAutoStart", "disableAutoStart", "getAutoStartStatus",
]);

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDescriptor>();

  register(descriptor: ToolDescriptor): void {
    if (this.tools.has(descriptor.name)) throw new Error(`Tool already registered: ${descriptor.name}`);
    this.tools.set(descriptor.name, Object.freeze({ ...descriptor }));
  }

  registerDesktopTools(names: Iterable<string>): void {
    for (const name of names) {
      if (this.tools.has(name)) continue;
      this.register(descriptorFor(name));
    }
  }

  get(name: string): ToolDescriptor | undefined {
    return this.tools.get(name);
  }

  list(): ToolDescriptor[] {
    return [...this.tools.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  assessRisk(name: string, args: Record<string, unknown>, projectRoot?: string): RiskLevel {
    const descriptor = this.get(name);
    let risk = descriptor?.riskLevel ?? 2;

    if (name === "deleteFile") {
      risk = args.permanent === true ? 4 : 2;
      if (isImportantPath(args.path, projectRoot)) risk = Math.max(risk, 3) as RiskLevel;
    }
    if (["createFile", "createPythonFile", "writeCodeFile"].includes(name) && args.overwrite === true) {
      risk = 3;
    }
    if (name === "closeApplication" && args.force === true) risk = 3;
    if (name === "openPath" && args.allow_executable === true) {
      risk = 4;
    }
    return risk;
  }
}

function descriptorFor(name: string): ToolDescriptor {
  const permission = permissionFor(name);
  const riskLevel = riskFor(name);
  return {
    name,
    purpose: purposeFor(name),
    permission,
    riskLevel,
    timeoutMs: name === "runPythonScript" ? 45_000 : BROWSER.has(name) ? 30_000 : 25_000,
    maxRetries: READ_ONLY.has(name) ? 1 : 0,
  };
}

function permissionFor(name: string): PermissionName {
  if (SCREEN_TOOLS.has(name)) return "screen_awareness";
  if (["readFile", "listFiles", "searchFiles", "statPath", "knownFolder", "recentFiles", "openFolder", "copyFilesToClipboard"].includes(name)) {
    return "filesystem_read";
  }
  if (BROWSER.has(name)) return "browser";
  if (FILE_WRITE.has(name)) return "filesystem_write";
  if (name === "runPythonScript") return "code_execution";
  if (SYSTEM.has(name)) return "system_control";
  return "desktop_control";
}

function riskFor(name: string): RiskLevel {
  if (READ_ONLY.has(name)) return 0;
  if (name === "runPythonScript") return 3;
  if (["requestPowerAction", "executePowerAction"].includes(name)) return 4;
  if (["deleteFile", "downloadFile", "clearClipboard", "closeWindow", "closeApplication"].includes(name)) return 2;
  if (["enableAutoStart", "disableAutoStart"].includes(name)) return 2;
  if (FILE_WRITE.has(name) || name === "saveScreenshot") return 1;
  return 1;
}

function purposeFor(name: string): string {
  return name.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
}

function isImportantPath(value: unknown, projectRoot?: string): boolean {
  if (typeof value !== "string" || !projectRoot) return false;
  try {
    const target = path.resolve(value).toLowerCase();
    const root = path.resolve(projectRoot).toLowerCase();
    const withSep = (p: string) => (p.endsWith(path.sep) ? p : p + path.sep);
    return target === root || root.startsWith(withSep(target)) || target.startsWith(withSep(root));
  } catch {
    return false;
  }
}
