import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { ApprovalSecurityManager } from "../agent/approvalSecurity";
import { type MultiStepPlan } from "../agent/planTypes";
import { classifyCommand, runCommand } from "../agent/shell";
import { ModelRegistry } from "../models/registry";
import type { ModelProvider, ProviderConfig } from "../models/types";
import { PermissionEngine } from "../permissions/engine";
import { UnknownAiRuntime } from "../runtime/unknownAiRuntime";
import { parseHtml } from "../agent/webFetch";
import { ZipArchive } from "../character_import/zip";
import { ToolRegistry } from "../cognition/toolRegistry";
import { redactText } from "../shared/redact";
import {
  assertSafeExternalUrl,
  isAuthorizedLocalHttpOrigin,
  isPrivateAddress,
  parseSafeWebLaunchUrl,
  readResponseTextWithLimit,
  timingSafeEqualToken,
  validateNativeFallbackPath,
} from "../shared/netSafety";

test("isAuthorizedLocalHttpOrigin blocks DNS rebinding and unauthenticated Origin: null CSRF", () => {
  const secret = "a".repeat(64);
  assert.equal(
    isAuthorizedLocalHttpOrigin({ host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" }),
    true,
  );
  assert.equal(
    isAuthorizedLocalHttpOrigin({ host: "localhost:3000", origin: "" }),
    true,
  );
  assert.equal(
    isAuthorizedLocalHttpOrigin({ host: "evil.com", origin: "http://127.0.0.1:3000" }),
    false,
  );
  assert.equal(
    isAuthorizedLocalHttpOrigin({ host: "127.0.0.1:3000", origin: "https://evil.example" }),
    false,
  );
  // Cross-port localhost origins must be rejected unless authenticated with the internal token.
  assert.equal(
    isAuthorizedLocalHttpOrigin({ host: "127.0.0.1:47130", origin: "http://localhost:5173", expectedInternalToken: secret }),
    false,
  );
  assert.equal(
    isAuthorizedLocalHttpOrigin({ host: "127.0.0.1:47130", origin: "http://127.0.0.1:8080" }),
    false,
  );
  assert.equal(
    isAuthorizedLocalHttpOrigin({
      host: "127.0.0.1:47130",
      origin: "http://localhost:5173",
      internalTokenHeader: secret,
      expectedInternalToken: secret,
    }),
    true,
  );
  // Sandboxed iframes send Origin: null — must be rejected without internal token.
  assert.equal(
    isAuthorizedLocalHttpOrigin({ host: "127.0.0.1:3000", origin: "null", expectedInternalToken: secret }),
    false,
  );
  assert.equal(
    isAuthorizedLocalHttpOrigin({
      host: "127.0.0.1:3000",
      origin: "null",
      internalTokenHeader: "wrong",
      expectedInternalToken: secret,
    }),
    false,
  );
  assert.equal(
    isAuthorizedLocalHttpOrigin({
      host: "127.0.0.1:3000",
      origin: "null",
      internalTokenHeader: secret,
      expectedInternalToken: secret,
    }),
    true,
  );
  assert.equal(timingSafeEqualToken(secret, secret), true);
  assert.equal(timingSafeEqualToken(secret.slice(0, 10), secret), false);
});

test("parseSafeWebLaunchUrl enforces http/https protocols and rejects credentials", () => {
  assert.equal(parseSafeWebLaunchUrl("example.com"), "https://example.com/");
  assert.equal(parseSafeWebLaunchUrl("localhost:8080/ok"), "https://localhost:8080/ok");
  assert.equal(parseSafeWebLaunchUrl("http://docs.python.org/3/"), "http://docs.python.org/3/");
  assert.throws(() => parseSafeWebLaunchUrl("javascript:alert(1)"));
  assert.throws(() => parseSafeWebLaunchUrl("file:///C:/Windows/System32/cmd.exe"));
  assert.throws(() => parseSafeWebLaunchUrl("https://user:pass@example.com"));
  assert.throws(() => parseSafeWebLaunchUrl("https://example.com -ArgumentList calc"));
});

test("POST /api/tasks/:id/approve-step mandates valid HMAC challenge and blocks replay", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-sec-approve-"));
  const runtime = new UnknownAiRuntime({
    dataDir,
    callAgent: async () => ({ ok: true, result: {} }),
    getSecret: () => undefined,
    setSecret: () => {},
    remember: async () => {},
    recall: async () => [],
  });
  await runtime.initialize();
  const app = express();
  app.use(express.json());
  runtime.registerRoutes(app);
  const server = app.listen(0, "127.0.0.1");

  try {
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    const nowIso = new Date().toISOString();
    const plan: MultiStepPlan = {
      id: "plan-sec-1",
      goal: "Run risky command",
      lifecycle: "AWAITING_APPROVAL",
      createdAt: nowIso,
      updatedAt: nowIso,
      errorHistory: [],
      steps: [
        {
          id: "step_1",
          description: "Delete temporary folder",
          tool: "shell.run",
          input: { command: "echo hi" },
          dependencies: [],
          expectedOutput: "ok",
          status: "awaiting_approval",
          retryPolicy: { maxRetries: 1, backoffMs: 100, currentRetry: 0 },
          verificationCriteria: { method: "exit_code_zero" },
          requiresApproval: true,
        },
      ],
    };
    // Register plan into runtime activePlans via POST /api/tasks.
    const createdRes = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ goal: "Test security", plan }),
    });
    const createdTask = (await createdRes.json()) as { id: string };
    // Halt background autonomous runner so test asserts purely on HTTP approval gate.
    runtime.emergencyStop("test_cleanup");

    // 1. Omitting cryptographic challenge fields must return 403 (never bypass HMAC).
    const unauthRes = await fetch(`${base}/api/tasks/${createdTask.id}/approve-step`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stepId: "step_1" }),
    });
    assert.equal(unauthRes.status, 403);

    // 2. Fetch signed challenge for session_a.
    const chRes = await fetch(`${base}/api/tasks/${createdTask.id}/approval-challenge?stepId=step_1&sessionId=session_a`);
    const challenge = (await chRes.json()) as { signature: string; nonce: string; expiresAt: number };
    assert.ok(challenge.signature && challenge.nonce && challenge.expiresAt);

    // 3. Forged signature must fail with 403.
    const forgedRes = await fetch(`${base}/api/tasks/${createdTask.id}/approve-step`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        stepId: "step_1",
        sessionId: "session_a",
        nonce: challenge.nonce,
        expiresAt: challenge.expiresAt,
        signature: "0".repeat(64),
      }),
    });
    assert.equal(forgedRes.status, 403);

    // 4. Valid challenge succeeds once, then single-use nonce replay is rejected with 403.
    const validRes = await fetch(`${base}/api/tasks/${createdTask.id}/approve-step`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        stepId: "step_1",
        sessionId: "session_a",
        nonce: challenge.nonce,
        expiresAt: challenge.expiresAt,
        signature: challenge.signature,
      }),
    });
    assert.equal(validRes.status, 200);

    const replayRes = await fetch(`${base}/api/tasks/${createdTask.id}/approve-step`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        stepId: "step_1",
        sessionId: "session_a",
        nonce: challenge.nonce,
        expiresAt: challenge.expiresAt,
        signature: challenge.signature,
      }),
    });
    assert.equal(replayRes.status, 403);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    runtime.shutdown();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

