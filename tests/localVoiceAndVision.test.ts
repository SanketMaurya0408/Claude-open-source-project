import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { WebSocket, WebSocketServer } from "ws";
import { UnknownAiRuntime } from "../runtime/unknownAiRuntime";
import {
  attachLocalVoiceSession,
  disposePersistentSpeechWorker,
  extractSpeakableSentences,
  shouldUseVoiceTools,
  synthesizeLocalSpeechPcm24k,
} from "../voice/localVoiceBridge";

const FAKE_SCREEN_B64 = Buffer.from("fake-jpeg-screen-frame").toString("base64");

interface MockRequestRecord {
  stream: boolean;
  messages: unknown[];
}

async function startMockOpenAiServer(options: {
  sseChunks?: Array<{ delayMs: number; delta?: string; done?: boolean }>;
  replyText?: string;
} = {}) {
  const requests: MockRequestRecord[] = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === "/v1/models" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "qwen3.5:4b" }] }));
      return;
    }
    if (req.url === "/v1/chat/completions" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        stream?: boolean;
        messages?: unknown[];
      };
      requests.push({
        stream: Boolean(body.stream),
        messages: Array.isArray(body.messages) ? body.messages : [],
      });

      if (body.stream) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const plan = options.sseChunks || [
          { delayMs: 0, delta: "First sentence. " },
          { delayMs: 90, delta: "Second sentence." },
          { delayMs: 0, done: true },
        ];
        for (const step of plan) {
          if (res.destroyed || res.writableEnded) break;
          if (step.delayMs > 0) await new Promise((r) => setTimeout(r, step.delayMs));
          if (res.destroyed || res.writableEnded) break;
          if (step.delta) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: step.delta } }] })}\n\n`);
          }
          if (step.done) {
            res.write("data: [DONE]\n\n");
          }
        }
        res.end();
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: { content: options.replyText || "Mock reply from local model." },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 8 },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

async function createTestRuntime(baseUrl: string, onCapture?: () => void) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-v21-test-"));
  const modelsDir = path.join(dataDir, "models");
  fs.mkdirSync(modelsDir, { recursive: true });
  fs.writeFileSync(
    path.join(modelsDir, "models.json"),
    JSON.stringify({
      providers: [
        {
          id: "local",
          displayName: "Local (Ollama)",
          apiType: "openai-compatible",
          baseUrl,
          enabled: true,
          locality: "local",
        },
        { id: "gemini", enabled: false },
      ],
      models: [
        {
          id: "local-vision",
          displayName: "Local Qwen 3.5 4B",
          provider: "local",
          modelName: "qwen3.5:4b",
          apiType: "openai-compatible",
          locality: "local",
          tier: "balanced",
          capabilities: {
            vision: true,
            tools: true,
            structuredOutput: true,
            reasoning: true,
            streaming: true,
            liveAudio: false,
            embedding: false,
          },
          contextLength: 32768,
          recommendedTasks: ["conversation", "vision", "planning"],
          enabled: true,
        },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(modelsDir, "selection.json"),
    JSON.stringify({
      brain: "local-vision",
      live: "local-vision",
      background: "auto",
      fallbackAllowed: true,
      offlineLocalFallback: true,
      mode: "balanced",
    }),
  );

  let captureCount = 0;
  const runtime = new UnknownAiRuntime({
    dataDir,
    callAgent: async (tool) => {
      if (tool === "captureForVision") {
        captureCount += 1;
        onCapture?.();
        return {
          ok: true,
          result: {
            image_base64: FAKE_SCREEN_B64,
            image_mime: "image/jpeg",
            width: 1280,
            height: 720,
          },
        };
      }
      if (tool === "knownFolder") return { ok: true, result: { path: os.tmpdir() } };
      return { ok: true, result: {} };
    },
    getSecret: () => undefined,
    setSecret: () => {},
    remember: async () => {},
    recall: async () => [],
  });
  await runtime.initialize();

  const cleanup = () => {
    runtime.shutdown();
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  };
  return { runtime, getCaptureCount: () => captureCount, cleanup };
}

test("extractSpeakableSentences splits complete sentences and protects abbreviations/numbers", () => {
  const s1 = extractSpeakableSentences("Hello world! Pi is 3.14 and v2.0.0 works. Next line", false);
  assert.deepEqual(s1.sentences, ["Hello world!", "Pi is 3.14 and v2.0.0 works."]);
  assert.equal(s1.remainder, "Next line");

  // Do not split across chunk boundaries before seeing whitespace/EOF (protects split decimals like "2." + "5").
  const splitDecimal = extractSpeakableSentences("Version 2.", false);
  assert.deepEqual(splitDecimal.sentences, []);
  assert.equal(splitDecimal.remainder, "Version 2.");

  const abbrev = extractSpeakableSentences("Dr. Smith met Mr. Stark at 127.0.0.1 today. Next", false);
  assert.deepEqual(abbrev.sentences, ["Dr. Smith met Mr. Stark at 127.0.0.1 today."]);
  assert.equal(abbrev.remainder, "Next");

  const hindi = extractSpeakableSentences("नमस्ते दोस्त। कैसे हो?\nसब ठीक", false);
  assert.deepEqual(hindi.sentences, ["नमस्ते दोस्त।", "कैसे हो?"]);
  assert.equal(hindi.remainder, "सब ठीक");

  const flushed = extractSpeakableSentences("Trailing incomplete sentence", true);
  assert.deepEqual(flushed.sentences, ["Trailing incomplete sentence"]);
  assert.equal(flushed.remainder, "");

  const longWords = Array.from({ length: 50 }, (_, i) => `word${i}`).join(" ");
  const chunked = extractSpeakableSentences(longWords, false);
  assert.ok(chunked.sentences.length >= 1);
  assert.ok(chunked.sentences[0].length <= 220);
});

test("shouldUseVoiceTools separates pure streamed chat/vision from desktop tool commands", async () => {
  const mockAi = await startMockOpenAiServer();
  const env = await createTestRuntime(mockAi.baseUrl);
  try {
    assert.equal(shouldUseVoiceTools("Hi Unknown AI!", env.runtime), false);
    assert.equal(shouldUseVoiceTools("Explain what is on my screen right now?", env.runtime), false);
    assert.equal(shouldUseVoiceTools("What is the speed of light?", env.runtime), false);

    assert.equal(shouldUseVoiceTools("Open Chrome for me", env.runtime), true);
    assert.equal(shouldUseVoiceTools("Set a timer for 5 minutes", env.runtime), true);
    assert.equal(shouldUseVoiceTools("Papa ko hi bhejo", env.runtime), true);
    assert.equal(shouldUseVoiceTools("Put my desktop icons back", env.runtime), true);

    env.runtime.tasks.create({ goal: "Open Notepad", origin: "voice" });
    assert.equal(shouldUseVoiceTools("Yes go ahead", env.runtime), true);
  } finally {
    env.cleanup();
    await mockAi.close();
  }
});

test("POST /api/chat auto-captures screen on screen-vision intent and respects permission deny", async () => {
  const mockAi = await startMockOpenAiServer({ replyText: "I see your desktop window." });
  const env = await createTestRuntime(mockAi.baseUrl);
  const app = express();
  app.use(express.json());
  env.runtime.registerRoutes(app);
  const server = app.listen(0, "127.0.0.1");

  try {
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const apiUrl = `http://127.0.0.1:${port}/api/chat`;
    // 1. Plain chat must not trigger screen capture.
    const plainRes = await fetch(apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "What is 2 + 2?" }),
    });
    const plainJson = (await plainRes.json()) as { ok: boolean; visionRequested: boolean; visionUsed: boolean };
    assert.equal(plainJson.ok, true);
    assert.equal(plainJson.visionRequested, false);
    assert.equal(plainJson.visionUsed, false);
    assert.equal(env.getCaptureCount(), 0);

    // 2. Screen-vision question captures screenshot and attaches base64 frame.
    const visionRes = await fetch(apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "What's on my screen right now?" }),
    });
    const visionJson = (await visionRes.json()) as { ok: boolean; reply: string; visionRequested: boolean; visionUsed: boolean };
    assert.equal(visionJson.ok, true);
    assert.equal(visionJson.visionRequested, true);
    assert.equal(visionJson.visionUsed, true);
    assert.equal(env.getCaptureCount(), 1);
    assert.ok(JSON.stringify(mockAi.requests[1]?.messages).includes(FAKE_SCREEN_B64));

    // 3. SCREEN_CAPTURE deny skips screen capture without failing chat.
    await env.runtime.permissions.setDecision("SCREEN_CAPTURE", "deny");
    const deniedRes = await fetch(apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Look at my screen please" }),
    });
    const deniedJson = (await deniedRes.json()) as { ok: boolean; visionRequested: boolean; visionUsed: boolean };
    assert.equal(deniedJson.ok, true);
    assert.equal(deniedJson.visionRequested, true);
    assert.equal(deniedJson.visionUsed, false);
    assert.equal(env.getCaptureCount(), 1);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    env.cleanup();
    await mockAi.close();
  }
});

