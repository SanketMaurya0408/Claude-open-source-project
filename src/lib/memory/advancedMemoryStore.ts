/**
 * Mr. Friday AI Assistant — Advanced Memory & Intelligence Store (V1.7)
 * 
 * Implements:
 * - Structured Long-Term Memory across 8 categories
 * - Episodic Conversation Memory & Cross-Session Persistence
 * - Task Memory & Accurate Failure/Success Reporting
 * - Multi-Factor Intelligent Retrieval with Strict Relevance Filtering
 * - Preference Learning, Personalization & User Correction Superseding
 * - Privacy Sanitization & Non-Blocking Async Operations
 */

import { randomUUID, randomBytes, createCipheriv, createDecipheriv, createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import {
  Memory,
  MemoryCategory,
  MemorySearchQuery,
  MemoryExportData,
  TaskMemoryRecord,
  GoalMilestone,
  GoalMemoryRecord,
} from "../memoryTypes";
export type { GoalMemoryRecord, GoalMilestone };
import { sanitizeMemoryContent } from "./privacySanitizer";

interface MemoryStorageFile {
  version: "1.7.0" | "1.8.0";
  memories: Memory[];
  taskOutcomes: TaskMemoryRecord[];
  goals?: GoalMemoryRecord[];
}

interface EncryptedStorageEnvelope {
  version: "1.7.0";
  encrypted: true;
  algorithm: "aes-256-gcm";
  iv: string;
  tag: string;
  data: string;
}

function deriveStorageKey(salt: string = "unknown_ai_friday_memory_salt_v1_7"): Buffer {
  const seed = `${process.env.USERPROFILE || process.env.HOME || "friday_user"}:${process.env.USERNAME || "user"}:${salt}`;
  return createHash("sha256").update(seed).digest();
}

function encryptPayload(data: string): EncryptedStorageEnvelope {
  const iv = randomBytes(12);
  const key = deriveStorageKey();
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(data, "utf-8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: "1.7.0",
    encrypted: true,
    algorithm: "aes-256-gcm",
    iv: iv.toString("hex"),
    tag: tag.toString("hex"),
    data: encrypted.toString("hex"),
  };
}

function decryptPayload(envelope: EncryptedStorageEnvelope): string {
  const key = deriveStorageKey();
  const iv = Buffer.from(envelope.iv, "hex");
  const tag = Buffer.from(envelope.tag, "hex");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(envelope.data, "hex")),
    decipher.final(),
  ]);
  return decrypted.toString("utf-8");
}

const enforcedPaths = new Set<string>();

async function enforceFilePermissions(filePath: string): Promise<void> {
  if (enforcedPaths.has(filePath)) return;

  // 1. POSIX owner read/write only
  try {
    await fs.chmod(filePath, 0o600);
  } catch {
    // ignore
  }

  // 2. Windows NTFS permission restriction via icacls
  if (process.platform === "win32") {
    try {
      const username = process.env.USERNAME;
      if (username) {
        await new Promise<void>((resolve) => {
          execFile(
            "icacls.exe",
            [filePath, "/inheritance:r", "/grant:r", `${username}:(R,W)`],
            { windowsHide: true },
            () => resolve()
          );
        });
      }
    } catch {
      // Non-fatal if restricted in container or test harness
    }
  }

  enforcedPaths.add(filePath);
}

export interface AddMemoryOptions {
  category?: MemoryCategory;
  text: string;
  confidence?: number;
  importance?: number;
  entities?: string[];
  tags?: string[];
  source?: Memory["source"];
  sourceId?: string;
  supersedesId?: string;
  explicitConsent?: boolean;
}

export class AdvancedMemoryStore {
  private memories: Memory[] = [];
  private taskOutcomes: TaskMemoryRecord[] = [];
  private goals: GoalMemoryRecord[] = [];
  private isLoaded = false;
  private autoSaveEnabled = true;
  private encryptionEnabled = false; // Optional at-rest encryption, false by default for transparency
  private writeQueue: Promise<void> = Promise.resolve();
  private tokenCache = new WeakMap<Memory, Set<string>>();
  private lowerTextCache = new WeakMap<Memory, string>();

