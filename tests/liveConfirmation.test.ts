import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { LiveCallbacks } from "@google/genai";
import express from "express";
import { WebSocket, WebSocketServer } from "ws";
import { CognitiveRuntime, TaskCritic, ToolExecutor, ToolRegistry } from "../cognition";
import { UnknownAiRuntime } from "../runtime/unknownAiRuntime";
import { attachGeminiLiveHandler } from "../server_live";
import type { ScreenVisionPipeline } from "../server_screenVision";

interface ToolResponseFrame {
  functionResponses: Array<{
    name: string;
    response: { output: Record<string, unknown> };
    id?: string;
  }>;
}

async function waitFor<T>(fn: () => Promise<T | null | undefined> | T | null | undefined, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== null && value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

async function startLiveHarness(confirmationTimeoutMs = 5_000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-live-confirm-"));
  fs.mkdirSync(path.join(dir, "models"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "models", "models.json"),
    JSON.stringify({
      providers: [{ id: "gemini", enabled: true }],
      models: [{ id: "gemini-live-test", modelName: "gemini-3.1-flash-live-preview", enabled: true, capabilities: { liveAudio: true } }],
      selection: { brain: "gemini-live-test", live: "gemini-live-test", vision: "gemini-live-test", background: "gemini-live-test", mode: "balanced" },
    }),
  );

  const agentCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const cognition = new CognitiveRuntime({ dataDir: dir, projectRoot: dir, logger: () => {} });
  await cognition.initialize([]);

  const toolRegistry = new ToolRegistry();
  toolRegistry.registerDesktopTools(["executePowerAction", "runPythonScript", "readFile"]);

  const toolExecutor = new ToolExecutor({
    config: cognition.config,
    registry: toolRegistry,
    handler: async (tool, args) => {
      agentCalls.push({ tool, args });
      return { ok: true, executedTool: tool, args };
    },
    emit: async () => {},
  });

  const runtime = new UnknownAiRuntime({
    dataDir: dir,
    callAgent: async () => ({ ok: true }),
    getSecret: () => undefined,
    setSecret: () => {},
    remember: async () => {},
    recall: async () => [],
  });
  await runtime.initialize();
  (runtime.router.network as unknown as { probe: () => Promise<"online"> }).probe = async () => "online";

  let liveCallbacks: LiveCallbacks | undefined;
  const toolResponses: ToolResponseFrame["functionResponses"] = [];
  const app = express();
  app.use(express.json());
  runtime.registerRoutes(app);

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: "/live" });
  const activeScreenVisionPipelines = new Map<string, ScreenVisionPipeline>();

  attachGeminiLiveHandler(wss, {
    runtime,
    cognition,
    toolRegistry,
    toolExecutor,
    critic: new TaskCritic(),
    desktopTools: new Set(["executePowerAction", "runPythonScript", "readFile"]),
    apiHubTools: new Set<string>(),
    callDesktopAgent: async () => ({ ok: true }),
    processCognitiveEvent: async () => null,
    activeScreenVisionPipelines,
    logCommand: () => {},
    logStartup: () => {},
    logError: () => {},
    getApiKeyOverride: () => "AIzaTestFakeKeyForUnitTest0001",
    confirmationTimeoutMs,
    connectLiveSession: async (params) => {
      liveCallbacks = params.callbacks;
      return {
        sendRealtimeInput: () => {},
        sendClientContent: () => {},
        sendToolResponse: (payload: ToolResponseFrame) => {
          toolResponses.push(...payload.functionResponses);
        },
        close: () => {},
      };
    },
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const clientWs = new WebSocket(`ws://127.0.0.1:${address.port}/live`);
  const wsMessages: Array<Record<string, unknown>> = [];
  clientWs.on("message", (raw) => {
    try {
      wsMessages.push(JSON.parse(String(raw)) as Record<string, unknown>);
    } catch {
      /* ignore non-JSON */
    }
  });
  await new Promise<void>((resolve, reject) => {
    clientWs.once("open", () => resolve());
    clientWs.once("error", reject);
  });
  await waitFor(() => (wsMessages.some((m) => m.type === "status" && m.status === "connected") && liveCallbacks ? liveCallbacks : null));

  const cleanup = async () => {
    clientWs.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    runtime.shutdown();
    await runtime.tasks.flush().catch(() => {});
    await cognition.shutdown().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return {
    baseUrl,
    callbacks: liveCallbacks!,
    toolResponses,
    agentCalls,
    cleanup,
  };
}

test("/live WebSocket gates high-risk tools behind /api/confirmations/:id and blocks self-approval", async () => {
  const h = await startLiveHarness(5_000);
  try {
    // 1. confirmPendingAction is explicitly rejected even if invoked by model
    h.callbacks.onmessage?.({
      toolCall: {
        functionCalls: [{ id: "c-self", name: "confirmPendingAction", args: { confirmation_id: "forged" } }],
      },
    } as never);
    const selfResp = await waitFor(() => h.toolResponses.find((r) => r.id === "c-self"));
    assert.equal(selfResp.response.output.ok, false);
    assert.equal(selfResp.response.output.status, "denied");
    assert.equal(h.agentCalls.length, 0);

    // 2. High-risk tool (executePowerAction) pauses on ConfirmationBroker and executes ONLY after UI approval
    h.callbacks.onmessage?.({
      toolCall: {
        functionCalls: [{ id: "c-power", name: "executePowerAction", args: { action: "shutdown" } }],
      },
    } as never);
    const pendingPower = await waitFor(async () => {
      const list = (await (await fetch(`${h.baseUrl}/api/confirmations`)).json()) as Array<{ id: string; capability: string }>;
      return list.find((c) => c.capability === "POWER_CONTROL") ?? null;
    });
    assert.equal(h.agentCalls.length, 0, "executePowerAction must not execute before confirmation approval");

    const approveRes = await fetch(`${h.baseUrl}/api/confirmations/${pendingPower.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approved: true }),
    });
    assert.equal(approveRes.status, 200);
    const powerResp = await waitFor(() => h.toolResponses.find((r) => r.id === "c-power"));
    assert.equal(powerResp.response.output.status, "succeeded");
    assert.equal(h.agentCalls.length, 1);
    assert.equal(h.agentCalls[0].tool, "executePowerAction");

    // 3. Default "ask" tool (runPythonScript -> RUN_COMMAND) stops safely when user denies
    h.callbacks.onmessage?.({
      toolCall: {
        functionCalls: [{ id: "c-py", name: "runPythonScript", args: { path: "danger.py" } }],
      },
    } as never);
    const pendingRun = await waitFor(async () => {
      const list = (await (await fetch(`${h.baseUrl}/api/confirmations`)).json()) as Array<{ id: string; capability: string }>;
      return list.find((c) => c.capability === "RUN_COMMAND") ?? null;
    });
    await fetch(`${h.baseUrl}/api/confirmations/${pendingRun.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approved: false }),
    });
    const denyResp = await waitFor(() => h.toolResponses.find((r) => r.id === "c-py"));
    assert.equal(denyResp.response.output.ok, false);
    assert.equal(denyResp.response.output.status, "denied");
    assert.equal(denyResp.response.output.via, "ui");
    assert.equal(h.agentCalls.length, 1, "denied script must never execute");

    // 4. Denied capability in PermissionEngine rejects immediately without prompting
    await fetch(`${h.baseUrl}/api/permissions/READ_FILE`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "deny" }),
    });
    h.callbacks.onmessage?.({
      toolCall: {
        functionCalls: [{ id: "c-read", name: "readFile", args: { path: "secret.txt" } }],
      },
    } as never);
    const readResp = await waitFor(() => h.toolResponses.find((r) => r.id === "c-read"));
    assert.equal(readResp.response.output.ok, false);
    assert.equal(readResp.response.output.status, "denied");
    assert.equal(h.agentCalls.length, 1);
  } finally {
    await h.cleanup();
  }
});

test("/live confirmation timeout safely rejects pending high-risk tool without executing", async () => {
  const h = await startLiveHarness(60);
  try {
    h.callbacks.onmessage?.({
      toolCall: {
        functionCalls: [{ id: "c-timeout", name: "runPythonScript", args: { path: "slow.py" } }],
      },
    } as never);
    const timeoutResp = await waitFor(() => h.toolResponses.find((r) => r.id === "c-timeout"));
    assert.equal(timeoutResp.response.output.ok, false);
    assert.equal(timeoutResp.response.output.status, "denied");
    assert.equal(timeoutResp.response.output.via, "timeout");
    assert.equal(h.agentCalls.length, 0);
  } finally {
    await h.cleanup();
  }
});
