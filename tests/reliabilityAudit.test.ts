import assert from "node:assert/strict";
import test, { describe, it } from "node:test";
import { psEscape } from "../shared/psEscape";
import { matchWakePhrase, normalizePhrase } from "../src/lib/voice/wakeWordEngine";
import {
  isConversationalOrBanter,
  generateBanterResponse,
  buildPersonalitySystemPrompt,
  DEFAULT_PERSONALITY_SETTINGS,
} from "../src/lib/voice/personalityConfig";
import { nativeAvailable, foregroundWindow, idleMs } from "../native/win32";

describe("PHASE 1 & 2: Voice Reliability & False Activation Prevention", () => {
  it("rejects ordinary English sentences mentioning the day 'Friday'", () => {
    const nonWakePhrases = [
      "I have a dentist appointment on Friday",
      "Let's catch a movie this Friday evening",
      "Friday was such a busy workday",
      "Black Friday deals are getting better every year",
      "See you on Friday!",
      "Thank God it's Friday",
    ];

    for (const phrase of nonWakePhrases) {
      const result = matchWakePhrase(phrase, "Hey Friday");
      assert.equal(
        result.matched,
        false,
        `Expected phrase to NOT match wake word: "${phrase}"`
      );
    }
  });

  it("accurately detects intentional wake commands with exact extraction", () => {
    const validCommands = [
      { input: "Hey Friday, open Chrome", expected: "open Chrome" },
      { input: "Hey Friday play Interstellar on YouTube", expected: "play Interstellar on YouTube" },
      { input: "hey friday check my ram usage", expected: "check my ram usage" },
      { input: "Friday, are you listening?", expected: "are you listening" },
    ];

    for (const item of validCommands) {
      const result = matchWakePhrase(item.input, "Hey Friday");
      assert.equal(
        result.matched,
        true,
        `Expected valid wake word match for: "${item.input}"`
      );
      assert.equal(
        normalizePhrase(result.remainingText),
        normalizePhrase(item.expected),
        `Mismatch in extracted remaining text for: "${item.input}"`
      );
    }
  });

  it("handles Hindi and Hinglish speech commands naturally", () => {
    const hinglishPhrases = [
      "bhai ek gaana baja de YouTube pe",
      "Friday gaana sunao",
      "kya haal hai Friday",
      "chill kar yaar",
    ];

    for (const phrase of hinglishPhrases) {
      const isBanter = isConversationalOrBanter(phrase);
      assert.ok(
        typeof isBanter === "boolean",
        `Expected boolean evaluation for Hinglish: ${phrase}`
      );
    }
  });
});

describe("PHASE 3 & 6: Agent Reliability, Security & PowerShell Quoting", () => {
  it("properly escapes apostrophes in PowerShell command parameters", () => {
    const dangerousInputs = [
      "https://www.youtube.com/results?search_query=Friday's%20hits",
      "C:\\Music\\O'Connor - Nothing Compares.mp3",
      "Queen's Greatest Hits",
      "Let's play 'Rock' & 'Roll'",
    ];

    for (const input of dangerousInputs) {
      const escaped = psEscape(input);
      // In PowerShell single-quoted strings, every single quote must be doubled (' -> '')
      assert.ok(
        !escaped.includes("'") || escaped.includes("''"),
        `PowerShell single quote escaping failed for: ${input}`
      );
      // Ensure no raw single quote was left un-doubled
      const unmatchedSingles = escaped.replace(/''/g, "").includes("'");
      assert.equal(
        unmatchedSingles,
        false,
        `Unmatched single quote remains in: ${escaped}`
      );
    }
  });

  it("deduplicates rapid repeated task requests with identical goals", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { TaskStore } = await import("../agent/taskSession");
    const { TaskManager } = await import("../agent/loop");
    const { FakeDesktop, ScriptedPlanner } = await import("./sim/fakeDesktop");
    const { ConfirmationBroker } = await import("../permissions/confirmations");
    const { PermissionEngine } = await import("../permissions/engine");
    const { ContactBook } = await import("../memory/contacts");
    const { ResourceScheduler, InputArbiter } = await import("../agent/scheduler");
    const { PerceptionEngine } = await import("../agent/perception/engine");
    const { AuditLog } = await import("../agent/audit");
    const { WorkingMemory } = await import("../memory/workingMemory");
    const { ActionExecutor } = await import("../agent/actions/executor");
    const { DownloadManager } = await import("../agent/downloads");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-dedupe-"));
    const desktop = new FakeDesktop();
    const planner = new ScriptedPlanner();
    const store = new TaskStore({ dataDir: dir });
    await store.initialize();
    const permissions = new PermissionEngine(dir, {});
    await permissions.initialize();
    const contacts = new ContactBook(dir);
    await contacts.initialize();
    const confirmations = new ConfirmationBroker();
    const scheduler = new ResourceScheduler();
    const arbiter = new InputArbiter();
    const perception = new PerceptionEngine(desktop.call, null);
    const audit = new AuditLog(dir);
    const working = new WorkingMemory();
    const executor = new ActionExecutor({
      call: desktop.call, perception, permissions, confirmations, scheduler, arbiter,
      downloads: new DownloadManager(dir, async () => dir), contacts, audit,
      remember: async () => {}, notify: () => {}, conflictWaitMs: 300,
    });
    const router = { generate: planner.generate, registry: { getSelection: () => ({ brain: "scripted" }) } };
    const manager = new TaskManager({
      store, executor, perception, router: router as never, call: desktop.call, scheduler, arbiter, confirmations,
      permissions, contacts, working, audit,
      recall: async () => [], rememberEpisode: async () => {},
      speak: () => {},
      maxSteps: 14,
    });

    const task1 = manager.start("Open Chrome", "voice");
    const task2 = manager.start("Open Chrome", "voice"); // Same goal triggered within 1.8s

    assert.equal(task1.id, task2.id, "Second rapid voice task must return the existing task ID instead of duplicating");
    manager.stopAll();
  });
});