  private getMemoryTokens(m: Memory): Set<string> {
    let cached = this.tokenCache.get(m);
    if (!cached) {
      cached = tokenize(`${m.text} ${m.tags?.join(" ") || ""} ${m.category}`);
      this.tokenCache.set(m, cached);
    }
    return cached;
  }

  private getMemoryLowerText(m: Memory): string {
    let cached = this.lowerTextCache.get(m);
    if (!cached) {
      cached = m.text.toLowerCase();
      this.lowerTextCache.set(m, cached);
    }
    return cached;
  }

  constructor(
    private readonly storagePath: string,
    private readonly legacyPath?: string
  ) {}

  public setEncryptionEnabled(enabled: boolean): void {
    this.encryptionEnabled = enabled;
  }

  public isEncryptionEnabled(): boolean {
    return this.encryptionEnabled;
  }

  public async initialize(): Promise<void> {
    if (this.isLoaded) return;

    await fs.mkdir(path.dirname(this.storagePath), { recursive: true });

    let fileLoaded = false;
    try {
      const raw = await fs.readFile(this.storagePath, "utf-8");
      const parsed = JSON.parse(raw) as any;
      let finalData: MemoryStorageFile;
      if (parsed && parsed.encrypted === true && parsed.data) {
        const decryptedJson = decryptPayload(parsed as EncryptedStorageEnvelope);
        finalData = JSON.parse(decryptedJson) as MemoryStorageFile;
      } else {
        finalData = parsed as MemoryStorageFile;
      }
      this.memories = Array.isArray(finalData.memories) ? finalData.memories : [];
      this.taskOutcomes = Array.isArray(finalData.taskOutcomes) ? finalData.taskOutcomes : [];
      this.goals = Array.isArray(finalData.goals) ? finalData.goals : [];
      fileLoaded = true;
    } catch (err: any) {
      if (err?.code !== "ENOENT") {
        console.warn("[MemoryStore] Corrupt memory file, creating backup:", err?.message);
        const backup = `${this.storagePath}.corrupt-${Date.now()}`;
        await fs.rename(this.storagePath, backup).catch(() => {});
      }
      this.memories = [];
      this.taskOutcomes = [];
      this.goals = [];
    }

    // If storage file was empty or missing, attempt migration from legacy memories.json
    if (!fileLoaded && this.legacyPath) {
      try {
        const legacyRaw = await fs.readFile(this.legacyPath, "utf-8");
        const legacyList = JSON.parse(legacyRaw) as Array<{ id: string; category: string; text: string; createdAt: string; updatedAt: string }>;
        if (Array.isArray(legacyList)) {
          for (const item of legacyList) {
            const cat = this.mapLegacyCategory(item.category);
            this.memories.push({
              id: item.id || randomUUID(),
              category: cat,
              text: item.text,
              createdAt: item.createdAt || new Date().toISOString(),
              updatedAt: item.updatedAt || new Date().toISOString(),
              confidence: 0.85,
              importance: 0.7,
              active: true,
              source: "legacy-memory",
            });
          }
          await this.persist();
        }
      } catch {
        // No legacy file, fresh start
      }
    }

    this.isLoaded = true;
    console.log(`[MemoryStore] Initialized. Loaded ${this.memories.length} memories, ${this.taskOutcomes.length} task records.`);
  }

  public setAutoSave(enabled: boolean): void {
    this.autoSaveEnabled = enabled;
  }

  public isAutoSaveEnabled(): boolean {
    return this.autoSaveEnabled;
  }

