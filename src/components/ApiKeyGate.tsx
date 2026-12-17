/**
 * ApiKeyGate — first-run onboarding.
 *
 * Checks GET /api/config for any configured brain provider (Google Gemini,
 * Groq, NVIDIA NIM, Hugging Face, OpenAI/Anthropic-compatible, or reachable
 * local Ollama). When none are ready, presents a clean setup card supporting
 * any enabled cloud provider or local-first startup without trapping the user
 * out of Settings.
 */

import { useCallback, useEffect, useState, type ReactNode, type FormEvent } from "react";
import { KeyRound, Loader2, ExternalLink, ShieldCheck, Cpu, RefreshCw } from "lucide-react";

type Phase = "checking" | "needsKey" | "ready";

interface SelectableProvider {
  id: string;
  displayName: string;
  configured: boolean;
  keyUrl: string | null;
  placeholder: string;
}

interface LocalOllamaStatus {
  enabled: boolean;
  reachable: boolean;
  modelsCount: number;
  origin: string | null;
}

type ApiResponse = {
  hasApiKey?: boolean;
  hasAnyBrain?: boolean;
  ready?: boolean;
  configured?: boolean;
  verified?: boolean | null;
  warning?: string | null;
  ok?: boolean;
  error?: string;
  availableLocal?: LocalOllamaStatus;
  selectableProviders?: SelectableProvider[];
};

const FALLBACK_PROVIDERS: SelectableProvider[] = [
  {
    id: "gemini",
    displayName: "Google Gemini",
    configured: false,
    keyUrl: "https://aistudio.google.com/app/apikey",
    placeholder: "AIza…",
  },
];

const SESSION_BYPASS_KEY = "unknown-ai.onboardingBypass";

async function readJsonResponse(res: Response): Promise<ApiResponse> {
  const contentType = res.headers.get("content-type") ?? "";
  const body = await res.text();
  if (!contentType.includes("application/json") || !body.trim()) {
    throw new Error(
      "Unknown AI backend is not running. Start the main app with npm run dev and open http://localhost:3000.",
    );
  }
  try {
    return JSON.parse(body) as ApiResponse;
  } catch {
    throw new Error("Unknown AI backend returned an invalid response. Restart the main app and try again.");
  }
}