test("Python desktop agent enforces UNKNOWN_AI_INTERNAL_TOKEN on /execute, /observe, /tools, /shutdown and avoids shell=True", async (t) => {
  const venvPy = path.join(process.cwd(), "desktop_agent", ".venv", "Scripts", "python.exe");
  if (!fs.existsSync(venvPy)) {
    t.skip("desktop_agent/.venv Python not present");
    return;
  }

  for (const file of fs.readdirSync(path.join(process.cwd(), "desktop_agent"))) {
    if (!file.startsWith("tools_") || !file.endsWith(".py")) continue;
    const src = fs.readFileSync(path.join(process.cwd(), "desktop_agent", file), "utf8");
    assert.equal(/shell\s*=\s*True/.test(src), false, `Unexpected shell=True in desktop_agent/${file}`);
    assert.equal(/os\.system\s*\(/.test(src), false, `Unexpected os.system in desktop_agent/${file}`);
  }

  const port = await getFreePort();
  const token = "unit-secret-token";
  const agentProc = spawn(
    venvPy,
    ["-m", "uvicorn", "desktop_agent.main:app", "--host", "127.0.0.1", "--port", String(port)],
    {
      cwd: process.cwd(),
      env: { ...process.env, UNKNOWN_AI_INTERNAL_TOKEN: token },
      windowsHide: true,
      stdio: "ignore",
    },
  );

  const base = `http://127.0.0.1:${port}`;
  try {
    const deadline = Date.now() + 15_000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${base}/health`);
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {
        /* waiting for uvicorn boot */
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(ready, true, "Expected Python desktop_agent uvicorn server to become healthy");

    const healthJson = (await (await fetch(`${base}/health`)).json()) as { status?: string; tools?: unknown };
    assert.equal(healthJson.status, "ok");
    assert.equal("tools" in healthJson, false, "/health must not expose full tools list without auth");

    assert.equal((await fetch(`${base}/tools`)).status, 401);
    assert.equal((await fetch(`${base}/observe`)).status, 401);
    assert.equal(
      (
        await fetch(`${base}/execute`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tool: "systemInfo", args: {} }),
        })
      ).status,
      401,
    );
    assert.equal((await fetch(`${base}/shutdown`, { method: "POST" })).status, 401);

    const authHeaders = { "x-unknown-ai-token": token };
    const toolsRes = await fetch(`${base}/tools`, { headers: authHeaders });
    assert.equal(toolsRes.status, 200);
    const toolsJson = (await toolsRes.json()) as { count: number };
    assert.ok(toolsJson.count >= 88);

    const execRes = await fetch(`${base}/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders },
      body: JSON.stringify({ tool: "systemInfo", args: {} }),
    });
    assert.equal(execRes.status, 200);
    const execJson = (await execRes.json()) as { ok: boolean };
    assert.equal(execJson.ok, true);
  } finally {
    if (!agentProc.killed) {
      try {
        agentProc.kill();
      } catch {
        /* ignore */
      }
    }
  }
});

