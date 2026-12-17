import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ModelRegistry } from "../models/registry";
import { ModelRouter } from "../models/router";
import { NetworkMonitor } from "../models/network";
import { withRetry } from "../models/retry";
import { classifyGeminiError } from "../models/providers/gemini/errors";
import { httpError, parseRetryAfterMs, postJson, sseEvents } from "../models/providers/http";
import { AnthropicCompatibleProvider } from "../models/providers/anthropicCompatible";
import { OpenAICompatibleProvider } from "../models/providers/openaiCompatible";
import { ModelError, type GenerateRequest, type GenerateResponse, type ModelDefinition, type ModelProvider, type ProviderConfig } from "../models/types";
import { parseModelJson, validateJson } from "../shared/jsonSchema";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-models-"));
}

class FakeProvider implements ModelProvider {
  calls: string[] = [];
  failures = new Map<string, ModelError[]>();
  constructor(readonly config: ProviderConfig) {}
  isConfigured() { return true; }
  async listModels() { return ["gemini-3.5-flash", "gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-3.1-pro-preview", "gemini-3.1-flash-live-preview", "gemini-3.8-live", "gemini-embedding-001"]; }
  async generate(model: ModelDefinition, request: GenerateRequest): Promise<GenerateResponse> {
    this.calls.push(model.id);
    const queue = this.failures.get(model.id);
    if (queue?.length) throw queue.shift();
    return { text: "ok", toolCalls: [], json: request.responseSchema ? { ok: true } : undefined, usage: { inputTokens: 10, outputTokens: 2, reasoningTokens: 0 }, finishReason: "STOP", modelId: model.id, latencyMs: 5 };
  }
}

async function setup(selection?: Record<string, unknown>) {
  const dir = tempDir();
  if (selection) {
    fs.mkdirSync(path.join(dir, "models"), { recursive: true });
    fs.writeFileSync(path.join(dir, "models", "selection.json"), JSON.stringify(selection));
  }
  const registry = new ModelRegistry(dir, () => "test-key");
  await registry.initialize({});
  const fake = new FakeProvider(registry.getProviderConfig("gemini")!);
  registry.registerAdapter("gemini", fake);
  await registry.refreshAvailability();
  const network = new NetworkMonitor("example.invalid", async () => ({}));
  const router = new ModelRouter(registry, network);
  return { dir, registry, router, fake, network };
}

const ask = (text = "hi"): GenerateRequest => ({ purpose: "test", messages: [{ role: "user", parts: [{ type: "text", text }] }] });

test("AUTO routes by capability and task tier, not by model name", async () => {
  const { router } = await setup({ brain: "auto" });
  assert.equal(router.candidates("conversation")[0].tier, "fast");
  assert.equal(router.candidates("planning")[0].tier, "balanced");
  assert.equal(router.candidates("coding")[0].tier, "deep");
  assert.equal(router.candidates("planning", { complexity: 0.9 })[0].tier, "deep");
  for (const model of router.candidates("vision")) assert.equal(model.capabilities.vision, true);
  assert.equal(router.candidates("live_voice")[0].capabilities.liveAudio, true);
  assert.equal(router.candidates("embedding")[0].capabilities.embedding, true);
  // Live and embedding models never serve chat.
  assert.ok(router.candidates("conversation").every((m) => !m.capabilities.liveAudio && !m.capabilities.embedding));
});

test("explicit selection is respected and never silently replaced without fallback permission", async () => {
  const { router, fake } = await setup({ brain: "gemini-3.8-flash", fallbackAllowed: false });
  assert.deepEqual(router.candidates("conversation").map((m) => m.id), ["gemini-3.8-flash"]);
  fake.failures.set("gemini-3.8-flash", [new ModelError("UNAVAILABLE", "down"), new ModelError("UNAVAILABLE", "down")]);
  await assert.rejects(router.generate("conversation", ask(), { maxAttempts: 2 }), (error: ModelError) => error.code === "UNAVAILABLE");
  assert.ok(fake.calls.every((id) => id === "gemini-3.8-flash"));
});

