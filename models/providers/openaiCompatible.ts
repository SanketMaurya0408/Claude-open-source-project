/**
 * OpenAI-compatible Chat Completions provider.
 *
 * Works with OpenAI and with local servers that expose the same protocol
 * (Ollama `/v1`, LM Studio, llama.cpp server, vLLM). Images are sent as data
 * URLs; structured output uses `response_format: json_schema`.
 */
import { parseModelJson } from "../../shared/jsonSchema";
import {
  ModelError,
  type GenerateRequest,
  type GenerateResponse,
  type ModelDefinition,
  type ModelProvider,
  type ProviderConfig,
  type ProviderContext,
  type StreamChunk,
} from "../types";
import { getJson, postJson, sseEvents } from "./http";

export class OpenAICompatibleProvider implements ModelProvider {
  /** Models that reject `reasoning_effort`; omitted for them afterwards. */
  private readonly noReasoningEffort = new Set<string>();

  constructor(readonly config: ProviderConfig, private readonly getApiKey: () => string | undefined) {}

  isConfigured(): boolean {
    return Boolean(this.config.baseUrl) && (this.config.locality === "local" || Boolean(this.getApiKey()));
  }

  private headers(): Record<string, string> {
    const key = this.getApiKey();
    return { ...(this.config.headers || {}), ...(key ? { Authorization: `Bearer ${key}` } : {}) };
  }

  private base(model?: ModelDefinition): string {
    const url = model?.baseUrl || this.config.baseUrl;
    if (!url) throw new ModelError("NOT_CONFIGURED", `Provider ${this.config.id} has no base URL.`, { retryable: false });
    return url.replace(/\/+$/, "");
  }

  private reasoningEffortFor(model: ModelDefinition, request: GenerateRequest): string | undefined {
    if (this.noReasoningEffort.has(model.id)) return undefined;
    const configured = typeof model.options?.reasoningEffort === "string" ? model.options.reasoningEffort : undefined;
    if (request.reasoning) {
      if (model.locality === "local" || configured === "auto") {
        return model.capabilities.reasoning ? (request.reasoning === "off" ? "none" : request.reasoning) : undefined;
      }
      return undefined;
    }
    return configured && configured !== "auto" ? configured : undefined;
  }

