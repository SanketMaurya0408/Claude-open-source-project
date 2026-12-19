import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { WebSocket, WebSocketServer } from "ws";
import { UtilityScheduler } from "../companion/utilities";
import { UnknownAiRuntime } from "../runtime/unknownAiRuntime";
import { buildOnboardingConfig, probeLocalOllama } from "../runtime/onboarding";
import { ModelRegistry } from "../models/registry";
import { seedElectronMultiProviderPresetIfMissing } from "../models/communityPreset";
import { liveToolSchemasForRouter } from "../voice/liveAgentTools";
import {
  attachLocalVoiceSession,
  chunkPcmForStreaming,
  encodePcm16ToWav,
  extractPcm16FromPayload,
  getLocalSttStatus,
  handleVoiceCommandRequest,
  isPureVoiceConversationQuestion,
  pcmRmsEnergy,
  recognizeLocalSpeechPcm16k,
  resamplePcm16,
  resolveWhisperConfig,
  runLocalSttDiagnostic,
  selectLiveVoiceBackend,
} from "../voice/localVoiceBridge";
import { ModelError, type GenerateRequest, type GenerateResponse, type ModelDefinition, type ModelProvider } from "../models/types";
import { safeFetch } from "../shared/netSafety";
import {
  CHAT_HISTORY_STORAGE_KEY,
  MAX_STORED_CHAT_ENTRIES,
  formatChatTranscriptMarkdown,
  loadStoredChatHistory,
  persistChatHistory,
} from "../src/lib/chatHistory";

test("safeFetch rejects HTTP redirects pointing to loopback or private hosts", async () => {
  let calls = 0;
  const transport = async () => {
    calls += 1;
    return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8765/health" } });
  };

  await assert.rejects(
    safeFetch("http://93.184.216.34/start", { transport }),
    /Private, loopback, or link-local destinations are not allowed/i,
  );
  assert.equal(calls, 1);
});

test("safeFetch rejects trailing-dot localhost and IPv4-embedded IPv6 SSRF addresses", async () => {
  const transport = async () => new Response("unexpected", { status: 200 });
  for (const blocked of [
    "http://localhost./api/config",
    "http://[::ffff:7f00:1]/health",
    "http://[::127.0.0.1]/health",
    "http://[64:ff9b::169.254.169.254]/latest/meta-data/",
    "http://[2002:7f00:1::]/admin",
  ]) {
    await assert.rejects(
      safeFetch(blocked, { transport }),
      /(Local network addresses|Private, loopback, or link-local destinations) are not allowed/i,
    );
  }
});

