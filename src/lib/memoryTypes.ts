/**
 * Mr. Friday AI Assistant — Advanced Memory & Intelligence Types (V1.7)
 * 
 * Defines structured memory categories, records, transactions, and retrieval queries.
 * Supports the 8 structured categories specified for V1.7 while remaining 100%
 * backwards-compatible with legacy V1.6 memory categories.
 */

export type MemoryCategory =
  // V1.7 Structured Categories
  | "personal_preference"        // Personal Preferences (browser, editor, dark mode, likes)
  | "user_profile"                // User Profile (name, nickname, profession, background)
  | "communication_preference"   // Communication Preferences (style, language, formality)
  | "frequently_used_apps"       // Frequently Used Applications (Chrome, VS Code, Steam)
  | "important_projects"         // Important Projects (Unknown AI, Friday, repos, tech stacks)
  | "technical_preference"       // Technical Preferences (OS, package managers, tools)
  | "conversation_fact"          // Important Conversation Facts (notable discussions, dates)
  | "task_outcome"               // Previous Task Outcomes (completed tasks, failures, tools)
  // Backwards-compatible legacy categories
  | "identity"
  | "preference"
  | "goal"
  | "project"
  | "relationship"
  | "emotional"
  | "behavior";

export interface Memory {
  id: string;
  category: MemoryCategory;
  text: string;
  createdAt: string;
  updatedAt: string;
  confidence?: number;
  importance?: number;
  entities?: string[];
  tags?: string[];
  source?: "user" | "conversation" | "task" | "agent" | "legacy-memory" | "correction";
  sourceId?: string;
  supersedesId?: string;
  active?: boolean;
  metadata?: Record<string, unknown>;
}

export interface MemoryTransaction {
  action: "ADD" | "UPDATE" | "REMOVE";
  id?: string;
  category: MemoryCategory;
  text: string;
  supersedesId?: string;
}

export interface TaskMemoryRecord {
  id: string;
  goal: string;
  origin: "voice" | "text" | "api" | "internal" | "recovery";
  state: "completed" | "failed" | "cancelled" | "interrupted";
  toolsUsed: string[];
  summary: string;
  failureReason?: string;
  startedAt: string;
  completedAt: string;
}

export interface GoalMilestone {
  id: string;
  description: string;
  status: "pending" | "in_progress" | "completed" | "failed";
  completed?: boolean;
  order?: number;
  completedAt?: string;
  verificationEvidence?: string;
}

export interface GoalMemoryRecord {
  id: string;
  goalDescription: string;
  relatedProject?: string;
  projectName?: string;
  status: "active" | "in_progress" | "paused" | "completed" | "abandoned";
  associatedTaskIds?: string[];
  milestones: GoalMilestone[];
  relevantPreferences?: string[];
  totalSteps?: number;
  completedSteps?: number;
  active?: boolean;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
}

export interface MemorySearchQuery {
  text?: string;
  categories?: MemoryCategory[];
  minConfidence?: number;
  limit?: number;
  includeInactive?: boolean;
}

export interface MemoryExportData {
  version: "1.7.0" | "1.8.0";
  exportedAt: string;
  totalMemories: number;
  memories: Memory[];
  taskOutcomes?: TaskMemoryRecord[];
  goals?: GoalMemoryRecord[];
}
