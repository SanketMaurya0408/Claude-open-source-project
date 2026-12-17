/**
 * First-run non-secret provider preset for packaged & Electron launches.
 *
 * Ensures clean Windows installations without a workspace `.unknown-ai-data` folder
 * still expose Local (Ollama), Groq, NVIDIA NIM, and Hugging Face alongside
 * Google Gemini. Never overwrites existing user `models.json` / `selection.json`.
 */
import fs from "node:fs";
import path from "node:path";

export const COMMUNITY_MODELS_PRESET = {
  providers: [
    {
      id: "local",
      displayName: "Local (Ollama)",
      enabled: true,
      baseUrl: "http://127.0.0.1:11434/v1",
      locality: "local",
    },
    {
      id: "groq",
      displayName: "Groq (Ultra-Fast)",
      enabled: true,
      baseUrl: "https://api.groq.com/openai/v1",
      secretName: "provider:groq",
      locality: "cloud",
    },
    {
      id: "nvidia",
      displayName: "NVIDIA NIM (Nemotron)",
      enabled: true,
      baseUrl: "https://integrate.api.nvidia.com/v1",
      secretName: "provider:nvidia",
      locality: "cloud",
    },
    {
      id: "huggingface",
      displayName: "Hugging Face",
      enabled: true,
      baseUrl: "https://router.huggingface.co/v1",
      secretName: "provider:huggingface",
      locality: "cloud",
    },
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
      accent: "#fbbf24",
      icon: "cpu",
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
      description: "Offline multimodal reasoning and chat via local Ollama.",
      options: { reasoningEffort: "auto" },
      enabled: true,
    },
    {
      id: "groq-llama-70b",
      displayName: "GPT-OSS 120B (Groq)",
      provider: "groq",
      modelName: "openai/gpt-oss-120b",
      apiType: "openai-compatible",
      locality: "cloud",
      tier: "deep",
      accent: "#f55036",
      icon: "zap",
      capabilities: {
        vision: false,
        tools: true,
        structuredOutput: true,
        reasoning: true,
        streaming: true,
        liveAudio: false,
        embedding: false,
      },
      contextLength: 131072,
      recommendedTasks: ["planning", "coding", "conversation"],
      description: "High-reasoning flagship open model via Groq LPU.",
      enabled: true,
    },
    {
      id: "groq-llama-8b",
      displayName: "GPT-OSS 20B Instant (Groq)",
      provider: "groq",
      modelName: "openai/gpt-oss-20b",
      apiType: "openai-compatible",
      locality: "cloud",
      tier: "fast",
      accent: "#f55036",
      icon: "zap",
      capabilities: {
        vision: false,
        tools: true,
        structuredOutput: true,
        reasoning: false,
        streaming: true,
        liveAudio: false,
        embedding: false,
      },
      contextLength: 131072,
      recommendedTasks: ["conversation", "classification", "summarization"],
      description: "Ultra-fast sub-second inference on Groq LPU.",
      enabled: true,
    },
    {
      id: "nvidia-nemotron-fast",
      displayName: "Nemotron 3.5 Lightning (NVIDIA)",
      provider: "nvidia",
      modelName: "nvidia/nemotron-3.5-lightning-30b-a3b",
      apiType: "openai-compatible",
      locality: "cloud",
      tier: "fast",
      accent: "#76b900",
      icon: "zap",
      capabilities: {
        vision: false,
        tools: true,
        structuredOutput: true,
        reasoning: false,
        streaming: true,
        liveAudio: false,
        embedding: false,
      },
      contextLength: 131072,
      recommendedTasks: ["conversation", "classification", "summarization"],
      description: "Low-latency MoE text model on NVIDIA NIM.",
      enabled: true,
    },
    {
      id: "hf-llama-70b",
      displayName: "Llama 3.3 70B (Hugging Face)",
      provider: "huggingface",
      modelName: "meta-llama/Llama-3.3-70B-Instruct",
      apiType: "openai-compatible",
      locality: "cloud",
      tier: "balanced",
      accent: "#ffd21e",
      icon: "sparkles",
      capabilities: {
        vision: false,
        tools: true,
        structuredOutput: true,
        reasoning: false,
        streaming: true,
        liveAudio: false,
        embedding: false,
      },
      contextLength: 131072,
      recommendedTasks: ["conversation", "planning"],
      description: "Open weights via Hugging Face Router (requires Inference Providers token scope).",
      enabled: true,
    },
  ],
};

export function seedElectronMultiProviderPresetIfMissing(dataDir: string): boolean {
  const modelsDir = path.join(dataDir, "models");
  const modelsFile = path.join(modelsDir, "models.json");
  if (fs.existsSync(modelsFile)) return false;

  fs.mkdirSync(modelsDir, { recursive: true });
  fs.writeFileSync(modelsFile, JSON.stringify(COMMUNITY_MODELS_PRESET, null, 2), "utf-8");

  const selectionFile = path.join(modelsDir, "selection.json");
  if (!fs.existsSync(selectionFile)) {
    fs.writeFileSync(
      selectionFile,
      JSON.stringify({ brain: "auto", fallbackAllowed: true, offlineLocalFallback: true, mode: "balanced" }, null, 2),
      "utf-8",
    );
  }
  return true;
}
