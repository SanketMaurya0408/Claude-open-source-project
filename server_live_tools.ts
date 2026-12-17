import { Type, type FunctionDeclaration } from "@google/genai";
import type { Capability, PermissionContext } from "./permissions/types";
import { LIVE_AGENT_TOOL_DECLARATIONS } from "./voice/liveAgentTools";

export const DESKTOP_TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: "changeBackground",
    description: "Changes the visual theme or atmospheric glow color of Unknown AI's interface.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        color: {
          type: Type.STRING,
          description: "The theme color name (violet, crimson, emerald, celestial, gold, rose, charcoal)",
        },
      },
      required: ["color"],
    },
  },
  {
    name: "saveCustomMemory",
    description: "Allows Unknown AI to immediately save a piece of critical user information to her persistent memory core.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        category: {
          type: Type.STRING,
          description: "The memory category.",
          enum: ["identity", "preference", "goal", "project", "relationship", "emotional", "behavior"],
        },
        text: {
          type: Type.STRING,
          description: "Precise third-person statement.",
        },
      },
      required: ["category", "text"],
    },
  },
  {
    name: "searchApiCapabilities",
    description: "Search Unknown AI's internal public API catalogue by capability. Returns only a small ranked provider set with auth, HTTPS, CORS, readiness and health metadata; it does not call the APIs.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, description: "Capability needed, such as weather forecast, rocket launch, IP geolocation, or country information." },
        limit: { type: Type.INTEGER, description: "Maximum providers to return (default 6, maximum 12)." },
        ready_only: { type: Type.BOOLEAN, description: "Return only no-auth HTTPS providers when true." },
      },
      required: ["query"],
    },
  },
  {
    name: "refreshApiCatalogue",
    description: "Refresh Unknown AI's cached public-apis catalogue from its configured GitHub source. The importer validates and deduplicates entries before replacing the cache.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        force: { type: Type.BOOLEAN, description: "Ignore the normal cache age when true." },
      },
    },
  },
  {
    name: "checkApiProvider",
    description: "Run a bounded reachability check for one selected provider's documentation URL. This does not prove an API endpoint or adapter is valid.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        provider_id: { type: Type.STRING, description: "Provider ID returned by searchApiCapabilities." },
      },
      required: ["provider_id"],
    },
  },
  {
    name: "callVerifiedApiAdapter",
    description: "Execute one already-verified declarative API adapter and return its normalized result. Never invent an adapter ID; use only IDs present in the API hub's verified adapter list.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        adapter_id: { type: Type.STRING, description: "Verified adapter ID from Unknown AI's adapter registry." },
        parameters: { type: Type.OBJECT, description: "Only the scalar parameters declared by that adapter." },
      },
      required: ["adapter_id", "parameters"],
    },
  },
  {
    name: "convertCurrency",
    description: "Get a verified current exchange rate from the official no-key Frankfurter v2 adapter and calculate the converted amount. Use directly for requests such as '$1 in INR'.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        amount: { type: Type.NUMBER, description: "Amount to convert (default 1)." },
        from_currency: { type: Type.STRING, description: "Three-letter source currency, e.g. USD." },
        to_currency: { type: Type.STRING, description: "Three-letter target currency, e.g. INR." },
      },
      required: ["amount", "from_currency", "to_currency"],
    },
  },
  {
    name: "openApplication",
    description: "Open any installed Windows application by name. Unknown AI searches PATH, App Paths, installed apps, Start-menu shortcuts and UWP apps, then falls back to human-style Windows Search keyboard control. It is not restricted to a supported-app list.",
    parameters: { type: Type.OBJECT, properties: { name: { type: Type.STRING, description: "Natural installed application name, e.g. Steam, OBS Studio, Photoshop, Discord, Notepad." } }, required: ["name"] },
  },
  {
    name: "closeApplication",
    description: "Close any running desktop application by matching its real window/process, focusing it, and using Alt+F4. This is not restricted to a supported-app list. Set force only when the user explicitly asks to force-close a background or unresponsive process.",
    parameters: { type: Type.OBJECT, properties: { name: { type: Type.STRING, description: "Application name." }, force: { type: Type.BOOLEAN, description: "Force close (default false)." } }, required: ["name"] },
  },
  {
    name: "openWebsite",
    description: "Open a named website or URL in the user's default system browser. Supports shortcuts: youtube, gmail, google, github, chatgpt, etc.",
    parameters: { type: Type.OBJECT, properties: { name: { type: Type.STRING, description: "Site name shortcut (e.g. 'youtube', 'gmail')." }, url: { type: Type.STRING, description: "Full URL if no shortcut." } } },
  },
  {
    name: "searchWeb",
    description: "Search a website engine (google, youtube, github, duckduckgo, bing) and open results in the default browser.",
    parameters: { type: Type.OBJECT, properties: { query: { type: Type.STRING, description: "Search query." }, engine: { type: Type.STRING, description: "Engine name (default 'google')." } }, required: ["query"] },
  },
  {
    name: "searchYouTube",
    description: "Search YouTube and open results in the default browser.",
    parameters: { type: Type.OBJECT, properties: { query: { type: Type.STRING, description: "Search query." } }, required: ["query"] },
  },
  {
    name: "searchGoogle",
    description: "Search Google and open results in the default browser.",
    parameters: { type: Type.OBJECT, properties: { query: { type: Type.STRING, description: "Search query." } }, required: ["query"] },
  },
  {
    name: "searchGitHub",
    description: "Search GitHub repositories and open results in the default browser.",
    parameters: { type: Type.OBJECT, properties: { query: { type: Type.STRING, description: "Search query." } }, required: ["query"] },
  },
  {
    name: "createFile",
    description: "Create a new text file with optional content. Scoped to safe folders (Desktop, Documents, Downloads, etc.).",
    parameters: { type: Type.OBJECT, properties: { path: { type: Type.STRING, description: "File path." }, content: { type: Type.STRING, description: "File content (default empty)." }, overwrite: { type: Type.BOOLEAN, description: "Overwrite if exists (default false)." } }, required: ["path"] },
  },
  {
    name: "readFile",
    description: "Read the contents of a text file.",
    parameters: { type: Type.OBJECT, properties: { path: { type: Type.STRING, description: "File path." }, max_chars: { type: Type.INTEGER, description: "Max chars to return (default 8000)." } }, required: ["path"] },
  },
  {
    name: "renameFile",
    description: "Rename a file.",
    parameters: { type: Type.OBJECT, properties: { path: { type: Type.STRING, description: "Current file path." }, new_name: { type: Type.STRING, description: "New file name." } }, required: ["path", "new_name"] },
  },
  {
    name: "deleteFile",
    description: "Delete a file. Sends to Recycle Bin by default (safe). Use permanent=true for hard delete (requires user approval).",
    parameters: { type: Type.OBJECT, properties: { path: { type: Type.STRING, description: "File path." }, permanent: { type: Type.BOOLEAN, description: "Permanently delete (default false)." } }, required: ["path"] },
  },
  {
    name: "moveFile",
    description: "Move a file to a new location.",
    parameters: { type: Type.OBJECT, properties: { path: { type: Type.STRING, description: "Source file path." }, destination: { type: Type.STRING, description: "Destination path or folder." } }, required: ["path", "destination"] },
  },
  {
    name: "openFolder",
    description: "Open a folder in File Explorer. Supports aliases: desktop, documents, downloads, pictures, music, videos, home.",
    parameters: { type: Type.OBJECT, properties: { name: { type: Type.STRING, description: "Folder name or alias." }, path: { type: Type.STRING, description: "Full path if no alias." } } },
  },
  {
    name: "listFiles",
    description: "List files in a folder.",
    parameters: { type: Type.OBJECT, properties: { name: { type: Type.STRING, description: "Folder name or alias." }, path: { type: Type.STRING, description: "Full path." }, pattern: { type: Type.STRING, description: "Glob pattern (default '*')." } } },
  },
  {
    name: "selectFiles",
    description: "Open a folder in File Explorer and SELECT files in it, e.g. 'open Downloads and select all .zip files' → folder='downloads', extension='zip'.",
    parameters: { type: Type.OBJECT, properties: { folder: { type: Type.STRING, description: "Folder alias or full path." }, extension: { type: Type.STRING, description: "File extension without the dot, e.g. zip." }, pattern: { type: Type.STRING, description: "Name glob, e.g. *.png or report*." }, names: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Exact file names to select." } }, required: ["folder"] },
  },
  {
    name: "searchFiles",
    description: "Search for files by name glob or extension under a folder.",
    parameters: { type: Type.OBJECT, properties: { name: { type: Type.STRING, description: "Filename glob (e.g. '*.py')." }, extension: { type: Type.STRING, description: "File extension (e.g. 'py')." }, folder: { type: Type.STRING, description: "Folder to search (default home)." }, limit: { type: Type.INTEGER, description: "Max results (default 100)." } } },
  },
  {
    name: "volumeUp",
    description: "Increase system volume.",
    parameters: { type: Type.OBJECT, properties: { amount: { type: Type.NUMBER, description: "Step amount 0-1 (default 0.1)." } } },
  },
  {
    name: "volumeDown",
    description: "Decrease system volume.",
    parameters: { type: Type.OBJECT, properties: { amount: { type: Type.NUMBER, description: "Step amount 0-1 (default 0.1)." } } },
  },
  {
    name: "setVolume",
    description: "Set system volume to a specific percentage.",
    parameters: { type: Type.OBJECT, properties: { percent: { type: Type.NUMBER, description: "Volume percentage 0-100." } }, required: ["percent"] },
  },
  {
    name: "muteToggle",
    description: "Toggle mute/unmute on the system volume.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "requestPowerAction",
    description: "FIRST STEP for dangerous power actions. Generates a confirmation token. Actions: shutdown, restart, sleep, lock.",
    parameters: { type: Type.OBJECT, properties: { action: { type: Type.STRING, description: "Power action: shutdown, restart, sleep, lock." } }, required: ["action"] },
  },
  {
    name: "executePowerAction",
    description: "SECOND STEP: execute a previously-confirmed power action (still requires user confirmation via Unknown AI approval prompt). Actions: shutdown, restart, sleep, lock.",
    parameters: { type: Type.OBJECT, properties: { action: { type: Type.STRING, description: "The confirmed power action." }, execute_token: { type: Type.STRING, description: "Confirmation token from requestPowerAction." } }, required: ["action", "execute_token"] },
  },
  {
    name: "minimizeWindow",
    description: "Minimize the active window or a named window.",
    parameters: { type: Type.OBJECT, properties: { title: { type: Type.STRING, description: "Window title to match (optional, defaults to active window)." } } },
  },
  {
    name: "maximizeWindow",
    description: "Maximize the active window or a named window.",
    parameters: { type: Type.OBJECT, properties: { title: { type: Type.STRING, description: "Window title to match." } } },
  },
  {
    name: "closeWindow",
    description: "Close the active window or a named window.",
    parameters: { type: Type.OBJECT, properties: { title: { type: Type.STRING, description: "Window title to match." } } },
  },
  {
    name: "switchApplication",
    description: "Switch to a named application window, or cycle Alt+Tab if no title given.",
    parameters: { type: Type.OBJECT, properties: { title: { type: Type.STRING, description: "Window title to switch to." } } },
  },
  {
    name: "locateText",
    description: "Read-only exact visible-text targeting via Windows UI Automation or OCR.",
    parameters: { type: Type.OBJECT, properties: { text: { type: Type.STRING, description: "Exact visible label text." }, window_title: { type: Type.STRING, description: "Optional containing window title." }, occurrence: { type: Type.INTEGER, description: "1-based match index." } }, required: ["text"] },
  },
  {
    name: "clickText",
    description: "Click an exact visible labeled control resolved via Windows UI Automation or OCR.",
    parameters: { type: Type.OBJECT, properties: { text: { type: Type.STRING, description: "Exact visible label text to click." }, window_title: { type: Type.STRING, description: "Optional containing window title." }, occurrence: { type: Type.INTEGER, description: "1-based match index." }, button: { type: Type.STRING, enum: ["left", "right"] }, verify_wait: { type: Type.NUMBER, description: "Seconds to wait before verification." } }, required: ["text"] },
  },
  {
    name: "observeDesktopState",
    description: "Read current cursor, virtual desktop, active window, and visible-window metadata.",
    parameters: { type: Type.OBJECT, properties: { include_windows: { type: Type.BOOLEAN, description: "Include visible windows (default true)." } } },
  },
  {
    name: "getCursorPosition",
    description: "Read the current mouse cursor coordinates without changing the desktop.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "getActiveWindow",
    description: "Read the active window title, process ID, and bounds without changing it.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "listVisibleWindows",
    description: "List visible top-level windows with title, process ID, and bounds.",
    parameters: { type: Type.OBJECT, properties: { limit: { type: Type.INTEGER, description: "Maximum windows (default 50, max 100)." } } },
  },
  {
    name: "moveMouse",
    description: "Move the cursor to validated virtual-desktop coordinates.",
    parameters: { type: Type.OBJECT, properties: { x: { type: Type.INTEGER }, y: { type: Type.INTEGER }, duration: { type: Type.NUMBER, description: "Bounded movement duration in seconds." } }, required: ["x", "y"] },
  },
  {
    name: "click",
    description: "Click once at optional validated coordinates, or at the current cursor.",
    parameters: { type: Type.OBJECT, properties: { x: { type: Type.INTEGER }, y: { type: Type.INTEGER }, button: { type: Type.STRING, enum: ["left", "middle", "right"] } } },
  },
  {
    name: "doubleClick",
    description: "Double-click at optional validated coordinates.",
    parameters: { type: Type.OBJECT, properties: { x: { type: Type.INTEGER }, y: { type: Type.INTEGER }, interval: { type: Type.NUMBER } } },
  },
  {
    name: "rightClick",
    description: "Right-click at optional validated coordinates.",
    parameters: { type: Type.OBJECT, properties: { x: { type: Type.INTEGER }, y: { type: Type.INTEGER } } },
  },
  {
    name: "drag",
    description: "Drag from the current cursor or optional start coordinates to target coordinates.",
    parameters: { type: Type.OBJECT, properties: { x: { type: Type.INTEGER }, y: { type: Type.INTEGER }, start_x: { type: Type.INTEGER }, start_y: { type: Type.INTEGER }, duration: { type: Type.NUMBER }, button: { type: Type.STRING, enum: ["left", "right"] } }, required: ["x", "y"] },
  },
  {
    name: "scroll",
    description: "Scroll a bounded amount at the current cursor or optional coordinates.",
    parameters: { type: Type.OBJECT, properties: { amount: { type: Type.INTEGER }, x: { type: Type.INTEGER }, y: { type: Type.INTEGER } }, required: ["amount"] },
  },
  {
    name: "typeText",
    description: "Type literal text into the focused control.",
    parameters: { type: Type.OBJECT, properties: { text: { type: Type.STRING }, interval: { type: Type.NUMBER } }, required: ["text"] },
  },
  {
    name: "pressKey",
    description: "Press one validated keyboard key a bounded number of times.",
    parameters: { type: Type.OBJECT, properties: { key: { type: Type.STRING }, presses: { type: Type.INTEGER }, interval: { type: Type.NUMBER } }, required: ["key"] },
  },
  {
    name: "hotkey",
    description: "Press a validated combination of 2 to 5 keyboard keys.",
    parameters: { type: Type.OBJECT, properties: { keys: { type: Type.ARRAY, items: { type: Type.STRING } } }, required: ["keys"] },
  },
  {
    name: "waitForUi",
    description: "Wait up to five seconds for a UI transition, then return fresh desktop metadata.",
    parameters: { type: Type.OBJECT, properties: { seconds: { type: Type.NUMBER }, previous_title: { type: Type.STRING }, include_windows: { type: Type.BOOLEAN } } },
  },
  {
    name: "copySelected",
    description: "Copy selected text: sends Ctrl+C and reads the clipboard.",
    parameters: { type: Type.OBJECT, properties: { wait: { type: Type.NUMBER, description: "Seconds to wait after Ctrl+C (default 0.35)." } } },
  },
  {
    name: "pasteClipboard",
    description: "Paste text into the active input.",
    parameters: { type: Type.OBJECT, properties: { text: { type: Type.STRING, description: "Text to paste. If omitted, pastes current clipboard." } } },
  },
  {
    name: "getClipboard",
    description: "Read the current clipboard text content.",
    parameters: { type: Type.OBJECT, properties: { max_chars: { type: Type.INTEGER, description: "Max chars (default 1000)." } } },
  },
  {
    name: "clearClipboard",
    description: "Empty the clipboard.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "takeScreenshot",
    description: "Capture the full screen. Optionally include base64 image data.",
    parameters: { type: Type.OBJECT, properties: { include_image: { type: Type.BOOLEAN, description: "Include base64 JPEG image (default false)." }, max_dim: { type: Type.INTEGER, description: "Max image dimension (default 1280)." } } },
  },
  {
    name: "saveScreenshot",
    description: "Save a screenshot to Pictures/UnknownAIScreenshots.",
    parameters: { type: Type.OBJECT, properties: { name: { type: Type.STRING, description: "Optional filename prefix." } } },
  },
  {
    name: "analyzeScreenshot",
    description: "Take a screenshot and run OCR to extract visible text from the screen.",
    parameters: { type: Type.OBJECT, properties: { max_chars: { type: Type.INTEGER, description: "Max OCR chars (default 1500)." } } },
  },
  {
    name: "readScreen",
    description: "OCR the active window and return its title plus visible text.",
    parameters: { type: Type.OBJECT, properties: { max_chars: { type: Type.INTEGER, description: "Max OCR chars (default 1500)." } } },
  },
  {
    name: "viewScreen",
    description: "Capture the current desktop for the AI to see.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        max_dim: { type: Type.INTEGER, description: "Max image dimension in pixels (default 1024, range 320-1920)." },
        keep_file: { type: Type.BOOLEAN, description: "Persist a copy of the frame under the OS temp dir (default false)." },
      },
    },
  },
  {
    name: "createPythonFile",
    description: "Create a Python (.py) file with content.",
    parameters: { type: Type.OBJECT, properties: { path: { type: Type.STRING, description: "File path." }, content: { type: Type.STRING, description: "Python code content." }, overwrite: { type: Type.BOOLEAN, description: "Overwrite if exists." } }, required: ["path"] },
  },
  {
    name: "writeCodeFile",
    description: "Create a code file in any language with appropriate extension.",
    parameters: { type: Type.OBJECT, properties: { path: { type: Type.STRING, description: "File path." }, content: { type: Type.STRING, description: "Code content." }, language: { type: Type.STRING, description: "Language name." }, overwrite: { type: Type.BOOLEAN, description: "Overwrite if exists." } }, required: ["path"] },
  },
  {
    name: "createProjectFolder",
    description: "Create a project folder structure with optional subfolders and starter files.",
    parameters: { type: Type.OBJECT, properties: { path: { type: Type.STRING, description: "Project root folder path." }, subfolders: { type: Type.ARRAY, items: { type: Type.STRING } }, scaffold_standard: { type: Type.BOOLEAN }, files: { type: Type.OBJECT } }, required: ["path"] },
  },
  {
    name: "runPythonScript",
    description: "Execute a Python script and capture stdout, stderr, and exit code.",
    parameters: { type: Type.OBJECT, properties: { path: { type: Type.STRING, description: "Script path." }, args: { type: Type.ARRAY, items: { type: Type.STRING } }, timeout: { type: Type.INTEGER, description: "Timeout in seconds (default 30)." } }, required: ["path"] },
  },
  {
    name: "systemInfo",
    description: "Get system resource usage: CPU %, RAM %, disk usage, uptime, OS info.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "gpuInfo",
    description: "Get NVIDIA GPU stats: utilization %, VRAM usage, temperature.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "temperatureInfo",
    description: "Get available temperature readings (CPU, GPU, etc.).",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "brightnessUp",
    description: "Increase screen brightness by a step (default 10%).",
    parameters: { type: Type.OBJECT, properties: { amount: { type: Type.NUMBER, description: "Percentage to increase (default 10)." } } },
  },
  {
    name: "brightnessDown",
    description: "Decrease screen brightness by a step (default 10%).",
    parameters: { type: Type.OBJECT, properties: { amount: { type: Type.NUMBER, description: "Percentage to decrease (default 10)." } } },
  },
  {
    name: "setBrightness",
    description: "Set screen brightness to an exact level.",
    parameters: { type: Type.OBJECT, properties: { percent: { type: Type.NUMBER, description: "Target brightness 0-100." } }, required: ["percent"] },
  },
  {
    name: "enableAutoStart",
    description: "Enable Unknown AI to launch automatically when Windows starts.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "disableAutoStart",
    description: "Disable Unknown AI auto-start on Windows login.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "getAutoStartStatus",
    description: "Check whether Unknown AI is currently configured to auto-start on Windows login.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "listInstalledGames",
    description: "Scan and list detected installed PC games across Steam, Epic Games, and Windows shortcuts.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "launchGame",
    description: "Launch a PC game by title or ID.",
    parameters: { type: Type.OBJECT, properties: { name: { type: Type.STRING }, game_id: { type: Type.STRING } }, required: ["name"] },
  },
  {
    name: "downloadFile",
    description: "Download a file from a web URL into the user's Downloads folder.",
    parameters: { type: Type.OBJECT, properties: { url: { type: Type.STRING }, filename: { type: Type.STRING }, destination_folder: { type: Type.STRING } }, required: ["url"] },
  },
  {
    name: "playYouTube",
    description: "Search YouTube and directly start playing the top matching video in the browser.",
    parameters: { type: Type.OBJECT, properties: { query: { type: Type.STRING } }, required: ["query"] },
  },
  {
    name: "playMedia",
    description: "Play a movie, video, or audio file with VLC media player or default player.",
    parameters: { type: Type.OBJECT, properties: { path: { type: Type.STRING }, title: { type: Type.STRING }, app: { type: Type.STRING } } },
  },
  {
    name: "openPath",
    description: "Open a file or folder with its default application or an explicit safe program.",
    parameters: { type: Type.OBJECT, properties: { path: { type: Type.STRING }, app: { type: Type.STRING } }, required: ["path"] },
  },
];