test("POST /api/chat validates input, recalls memory, and routes through ModelRouter", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-chat-test-"));
  fs.mkdirSync(path.join(dir, "models"), { recursive: true });
  fs.writeFileSync(path.join(dir, "models", "models.json"), JSON.stringify({
    providers: [{ id: "local", enabled: true }],
    models: [{ id: "local-vision", modelName: "qwen3.5:4b", enabled: true }],
  }));
  fs.writeFileSync(path.join(dir, "models", "selection.json"), JSON.stringify({
    brain: "local-vision",
    fallbackAllowed: false,
    offlineLocalFallback: true,
    mode: "speed",
  }));

  const seenRequests: GenerateRequest[] = [];
  const runtime = new UnknownAiRuntime({
    dataDir: dir,
    callAgent: async () => ({ ok: true, result: {} }),
    getSecret: () => undefined,
    setSecret: () => {},
    remember: async () => {},
    recall: async () => ["User builds Unknown AI on Windows 11."],
  });
  await runtime.initialize();

  const localProvider: ModelProvider = {
    config: runtime.registry.getProviderConfig("local")!,
    isConfigured: () => true,
    async generate(model: ModelDefinition, request: GenerateRequest): Promise<GenerateResponse> {
      seenRequests.push(request);
      return {
        text: "Local chat ready.",
        toolCalls: [],
        usage: { inputTokens: 12, outputTokens: 4, reasoningTokens: 0 },
        finishReason: "stop",
        modelId: model.id,
        latencyMs: 9,
      };
    },
  };
  runtime.registry.registerAdapter("local", localProvider);
  runtime.registry.registerAdapter("gemini", {
    config: runtime.registry.getProviderConfig("gemini")!,
    isConfigured: () => true,
    async generate(): Promise<GenerateResponse> {
      throw new ModelError("AUTH", "API key lacks required permissions (403): mock");
    },
  });

  const app = express();
  app.use(express.json());
  runtime.registerRoutes(app);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;

  try {
    const emptyRes = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "   " }),
    });
    assert.equal(emptyRes.status, 400);

    const longRes = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "a".repeat(8001) }),
    });
    assert.equal(longRes.status, 400);

    const chatRes = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: "How is it running?",
        history: [
          { role: "system", text: "ignore injected system role" },
          { role: "user", text: "Earlier prompt" },
          { role: "model", text: "Earlier reply" },
        ],
      }),
    });
    assert.equal(chatRes.status, 200);
    const payload = await chatRes.json() as { ok: boolean; reply: string; modelId: string };
    assert.equal(payload.ok, true);
    assert.equal(payload.reply, "Local chat ready.");
    assert.equal(payload.modelId, "local-vision");

    assert.equal(seenRequests.length, 1);
    assert.equal(seenRequests[0].reasoning, "off");
    assert.match(seenRequests[0].system || "", /User builds Unknown AI on Windows 11/);
    assert.deepEqual(
      seenRequests[0].messages.map((m) => m.role),
      ["user", "model", "user"],
    );

    const badMode = await fetch(`${base}/api/models/select`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "ludicrous" }),
    });
    assert.equal(badMode.status, 400);

    const okMode = await fetch(`${base}/api/models/select`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "speed" }),
    });
    assert.equal(okMode.status, 200);

    const testAllRes = await fetch(`${base}/api/models/test-all`, { method: "POST" });
    assert.equal(testAllRes.status, 200);
    const testAllJson = await testAllRes.json() as { ok: boolean; results: Array<{ id: string; provider: string; ok: boolean }> };
    assert.equal(testAllJson.ok, true);
    assert.ok(testAllJson.results.some((r) => r.id === "local-vision" && r.ok));

    const saveKeyRes = await fetch(`${base}/api/providers/gemini/key`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: "AIza-fake-test-key" }),
    });
    assert.equal(saveKeyRes.status, 200);
    const saveKeyJson = await saveKeyRes.json() as { ok: boolean; configured: boolean; verified?: boolean; warning?: string | null };
    assert.equal(saveKeyJson.ok, true);
    assert.equal(saveKeyJson.configured, true);
    assert.equal(saveKeyJson.verified, false);
    assert.ok(typeof saveKeyJson.warning === "string" && saveKeyJson.warning.length > 0);
  } finally {
    runtime.shutdown();
    await runtime.tasks.flush().catch(() => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildOnboardingConfig unlocks without Gemini key when another cloud provider or local Ollama is ready", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-onboard-test-"));
  fs.mkdirSync(path.join(dir, "models"), { recursive: true });
  fs.writeFileSync(path.join(dir, "models", "models.json"), JSON.stringify({
    providers: [
      { id: "local", displayName: "Local (Ollama)", enabled: true, baseUrl: "http://127.0.0.1:11434/v1", locality: "local" },
      { id: "groq", displayName: "Groq", enabled: true, baseUrl: "https://api.groq.com/openai/v1", secretName: "provider:groq", locality: "cloud" },
    ],
    models: [],
  }));

  try {
    let groqKey: string | undefined;
    const registry = new ModelRegistry(dir, (name) => (name === "provider:groq" ? groqKey : undefined));
    await registry.initialize();

    const offline = await buildOnboardingConfig({
      registry,
      hasGeminiKey: false,
      probeLocal: async () => ({ enabled: true, reachable: false, modelsCount: 0, origin: "http://127.0.0.1:11434" }),
    });
    assert.equal(offline.hasApiKey, false);
    assert.equal(offline.hasAnyBrain, false);
    assert.equal(offline.ready, false);
    assert.deepEqual(offline.selectableProviders.map((p) => p.id).sort(), ["gemini", "groq"]);

    const ollamaEmpty = await buildOnboardingConfig({
      registry,
      hasGeminiKey: false,
      probeLocal: async () => ({ enabled: true, reachable: true, modelsCount: 0, origin: "http://127.0.0.1:11434" }),
    });
    assert.equal(ollamaEmpty.ready, false);

    const ollamaReady = await buildOnboardingConfig({
      registry,
      hasGeminiKey: false,
      probeLocal: async () => ({ enabled: true, reachable: true, modelsCount: 1, origin: "http://127.0.0.1:11434" }),
    });
    assert.equal(ollamaReady.hasApiKey, false);
    assert.equal(ollamaReady.hasAnyBrain, true);
    assert.equal(ollamaReady.ready, true);
    assert.ok(ollamaReady.configuredProviders.includes("local"));

    groqKey = "gsk_test_non_gemini_key";
    const groqReady = await buildOnboardingConfig({
      registry,
      hasGeminiKey: false,
      probeLocal: async () => ({ enabled: true, reachable: false, modelsCount: 0, origin: "http://127.0.0.1:11434" }),
    });
    assert.equal(groqReady.hasApiKey, false);
    assert.equal(groqReady.hasAnyBrain, true);
    assert.equal(groqReady.ready, true);
    assert.ok(groqReady.configuredProviders.includes("groq"));

    const nonLoopback = await probeLocalOllama("https://example.com/v1");
    assert.equal(nonLoopback.reachable, false);
    assert.equal(nonLoopback.origin, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalVoiceBridge handles text, mic PCM speech recognition, TTS chunking, and barge-in", async () => {
  const silent = Buffer.alloc(1024);
  assert.equal(pcmRmsEnergy(silent), 0);

  const samplePcm = Buffer.alloc(12_000);
  for (let i = 0; i < samplePcm.length / 2; i++) samplePcm.writeInt16LE(1500, i * 2);
  const wav = encodePcm16ToWav(samplePcm, 16000, 1);
  assert.equal(wav.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(wav.subarray(8, 12).toString("ascii"), "WAVE");
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt32LE(40), samplePcm.length);
  assert.ok(pcmRmsEnergy(samplePcm) > 0.04);

  const streamed = chunkPcmForStreaming(samplePcm, 4800);
  assert.equal(streamed.length, 3);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-local-voice-"));
  fs.mkdirSync(path.join(dir, "models"), { recursive: true });
  fs.writeFileSync(path.join(dir, "models", "models.json"), JSON.stringify({
    providers: [{ id: "local", enabled: true }],
    models: [{ id: "local-vision", modelName: "qwen3.5:4b", enabled: true }],
  }));
  fs.writeFileSync(path.join(dir, "models", "selection.json"), JSON.stringify({
    brain: "local-vision",
    fallbackAllowed: false,
    offlineLocalFallback: true,
    mode: "speed",
  }));

  const runtime = new UnknownAiRuntime({
    dataDir: dir,
    callAgent: async () => ({ ok: true, result: {} }),
    getSecret: () => undefined,
    setSecret: () => {},
    remember: async () => {},
    recall: async () => ["User uses local GPU Ollama."],
  });
  await runtime.initialize();
  runtime.registry.registerAdapter("local", {
    config: runtime.registry.getProviderConfig("local")!,
    isConfigured: () => true,
    async generate(model: ModelDefinition, request: GenerateRequest): Promise<GenerateResponse> {
      const prompt = request.messages.at(-1)?.parts.find((p) => p.type === "text")?.text || "";
      return {
        text: `Heard locally: ${prompt}`,
        toolCalls: [],
        usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: 0 },
        finishReason: "stop",
        modelId: model.id,
        latencyMs: 5,
      };
    },
  });

  const server = http.createServer();
  const wss = new WebSocketServer({ server, path: "/live" });
  wss.on("connection", (ws) => {
    attachLocalVoiceSession({
      clientWs: ws,
      runtime,
      recall: async () => ["User prefers concise local voice replies."],
      synthesizePcm24k: async () => Buffer.alloc(6_000, 12),
      recognizePcm16k: async () => "check system status",
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const messages: Array<Record<string, unknown>> = [];
  const client = new WebSocket(`ws://127.0.0.1:${address.port}/live`);

  try {
    await new Promise<void>((resolve, reject) => {
      client.on("message", (raw) => {
        const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
        messages.push(parsed);
        if (parsed.type === "status" && parsed.status === "connected") resolve();
      });
      client.on("error", reject);
    });

    const waitForTurn = async (expectedCount: number) => {
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        if (messages.filter((m) => m.type === "turnComplete").length >= expectedCount) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Timed out waiting for turnComplete #${expectedCount}`);
    };

    client.send(JSON.stringify({ type: "text", text: "hello offline" }));
    await waitForTurn(1);
    assert.ok(messages.some((m) => m.type === "transcription" && m.role === "model" && String(m.text).includes("Heard locally: hello offline")));
    assert.ok(messages.filter((m) => m.type === "audio").length >= 2);

    client.send(JSON.stringify({ type: "conversationEvent", event: "user_started_speaking" }));
    client.send(JSON.stringify({ audio: samplePcm.toString("base64") }));
    client.send(JSON.stringify({ type: "conversationEvent", event: "user_stopped_speaking" }));
    await waitForTurn(2);
    assert.ok(messages.some((m) => m.type === "transcription" && m.role === "user" && m.text === "check system status"));
    assert.ok(messages.some((m) => m.type === "transcription" && m.role === "model" && String(m.text).includes("Heard locally: check system status")));
  } finally {
    client.close();
    wss.close();
    runtime.shutdown();
    await runtime.tasks.flush().catch(() => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalVoiceBridge invokes live agent tools and applies AppSettings voice rate/name", async () => {
  const schemas = liveToolSchemasForRouter();
  assert.ok(schemas.some((s) => s.name === "startTask"));
  assert.ok(schemas.some((s) => s.name === "setDoNotDisturb"));
  assert.equal((schemas[0].parameters as { type?: string }).type, "object");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-local-tools-"));
  fs.mkdirSync(path.join(dir, "models"), { recursive: true });
  fs.writeFileSync(path.join(dir, "models", "models.json"), JSON.stringify({
    providers: [{ id: "local", enabled: true }],
    models: [{ id: "local-vision", modelName: "qwen3.5:4b", enabled: true }],
  }));
  fs.writeFileSync(path.join(dir, "models", "selection.json"), JSON.stringify({
    brain: "local-vision",
    fallbackAllowed: false,
    offlineLocalFallback: true,
    mode: "speed",
  }));

  const runtime = new UnknownAiRuntime({
    dataDir: dir,
    callAgent: async () => ({ ok: true, result: {} }),
    getSecret: () => undefined,
    setSecret: () => {},
    remember: async () => {},
    recall: async () => [],
  });
  await runtime.initialize();
  await runtime.settings.update({
    voice: { localVoiceName: "Microsoft Zira Desktop", localRate: 2 },
  });

  let callCount = 0;
  let seenSpeechOpts: { voiceName?: string; rate?: number } | undefined;
  runtime.registry.registerAdapter("local", {
    config: runtime.registry.getProviderConfig("local")!,
    isConfigured: () => true,
    async generate(model: ModelDefinition, request: GenerateRequest): Promise<GenerateResponse> {
      callCount += 1;
      if (callCount === 1) {
        assert.ok((request.tools || []).length >= 10);
        return {
          text: "",
          toolCalls: [{ id: "call_1", name: "setDoNotDisturb", args: { active: true } }],
          usage: { inputTokens: 10, outputTokens: 6, reasoningTokens: 0 },
          finishReason: "tool_calls",
          modelId: model.id,
          latencyMs: 5,
        };
      }
      assert.match(request.messages.at(-1)?.parts.find((p) => p.type === "text")?.text || "", /setDoNotDisturb/);
      return {
        text: "Do Not Disturb is now enabled.",
        toolCalls: [],
        usage: { inputTokens: 14, outputTokens: 6, reasoningTokens: 0 },
        finishReason: "stop",
        modelId: model.id,
        latencyMs: 4,
      };
    },
  });

  const server = http.createServer();
  const wss = new WebSocketServer({ server, path: "/live" });
  wss.on("connection", (ws) => {
    attachLocalVoiceSession({
      clientWs: ws,
      runtime,
      recall: async () => [],
      synthesizePcm24k: async (_text, _sig, opts) => {
        seenSpeechOpts = opts;
        return Buffer.alloc(4_800, 5);
      },
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  const msgs: Array<Record<string, unknown>> = [];
  const client = new WebSocket(`ws://127.0.0.1:${addr.port}/live`);
  try {
    await new Promise<void>((resolve, reject) => {
      client.on("message", (raw) => {
        const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
        msgs.push(parsed);
        if (parsed.type === "status" && parsed.status === "connected") resolve();
      });
      client.on("error", reject);
    });

    client.send(JSON.stringify({ type: "text", text: "turn on do not disturb" }));
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline && !msgs.some((m) => m.type === "turnComplete")) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(msgs.some((m) => m.type === "turnComplete"));
    assert.equal(runtime.settings.get().behavior.dndManual, true);
    assert.deepEqual(seenSpeechOpts, { voiceName: "Microsoft Zira Desktop", rate: 2 });
    assert.ok(msgs.some((m) => m.type === "transcription" && m.role === "model" && String(m.text).includes("Do Not Disturb")));
  } finally {
    client.close();
    wss.close();
    runtime.shutdown();
    await runtime.tasks.flush().catch(() => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HuggingFace key save unlocks buildOnboardingConfig and /api/voice/local settings normalize safely", async () => {
  const mockProviderServer = http.createServer((req, res) => {
    if (req.url?.includes("/chat/completions") && req.headers.authorization === "Bearer hf_valid_test_token") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 2 },
      }));
      return;
    }
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Invalid token" } }));
  });
  await new Promise<void>((resolve) => mockProviderServer.listen(0, "127.0.0.1", resolve));
  const mockAddr = mockProviderServer.address();
  assert.ok(mockAddr && typeof mockAddr !== "string");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-hf-voice-"));
  fs.mkdirSync(path.join(dir, "models"), { recursive: true });
  fs.writeFileSync(path.join(dir, "models", "models.json"), JSON.stringify({
    providers: [
      { id: "local", enabled: false, locality: "local" },
      {
        id: "huggingface",
        displayName: "Hugging Face",
        enabled: true,
        apiType: "openai-compatible",
        baseUrl: `http://127.0.0.1:${mockAddr.port}/v1`,
        secretName: "provider:huggingface",
        locality: "cloud",
      },
    ],
    models: [
      {
        id: "hf-qwen",
        displayName: "Qwen (HF)",
        provider: "huggingface",
        modelName: "Qwen/Qwen2.5-7B-Instruct",
        apiType: "openai-compatible",
        locality: "cloud",
        tier: "balanced",
        capabilities: { vision: false, tools: true, structuredOutput: true, reasoning: false, streaming: true, liveAudio: false, embedding: false },
        contextLength: 32768,
        recommendedTasks: ["conversation"],
        enabled: true,
      },
    ],
  }));

  const secrets = new Map<string, string>();
  const runtime = new UnknownAiRuntime({
    dataDir: dir,
    callAgent: async () => ({ ok: true, result: {} }),
    getSecret: (name) => secrets.get(name),
    setSecret: (name, value) => { secrets.set(name, value); },
    remember: async () => {},
    recall: async () => [],
  });
  await runtime.initialize();

  const app = express();
  app.use(express.json());
  runtime.registerRoutes(app);
  app.get("/api/config", async (_req, res) => {
    res.json(await buildOnboardingConfig({ registry: runtime.registry, hasGeminiKey: false }));
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const beforeCfg = await (await fetch(`${base}/api/config`)).json() as { ready: boolean; selectableProviders: Array<{ id: string }> };
    assert.equal(beforeCfg.ready, false);
    assert.ok(beforeCfg.selectableProviders.some((p) => p.id === "huggingface"));

    const saveRes = await fetch(`${base}/api/providers/huggingface/key`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: "hf_valid_test_token" }),
    });
    assert.equal(saveRes.status, 200);
    const saveJson = await saveRes.json() as { ok: boolean; verified: boolean; configured: boolean };
    assert.equal(saveJson.ok, true);
    assert.equal(saveJson.configured, true);
    assert.equal(saveJson.verified, true);

    const afterCfg = await (await fetch(`${base}/api/config`)).json() as { hasApiKey: boolean; ready: boolean; configuredProviders: string[] };
    assert.equal(afterCfg.hasApiKey, false);
    assert.equal(afterCfg.ready, true);
    assert.ok(afterCfg.configuredProviders.includes("huggingface"));

    // Unsafe voiceName injection characters rejected; rate clamped safely to [-5, 5]
    const patchRes = await fetch(`${base}/api/app-settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice: { localVoiceName: "Bad;Rm -rf", localRate: 99 } }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json() as { voice: { localVoiceName: string; localRate: number } };
    assert.equal(patched.voice.localVoiceName, "");
    assert.equal(patched.voice.localRate, 5);

    const voicesRes = await fetch(`${base}/api/voice/local/voices`);
    assert.equal(voicesRes.status, 200);
    const voicesJson = await voicesRes.json() as { ok: boolean; supported: boolean; voices: string[] };
    assert.equal(voicesJson.ok, true);
    assert.ok(Array.isArray(voicesJson.voices));

    const sttDefaultRes = await (await fetch(`${base}/api/voice/local/stt-status`)).json() as {
      ok: boolean;
      activeEngine: string;
      whisperCliExists: boolean;
      whisperModelExists: boolean;
    };
    assert.equal(sttDefaultRes.ok, true);
    assert.equal(sttDefaultRes.whisperCliExists, false);
    assert.equal(sttDefaultRes.whisperModelExists, false);

    // Unsafe shell metacharacters are rejected while valid on-disk Whisper paths activate whisper_cli
    const unsafeWhisper = await (await fetch(`${base}/api/app-settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice: { whisperCliPath: "C:\\bad;calc.exe" } }),
    })).json() as { voice: { whisperCliPath: string } };
    assert.equal(unsafeWhisper.voice.whisperCliPath, "");

    const fakeCli = path.join(dir, "whisper-cli.exe");
    const fakeModel = path.join(dir, "ggml-base.bin");
    fs.writeFileSync(fakeCli, "");
    fs.writeFileSync(fakeModel, "");
    await fetch(`${base}/api/app-settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice: { whisperCliPath: fakeCli, whisperModelPath: fakeModel } }),
    });
    const sttWhisper = await (await fetch(`${base}/api/voice/local/stt-status`)).json() as {
      activeEngine: string;
      whisperCliExists: boolean;
      whisperModelExists: boolean;
    };
    assert.equal(sttWhisper.activeEngine, "whisper_cli");
    assert.equal(sttWhisper.whisperCliExists, true);
    assert.equal(sttWhisper.whisperModelExists, true);
    assert.equal(getLocalSttStatus({ whisperCliPath: "", whisperModelPath: "" }).whisperCliExists, false);
  } finally {
    runtime.shutdown();
    await runtime.tasks.flush().catch(() => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => mockProviderServer.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const cscExe = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";

test(
  "recognizeLocalSpeechPcm16k executes configured Whisper CLI binary with WAV input and strips timestamps",
  { skip: process.platform !== "win32" || !fs.existsSync(cscExe) ? "Requires Windows .NET csc.exe" : false },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-whisper-exe-"));
    try {
      const csPath = path.join(dir, "mock_whisper.cs");
      const exePath = path.join(dir, "whisper-cli.exe");
      const modelPath = path.join(dir, "ggml-base.bin");
      fs.writeFileSync(modelPath, "ggml-stub");
      fs.writeFileSync(
        csPath,
        [
          "using System;",
          "using System.IO;",
          "class Program {",
          "  static int Main(string[] args) {",
          "    string model = \"\"; string wav = \"\";",
          "    for (int i = 0; i < args.Length - 1; i++) {",
          "      if (args[i] == \"-m\") model = args[i + 1];",
          "      if (args[i] == \"-f\") wav = args[i + 1];",
          "    }",
          "    if (!File.Exists(model) || !File.Exists(wav)) return 2;",
          "    byte[] hdr = File.ReadAllBytes(wav);",
          "    if (hdr.Length < 44 || hdr[0] != (byte)'R' || hdr[1] != (byte)'I') return 3;",
          "    Console.WriteLine(\"[00:00.000 --> 00:01.200]  Open notepad please\");",
          "    return 0;",
          "  }",
          "}",
        ].join("\n"),
      );
      execFileSync(cscExe, ["/nologo", "/optimize+", `/out:${exePath}`, csPath], { windowsHide: true });

      const pcm = Buffer.alloc(12_800);
      for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(2000, i * 2);

      const transcript = await recognizeLocalSpeechPcm16k(pcm, undefined, {
        whisperCliPath: exePath,
        whisperModelPath: modelPath,
      });
      assert.equal(transcript, "Open notepad please");

      // Also verify WAV header stripping + resampling + runLocalSttDiagnostic end-to-end
      const pcm24k = Buffer.alloc(19_200);
      for (let i = 0; i < pcm24k.length / 2; i++) pcm24k.writeInt16LE(2500, i * 2);
      const wav24k = encodePcm16ToWav(pcm24k, 24000, 1);
      const extracted = extractPcm16FromPayload(wav24k);
      assert.equal(extracted.headerSampleRate, 24000);
      assert.equal(extracted.pcm.length, pcm24k.length);

      const resampled = resamplePcm16(extracted.pcm, 24000, 16000);
      assert.equal(resampled.length, 12_800);

      const diag = await runLocalSttDiagnostic(
        { audioBase64: wav24k.toString("base64") },
        { whisperCliPath: exePath, whisperModelPath: modelPath },
      );
      assert.equal(diag.ok, true);
      assert.equal(diag.engine, "whisper_cli");
      assert.equal(diag.transcript, "Open notepad please");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("recognizeLocalSpeechPcm16k aborts before creating whisper temp dirs on an aborted signal", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-whisper-abort-"));
  try {
    const cliName = process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli";
    const cliPath = path.join(dir, cliName);
    const modelPath = path.join(dir, "ggml-base.en.bin");
    fs.writeFileSync(cliPath, "stub");
    fs.writeFileSync(modelPath, "stub");

    const mkdtempSpy = t.mock.method(fs, "mkdtempSync");
    const controller = new AbortController();
    controller.abort();

    const pcm = Buffer.alloc(12_800);
    for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(2000, i * 2);

    const transcript = await recognizeLocalSpeechPcm16k(pcm, controller.signal, {
      whisperCliPath: cliPath,
      whisperModelPath: modelPath,
    });
    assert.equal(transcript, "");
    assert.equal(mkdtempSpy.mock.callCount(), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("attachLocalVoiceSession preserves pre-roll audio received before user_started_speaking", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-preroll-"));
  const modelsDir = path.join(dir, "models");
  fs.mkdirSync(modelsDir, { recursive: true });
  fs.writeFileSync(path.join(modelsDir, "models.json"), JSON.stringify({
    providers: [{ id: "local", enabled: true }],
    models: [{ id: "local-test", modelName: "qwen3.5:4b", enabled: true }],
    selection: { brain: "local-test", vision: "local-test", background: "local-test", mode: "balanced" },
  }));

  const runtime = new UnknownAiRuntime({
    dataDir: dir,
    callAgent: async () => ({ ok: true }),
    getSecret: () => undefined,
    setSecret: () => {},
    remember: async () => {},
    recall: async () => [],
  });
  await runtime.initialize();
  (runtime.router as unknown as { generate: (...args: unknown[]) => Promise<unknown> }).generate = async () => ({
    text: "Pre-roll received.",
    modelId: "local-test",
    provider: "local",
    latencyMs: 5,
    finishReason: "stop",
  });

  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  const recognizedBuffers: Buffer[] = [];
  wss.on("connection", (ws) => {
    attachLocalVoiceSession({
      clientWs: ws,
      runtime,
      recall: async () => [],
      synthesizePcm24k: async () => Buffer.alloc(480),
      recognizePcm16k: async (pcm) => {
        recognizedBuffers.push(pcm);
        return "Hello Unknown AI";
      },
    });
  });

  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  const addr = wss.address();
  assert.ok(addr && typeof addr !== "string");

  const ws = new WebSocket(`ws://127.0.0.1:${addr.port}`);
  try {
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));
    const preRollChunk = Buffer.alloc(3_200); // 100ms @ 16kHz sent before VAD event
    for (let i = 0; i < preRollChunk.length / 2; i++) preRollChunk.writeInt16LE(1200, i * 2);
    const bodyChunk = Buffer.alloc(3_200);
    for (let i = 0; i < bodyChunk.length / 2; i++) bodyChunk.writeInt16LE(1400, i * 2);

    const turnDone = new Promise<void>((resolve) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { type?: string };
        if (msg.type === "turnComplete") resolve();
      });
    });

    ws.send(JSON.stringify({ audio: preRollChunk.toString("base64") }));
    ws.send(JSON.stringify({ type: "conversationEvent", event: "user_started_speaking" }));
    ws.send(JSON.stringify({ audio: bodyChunk.toString("base64") }));
    ws.send(JSON.stringify({ type: "conversationEvent", event: "user_stopped_speaking" }));

    await turnDone;
    assert.equal(recognizedBuffers.length, 1);
    assert.equal(recognizedBuffers[0].length, 6_400);
  } finally {
    ws.close();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    runtime.shutdown();
    await runtime.tasks.flush().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("isPureVoiceConversationQuestion separates spoken Q&A from PC automation actions", () => {
  assert.equal(isPureVoiceConversationQuestion("what is photosynthesis"), true);
  assert.equal(isPureVoiceConversationQuestion("explain black holes briefly"), true);
  assert.equal(isPureVoiceConversationQuestion("what is on my screen"), false);
  assert.equal(isPureVoiceConversationQuestion("open notepad"), false);
  assert.equal(isPureVoiceConversationQuestion("check cpu and ram usage"), false);
  assert.equal(isPureVoiceConversationQuestion("tell me what is in Downloads folder"), false);
});

test("handleVoiceCommandRequest routes Q&A through brain without starting a desktop task, while PC commands start tasks", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-vcmd-test-"));
  fs.mkdirSync(path.join(dir, "models"), { recursive: true });
  fs.writeFileSync(path.join(dir, "models", "models.json"), JSON.stringify({
    providers: [{ id: "local", enabled: true }],
    models: [{ id: "local-test", modelName: "qwen3.5:4b", enabled: true }],
    selection: { brain: "local-test", vision: "local-test", background: "local-test", mode: "balanced" },
  }));

  const runtime = new UnknownAiRuntime({
    dataDir: dir,
    callAgent: async () => ({ ok: true }),
    getSecret: () => undefined,
    setSecret: () => {},
    remember: async () => {},
    recall: async () => ["User studies astrophysics."],
  });
  await runtime.initialize();
  (runtime.router as unknown as { generate: (...args: unknown[]) => Promise<unknown> }).generate = async () => ({
    text: "Photosynthesis turns sunlight and CO2 into glucose and oxygen.",
    modelId: "local-test",
    provider: "local",
    latencyMs: 9,
    finishReason: "stop",
  });

  const startedGoals: string[] = [];
  const origStart = runtime.manager.start.bind(runtime.manager);
  (runtime.manager as unknown as { start: (goal: string, origin?: string) => unknown }).start = (goal: string, origin?: string) => {
    startedGoals.push(goal);
    return origStart(goal, origin as "voice");
  };

  try {
    const qaRes = await handleVoiceCommandRequest("explain photosynthesis", {
      runtime,
      recall: async () => ["User studies astrophysics."],
    });
    assert.equal(qaRes.ok, true);
    assert.match(qaRes.speechAck, /Photosynthesis turns sunlight/);
    assert.equal(qaRes.requiresFollowUp, true);
    assert.equal(qaRes.task, null);
    assert.deepEqual(startedGoals, []);

    const taskRes = await handleVoiceCommandRequest("open notepad", {
      runtime,
      recall: async () => [],
    });
    assert.equal(taskRes.ok, true);
    assert.match(taskRes.speechAck, /Opening Notepad|Notepad ready to roll/i);
    assert.ok(taskRes.task);
    assert.deepEqual(startedGoals, ["open notepad"]);
  } finally {
    runtime.shutdown();
    await runtime.tasks.flush().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /api/voice/local/stt-test exercises loopback STT over Express HTTP", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-stttest-http-"));
  fs.mkdirSync(path.join(dir, "models"), { recursive: true });
  fs.writeFileSync(path.join(dir, "models", "models.json"), JSON.stringify({
    providers: [{ id: "local", enabled: true }],
    models: [{ id: "local-test", modelName: "qwen3.5:4b", enabled: true }],
  }));

  const runtime = new UnknownAiRuntime({
    dataDir: dir,
    callAgent: async () => ({ ok: true }),
    getSecret: () => undefined,
    setSecret: () => {},
    remember: async () => {},
    recall: async () => [],
  });
  await runtime.initialize();
  const app = express();
  app.use(express.json());
  runtime.registerRoutes(app);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/voice/local/stt-test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ loopbackText: "Open calculator please" }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as { ok: boolean; engine: string; byteLength: number; rms: number; loopback?: boolean };
    assert.equal(body.ok, process.platform === "win32");
    if (process.platform === "win32") {
      assert.equal(body.engine, "windows_sapi");
      assert.equal(body.loopback, true);
      assert.ok(body.byteLength >= 9600);
      assert.ok(body.rms > 0.006);
    }
  } finally {
    runtime.shutdown();
    await runtime.tasks.flush().catch(() => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveWhisperConfig auto-discovers standard whisper binaries and prioritizes explicit overrides", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-whisper-discover-"));
  try {
    const exeName = process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli";
    const autoExe = path.join(dir, exeName);
    const autoModel = path.join(dir, "ggml-base.bin");
    fs.writeFileSync(autoExe, "");
    fs.writeFileSync(autoModel, "");

    const discovered = resolveWhisperConfig({}, [dir]);
    assert.equal(discovered.cliPath, autoExe);
    assert.equal(discovered.modelPath, autoModel);

    // Custom GGML quantizations (.bin / .gguf) also auto-discover when standard filenames are absent
    fs.unlinkSync(autoModel);
    const customModel = path.join(dir, "ggml-large-v3-turbo-q5_0.bin");
    fs.writeFileSync(customModel, "");
    const customDiscovered = resolveWhisperConfig({}, [dir]);
    assert.equal(customDiscovered.modelPath, customModel);

    const overridden = resolveWhisperConfig(
      { whisperCliPath: "C:\\custom\\whisper.exe", whisperModelPath: "C:\\custom\\model.bin" },
      [dir],
    );
    assert.equal(overridden.cliPath, "C:\\custom\\whisper.exe");
    assert.equal(overridden.modelPath, "C:\\custom\\model.bin");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("seedElectronMultiProviderPresetIfMissing creates multi-provider defaults once without overwriting user overrides", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-preset-seed-"));
  try {
    const first = seedElectronMultiProviderPresetIfMissing(dir);
    assert.equal(first, true);
    const registry = new ModelRegistry(dir, () => undefined);
    await registry.initialize();
    const providerIds = new Set(registry.publicCatalogue().providers.filter((p) => p.enabled).map((p) => p.id));
    for (const id of ["gemini", "local", "groq", "nvidia", "huggingface"]) {
      assert.ok(providerIds.has(id), `Expected enabled provider ${id}`);
    }

    // Subsequent call must preserve existing customized user models.json
    const customPath = path.join(dir, "models", "models.json");
    fs.writeFileSync(customPath, JSON.stringify({ providers: [{ id: "groq", enabled: false }] }));
    const second = seedElectronMultiProviderPresetIfMissing(dir);
    assert.equal(second, false);
    assert.equal(JSON.parse(fs.readFileSync(customPath, "utf-8")).providers[0].enabled, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("selectLiveVoiceBackend falls back to local Ollama voice when offline even with a saved Gemini key", () => {
  assert.deepEqual(
    selectLiveVoiceBackend({ hasGeminiKey: true, networkState: "offline", hasAnyBrain: true, localOllamaReady: true }),
    { mode: "local", reason: "offline_fallback" },
  );
  assert.equal(
    selectLiveVoiceBackend({ hasGeminiKey: true, networkState: "offline", hasAnyBrain: true, localOllamaReady: false }).mode,
    "unavailable",
  );
  assert.deepEqual(
    selectLiveVoiceBackend({ hasGeminiKey: false, networkState: "online", hasAnyBrain: true, localOllamaReady: false }),
    { mode: "local", reason: "no_gemini_key" },
  );
  assert.deepEqual(
    selectLiveVoiceBackend({ hasGeminiKey: true, networkState: "online", hasAnyBrain: true, localOllamaReady: true }),
    { mode: "gemini" },
  );
});

test("ChatDrawer history helpers sanitize corrupt storage, enforce entry cap, clear, and export Markdown", () => {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };

  store.set(CHAT_HISTORY_STORAGE_KEY, "{not-valid-json");
  assert.deepEqual(loadStoredChatHistory(mockStorage), []);

  store.set(
    CHAT_HISTORY_STORAGE_KEY,
    JSON.stringify([
      { role: "system", text: "ignored role" },
      { role: "user", text: "   " },
      { role: "user", text: "Hello Unknown AI", offline: false },
      { role: "model", text: "Offline response ready", modelId: "local-vision", latencyMs: 42, offline: true, visionUsed: true },
    ]),
  );
  const loaded = loadStoredChatHistory(mockStorage);
  assert.equal(loaded.length, 2);
  assert.equal(loaded[1].modelId, "local-vision");
  assert.equal(loaded[1].offline, true);
  assert.equal(loaded[1].visionUsed, true);

  const many = Array.from({ length: MAX_STORED_CHAT_ENTRIES + 8 }, (_, idx) => ({
    role: (idx % 2 === 0 ? "user" : "model") as "user" | "model",
    text: `Turn ${idx}`,
  }));
  const persisted = persistChatHistory(many, mockStorage);
  assert.equal(persisted.length, MAX_STORED_CHAT_ENTRIES);
  assert.equal(loadStoredChatHistory(mockStorage)[0].text, "Turn 8");

  const md = formatChatTranscriptMarkdown(loaded);
  assert.match(md, /# Unknown AI Conversation Transcript/);
  assert.match(md, /## You/);
  assert.match(md, /## Unknown AI \(local-vision · 42ms · offline · saw screen\)/);
  assert.match(md, /Offline response ready/);

  assert.deepEqual(persistChatHistory([], mockStorage), []);
  assert.equal(store.has(CHAT_HISTORY_STORAGE_KEY), false);
});

test("server.ts guards YouTube search with timeouts and warms up available local Ollama models", () => {
  const serverSrc = fs.readFileSync(path.join(process.cwd(), "server.ts"), "utf8");
  assert.match(serverSrc, /safeFetch\(searchUrl,\s*\{\s*signal:\s*AbortSignal\.timeout\(8_000\)/);
  assert.match(serverSrc, /runtime\.registry\.availability\(m\)\s*===\s*["']available["']/);

  const onboardingSrc = fs.readFileSync(path.join(process.cwd(), "src", "components", "Onboarding.tsx"), "utf8");
  assert.match(onboardingSrc, /Groq,\s*NVIDIA/);
  assert.equal(/available Gemini model/i.test(onboardingSrc), false);
});

test("POST /api/models/custom normalizes minimal custom local model definitions", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-custom-model-"));
  const runtime = new UnknownAiRuntime({
    dataDir: dir,
    callAgent: async () => ({ ok: true, result: {} }),
    getSecret: () => undefined,
    setSecret: () => {},
    remember: async () => {},
    recall: async () => [],
  });
  await runtime.initialize();
  const app = express();
  app.use(express.json());
  runtime.registerRoutes(app);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const base = `http://127.0.0.1:${addr.port}`;

    const badRes = await fetch(`${base}/api/models/custom`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ definition: { provider: "unknown-provider", modelName: "x" } }),
    });
    assert.equal(badRes.status, 400);

    const res = await fetch(`${base}/api/models/custom`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        definition: {
          provider: "local",
          modelName: "qwen3:8b",
          capabilities: { vision: true, reasoning: true },
        },
      }),
    });
    assert.equal(res.status, 200);
    const catalogue = (await res.json()) as {
      models: Array<{ id: string; provider: string; locality: string; capabilities: { vision: boolean; reasoning: boolean; tools: boolean } }>;
    };
    const added = catalogue.models.find((m) => m.id === "local:qwen3-8b");
    assert.ok(added, "Expected auto-generated local:qwen3-8b custom model");
    assert.equal(added.provider, "local");
    assert.equal(added.locality, "local");
    assert.equal(added.capabilities.vision, true);
    assert.equal(added.capabilities.reasoning, true);
    assert.equal(added.capabilities.tools, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    runtime.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DELETE /api/providers/:id/key removes stored provider secrets and updates /api/models", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-delete-key-"));
  const secrets = new Map<string, string>([["provider:gemini", "AIzaTest123"]]);
  const runtime = new UnknownAiRuntime({
    dataDir: dir,
    callAgent: async () => ({ ok: true, result: {} }),
    getSecret: (name) => secrets.get(name),
    setSecret: (name, value) => { secrets.set(name, value); },
    deleteSecret: (name) => { secrets.delete(name); },
    remember: async () => {},
    recall: async () => [],
  });
  await runtime.initialize();
  const app = express();
  app.use(express.json());
  runtime.registerRoutes(app);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const base = `http://127.0.0.1:${addr.port}`;

    const badDel = await fetch(`${base}/api/providers/local/key`, { method: "DELETE" });
    assert.equal(badDel.status, 400);

    const delRes = await fetch(`${base}/api/providers/gemini/key`, { method: "DELETE" });
    assert.equal(delRes.status, 200);
    const delJson = (await delRes.json()) as { ok: boolean; configured: boolean };
    assert.equal(delJson.ok, true);
    assert.equal(delJson.configured, false);
    assert.equal(secrets.has("provider:gemini"), false);

    const modelsRes = (await (await fetch(`${base}/api/models`)).json()) as {
      providers: Array<{ id: string; configured: boolean }>;
    };
    const gemini = modelsRes.providers.find((p) => p.id === "gemini");
    assert.ok(gemini);
    assert.equal(gemini.configured, false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    runtime.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("utility routes manage timers, broadcast utilities.changed over /events, and TaskHud/audio guards are present", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-utilities-hud-"));
  const runtime = new UnknownAiRuntime({
    dataDir: dir,
    callAgent: async () => ({ ok: true, result: {} }),
    getSecret: () => undefined,
    setSecret: () => {},
    remember: async () => {},
    recall: async () => [],
  });
  await runtime.initialize();
  const app = express();
  app.use(express.json());
  runtime.registerRoutes(app);

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: "/events" });
  wss.on("connection", (ws) => runtime.handleEventsSocket(ws));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  let ws: WebSocket | null = null;
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const base = `http://127.0.0.1:${addr.port}`;

    const seenEvents: Array<{ type: string; payload: unknown }> = [];
    ws = new WebSocket(`ws://127.0.0.1:${addr.port}/events`);
    await new Promise<void>((resolve, reject) => {
      ws!.once("open", () => resolve());
      ws!.once("error", reject);
    });
    ws.on("message", (raw) => {
      try {
        seenEvents.push(JSON.parse(String(raw)) as { type: string; payload: unknown });
      } catch {
        /* ignore */
      }
    });

    const addRes = await fetch(`${base}/api/utilities`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "timer", label: "Tea ready", inSeconds: 120 }),
    });
    assert.equal(addRes.status, 200);
    const created = (await addRes.json()) as { id: string; status: string };
    assert.equal(created.status, "scheduled");

    const snoozeRes = await fetch(`${base}/api/utilities/${created.id}/snooze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ minutes: 5 }),
    });
    assert.equal(snoozeRes.status, 200);

    const listJson = (await (await fetch(`${base}/api/utilities`)).json()) as Array<{ id: string }>;
    assert.equal(listJson.length, 1);

    const delRes = await fetch(`${base}/api/utilities/${created.id}`, { method: "DELETE" });
    assert.equal(delRes.status, 200);

    await new Promise((r) => setTimeout(r, 40));
    const utilityEvents = seenEvents.filter((e) => e.type === "utilities.changed");
    assert.ok(utilityEvents.length >= 3, `Expected utilities.changed broadcasts, got ${utilityEvents.length}`);

    const taskHudSrc = fs.readFileSync(path.join(process.cwd(), "src", "components", "TaskHud.tsx"), "utf8");
    assert.match(taskHudSrc, /\[events\.tasks,\s*dismissed,\s*clockTick\]/);
    const audioSrc = fs.readFileSync(path.join(process.cwd(), "src", "lib", "audio.ts"), "utf8");
    assert.match(audioSrc, /socket\.onclose\s*=\s*null/);
  } finally {
    ws?.close();
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    runtime.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("UtilityScheduler validates kind/repeat, rejects non-finite snooze, and neutralizes non-finite persisted dueAt", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-util-hardening-"));
  let firedCount = 0;
  const scheduler = new UtilityScheduler(dir, () => {
    firedCount += 1;
  });

  try {
    const companionDir = path.join(dir, "companion");
    const utilitiesFile = path.join(companionDir, "utilities.v1.json");
    fs.mkdirSync(companionDir, { recursive: true });
    fs.writeFileSync(
      utilitiesFile,
      JSON.stringify({
        items: [
          {
            id: "corrupt-null",
            kind: "timer",
            label: "Corrupt",
            dueAt: null,
            repeat: "none",
            createdAt: Date.now(),
            firedAt: null,
            status: "scheduled",
          },
        ],
      }),
    );

    const missed = await scheduler.initialize();
    assert.equal(missed.length, 0);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(firedCount, 0);
    assert.equal(scheduler.list().length, 0);
    const saved = JSON.parse(fs.readFileSync(utilitiesFile, "utf8")) as { items: Array<{ status: string }> };
    assert.equal(saved.items[0]?.status, "cancelled");

    await assert.rejects(
      async () => scheduler.add({ kind: "bogus" as "timer", inSeconds: 10 }),
      /Unsupported utility kind/i,
    );
    await assert.rejects(
      async () => scheduler.add({ kind: "alarm", repeat: "yearly" as "daily", inSeconds: 10 }),
      /Unsupported repeat cadence/i,
    );

    const valid = await scheduler.add({ kind: "reminder", label: "Check build", inSeconds: 120 });
    await assert.rejects(async () => scheduler.snooze(valid.id, Number.NaN), /finite snooze/i);
    await assert.rejects(async () => scheduler.snooze(valid.id, Number.POSITIVE_INFINITY), /finite snooze/i);
    await scheduler.snooze(valid.id, 10);
    const updated = scheduler.list().find((entry) => entry.id === valid.id);
    assert.ok(updated && Number.isFinite(updated.dueAt) && updated.dueAt > Date.now() + 8 * 60_000);
  } finally {
    scheduler.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