test("attachLocalVoiceSession streams sentences as deltas arrive, auto-captures screen, and aborts cleanly on barge-in", async () => {
  const mockAi = await startMockOpenAiServer({
    sseChunks: [
      { delayMs: 0, delta: "First sentence. " },
      { delayMs: 140, delta: "Second sentence." },
      { delayMs: 0, done: true },
    ],
  });
  const env = await createTestRuntime(mockAi.baseUrl);
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const synthCalls: Array<{ text: string; at: number }> = [];
  let ws: WebSocket | null = null;

  try {
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const wsPort = (wss.address() as { port: number }).port;

    wss.on("connection", (clientWs) => {
      attachLocalVoiceSession({
        clientWs,
        runtime: env.runtime,
        recall: async () => [],
        synthesizePcm24k: async (text, signal) => {
          if (signal?.aborted) return Buffer.alloc(0);
          synthCalls.push({ text, at: Date.now() });
          return Buffer.alloc(4800);
        },
        recognizePcm16k: async () => "",
      });
    });

    ws = new WebSocket(`ws://127.0.0.1:${wsPort}`);
    const events: Array<{ type?: string; role?: string; text?: string; status?: string }> = [];
    await new Promise<void>((resolve, reject) => {
      ws!.on("open", () => resolve());
      ws!.on("error", reject);
    });
    ws.on("message", (raw) => {
      events.push(JSON.parse(raw.toString()));
    });

    ws.send(JSON.stringify({ type: "text", text: "Explain what's on my screen?" }));

    const deadline = Date.now() + 5_000;
    while (!events.some((e) => e.type === "turnComplete") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal(env.getCaptureCount(), 1);
    assert.ok(mockAi.requests[0]?.stream, "expected streamed model completion");
    assert.ok(JSON.stringify(mockAi.requests[0]?.messages).includes(FAKE_SCREEN_B64));
    assert.equal(synthCalls.length, 2);
    assert.equal(synthCalls[0].text, "First sentence.");
    assert.equal(synthCalls[1].text, "Second sentence.");
    assert.ok(
      synthCalls[1].at - synthCalls[0].at >= 80,
      "Sentence 1 should synthesize immediately before delayed Sentence 2 arrives",
    );
    const modelCaptions = events.filter((e) => e.type === "transcription" && e.role === "model").map((e) => e.text);
    assert.deepEqual(modelCaptions, ["First sentence.", "First sentence. Second sentence."]);
    assert.ok(events.some((e) => e.type === "audio"));
    assert.ok(events.some((e) => e.type === "turnComplete"));

    // Verify barge-in interruption cancels mid-turn without sending turnComplete for the interrupted turn.
    events.length = 0;
    ws.send(JSON.stringify({ type: "text", text: "Tell me more about what is on screen" }));
    const synthDeadline = Date.now() + 2_000;
    while (!events.some((e) => e.type === "transcription" && e.role === "model") && Date.now() < synthDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    ws.send(JSON.stringify({ type: "conversationEvent", event: "user_interrupted_unknown_ai" }));
    await new Promise((r) => setTimeout(r, 180));
    assert.ok(events.some((e) => e.type === "interrupted"));
    assert.equal(events.some((e) => e.type === "turnComplete"), false);
  } finally {
    ws?.terminate();
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    env.cleanup();
    await mockAi.close();
  }
});

test("PersistentSapiWorker synthesizes back-to-back utterances on Windows and cleans up", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows SAPI only runs on win32");
    return;
  }
  const t0 = Date.now();
  const pcm1 = await synthesizeLocalSpeechPcm24k("First persistent SAPI test sentence.");
  const coldMs = Date.now() - t0;

  const t1 = Date.now();
  const pcm2 = await synthesizeLocalSpeechPcm24k("Second persistent SAPI sentence.");
  const warmMs = Date.now() - t1;

  assert.ok(pcm1.length > 4000, `expected non-empty 24kHz PCM buffer #1, got ${pcm1.length}`);
  assert.ok(pcm2.length > 4000, `expected non-empty 24kHz PCM buffer #2, got ${pcm2.length}`);
  assert.ok(pcm1.length % 2 === 0 && pcm2.length % 2 === 0, "16-bit PCM length must be even");
  assert.ok(warmMs < coldMs + 2000, `expected valid warm latency (cold=${coldMs}ms, warm=${warmMs}ms)`);
  disposePersistentSpeechWorker();
});

