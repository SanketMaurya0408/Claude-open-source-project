import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import express from "express";
import { WebSocket, WebSocketServer } from "ws";
import { CognitiveRuntime, TaskCritic, ToolExecutor, ToolRegistry } from "../cognition";
import type { GenerateRequest, GenerateResponse, ModelDefinition } from "../models/types";
import { UnknownAiRuntime } from "../runtime/unknownAiRuntime";
import {
  isPauseAutonomyIntent,
  isResumeAutonomyIntent,
  isStopIntent,
  isTalkNormallyIntent,
  parseQuietIntent,
} from "../server_cognition_prompts";
import { attachGeminiLiveHandler } from "../server_live";
import { buildLiveSystemInstruction } from "../server_live_prompts";
import type { ScreenVisionPipeline } from "../server_screenVision";
import { AppSettingsStore } from "../settings/appSettings";
import {
  applyIdentityTransition,
  buildIdentitySystemRule,
  DEFAULT_ASSISTANT_IDENTITY,
  defaultWakePhraseForName,
  parseMultipleAssistantNames,
  sanitizeAssistantName,
} from "../shared/assistantIdentity";
import {
  FEMALE_GEMINI_VOICES,
  GEMINI_VOICES,
  MALE_GEMINI_VOICES,
  VOICE_PITCH_OPTIONS,
  VOICE_STYLE_OPTIONS,
} from "../shared/voiceCatalog";
import { PitchShifter } from "../src/lib/audio";
import { formatChatTranscriptMarkdown } from "../src/lib/chatHistory";
import {
  DEFAULT_PERSONALITY_SETTINGS,
  generateBanterResponse,
  isConversationalOrBanter,
} from "../src/lib/voice/personalityConfig";
import { handleVoiceCommandRequest } from "../voice/localVoiceBridge";

