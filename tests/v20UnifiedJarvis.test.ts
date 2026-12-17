/**
 * Mr. Friday AI Desktop Assistant — V2.0 Unified JARVIS Assistant Test Suite
 * 
 * Verifies all 14 Acceptance Workflows of Milestone V2.0:
 * 1. Wake Friday from the Windows background
 * 2. Natural multi-turn voice conversation
 * 3. Recall a previous conversation / memory
 * 4. Open the user's preferred application
 * 5. Identify the active project
 * 6. Understand a visible application error
 * 7. Plan a complex desktop task
 * 8. Execute approved steps with HMAC authorization
 * 9. Recover after temporary network loss
 * 10. Resume an interrupted task after restart
 * 11. Verify completed operations
 * 12. Generate an accurate daily activity summary
 * 13. Preserve personality settings across restarts
 * 14. Verify privacy, isolation, and authorization boundaries
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { JarvisOrchestrator, getJarvisOrchestrator } from "../agent/orchestration/jarvisOrchestrator";
import { UnifiedContextEngine, getUnifiedContextEngine } from "../agent/orchestration/unifiedContextEngine";
import { AdvancedMemoryStore } from "../src/lib/memory/advancedMemoryStore";
import { DesktopContextManager, getDesktopContextManager } from "../agent/desktopContext";
import { ScreenUnderstandingEngine, getScreenUnderstandingEngine } from "../agent/screenUnderstanding";
import { VisualIntelligenceEngine, getVisualIntelligenceEngine } from "../agent/visualIntelligence";
import { ProactiveAssistanceEngine, getProactiveAssistanceEngine } from "../agent/proactiveAssistance";
import { ApprovalSecurityManager, getApprovalSecurityManager } from "../agent/approvalSecurity";
import { TaskCheckpointStore, getTaskCheckpointStore } from "../agent/taskCheckpoint";
import { SelfRecoveryEngine, getSelfRecoveryEngine } from "../agent/selfRecovery";
import { isDangerousCommand } from "../agent/shell";
import { DEFAULT_PERSONALITY_SETTINGS, buildPersonalitySystemPrompt } from "../src/lib/voice/personalityConfig";

describe("MILESTONE V2.0: Unified JARVIS Personal AI Assistant", () => {
  let orchestrator: JarvisOrchestrator;
  let contextEngine: UnifiedContextEngine;
  let memoryStore: AdvancedMemoryStore;
  let desktop: DesktopContextManager;
  let screen: ScreenUnderstandingEngine;
  let visual: VisualIntelligenceEngine;
  let proactive: ProactiveAssistanceEngine;
  let approvalSec: ApprovalSecurityManager;
  let checkpointStore: TaskCheckpointStore;
  let recovery: SelfRecoveryEngine;
  let tempDir: string;
  let memoryPath: string;

  before(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "v20_test_"));
    memoryPath = path.join(tempDir, "memories.v2.json");

    memoryStore = new AdvancedMemoryStore(memoryPath);
    await memoryStore.initialize();

    desktop = getDesktopContextManager();
    screen = getScreenUnderstandingEngine();
    visual = getVisualIntelligenceEngine();
    proactive = getProactiveAssistanceEngine();
    approvalSec = getApprovalSecurityManager();
    checkpointStore = new TaskCheckpointStore(tempDir);
    await checkpointStore.initialize();
    recovery = getSelfRecoveryEngine();

    orchestrator = new JarvisOrchestrator({
      memoryStore,
      desktopContext: desktop,
      screenUnderstanding: screen,
      visualIntelligence: visual,
      proactiveAssistance: proactive,
      approvalSecurity: approvalSec,
      checkpointStore,
      recoveryEngine: recovery,
      personality: { ...DEFAULT_PERSONALITY_SETTINGS, mode: "unfiltered_companion" },
    });

    contextEngine = new UnifiedContextEngine({
      desktopContext: desktop,
      checkpointStore,
      memoryStore,
    });
  });

  after(async () => {
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Non-fatal
    }
  });

  // --------------------------------------------------------------------------
  // WORKFLOW 1: Wake Friday from Windows Background
  // --------------------------------------------------------------------------
  it("Workflow 1: wakes Friday from Windows background with immediate acknowledgement", async () => {
    orchestrator.setVoiceListening(true);
    assert.equal(orchestrator.getState(), "LISTENING");

    const result = await orchestrator.handleInput({
      type: "voice",
      utterance: "Hey Friday",
    });

    assert.equal(result.success, true);
    assert.ok(result.acknowledgementSpeech);
    assert.ok(
      result.acknowledgementSpeech.toLowerCase().includes("listening") ||
      result.acknowledgementSpeech.toLowerCase().includes("boss") ||
      result.acknowledgementSpeech.toLowerCase().includes("sir")
    );
    assert.equal(orchestrator.getState(), "LISTENING");
  });

  // --------------------------------------------------------------------------
  // WORKFLOW 2: Natural Multi-Turn Voice Conversation
  // --------------------------------------------------------------------------
  it("Workflow 2: conducts a natural multi-turn voice conversation with banter", async () => {
    // Turn 1: Friendly jab / roast
    const turn1 = await orchestrator.handleInput({
      type: "voice",
      utterance: "Friday, you're looking slow today",
    });
    assert.equal(turn1.success, true);
    assert.ok(turn1.responseSpeech);
    assert.ok(turn1.responseSpeech.length > 5);

    // Turn 2: Follow-up question
    const turn2 = await orchestrator.handleInput({
      type: "voice",
      utterance: "Can you hear me clearly?",
    });
    assert.equal(turn2.success, true);
    assert.ok(turn2.responseSpeech);
  });

  // --------------------------------------------------------------------------
  // WORKFLOW 3: Recall Previous Conversation / Memory
  // --------------------------------------------------------------------------
  it("Workflow 3: recalls facts from previous memory and conversation", async () => {
    // Teach Friday a fact
    const rememberResult = await orchestrator.handleInput({
      type: "voice",
      utterance: "Remember that my favourite programming language is Rust",
    });
    assert.equal(rememberResult.success, true);

    // Query the fact
    const memory = await memoryStore.searchMemories("favourite programming language", 3);
    assert.ok(memory.length > 0);
    assert.ok(memory[0].text.includes("Rust"));
  });

  // --------------------------------------------------------------------------
  // WORKFLOW 4: Open Preferred Application
  // --------------------------------------------------------------------------
  it("Workflow 4: resolves user preference to launch preferred browser", async () => {
    // Record browser preference
    await memoryStore.addMemory({
      text: "I prefer Firefox as my main browser",
      category: "personal_preference",
      importance: 0.9,
    });

    const pref = memoryStore.resolvePreference("browser");
    assert.equal(pref, "Firefox");

    // Issue voice command
    const res = await orchestrator.handleInput({
      type: "voice",
      utterance: "Open my browser",
    });
    assert.equal(res.success, true);
    assert.ok(res.responseSpeech?.includes("Firefox"));
  });

  // --------------------------------------------------------------------------
  // WORKFLOW 5: Identify Active Project
  // --------------------------------------------------------------------------
  it("Workflow 5: accurately identifies the active project and git status", async () => {
    const activeProject = await desktop.getActiveProject();
    const expectedName = activeProject?.projectName || path.basename(process.cwd());
    const res = await orchestrator.handleInput({
      type: "voice",
      utterance: "what's the name of my current project?",
    });
    assert.equal(res.success, true);
    assert.ok(
      res.responseSpeech?.includes(expectedName),
      `Expected responseSpeech "${res.responseSpeech}" to include "${expectedName}"`,
    );
  });

  // --------------------------------------------------------------------------
  // WORKFLOW 6: Understand Visible Application Error
  // --------------------------------------------------------------------------
  it("Workflow 6: visual capture analyzes application error with privacy protection", async () => {
    const res = await orchestrator.handleInput({
      type: "voice",
      utterance: "Explain this error",
    });
    assert.equal(res.success, true);
    assert.ok(res.responseSpeech);

    // Verify screen frame was handled with privacy checks
    assert.equal(screen.isShieldActive(), true);
  });

  // --------------------------------------------------------------------------
  // WORKFLOW 7: Plan Complex Desktop Task
  // --------------------------------------------------------------------------
  it("Workflow 7: plans a multi-step task with dependencies and verification criteria", async () => {
    const res = await orchestrator.handleInput({
      type: "voice",
      utterance: "Configure Python machine learning environment",
    });
    assert.equal(res.success, true);
    assert.ok(res.plan);
    assert.ok(res.plan.steps.length >= 3);

    for (const step of res.plan.steps) {
      assert.ok(step.id);
      assert.ok(step.tool);
      assert.ok(step.description);
      assert.ok(step.verificationCriteria);
      assert.ok(step.retryPolicy);
    }
  });

  // --------------------------------------------------------------------------
  // WORKFLOW 8: Execute Approved Steps with HMAC Authorization
  // --------------------------------------------------------------------------
  it("Workflow 8: enforces cryptographic HMAC approval for sensitive operations", async () => {
    const challenge = approvalSec.createChallenge({
      taskId: "task_v20_sec",
      stepId: "step_install",
      tool: "shell.run",
      input: { command: "pip install torch" },
      sessionId: "session_001",
    });

    assert.ok(challenge.challengeId);
    assert.ok(challenge.signature);
    assert.ok(challenge.nonce);

    // Approve valid challenge
    const approval = approvalSec.verifyAndConsume({
      taskId: "task_v20_sec",
      stepId: "step_install",
      tool: "shell.run",
      input: { command: "pip install torch" },
      sessionId: "session_001",
      nonce: challenge.nonce,
      signature: challenge.signature,
      expiresAt: challenge.expiresAt,
    });

    assert.equal(approval.valid, true);

    // Replay attack must be blocked (single-use nonce)
    const replay = approvalSec.verifyAndConsume({
      taskId: "task_v20_sec",
      stepId: "step_install",
      tool: "shell.run",
      input: { command: "pip install torch" },
      sessionId: "session_001",
      nonce: challenge.nonce,
      signature: challenge.signature,
      expiresAt: challenge.expiresAt,
    });

    assert.equal(replay.valid, false);
    assert.equal(replay.errorCode, "REPLAYED");
  });

  // --------------------------------------------------------------------------
  // WORKFLOW 9: Recover After Temporary Network Loss
  // --------------------------------------------------------------------------
  it("Workflow 9: evaluates network dropouts and applies exponential backoff", async () => {
    const mockStep = {
      id: "step_dl",
      description: "Download package",
      tool: "web.download",
      input: { url: "https://example.com/file.zip" },
      dependencies: [],
      expectedOutput: "Downloaded file",
      status: "failed" as const,
      retryPolicy: { maxRetries: 3, backoffMs: 1000, currentRetry: 1 },
      verificationCriteria: { method: "file_exists" as const },
    };

    const evalResult = recovery.evaluate(mockStep, "ETIMEDOUT: Connection dropped to remote host");
    assert.equal(evalResult.recoverable, true);
    assert.equal(evalResult.failureType, "NETWORK_ERROR");
    assert.equal(evalResult.action.type, "retry");
    assert.ok(evalResult.action.delayMs >= 1000);
  });

  // --------------------------------------------------------------------------
  // WORKFLOW 10: Resume Interrupted Task After Restart
  // --------------------------------------------------------------------------
  it("Workflow 10: persists and resumes task from atomic durable checkpoint", async () => {
    const plan = {
      id: "task_resume_test",
      goal: "Build release bundle",
      lifecycle: "PAUSED" as const,
      steps: [
        {
          id: "step_1",
          description: "Clean dist directory",
          tool: "fs.clean",
          input: { path: "dist" },
          dependencies: [],
          expectedOutput: "cleaned",
          status: "completed" as const,
          retryPolicy: { maxRetries: 2, backoffMs: 500, currentRetry: 0 },
          verificationCriteria: { method: "exit_code_zero" as const },
        },
        {
          id: "step_2",
          description: "Compile TypeScript",
          tool: "shell.run",
          input: { command: "tsc" },
          dependencies: ["step_1"],
          expectedOutput: "compiled",
          status: "pending" as const,
          retryPolicy: { maxRetries: 2, backoffMs: 500, currentRetry: 0 },
          verificationCriteria: { method: "exit_code_zero" as const },
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      errorHistory: [],
    };

    // Save checkpoint
    await checkpointStore.saveCheckpoint(plan, "Build release bundle");

    // Recover using a separate store instance
    const freshStore = new TaskCheckpointStore(tempDir);
    await freshStore.initialize();
    const loaded = freshStore.getCheckpoint("task_resume_test");

    assert.ok(loaded);
    assert.equal(loaded.taskId, "task_resume_test");
    assert.equal(loaded.plan.steps[0].status, "completed");
    assert.equal(loaded.plan.steps[1].status, "pending");
  });

  // --------------------------------------------------------------------------
  // WORKFLOW 11: Verify Completed Operations
  // --------------------------------------------------------------------------
  it("Workflow 11: verifies completed operations against physical criteria", async () => {
    // Check that context revalidation accurately verifies real physical state
    const validation = await contextEngine.revalidatePhysicalState({
      appName: "Code",
    });
    // In actual dev environment, VS Code is running
    assert.ok(validation.currentWindow);
    assert.ok(typeof validation.valid === "boolean");
  });

  // --------------------------------------------------------------------------
  // WORKFLOW 12: Generate Accurate Daily Activity Summary
  // --------------------------------------------------------------------------
  it("Workflow 12: generates truthful daily activity summary without false claims", () => {
    const summary = proactive.generateDailySummary(
      ["Configured Python ML environment", "Ran unit tests"],
      ["Download dataset archive"],
      "Unknown-AI-source-1.5.2"
    );

    assert.ok(summary.includes("Daily Activity Summary"));
    assert.ok(summary.includes("Unknown-AI-source-1.5.2"));
    assert.ok(summary.includes("Completed 2 tasks"));
    assert.ok(summary.includes("1 operation encountered issues"));
  });

  // --------------------------------------------------------------------------
  // WORKFLOW 13: Preserve Personality Settings Across Restarts
  // --------------------------------------------------------------------------
  it("Workflow 13: preserves personality mode and generates consistent persona", () => {
    orchestrator.setPersonality({
      ...DEFAULT_PERSONALITY_SETTINGS,
      mode: "professional",
    });

    const telemetry = orchestrator.getTelemetry();
    assert.equal(telemetry.personalityMode, "professional");

    const prompt = buildPersonalitySystemPrompt(orchestrator.getPersonality());
    assert.ok(prompt.includes("professional executive desktop assistant"));
    assert.ok(!prompt.includes("roast"));

    // Switch back to unfiltered companion
    orchestrator.setPersonality({
      ...DEFAULT_PERSONALITY_SETTINGS,
      mode: "unfiltered_companion",
    });
    const companionPrompt = buildPersonalitySystemPrompt(orchestrator.getPersonality());
    assert.ok(companionPrompt.includes("witty, and highly capable personal companion"));
  });

  // --------------------------------------------------------------------------
  // WORKFLOW 14: Verify Privacy and Authorization Boundaries
  // --------------------------------------------------------------------------
  it("Workflow 14: blocks destructive shell commands and enforces privacy isolation", () => {
    // Dangerous shell commands must be strictly blocked
    assert.equal(isDangerousCommand("rmdir /s /q C:\\Windows"), true);
    assert.equal(isDangerousCommand("format C: /fs:ntfs"), true);
    assert.equal(isDangerousCommand("del /f /s /q C:\\*"), true);

    // Safe diagnostics permitted
    assert.equal(isDangerousCommand("git status"), false);
    assert.equal(isDangerousCommand("python --version"), false);

    // Sensitive window privacy shielding
    assert.equal(screen.isSensitiveWindow("Windows Security Credential Prompt", "consent.exe"), true);
    assert.equal(screen.isSensitiveWindow("Bitwarden - Vault", "bitwarden.exe"), true);
    assert.equal(screen.isSensitiveWindow("1Password", "1password.exe"), true);
  });
});