test("POST /api/chat/stream streams SSE deltas, auto-captures screen vision, and rejects empty messages", async () => {
  const mockAi = await startMockOpenAiServer({
    sseChunks: [
      { delayMs: 0, delta: "Streaming " },
      { delayMs: 40, delta: "screen answer." },
      { delayMs: 0, done: true },
    ],
  });
  const env = await createTestRuntime(mockAi.baseUrl);
  const app = express();
  app.use(express.json());
  env.runtime.registerRoutes(app);
  const server = app.listen(0, "127.0.0.1");

  try {
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const streamUrl = `http://127.0.0.1:${port}/api/chat/stream`;

    const badRes = await fetch(streamUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "   " }),
    });
    assert.equal(badRes.status, 400);

    const okRes = await fetch(streamUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Explain what's on my screen right now" }),
    });
    assert.equal(okRes.status, 200);
    assert.match(okRes.headers.get("content-type") || "", /text\/event-stream/);
    const rawSse = await okRes.text();
    const events = rawSse
      .split("\n\n")
      .map((blk) => blk.replace(/^data:\s*/m, "").trim())
      .filter(Boolean)
      .map((json) => JSON.parse(json) as { type: string; text?: string; reply?: string; visionRequested?: boolean; visionUsed?: boolean });

    assert.equal(events[0]?.type, "meta");
    assert.equal(events[0]?.visionRequested, true);
    assert.equal(events[0]?.visionUsed, true);
    assert.deepEqual(
      events.filter((e) => e.type === "delta").map((e) => e.text),
      ["Streaming ", "screen answer."],
    );
    const doneEvt = events.find((e) => e.type === "done");
    assert.equal(doneEvt?.reply, "Streaming screen answer.");
    assert.equal(env.getCaptureCount(), 1);
    assert.ok(JSON.stringify(mockAi.requests[0]?.messages).includes(FAKE_SCREEN_B64));
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    env.cleanup();
    await mockAi.close();
  }
});