test("fallback switches models only when allowed and reports it", async () => {
  const { router, fake } = await setup({ brain: "gemini-3.8-flash", fallbackAllowed: true });
  fake.failures.set("gemini-3.8-flash", [new ModelError("SERVER", "boom"), new ModelError("SERVER", "boom")]);
  const response = await router.generate("conversation", ask(), { maxAttempts: 2 });
  assert.notEqual(response.modelId, "gemini-3.8-flash");
  assert.equal(fake.calls.filter((id) => id === "gemini-3.8-flash").length, 2, "bounded retries on the selected model first");
});

test("auth and safety errors are not retried or routed around", async () => {
  const { router, fake } = await setup({ brain: "gemini-3.5-flash", fallbackAllowed: true });
  fake.failures.set("gemini-3.5-flash", [new ModelError("AUTH", "bad key")]);
  await assert.rejects(router.generate("conversation", ask()), (error: ModelError) => error.code === "AUTH");
  assert.equal(fake.calls.length, 1);
});

test("offline: cloud models are skipped and the user is told why", async () => {
  const { router, network } = await setup({ brain: "gemini-3.5-flash" });
  network["set"]("offline");
  assert.throws(() => router.candidates("conversation"), (error: ModelError) => error.code === "NETWORK");
});

test("a text-only selected model gets a visible capability substitution for vision", async () => {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, "models"), { recursive: true });
  fs.writeFileSync(path.join(dir, "models", "models.json"), JSON.stringify({
    models: [{ id: "text-only", displayName: "Text only", provider: "gemini", modelName: "gemini-3.5-flash-lite", apiType: "gemini", capabilities: { vision: false, tools: true, structuredOutput: true, reasoning: false, streaming: true, liveAudio: false, embedding: false }, contextLength: 1000, tier: "fast", locality: "cloud", cost: {}, recommendedTasks: ["conversation"], enabled: true }],
  }));
  fs.writeFileSync(path.join(dir, "models", "selection.json"), JSON.stringify({ brain: "text-only", fallbackAllowed: false }));
  const registry = new ModelRegistry(dir, () => "k");
  await registry.initialize({});
  registry.registerAdapter("gemini", new FakeProvider(registry.getProviderConfig("gemini")!));
  await registry.refreshAvailability();
  const router = new ModelRouter(registry, new NetworkMonitor("x", async () => ({})));
  assert.equal(router.candidates("conversation")[0].id, "text-only");
  const vision = router.candidates("vision");
  assert.equal(vision.length, 1);
  assert.equal(vision[0].capabilities.vision, true);
});

test("adding a model is configuration only (models.json)", async () => {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, "models"), { recursive: true });
  fs.writeFileSync(path.join(dir, "models", "models.json"), JSON.stringify({
    providers: [{ id: "local", enabled: true }],
    models: [{ id: "local-vision", enabled: true }],
  }));
  const registry = new ModelRegistry(dir, () => undefined);
  await registry.initialize({});
  const local = registry.publicCatalogue().models.find((m) => m.id === "local-vision")!;
  assert.equal(local.locality, "local");
  assert.notEqual(local.availability, "disabled");
});

test("legacy env model routes migrate into the new selection", async () => {
  const registry = new ModelRegistry(tempDir(), () => "k");
  await registry.initialize({ UNKNOWN_AI_REASONING_MODEL: "gemini-3.8-flash", UNKNOWN_AI_SPEECH_MODEL: "gemini-3.8-live" });
  assert.equal(registry.getSelection().brain, "gemini-3.8-flash");
  assert.equal(registry.getSelection().live, "gemini-3.8-live");
});