export const ALL_GEMINI_LIVE_TOOL_DECLARATIONS: FunctionDeclaration[] = [
  ...(LIVE_AGENT_TOOL_DECLARATIONS as unknown as FunctionDeclaration[]),
  ...DESKTOP_TOOL_DECLARATIONS,
];

/** Map Gemini Live desktop/API-hub tool calls onto PermissionEngine capabilities. */
export function permissionForDirectTool(
  tool: string,
  args: Record<string, unknown>,
): { capability: Capability; context: PermissionContext } {
  const context: PermissionContext = {};
  if (typeof args.path === "string") context.path = args.path;
  if (typeof args.url === "string") {
    try {
      context.domain = new URL(args.url).hostname;
    } catch {
      /* non-URL */
    }
  }
  if (tool === "deleteFile" && args.permanent === true) context.permanent = true;

  if (["takeScreenshot", "saveScreenshot", "analyzeScreenshot", "readScreen", "viewScreen", "locateText", "getCursorPosition", "getActiveWindow", "listVisibleWindows", "waitForUi", "observeDesktopState"].includes(tool)) {
    return { capability: "SCREEN_CAPTURE", context };
  }
  if (["readFile", "openFolder", "listFiles", "searchFiles", "selectFiles", "systemInfo", "gpuInfo", "temperatureInfo", "getAutoStartStatus", "listInstalledGames"].includes(tool)) {
    return { capability: "READ_FILE", context };
  }
  if (["createFile", "renameFile", "moveFile", "createPythonFile", "createProjectFolder", "writeCodeFile"].includes(tool)) {
    return { capability: "WRITE_FILE", context };
  }
  if (tool === "deleteFile") return { capability: "DELETE_FILE", context };
  if (tool === "downloadFile") return { capability: "DOWNLOAD_FILE", context };
  if (tool === "runPythonScript") {
    context.command = `python ${String(args.path || "")}`.trim();
    return { capability: "RUN_COMMAND", context };
  }
  if (tool === "openPath") {
    return { capability: args.allow_executable === true ? "EXECUTE_DOWNLOAD" : "READ_FILE", context };
  }
  if (["requestPowerAction", "executePowerAction"].includes(tool)) {
    return { capability: "POWER_CONTROL", context };
  }
  if (["enableAutoStart", "disableAutoStart"].includes(tool)) {
    return { capability: "MODIFY_SYSTEM_SETTINGS", context };
  }
  if (["openApplication", "closeApplication", "minimizeWindow", "maximizeWindow", "closeWindow", "switchApplication", "launchGame", "playMedia"].includes(tool)) {
    return { capability: "LAUNCH_APP", context };
  }
  if (["openWebsite", "searchWeb", "searchYouTube", "searchGoogle", "searchGitHub", "playYouTube"].includes(tool)) {
    return { capability: "BROWSE_WEB", context };
  }
  if (["copySelected", "pasteClipboard", "getClipboard", "clearClipboard"].includes(tool)) {
    return { capability: "CLIPBOARD", context };
  }
  if (["searchApiCapabilities", "refreshApiCatalogue", "checkApiProvider", "callVerifiedApiAdapter", "convertCurrency"].includes(tool)) {
    return { capability: "NETWORK_API", context };
  }
  return { capability: "CONTROL_INPUT", context };
}