test("Electron windows configure sandbox, contextIsolation, senderFrame checks, and companion nav guards", () => {
  const mainSrc = fs.readFileSync(path.join(process.cwd(), "electron", "main.cjs"), "utf8");
  const companionSrc = fs.readFileSync(path.join(process.cwd(), "electron", "companion.cjs"), "utf8");

  assert.match(mainSrc, /LOCAL_API_TOKEN/);
  assert.match(mainSrc, /isTrustedIpcSender/);
  assert.match(mainSrc, /sandbox:\s*true/);
  assert.match(companionSrc, /sandbox:\s*true/);
  assert.match(companionSrc, /setWindowOpenHandler/);
  assert.match(companionSrc, /will-navigate/);

  const serverSrc = fs.readFileSync(path.join(process.cwd(), "server.ts"), "utf8");
  assert.equal(/removeHeader\(["']Content-Security-Policy/i.test(serverSrc), false);
  assert.match(serverSrc, /UNKNOWN_AI_INTERNAL_TOKEN:\s*DESKTOP_AGENT_TOKEN/);
  assert.match(serverSrc, /X-Content-Type-Options["']?\s*,\s*["']nosniff["']/);
  assert.match(serverSrc, /X-Frame-Options["']?\s*,\s*["']SAMEORIGIN["']/);
  assert.match(serverSrc, /Referrer-Policy["']?\s*,\s*["']no-referrer["']/);
  assert.match(serverSrc, /Permissions-Policy/);
});

test("classifyCommand inspects decoded PowerShell -EncodedCommand UTF-16LE payloads", () => {
  const encodePs = (script: string) => Buffer.from(script, "utf16le").toString("base64");

  const defenderByp = `powershell -NoProfile -EncodedCommand ${encodePs("Set-MpPreference -DisableRealtimeMonitoring $true")}`;
  assert.equal(classifyCommand(defenderByp).kind, "forbidden");

  const firewallByp = `pwsh -enc ${encodePs("netsh advfirewall set allprofiles state off")}`;
  assert.equal(classifyCommand(firewallByp).kind, "forbidden");

  const benignEncoded = `powershell -e ${encodePs("Write-Output hi")}`;
  assert.equal(classifyCommand(benignEncoded).kind, "needs_confirmation");
});

test("ModelRegistry auto-discovers local Ollama models and prunes removed ones", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-models-discovery-"));
  try {
    fs.mkdirSync(path.join(dataDir, "models"), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "models", "models.json"),
      JSON.stringify({
        providers: [
          {
            id: "ollama",
            displayName: "Ollama",
            apiType: "openai-compatible",
            baseUrl: "http://127.0.0.1:11434/v1",
            enabled: true,
            locality: "local",
          },
        ],
        models: [
          {
            id: "ollama:explicit-pin",
            displayName: "Explicit Pin",
            provider: "ollama",
            modelName: "explicit-pin:latest",
            apiType: "openai-compatible",
            capabilities: {
              vision: false,
              tools: true,
              structuredOutput: false,
              reasoning: false,
              streaming: true,
              liveAudio: false,
              embedding: false,
            },
            contextLength: 8192,
            tier: "fast",
            locality: "local",
            cost: {},
            recommendedTasks: ["conversation"],
            enabled: true,
          },
        ],
      }),
      "utf8",
    );

    const registry = new ModelRegistry(dataDir, () => undefined);
    await registry.initialize();

    let returnedModels = ["explicit-pin:latest", "llama3.2:latest", "llava:7b", "nomic-embed-text"];
    const providerCfg: ProviderConfig = registry.getProviderConfig("ollama") ?? {
      id: "ollama",
      displayName: "Ollama",
      apiType: "openai-compatible",
      baseUrl: "http://127.0.0.1:11434/v1",
      enabled: true,
      locality: "local",
    };

    const fakeLocal: ModelProvider = {
      config: providerCfg,
      isConfigured: () => true,
      async listModels() {
        return [...returnedModels];
      },
      async generate(model) {
        return {
          text: "ok",
          toolCalls: [],
          usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0 },
          finishReason: "stop",
          modelId: model.id,
          latencyMs: 1,
        };
      },
    };

    registry.registerAdapter("ollama", fakeLocal);
    await registry.refreshAvailability();

    const firstPass = registry.allModels();
    assert.ok(firstPass.some((m) => m.id === "ollama:explicit-pin"), "explicit model must be preserved");

    const llama = firstPass.find((m) => m.modelName === "llama3.2:latest");
    const llava = firstPass.find((m) => m.modelName === "llava:7b");
    const nomic = firstPass.find((m) => m.modelName === "nomic-embed-text");
    assert.ok(llama && llama.id.startsWith("auto:ollama:"), "expected auto-discovered llama3.2:latest");
    assert.equal(llama.capabilities.vision, false);
    assert.equal(llama.capabilities.embedding, false);
    assert.ok(llava && llava.id.startsWith("auto:ollama:"), "expected auto-discovered llava:7b");
    assert.equal(llava.capabilities.vision, true);
    assert.ok(nomic && nomic.id.startsWith("auto:ollama:"), "expected auto-discovered nomic-embed-text");
    assert.equal(nomic.capabilities.embedding, true);

    returnedModels = ["explicit-pin:latest", "llama3.2:latest"];
    await registry.refreshAvailability();

    const secondPass = registry.allModels();
    assert.ok(secondPass.some((m) => m.id === "ollama:explicit-pin"), "explicit model must stay after prune");
    assert.ok(secondPass.some((m) => m.modelName === "llama3.2:latest"), "remaining discovered model must stay");
    assert.equal(secondPass.some((m) => m.modelName === "llava:7b"), false, "removed llava:7b must be pruned");
    assert.equal(secondPass.some((m) => m.modelName === "nomic-embed-text"), false, "removed nomic-embed-text must be pruned");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("netSafety rejects hex IPv4-mapped IPv6 SSRF, caps streamed text, and webFetch survives invalid entities", async () => {
  assert.equal(isPrivateAddress("::ffff:7f00:1"), true);
  assert.equal(isPrivateAddress("::ffff:a9fe:a9fe"), true);
  assert.equal(isPrivateAddress("ff02::1"), true);
  for (const unsafeUrl of [
    "http://[::ffff:127.0.0.1]:8765/health",
    "http://[::ffff:169.254.169.254]/latest/meta-data/",
    "http://[ff02::1]/",
  ]) {
    await assert.rejects(() => assertSafeExternalUrl(unsafeUrl), /Private, loopback, or link-local/);
  }

  const oversizedStream = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(200)));
        controller.enqueue(new TextEncoder().encode("y".repeat(200)));
        controller.close();
      },
    }),
    { status: 200 },
  );
  await assert.rejects(() => readResponseTextWithLimit(oversizedStream, 300, "Stream test"), /size limit/);

  const parsed = parseHtml("<title>Hi &#99999999; &#xFFFFFF; &#65;</title><p>Valid entity</p>", "https://example.com/");
  assert.equal(parsed.title, "Hi   A");
});