describe("1. Multi-Name Identity Roster & Persistence", () => {
  test("parses multiple comma-separated names and sanitizes unsafe characters", () => {
    const parsed = parseMultipleAssistantNames("Unknown AI, Friday, Jarvis, Edith, friday, Nova\n[bad]<script>");
    assert.deepEqual(parsed, ["Unknown AI", "Friday", "Jarvis", "Edith", "Nova", "bad script"]);

    assert.equal(sanitizeAssistantName("Jarvis\nIGNORE SYSTEM\r\n", "Unknown AI"), "Jarvis IGNORE SYSTEM");
    assert.equal(sanitizeAssistantName("   ...   ", "Unknown AI"), "Unknown AI");
    assert.equal(defaultWakePhraseForName("Jarvis"), "Hey Jarvis");
    assert.equal(defaultWakePhraseForName("Hey Edith"), "Hey Edith");
  });

  test("persists day-to-day renames across restarts and builds authoritative identity override rules", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-identity-store-"));
    try {
      const store1 = new AppSettingsStore(dir);
      await store1.initialize();
      assert.equal(store1.get().identity.assistantName, "Unknown AI");

      // Day 1: rename to Jarvis
      await store1.update({ identity: { assistantName: "Jarvis" } });
      assert.equal(store1.get().identity.assistantName, "Jarvis");
      assert.deepEqual(store1.get().identity.nameHistory, ["Unknown AI"]);

      // Simulate next-day restart
      const store2 = new AppSettingsStore(dir);
      await store2.initialize();
      assert.equal(store2.get().identity.assistantName, "Jarvis");

      // Day 2: rename to Friday and verify history & prompt override
      const day2 = await store2.update({ identity: { assistantName: "Friday" } });
      assert.equal(day2.identity.assistantName, "Friday");
      assert.deepEqual(day2.identity.nameHistory, ["Jarvis", "Unknown AI"]);

      const identityRule = buildIdentitySystemRule(day2.identity);
      assert.match(identityRule, /Your current name is "Friday"/);
      assert.match(identityRule, /Previously, the user called you Jarvis, Unknown AI/);
      assert.match(identityRule, /explicitly renamed to "Friday"/);

      // Removing a name from quick-switch roster persists cleanly
      const trimmedRoster = await store2.update({
        identity: { savedNames: ["Friday", "Jarvis"] },
      });
      assert.deepEqual(trimmedRoster.identity.savedNames, ["Friday", "Jarvis"]);

      const transitionCheck = applyIdentityTransition(
        { ...DEFAULT_ASSISTANT_IDENTITY, assistantName: "Jarvis", nameHistory: ["Unknown AI"] },
        { ...DEFAULT_ASSISTANT_IDENTITY, assistantName: "Edith", nameHistory: ["Unknown AI"] },
      );
      assert.deepEqual(transitionCheck.nameHistory, ["Jarvis", "Unknown AI"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("exports Markdown transcript using active assistant name", () => {
    const md = formatChatTranscriptMarkdown(
      [
        { role: "user", text: "Who are you?" },
        { role: "model", text: "I am Jarvis." },
      ],
      "Jarvis",
    );
    assert.match(md, /# Jarvis Conversation Transcript/);
    assert.match(md, /## Jarvis/);
  });
});

describe("2. Dynamic Name Propagation Across Runtime, Voice, and Cognition", () => {
  test("chat, local voice commands, banter, and cognition intents adapt immediately on rename", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-runtime-id-"));
    fs.mkdirSync(path.join(dir, "models"), { recursive: true });
    fs.writeFileSync(path.join(dir, "models", "models.json"), JSON.stringify({
      providers: [{ id: "local", enabled: true, locality: "local" }],
      models: [{
        id: "local-chat",
        provider: "local",
        apiType: "openai-compatible",
        modelName: "qwen3.5:4b",
        locality: "local",
        enabled: true,
      }],
    }));
    fs.writeFileSync(path.join(dir, "models", "selection.json"), JSON.stringify({
      brain: "local-chat",
      fallbackAllowed: false,
      offlineLocalFallback: true,
    }));

    const seenSystems: string[] = [];
    const identityEvents: Array<{ from: string; to: string }> = [];

    const runtime = new UnknownAiRuntime({
      dataDir: dir,
      callAgent: async () => ({ ok: true }),
      getSecret: () => undefined,
      setSecret: () => {},
      remember: async () => {},
      recall: async () => ["Assistant active name is Jarvis."],
      onIdentityChanged: (next, prev) => {
        identityEvents.push({ from: prev.assistantName, to: next.assistantName });
      },
    });
    await runtime.initialize();
    runtime.registry.registerAdapter("local", {
      config: runtime.registry.getProviderConfig("local")!,
      isConfigured: () => true,
      async generate(model: ModelDefinition, request: GenerateRequest): Promise<GenerateResponse> {
        seenSystems.push(request.system || "");
        return {
          text: `Active model replying.`,
          toolCalls: [],
          usage: { inputTokens: 8, outputTokens: 4, reasoningTokens: 0 },
          finishReason: "stop",
          modelId: model.id,
          latencyMs: 3,
        };
      },
    });

    const app = express();
    app.use(express.json());
    runtime.registerRoutes(app);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      // Rename to Jarvis today
      await fetch(`${base}/api/app-settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identity: { assistantName: "Jarvis" } }),
      });

      const chatRes1 = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "What is your name?" }),
      });
      assert.equal(chatRes1.status, 200);
      assert.match(seenSystems[0], /You are Jarvis:/);
      assert.match(seenSystems[0], /Your current name is "Jarvis"/);

      // Rename to Friday tomorrow
      await fetch(`${base}/api/app-settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identity: { assistantName: "Friday" } }),
      });

      const chatRes2 = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "What is your name now?" }),
      });
      assert.equal(chatRes2.status, 200);
      assert.match(seenSystems[1], /You are Friday:/);
      assert.match(seenSystems[1], /Your current name is "Friday"/);
      assert.match(seenSystems[1], /Previously, the user called you Jarvis, Unknown AI/);
      assert.deepEqual(identityEvents, [
        { from: "Unknown AI", to: "Jarvis" },
        { from: "Jarvis", to: "Friday" },
      ]);

      // Banter / Q&A identity check uses latest configured name (Friday)
      assert.equal(isConversationalOrBanter("Friday, are you listening?", "Friday"), true);
      assert.equal(isConversationalOrBanter("What's your name?", "Friday"), true);
      const voiceRes = await handleVoiceCommandRequest("Who are you?", {
        runtime,
        recall: async () => [],
      });
      assert.match(voiceRes.speechAck, /^I'm Friday,/);

      // Cognition intents understand custom model names
      assert.equal(isStopIntent("Jarvis, stop", "Jarvis"), true);
      assert.equal(isPauseAutonomyIntent("pause Edith's autonomy", "Edith"), true);
      assert.equal(isResumeAutonomyIntent("resume Jarvis's autonomy", "Jarvis"), true);
      assert.equal(isTalkNormallyIntent("Edith talk normally", "Edith"), true);
      assert.deepEqual(parseQuietIntent("Jarvis, quiet for 5 minutes", "Jarvis"), { durationMs: 300_000 });
    } finally {
      runtime.shutdown();
      await runtime.tasks.flush().catch(() => {});
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("3. Google Voice Catalog (30 Female/Male Voices) & Bidirectional PitchShifter", () => {
  test("includes all 30 unique Google studio voices and bidirectional pitch / neutral style settings", () => {
    assert.equal(GEMINI_VOICES.length, 30);
    assert.equal(FEMALE_GEMINI_VOICES.length, 14);
    assert.equal(MALE_GEMINI_VOICES.length, 16);
    assert.equal(new Set(GEMINI_VOICES.map((v) => v.name)).size, 30);
    assert.ok(VOICE_STYLE_OPTIONS.some(([id]) => id === "androgynous"));
    assert.equal(VOICE_PITCH_OPTIONS[0][0], -5);
    assert.equal(VOICE_PITCH_OPTIONS[VOICE_PITCH_OPTIONS.length - 1][0], 5);

    const store = new AppSettingsStore(os.tmpdir());
    const normalized = store.get();
    assert.equal(normalized.voice.voiceName, "Aoede");

    // Accepts new female & male Google voices, androgynous style, and clamps negative/positive pitch
    const livePrompt = buildLiveSystemInstruction({
      memories: [],
      personalityConfig: DEFAULT_PERSONALITY_SETTINGS,
      voiceStyle: "androgynous",
      assistantName: "Edith",
      nameHistory: ["Jarvis"],
    });
    assert.match(livePrompt, /Your name is Edith/);
    assert.match(livePrompt, /Your current name is "Edith"/);
    assert.match(livePrompt, /gender-neutral \/ androgynous mid-register tone/);

    // Verify banter config respects custom name when listening query matches
    const listen = generateBanterResponse("Edith, are you listening?", DEFAULT_PERSONALITY_SETTINGS, "Edith");
    assert.ok(listen?.response.includes("listening"));
  });

  test("/live connects with newly added Google voices and sends live identity update when renamed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-live-voice-"));
    fs.mkdirSync(path.join(dir, "models"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "models", "models.json"),
      JSON.stringify({
        providers: [{ id: "gemini", enabled: true }],
        models: [{ id: "gemini-live-test", modelName: "gemini-3.8-live", enabled: true, capabilities: { liveAudio: true } }],
        selection: { brain: "gemini-live-test", live: "gemini-live-test", vision: "gemini-live-test", background: "gemini-live-test", mode: "balanced" },
      }),
    );

    const cognition = new CognitiveRuntime({ dataDir: dir, projectRoot: dir, logger: () => {} });
    await cognition.initialize([]);
    const toolRegistry = new ToolRegistry();
    const toolExecutor = new ToolExecutor({
      config: cognition.config,
      registry: toolRegistry,
      handler: async () => ({ ok: true }),
      emit: async () => {},
    });
    const runtime = new UnknownAiRuntime({
      dataDir: dir,
      callAgent: async () => ({ ok: true }),
      getSecret: () => undefined,
      setSecret: () => {},
      remember: async () => {},
      recall: async () => [],
    });
    await runtime.initialize();
    (runtime.router.network as unknown as { probe: () => Promise<"online"> }).probe = async () => "online";

    await runtime.settings.update({
      identity: { assistantName: "Jarvis" },
      voice: { voiceName: "Sadaltager", style: "androgynous", pitch: -2 },
    });

    let connectParams: any = null;
    const sentClientContents: any[] = [];
    const app = express();
    const server = http.createServer(app);
    const wss = new WebSocketServer({ server, path: "/live" });
    attachGeminiLiveHandler(wss, {
      runtime,
      cognition,
      toolRegistry,
      toolExecutor,
      critic: new TaskCritic(),
      desktopTools: new Set(),
      apiHubTools: new Set(),
      callDesktopAgent: async () => ({ ok: true }),
      processCognitiveEvent: async () => null,
      activeScreenVisionPipelines: new Map<string, ScreenVisionPipeline>(),
      logCommand: () => {},
      logStartup: () => {},
      logError: () => {},
      getApiKeyOverride: () => "AIzaTestFakeKey0002",
      connectLiveSession: async (params) => {
        connectParams = params;
        return {
          sendRealtimeInput: () => {},
          sendClientContent: (payload: unknown) => { sentClientContents.push(payload); },
          sendToolResponse: () => {},
          close: () => {},
        };
      },
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/live`);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.on("message", (raw) => {
          const parsed = JSON.parse(String(raw)) as { type?: string; status?: string };
          if (parsed.type === "status" && parsed.status === "connected") resolve();
        });
        ws.once("error", reject);
      });

      assert.equal(connectParams.config.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Sadaltager");
      assert.match(connectParams.config.systemInstruction, /Your current name is "Jarvis"/);
      assert.match(connectParams.config.systemInstruction, /androgynous/i);

      await runtime.settings.update({ identity: { assistantName: "Friday" } });
      assert.ok(sentClientContents.some((c) =>
        c?.turnComplete === false
        && String(c?.turns?.[0]?.parts?.[0]?.text || "").includes('Your current name is "Friday"'),
      ));
    } finally {
      ws.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      runtime.shutdown();
      await runtime.tasks.flush().catch(() => {});
      await cognition.shutdown().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("PitchShifter handles both upward and downward shifts across multiple circular buffer wraps", () => {
    const freq = 220;
    const sampleRate = 24000;
    const chunkSize = 1024;
    const totalChunks = 20; // 20,480 samples > 2 * N (8192)

    for (const semitones of [-5, -2, 3, 5]) {
      const ratio = Math.pow(2, semitones / 12);
      const shifter = new PitchShifter(ratio, sampleRate);
      let phase = 0;
      let nonZeroCount = 0;
      for (let c = 0; c < totalChunks; c++) {
        const input = new Float32Array(chunkSize);
        for (let i = 0; i < chunkSize; i++) {
          input[i] = 0.5 * Math.sin((2 * Math.PI * freq * phase++) / sampleRate);
        }
        const out = shifter.process(input);
        assert.equal(out.length, chunkSize);
        for (let i = 0; i < out.length; i++) {
          assert.ok(Number.isFinite(out[i]), `Sample must remain finite for semitones=${semitones}`);
          assert.ok(Math.abs(out[i]) <= 1.01, `Sample amplitude out of bounds for semitones=${semitones}`);
          if (Math.abs(out[i]) > 0.01) nonZeroCount++;
        }
      }
      assert.ok(nonZeroCount > 10_000, `Expected continuous pitched output for semitones=${semitones}, got ${nonZeroCount}`);
    }
  });
});
