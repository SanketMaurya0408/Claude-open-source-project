# Speed 2.1.0 â€” Source Code & Developer Guide

Speed (MYRAA Core) is a local-first Windows desktop AI assistant and 3D companion combining a **Stark Arc Reactor HUD** & **3D MMD/PMX character stage**, **multi-provider AI routing** (Local Ollama, Google Gemini, Groq, NVIDIA NIM, Hugging Face, OpenAI, Anthropic), **sentence-streamed offline voice & SSE typed chat** (`LocalVoiceBridge` + persistent Windows SAPI worker + optional `whisper-cli` + automatic privacy-filtered on-demand screen vision), and a **permission-checked Python desktop agent** (89 Windows tools).

---

## What Is Excluded by Design

- **No bundled API keys.** Every user supplies their own key(s) or runs completely offline with **Ollama**; secrets are encrypted per Windows user via DPAPI in `%APPDATA%\Speed` (`MYRAA_DATA_DIR`), never embedded in builds.
- **No third-party MMD models in public builds (`dist:public`).** Import any `.pmx` or `.zip` archive via first-run onboarding or **Settings â†’ Character â†’ Character Studio**.
- **No external Whisper weights bundled.** Windows SAPI synthesis/dictation works out of the box; users can optionally point **Settings â†’ Voice â†’ Whisper CLI binary / model file** to local `whisper-cli.exe` and GGML `.bin` files.

---

## Requirements

- Windows 10 or Windows 11 (64-bit)
- Node.js 22+
- Python 3.13 (`desktop_agent/.venv` or system Python with `desktop_agent/requirements.txt`)
- Optional for 100% offline inference: [Ollama](https://ollama.com) with a local model (e.g. `qwen3.5:4b`)

---

## Run & Verify in Development

```powershell
npm install
pip install -r desktop_agent/requirements.txt
npm run dev
```

Open `http://localhost:3000` in Chrome, or launch the full desktop shell:

```powershell
npm run app
```

### Verification Commands

| Script | Coverage |
|---|---|
| `npm run lint` | Full strict TypeScript check across frontend and backend (`tsc --noEmit`) |
| `npm test` | `lint`, core/security/voice unit & integration tests (`test:agent`), `test:characters`, `test:python` |
| `npm run test:all` | Full 48-suite regression suite including installer PE & `SHA256SUMS.txt` verification |
| `npm run test:smoke` | Launches real Electron + Chromium preload bridge + Node backend + FastAPI desktop agent + SAPI loopback probe |
| `node scripts/smoke-stack.mjs --packaged` | Launches built `release/win-unpacked/Speed.exe` against a clean empty `--user-data-dir` |

---

## Build Installers

1. Rebuild the PyInstaller desktop agent (when modifying `desktop_agent/`):
   ```powershell
   pip install pyinstaller
   pyinstaller --noconfirm desktop_agent.spec --distpath agent_dist
   ```
2. Build owner installers (`release/Speed-Setup-2.1.0.exe`, `release/Speed-Portable-2.1.0.exe`, `release/SHA256SUMS.txt`):
   ```powershell
   npm run dist
   ```
3. Build public installers without bundled character assets (`release-public/`):
   ```powershell
   npm run dist:public
   ```

When installing unsigned local builds on Windows 10/11, verify installer integrity against `release/SHA256SUMS.txt` (`Get-FileHash`) before bypassing Windows Defender SmartScreen.

---

## Project Map

| Path | Purpose |
|---|---|
| `src/` | React 19 UI, Stark Arc Reactor (`JarvisArcReactor`), 3D Three.js/MMD engine, Settings |
| `electron/` | Desktop shell (`main.cjs`), preload IPC, tray/background voice worker, C# launcher |
| `server.ts`, `runtime/` | Express + `/live` WebSocket server, multi-provider onboarding & runtime |
| `voice/` | `LocalVoiceBridge` (offline/multi-provider voice, Windows SAPI, Whisper CLI, SAPI loopback) |
| `models/` | Unified provider adapters (`gemini`, `local`, `groq`, `nvidia`, `huggingface`, `openai`, `anthropic`) |
| `agent/`, `cognition/`, `permissions/` | DAG planner, self-recovery, memory stores, capability/approval gates |
| `desktop_agent/` | Python FastAPI Windows UIA & input automation server (89 tools) |
| `tests/`, `scripts/` | Unit, integration, character, smoke, checksum, and build tooling |

---

## Safety Architecture

- Provider API keys never leave the backend/DPAPI store and never reach renderer pages.
- High-risk desktop actions require explicit HMAC-bound user confirmation.
- On-screen text, documents, and web fetches are framed as untrusted input with SSRF private-IP guards (`safeFetch`).
- Emergency stop shortcut: `Ctrl+Alt+Shift+S` globally aborts active tasks at any time.