test("Electron origin checks use URL origin equality and server upgrade delegates to isAuthorizedLocalHttpOrigin", () => {
  const mainSrc = fs.readFileSync(path.join(process.cwd(), "electron", "main.cjs"), "utf8");
  const companionSrc = fs.readFileSync(path.join(process.cwd(), "electron", "companion.cjs"), "utf8");
  const serverSrc = fs.readFileSync(path.join(process.cwd(), "server.ts"), "utf8");

  assert.match(mainSrc, /function isServerOriginUrl\(/);
  assert.equal(mainSrc.includes("startsWith(SERVER_ORIGIN)"), false);
  assert.match(mainSrc, /workerHtmlUrl/);
  assert.equal(companionSrc.includes("startsWith(this.options.origin)"), false);
  assert.match(serverSrc, /server\.on\("upgrade"[\s\S]*isAuthorizedLocalHttpOrigin\(/);
});

function buildStoredZip(entryName: string, content: Buffer, spoofedSize?: number): Buffer {
  const nameBuf = Buffer.from(entryName, "utf8");
  const localHeader = Buffer.alloc(30 + nameBuf.length + content.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(0x0800, 6);
  localHeader.writeUInt16LE(0, 8);
  localHeader.writeUInt32LE(content.length, 18);
  localHeader.writeUInt32LE(spoofedSize ?? content.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(localHeader, 30);
  content.copy(localHeader, 30 + nameBuf.length);

  const cdHeader = Buffer.alloc(46 + nameBuf.length);
  cdHeader.writeUInt32LE(0x02014b50, 0);
  cdHeader.writeUInt16LE(0x0800, 8);
  cdHeader.writeUInt16LE(0, 10);
  cdHeader.writeUInt32LE(content.length, 20);
  cdHeader.writeUInt32LE(spoofedSize ?? content.length, 24);
  cdHeader.writeUInt16LE(nameBuf.length, 28);
  cdHeader.writeUInt32LE(0, 42);
  nameBuf.copy(cdHeader, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdHeader.length, 12);
  eocd.writeUInt32LE(localHeader.length, 16);

  return Buffer.concat([localHeader, cdHeader, eocd]);
}

test("validateNativeFallbackPath blocks schemes, UNC shares, and executables without confirmation, and callDesktopAgent never bypasses agent refusals", async () => {
  assert.throws(() => validateNativeFallbackPath(""), /valid local path/i);
  assert.throws(() => validateNativeFallbackPath("\\\\attacker\\share\\evil.pdf"), /UNC paths/i);
  assert.throws(() => validateNativeFallbackPath("ms-msdt:/id PCWDiagnostic"), /URI schemes/i);
  assert.throws(() => validateNativeFallbackPath("C:\\Users\\demo\\setup.exe"), /CONFIRMATION_REQUIRED/);
  assert.equal(
    validateNativeFallbackPath("C:\\Users\\demo\\setup.exe", { allowExecutable: true }),
    path.resolve("C:\\Users\\demo\\setup.exe"),
  );
  assert.equal(
    validateNativeFallbackPath("C:\\Users\\demo\\notes.txt"),
    path.resolve("C:\\Users\\demo\\notes.txt"),
  );

  const serverSrc = fs.readFileSync(path.join(process.cwd(), "server.ts"), "utf8");
  assert.match(serverSrc, /validateNativeFallbackPath\(/);
  assert.doesNotMatch(serverSrc, /if \(data && data\.ok\) return data;\s*const fallback = await executeNativeDirectFallback/);
});

test("ZipArchive rejects traversal, colon/ADS names, and header size spoofing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-zip-sec-"));
  try {
    for (const badName of ["../escape.txt", "C:drive.txt", "texture.png:stream"]) {
      const zipPath = path.join(dir, "bad.zip");
      const outDir = path.join(dir, "out");
      fs.writeFileSync(zipPath, buildStoredZip(badName, Buffer.from("x")));
      const archive = await ZipArchive.open(zipPath);
      await assert.rejects(() => archive.extractAll(outDir), /Unsafe path in ZIP/);
    }
    const oversizedPath = path.join(dir, "oversized.zip");
    fs.writeFileSync(oversizedPath, buildStoredZip("big.bin", Buffer.from("abc"), 600 * 1024 * 1024));
    const oversized = await ZipArchive.open(oversizedPath);
    await assert.rejects(() => oversized.extractAll(path.join(dir, "out2")), /ZIP entry too large/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("classifyCommand blocks newline/env-var injection in safe commands and runCommand respects pre-aborted signals", async () => {
  assert.equal(classifyCommand('dir "C:\\Users"').kind, "safe");
  assert.equal(classifyCommand("dir C:\\Users\ncalc.exe").kind, "needs_confirmation");
  assert.equal(classifyCommand('tasklist /fi "IMAGENAME eq explorer.exe"\ncalc').kind, "needs_confirmation");
  assert.equal(classifyCommand("dir %COMSPEC%").kind, "needs_confirmation");

  const aborted = AbortSignal.abort();
  const res = await runCommand("hostname", { signal: aborted });
  assert.equal(res.exitCode, null);
  assert.equal(res.stdout, "");
});

test("ApprovalSecurityManager rejects non-finite expiry and purges stale active challenges", () => {
  const mgr = new ApprovalSecurityManager("test-secret-key-for-security-checks");
  const expiredChallenge = mgr.createChallenge({
    taskId: "t1",
    stepId: "s1",
    tool: "shell.run",
    input: { command: "echo ok" },
    sessionId: "sess1",
    ttlMs: -10,
  });
  mgr.createChallenge({
    taskId: "t2",
    stepId: "s2",
    tool: "shell.run",
    input: { command: "echo fresh" },
    sessionId: "sess1",
    ttlMs: 60_000,
  });
  assert.equal(mgr.getChallenge("t1", "s1"), undefined);
  assert.ok(mgr.getChallenge("t2", "s2"));

  const badExpiry = mgr.verifyAndConsume({
    taskId: "t1",
    stepId: "s1",
    tool: "shell.run",
    input: { command: "echo ok" },
    sessionId: "sess1",
    nonce: expiredChallenge.nonce,
    expiresAt: Number.NaN,
    signature: expiredChallenge.signature,
  });
  assert.equal(badExpiry.valid, false);
  assert.equal(badExpiry.errorCode, "EXPIRED");
});

test("PermissionEngine enforces strict pathPrefix separator boundaries and valid decisions, and redactText scrubs HF/Groq/GitHub keys", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-perm-boundary-"));
  try {
    fs.mkdirSync(path.join(dir, "permissions"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "permissions", "policy.v1.json"),
      JSON.stringify({
        version: 1,
        capabilities: {
          DELETE_FILE: {
            decision: "ask",
            rules: [
              {
                id: "deny-docs",
                description: "Block Documents deletes",
                when: { pathPrefix: path.join(dir, "Docs") },
                decision: "deny",
              },
            ],
          },
        },
        messageConfirmation: "always_confirm",
        trustedContacts: [],
        knownRecipients: [],
      }),
      "utf8",
    );

    const engine = new PermissionEngine(dir, {});
    await engine.initialize();
    assert.equal(engine.check("DELETE_FILE", { path: path.join(dir, "Docs", "a.txt") }).decision, "deny");
    assert.equal(engine.check("DELETE_FILE", { path: path.join(dir, "Docs_Other", "a.txt") }).decision, "ask");

    await assert.rejects(() => engine.setDecision("DELETE_FILE", "invalid" as any), /Invalid permission decision/);
    await assert.rejects(() => engine.setMessageConfirmation("bogus" as any), /Invalid message confirmation/);

    assert.match(redactText("hf_1234567890abcdefghij"), /REDACTED_HF_KEY/);
    assert.match(redactText("gsk_1234567890abcdefghij"), /REDACTED_GROQ_KEY/);
    assert.match(redactText("ghp_1234567890abcdefghij"), /REDACTED_GITHUB_TOKEN/);
    assert.match(redactText("sk-or-v1-1234567890abcdef"), /REDACTED_API_KEY/);

    const registry = new ToolRegistry();
    registry.registerDesktopTools(["executePowerAction"]);
    assert.equal(
      registry.assessRisk("executePowerAction", { action: "shutdown", execute_token: "forged-or-held-token" }),
      4,
    );

    const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-perm-defaults-"));
    try {
      const defaultsEngine = new PermissionEngine(freshDir, {});
      await defaultsEngine.initialize();
      assert.equal(defaultsEngine.check("RUN_COMMAND").decision, "ask");
      assert.equal(defaultsEngine.check("MODIFY_SYSTEM_SETTINGS").decision, "ask");
    } finally {
      fs.rmSync(freshDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Gemini Live tools omit confirmPendingAction and MultiStepExecutor refuses mock steps by default", async () => {
  const { ALL_GEMINI_LIVE_TOOL_DECLARATIONS, permissionForDirectTool } = await import("../server_live_tools");
  assert.equal(
    ALL_GEMINI_LIVE_TOOL_DECLARATIONS.some((decl) => decl.name === "confirmPendingAction"),
    false,
  );
  assert.equal(permissionForDirectTool("executePowerAction", {}).capability, "POWER_CONTROL");
  assert.equal(permissionForDirectTool("runPythonScript", { path: "script.py" }).capability, "RUN_COMMAND");

  const { MultiStepPlanner } = await import("../agent/planner/multiStepPlanner");
  const { MultiStepExecutor } = await import("../agent/multiStepExecutor");
  const { TaskCheckpointStore } = await import("../agent/taskCheckpoint");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-exec-guard-"));
  try {
    const store = new TaskCheckpointStore(dir);
    await store.initialize();
    const plan = await new MultiStepPlanner().plan("Open Notepad");
    const executor = new MultiStepExecutor(undefined, store);
    const result = await executor.executePlan(plan, { taskId: plan.id });
    assert.equal(result.ok, false);
    assert.match(String(result.error || ""), /ActionExecutor/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
