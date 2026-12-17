import type { FunctionCall } from "@google/genai";
import type { WebSocket } from "ws";
import type { CognitiveRuntime, TaskCritic, ToolExecutor, ToolRegistry } from "./cognition";
import type { UnknownAiRuntime } from "./runtime/unknownAiRuntime";
import { permissionForDirectTool } from "./server_live_tools";
import { loadMemories, saveMemories } from "./server_memory";
import type { ScreenVisionPipeline } from "./server_screenVision";
import type { Memory } from "./src/lib/memoryTypes";
import { handleLiveAgentTool, LIVE_AGENT_TOOL_NAMES } from "./voice/liveAgentTools";

export interface LiveToolSession {
  sendToolResponse(payload: {
    functionResponses: Array<{
      name: string;
      response: { output: unknown };
      id?: string;
    }>;
  }): void;
}

export interface LiveToolDispatchContext {
  connectionId: string;
  session: LiveToolSession;
  clientWs: WebSocket;
  runtime: UnknownAiRuntime;
  cognition: CognitiveRuntime;
  toolRegistry: ToolRegistry;
  toolExecutor: ToolExecutor;
  critic: TaskCritic;
  desktopTools: ReadonlySet<string>;
  apiHubTools: ReadonlySet<string>;
  screenVision: ScreenVisionPipeline | null;
  confirmationTimeoutMs?: number;
  processCognitiveEvent: (event: Parameters<CognitiveRuntime["process"]>[0]) => Promise<unknown>;
  logCommand: (message: string) => void;
}

function sendToolReply(
  session: LiveToolSession,
  toolName: string,
  id: string | undefined,
  output: unknown,
): void {
  try {
    session.sendToolResponse({
      functionResponses: [{
        name: toolName,
        response: { output },
        id,
      }],
    });
  } catch {
    /* session replaced or closed */
  }
}

/**
 * Route one Gemini Live function call through unified permissions, risk assessment,
 * real user confirmation, and backend tool execution.
 */