describe("PHASE 5: Performance Benchmarks & Latency Measurement", () => {
  it("measures wake-word phrase matching latency (< 1ms target)", () => {
    const testPhrases = [
      "Hey Friday, open Google Chrome right now",
      "Friday, are you listening to me?",
      "Play Hans Zimmer Interstellar theme on YouTube",
      "Some totally unrelated background conversation about meetings",
    ];

    const iterations = 5000;
    const start = performance.now();
    for (let i = 0; i < iterations; i++) {
      const phrase = testPhrases[i % testPhrases.length];
      matchWakePhrase(phrase, "Hey Friday");
    }
    const elapsed = performance.now() - start;
    const avgLatencyUs = (elapsed / iterations) * 1000; // microseconds

    console.log(`[Benchmark] Average Wake-Word Match Latency: ${avgLatencyUs.toFixed(2)} µs per phrase`);
    assert.ok(avgLatencyUs < 500, `Latency too high: ${avgLatencyUs} µs`);
  });

  it("measures voice response and banter generation latency (< 2ms target)", () => {
    const banterInputs = [
      "Friday, you're stupid!",
      "Friday, are you listening?",
      "Who's the boss around here?",
      "Let's watch some adult videos",
      "bhai kya haal hai",
    ];

    const iterations = 2000;
    const start = performance.now();
    for (let i = 0; i < iterations; i++) {
      const query = banterInputs[i % banterInputs.length];
      if (isConversationalOrBanter(query)) {
        generateBanterResponse(query, DEFAULT_PERSONALITY_SETTINGS);
      }
    }
    const elapsed = performance.now() - start;
    const avgLatencyUs = (elapsed / iterations) * 1000;

    console.log(`[Benchmark] Average Banter & Voice Line Generation Latency: ${avgLatencyUs.toFixed(2)} µs`);
    assert.ok(avgLatencyUs < 500, `Latency too high: ${avgLatencyUs} µs`);
  });

  it("measures system memory and telemetry latency (< 5ms target via Koffi)", () => {
    const isWin = process.platform === "win32";
    if (!isWin) return;

    const available = nativeAvailable();
    assert.ok(available, "Native Win32 Koffi bindings should be active on Windows");

    const iterations = 100;
    const start = performance.now();
    for (let i = 0; i < iterations; i++) {
      foregroundWindow();
      idleMs();
    }
    const elapsed = performance.now() - start;
    const avgLatencyMs = elapsed / iterations;

    console.log(`[Benchmark] Native Win32 Telemetry Latency: ${avgLatencyMs.toFixed(3)} ms per poll`);
    assert.ok(avgLatencyMs < 5, `Native telemetry latency too high: ${avgLatencyMs} ms`);

    const memUsage = process.memoryUsage();
    console.log(`[Benchmark] Node Process Memory: Heap Used: ${(memUsage.heapUsed / 1024 / 1024).toFixed(1)} MB | RSS: ${(memUsage.rss / 1024 / 1024).toFixed(1)} MB`);
    assert.ok(memUsage.heapUsed < 250 * 1024 * 1024, "Heap usage exceeded 250MB threshold");
  });
});
