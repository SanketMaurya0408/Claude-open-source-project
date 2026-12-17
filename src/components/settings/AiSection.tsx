import { useEffect, useState } from "react";
import { KeyRound, Loader2, Plus, RefreshCw } from "lucide-react";
import { api, type ModelCatalogue } from "../../lib/appApi";
import { ModelSelectorPanel } from "../ModelSelector";
import { Group, Note, Row } from "./SettingsUi";

const PROVIDER_KEY_URLS: Record<string, string> = {
  gemini: "https://aistudio.google.com/apikey",
  groq: "https://console.groq.com/keys",
  nvidia: "https://build.nvidia.com/settings/api-keys",
  huggingface: "https://huggingface.co/settings/tokens",
};

function GeminiKeyBox({ onSaved }: { onSaved?: () => void }) {
  const [configured, setConfigured] = useState(false);
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  // The backend reports only whether a key exists; it never returns the secret.
  useEffect(() => {
    void fetch("/api/config", { cache: "no-store" }).then((r) => r.json()).then((d) => setConfigured(Boolean(d.hasApiKey))).catch(() => setConfigured(false));
  }, []);

  const save = async () => {
    const apiKey = value.trim();
    if (!apiKey || saving) return;
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch("/api/config/apikey", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ apiKey }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "The API key could not be saved.");
      setConfigured(true);
      setValue("");
      setMessage({ ok: true, text: "Key verified and saved. Reconnect the voice link to use it." });
      onSaved?.();
    } catch (error) {
      setMessage({ ok: false, text: error instanceof Error ? error.message : "The API key could not be saved." });
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (saving || !configured) return;
    setSaving(true);
    setMessage(null);
    try {
      await api.removeProviderKey("gemini");
      setConfigured(false);
      setValue("");
      setMessage({ ok: true, text: "Gemini API key removed." });
      onSaved?.();
    } catch (error) {
      setMessage({ ok: false, text: error instanceof Error ? error.message : "Could not remove API key." });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-2 px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <KeyRound size={14} className="text-indigo-300" />
          <div>
            <div className="text-xs text-slate-100">Google Gemini API key</div>
            <div className="text-[11px] text-slate-500">Stored encrypted by the local Unknown AI backend. It is never shown again.</div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <a href={PROVIDER_KEY_URLS.gemini} target="_blank" rel="noreferrer" className="text-[10px] font-mono text-indigo-300 hover:text-indigo-200 underline">Get key</a>
          <span className={`rounded-full border px-2 py-0.5 text-[9px] font-mono uppercase ${configured ? "border-emerald-400/25 bg-emerald-400/10 text-emerald-300" : "border-amber-400/25 bg-amber-400/10 text-amber-300"}`}>
            {configured ? "Saved" : "Missing"}
          </span>
        </div>
      </div>
      <div className="flex gap-2">
        <input
          type="password"
          value={value}
          onChange={(e) => { setValue(e.target.value); setMessage(null); }}
          onKeyDown={(e) => e.key === "Enter" && void save()}
          autoComplete="off"
          spellCheck={false}
          aria-label="Gemini API key"
          placeholder={configured ? "Paste a new key to replace it" : "Paste your Gemini API key"}
          className="min-w-0 flex-1 rounded-lg border border-white/10 bg-black/30 px-3 py-2 font-mono text-xs text-white outline-none focus:border-indigo-400/50"
        />
        <button
          type="button"
          onClick={() => void save()}
          disabled={saving || !value.trim()}
          className="min-w-20 rounded-lg border border-indigo-400/25 bg-indigo-500/15 px-3 text-[10px] font-mono uppercase text-indigo-200 hover:bg-indigo-500/25 disabled:opacity-40 cursor-pointer"
        >
          {saving ? <Loader2 size={13} className="mx-auto animate-spin" /> : configured ? "Replace" : "Save"}
        </button>
        {configured && (
          <button
            type="button"
            onClick={() => void remove()}
            disabled={saving}
            className="rounded-lg border border-rose-400/25 bg-rose-500/10 px-2.5 text-[10px] font-mono uppercase text-rose-300 hover:bg-rose-500/20 disabled:opacity-40 cursor-pointer"
          >
            Remove
          </button>
        )}
      </div>
      {message && <p className={`text-[11px] ${message.ok ? "text-emerald-300" : "text-rose-300"}`}>{message.text}</p>}
    </div>
  );
}