  /**
   * Adds a new structured memory with privacy sanitization, deduplication, and superseding.
   */
  public async addMemory(options: AddMemoryOptions): Promise<Memory> {
    this.assertLoaded();

    // 1. Phase 8 & Privacy Verification: Privacy & Security Sanitization with Consent Gate
    const sanitization = sanitizeMemoryContent(options.text, {
      isExplicitConsent: options.explicitConsent,
    });
    if (!sanitization.allowed) {
      throw new Error(sanitization.rejectionReason || "Memory rejected for privacy/security reasons.");
    }

    const cleanText = sanitization.sanitizedText;
    const category = options.category || this.inferCategory(cleanText);
    const timestamp = new Date().toISOString();

    // 2. Preference and Contradiction Superseding (Phase 6)
    // If setting a preference (e.g. browser, editor, name), supersede any existing active preference in that domain
    const supersededId = options.supersedesId || this.findSupersededTarget(category, cleanText);
    if (supersededId) {
      const oldMem = this.memories.find((m) => m.id === supersededId);
      if (oldMem) {
        oldMem.active = false;
        oldMem.updatedAt = timestamp;
      }
    }

    // 3. Deduplication Check (Phase 5)
    const norm = normalize(cleanText);
    const existing = this.memories.find(
      (m) => m.active && m.category === category && normalize(m.text) === norm
    );
    if (existing) {
      existing.updatedAt = timestamp;
      existing.confidence = Math.min(1.0, (existing.confidence || 0.8) + 0.05);
      existing.importance = Math.max(existing.importance || 0.5, options.importance ?? 0.6);
      await this.persist();
      return { ...existing };
    }

    // 4. Create structured memory record
    const memory: Memory = {
      id: randomUUID(),
      category,
      text: cleanText,
      createdAt: timestamp,
      updatedAt: timestamp,
      confidence: options.confidence ?? 0.85,
      importance: options.importance ?? 0.7,
      entities: options.entities || extractEntities(cleanText),
      tags: options.tags || [category],
      source: options.source || "user",
      sourceId: options.sourceId,
      supersedesId: supersededId,
      active: true,
    };

    this.memories.push(memory);
    await this.persist();
    return { ...memory };
  }

  /**
   * Corrects an outdated memory explicitly (Phase 6 & 10).
   */
  public async correctMemory(targetId: string, correctedText: string): Promise<Memory> {
    this.assertLoaded();
    const target = this.memories.find((m) => m.id === targetId);
    if (target) {
      target.active = false;
      target.updatedAt = new Date().toISOString();
    }

    return await this.addMemory({
      category: target?.category || "personal_preference",
      text: correctedText,
      confidence: 0.99,
      importance: 0.9,
      source: "correction",
      supersedesId: targetId,
    });
  }

  /**
   * Retrieves relevant memories with multi-factor ranking and strict relevance thresholding.
   */
  public async retrieve(query: MemorySearchQuery = {}): Promise<Memory[]> {
    this.assertLoaded();
    const minConfidence = query.minConfidence ?? 0.3;
    const limit = Math.max(1, Math.min(query.limit ?? 5, 25));
    const queryTokens = tokenize(query.text || "");
    const now = Date.now();

    const candidates = this.memories.filter((m) => {
      if (!query.includeInactive && m.active === false) return false;
      if ((m.confidence || 0) < minConfidence) return false;
      if (query.categories?.length && !query.categories.includes(m.category)) return false;
      return true;
    });

    if (!query.text || !query.text.trim()) {
      return candidates
        .slice()
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit);
    }

    const rawQuery = query.text || "";
    const rawQueryLower = rawQuery.toLowerCase();
    const isQueryLong = rawQuery.length > 3;