test("retry is bounded and honours cancellation", async () => {
  let attempts = 0;
  await assert.rejects(withRetry(async () => { attempts += 1; throw new ModelError("SERVER", "x"); }, { maxAttempts: 3, baseDelayMs: 1 }));
  assert.equal(attempts, 3);
  const controller = new AbortController();
  const pending = withRetry(async () => { throw new ModelError("RATE_LIMIT", "x", { retryAfterMs: 5_000 }); }, { maxAttempts: 3, signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, (error: ModelError) => error.code === "CANCELLED");
  // A server-requested delay beyond the cap ends retries (router may fall back).
  let calls = 0;
  await assert.rejects(withRetry(async () => { calls += 1; throw new ModelError("RATE_LIMIT", "x", { retryAfterMs: 120_000 }); }, { maxAttempts: 3 }));
  assert.equal(calls, 1);
});

test("Gemini errors classify into actionable codes", () => {
  const status = (s: number, m = "x") => Object.assign(new Error(m), { status: s });
  assert.equal(classifyGeminiError(status(429, "RESOURCE_EXHAUSTED retry in 7s"), "m", false, false).code, "RATE_LIMIT");
  assert.equal(classifyGeminiError(status(429, "retry in 7s"), "m", false, false).options.retryAfterMs, 7000);
  assert.equal(classifyGeminiError(status(400, "API key not valid"), "m", false, false).code, "AUTH");
  assert.equal(classifyGeminiError(status(400, "input token count exceeds the maximum"), "m", false, false).code, "CONTEXT_LIMIT");
  assert.equal(classifyGeminiError(status(503), "m", false, false).code, "UNAVAILABLE");
  assert.equal(classifyGeminiError(new TypeError("fetch failed"), "m", false, false).code, "NETWORK");
  assert.equal(classifyGeminiError(new Error("x"), "m", true, false).code, "CANCELLED");
  assert.equal(classifyGeminiError(new Error("x"), "m", false, true).code, "TIMEOUT");
});

test("free-tier quota errors teach the limiter the real per-minute budget", async () => {
  const error = classifyGeminiError(Object.assign(new Error("Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 5, model: gemini-3.5-flash. Please retry in 33.4s."), { status: 429 }), "gemini-3.5-flash", false, false);
  assert.equal(error.code, "RATE_LIMIT");
  assert.equal(error.options.quotaPerMinute, 5);
  assert.equal(Math.round((error.options.retryAfterMs || 0) / 1000), 33);
  const { router, fake } = await setup({ brain: "auto", fallbackAllowed: true });
  fake.failures.set(router.candidates("conversation")[0].id, [error]);
  const first = router.candidates("conversation")[0].id;
  const response = await router.generate("conversation", ask());
  assert.notEqual(response.modelId, first, "an exhausted model is routed around when fallback is allowed");
  assert.ok(router.limiter.waitEstimate(first) > 20_000);
  assert.equal(router.limiter.snapshot()[first].rpm, 5);
});

test("structured output parsing and validation reject malformed tool arguments", () => {
  assert.deepEqual(parseModelJson("```json\n{\"a\":1}\n```"), { a: 1 });
  assert.deepEqual(parseModelJson("Sure! {\"a\":{\"b\":\"}\"}} trailing"), { a: { b: "}" } });
  assert.throws(() => parseModelJson("no json here"));
  const schema = { type: "object", required: ["x"], additionalProperties: false, properties: { x: { type: "integer", minimum: 0 }, mode: { type: "string", enum: ["a", "b"] } } };
  assert.equal(validateJson({ x: 3, mode: "a" }, schema).valid, true);
  const bad = validateJson({ x: -1, mode: "z", extra: 1 }, schema);
  assert.equal(bad.valid, false);
  assert.equal(bad.errors.length, 3);
});

test("parseRetryAfterMs handles rate-limit headers and body hints from OpenAI-compatible providers", () => {
  assert.equal(parseRetryAfterMs(new Headers({ "retry-after-ms": "2500" })), 2500);
  assert.equal(parseRetryAfterMs(new Headers({ "x-ratelimit-reset-requests": "1m12.5s" })), 72500);
  assert.equal(parseRetryAfterMs(new Headers({ "x-ratelimit-reset-tokens": "500ms" })), 500);
  assert.equal(parseRetryAfterMs(new Headers(), "Rate limit exceeded; please retry in 4.2s."), 4200);
});

test("OpenAICompatibleProvider disables thinking for local reasoning off and strips residual think tags", async () => {
  const seenBodies: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    seenBodies.push(JSON.parse(String(init?.body || "{}")));
    return new Response(JSON.stringify({
      choices: [{ message: { content: "<think>hidden</think>\nhello world" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 3 },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const adapter = new OpenAICompatibleProvider(
      { id: "local", apiType: "openai-compatible", displayName: "Local", baseUrl: "http://127.0.0.1:11434/v1", enabled: true, locality: "local" },
      () => undefined,
    );
    const model: ModelDefinition = {
      id: "local-vision", displayName: "Local Qwen", provider: "local", modelName: "qwen3.5:4b",
      apiType: "openai-compatible", capabilities: { vision: true, tools: true, structuredOutput: true, reasoning: true, streaming: true, liveAudio: false, embedding: false },
      contextLength: 32768, tier: "balanced", locality: "local", cost: {}, recommendedTasks: ["conversation"], enabled: true,
    };
    const res = await adapter.generate(model, { purpose: "test", reasoning: "off", messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }] }, {});
    assert.equal(seenBodies[0].reasoning_effort, "none");
    assert.equal(res.text, "hello world");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("provider diversity ensures four failing Gemini models still reach Groq/local fallback and streaming falls back cleanly", async () => {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, "models"), { recursive: true });
  fs.writeFileSync(path.join(dir, "models", "models.json"), JSON.stringify({
    providers: [
      { id: "groq", displayName: "Groq", apiType: "openai-compatible", baseUrl: "https://api.groq.com/openai/v1", secretName: "provider:groq", enabled: true, locality: "cloud" },
      { id: "local", displayName: "Local", apiType: "openai-compatible", baseUrl: "http://127.0.0.1:11434/v1", enabled: true, locality: "local" },
    ],
    models: [
      { id: "groq-fast", displayName: "Groq Fast", provider: "groq", modelName: "llama-3.1-8b-instant", apiType: "openai-compatible", capabilities: { vision: false, tools: true, structuredOutput: true, reasoning: false, streaming: true, liveAudio: false, embedding: false }, contextLength: 131072, tier: "fast", locality: "cloud", cost: {}, recommendedTasks: ["planning", "conversation"], enabled: true },
      { id: "local-vision", enabled: true, tier: "balanced" },
    ],
  }));
  fs.writeFileSync(path.join(dir, "models", "selection.json"), JSON.stringify({ brain: "gemini-3.8-flash", fallbackAllowed: true, mode: "speed" }));

  const registry = new ModelRegistry(dir, () => "k");
  await registry.initialize({});

  class MultiFakeProvider extends FakeProvider {
    constructor(config: ProviderConfig, private readonly ids: string[], private readonly failAll = false) {
      super(config);
    }
    override async listModels() { return this.ids; }
    override async generate(model: ModelDefinition, request: GenerateRequest): Promise<GenerateResponse> {
      this.calls.push(model.id);
      if (this.failAll) throw new ModelError("UNAVAILABLE", `${model.id} overloaded`);
      return super.generate(model, request);
    }
    async *stream(model: ModelDefinition) {
      this.calls.push(`stream:${model.id}`);
      if (this.failAll) throw new ModelError("SERVER", `${model.id} stream boom`);
      yield { textDelta: "fast-chunk", done: false };
      yield { textDelta: "", done: true, usage: { inputTokens: 4, outputTokens: 2, reasoningTokens: 0 } };
    }
  }

  const failingGemini = new MultiFakeProvider(registry.getProviderConfig("gemini")!, ["gemini-3.5-flash", "gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-3.1-pro-preview"], true);
  const workingGroq = new MultiFakeProvider(registry.getProviderConfig("groq")!, ["llama-3.1-8b-instant"], false);
  registry.registerAdapter("gemini", failingGemini);
  registry.registerAdapter("groq", workingGroq);
  await registry.refreshAvailability();

  const router = new ModelRouter(registry, new NetworkMonitor("x", async () => ({})));
  const response = await router.generate("planning", ask(), { maxAttempts: 1 });
  assert.equal(response.modelId, "groq-fast");
  assert.equal(failingGemini.calls.length, 1, "does not burn through all failing Gemini models before trying Groq");

  let streamed = "";
  for await (const chunk of router.stream("conversation", ask())) streamed += chunk.textDelta;
  assert.equal(streamed, "fast-chunk");
  assert.ok(router.usage.averageLatencyMs("groq-fast") !== null);
});

test("httpError surfaces 403 permission details and auto routing routes around a mis-scoped AUTH provider", async () => {
  const err403 = await httpError(new Response(JSON.stringify({ error: "Insufficient permissions to call Inference Providers" }), { status: 403 }), "hf-llama-70b");
  assert.equal(err403.code, "AUTH");
  assert.match(err403.userMessage, /permissions/i);

  const { router, fake } = await setup({ brain: "auto", fallbackAllowed: true });
  const ranked = router.candidates("conversation");
  assert.ok(ranked.length >= 2);
  fake.failures.set(ranked[0].id, [err403]);
  const res = await router.generate("conversation", ask());
  assert.notEqual(res.modelId, ranked[0].id, "auto routing skips a mis-scoped provider and succeeds on another");
});

test("sseEvents normalizes CRLF line endings and flushes trailing data without blank-line terminator", async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("data: {\"text\":\"one\"}\r\n\r\ndata: {\"text\":\"two\"}\r\n"));
      controller.enqueue(encoder.encode("\r\ndata: {\"text\":\"tail\"}"));
      controller.close();
    },
  });
  const response = new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
  const events: string[] = [];
  for await (const evt of sseEvents(response)) {
    events.push(evt);
  }
  assert.deepEqual(events, [
    "{\"text\":\"one\"}",
    "{\"text\":\"two\"}",
    "{\"text\":\"tail\"}",
  ]);
});

