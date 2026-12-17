/**
 * Mr. Friday AI Desktop Assistant — V1.7 Advanced AI Memory & Intelligence Test Suite
 * 
 * Verifies all 10 Acceptance Test Scenarios specified in Phase 10:
 * 1. Remember a preference.
 * 2. Restart Mr. Friday (Cross-Session Persistence).
 * 3. Ask about the preference & contextually resolve "Open my browser".
 * 4. Retrieve a previous conversation / fact.
 * 5. Recall completed & failed desktop tasks (Honest reporting).
 * 6. Correct an outdated preference (Superseding).
 * 7. Delete an individual memory.
 * 8. Disable automatic memory saving.
 * 9. Verify that deleted information is never retrieved.
 * 10. Verify that unrelated memories are excluded from prompts.
 * Extra: Privacy & Credential Security + Microsecond Latency Performance.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { AdvancedMemoryStore } from "../src/lib/memory/advancedMemoryStore";
import { sanitizeMemoryContent } from "../src/lib/memory/privacySanitizer";
import { CommandProcessor } from "../src/lib/voice/commandProcessor";
import { formatSystemInstructionsWithMemories, setAutoMemoryEnabled, isAutoMemoryEnabled } from "../server_memory";
import type { TaskMemoryRecord } from "../src/lib/memoryTypes";

describe("MILESTONE V1.7: Advanced AI Memory & Intelligence", () => {
  let tempDir: string;
  let storageFile: string;
  let legacyFile: string;
  let memoryStore: AdvancedMemoryStore;
  let commandProcessor: CommandProcessor;

  before(async () => {
    tempDir = path.join(os.tmpdir(), `unknown-ai-memory-test-${Date.now()}`);
    await fs.mkdir(tempDir, { recursive: true });
    storageFile = path.join(tempDir, "memories.v1.json");
    legacyFile = path.join(tempDir, "memories.json");

    memoryStore = new AdvancedMemoryStore(storageFile, legacyFile);
    await memoryStore.initialize();

    commandProcessor = new CommandProcessor({
      memoryStore,
      personality: {
        mode: "unfiltered_companion",
        profanityEnabled: true,
        friendlyRoasting: true,
        sarcasmEnabled: true,
        darkHumorEnabled: true,
        adultConversationMode: true,
        naturalLanguageMode: true,
        toneMatching: true,
        unnecessaryRefusals: false,
      },
    });
  });

  after(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  // Scenario 1: Remember a preference
  it("Scenario 1: Remembers a user preference via natural language", async () => {
    const cmd = "Remember that I prefer Chrome.";
    const result = await commandProcessor.executeCommand(cmd);

    assert.equal(result.success, true);
    assert.match(result.responseSpeech || "", /browser preference/i);

    const memories = await memoryStore.retrieve({ text: "Chrome browser" });
    assert.ok(memories.length > 0, "Memory must be recorded");
    assert.equal(memories[0].category, "personal_preference");
    assert.match(memories[0].text, /Chrome/i);
  });

  // Scenario 2: Restart Mr. Friday (Cross-Session Persistence)
  it("Scenario 2: Preserves memories across application restart", async () => {
    // Instantiate a brand new store pointing to the exact same storage path
    const restartedStore = new AdvancedMemoryStore(storageFile, legacyFile);
    await restartedStore.initialize();

    const retrieved = await restartedStore.retrieve({ text: "Chrome" });
    assert.ok(retrieved.length > 0, "Memory must survive restart and reload from disk");
    assert.match(retrieved[0].text, /Chrome/i);
    assert.equal(retrieved[0].active, true);
  });

  // Scenario 3: Ask about the preference & contextually resolve "Open my browser"
  it("Scenario 3: Recalls preference and resolves 'Open my browser' -> Chrome", async () => {
    // 3A: Direct query
    const askRes = await commandProcessor.executeCommand("What is my preferred browser?");
    assert.equal(askRes.success, true);
    assert.match(askRes.responseSpeech || "", /prefer Chrome/i);

    // 3B: Action contextual resolution
    const openRes = await commandProcessor.executeCommand("Open my browser");
    assert.equal(openRes.success, true);
    assert.equal(openRes.responseSpeech, "Opening Chrome.");
  });

  // Scenario 4: Retrieve a previous conversation fact
  it("Scenario 4: Stores and retrieves previous conversation facts", async () => {
    await memoryStore.addMemory({
      category: "conversation_fact",
      text: "User discussed their active project Unknown AI and upcoming release V1.7 with advanced memory.",
      tags: ["project", "v1.7"],
      importance: 0.8,
    });

    const retrieved = await memoryStore.retrieve({ text: "Unknown AI release V1.7" });
    assert.ok(retrieved.length > 0);
    assert.match(retrieved[0].text, /advanced memory/i);
    assert.equal(retrieved[0].category, "conversation_fact");
  });

  // Scenario 5: Recall completed & failed desktop tasks (Honest reporting)
  it("Scenario 5: Recalls desktop tasks with honest status (never claims failed task succeeded)", async () => {
    const yesterdayDate = new Date(Date.now() - 86400000).toISOString();

    // 5A: Record successful download task
    const completedTask: TaskMemoryRecord = {
      id: "task-download-001",
      goal: "download quarterly financial report PDF",
      origin: "voice",
      state: "completed",
      toolsUsed: ["downloadFile", "fs.open"],
      summary: "Quarterly report PDF downloaded to Downloads folder (4.2 MB)",
      startedAt: yesterdayDate,
      completedAt: yesterdayDate,
    };
    await memoryStore.recordTaskOutcome(completedTask);

    const querySuccess = memoryStore.queryTaskHistory("what did I ask you to download yesterday?");
    assert.equal(querySuccess.found, true);
    assert.match(querySuccess.message, /completed successfully/i);
    assert.match(querySuccess.message, /quarterly financial report/i);

    // 5B: Record failed task
    const failedTask: TaskMemoryRecord = {
      id: "task-download-002",
      goal: "download heavy steam game pack",
      origin: "voice",
      state: "failed",
      toolsUsed: ["downloadFile"],
      summary: "Download aborted",
      failureReason: "Remote server connection reset by peer",
      startedAt: yesterdayDate,
      completedAt: yesterdayDate,
    };
    await memoryStore.recordTaskOutcome(failedTask);

    const queryFailed = memoryStore.queryTaskHistory("what did I ask you to download yesterday?");
    assert.equal(queryFailed.found, true);
    assert.match(queryFailed.message, /failed due to/i);
    assert.match(queryFailed.message, /connection reset/i);
    assert.ok(!queryFailed.message.includes("completed successfully"), "Must not claim a failed task succeeded");
  });

  // Scenario 6: Correct an outdated preference (Superseding)
  it("Scenario 6: User correction supersedes outdated preference", async () => {
    // Current preference is Chrome. User corrects it:
    await memoryStore.addMemory({
      category: "personal_preference",
      text: "User prefers Firefox as their primary browser now.",
      importance: 0.95,
      source: "correction",
    });

    // Check resolved preference
    const resolved = memoryStore.resolvePreference("browser");
    assert.equal(resolved, "Firefox", "New preference must override old preference");

    // "Open my browser" now opens Firefox!
    const openRes = await commandProcessor.executeCommand("Open my browser");
    assert.equal(openRes.responseSpeech, "Opening Firefox.");

    // Retrieve active memories for browser
    const active = await memoryStore.retrieve({ text: "browser", categories: ["personal_preference"] });
    assert.ok(active.length > 0);
    assert.match(active[0].text, /Firefox/i);

    // Verify superseded Chrome memory is inactive
    const all = memoryStore.listMemories();
    const oldChrome = all.find((m) => m.text.includes("Chrome") && m.category === "personal_preference");
    assert.equal(oldChrome?.active, false, "Old preference must be marked inactive");
  });

  // Scenario 7: Delete an individual memory
  it("Scenario 7: Deletes an individual memory by ID", async () => {
    const mem = await memoryStore.addMemory({
      category: "conversation_fact",
      text: "Temporary secret note to be deleted immediately.",
    });

    assert.ok(mem.id);
    const beforeCount = memoryStore.listMemories().length;

    const deleted = await memoryStore.deleteMemory(mem.id);
    assert.equal(deleted, true);

    const afterCount = memoryStore.listMemories().length;
    assert.equal(afterCount, beforeCount - 1);
  });

  // Scenario 8: Disable automatic memory saving
  it("Scenario 8: Toggles automatic memory saving off and on", () => {
    assert.equal(memoryStore.isAutoSaveEnabled(), true);

    memoryStore.setAutoSave(false);
    assert.equal(memoryStore.isAutoSaveEnabled(), false);

    setAutoMemoryEnabled(false);
    assert.equal(isAutoMemoryEnabled(), false);

    setAutoMemoryEnabled(true);
    assert.equal(isAutoMemoryEnabled(), true);
  });

  // Scenario 9: Verify deleted information is not retrieved
  it("Scenario 9: Guarantees deleted information is never retrieved", async () => {
    const transientMem = await memoryStore.addMemory({
      category: "conversation_fact",
      text: "Quantum teleportation experiment completed on Tuesday.",
    });

    await memoryStore.deleteMemory(transientMem.id);

    const queryResult = await memoryStore.retrieve({ text: "Quantum teleportation" });
    assert.equal(queryResult.length, 0, "Deleted memory must yield 0 results");
  });

  // Scenario 10: Verify unrelated memories are excluded from prompts
  it("Scenario 10: Excludes unrelated memories from prompt context to protect context window", () => {
    const testMemories = [
      { id: "m1", category: "personal_preference" as const, text: "User prefers Firefox browser.", createdAt: "", updatedAt: "", active: true, importance: 0.9 },
      { id: "m2", category: "conversation_fact" as const, text: "User ate spicy tacos for dinner last night.", createdAt: "", updatedAt: "", active: true, importance: 0.2 },
      { id: "m3", category: "important_projects" as const, text: "Project Unknown AI is written in TypeScript and React.", createdAt: "", updatedAt: "", active: true, importance: 0.8 },
      { id: "m4", category: "conversation_fact" as const, text: "User watched Interstellar movie trailer.", createdAt: "", updatedAt: "", active: true, importance: 0.3 },
    ];

    const basePrompt = "You are Unknown AI AI Desktop Assistant.";

    // Query context: "browser performance"
    const formatted = formatSystemInstructionsWithMemories(basePrompt, testMemories, "browser performance");

    assert.ok(formatted.includes("Firefox browser"), "Relevant browser memory must be present");
    assert.ok(!formatted.includes("spicy tacos"), "Unrelated spicy tacos memory must be excluded");
    assert.ok(!formatted.includes("Interstellar"), "Unrelated Interstellar memory must be excluded");
  });

  // Extra: Privacy & Security Sanitization
  it("Phase 8 Security: Rejects credentials, API keys and plaintext passwords", () => {
    // 1. OpenAI Key
    const openAiRes = sanitizeMemoryContent("User's api key is sk-abcdef12345678901234567890");
    assert.equal(openAiRes.allowed, false);
    assert.match(openAiRes.rejectionReason || "", /Security Block/i);

    // 2. Google Key
    const googleRes = sanitizeMemoryContent("Save my key AIzaSyA12345678901234567890123456789012");
    assert.equal(googleRes.allowed, false);

    // 3. Plaintext Password
    const pwdRes = sanitizeMemoryContent("My password is superSecretPassword123!");
    assert.equal(pwdRes.allowed, false);
    assert.match(pwdRes.rejectionReason || "", /passwords cannot be stored/i);

    // 4. Clean text
    const cleanRes = sanitizeMemoryContent("The user loves programming in TypeScript.");
    assert.equal(cleanRes.allowed, true);
    assert.equal(cleanRes.hasSensitiveData, false);
  });

  // Extra: Microsecond Latency Performance
  it("Phase 9 Performance: Memory retrieval operates in sub-millisecond time", async () => {
    const iterations = 1000;
    const times: number[] = [];

    for (let i = 0; i < iterations; i++) {
      const start = process.hrtime.bigint();
      await memoryStore.retrieve({ text: "Firefox browser" });
      const elapsedNs = Number(process.hrtime.bigint() - start);
      times.push(elapsedNs / 1_000_000); // ms
    }

    times.sort((a, b) => a - b);
    const p50 = times[Math.floor(iterations * 0.50)];
    const p95 = times[Math.floor(iterations * 0.95)];
    const p99 = times[Math.floor(iterations * 0.99)];

    console.log(`[V1.7 Memory Benchmark] Retrieval Latency: p50=${(p50 * 1000).toFixed(2)}µs | p95=${(p95 * 1000).toFixed(2)}µs | p99=${(p99 * 1000).toFixed(2)}µs`);

    assert.ok(p50 < 1.0, `p50 retrieval latency must be < 1.0ms, got ${p50}ms`);
    assert.ok(p99 < 5.0, `p99 retrieval latency must be < 5.0ms, got ${p99}ms`);
  });
});