export async function dispatchLiveToolCall(
  fc: FunctionCall,
  ctx: LiveToolDispatchContext,
): Promise<void> {
  const toolName = typeof fc.name === "string" ? fc.name.trim() : "";
  if (!toolName) return;

  const {
    connectionId,
    session,
    clientWs,
    runtime,
    cognition,
    toolRegistry,
    toolExecutor,
    critic,
    desktopTools,
    apiHubTools,
    screenVision,
    confirmationTimeoutMs = 60_000,
    processCognitiveEvent,
    logCommand,
  } = ctx;

  console.log(`[Function Call]: ${toolName} keys=[${Object.keys((fc.args || {}) as object).join(",")}]`);

  if (LIVE_AGENT_TOOL_NAMES.has(toolName)) {
    let output: Record<string, unknown>;
    try {
      output = await handleLiveAgentTool(runtime, toolName, (fc.args || {}) as Record<string, unknown>);
    } catch (error) {
      output = { error: error instanceof Error ? error.message : String(error) };
    }
    sendToolReply(session, toolName, fc.id, output);
    return;
  }

  if (toolName === "saveCustomMemory") {
    try {
      const args = (fc.args || {}) as Record<string, unknown>;
      const category = typeof args.category === "string" ? (args.category as Memory["category"]) : undefined;
      const text = typeof args.text === "string" ? args.text : undefined;
      if (category && text) {
        const mList = await loadMemories();
        const timestamp = new Date().toISOString();
        const newMemory: Memory = {
          id: Math.random().toString(36).substring(2, 11),
          category,
          text,
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        mList.push(newMemory);
        await saveMemories(mList);
        await cognition.memories.importLegacy(mList);
        await processCognitiveEvent({
          type: "memory.created",
          source: "memory",
          importance: 0.7,
          correlationId: connectionId,
          metadata: { connectionId, memoryId: newMemory.id, text: newMemory.text },
        });

        clientWs.send(JSON.stringify({ type: "memory_sync", memories: mList }));
        sendToolReply(session, toolName, fc.id, {
          result: "Memory successfully captured and persisted in connections core.",
        });
      } else {
        sendToolReply(session, toolName, fc.id, {
          ok: false,
          error: "saveCustomMemory requires both category and text.",
        });
      }
    } catch (err: unknown) {
      console.error("saveCustomMemory execution failure:", err);
      sendToolReply(session, toolName, fc.id, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (toolName === "confirmPendingAction") {
    sendToolReply(session, toolName, fc.id, {
      ok: false,
      status: "denied",
      error: "confirmPendingAction is disabled. High-risk actions require direct user approval in the app UI.",
    });
    return;
  }

  if (desktopTools.has(toolName) || apiHubTools.has(toolName)) {
    const args = (fc.args || {}) as Record<string, unknown>;
    const projectRoot = process.env.UNKNOWN_AI_APP_ROOT || process.cwd();
    const { capability, context: permissionContext } = permissionForDirectTool(toolName, args);
    const verdict = runtime.permissions.check(capability, permissionContext);
    const riskLevel = toolRegistry.assessRisk(toolName, args, projectRoot);

    if (verdict.decision === "deny") {
      logCommand(`BLOCKED permission deny tool=${toolName} cap=${capability}`);
      sendToolReply(session, toolName, fc.id, {
        ok: false,
        status: "denied",
        capability,
        error: verdict.reason || `Permission denied for ${capability}.`,
      });
      return;
    }

    if (verdict.decision === "ask" || riskLevel >= 3) {
      const summaryTarget = permissionContext.path
        ? ` on ${permissionContext.path}`
        : permissionContext.domain
          ? ` (${permissionContext.domain})`
          : "";
      const { answer } = runtime.confirmations.request(
        {
          taskId: `live:${connectionId}`,
          capability,
          title: `Confirm ${toolName}`,
          description: `Unknown AI wants to run ${toolName}${summaryTarget}.`,
          details: {
            tool: toolName,
            capability,
            riskLevel,
            policy: verdict.decision,
            reason: verdict.reason,
            ...(permissionContext.path ? { path: permissionContext.path } : {}),
            ...(permissionContext.domain ? { domain: permissionContext.domain } : {}),
          },
          allowRemember: !verdict.locked && capability !== "POWER_CONTROL" && capability !== "DELETE_FILE",
        },
        { timeoutMs: confirmationTimeoutMs },
      );
      const resolution = await answer;
      if (!resolution.approved) {
        logCommand(`REJECTED live confirmation tool=${toolName} via=${resolution.via}`);
        sendToolReply(session, toolName, fc.id, {
          ok: false,
          status: "denied",
          capability,
          via: resolution.via,
          error: resolution.via === "timeout"
            ? "Confirmation timed out without user approval."
            : `User rejected ${toolName}.`,
        });
        return;
      }
      if (resolution.remember === "session") {
        runtime.permissions.grantForSession(capability, permissionContext);
      }
    }

    console.log(`[UNKNOWN AI Tool] Executing verified ${toolName} (cap=${capability}, risk=${riskLevel})...`);
    const execution = await toolExecutor.execute(toolName, args, {
      correlationId: `${connectionId}:${fc.id}`,
      projectRoot,
      confirmed: true,
    });
    const verification = critic.verifyToolResult(execution);
    let output: Record<string, unknown> = { ...execution, verification };

    // Screen-vision side-channel: inject returned JPEG frame directly into the multimodal session.
    if (screenVision && (toolName === "takeScreenshot" || toolName === "viewScreen")) {
      const result = (execution as { result?: unknown })?.result;
      const payload = result && typeof result === "object" ? (result as Record<string, unknown>) : null;
      const image = payload && typeof payload.image_base64 === "string" ? payload.image_base64 : "";
      if (image) {
        const safePayload = { ...payload };
        delete safePayload.image_base64;
        output = {
          ...output,
          result: { ...safePayload, image_attached_to_vision_context: true },
        };
        const injected = screenVision.injectFrame({
          ok: true,
          imageBase64: image,
          mimeType: typeof payload?.image_mime === "string" ? payload.image_mime : "image/jpeg",
          width: Number(payload?.width) || 0,
          height: Number(payload?.height) || 0,
          activeWindow: typeof payload?.active_window === "string" ? payload.active_window : null,
          source: toolName === "viewScreen" ? "viewScreen" : "takeScreenshot",
          capturedAt: Date.now(),
        });
        if (injected) {
          logCommand(`SCREEN_VISION Frame injected from ${toolName} (${payload?.width || "?"}x${payload?.height || "?"}).`);
          console.log(`[ScreenVision] Frame injected from ${toolName} (${payload?.width || "?"}x${payload?.height || "?"}).`);
        }
      } else if (toolName === "viewScreen" || (fc.args as Record<string, unknown> | undefined)?.include_image) {
        logCommand(`SCREEN_VISION ${toolName} did not return image bytes; model will rely on text.`);
      }
    }

    sendToolReply(session, toolName, fc.id, output);
    return;
  }

  clientWs.send(JSON.stringify({
    type: "toolCall",
    callId: fc.id,
    name: toolName,
    args: fc.args,
  }));
}
