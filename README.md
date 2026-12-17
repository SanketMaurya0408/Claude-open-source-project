# Unknown AI (2.1.0) — Desktop Companion & Developer Guide

**Unknown AI**  is a local-first Windows desktop AI assistant and 3D companion combining a **Stark Arc Reactor HUD** & **3D MMD/PMX character stage**, an **interactive always-on-top desktop mini companion**, **multi-provider AI routing** (Local Ollama, Google Gemini, Groq, NVIDIA NIM, Hugging Face, OpenAI, Anthropic), **sentence-streamed offline voice & SSE typed chat** (`LocalVoiceBridge` + persistent Windows SAPI worker + optional `whisper-cli` + privacy-filtered on-demand screen vision), and a **permission-checked Python desktop agent** (89 Windows tools).

---

## Quick Start: Download ZIP & Run in VS Code

### 1. Prerequisites

- **Windows 10 or Windows 11 (64-bit)** (required for the Win32 overlay companion, DPAPI secret storage, and Windows UI Automation agent)
- **Node.js 22+** (includes `npm`)
- **Python 3.11+ / 3.13** (with `pip`, used by `desktop_agent/`)
- *(Optional)* **[Ollama](https://ollama.com)** if you want 100% offline AI with no API keys
- *(Optional)* **Tesseract OCR** only if you want legacy OCR text-reading fallback

---

### 2. Download & Install Dependencies

1. On GitHub, click **Code → Download ZIP** (or `git clone`), then extract the ZIP (e.g. `Unknown-AI-main`).
2. Open **VS Code** → **File → Open Folder…** → select the extracted project folder.
3. Open the VS Code terminal (**`Ctrl + ~`** or **Terminal → New Terminal**).
   - *Tip (Windows PowerShell):* If `npm` fails with a script execution policy error, switch the terminal profile to **Command Prompt (`cmd`)** or run:
     ```powershell
     Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
     ```
4. Install Node dependencies:
   ```powershell
   npm install
   ```
5. Create a Python virtual environment inside `desktop_agent/.venv` and install the Python desktop agent packages:
   ```powershell
   python -m venv desktop_agent\.venv
   desktop_agent\.venv\Scripts\python.exe -m pip install -r desktop_agent\requirements.txt
   ```
   *(Calling `desktop_agent\.venv\Scripts\python.exe` directly avoids PowerShell activation policy issues, and `server.ts` automatically detects `desktop_agent\.venv\Scripts\python.exe` on startup.)*
6. *(Optional)* Copy `.env.example` to `.env` if you want environment overrides — **not required**, because you can enter API keys or choose local Ollama inside the app UI.

---

### 3. Run Inside VS Code

#### Option A — Full Desktop App + Mini Companion (Recommended)

```powershell
npm run app
```

- Builds `dist/` (`vite build` + `dist/server.cjs`) and launches Electron with the main window, system tray, and desktop mini companion overlay.

#### Option B — Web / Browser Dev Mode (Hot-Reload UI)

```powershell
npm run dev
```

- Starts the backend + Vite dev server on **`http://localhost:3000`**.
- Open `http://localhost:3000` in Chrome/Edge or VS Code's Simple Browser.
- *(Note: web-only mode runs the Core orb, Chat, 3D stage, and Agent; the always-on-top **desktop mini companion** requires Electron via Option A or Option C.)*

#### Option C — Double-Click Launchers (`Run-Unknown-AI.bat` / `Run-Unknown-AI.vbs`)

Because GitHub source downloads do **not** pre-package `dist/`, run this once in the VS Code terminal first:

```powershell
npm run build
```

After `npm run build` finishes, you can double-click `Run-Unknown-AI.bat` (with console) or `Run-Unknown-AI.vbs` (silent background launch) directly from File Explorer or VS Code.

---

### 4. First-Run Setup

1. **AI Provider / Key:** No API keys are shipped in this repository. First-run onboarding prompts you to enter an API key (Gemini, Groq, NVIDIA NIM, Hugging Face, OpenAI, or Anthropic) or unlock offline with **Ollama**. Secrets are stored encrypted per Windows user via DPAPI under `%APPDATA%\Unknown AI`.
2. **3D Character Model:** Third-party `.pmx` models are not bundled on GitHub. In onboarding or **Character Studio**, click **Import my character** and choose any `.pmx`, `.zip`, or character folder you have on your PC.

---

## What Is Excluded by Design

- **No bundled API keys.** Users supply their own provider keys or run offline with **Ollama**.
- **No third-party MMD models in source/public builds (`dist:public`).** Models imported locally stay private inside `%APPDATA%\Unknown AI\characters`.
- **No external Whisper weights bundled.** Windows SAPI synthesis/dictation works out of the box; optional local `whisper-cli.exe` and GGML `.bin` models can be configured in **Settings → Voice**.

---

## Verification Commands

| Script | Coverage |
|---|---|
| `npm run lint` | Full strict TypeScript check across frontend and backend (`tsc --noEmit`) |
| `npm test` | `lint`, core/security/voice unit & integration tests (`test:agent`), `test:characters`, `test:python` |
| `npm run test:all` | Full regression suite across `tests/`, `cognition/tests/`, and `api_hub/tests/` |
| `npm run test:smoke` | Launches Electron + Chromium preload bridge + Node backend + FastAPI desktop agent + SAPI loopback probe |
| `node scripts/smoke-stack.mjs --packaged` | Launches built `release/win-unpacked/Unknown AI.exe` against an isolated `--user-data-dir` |

---

## Build Standalone Windows Installers (`.exe`)

1. Rebuild the PyInstaller desktop agent (needed when packaging standalone builds or after editing `desktop_agent/`):
   ```powershell
   desktop_agent\.venv\Scripts\python.exe -m pip install pyinstaller
   desktop_agent\.venv\Scripts\python.exe -m PyInstaller --noconfirm desktop_agent.spec --distpath agent_dist
   ```
2. Build installers (`release/Unknown-AI-Setup-2.1.0.exe`, `release/Unknown-AI-Portable-2.1.0.exe`, `release/SHA256SUMS.txt`):
   ```powershell
   npm run dist
   ```
3. Build public installers without bundled character assets (`release-public/`):
   ```powershell
   npm run dist:public
   ```

When installing unsigned local builds on Windows 10/11, verify installer integrity against `release/SHA256SUMS.txt` (`Get-FileHash`).

---

## Project Map

| Path | Purpose |
|---|---|
| `src/` | React 19 UI, Stark Arc Reactor (`JarvisArcReactor`), 3D Three.js/MMD engine, companion renderer, Settings |
| `electron/` | Desktop shell (`main.cjs`), desktop companion overlay (`companion.cjs`, `companionPlanner.cjs`), Win32 FFI helpers (`win32.cjs`), tray/voice worker, C# launcher |
| `server.ts`, `runtime/` | Express + `/live` WebSocket server, multi-provider onboarding & runtime |
| `voice/` | `LocalVoiceBridge` (offline/multi-provider voice, Windows SAPI, Whisper CLI) |
| `models/` | Unified provider adapters (`gemini`, `local`, `groq`, `nvidia`, `huggingface`, `openai`, `anthropic`) |
| `agent/`, `cognition/`, `permissions/` | DAG planner, self-recovery, memory stores, capability/approval gates |
| `desktop_agent/` | Python FastAPI Windows UIA & input automation server (89 tools) |
| `tests/`, `scripts/`, `tools/` | Unit, integration, companion, character, smoke, checksum, and 3D import tooling |
| `Run-Unknown-AI.bat`, `Run-Unknown-AI.vbs` | Convenience Windows launchers after `npm run build` |

---

## Safety Architecture

- Provider API keys never leave the backend/DPAPI store and never reach renderer pages.
- High-risk desktop actions require explicit HMAC-bound user confirmation.
- On-screen text, documents, and web fetches are framed as untrusted input with SSRF private-IP guards (`safeFetch`).
- Emergency stop shortcut: `Ctrl+Alt+Shift+S` globally aborts active tasks at any time.

---

## License

The source code in this repository is released under the [MIT License](LICENSE), so anyone may use, modify and redistribute it with attribution.

The license covers this repository's own code. Third-party 3D character models (`.pmx`) are not bundled and stay under their authors' terms. Imported models remain private on your machine. Dependencies keep their own licenses.
