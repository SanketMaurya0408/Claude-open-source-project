import type { Express } from "express";
import { rateLimit } from "express-rate-limit";
import * as fs from "fs";
import path from "path";
import { getDesktopContextManager } from "./agent/desktopContext";
import { getJarvisOrchestrator } from "./agent/orchestration/jarvisOrchestrator";
import { getUnifiedContextEngine } from "./agent/orchestration/unifiedContextEngine";
import { getProactiveAssistanceEngine } from "./agent/proactiveAssistance";
import { ProjectAwarenessEngine } from "./agent/projectAwareness";
import { getScreenUnderstandingEngine } from "./agent/screenUnderstanding";
import { getVisualIntelligenceEngine } from "./agent/visualIntelligence";
import { getAdvancedMemoryStore } from "./server_memory";
import type { ServerRoutesDeps } from "./server_routes";
import { ScreenVisionPipeline, type ScreenVisionFrame } from "./server_screenVision";
import { appEvents } from "./shared/appEvents";
import { assertSafeExternalUrl, readResponseTextWithLimit, safeFetch } from "./shared/netSafety";
import { stripHtmlNoise, stripHtmlTags } from "./agent/webFetch";
import { handleVoiceCommandRequest } from "./voice/localVoiceBridge";

/** Register desktop intelligence, orchestration, voice, telemetry, log, and proxy routes. */
export function registerDesktopAndSystemRoutes(app: Express, deps: ServerRoutesDeps): void {
  const {
    runtime,
    cognition,
    callDesktopAgent,
    activeScreenVisionPipelines,
    logsDir: LOGS_DIR,
    desktopAgentUrl: DESKTOP_AGENT_URL,
    logCommand,
    logStartup,
    logError,
  } = deps;

  // ---------------------------------------------------------------------------
  // V1.9: Desktop Situational Awareness & Intelligence REST API Endpoints
  // ---------------------------------------------------------------------------
  app.get("/api/desktop/context", async (_req, res) => {
    try {
      const desktop = getDesktopContextManager();
      const ctx = await desktop.getSituationalContext();
      res.json({ ok: true, context: ctx });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/desktop/project", async (_req, res) => {
    try {
      const store = getAdvancedMemoryStore();
      const engine = new ProjectAwarenessEngine(store);
      const plan = await engine.buildContinuationPlan();
      res.json({ ok: true, project: plan });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/desktop/capture", async (req, res) => {
    try {
      const screen = getScreenUnderstandingEngine();
      const frame = await screen.captureFrame(req.body || {});
      res.json({ ok: true, frame });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/desktop/ui-elements", async (_req, res) => {
    try {
      const visual = getVisualIntelligenceEngine();
      const elements = await visual.inspectElements();
      res.json({ ok: true, elements });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/desktop/proactive-suggestions", (_req, res) => {
    try {
      const proactive = getProactiveAssistanceEngine();
      res.json({ ok: true, suggestions: proactive.getPendingSuggestions(), settings: proactive.getSettings() });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/desktop/proactive-config", (req, res) => {
    try {
      const proactive = getProactiveAssistanceEngine();
      if (req.body) proactive.updateSettings(req.body);
      res.json({ ok: true, settings: proactive.getSettings() });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/desktop/proactive-dismiss", (req, res) => {
    try {
      const proactive = getProactiveAssistanceEngine();
      if (req.body?.id) proactive.dismissSuggestion(String(req.body.id));
      res.json({ ok: true });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // --- Milestone V2.0: Unified JARVIS Orchestrator Endpoints ---
  app.get("/api/orchestration/telemetry", (_req, res) => {
    try {
      const orchestrator = getJarvisOrchestrator();
      res.json({ ok: true, telemetry: orchestrator.getTelemetry() });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/orchestration/input", async (req, res) => {
    try {
      const orchestrator = getJarvisOrchestrator();
      const result = await orchestrator.handleInput(req.body || { type: "text", utterance: "" });
      res.json({ ok: true, result });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/orchestration/context", async (req, res) => {
    try {
      const query = req.query.q ? String(req.query.q) : undefined;
      const contextEngine = getUnifiedContextEngine();
      const packet = await contextEngine.assembleContext(query);
      res.json({ ok: true, context: packet });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // V2: Agent health proxy (for the Settings panel — avoids direct :8765 call
  // which may fail due to CORS when served on a different origin).
  app.get("/api/agent-health", async (_req, res) => {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3000);
      const r = await fetch(`${DESKTOP_AGENT_URL}/health`, { signal: ctrl.signal });
      clearTimeout(timer);
      if (r.ok) {
        const d = await r.json();
        res.json({ online: true, tool_count: d.tool_count });
      } else {
        res.json({ online: false });
      }
    } catch {
      res.json({ online: false });
    }
  });

  // System telemetry proxy (for HUD widgets & hardware telemetry)
  app.get("/api/system-telemetry", async (_req, res) => {
    try {
      const data = await callDesktopAgent("systemInfo", {});
      if (data && !data.error) {
        res.json({ ...data, ok: true });
      } else {
        res.status(503).json({ ok: false, error: data?.error || "Agent unavailable" });
      }
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || String(err) });
    }
  });

  // -------------------------------------------------------------------------
  // Background Voice & Wake Word HTTP API
  // -------------------------------------------------------------------------
  const serverVoiceState = {
    state: "IDLE_LISTENING",
    activeEngine: "local_vad_keyword",
    wakePhrase: "Hey Friday",
    alwaysListen: true,
    porcupineAvailable: false,
    openWakeWordAvailable: false,
    statusMessage: "Background listening active for 'Hey Friday'",
    lastCommand: "",
    lastCommandAt: 0,
  };

  app.get("/api/voice/status", (_req, res) => {
    res.json({
      ok: true,
      ...serverVoiceState,
      timestamp: Date.now(),
    });
  });

  app.post("/api/voice/control", (req, res) => {
    const action = String(req.body?.action || "");
    switch (action) {
      case "start":
      case "resume":
        serverVoiceState.state = "IDLE_LISTENING";
        serverVoiceState.statusMessage = `Listening for "${serverVoiceState.wakePhrase}"`;
        break;
      case "stop":
      case "pause":
        serverVoiceState.state = "DISABLED";
        serverVoiceState.statusMessage = "Voice listening paused";
        break;
      case "set_wake_phrase":
        if (req.body?.phrase) {
          serverVoiceState.wakePhrase = String(req.body.phrase).trim().slice(0, 80);
          serverVoiceState.statusMessage = `Listening for "${serverVoiceState.wakePhrase}"`;
        }
        break;
      case "set_engine":
        if (req.body?.engine) {
          serverVoiceState.activeEngine = String(req.body.engine).trim().slice(0, 48);
        }
        break;
      case "update_state":
        if (req.body?.state) {
          serverVoiceState.state = String(req.body.state).trim().slice(0, 48);
        }
        break;
      default:
        return res.status(400).json({ ok: false, error: "Unknown voice control action" });
    }
    appEvents.publish("voice.state_changed", { ...serverVoiceState, action, at: Date.now() });
    res.json({ ok: true, ...serverVoiceState });
  });

  app.post("/api/voice/command", async (req, res) => {
    try {
      const command = String(req.body?.command || "").trim();
      if (!command) {
        return res.status(400).json({ ok: false, error: "Command is required." });
      }

      serverVoiceState.lastCommand = command;
      serverVoiceState.lastCommandAt = Date.now();
      serverVoiceState.state = "EXECUTING_TASK";
      appEvents.publish("voice.state_changed", { ...serverVoiceState, at: Date.now() });

      const outcome = await handleVoiceCommandRequest(command, {
        runtime,
        recall: async (query, limit) => {
          const adv = await getAdvancedMemoryStore().retrieve({ text: query, limit, minConfidence: 0.35 }).catch(() => []);
          const cog = await cognition.memories.retrieve({ text: query, limit, minConfidence: 0.35 }).catch(() => []);
          return [...new Set([...adv.map((m) => m.text), ...cog.map((m) => m.content)])].slice(0, limit || 3);
        },
        updateState: (nextState) => {
          serverVoiceState.state = nextState;
          appEvents.publish("voice.state_changed", { ...serverVoiceState, at: Date.now() });
        },
      });

      res.json(outcome);
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || String(err) });
    }
  });

  // -------------------------------------------------------------------------
  // Screen Vision HTTP API
  // -------------------------------------------------------------------------
  // POST /api/screen-vision  -> capture the user's desktop and return a JPEG.
  // The endpoint is stateless from the caller's perspective; if a live
  // WebSocket session is active, the captured frame is also pushed into the
  // Gemini Live multimodal stream so the model can describe it.
  // -------------------------------------------------------------------------
  app.post("/api/screen-vision", async (req, res) => {
    try {
      const maxDim = Math.max(320, Math.min(1920, Number(req.body?.max_dim) || 1024));
      const keepFile = Boolean(req.body?.keep_file);

      // Use the most recent live pipeline if available so the captured frame
      // also reaches the multimodal model. Falls back to a direct agent call.
      const livePipeline = pickLatestScreenVisionPipeline();
      let frame: ScreenVisionFrame | null = null;
      if (livePipeline) {
        frame = await livePipeline.captureAndInject("manual", maxDim);
      }
      if (!frame) {
        const agentResult = await callDesktopAgent("viewScreen", { max_dim: maxDim, keep_file: keepFile });
        if (!agentResult.ok || !agentResult.result) {
          // Try takeScreenshot as a last-resort fallback.
          const fallback = await callDesktopAgent("takeScreenshot", { include_image: true, max_dim: maxDim });
          if (!fallback.ok || !fallback.result) {
            return res.status(503).json({
              error: agentResult.error || fallback.error || "Screen capture failed.",
            });
          }
          const payload = fallback.result as Record<string, unknown>;
          const image = typeof payload.image_base64 === "string" ? payload.image_base64 : "";
          if (!image) {
            return res.status(503).json({ error: "Capture returned no image." });
          }
          return res.json({
            ok: true,
            width: Number(payload.width) || 0,
            height: Number(payload.height) || 0,
            active_window: typeof payload.active_window === "string" ? payload.active_window : null,
            image_base64: image,
            image_mime: typeof payload.image_mime === "string" ? payload.image_mime : "image/jpeg",
            source: "takeScreenshot",
          });
        }
        const payload = agentResult.result as Record<string, unknown>;
        const image = typeof payload.image_base64 === "string" ? payload.image_base64 : "";
        if (!image) {
          return res.status(503).json({ error: "Capture returned no image." });
        }
        frame = {
          ok: true,
          imageBase64: image,
          mimeType: typeof payload.image_mime === "string" ? payload.image_mime : "image/jpeg",
          width: Number(payload.width) || 0,
          height: Number(payload.height) || 0,
          activeWindow: typeof payload.active_window === "string" ? payload.active_window : null,
          source: "viewScreen",
          capturedAt: Date.now(),
        };
      }

      res.json({
        ok: true,
        width: frame.width,
        height: frame.height,
        active_window: frame.activeWindow || null,
        image_base64: frame.imageBase64,
        image_mime: frame.mimeType,
        source: frame.source,
      });
    } catch (err: any) {
      console.error("[ScreenVision] HTTP API error:", err);
      res.status(500).json({ error: err?.message || String(err) });
    }
  });

  /**
   * Pick the most recently-registered screen-vision pipeline. The map keeps
   * insertion order, so the last entry is the freshest live connection.
   */
  function pickLatestScreenVisionPipeline(): ScreenVisionPipeline | null {
    let latest: ScreenVisionPipeline | null = null;
    for (const pipeline of activeScreenVisionPipelines.values()) {
      latest = pipeline;
    }
    return latest;
  }

  const desktopReadRateLimiter = rateLimit({
    windowMs: 60_000,
    limit: 120,
    standardHeaders: false,
    legacyHeaders: false,
  });

  // V2: Logs API — returns recent log entries (last 100 lines) for display.
  app.get("/api/logs/:file", desktopReadRateLimiter, async (req, res) => {
    try {
      const fileName = String(req.params.file);
      // Whitelist to prevent directory traversal.
      if (!["commands", "startup", "errors", "cognition", "model_history"].includes(fileName)) {
        return res.status(400).json({ error: "Invalid log file. Use: commands, startup, errors, cognition, or model_history." });
      }
      const logPath = path.join(LOGS_DIR, `${fileName}.log`);
      if (!fs.existsSync(logPath)) {
        return res.json({ lines: [], file: fileName });
      }
      const stat = fs.statSync(logPath);
      const maxTailBytes = 256 * 1024;
      const start = Math.max(0, stat.size - maxTailBytes);
      const readLen = stat.size - start;
      let content = "";
      if (readLen > 0) {
        const fd = fs.openSync(logPath, "r");
        try {
          const buf = Buffer.allocUnsafe(readLen);
          const bytesRead = fs.readSync(fd, buf, 0, readLen, start);
          content = buf.subarray(0, bytesRead).toString("utf-8");
        } finally {
          fs.closeSync(fd);
        }
      }
      const lines = content.split("\n").filter(Boolean).slice(-100);
      res.json({ lines, file: fileName });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Safe Server-Side Scraper & HTML Proxy endpoint
  app.get("/api/proxy", async (req, res) => {
    try {
      const url = req.query.url as string;
      if (!url) {
        return res.status(400).json({ error: "Missing 'url' parameter." });
      }
      await assertSafeExternalUrl(url);

      console.log("[Proxy Scraper] Fetching external content for:", String(url).slice(0, 500));
      const response = await safeFetch(url, {
        signal: AbortSignal.timeout(15_000),
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36"
        }
      });

      if (!response.ok) {
        await response.body?.cancel?.().catch(() => undefined);
        throw new Error(`Scraper failed to load page: status ${response.status}`);
      }

      const rawHtml = await readResponseTextWithLimit(response, 2_000_000, "Web page");
      const html = stripHtmlNoise(rawHtml);

      // Simple regex-based HTML parsers for standard items
      const titleMatch = html.match(/<title>(.*?)<\/title>/i);
      const title = titleMatch ? titleMatch[1].trim() : "";

      // Extract high-level headings (h1, h2, h3)
      const headings: string[] = [];
      const headingMatches = html.matchAll(/<h([1-3])\b[^>]*>(.*?)<\/h\1>/gi);
      for (const match of headingMatches) {
        const text = stripHtmlTags(match[2], "").trim();
        if (text && text.length > 3 && text.length < 120 && !headings.includes(text)) {
          headings.push(text);
        }
      }

      // Extract organic anchor links
      const links: { text: string; href: string }[] = [];
      const linkMatches = html.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>(.*?)<\/a>/gi);
      for (const match of linkMatches) {
        let href = match[1].trim();
        const text = stripHtmlTags(match[2], "").trim();
        
        if (text && text.length > 2 && text.length < 100) {
          if (href.startsWith("/")) {
            try {
              const u = new URL(url);
              href = `${u.protocol}//${u.host}${href}`;
            } catch {}
          }
          if (href.startsWith("http://") || href.startsWith("https://")) {
            links.push({ text, href });
          }
        }
      }

      // Extract general copy paragraphs
      const paragraphs: string[] = [];
      const paragraphMatches = html.matchAll(/<p\b[^>]*>(.*?)<\/p>/gi);
      for (const match of paragraphMatches) {
        const text = stripHtmlTags(match[1], "").trim();
        if (text && text.length > 25 && text.length < 600 && !paragraphs.includes(text)) {
          paragraphs.push(text);
        }
      }

      // Extract button elements
      const buttons: string[] = [];
      const buttonMatches = html.matchAll(/<button\b[^>]*>(.*?)<\/button>/gi);
      for (const match of buttonMatches) {
        const text = stripHtmlTags(match[1], "").trim();
        if (text && text.length > 1 && text.length < 60 && !buttons.includes(text)) {
          buttons.push(text);
        }
      }

      res.json({
        url,
        title,
        headings: headings.slice(0, 15),
        links: links.filter(l => !l.href.includes("javascript:")).slice(0, 30),
        buttons: buttons.slice(0, 15),
        paragraphs: paragraphs.slice(0, 12)
      });

    } catch (err: any) {
      console.error("[Proxy Scraper] Error fetching URL:", String(req.query.url || "").slice(0, 500), err?.message || err);
      res.status(500).json({ error: `Scraper error: ${err.message}` });
    }
  });

  // Legacy embedded browser HTML proxy disabled to prevent cross-site remote HTML
  // from running under Unknown AI's local origin; external pages open in default browser.
  app.get("/api/web-proxy", (_req, res) => {
    res.status(410).json({
      ok: false,
      error: "Same-origin web proxy is disabled for security isolation.",
    });
  });
}