function OtherProviderKeys({ catalogue, onChanged }: { catalogue: ModelCatalogue; onChanged: (fresh: ModelCatalogue) => void }) {
  const providers = catalogue.providers.filter((p) => p.enabled && p.locality !== "local" && p.id !== "gemini");
  const [values, setValues] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<Record<string, string>>({});
  if (!providers.length) return null;
  const save = async (id: string) => {
    const key = (values[id] || "").trim();
    if (!key) return;
    setStatus((s) => ({ ...s, [id]: "Testing & saving…" }));
    try {
      const res = await api.saveProviderKey(id, key);
      setValues((v) => ({ ...v, [id]: "" }));
      setStatus((s) => ({
        ...s,
        [id]: res.warning ? `Saved (${res.warning})` : res.verified ? "Saved & verified" : "Saved",
      }));
      void api.models().then(onChanged).catch(() => {});
    } catch (error) {
      setStatus((s) => ({ ...s, [id]: error instanceof Error ? error.message : "Failed" }));
    }
  };
  const remove = async (id: string) => {
    setStatus((s) => ({ ...s, [id]: "Removing…" }));
    try {
      await api.removeProviderKey(id);
      setStatus((s) => ({ ...s, [id]: "Key removed" }));
      void api.models().then(onChanged).catch(() => {});
    } catch (error) {
      setStatus((s) => ({ ...s, [id]: error instanceof Error ? error.message : "Failed" }));
    }
  };
  return (
    <Group title="Other providers" hint="Optional. Add a key only for providers you want Unknown AI to use. Hugging Face tokens require the 'Inference Providers' permission.">
      {providers.map((p) => (
        <div key={p.id} className="flex items-center gap-2 px-4 py-3">
          <div className="w-40 shrink-0">
            <div className="flex items-center gap-1.5 text-xs text-slate-100">
              <span className="truncate">{p.displayName}</span>
              {PROVIDER_KEY_URLS[p.id] && (
                <a href={PROVIDER_KEY_URLS[p.id]} target="_blank" rel="noreferrer" className="shrink-0 text-[10px] font-mono text-indigo-300 hover:text-indigo-200 underline">key</a>
              )}
            </div>
            <div className="truncate text-[10px] text-slate-400" title={status[p.id] || ""}>
              {status[p.id] || (p.configured ? "Key saved" : "No key")}
            </div>
          </div>
          <input
            type="password"
            value={values[p.id] || ""}
            onChange={(e) => setValues((v) => ({ ...v, [p.id]: e.target.value }))}
            onKeyDown={(e) => e.key === "Enter" && void save(p.id)}
            autoComplete="off"
            spellCheck={false}
            aria-label={`${p.displayName} API key`}
            placeholder={p.configured ? "Replace key" : "Paste key"}
            className="min-w-0 flex-1 rounded-lg border border-white/10 bg-black/30 px-3 py-1.5 font-mono text-xs text-white outline-none focus:border-indigo-400/50"
          />
          <button
            type="button"
            onClick={() => void save(p.id)}
            disabled={!(values[p.id] || "").trim()}
            className="rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-[10px] font-mono uppercase text-slate-200 hover:bg-white/10 disabled:opacity-40 cursor-pointer"
          >
            Save
          </button>
          {p.configured && (
            <button
              type="button"
              onClick={() => void remove(p.id)}
              className="rounded-lg border border-rose-400/25 bg-rose-500/10 px-2 py-1.5 text-[10px] font-mono uppercase text-rose-300 hover:bg-rose-500/20 cursor-pointer"
            >
              Remove
            </button>
          )}
        </div>
      ))}
    </Group>
  );
}

