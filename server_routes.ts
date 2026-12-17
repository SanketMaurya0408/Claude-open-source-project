import type { Express } from "express";
import * as fs from "fs";
import path from "path";
import { GoogleGenAI } from "@google/genai";
import type { ApiHubService, ApiProviderStatus } from "./api_hub";
import type { CognitiveRuntime, GoalPlanner, ToolExecutor, ToolRegistry } from "./cognition";
import type { UnknownAiRuntime } from "./runtime/unknownAiRuntime";
import { buildOnboardingConfig } from "./runtime/onboarding";
import {
  CLOUD_MEMORY_DISCLOSURE,
  getAdvancedMemoryStore,
  isAutoMemoryEnabled,
  isCloudMemorySyncEnabled,
  setAutoMemoryEnabled,
  setCloudMemorySyncEnabled,
} from "./server_memory";
import { dataFile, hasGeminiApiKey, setGeminiApiKey } from "./server_paths";
import { ScreenVisionPipeline } from "./server_screenVision";
import { registerDesktopAndSystemRoutes } from "./server_routes_desktop";

export interface ServerRoutesDeps {
  runtime: UnknownAiRuntime;
  cognition: CognitiveRuntime;
  apiHub: ApiHubService;
  toolRegistry: ToolRegistry;
  toolExecutor: ToolExecutor;
  goalPlanner: GoalPlanner;
  processCognitiveEvent: (event: Parameters<CognitiveRuntime["process"]>[0]) => Promise<unknown>;
  callDesktopAgent: (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<any>;
  activeScreenVisionPipelines: Map<string, ScreenVisionPipeline>;
  logsDir: string;
  desktopAgentUrl: string;
  logCommand: (message: string) => void;
  logStartup: (message: string) => void;
  logError: (message: string) => void;
}

/** Register backend HTTP API routes on the Express app. */
export function registerServerRoutes(app: Express, deps: ServerRoutesDeps): void {
  const {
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
  } = deps;

  app.get("/api/cognition/status", (_req, res) => {
    res.json({
      ...cognition.status(),
      pendingConfirmations: toolExecutor.confirmations.list().map((item) => ({
        id: item.id,
        tool: item.tool,
        riskLevel: item.riskLevel,
        reason: item.reason,
        createdAt: item.createdAt,
        expiresAt: item.expiresAt,
      })),
      tools: toolRegistry.list(),
    });
  });

  app.get("/api/api-hub/status", (_req, res) => {
    res.json(apiHub.status());
  });

  app.get("/api/api-hub/search", (req, res) => {
    const query = String(req.query.q || "").trim();
    if (!query) return res.status(400).json({ error: "Query parameter 'q' is required." });
    res.json({
      query,
      providers: apiHub.registry.search(query, {
        limit: Math.max(1, Math.min(30, Number(req.query.limit) || 8)),
        readyOnly: String(req.query.readyOnly || "").toLowerCase() === "true",
      }),
      verifiedAdapters: apiHub.adapters.list(query).filter((adapter) => adapter.verified),
    });
  });

  app.get("/api/api-hub/providers", (req, res) => {
    const allowedStatuses = new Set<ApiProviderStatus>([
      "READY_NO_AUTH", "NEEDS_API_KEY", "NEEDS_OAUTH", "BROKEN", "UNSUPPORTED", "UNKNOWN",
    ]);
    const requestedStatus = String(req.query.status || "") as ApiProviderStatus;
    if (requestedStatus && !allowedStatuses.has(requestedStatus)) {
      return res.status(400).json({ error: "Invalid provider status." });
    }
    res.json(apiHub.registry.list({
      category: typeof req.query.category === "string" ? req.query.category : undefined,
      status: requestedStatus || undefined,
      limit: Math.max(1, Math.min(500, Number(req.query.limit) || 100)),
    }));
  });

  app.post("/api/api-hub/sync", async (req, res) => {
    try {
      const summary = await apiHub.sync(req.body?.force === true);
      res.json({ ...summary, metadata: apiHub.registry.getMetadata() });
    } catch (error) {
      logError(`API_CATALOGUE_SYNC_FAILED: ${error instanceof Error ? error.message : String(error)}`);
      res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/api-hub/providers/:providerId/health", async (req, res) => {
    try {
      res.json(await apiHub.checkProvider(req.params.providerId));
    } catch (error) {
      res.status(404).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/api/api-hub/adapters", (req, res) => {
    res.json(apiHub.adapters.list(typeof req.query.capability === "string" ? req.query.capability : undefined));
  });

  app.post("/api/api-hub/adapters/:adapterId/call", async (req, res) => {
    try {
      const parameters = req.body?.parameters;
      if (parameters !== undefined && (!parameters || typeof parameters !== "object" || Array.isArray(parameters))) {
        return res.status(400).json({ error: "parameters must be an object." });
      }
      res.json(await apiHub.callAdapter(req.params.adapterId, parameters || {}));
    } catch (error) {
      res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  if (!["0", "false", "no", "off"].includes(String(process.env.UNKNOWN_AI_API_CATALOGUE_SYNC || "true").toLowerCase())) {
    void apiHub.sync(false).then((summary) => {
      logStartup(`API_CATALOGUE_READY providers=${summary.providerCount} categories=${summary.categories}`);
    }).catch((error) => {
      // A stale cached registry remains usable when the upstream repository or
      // network is temporarily unavailable.
      logError(`API_CATALOGUE_BACKGROUND_SYNC_FAILED: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  app.post("/api/cognition/pause", async (req, res) => {
    toolExecutor.cancelAll();
    await cognition.pauseAutonomy(String(req.body?.reason || "user_requested"));
    res.json({ ok: true, autonomyPaused: true });
  });

  app.post("/api/cognition/resume", async (_req, res) => {
    await cognition.resumeAutonomy();
    res.json({ ok: true, autonomyPaused: false });
  });

  app.post("/api/cognition/confirm", async (req, res) => {
    const confirmationId = String(req.body?.confirmationId || "");
    if (!confirmationId) return res.status(400).json({ error: "confirmationId is required." });
    const outcome = await toolExecutor.confirm(confirmationId);
    res.status(outcome.success ? 200 : 409).json(outcome);
  });

  app.post("/api/cognition/simulate", async (req, res) => {
    if (process.env.NODE_ENV === "production" && !cognition.config.debug) {
      return res.status(404).json({ error: "Simulation is available only in development/debug mode." });
    }
    const input = req.body;
    if (!input || typeof input.type !== "string" || typeof input.source !== "string") {
      return res.status(400).json({ error: "A structured event with type and source is required." });
    }
    const outcome = await cognition.process({ ...input, source: "simulation" });
    res.json(outcome);
  });

  app.get("/api/goals", async (req, res) => {
    try {
      if (req.query.source === "memory" || req.query.v18 === "true") {
        const store = getAdvancedMemoryStore();
        await store.initialize();
        return res.json(store.queryGoals());
      }
      res.json(cognition.goals.list());
    } catch {
      res.json(cognition.goals.list());
    }
  });

  app.post("/api/goals", async (req, res) => {
    try {
      const goal = await cognition.goals.create(req.body || {});
      await processCognitiveEvent({
        type: "goal.created",
        source: "goal",
        importance: goal.priority,
        projectId: goal.projectId || undefined,
        metadata: { goalId: goal.id, text: goal.objective },
      });
      res.status(201).json(goal);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.patch("/api/goals/:goalId/tasks/:taskId", async (req, res) => {
    try {
      const goal = await cognition.goals.updateTask(req.params.goalId, req.params.taskId, req.body || {});
      await processCognitiveEvent({
        type: "task.status_changed",
        source: "task",
        importance: 0.58,
        projectId: goal.projectId || undefined,
        metadata: { goalId: goal.id, taskId: req.params.taskId, status: req.body?.status },
      });
      res.json(goal);
    } catch (error) {
      res.status(404).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/goals/:goalId/cancel", async (req, res) => {
    try {
      toolExecutor.cancelAll();
      const goal = await cognition.goals.cancel(req.params.goalId, String(req.body?.reason || "Cancelled by user."));
      await processCognitiveEvent({
        type: "task.cancelled",
        source: "task",
        importance: 0.85,
        projectId: goal.projectId || undefined,
        metadata: { goalId: goal.id, reason: req.body?.reason || "user_requested" },
      });
      res.json(goal);
    } catch (error) {
      res.status(404).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/goals/:goalId/plan", async (req, res) => {
    const goal = cognition.goals.get(req.params.goalId);
    if (!goal) return res.status(404).json({ error: "Goal not found." });
    try {
      await processCognitiveEvent({
        type: "goal.plan_started",
        source: "goal",
        importance: goal.priority,
        projectId: goal.projectId || undefined,
        metadata: { goalId: goal.id, text: goal.objective },
      });
      const planned = await goalPlanner.plan(goal);
      const updated = await cognition.goals.setPlan(goal.id, planned);
      await processCognitiveEvent({
        type: "goal.plan_completed",
        source: "goal",
        importance: 0.68,
        projectId: goal.projectId || undefined,
        metadata: { goalId: goal.id, taskCount: planned.length },
      });
      res.json(updated);
    } catch (error) {
      await processCognitiveEvent({
        type: "goal.plan_failed",
        source: "goal",
        importance: 0.76,
        projectId: goal.projectId || undefined,
        metadata: { goalId: goal.id, error: error instanceof Error ? error.message : String(error) },
      });
      res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/api/skills", (req, res) => {
    res.json(cognition.skills.list(typeof req.query.projectId === "string" ? req.query.projectId : undefined));
  });

  app.post("/api/skills", async (req, res) => {
    if (!cognition.config.skillLearningEnabled) {
      return res.status(403).json({ error: "Skill learning is disabled by feature flag." });
    }
    try {
      const skill = await cognition.skills.learn(req.body || {});
      await cognition.memories.add({
        kind: "skill",
        content: `${skill.name}: ${skill.description}. Expected outcome: ${skill.expectedOutcome}`,
        projectId: skill.projectId,
        tags: ["verified-skill", skill.name],
        confidence: skill.confidence,
        importance: 0.72,
        source: "skill-manager",
        sourceId: skill.id,
      });
      await processCognitiveEvent({
        type: "memory.new_skill_learned",
        source: "memory",
        importance: 0.72,
        projectId: skill.projectId || undefined,
        metadata: { skillId: skill.id, text: skill.description },
      });
      res.status(201).json(skill);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/skills/:skillId/outcome", async (req, res) => {
    try {
      const skill = await cognition.skills.recordOutcome(req.params.skillId, req.body?.succeeded === true);
      res.json(skill);
    } catch (error) {
      res.status(404).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // ---------------------------------------------------------------------------
  // V1.7: Advanced Memory & Intelligence REST API Endpoints
  // ---------------------------------------------------------------------------
  app.get("/api/memories", async (req, res) => {
    try {
      const store = getAdvancedMemoryStore();
      await store.initialize();
      const q = typeof req.query.q === "string" ? req.query.q : undefined;
      const category = typeof req.query.category === "string" ? req.query.category as any : undefined;
      const memories = await store.retrieve({
        text: q,
        categories: category ? [category] : undefined,
        limit: 100,
        minConfidence: 0.1,
        includeInactive: req.query.includeInactive === "true",
      });
      res.json(memories);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/memories", async (req, res) => {
    try {
      const { category, text, confidence, importance } = req.body;
      if (!text || typeof text !== "string") {
        return res.status(400).json({ error: "Text parameter is required." });
      }
      const store = getAdvancedMemoryStore();
      await store.initialize();
      const newMemory = await store.addMemory({
        category,
        text,
        confidence: typeof confidence === "number" ? confidence : 0.85,
        importance: typeof importance === "number" ? importance : 0.7,
        source: "user",
      });
      await processCognitiveEvent({
        type: "memory.created",
        source: "memory",
        importance: newMemory.importance || 0.62,
        metadata: { memoryId: newMemory.id, text: newMemory.text },
      });
      res.status(201).json(newMemory);
    } catch (e: any) {
      res.status(400).json({ error: e.message });
    }
  });

  app.put("/api/memories/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const { text, category } = req.body;
      const store = getAdvancedMemoryStore();
      await store.initialize();
      const updated = await store.updateMemory(id, { text, category });
      if (!updated) {
        return res.status(404).json({ error: `Memory with id ${id} not found.` });
      }
      res.json(updated);
    } catch (e: any) {
      res.status(400).json({ error: e.message });
    }
  });

  app.delete("/api/memories/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const store = getAdvancedMemoryStore();
      await store.initialize();
      const deleted = await store.deleteMemory(id);
      res.json({ success: true, deleted });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.delete("/api/memories", async (req, res) => {
    try {
      const category = typeof req.query.category === "string" ? req.query.category as any : undefined;
      const store = getAdvancedMemoryStore();
      await store.initialize();
      const removed = await store.clearMemories(category);
      res.json({ success: true, removedCount: removed });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/memories/export", async (req, res) => {
    try {
      const store = getAdvancedMemoryStore();
      await store.initialize();
      const exportData = store.exportData();
      res.setHeader("Content-Disposition", 'attachment; filename="mr-friday-memories.json"');
      res.setHeader("Content-Type", "application/json");
      res.json(exportData);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/memories/task-history", async (req, res) => {
    try {
      const query = typeof req.query.query === "string" ? req.query.query : "";
      const store = getAdvancedMemoryStore();
      await store.initialize();
      const result = store.queryTaskHistory(query);
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/memories/preferences", async (req, res) => {
    try {
      const domain = typeof req.query.domain === "string" ? req.query.domain : "browser";
      const store = getAdvancedMemoryStore();
      await store.initialize();
      const preference = store.resolvePreference(domain);
      res.json({ domain, preference });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/memories/goals", async (req, res) => {
    try {
      const store = getAdvancedMemoryStore();
      await store.initialize();
      const status = typeof req.query.status === "string" ? (req.query.status as any) : undefined;
      const goals = store.queryGoals({ status });
      res.json({ goals });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/settings/memory", (req, res) => {
    res.json({
      autoMemoryEnabled: isAutoMemoryEnabled(),
      cloudMemorySync: isCloudMemorySyncEnabled(),
      cloudDisclosure: CLOUD_MEMORY_DISCLOSURE,
    });
  });

  app.post("/api/settings/memory", (req, res) => {
    const { autoMemoryEnabled, cloudMemorySync } = req.body;
    if (typeof autoMemoryEnabled === "boolean") {
      setAutoMemoryEnabled(autoMemoryEnabled);
    }
    if (typeof cloudMemorySync === "boolean") {
      setCloudMemorySyncEnabled(cloudMemorySync);
    }
    res.json({
      success: true,
      autoMemoryEnabled: isAutoMemoryEnabled(),
      cloudMemorySync: isCloudMemorySyncEnabled(),
      cloudDisclosure: CLOUD_MEMORY_DISCLOSURE,
    });
  });

  // ---------------------------------------------------------------------------
  // V2: Settings API — mirrors the memory persistence pattern.
  // Reads/writes settings.json so the Python agent can also check auto-start.
  // ---------------------------------------------------------------------------
  const SETTINGS_FILE = dataFile("settings.json");

  function loadSettingsFile(): Record<string, unknown> {
    try {
      if (fs.existsSync(SETTINGS_FILE)) {
        return JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf-8"));
      }
    } catch { /* corrupt file — return defaults */ }
    return {};
  }

  function saveSettingsFile(data: Record<string, unknown>): void {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(data, null, 2), "utf-8");
  }

  app.get("/api/settings", async (_req, res) => {
    try {
      res.json(loadSettingsFile());
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/settings", async (req, res) => {
    try {
      const patch = req.body;
      if (!patch || typeof patch !== "object") {
        return res.status(400).json({ error: "Request body must be a JSON object." });
      }
      const current = loadSettingsFile();
      const next = { ...current, ...patch };
      saveSettingsFile(next);

      // If auto-start toggled, relay to the desktop agent so the registry key
      // is flipped immediately (don't wait for a voice command).
      if ("autoStart" in patch) {
        callDesktopAgent(patch.autoStart ? "enableAutoStart" : "disableAutoStart", {})
          .catch(() => {});
      }

      // Synchronize personality preferences to runtime.settings
      if (
        "personalityMode" in patch ||
        "profanityEnabled" in patch ||
        "friendlyRoasting" in patch ||
        "sarcasmEnabled" in patch ||
        "darkHumorEnabled" in patch ||
        "adultConversationMode" in patch ||
        "naturalLanguageMode" in patch ||
        "toneMatching" in patch ||
        "unnecessaryRefusals" in patch ||
        "personality" in patch
      ) {
        const persPatch: any = patch.personality ? { ...patch.personality } : {};
        if (patch.personalityMode) persPatch.mode = patch.personalityMode;
        if (patch.profanityEnabled !== undefined) persPatch.profanityEnabled = patch.profanityEnabled;
        if (patch.friendlyRoasting !== undefined) persPatch.friendlyRoasting = patch.friendlyRoasting;
        if (patch.sarcasmEnabled !== undefined) persPatch.sarcasmEnabled = patch.sarcasmEnabled;
        if (patch.darkHumorEnabled !== undefined) persPatch.darkHumorEnabled = patch.darkHumorEnabled;
        if (patch.adultConversationMode !== undefined) persPatch.adultConversationMode = patch.adultConversationMode;
        if (patch.naturalLanguageMode !== undefined) persPatch.naturalLanguageMode = patch.naturalLanguageMode;
        if (patch.toneMatching !== undefined) persPatch.toneMatching = patch.toneMatching;
        if (patch.unnecessaryRefusals !== undefined) persPatch.unnecessaryRefusals = patch.unnecessaryRefusals;
        void runtime.settings.update({ personality: persPatch }).catch(() => {});
      }

      logCommand(`SETTINGS_UPDATED keys=[${Object.keys(patch).join(",")}]`);
      res.json(next);
    } catch (e: any) {
      logError(`SETTINGS_SAVE_ERROR: ${e.message}`);
      res.status(500).json({ error: e.message });
    }
  });

  // ---------------------------------------------------------------------------
  // Config / API-key onboarding.
  // The Gemini key is never shipped; each user supplies their own on first run.
  // GET reports only whether a key exists — the key itself is never returned.
  // ---------------------------------------------------------------------------
  app.get("/api/config", async (_req, res) => {
    try {
      res.json(
        await buildOnboardingConfig({
          registry: runtime.registry,
          hasGeminiKey: hasGeminiApiKey(),
        }),
      );
    } catch {
      res.json({ hasApiKey: hasGeminiApiKey(), hasAnyBrain: hasGeminiApiKey(), ready: hasGeminiApiKey() });
    }
  });

  app.post("/api/config/apikey", async (req, res) => {
    try {
      const key: string = (req.body?.apiKey ?? "").toString().trim();
      if (!key) {
        return res.status(400).json({ error: "API key is required." });
      }
      // Validate the key by listing models — this checks authentication only,
      // without depending on any single model's availability or per-model
      // quota (a 429 on one model must NOT read as an invalid key). We only
      // reject on genuine auth failures; transient/network errors still save,
      // since the live connection will surface any real problem later.
      try {
        const test = new GoogleGenAI({ apiKey: key });
        const pager = await test.models.list();
        await pager[Symbol.asyncIterator]().next(); // force the first request
      } catch (e: any) {
        const msg = String(e?.message || e);
        const isAuthError =
          /API[_ ]?KEY|PERMISSION_DENIED|UNAUTHENTICATED|invalid|401|403/i.test(msg);
        if (isAuthError) {
          logError(`APIKEY_VALIDATION_REJECTED: ${msg}`);
          return res.status(400).json({
            error: "That key was rejected by Google. Check it and try again.",
          });
        }
        logError(`APIKEY_VALIDATION_SOFT_FAIL (saving anyway): ${msg}`);
      }
      setGeminiApiKey(key);
      logCommand("APIKEY_SAVED");
      res.json({ ok: true, hasApiKey: true });
    } catch (e: any) {
      logError(`APIKEY_SAVE_ERROR: ${e?.message || e}`);
      res.status(500).json({ error: e?.message || "Failed to save API key." });
    }
  });

  registerDesktopAndSystemRoutes(app, deps);
}
