/**
 * Onboarding & brain readiness helpers.
 *
 * Determines whether Unknown AI has at least one usable model brain configured
 * (Google Gemini, any enabled cloud provider such as Groq / NVIDIA NIM /
 * Hugging Face / OpenAI / Anthropic, or a reachable local Ollama instance)
 * without ever exposing secret values to the renderer.
 */
import type { ModelRegistry } from "../models/registry";

export interface ProviderPortalInfo {
  keyUrl: string;
  placeholder: string;
}

const PROVIDER_PORTALS: Record<string, ProviderPortalInfo> = {
  gemini: {
    keyUrl: "https://aistudio.google.com/app/apikey",
    placeholder: "AIza…",
  },
  groq: {
    keyUrl: "https://console.groq.com/keys",
    placeholder: "gsk_…",
  },
  nvidia: {
    keyUrl: "https://build.nvidia.com/settings/api-keys",
    placeholder: "nvapi-…",
  },
  huggingface: {
    keyUrl: "https://huggingface.co/settings/tokens",
    placeholder: "hf_…",
  },
  openai: {
    keyUrl: "https://platform.openai.com/api-keys",
    placeholder: "sk-…",
  },
  anthropic: {
    keyUrl: "https://console.anthropic.com/settings/keys",
    placeholder: "sk-ant-…",
  },
};

export interface LocalOllamaProbe {
  enabled: boolean;
  reachable: boolean;
  modelsCount: number;
  origin: string | null;
}

export interface OnboardingConfig {
  /** Strictly whether a Google Gemini API key is configured (used by Settings UI + Live Voice). */
  hasApiKey: boolean;
  /** True when Gemini OR any other enabled cloud/local provider is ready to answer requests. */
  hasAnyBrain: boolean;
  /** Onboarding gate readiness flag (currently identical to hasAnyBrain). */
  ready: boolean;
  /** IDs of currently configured/ready providers (never contains keys or secrets). */
  configuredProviders: string[];
  availableLocal: LocalOllamaProbe;
  selectableProviders: Array<{
    id: string;
    displayName: string;
    configured: boolean;
    keyUrl: string | null;
    placeholder: string;
  }>;
}

function loopbackOriginFor(baseUrl?: string): string | null {
  if (!baseUrl) return null;
  try {
    const parsed = new URL(baseUrl);
    if (!["127.0.0.1", "localhost"].includes(parsed.hostname)) return null;
    return baseUrl.replace(/\/v1\/?$/i, "").replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export async function probeLocalOllama(
  baseUrl?: string,
  timeoutMs = 600,
  fetchImpl: typeof fetch = fetch,
): Promise<LocalOllamaProbe> {
  const origin = loopbackOriginFor(baseUrl);
  if (!origin) {
    return { enabled: Boolean(baseUrl), reachable: false, modelsCount: 0, origin: null };
  }
  try {
    const res = await fetchImpl(`${origin}/api/tags`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return { enabled: true, reachable: false, modelsCount: 0, origin };
    }
    const body = (await res.json().catch(() => null)) as { models?: unknown[] } | null;
    const modelsCount = Array.isArray(body?.models) ? body.models.length : 0;
    return { enabled: true, reachable: true, modelsCount, origin };
  } catch {
    return { enabled: true, reachable: false, modelsCount: 0, origin };
  }
}

export async function buildOnboardingConfig(options: {
  registry: Pick<ModelRegistry, "publicCatalogue" | "getProviderConfig">;
  hasGeminiKey: boolean;
  probeLocal?: (baseUrl?: string) => Promise<LocalOllamaProbe>;
}): Promise<OnboardingConfig> {
  const catalogue = options.registry.publicCatalogue();
  const configuredCloud = catalogue.providers.filter(
    (p) => p.enabled && p.locality !== "local" && p.configured,
  );

  const localProvider = catalogue.providers.find((p) => p.enabled && p.locality === "local");
  const localConfig = localProvider ? options.registry.getProviderConfig(localProvider.id) : undefined;
  const probe = localProvider
    ? await (options.probeLocal
      ? options.probeLocal(localConfig?.baseUrl)
      : probeLocalOllama(localConfig?.baseUrl))
    : { enabled: false, reachable: false, modelsCount: 0, origin: null };

  const localReady = Boolean(localProvider && probe.reachable && probe.modelsCount > 0);
  const configuredProviders = [
    ...new Set([
      ...(options.hasGeminiKey ? ["gemini"] : []),
      ...configuredCloud.map((p) => p.id),
      ...(localReady && localProvider ? [localProvider.id] : []),
    ]),
  ];

  const selectableProviders = catalogue.providers
    .filter((p) => {
      if (!p.enabled || p.locality === "local") return false;
      const cfg = options.registry.getProviderConfig(p.id);
      return Boolean(cfg?.secretName);
    })
    .map((p) => {
      const portal = PROVIDER_PORTALS[p.id];
      return {
        id: p.id,
        displayName: p.displayName,
        configured: p.configured,
        keyUrl: portal?.keyUrl ?? null,
        placeholder: portal?.placeholder ?? "Paste API key…",
      };
    });

  const hasAnyBrain = Boolean(options.hasGeminiKey || configuredCloud.length > 0 || localReady);

  return {
    hasApiKey: options.hasGeminiKey,
    hasAnyBrain,
    ready: hasAnyBrain,
    configuredProviders,
    availableLocal: probe,
    selectableProviders,
  };
}