function LocalAndCustomModels({ catalogue, onChanged }: { catalogue: ModelCatalogue; onChanged: (fresh: ModelCatalogue) => void }) {
  const [localProbe, setLocalProbe] = useState<{ enabled: boolean; reachable: boolean; modelsCount: number; origin: string | null } | null>(null);
  const [scanning, setScanning] = useState(false);
  const [showAddForm, setShowAddForm] = useState(false);
  const [provider, setProvider] = useState(() => catalogue.providers.find((p) => p.enabled && p.locality === "local")?.id || catalogue.providers.find((p) => p.enabled)?.id || "local");
  const [modelName, setModelName] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [tier, setTier] = useState<"fast" | "balanced" | "deep">("balanced");
  const [vision, setVision] = useState(false);
  const [reasoning, setReasoning] = useState(false);
  const [adding, setAdding] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);

  const probeLocal = async () => {
    try {
      const cfg = await api.config();
      setLocalProbe(cfg.availableLocal || null);
    } catch {
      setLocalProbe(null);
    }
  };

  useEffect(() => {
    void probeLocal();
  }, []);

  const scanLocal = async () => {
    if (scanning) return;
    setScanning(true);
    setStatus(null);
    try {
      const [fresh, cfg] = await Promise.all([api.refreshModels(), api.config()]);
      onChanged(fresh);
      setLocalProbe(cfg.availableLocal || null);
      const localCount = fresh.models.filter((m) => m.locality === "local" && m.availability === "available").length;
      setStatus({
        ok: Boolean(cfg.availableLocal?.reachable),
        text: cfg.availableLocal?.reachable
          ? `Ollama online — ${localCount} available local chat model${localCount === 1 ? "" : "s"}.`
          : "Ollama server not reachable on localhost:11434.",
      });
    } catch (err) {
      setStatus({ ok: false, text: err instanceof Error ? err.message : "Could not scan local models." });
    } finally {
      setScanning(false);
    }
  };

  const submitCustom = async () => {
    const cleanName = modelName.trim();
    if (!cleanName || adding) return;
    setAdding(true);
    setStatus(null);
    try {
      const fresh = await api.addCustomModel({
        provider,
        modelName: cleanName,
        displayName: displayName.trim() || undefined,
        tier,
        capabilities: { vision, reasoning, tools: true, structuredOutput: true, streaming: true },
      });
      onChanged(fresh);
      setModelName("");
      setDisplayName("");
      setShowAddForm(false);
      setStatus({ ok: true, text: `Added ${cleanName} to ${provider}.` });
    } catch (err) {
      setStatus({ ok: false, text: err instanceof Error ? err.message : "Could not add custom model." });
    } finally {
      setAdding(false);
    }
  };

  const enabledProviders = catalogue.providers.filter((p) => p.enabled);

  return (
    <Group title="Local Ollama & custom models" hint="Offline models stay 100% on your PC. Pull any model in Ollama then scan, or register a custom model ID below.">
      <Row
        label="Local Ollama server"
        description={
          localProbe
            ? localProbe.reachable
              ? `Online at ${localProbe.origin || "127.0.0.1:11434"} · ${localProbe.modelsCount} model${localProbe.modelsCount === 1 ? "" : "s"} installed`
              : localProbe.enabled
                ? `Not detected at ${localProbe.origin || "127.0.0.1:11434"} — start Ollama for offline chat & voice`
                : "Local provider is disabled in models.json"
            : "Checking local Ollama…"
        }
      >
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void scanLocal()}
            disabled={scanning}
            className="flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-[10px] font-mono uppercase text-slate-200 hover:bg-white/10 disabled:opacity-40 cursor-pointer"
          >
            <RefreshCw size={11} className={scanning ? "animate-spin" : ""} /> Scan
          </button>
          <button
            type="button"
            onClick={() => setShowAddForm((v) => !v)}
            className="flex items-center gap-1 rounded-lg border border-cyan-400/25 bg-cyan-500/15 px-2.5 py-1.5 text-[10px] font-mono uppercase text-cyan-200 hover:bg-cyan-500/25 cursor-pointer"
          >
            <Plus size={11} /> Add model
          </button>
        </div>
      </Row>
      {showAddForm && (
        <div className="space-y-3 px-4 py-3 bg-black/25">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[10px] font-mono uppercase text-slate-400">Model ID on wire</label>
              <input
                type="text"
                value={modelName}
                onChange={(e) => setModelName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && void submitCustom()}
                placeholder="e.g. qwen3:8b or llama3.2:latest"
                className="w-full rounded-lg border border-white/10 bg-black/40 px-2.5 py-1.5 font-mono text-xs text-white outline-none focus:border-cyan-400/50"
              />
            </div>
            <div>
              <label className="mb-1 block text-[10px] font-mono uppercase text-slate-400">Display name (optional)</label>
              <input
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && void submitCustom()}
                placeholder="e.g. Local Qwen 3 8B"
                className="w-full rounded-lg border border-white/10 bg-black/40 px-2.5 py-1.5 text-xs text-white outline-none focus:border-cyan-400/50"
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-300">
            <select
              aria-label="Custom model provider"
              value={provider}
              onChange={(e) => setProvider(e.target.value)}
              className="rounded-lg border border-white/10 bg-black/40 px-2 py-1 text-xs text-white outline-none cursor-pointer"
            >
              {enabledProviders.map((p) => (
                <option key={p.id} value={p.id}>{p.displayName}</option>
              ))}
            </select>
            <select
              aria-label="Custom model tier"
              value={tier}
              onChange={(e) => setTier(e.target.value as "fast" | "balanced" | "deep")}
              className="rounded-lg border border-white/10 bg-black/40 px-2 py-1 text-xs text-white outline-none cursor-pointer"
            >
              <option value="fast">Fast</option>
              <option value="balanced">Balanced</option>
              <option value="deep">Deep</option>
            </select>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={vision} onChange={(e) => setVision(e.target.checked)} className="accent-cyan-500" />
              Vision
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={reasoning} onChange={(e) => setReasoning(e.target.checked)} className="accent-cyan-500" />
              Reasoning
            </label>
            <button
              type="button"
              onClick={() => void submitCustom()}
              disabled={adding || !modelName.trim()}
              className="ml-auto rounded-lg border border-cyan-400/30 bg-cyan-500/20 px-3 py-1 text-[10px] font-mono uppercase text-cyan-100 hover:bg-cyan-500/30 disabled:opacity-40 cursor-pointer"
            >
              {adding ? "Saving…" : "Save model"}
            </button>
          </div>
        </div>
      )}
      {status && (
        <div className={`px-4 py-2 text-[11px] ${status.ok ? "text-emerald-300" : "text-amber-300"}`}>
          {status.text}
        </div>
      )}
    </Group>
  );
}

export function AiSection() {
  const [catalogue, setCatalogue] = useState<ModelCatalogue | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = () => {
    void api.models().then(setCatalogue).catch((e) => setError(e instanceof Error ? e.message : "Could not load models."));
  };
  useEffect(() => {
    reload();
  }, []);
  return (
    <div className="space-y-5">
      <Group title="Keys"><GeminiKeyBox onSaved={reload} /></Group>
      <section className="space-y-2">
        <h4 className="text-[10px] font-mono uppercase tracking-widest text-slate-400">Which model does what</h4>
        <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
          {catalogue ? <ModelSelectorPanel catalogue={catalogue} onChanged={setCatalogue} /> : error ? <p className="text-[11px] text-rose-300">{error}</p> : <Loader2 size={16} className="animate-spin text-slate-400" />}
        </div>
      </section>
      {catalogue && <LocalAndCustomModels catalogue={catalogue} onChanged={setCatalogue} />}
      {catalogue && <OtherProviderKeys catalogue={catalogue} onChanged={setCatalogue} />}
      <Note tone="warn">Free Gemini keys have small daily limits (for example about 20 requests a day on some models). &quot;Auto&quot; spreads work across configured models and falls back to local models when offline.</Note>
    </div>
  );
}