export function ApiKeyGate({ children }: { children: ReactNode }) {
  const [phase, setPhase] = useState<Phase>("checking");
  const [providers, setProviders] = useState<SelectableProvider[]>(FALLBACK_PROVIDERS);
  const [selectedProviderId, setSelectedProviderId] = useState<string>("gemini");
  const [localStatus, setLocalStatus] = useState<LocalOllamaStatus | null>(null);
  const [value, setValue] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const checkConfig = useCallback(async (isCancelled?: () => boolean) => {
    try {
      const res = await fetch("/api/config", { cache: "no-store" });
      const data = await readJsonResponse(res);
      if (isCancelled?.()) return;
      if (Array.isArray(data.selectableProviders) && data.selectableProviders.length > 0) {
        setProviders(data.selectableProviders);
        setSelectedProviderId((prev) =>
          data.selectableProviders!.some((p) => p.id === prev)
            ? prev
            : data.selectableProviders![0].id,
        );
      }
      if (data.availableLocal) {
        setLocalStatus(data.availableLocal);
      }
      const isReady = Boolean(data.ready ?? data.hasAnyBrain ?? data.hasApiKey);
      const bypassed = typeof sessionStorage !== "undefined" && sessionStorage.getItem(SESSION_BYPASS_KEY) === "1";
      setPhase(isReady || bypassed ? "ready" : "needsKey");
    } catch {
      if (!isCancelled?.()) setPhase("needsKey");
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void checkConfig(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [checkConfig]);

  const activeProvider =
    providers.find((p) => p.id === selectedProviderId) ?? providers[0] ?? FALLBACK_PROVIDERS[0];

  async function submit(e: FormEvent) {
    e.preventDefault();
    const key = value.trim();
    if (!key || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      if (activeProvider.id === "gemini") {
        const res = await fetch("/api/config/apikey", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ apiKey: key }),
        });
        const data = await readJsonResponse(res);
        if (!res.ok) throw new Error(data.error || "Could not save the key.");
      } else {
        const res = await fetch(`/api/providers/${encodeURIComponent(activeProvider.id)}/key`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ apiKey: key }),
        });
        const data = await readJsonResponse(res);
        if (!res.ok) throw new Error(data.error || "Could not save the key.");
        if (data.verified === false && data.warning) {
          throw new Error(data.warning);
        }
      }
      if (typeof sessionStorage !== "undefined") {
        sessionStorage.removeItem(SESSION_BYPASS_KEY);
      }
      setValue("");
      setPhase("ready");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setSubmitting(false);
    }
  }

  async function recheckLocalOllama() {
    if (rechecking) return;
    setRechecking(true);
    setError(null);
    await checkConfig();
    setRechecking(false);
  }

  function enterSettingsBypass() {
    try {
      sessionStorage.setItem(SESSION_BYPASS_KEY, "1");
    } catch {
      /* ignore */
    }
    setPhase("ready");
  }

  if (phase === "ready") return <>{children}</>;

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[#050509] text-white">
      <div className="pointer-events-none absolute -left-40 -top-40 h-[420px] w-[420px] rounded-full bg-indigo-700/20 blur-[130px]" />
      <div className="pointer-events-none absolute -bottom-40 -right-40 h-[480px] w-[480px] rounded-full bg-cyan-700/15 blur-[150px]" />

      {phase === "checking" ? (
        <div className="flex flex-col items-center gap-4 text-white/60">
          <Loader2 className="h-7 w-7 animate-spin" />
          <span className="text-sm tracking-wide">Starting Unknown AI…</span>
        </div>
      ) : (
        <form
          onSubmit={submit}
          className="relative z-10 w-[min(92vw,490px)] rounded-3xl border border-white/10 bg-white/[0.04] p-8 shadow-[0_30px_80px_rgba(0,0,0,0.6)] backdrop-blur-2xl"
        >
          <div className="mb-6 flex flex-col items-center text-center">
            <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-500/30 to-cyan-500/20 ring-1 ring-white/10">
              <KeyRound className="h-6 w-6 text-indigo-200" />
            </div>
            <h1 className="text-xl font-semibold tracking-tight">Welcome to Unknown AI</h1>
            <p className="mt-2 text-sm leading-relaxed text-white/55">
              Connect a Gemini, Groq, NVIDIA NIM, or Hugging Face key, or start local Ollama — keys stay encrypted on this PC.
            </p>
          </div>

          {providers.length > 1 && (
            <div className="mb-4 flex flex-wrap gap-1.5" role="tablist" aria-label="Model provider">
              {providers.map((provider) => {
                const selected = provider.id === activeProvider.id;
                return (
                  <button
                    key={provider.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => {
                      setSelectedProviderId(provider.id);
                      setError(null);
                    }}
                    className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition cursor-pointer ${
                      selected
                        ? "border-cyan-400/50 bg-cyan-500/20 text-cyan-200"
                        : "border-white/10 bg-black/30 text-white/60 hover:text-white"
                    }`}
                  >
                    {provider.displayName}
                  </button>
                );
              })}
            </div>
          )}

          <label className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-white/40">
            {activeProvider.displayName} API key
          </label>
          <input
            type="password"
            autoFocus
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={activeProvider.placeholder}
            spellCheck={false}
            className="w-full rounded-xl border border-white/10 bg-black/40 px-4 py-3 text-sm text-white outline-none transition focus:border-indigo-400/60 focus:ring-2 focus:ring-indigo-500/20"
          />

          {error && (
            <p className="mt-3 rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-300 ring-1 ring-red-500/20">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={submitting || !value.trim()}
            className="mt-5 flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-indigo-500 to-cyan-500 px-4 py-3 text-sm font-semibold text-white transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
          >
            {submitting ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" /> Verifying…
              </>
            ) : (
              <>Continue</>
            )}
          </button>

          <div className="mt-4 rounded-xl border border-white/10 bg-black/30 px-3.5 py-2.5 text-xs text-white/60 flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 truncate">
              <Cpu className="h-3.5 w-3.5 text-amber-300 shrink-0" />
              {localStatus?.enabled
                ? localStatus.reachable
                  ? localStatus.modelsCount > 0
                    ? `Local Ollama ready (${localStatus.modelsCount} models)`
                    : "Ollama running (pull a model e.g. qwen3.5:4b)"
                  : "Using Local Ollama? Start it, then refresh"
                : "Local Ollama not enabled in models config"}
            </span>
            <div className="flex items-center gap-2 shrink-0">
              {localStatus?.enabled && (
                <button
                  type="button"
                  onClick={() => void recheckLocalOllama()}
                  disabled={rechecking}
                  className="inline-flex items-center gap-1 text-amber-300 hover:text-amber-200 cursor-pointer"
                >
                  <RefreshCw className={`h-3 w-3 ${rechecking ? "animate-spin" : ""}`} />
                  Check
                </button>
              )}
              <button
                type="button"
                onClick={enterSettingsBypass}
                className="text-white/55 hover:text-white underline cursor-pointer"
              >
                Open Settings
              </button>
            </div>
          </div>

          <div className="mt-4 flex items-center justify-between text-xs text-white/40">
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck className="h-3.5 w-3.5" /> Stored locally only
            </span>
            {activeProvider.keyUrl && (
              <a
                href={activeProvider.keyUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-indigo-300 transition hover:text-indigo-200"
              >
                Get a free key <ExternalLink className="h-3.5 w-3.5" />
              </a>
            )}
          </div>
        </form>
      )}
    </div>
  );
}
