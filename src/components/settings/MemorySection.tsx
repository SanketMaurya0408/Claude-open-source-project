/**
 * Mr. Friday AI Assistant — Settings: Memory & Intelligence Management (V1.7)
 * 
 * Provides:
 * - View saved structured memories
 * - Real-time search across memory contents & tags
 * - Category filtering (Preferences, Profile, Apps, Projects, Tech, Facts, Tasks)
 * - Add, Edit, and Delete individual memories
 * - Clear conversation memories with confirmation
 * - Export memories to downloadable JSON
 * - Enable/disable automatic memory extraction
 * - Visual badges for categories and formatted timestamps
 */

import React, { useState, useEffect } from "react";
import {
  Brain,
  Search,
  Plus,
  Trash2,
  Edit3,
  Download,
  RotateCcw,
  ShieldAlert,
  Check,
  X,
  Loader2,
  Filter,
} from "lucide-react";
import type { Memory, MemoryCategory } from "../../lib/memoryTypes";
import type { UnknownAiSettings } from "../../lib/settingsStore";

interface MemorySectionProps {
  settings: UnknownAiSettings;
  onChange: (patch: Partial<UnknownAiSettings>) => void;
  themeColor?: string;
}

const CATEGORY_META: Record<
  string,
  { label: string; color: string; bg: string; border: string }
> = {
  personal_preference: { label: "Preferences", color: "text-pink-400", bg: "bg-pink-500/10", border: "border-pink-500/30" },
  user_profile: { label: "User Profile", color: "text-amber-400", bg: "bg-amber-500/10", border: "border-amber-500/30" },
  communication_preference: { label: "Communication", color: "text-indigo-400", bg: "bg-indigo-500/10", border: "border-indigo-500/30" },
  frequently_used_apps: { label: "Apps", color: "text-cyan-400", bg: "bg-cyan-500/10", border: "border-cyan-500/30" },
  important_projects: { label: "Projects", color: "text-emerald-400", bg: "bg-emerald-500/10", border: "border-emerald-500/30" },
  technical_preference: { label: "Technical", color: "text-blue-400", bg: "bg-blue-500/10", border: "border-blue-500/30" },
  conversation_fact: { label: "Facts", color: "text-purple-400", bg: "bg-purple-500/10", border: "border-purple-500/30" },
  task_outcome: { label: "Task History", color: "text-orange-400", bg: "bg-orange-500/10", border: "border-orange-500/30" },
  // Legacy mappings
  preference: { label: "Preferences", color: "text-pink-400", bg: "bg-pink-500/10", border: "border-pink-500/30" },
  identity: { label: "User Profile", color: "text-amber-400", bg: "bg-amber-500/10", border: "border-amber-500/30" },
  project: { label: "Projects", color: "text-emerald-400", bg: "bg-emerald-500/10", border: "border-emerald-500/30" },
  goal: { label: "Task History", color: "text-orange-400", bg: "bg-orange-500/10", border: "border-orange-500/30" },
  behavior: { label: "Communication", color: "text-indigo-400", bg: "bg-indigo-500/10", border: "border-indigo-500/30" },
  emotional: { label: "Facts", color: "text-purple-400", bg: "bg-purple-500/10", border: "border-purple-500/30" },
  relationship: { label: "User Profile", color: "text-amber-400", bg: "bg-amber-500/10", border: "border-amber-500/30" },
};