test("OpenAICompatibleProvider.stream retries without reasoning_effort and strips split think tags", async () => {
  const originalFetch = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  const encoder = new TextEncoder();
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    bodies.push(body);
    if (body.reasoning_effort !== undefined) {
      return new Response("invalid parameter: reasoning_effort", { status: 400 });
    }
    const sse = [
      'data: {"choices":[{"delta":{"content":"<thi"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"nk>internal</thi"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"nk>\\n\\nVisible "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"reply"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":3}}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    return new Response(encoder.encode(sse), { status: 200, headers: { "Content-Type": "text/event-stream" } });
  }) as typeof fetch;

  try {
    const provider = new OpenAICompatibleProvider(
      { id: "local", apiType: "openai-compatible", displayName: "Local", baseUrl: "http://127.0.0.1:11434/v1", enabled: true, locality: "local" },
      () => undefined,
    );
    const model: ModelDefinition = {
      id: "local-r1",
      displayName: "Local R1",
      provider: "local",
      modelName: "qwen3:8b",
      apiType: "openai-compatible",
      capabilities: { vision: false, tools: true, structuredOutput: true, reasoning: true, streaming: true, liveAudio: false, embedding: false },
      contextLength: 32768,
      tier: "balanced",
      locality: "local",
      cost: {},
      recommendedTasks: ["conversation"],
      enabled: true,
    };

    let out = "";
    let usage: { inputTokens: number; outputTokens: number } | undefined;
    for await (const chunk of provider.stream(model, { purpose: "test", messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }], reasoning: "off" }, {})) {
      out += chunk.textDelta;
      if (chunk.usage) usage = chunk.usage;
    }

    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].reasoning_effort, "none");
    assert.equal("reasoning_effort" in bodies[1], false);
    assert.equal(out, "Visible reply");
    assert.deepEqual(usage, { inputTokens: 11, outputTokens: 3, reasoningTokens: 0 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("AnthropicCompatibleProvider.stream tracks usage tokens and surfaces SSE error events", async () => {
  const originalFetch = globalThis.fetch;
  const encoder = new TextEncoder();
  let mode: "ok" | "err" = "ok";

  globalThis.fetch = (async () => {
    const sse = mode === "ok"
      ? [
          'data: {"type":"message_start","message":{"usage":{"input_tokens":15}}}\n\n',
          'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello"}}\n\n',
          'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":" world"}}\n\n',
          'data: {"type":"message_delta","usage":{"output_tokens":7}}\n\n',
        ].join("")
      : 'data: {"type":"error","error":{"type":"rate_limit_error","message":"Too many requests"}}\n\n';
    return new Response(encoder.encode(sse), { status: 200, headers: { "Content-Type": "text/event-stream" } });
  }) as typeof fetch;

  try {
    const provider = new AnthropicCompatibleProvider(
      { id: "anthropic", apiType: "anthropic-compatible", displayName: "Anthropic", baseUrl: "https://api.anthropic.com", secretName: "provider:anthropic", enabled: true, locality: "cloud" },
      () => "sk-ant-test",
    );
    const model: ModelDefinition = {
      id: "claude-test",
      displayName: "Claude",
      provider: "anthropic",
      modelName: "claude-sonnet",
      apiType: "anthropic-compatible",
      capabilities: { vision: true, tools: true, structuredOutput: true, reasoning: false, streaming: true, liveAudio: false, embedding: false },
      contextLength: 200000,
      tier: "balanced",
      locality: "cloud",
      cost: {},
      recommendedTasks: ["conversation"],
      enabled: true,
    };

    let out = "";
    let usage: { inputTokens: number; outputTokens: number } | undefined;
    for await (const chunk of provider.stream(model, { purpose: "test", messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }] }, {})) {
      out += chunk.textDelta;
      if (chunk.usage) usage = chunk.usage;
    }
    assert.equal(out, "Hello world");
    assert.deepEqual(usage, { inputTokens: 15, outputTokens: 7, reasoningTokens: 0 });

    mode = "err";
    await assert.rejects(async () => {
      for await (const _chunk of provider.stream(model, { purpose: "test", messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }] }, {})) {
        /* drain */
      }
    }, (err: unknown) => err instanceof ModelError && err.code === "RATE_LIMIT");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("httpError redacts reflected API keys and postJson rejects non-http endpoints", async () => {
  const err400 = await httpError(
    new Response("Invalid API key sk-or-v1-1234567890abcdef and hf_1234567890abcdefghij rejected", { status: 400 }),
    "openrouter:test",
  );
  assert.equal(err400.code, "BAD_REQUEST");
  assert.equal(err400.userMessage.includes("sk-or-v1-"), false);
  assert.equal(err400.userMessage.includes("hf_123456"), false);
  assert.match(err400.userMessage, /REDACTED_API_KEY/);
  assert.match(err400.userMessage, /REDACTED_HF_KEY/);

  await assert.rejects(
    () => postJson("file:///C:/secrets.json", {}, {}, {}, "bad-endpoint"),
    (err: unknown) => err instanceof ModelError && err.code === "BAD_REQUEST",
  );
});

test("OpenAICompatibleProvider.generate rejects non-object tool call arguments", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    choices: [{
      message: {
        content: "",
        tool_calls: [{ id: "tc-1", function: { name: "openApplication", arguments: "[1, 2]" } }],
      },
      finish_reason: "tool_calls",
    }],
  }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;

  try {
    const provider = new OpenAICompatibleProvider(
      { id: "local", apiType: "openai-compatible", displayName: "Local", baseUrl: "http://127.0.0.1:11434/v1", enabled: true, locality: "local" },
      () => undefined,
    );
    const model: ModelDefinition = {
      id: "local-test",
      displayName: "Local",
      provider: "local",
      modelName: "qwen3:8b",
      apiType: "openai-compatible",
      capabilities: { vision: false, tools: true, structuredOutput: true, reasoning: false, streaming: true, liveAudio: false, embedding: false },
      contextLength: 32768,
      tier: "balanced",
      locality: "local",
      cost: {},
      recommendedTasks: ["conversation"],
      enabled: true,
    };
    await assert.rejects(
      () => provider.generate(model, { purpose: "test", messages: [{ role: "user", parts: [{ type: "text", text: "open notepad" }] }] }, {}),
      (err: unknown) => err instanceof ModelError && err.code === "MALFORMED_TOOL_ARGS",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