  private body(model: ModelDefinition, request: GenerateRequest, stream: boolean, includeReasoningEffort = true) {
    const messages: Array<Record<string, unknown>> = [];
    if (request.system) messages.push({ role: "system", content: request.system });
    for (const message of request.messages) {
      messages.push({
        role: message.role === "model" ? "assistant" : "user",
        content: message.parts.map((part) => part.type === "text"
          ? { type: "text", text: part.text }
          : { type: "image_url", image_url: { url: `data:${part.mimeType};base64,${part.data}` } }),
      });
    }
    const body: Record<string, unknown> = { model: model.modelName, messages, stream };
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.maxOutputTokens) body.max_tokens = request.maxOutputTokens;
    const effort = includeReasoningEffort ? this.reasoningEffortFor(model, request) : undefined;
    if (effort) body.reasoning_effort = effort;
    if (request.responseSchema) {
      body.response_format = { type: "json_schema", json_schema: { name: "unknown_ai_output", schema: request.responseSchema, strict: false } };
    }
    if (request.tools?.length) {
      body.tools = request.tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } }));
      body.tool_choice = request.toolChoice === "required" ? "required" : request.toolChoice === "none" ? "none" : "auto";
    }
    if (stream && !model.options?.omitStreamOptions) body.stream_options = { include_usage: true };
    return body;
  }

  private async postChat(model: ModelDefinition, request: GenerateRequest, stream: boolean, context: ProviderContext): Promise<Response> {
    const endpoint = `${this.base(model)}/chat/completions`;
    const headers = this.headers();
    const payload = this.body(model, request, stream, true);
    try {
      return await postJson(endpoint, payload, headers, context, model.id);
    } catch (error) {
      if (payload.reasoning_effort !== undefined && error instanceof ModelError && error.code === "BAD_REQUEST" && /reasoning_effort/i.test(error.message)) {
        this.noReasoningEffort.add(model.id);
        return await postJson(endpoint, this.body(model, request, stream, false), headers, context, model.id);
      }
      throw error;
    }
  }

  async generate(model: ModelDefinition, request: GenerateRequest, context: ProviderContext): Promise<GenerateResponse> {
    const started = Date.now();
    const response = await this.postChat(model, request, false, context);
    const data = await response.json() as {
      choices?: Array<{ message?: { content?: string | null; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> }; finish_reason?: string }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const choice = data.choices?.[0];
    let text = choice?.message?.content || "";
    if (request.reasoning === "off" && !request.responseSchema) {
      text = text.replace(/^<think>[\s\S]*?<\/think>\s*/i, "");
    }
    const toolCalls = (choice?.message?.tool_calls || []).map((call) => {
      let args: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(call.function.arguments || "{}") as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("Expected JSON object");
        }
        args = parsed as Record<string, unknown>;
      } catch {
        throw new ModelError("MALFORMED_TOOL_ARGS", `Tool ${call.function.name} returned invalid JSON arguments.`, { modelId: model.id, retryable: true });
      }
      return { id: call.id, name: call.function.name, args };
    });
    let json: unknown;
    if (request.responseSchema) {
      try {
        json = parseModelJson(text);
      } catch {
        throw new ModelError("INVALID_RESPONSE", "Model returned malformed JSON.", { modelId: model.id, retryable: true });
      }
    }
    if (choice?.finish_reason === "content_filter") throw new ModelError("SAFETY", "The model declined the request.", { modelId: model.id, retryable: false });
    return {
      text,
      toolCalls,
      json,
      usage: { inputTokens: data.usage?.prompt_tokens || 0, outputTokens: data.usage?.completion_tokens || 0, reasoningTokens: 0 },
      finishReason: choice?.finish_reason || "stop",
      modelId: model.id,
      latencyMs: Date.now() - started,
    };
  }

  async *stream(model: ModelDefinition, request: GenerateRequest, context: ProviderContext): AsyncIterable<StreamChunk> {
    const response = await this.postChat(model, request, true, context);
    let usage: { inputTokens: number; outputTokens: number; reasoningTokens: number } | undefined;
    const stripThink = request.reasoning === "off" && !request.responseSchema;
    let phase: "opening" | "in_think" | "passthrough" = stripThink ? "opening" : "passthrough";
    let pending = "";

    const pushDelta = (delta: string): string => {
      if (phase === "passthrough") return delta;
      pending += delta;
      if (phase === "opening") {
        const matchClose = pending.match(/^(\s*<think\b[^>]*>)([\s\S]*)/i);
        if (matchClose) {
          phase = "in_think";
          pending = matchClose[2];
        } else if (/^\s*(?:<t(?:h(?:i(?:n(?:k(?:\b[^>]*)?)?)?)?)?)?$/i.test(pending)) {
          return "";
        } else {
          phase = "passthrough";
          const out = pending;
          pending = "";
          return out;
        }
      }
      if (phase === "in_think") {
        const endMatch = pending.match(/<\/think>\s*/i);
        if (!endMatch || endMatch.index === undefined) {
          // Retain only enough tail to detect a closing `</think>` split across chunks.
          if (pending.length > 64) pending = pending.slice(-64);
          return "";
        }
        const after = pending.slice(endMatch.index + endMatch[0].length);
        pending = "";
        phase = "passthrough";
        return after;
      }
      return "";
    };

    for await (const data of sseEvents(response)) {
      if (data === "[DONE]") break;
      let parsed: {
        choices?: Array<{ delta?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      try {
        parsed = JSON.parse(data);
      } catch {
        continue;
      }
      if (parsed.usage) {
        usage = {
          inputTokens: parsed.usage.prompt_tokens || 0,
          outputTokens: parsed.usage.completion_tokens || 0,
          reasoningTokens: 0,
        };
      }
      const delta = parsed.choices?.[0]?.delta?.content;
      if (delta) {
        const visible = pushDelta(delta);
        if (visible) yield { textDelta: visible, done: false };
      }
    }
    if (phase === "opening" && pending) {
      yield { textDelta: pending, done: false };
    }
    yield { textDelta: "", done: true, ...(usage ? { usage } : {}) };
  }

  async embed(model: ModelDefinition, texts: string[], context: ProviderContext): Promise<number[][]> {
    const response = await postJson(`${this.base(model)}/embeddings`, { model: model.modelName, input: texts }, this.headers(), context, model.id);
    const data = await response.json() as { data?: Array<{ embedding: number[] }> };
    return (data.data || []).map((item) => item.embedding);
  }

  async listModels(context: ProviderContext): Promise<string[]> {
    const data = await getJson<{ data?: Array<{ id: string }> }>(`${this.base()}/models`, this.headers(), context);
    return (data.data || []).map((item) => item.id);
  }
}
