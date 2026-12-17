/**
 * End-to-end Electron + Express backend + packaged desktop-agent smoke test.
 *
 * Launches the real Electron desktop binary against an isolated temporary
 * `--user-data-dir`, verifies core APIs, packaged desktop agent health
 * (>= 88 tools), system telemetry, and Windows local voice endpoints, then
 * cleanly terminates all spawned processes and deletes the temp folder.
 */
import assert from "node:assert/strict";
import { execSync, spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);

async function run() {
  const cwd = process.cwd();
  const usePackaged = process.argv.includes("--packaged");
  const packagedLauncher = path.join(cwd, "release", "win-unpacked", "Unknown AI.exe");
  // Electron 43.8+ downloads its binary on first require("electron") rather than during npm postinstall.
  const targetExe = usePackaged ? packagedLauncher : require("electron");
  const launchArgs = usePackaged ? [] : ["."];

  assert.ok(fs.existsSync(targetExe), `Electron executable not found at ${targetExe}`);
  if (!usePackaged) {
    const distServer = path.join(cwd, "dist", "server.cjs");
    assert.ok(fs.existsSync(distServer), "dist/server.cjs is missing — run npm run build first.");
  }

  // Test with a completely clean empty --user-data-dir when packaged to verify first-run seeding;
  // in dev smoke mode, copy local models.json if present for faster local testing.
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-smoke-"));
  if (!usePackaged) {
    const sourceModels = path.join(cwd, ".unknown-ai-data", "models", "models.json");
    if (fs.existsSync(sourceModels)) {
      fs.mkdirSync(path.join(tempDir, "models"), { recursive: true });
      fs.copyFileSync(sourceModels, path.join(tempDir, "models", "models.json"));
    }
  }

  const port = Number(process.env.UNKNOWN_AI_SMOKE_PORT || 47198);
  const proc = spawn(targetExe, [...launchArgs, `--user-data-dir=${tempDir}`], {
    cwd,
    env: { ...process.env, UNKNOWN_AI_PORT: String(port), UNKNOWN_AI_SMOKE_BRIDGE_PROBE: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const logs = [];
  proc.stdout.on("data", (d) => logs.push(String(d)));
  proc.stderr.on("data", (d) => logs.push(String(d)));

  const base = `http://127.0.0.1:${port}`;
  let configPayload = null;
  let agentHealth = null;
  let telemetry = null;
  let modelsPayload = null;
  let sttStatus = null;
  let ttsPreview = null;

  try {
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      try {
        if (!configPayload) {
          const cfgRes = await fetch(`${base}/api/config`);
          if (cfgRes.ok) configPayload = await cfgRes.json();
        }
        if (configPayload) {
          agentHealth = await (await fetch(`${base}/api/agent-health`)).json();
          if (agentHealth?.online && Number(agentHealth.tool_count) >= 88) break;
        }
      } catch {
        /* waiting for Electron backend + desktop agent startup */
      }
      await new Promise((r) => setTimeout(r, 400));
    }

    assert.ok(configPayload, `Backend failed to start within 25s. Logs:\n${logs.join("").slice(-1500)}`);
    const providerIds = new Set((configPayload.selectableProviders || []).map((p) => p.id));
    for (const expected of ["gemini", "groq", "nvidia", "huggingface"]) {
      assert.ok(providerIds.has(expected), `Expected onboarding provider ${expected}, got ${[...providerIds].join(",")}`);
    }
    assert.ok(agentHealth?.online && Number(agentHealth.tool_count) >= 88, `Desktop agent did not come online cleanly: ${JSON.stringify(agentHealth)}`);

    modelsPayload = await (await fetch(`${base}/api/models`)).json();
    assert.ok(Array.isArray(modelsPayload.models) && modelsPayload.models.length > 0, "Expected non-empty models list");

    telemetry = await (await fetch(`${base}/api/system-telemetry`)).json();
    assert.equal(telemetry.ok, true);
    assert.ok(telemetry.result?.cpu && telemetry.result?.ram, "Expected cpu and ram telemetry");

    const voicesRes = await (await fetch(`${base}/api/voice/local/voices`)).json();
    assert.equal(voicesRes.ok, true);

    sttStatus = await (await fetch(`${base}/api/voice/local/stt-status`)).json();
    assert.equal(sttStatus.ok, true);

    const testVoiceRes = await fetch(`${base}/api/voice/local/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Smoke test complete." }),
    });
    assert.equal(testVoiceRes.status, 200);
    ttsPreview = await testVoiceRes.json();
    assert.equal(ttsPreview.ok, true);
    if (process.platform === "win32") {
      assert.ok(String(ttsPreview.audioBase64 || "").length > 1000, "Expected non-empty SAPI PCM audio on Windows");
    }

    const sttDiagRes = await fetch(`${base}/api/voice/local/stt-test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ loopbackText: "Open calculator please" }),
    });
    assert.equal(sttDiagRes.status, 200);
    const sttDiag = await sttDiagRes.json();
    assert.equal(sttDiag.ok, true);
    if (process.platform === "win32") {
      assert.ok(Number(sttDiag.byteLength) >= 9600, "Expected non-empty resampled 16kHz loopback PCM");
      assert.ok(Number(sttDiag.rms) > 0.006, `Expected non-silent loopback RMS, got ${sttDiag.rms}`);
    }

    const bridgePath = path.join(tempDir, "smoke-bridge.json");
    let bridge = null;
    const bridgeDeadline = Date.now() + 12_000;
    while (Date.now() < bridgeDeadline) {
      if (fs.existsSync(bridgePath)) {
        try {
          bridge = JSON.parse(fs.readFileSync(bridgePath, "utf8"));
          if (bridge) break;
        } catch {
          /* wait for flush */
        }
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(bridge?.bridgeReady, `Expected Electron contextBridge window.unknownAi ready, got: ${JSON.stringify(bridge)}`);
    assert.equal(bridge.pickFileReady, true, "Expected window.unknownAi.pickFile exposed in renderer");
    assert.equal(bridge.captureReady, true, "Expected window.unknownAi.getDesktopCaptureSources exposed in renderer");
    assert.equal(bridge.voiceSyncReady, true, "Expected window.unknownAi.syncVoiceSettings exposed in renderer");
    assert.equal(bridge.voiceSyncVerified, true, `Expected Electron main process to receive voice:sync-settings, got: ${JSON.stringify(bridge)}`);
    assert.equal(bridge.uiMounted, true, "Expected React root mounted cleanly inside BrowserWindow");

    const crashLogPath = path.join(tempDir, "crash.log");
    const crashLog = fs.existsSync(crashLogPath) ? fs.readFileSync(crashLogPath, "utf8") : "";
    assert.equal(crashLog.trim(), "", `Unexpected Electron crash/console error log:\n${crashLog}`);

    console.log(JSON.stringify({
      ok: true,
      port,
      toolCount: agentHealth.tool_count,
      modelsCount: modelsPayload.models.length,
      cpuPercent: telemetry.result.cpu.percent,
      ramUsed: telemetry.result.ram.used,
      sttEngine: sttStatus.activeEngine,
      sttLoopbackTranscript: sttDiag.transcript,
      voicesCount: (voicesRes.voices || []).length,
      ttsBytesB64Len: String(ttsPreview.audioBase64 || "").length,
      bridge,
    }, null, 2));
  } finally {
    try { execSync(`taskkill /pid ${proc.pid} /T /F`, { stdio: "ignore" }); } catch {}
    try {
      const pidOut = execSync(
        'powershell -NoProfile -Command "(Get-NetTCPConnection -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess)"',
        { encoding: "utf8" },
      ).trim();
      if (pidOut && Number(pidOut) > 0) {
        execSync(`taskkill /pid ${Number(pidOut)} /T /F`, { stdio: "ignore" });
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