    // Multi-factor scoring
    const scored = candidates
      .map((m) => {
        const score = this.calculateRelevance(m, queryTokens, rawQuery, rawQueryLower, isQueryLong, now);
        return { memory: m, score };
      })
      // Phase 5: Prevent irrelevant memories from overwhelming the context window (min score threshold)
      .filter((item) => item.score >= 0.28)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    return scored.map((item) => ({ ...item.memory }));
  }

  /**
   * Convenience alias for retrieve with text query.
   */
  public async searchMemories(text: string, limit = 5): Promise<Memory[]> {
    return this.retrieve({ text, limit });
  }

  /**
   * Resolves a known user preference by key (e.g. "browser", "editor", "language").
   */
  public resolvePreference(domain: "browser" | "editor" | "language" | "app" | string): string | null {
    this.assertLoaded();
    const domainLower = domain.toLowerCase();

    // Look for active preferences or technical preferences
    const matches = this.memories
      .filter((m) => m.active && (m.category === "personal_preference" || m.category === "preference" || m.category === "technical_preference" || m.category === "frequently_used_apps"))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    for (const mem of matches) {
      const text = mem.text.toLowerCase();
      if (domainLower === "browser") {
        if (text.includes("chrome")) return "Chrome";
        if (text.includes("firefox")) return "Firefox";
        if (text.includes("edge")) return "Edge";
        if (text.includes("brave")) return "Brave";
      } else if (domainLower === "editor") {
        if (text.includes("vs code") || text.includes("vscode")) return "VS Code";
        if (text.includes("cursor")) return "Cursor";
        if (text.includes("notepad")) return "Notepad";
      } else if (domainLower === "language") {
        if (text.includes("hinglish")) return "Hinglish";
        if (text.includes("hindi")) return "Hindi";
        if (text.includes("english")) return "English";
      } else if (text.includes(domainLower)) {
        return mem.text;
      }
    }

    return null;
  }

  /**
   * Phase 4: Records a desktop task outcome.
   */
  public async recordTaskOutcome(record: TaskMemoryRecord): Promise<void> {
    this.assertLoaded();
    const existingIndex = this.taskOutcomes.findIndex((t) => t.id === record.id);
    if (existingIndex !== -1) {
      this.taskOutcomes[existingIndex] = { ...record };
    } else {
      this.taskOutcomes.unshift({ ...record });
      if (this.taskOutcomes.length > 200) {
        this.taskOutcomes.pop();
      }
    }

    // Also index as structured task_outcome memory
    const outcomeText = record.state === "completed"
      ? `Task succeeded: "${record.goal}". Tools used: ${record.toolsUsed.join(", ") || "none"}.`
      : `Task failed: "${record.goal}". Tools used: ${record.toolsUsed.join(", ") || "none"}. Failure reason: ${record.failureReason || "unknown"}.`;

    await this.addMemory({
      category: "task_outcome",
      text: outcomeText,
      confidence: 1.0,
      importance: record.state === "failed" ? 0.85 : 0.65,
      source: "task",
      sourceId: record.id,
      tags: ["task_history", record.state, ...record.toolsUsed],
    });

    await this.persist();
  }

  /**
   * Phase 4: Queries recorded task history.
   * Guarantees: Never claims a task succeeded when its recorded execution status indicates failure.
   */
  public queryTaskHistory(query: string): { found: boolean; message: string; tasks: TaskMemoryRecord[] } {
    this.assertLoaded();
    const q = query.toLowerCase();
    const isYesterday = q.includes("yesterday");
    const isDownload = q.includes("download");

    const matched = this.taskOutcomes.filter((t) => {
      const goalLower = t.goal.toLowerCase();
      if (isDownload && !goalLower.includes("download") && !t.toolsUsed.some((tool) => tool.includes("download"))) {
        return false;
      }
      if (q.includes("chrome") && !goalLower.includes("chrome")) return false;
      return true;
    });

    if (matched.length === 0) {
      return {
        found: false,
        message: isDownload
          ? "I searched your task records, but found no recent download requests."
          : "I searched your task history, but found no matching tasks.",
        tasks: [],
      };
    }

    const latest = matched[0];
    const dateStr = isYesterday ? "Yesterday" : "Recently";

    if (latest.state === "completed") {
      return {
        found: true,
        message: `${dateStr}, you asked me to "${latest.goal}". That task completed successfully. Here is the recorded task history.`,
        tasks: matched,
      };
    } else {
      const reason = latest.failureReason || "Unknown execution error";
      return {
        found: true,
        message: `${dateStr}, you asked me to "${latest.goal}". However, the task failed due to: ${reason}.`,
        tasks: matched,
      };
    }
  }

  /**
   * Deletes an individual memory by ID.
   * Completely purges the record from memories, associated task history,
   * active search indexes, and mirrors.
   */
  public async deleteMemory(id: string): Promise<boolean> {
    this.assertLoaded();
    const initialLen = this.memories.length;
    this.memories = this.memories.filter((m) => m.id !== id);
    const initialTasks = this.taskOutcomes.length;
    this.taskOutcomes = this.taskOutcomes.filter((t) => t.id !== id);
    const changed = this.memories.length !== initialLen || this.taskOutcomes.length !== initialTasks;
    if (changed) {
      await this.persist();
    }
    return changed;
  }

  /**
   * Clears memories by category or clears all conversation facts.
   */
  public async clearMemories(category?: MemoryCategory): Promise<number> {
    this.assertLoaded();
    let removed = 0;
    if (category) {
      const before = this.memories.length;
      this.memories = this.memories.filter((m) => m.category !== category);
      removed = before - this.memories.length;
    } else {
      removed = this.memories.length;
      this.memories = [];
    }

    if (removed > 0) {
      await this.persist();
    }
    return removed;
  }

  /**
   * Updates an existing memory's content or category.
   */
  public async updateMemory(id: string, updates: { text?: string; category?: MemoryCategory }): Promise<Memory | null> {
    this.assertLoaded();
    const mem = this.memories.find((m) => m.id === id);
    if (!mem) return null;

    if (updates.text) {
      const sanitization = sanitizeMemoryContent(updates.text);
      if (!sanitization.allowed) {
        throw new Error(sanitization.rejectionReason || "Updated text failed security verification.");
      }
      mem.text = sanitization.sanitizedText;
    }
    if (updates.category) {
      mem.category = updates.category;
    }
    mem.updatedAt = new Date().toISOString();
    await this.persist();
    return { ...mem };
  }

  /**
   * Exports all memories as structured JSON (Phase 7).
   */
  public exportData(): MemoryExportData {
    this.assertLoaded();
    return {
      version: "1.8.0",
      exportedAt: new Date().toISOString(),
      totalMemories: this.memories.length,
      memories: this.memories.map((m) => ({ ...m })),
      taskOutcomes: this.taskOutcomes.map((t) => ({ ...t })),
      goals: this.goals.map((g) => ({ ...g })),
    };
  }

  /**
   * Lists all memories currently stored.
   */
  public listMemories(category?: MemoryCategory): Memory[] {
    this.assertLoaded();
    return category ? this.memories.filter((m) => m.category === category) : this.memories.slice();
  }

  /**
   * Phase 7: Goal Memory persistence and updates.
   */
  public async addOrUpdateGoal(goal: Partial<GoalMemoryRecord> & { id: string; goalDescription: string }): Promise<GoalMemoryRecord> {
    this.assertLoaded();
    const existingIndex = this.goals.findIndex((g) => g.id === goal.id);
    const now = new Date().toISOString();
    const record: GoalMemoryRecord = {
      id: goal.id,
      goalDescription: goal.goalDescription,
      relatedProject: goal.relatedProject,
      projectName: goal.projectName,
      status: goal.status || "active",
      associatedTaskIds: goal.associatedTaskIds || [],
      milestones: goal.milestones || [],
      relevantPreferences: goal.relevantPreferences || [],
      totalSteps: goal.totalSteps || goal.milestones?.length || 0,
      completedSteps: goal.completedSteps || 0,
      active: goal.active ?? true,
      createdAt: goal.createdAt || now,
      updatedAt: goal.updatedAt || now,
      lastActivityAt: goal.lastActivityAt || now,
    };

    if (existingIndex !== -1) {
      this.goals[existingIndex] = { ...this.goals[existingIndex], ...record, updatedAt: now, lastActivityAt: now };
      await this.persist();
      return { ...this.goals[existingIndex] };
    } else {
      // Prevent duplicate goals with similar description
      const duplicate = this.goals.find(
        (g) => g.status === "active" && normalize(g.goalDescription) === normalize(goal.goalDescription)
      );
      if (duplicate) {
        duplicate.updatedAt = now;
        duplicate.lastActivityAt = now;
        duplicate.associatedTaskIds = [...new Set([...(duplicate.associatedTaskIds || []), ...(record.associatedTaskIds || [])])];
        if (record.milestones?.length) {
          duplicate.milestones = record.milestones;
        }
        await this.persist();
        return { ...duplicate };
      }
      this.goals.unshift(record);
      await this.persist();
      return { ...record };
    }
  }

  public queryGoals(queryOrFilter?: string | { query?: string; status?: GoalMemoryRecord["status"] }, status?: GoalMemoryRecord["status"]): GoalMemoryRecord[] {
    this.assertLoaded();
    let query: string | undefined;
    let stat: GoalMemoryRecord["status"] | undefined = status;

    if (typeof queryOrFilter === "object" && queryOrFilter !== null) {
      query = queryOrFilter.query;
      stat = queryOrFilter.status || status;
    } else {
      query = typeof queryOrFilter === "string" ? queryOrFilter : undefined;
    }

    let filtered = this.goals;
    if (stat) {
      filtered = filtered.filter((g) => g.status === stat);
    }
    if (query && query.trim()) {
      const q = query.toLowerCase();
      filtered = filtered.filter(
        (g) => g.goalDescription.toLowerCase().includes(q) || (g.relatedProject && g.relatedProject.toLowerCase().includes(q))
      );
    }
    return filtered.map((g) => ({ ...g }));
  }

  public getGoal(id: string): GoalMemoryRecord | undefined {
    this.assertLoaded();
    const goal = this.goals.find((g) => g.id === id);
    return goal ? { ...goal } : undefined;
  }

  public async recordMilestone(goalId: string, milestoneOrId: GoalMilestone | string): Promise<void> {
    this.assertLoaded();
    const goal = this.goals.find((g) => g.id === goalId);
    if (!goal) return;

    if (typeof milestoneOrId === "string") {
      const ms = goal.milestones.find((m) => m.id === milestoneOrId);
      if (ms) {
        ms.completed = true;
      }
    } else {
      const existingIdx = goal.milestones.findIndex((m) => m.id === milestoneOrId.id);
      if (existingIdx !== -1) {
        goal.milestones[existingIdx] = { ...milestoneOrId };
      } else {
        goal.milestones.push({ ...milestoneOrId });
      }
    }

    // Update completed steps and status
    const allDone = goal.milestones.length > 0 && goal.milestones.every((m) => m.completed);
    if (allDone) {
      goal.status = "completed";
    }
    goal.completedSteps = goal.milestones.filter((m) => m.completed).length;
    goal.updatedAt = new Date().toISOString();
    goal.lastActivityAt = goal.updatedAt;
    await this.persist();
  }

  /**
   * Phase 2: Resolves previous projects discussed or saved in memory.
   */
  public findPreviousProject(nameHint?: string): { project: string; context: string } | null {
    this.assertLoaded();
    const projectMems = this.memories.filter(
      (m) => m.active && (m.category === "important_projects" || m.category === "project" || (m.category as string) === "important_project")
    );
    if (nameHint) {
      const lower = nameHint.toLowerCase();
      const match = projectMems.find((m) => m.text.toLowerCase().includes(lower));
      if (match) return { project: match.text, context: match.text };
    }
    if (projectMems.length > 0) {
      const latest = projectMems.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""))[0];
      return { project: latest.text, context: latest.text };
    }
    return null;
  }

  /**
   * Phase 2: Resolves previous or yesterday's work from task outcomes and active goals.
   */
  public findPreviousWork(timeframe?: string): { task?: TaskMemoryRecord; goal?: GoalMemoryRecord; description: string } | null {
    this.assertLoaded();
    // 1. Check for active or paused goals
    const activeGoal = this.goals.find((g) => g.status === "active" || (g.status as string) === "in_progress" || g.status === "paused");
    if (activeGoal) {
      return {
        goal: { ...activeGoal },
        description: activeGoal.goalDescription,
      };
    }
    // 2. Check latest task outcome
    if (this.taskOutcomes.length > 0) {
      const latest = this.taskOutcomes[0];
      return {
        task: { ...latest },
        description: latest.goal,
      };
    }
    return null;
  }

  /**
   * Parses natural language input for direct memory instructions.
   */
  public parseNaturalLanguageInput(input: string): {
    isMemoryInstruction: boolean;
    isMemoryQuery: boolean;
    isTaskQuery: boolean;
    action?: "remember_preference" | "remember_profile" | "recall_preference" | "recall_task";
    extractedFact?: string;
    domain?: string;
    explicitConsent?: boolean;
  } {
    const trimmed = input.trim();
    const lower = trimmed.toLowerCase();
    const explicitConsent = /\b(?:with\s+explicit\s+consent|i\s+explicitly\s+authorize|explicitly\s+confirm|with\s+my\s+permission)\b/i.test(lower);

    // 1. Direct "Remember that..." statements
    const rememberMatch = lower.match(/^(?:hey\s+friday[,;\s]+)?remember(?:\s+that)?\s+(.+)$/i);
    if (rememberMatch) {
      let fact = rememberMatch[1].trim();
      // Clean consent suffix from fact if present
      fact = fact.replace(/\s*(?:with\s+explicit\s+consent|with\s+my\s+permission|explicitly)$/i, "").trim();

      let domain = "general";
      if (/browser/i.test(fact) || /chrome|firefox|edge|brave/i.test(fact)) domain = "browser";
      else if (/editor|vs\s*code|cursor|notepad/i.test(fact)) domain = "editor";
      else if (/name\s+is|call\s+me/i.test(fact)) domain = "name";

      return {
        isMemoryInstruction: true,
        isMemoryQuery: false,
        isTaskQuery: false,
        action: domain === "name" ? "remember_profile" : "remember_preference",
        extractedFact: fact,
        domain,
        explicitConsent,
      };
    }

    // 2. Task queries: "what did I ask you to download yesterday?"
    if (/\bwhat\s+did\s+i\s+ask\s+(?:you\s+to\s+)?(download|open|do|run|play)\b/i.test(lower)) {
      return {
        isMemoryInstruction: false,
        isMemoryQuery: true,
        isTaskQuery: true,
        action: "recall_task",
      };
    }

    // 3. Memory queries: "what is my preferred browser?"
    if (/\bwhat(?:\s+is|\s+'s)\s+my\s+(?:preferred|favorite)?\s*([a-zA-Z\s]+)\b/i.test(lower)) {
      const match = lower.match(/\bwhat(?:\s+is|\s+'s)\s+my\s+(?:preferred|favorite)?\s*([a-zA-Z\s]+)\b/i);
      const domain = match ? match[1].trim() : "general";
      return {
        isMemoryInstruction: false,
        isMemoryQuery: true,
        isTaskQuery: false,
        action: "recall_preference",
        domain,
      };
    }

    return {
      isMemoryInstruction: false,
      isMemoryQuery: false,
      isTaskQuery: false,
    };
  }

  // --- Private Helper Methods ---

  private assertLoaded(): void {
    if (!this.isLoaded) {
      throw new Error("AdvancedMemoryStore must be initialized before use.");
    }
  }

  public async save(): Promise<void> {
    const prev = this.autoSaveEnabled;
    this.autoSaveEnabled = true;
    await this.persist();
    this.autoSaveEnabled = prev;
  }

  private async persist(): Promise<void> {
    if (!this.autoSaveEnabled) return;

    const payload: MemoryStorageFile = {
      version: "1.8.0",
      memories: this.memories,
      taskOutcomes: this.taskOutcomes,
      goals: this.goals,
    };

    this.writeQueue = this.writeQueue.then(async () => {
      const rawString = JSON.stringify(payload, null, 2);
      const contentToWrite = this.encryptionEnabled
        ? JSON.stringify(encryptPayload(rawString), null, 2)
        : rawString;

      const tmp = `${this.storagePath}.${process.pid}.tmp`;
      await fs.writeFile(tmp, contentToWrite, { encoding: "utf-8", mode: 0o600 });
      await fs.rename(tmp, this.storagePath);
      await enforceFilePermissions(this.storagePath);

      // Also keep legacy memories.json synced if path provided
      if (this.legacyPath) {
        const legacyMemories = this.memories.map((m) => ({
          id: m.id,
          category: this.mapToLegacyCategory(m.category),
          text: m.text,
          createdAt: m.createdAt,
          updatedAt: m.updatedAt,
        }));
        await fs.writeFile(this.legacyPath, JSON.stringify(legacyMemories, null, 2), { encoding: "utf-8", mode: 0o600 }).catch(() => {});
        await enforceFilePermissions(this.legacyPath).catch(() => {});
      }
    });

    await this.writeQueue;
  }

  private inferCategory(text: string): MemoryCategory {
    const lower = text.toLowerCase();
    if (/prefer|favorite|favourite|likes?|dislikes?|choose/i.test(lower)) {
      if (/browser|editor|language|theme|dark\s*mode|light\s*mode|font/i.test(lower)) {
        return "personal_preference";
      }
      return "personal_preference";
    }
    if (/my\s+name\s+is|call\s+me|i\s+am\s+a|i\s+live\s+in|profession|background/i.test(lower)) {
      return "user_profile";
    }
    if (/talk\s+to\s+me|speak\s+in|tone|hinglish|hindi|english|casual|formal|style/i.test(lower)) {
      return "communication_preference";
    }
    if (/frequently|always\s+open|often\s+use|app|steam|spotify|chrome|vs\s*code/i.test(lower)) {
      return "frequently_used_apps";
    }
    if (/project|repo|speed|friday|unknown\s*ai|working\s+on/i.test(lower)) {
      return "important_projects";
    }
    if (/windows|linux|node|python|pnpm|npm|git|powershell/i.test(lower)) {
      return "technical_preference";
    }
    if (/task|download|failed|succeeded/i.test(lower)) {
      return "task_outcome";
    }
    return "conversation_fact";
  }

  private findSupersededTarget(category: MemoryCategory, newText: string): string | undefined {
    const lower = newText.toLowerCase();

    // Check for browser preference superseding
    if (lower.includes("browser") || /chrome|firefox|edge|brave/.test(lower)) {
      const prev = this.memories.find(
        (m) => m.active && (m.category === "personal_preference" || m.category === "preference") &&
          (/browser|chrome|firefox|edge|brave/i.test(m.text))
      );
      if (prev) return prev.id;
    }

    // Check for editor preference superseding
    if (lower.includes("editor") || /vs\s*code|cursor|notepad/.test(lower)) {
      const prev = this.memories.find(
        (m) => m.active && (m.category === "personal_preference" || m.category === "technical_preference") &&
          (/editor|vs\s*code|cursor|notepad/i.test(m.text))
      );
      if (prev) return prev.id;
    }

    // Check for user name superseding
    if (/my\s+name\s+is|call\s+me/i.test(lower)) {
      const prev = this.memories.find(
        (m) => m.active && (m.category === "user_profile" || m.category === "identity") &&
          (/my\s+name\s+is|call\s+me/i.test(m.text))
      );
      if (prev) return prev.id;
    }

    return undefined;
  }

  private calculateRelevance(
    memory: Memory,
    queryTokens: Set<string>,
    rawQuery: string,
    rawQueryLower: string,
    isQueryLong: boolean,
    now: number
  ): number {
    if (queryTokens.size === 0) return 0.5;
    const memoryTokens = this.getMemoryTokens(memory);

    // Token overlap
    let matchCount = 0;
    for (const t of queryTokens) {
      if (memoryTokens.has(t)) matchCount += 1;
    }
    const overlap = matchCount / queryTokens.size;

    // Exact phrase substring match boost
    const memoryLower = this.getMemoryLowerText(memory);
    const phraseBonus = isQueryLong && memoryLower.includes(rawQueryLower) ? 0.35 : 0;

    // If a text query is present and has ZERO match on tokens and phrase, relevance is 0
    if (matchCount === 0 && phraseBonus === 0) {
      return 0;
    }

    // Recency exponential decay (60-day half life)
    const ageDays = Math.max(0, (now - new Date(memory.updatedAt).getTime()) / 86_400_000);
    const recency = Math.exp(-ageDays / 60);

    // Active weight & confidence
    const confidence = memory.confidence || 0.8;
    const importance = memory.importance || 0.6;

    // Final blended score (0 .. 1.0)
    return (
      overlap * 0.45 +
      phraseBonus * 0.25 +
      recency * 0.10 +
      confidence * 0.10 +
      importance * 0.10
    );
  }

  private mapLegacyCategory(cat: string): MemoryCategory {
    switch (cat) {
      case "preference": return "personal_preference";
      case "identity": return "user_profile";
      case "behavior": return "communication_preference";
      case "project": return "important_projects";
      case "goal": return "important_projects";
      case "emotional": return "conversation_fact";
      case "relationship": return "user_profile";
      default: return (cat as MemoryCategory) || "conversation_fact";
    }
  }

  private mapToLegacyCategory(cat: MemoryCategory): "identity" | "preference" | "goal" | "project" | "relationship" | "emotional" | "behavior" {
    switch (cat) {
      case "personal_preference": return "preference";
      case "user_profile": return "identity";
      case "communication_preference": return "behavior";
      case "frequently_used_apps": return "preference";
      case "important_projects": return "project";
      case "technical_preference": return "preference";
      case "conversation_fact": return "emotional";
      case "task_outcome": return "goal";
      default: return "preference";
    }
  }
}

function tokenize(text: string): Set<string> {
  const norm = normalize(text);
  const words = norm.split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  return new Set(words);
}

function normalize(text: string): string {
  return (text || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function extractEntities(text: string): string[] {
  const matches = text.match(/\b[A-Z][A-Za-z0-9_-]{2,}\b/g) || [];
  return [...new Set(matches)].slice(0, 8);
}
