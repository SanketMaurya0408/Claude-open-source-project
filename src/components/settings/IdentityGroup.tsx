import { useEffect, useState } from "react";
import { Check, Plus, RotateCcw, Sparkles, X } from "lucide-react";
import {
  DEFAULT_ASSISTANT_NAME,
  PRESET_ASSISTANT_NAMES,
  deduplicateNames,
  defaultWakePhraseForName,
  parseMultipleAssistantNames,
  sanitizeAssistantName,
} from "../../../shared/assistantIdentity";
import type { AppSettings, AppSettingsPatch } from "../../lib/appApi";
import type { UnknownAiSettings } from "../../lib/settingsStore";
import { Group, Row, ToggleRow } from "./SettingsUi";

interface IdentityGroupProps {
  app: AppSettings;
  patch: (p: AppSettingsPatch) => void;
  onLocalChange: (patch: Partial<UnknownAiSettings>) => void;
}

export function IdentityGroup({ app, patch, onLocalChange }: IdentityGroupProps) {
  const identity = app.identity || {
    assistantName: DEFAULT_ASSISTANT_NAME,
    savedNames: [...PRESET_ASSISTANT_NAMES],
    nameHistory: [],
    syncWakePhraseWithName: true,
  };

  const [nameDraft, setNameDraft] = useState(identity.assistantName);
  const [multiDraft, setMultiDraft] = useState("");
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    setNameDraft(identity.assistantName);
  }, [identity.assistantName]);

  const activateName = (rawName: string, extraNames: string[] = []) => {
    const clean = sanitizeAssistantName(rawName, "");
    if (!clean) {
      setNameDraft(identity.assistantName);
      setFeedback("Enter at least one letter or number for the model name.");
      return;
    }

    const nextSaved = deduplicateNames([...identity.savedNames, clean, ...extraNames]);
    patch({
      identity: {
        assistantName: clean,
        savedNames: nextSaved,
      },
    });
    if (identity.syncWakePhraseWithName) {
      onLocalChange({ wakePhrase: defaultWakePhraseForName(clean) });
    }
    setNameDraft(clean);
    setFeedback(`Active name updated to "${clean}".`);
  };

  const applyDraftName = () => {
    const trimmed = nameDraft.trim();
    if (!trimmed) {
      setNameDraft(identity.assistantName);
      return;
    }
    // Support entering either a single custom name or comma-separated multiple names directly.
    const parsed = parseMultipleAssistantNames(trimmed);
    if (parsed.length === 0) {
      setNameDraft(identity.assistantName);
      setFeedback("Enter a valid name (letters or numbers required).");
      return;
    }
    const existingSet = new Set(identity.savedNames.map((n) => n.toLowerCase()));
    const firstNew = parsed.find((n) => !existingSet.has(n.toLowerCase())) || parsed[0];
    activateName(firstNew, parsed);
  };

  const resetToDefaultName = () => {
    activateName(DEFAULT_ASSISTANT_NAME);
  };

  const addMultipleNames = () => {
    const parsed = parseMultipleAssistantNames(multiDraft);
    if (parsed.length === 0) return;
    const nextSaved = deduplicateNames([...identity.savedNames, ...parsed]);
    patch({
      identity: {
        savedNames: nextSaved,
      },
    });
    setMultiDraft("");
    setFeedback(`Added ${parsed.join(", ")} to quick-switch names.`);
  };

  const removeSavedName = (nameToRemove: string) => {
    const remaining = identity.savedNames.filter(
      (n) => n.toLowerCase() !== nameToRemove.toLowerCase(),
    );
    const removingActive = nameToRemove.toLowerCase() === identity.assistantName.toLowerCase();
    const fallbackActive = remaining[0] || DEFAULT_ASSISTANT_NAME;
    const nextSaved = remaining.length > 0 ? remaining : [DEFAULT_ASSISTANT_NAME];

    if (removingActive) {
      patch({
        identity: {
          assistantName: fallbackActive,
          savedNames: nextSaved,
        },
      });
      if (identity.syncWakePhraseWithName) {
        onLocalChange({ wakePhrase: defaultWakePhraseForName(fallbackActive) });
      }
      setNameDraft(fallbackActive);
      setFeedback(`Removed "${nameToRemove}" and switched active name to "${fallbackActive}".`);
    } else {
      patch({
        identity: {
          savedNames: nextSaved,
        },
      });
      setFeedback(`Removed "${nameToRemove}" from saved names.`);
    }
  };

  const restorePresetNames = () => {
    const nextSaved = deduplicateNames([...PRESET_ASSISTANT_NAMES, ...identity.savedNames]);
    patch({
      identity: {
        savedNames: nextSaved,
      },
    });
    setFeedback("Restored default names (Unknown AI, Friday, Jarvis, Edith).");
  };

  const missingPreset = PRESET_ASSISTANT_NAMES.some(
    (preset) => !identity.savedNames.some((n) => n.toLowerCase() === preset.toLowerCase()),
  );
  const draftChanged = nameDraft.trim().toLowerCase() !== identity.assistantName.toLowerCase();

  return (
    <Group
      title="Model & assistant identity"
      hint="Rename your model anytime (Unknown AI, Friday, Jarvis, Edith, or custom names). Your assistant learns its new name immediately across voice, chat, and memory."
    >
      <div className="space-y-2.5 px-4 py-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-xs text-slate-100">
              <Sparkles size={13} className="text-cyan-300" />
              <span>Active model name</span>
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500">
              Type a name or comma-separated names, then press Save or Enter.
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              aria-label="Active model name"
              value={nameDraft}
              onChange={(e) => {
                setNameDraft(e.target.value);
                setFeedback(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  applyDraftName();
                }
              }}
              placeholder="Unknown AI, Friday, Jarvis, Edith"
              maxLength={80}
              className="w-44 rounded-lg border border-white/10 bg-black/40 px-2.5 py-1.5 text-xs text-white outline-none focus:border-cyan-400/50"
            />
            <button
              type="button"
              onClick={applyDraftName}
              disabled={!nameDraft.trim() || !draftChanged}
              className="rounded-lg border border-cyan-400/30 bg-cyan-500/15 px-2.5 py-1.5 text-[11px] font-medium text-cyan-200 hover:bg-cyan-500/25 disabled:opacity-40 cursor-pointer"
            >
              Save
            </button>
            {identity.assistantName.toLowerCase() !== DEFAULT_ASSISTANT_NAME.toLowerCase() && (
              <button
                type="button"
                onClick={resetToDefaultName}
                title={`Reset name to ${DEFAULT_ASSISTANT_NAME}`}
                aria-label={`Reset name to ${DEFAULT_ASSISTANT_NAME}`}
                className="rounded-lg border border-white/10 bg-white/5 p-1.5 text-slate-300 hover:bg-white/10 hover:text-white cursor-pointer"
              >
                <RotateCcw size={12} />
              </button>
            )}
          </div>
        </div>

        <div className="space-y-1.5 pt-1">
          <div className="flex items-center justify-between text-[10px] font-mono uppercase tracking-wider text-slate-400">
            <span>Quick-switch names (click to activate, &times; to remove)</span>
            {missingPreset && (
              <button
                type="button"
                onClick={restorePresetNames}
                className="text-cyan-300 hover:text-cyan-200 underline cursor-pointer"
              >
                Restore presets
              </button>
            )}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {identity.savedNames.map((name) => {
              const isActive = name.toLowerCase() === identity.assistantName.toLowerCase();
              return (
                <div
                  key={name.toLowerCase()}
                  className={`inline-flex items-center rounded-full border text-[11px] transition ${
                    isActive
                      ? "border-cyan-400/50 bg-cyan-500/20 text-cyan-100"
                      : "border-white/10 bg-white/[0.04] text-slate-300 hover:bg-white/[0.08]"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => activateName(name)}
                    aria-pressed={isActive}
                    className="inline-flex items-center gap-1.5 pl-2.5 pr-1.5 py-1 cursor-pointer"
                  >
                    {isActive && <Check size={11} className="text-cyan-300" />}
                    <span>{name}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => removeSavedName(name)}
                    aria-label={`Remove name ${name}`}
                    title={`Remove ${name}`}
                    className="pr-2 pl-0.5 py-1 text-slate-400 hover:text-rose-300 cursor-pointer"
                  >
                    <X size={11} />
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        <div className="flex flex-col gap-2 pt-1 sm:flex-row sm:items-center sm:justify-between">
          <input
            type="text"
            aria-label="Add multiple assistant names"
            value={multiDraft}
            onChange={(e) => {
              setMultiDraft(e.target.value);
              setFeedback(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addMultipleNames();
              }
            }}
            placeholder="Add multiple names (e.g. Jarvis, Friday, Edith)"
            className="min-w-0 flex-1 rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-[11px] text-white outline-none focus:border-cyan-400/50"
          />
          <button
            type="button"
            onClick={addMultipleNames}
            disabled={!multiDraft.trim()}
            className="inline-flex items-center justify-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-[11px] text-slate-200 hover:bg-white/10 disabled:opacity-40 cursor-pointer"
          >
            <Plus size={12} />
            <span>Add names</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
          <span>
            {feedback || (
              <>
                Model knows itself as <b className="text-cyan-200">{identity.assistantName}</b>
                {identity.nameHistory.length > 0 && (
                  <span className="text-slate-500"> (previously: {identity.nameHistory.slice(0, 3).join(", ")})</span>
                )}
              </>
            )}
          </span>
        </div>
      </div>

      <ToggleRow
        label="Auto-update wake word with name"
        description={`Automatically sets your wake phrase to "${defaultWakePhraseForName(identity.assistantName)}" when changing model names.`}
        checked={identity.syncWakePhraseWithName}
        onChange={(v) => {
          patch({ identity: { syncWakePhraseWithName: v } });
          if (v) {
            onLocalChange({ wakePhrase: defaultWakePhraseForName(identity.assistantName) });
          }
        }}
      />
    </Group>
  );
}