export function MemorySection({ settings, onChange }: MemorySectionProps) {
  const [memories, setMemories] = useState<Memory[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [selectedCategory, setSelectedCategory] = useState<string>("all");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Edit State
  const [editingMemory, setEditingMemory] = useState<Memory | null>(null);
  const [editText, setEditText] = useState<string>("");
  const [editCategory, setEditCategory] = useState<MemoryCategory>("personal_preference");

  // Add State
  const [isAdding, setIsAdding] = useState<boolean>(false);
  const [newText, setNewText] = useState<string>("");
  const [newCategory, setNewCategory] = useState<MemoryCategory>("personal_preference");

  const loadMemories = async () => {
    setLoading(true);
    setErrorMessage(null);
    try {
      const res = await fetch("/api/memories");
      if (res.ok) {
        const data = await res.json();
        setMemories(Array.isArray(data) ? data : []);
      }
    } catch (err: any) {
      setErrorMessage("Could not load memories from server.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadMemories();
  }, []);

  const handleToggleAutoMemory = (checked: boolean) => {
    onChange({ autoMemoryEnabled: checked });
    void fetch("/api/settings/memory", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoMemoryEnabled: checked }),
    }).catch(() => {});
  };

  const handleDelete = async (id: string) => {
    try {
      const res = await fetch(`/api/memories/${id}`, { method: "DELETE" });
      if (res.ok) {
        setMemories((prev) => prev.filter((m) => m.id !== id));
      }
    } catch {
      setErrorMessage("Failed to delete memory.");
    }
  };

  const handleClearConversationFacts = async () => {
    if (!window.confirm("Clear all recorded conversation facts? Personal preferences and profile facts will be preserved.")) {
      return;
    }
    try {
      const res = await fetch("/api/memories?category=conversation_fact", { method: "DELETE" });
      if (res.ok) {
        void loadMemories();
      }
    } catch {
      setErrorMessage("Failed to clear conversation facts.");
    }
  };

  const handleSaveEdit = async () => {
    if (!editingMemory || !editText.trim()) return;
    try {
      const res = await fetch(`/api/memories/${editingMemory.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: editText.trim(), category: editCategory }),
      });
      if (res.ok) {
        const updated = await res.json();
        setMemories((prev) => prev.map((m) => (m.id === updated.id ? updated : m)));
        setEditingMemory(null);
      } else {
        const err = await res.json().catch(() => ({}));
        setErrorMessage(err.error || "Failed to update memory.");
      }
    } catch (err: any) {
      setErrorMessage(err.message || "Failed to update memory.");
    }
  };

  const handleAddMemory = async () => {
    if (!newText.trim()) return;
    try {
      const res = await fetch("/api/memories", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: newText.trim(), category: newCategory }),
      });
      if (res.ok) {
        const created = await res.json();
        setMemories((prev) => [created, ...prev]);
        setNewText("");
        setIsAdding(false);
      } else {
        const err = await res.json().catch(() => ({}));
        setErrorMessage(err.error || "Failed to add memory.");
      }
    } catch (err: any) {
      setErrorMessage(err.message || "Failed to add memory.");
    }
  };

  const handleExport = () => {
    window.open("/api/memories/export", "_blank");
  };

  // Filtered Memories
  const filtered = memories.filter((m) => {
    if (selectedCategory !== "all" && m.category !== selectedCategory) {
      // Also match legacy mapped categories
      const meta = CATEGORY_META[m.category];
      const targetMeta = CATEGORY_META[selectedCategory];
      if (!meta || !targetMeta || meta.label !== targetMeta.label) return false;
    }
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      const matchText = m.text.toLowerCase().includes(q);
      const matchCat = m.category.toLowerCase().includes(q);
      const matchTags = m.tags?.some((t) => t.toLowerCase().includes(q));
      if (!matchText && !matchCat && !matchTags) return false;
    }
    return true;
  });

  return (
    <div className="space-y-5">
      {/* Auto-Save & Controls Header */}
      <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-white flex items-center gap-2">
              <Brain size={16} className="text-amber-400" />
              Automatic Memory Extraction
            </h3>
            <p className="text-[11px] text-white/50 mt-0.5">
              Mr. Friday automatically learns your preferences, project names, and key facts across conversations.
            </p>
          </div>
          <label className="relative inline-flex items-center cursor-pointer">
            <input
              type="checkbox"
              className="sr-only peer"
              checked={settings.autoMemoryEnabled ?? true}
              onChange={(e) => handleToggleAutoMemory(e.target.checked)}
            />
            <div className="w-9 h-5 bg-white/20 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-amber-500"></div>
          </label>
        </div>

        <div className="flex items-center justify-between pt-2 border-t border-white/5 text-xs text-white/60">
          <span>Total active memories: <strong className="text-white">{memories.length}</strong></span>
          <div className="flex items-center gap-2">
            <button
              onClick={handleExport}
              className="flex items-center gap-1 px-2.5 py-1 rounded bg-white/5 hover:bg-white/10 text-white text-[11px] border border-white/10 transition"
              title="Export all memories to a JSON file"
            >
              <Download size={12} />
              Export JSON
            </button>
            <button
              onClick={handleClearConversationFacts}
              className="flex items-center gap-1 px-2.5 py-1 rounded bg-red-500/10 hover:bg-red-500/20 text-red-400 text-[11px] border border-red-500/20 transition"
              title="Clear temporary conversation facts"
            >
              <RotateCcw size={12} />
              Clear Facts
            </button>
          </div>
        </div>
      </div>

      {errorMessage && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ShieldAlert size={14} className="text-red-400 shrink-0" />
            <span>{errorMessage}</span>
          </div>
          <button onClick={() => setErrorMessage(null)} className="text-red-400 hover:text-white">
            <X size={14} />
          </button>
        </div>
      )}

      {/* Search & Filter Bar */}
      <div className="flex flex-col sm:flex-row gap-2">
        <div className="relative flex-1">
          <Search size={14} className="absolute left-3 top-2.5 text-white/40" />
          <input
            type="text"
            placeholder="Search memories, preferences, projects..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full rounded-lg border border-white/10 bg-black/40 pl-9 pr-3 py-1.5 text-xs text-white placeholder-white/40 outline-none focus:border-amber-400/50 transition"
          />
        </div>
        <select
          value={selectedCategory}
          onChange={(e) => setSelectedCategory(e.target.value)}
          className="rounded-lg border border-white/10 bg-black/40 px-3 py-1.5 text-xs text-white outline-none cursor-pointer"
        >
          <option value="all">All Categories</option>
          <option value="personal_preference">Preferences</option>
          <option value="user_profile">User Profile</option>
          <option value="communication_preference">Communication</option>
          <option value="frequently_used_apps">Apps</option>
          <option value="important_projects">Projects</option>
          <option value="technical_preference">Technical</option>
          <option value="conversation_fact">Facts</option>
          <option value="task_outcome">Task Outcomes</option>
        </select>
        <button
          onClick={() => setIsAdding(!isAdding)}
          className="flex items-center justify-center gap-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/30 px-3 py-1.5 text-xs text-amber-300 transition"
        >
          <Plus size={14} />
          <span>Add</span>
        </button>
      </div>

      {/* Add Memory Form */}
      {isAdding && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 space-y-3">
          <h4 className="text-xs font-semibold text-amber-300">Add New Memory Record</h4>
          <textarea
            placeholder="e.g. User prefers Chrome as default browser, or user's project is Unknown AI."
            value={newText}
            onChange={(e) => setNewText(e.target.value)}
            className="w-full rounded-lg border border-white/10 bg-black/60 p-2.5 text-xs text-white placeholder-white/30 outline-none focus:border-amber-400/50 resize-none h-18"
          />
          <div className="flex items-center justify-between">
            <select
              value={newCategory}
              onChange={(e) => setNewCategory(e.target.value as MemoryCategory)}
              className="rounded-lg border border-white/10 bg-black/40 px-2 py-1 text-xs text-white outline-none cursor-pointer"
            >
              <option value="personal_preference">Personal Preference</option>
              <option value="user_profile">User Profile</option>
              <option value="communication_preference">Communication Preference</option>
              <option value="frequently_used_apps">Frequently Used Apps</option>
              <option value="important_projects">Important Projects</option>
              <option value="technical_preference">Technical Preference</option>
              <option value="conversation_fact">Conversation Fact</option>
            </select>
            <div className="flex gap-2">
              <button
                onClick={() => setIsAdding(false)}
                className="px-3 py-1 rounded text-xs text-white/60 hover:text-white"
              >
                Cancel
              </button>
              <button
                onClick={handleAddMemory}
                className="px-3 py-1 rounded bg-amber-500 text-black text-xs font-semibold hover:bg-amber-400"
              >
                Save Memory
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Edit Modal/Form */}
      {editingMemory && (
        <div className="rounded-xl border border-cyan-500/30 bg-cyan-500/5 p-4 space-y-3">
          <h4 className="text-xs font-semibold text-cyan-300">Edit Memory</h4>
          <textarea
            value={editText}
            onChange={(e) => setEditText(e.target.value)}
            className="w-full rounded-lg border border-white/10 bg-black/60 p-2.5 text-xs text-white outline-none focus:border-cyan-400/50 resize-none h-18"
          />
          <div className="flex items-center justify-between">
            <select
              value={editCategory}
              onChange={(e) => setEditCategory(e.target.value as MemoryCategory)}
              className="rounded-lg border border-white/10 bg-black/40 px-2 py-1 text-xs text-white outline-none cursor-pointer"
            >
              <option value="personal_preference">Personal Preference</option>
              <option value="user_profile">User Profile</option>
              <option value="communication_preference">Communication Preference</option>
              <option value="frequently_used_apps">Frequently Used Apps</option>
              <option value="important_projects">Important Projects</option>
              <option value="technical_preference">Technical Preference</option>
              <option value="conversation_fact">Conversation Fact</option>
              <option value="task_outcome">Task Outcome</option>
            </select>
            <div className="flex gap-2">
              <button
                onClick={() => setEditingMemory(null)}
                className="px-3 py-1 rounded text-xs text-white/60 hover:text-white"
              >
                Cancel
              </button>
              <button
                onClick={handleSaveEdit}
                className="px-3 py-1 rounded bg-cyan-500 text-black text-xs font-semibold hover:bg-cyan-400"
              >
                Update Memory
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Memories List */}
      <div className="space-y-2 max-h-[380px] overflow-y-auto pr-1">
        {loading ? (
          <div className="flex items-center justify-center py-8 text-white/40 text-xs gap-2">
            <Loader2 size={16} className="animate-spin" />
            <span>Loading recollections...</span>
          </div>
        ) : filtered.length === 0 ? (
          <div className="text-center py-8 text-white/40 text-xs border border-dashed border-white/10 rounded-xl">
            {searchQuery ? "No memories match your query." : "No memories stored yet. Converse with Mr. Friday to populate memory."}
          </div>
        ) : (
          filtered.map((item) => {
            const meta = CATEGORY_META[item.category] || {
              label: item.category,
              color: "text-white/60",
              bg: "bg-white/5",
              border: "border-white/10",
            };
            const dateStr = item.createdAt ? new Date(item.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";

            return (
              <div
                key={item.id}
                className="group flex items-start justify-between gap-3 rounded-lg border border-white/10 bg-white/[0.02] hover:bg-white/[0.04] p-3 transition"
              >
                <div className="space-y-1.5 flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className={`inline-block px-2 py-0.5 rounded text-[10px] font-medium border ${meta.bg} ${meta.color} ${meta.border}`}>
                      {meta.label}
                    </span>
                    {dateStr && <span className="text-[10px] text-white/40">{dateStr}</span>}
                    {item.source && (
                      <span className="text-[9px] uppercase tracking-wider text-white/30 border border-white/5 px-1 rounded">
                        {item.source}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-white/90 leading-relaxed break-words">{item.text}</p>
                </div>
                <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition shrink-0 pt-0.5">
                  <button
                    onClick={() => {
                      setEditingMemory(item);
                      setEditText(item.text);
                      setEditCategory(item.category);
                    }}
                    className="p-1 rounded text-white/40 hover:text-white hover:bg-white/10 transition"
                    title="Edit"
                  >
                    <Edit3 size={13} />
                  </button>
                  <button
                    onClick={() => handleDelete(item.id)}
                    className="p-1 rounded text-white/40 hover:text-red-400 hover:bg-red-500/10 transition"
                    title="Delete"
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      <div className="text-[11px] text-white/40 pt-2 border-t border-white/5">
        🔒 All memories are persisted strictly on your local PC. Passwords, API tokens, and credentials are automatically scrubbed and rejected for security.
      </div>
    </div>
  );
}
