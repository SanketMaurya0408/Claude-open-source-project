import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CancellationScope, CancelledError } from "../agent/cancellation";
import { DownloadManager, sanitizeFilename } from "../agent/downloads";
import { TaskStore } from "../agent/taskSession";
import { InputArbiter, ResourceScheduler } from "../agent/scheduler";
import { PermissionEngine, migrateFromLegacyEnv } from "../permissions/engine";
import { ConfirmationBroker } from "../permissions/confirmations";
import { redact, redactText, summarizeArgs } from "../shared/redact";
import { SecretStore } from "../secrets/secretStore";
import { computeHiDpiCanvasMetrics } from "../src/components/jarvis/canvasMetrics";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-core-"));
}

test("cancellation propagates to every descendant and aborts signals", async () => {
  const root = new CancellationScope("root");
  const task = root.child("task");
  const step = task.child("step");
  const model = step.child("model");
  let notified = "";
  model.onCancel((reason) => { notified = reason; });
  const sleeping = model.sleep(10_000);
  assert.equal(root.cancelChildren("user_stop"), 3);
  assert.equal(model.signal.aborted, true);
  assert.equal(notified, "user_stop");
  await assert.rejects(sleeping, CancelledError);
  // A child created from a cancelled scope is born cancelled.
  assert.equal(task.child("late").cancelled, true);
  assert.equal(root.cancelled, false);
  // Awaiting a non-cancelled sleep keeps the event loop alive on Node 22+ until completion.
  await root.child("short-sleep").sleep(15);
});

test("task store enforces transitions and marks live sessions interrupted after a crash", async () => {
  const dir = tempDir();
  const store = new TaskStore({ dataDir: dir });
  await store.initialize();
  const session = store.create({ goal: "Download Blender", origin: "text" });
  store.transition(session.id, "planning", "Thinking…");
  store.transition(session.id, "running", "Opening browser…");
  assert.throws(() => store.transition(session.id, "queued"), /Invalid task transition/);
  const sensitive = store.create({ goal: "Send photo to Papa", origin: "voice", sensitive: true });
  store.transition(sensitive.id, "running");
  await store.flush();

  const restarted = new TaskStore({ dataDir: dir });
  await restarted.initialize();
  assert.equal(restarted.get(session.id)?.state, "interrupted");
  const recoverable = restarted.takeRecoverable();
  assert.deepEqual(recoverable.map((item) => item.id), [session.id], "sensitive sessions are never offered for resumption");
  assert.equal(restarted.takeRecoverable().length, 0);
});

test("resource scheduler grants exclusive leases in priority order and supports cancellation", async () => {
  const scheduler = new ResourceScheduler();
  const first = await scheduler.acquire("task:a", ["mouse", "keyboard"]);
  const order: string[] = [];
  const low = scheduler.acquire("task:low", ["mouse"], { priority: 1 }).then((lease) => { order.push("low"); lease.release(); });
  const high = scheduler.acquire("task:high", ["mouse"], { priority: 9 }).then((lease) => { order.push("high"); lease.release(); });
  const controller = new AbortController();
  const cancelled = scheduler.acquire("task:cancel", ["keyboard"], { signal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled, CancelledError);
  first.release();
  await Promise.all([low, high]);
  assert.deepEqual(order, ["high", "low"]);
  assert.equal(scheduler.status().length, 0);
});

test("scheduler revokes everything owned by a stopped task", async () => {
  const scheduler = new ResourceScheduler();
  await scheduler.acquire("task:x:step", ["browser"]);
  const waiting = scheduler.acquire("task:x:next", ["browser"]);
  assert.equal(scheduler.revokeOwner("task:x"), 2);
  await assert.rejects(waiting, CancelledError);
  assert.equal(scheduler.status().length, 0);
});

test("input arbiter separates physical input from Unknown AI's synthetic input", async () => {
  let now = 100_000;
  const arbiter = new InputArbiter(() => now);
  // Fallback mode: the OS idle timer reports input 200ms ago...
  arbiter.setOsIdleProbe(async () => 200);
  // ...which was Unknown AI's own click.
  arbiter.markSynthetic(now - 400, now - 150);
  assert.equal((await arbiter.userActivity()).active, false);
  // Raw-input mode: deliberate pointer travel is strong activity.
  for (let i = 0; i < 6; i += 1) arbiter.recordPhysicalInput({ kind: "mouse", at: now - 100 * i, distance: 120 });
  const verdict = await arbiter.userActivity();
  assert.equal(verdict.active, true);
  assert.equal(verdict.strength, "strong");
  now += 5_000;
  assert.equal((await arbiter.userActivity()).active, false);
});

test("permission engine applies defaults, locks risky capabilities and scopes messages", async () => {
  const engine = new PermissionEngine(tempDir(), {});
  await engine.initialize();
  assert.equal(engine.check("READ_FILE").decision, "allow");
  assert.equal(engine.check("DELETE_FILE").decision, "ask");
  assert.equal(engine.check("ACCESS_CAMERA").decision, "deny");
  // Locked capabilities can never become silent.
  const install = await engine.setDecision("INSTALL_SOFTWARE", "allow");
  assert.equal(install.decision, "ask");
  assert.equal(install.locked, true);
  assert.equal(engine.grantForSession("PURCHASE"), false);
  // Permanent delete always asks even if deletes are allowed.
  await engine.setDecision("DELETE_FILE", "allow");
  assert.equal(engine.check("DELETE_FILE", { permanent: true }).decision, "ask");
  assert.equal(engine.check("DELETE_FILE", { permanent: false }).decision, "allow");

  // Messaging policy.
  assert.equal(engine.check("SEND_MESSAGE", { recipientContactId: "papa" }).decision, "ask");
  await engine.setMessageConfirmation("trusted_without_confirmation");
  await engine.setTrustedContact("papa", true);
  assert.equal(engine.check("SEND_MESSAGE", { recipientContactId: "papa" }).decision, "allow");
  assert.equal(engine.check("SEND_MESSAGE", { recipientContactId: "stranger" }).decision, "ask");
  assert.equal(engine.check("SEND_MESSAGE", { recipient: "unknown person" }).decision, "ask", "unresolved recipients always ask");
  await engine.setMessageConfirmation("confirm_new_recipients");
  assert.equal(engine.check("SEND_MESSAGE", { recipientContactId: "mummy" }).decision, "ask");
  await engine.rememberRecipient("mummy");
  assert.equal(engine.check("SEND_MESSAGE", { recipientContactId: "mummy" }).decision, "allow");

  // Denied capabilities stay denied.
  await engine.setDecision("SEND_MESSAGE", "deny");
  assert.equal(engine.check("SEND_MESSAGE", { recipientContactId: "papa" }).decision, "deny");
});

test("legacy permission flags migrate to capability denials", () => {
  const policy = migrateFromLegacyEnv({ UNKNOWN_AI_PERMISSION_DESKTOP_CONTROL: "false", UNKNOWN_AI_PERMISSION_CODE_EXECUTION: "off" });
  assert.equal(policy.capabilities.CONTROL_INPUT.decision, "deny");
  assert.equal(policy.capabilities.RUN_COMMAND.decision, "deny");
  assert.equal(policy.capabilities.READ_FILE.decision, "allow");
});

test("confirmation broker resolves once, expires and cancels with the task", async () => {
  const broker = new ConfirmationBroker();
  const { request, answer } = broker.request({
    taskId: "t1", capability: "SEND_MESSAGE", title: "Send?", description: "Send IMG_1.png to Papa", details: {}, allowRemember: false,
  });
  assert.equal(broker.list().length, 1);
  assert.equal(broker.resolve(request.id, { approved: true, via: "ui" }), true);
  assert.equal(broker.resolve(request.id, { approved: false, via: "ui" }), false);
  assert.equal((await answer).approved, true);

  const expiring = broker.request({ taskId: "t2", capability: "DELETE_FILE", title: "", description: "", details: {}, allowRemember: false }, { timeoutMs: 20 });
  assert.deepEqual(await expiring.answer, { approved: false, via: "timeout" });

  const controller = new AbortController();
  const cancelled = broker.request({ taskId: "t3", capability: "RUN_COMMAND", title: "", description: "", details: {}, allowRemember: false }, { signal: controller.signal });
  controller.abort();
  assert.equal((await cancelled.answer).via, "cancel");

  const preAborted = broker.request({ taskId: "t4", capability: "RUN_COMMAND", title: "", description: "", details: {}, allowRemember: false }, { signal: AbortSignal.abort() });
  assert.deepEqual(await preAborted.answer, { approved: false, via: "cancel" });
  assert.equal(broker.list().length, 0);
});

test("redaction removes secrets from text and structured data", () => {
  assert.match(redactText("key AIzaSyA1234567890abcdefghijklmnop end"), /REDACTED_GOOGLE_KEY/);
  assert.match(redactText("Authorization: Bearer abcdefghijklmnopqrstuv"), /Bearer \[REDACTED\]/);
  const value = redact({ apiKey: "x", nested: { password: "p", note: "card 4111 1111 1111 1111" }, clipboard: "secret text" }) as any;
  assert.equal(value.apiKey, "[REDACTED]");
  assert.equal(value.nested.password, "[REDACTED]");
  assert.match(value.nested.note, /REDACTED_NUMBER/);
  assert.match(value.clipboard, /chars omitted/);
  assert.match(summarizeArgs({ text: "hello", execute_token: "abc", amount: 3 }), /execute_token=\[hidden\]/);
});

test("secret store round-trips through OS protection and migrates legacy plaintext", { skip: process.platform !== "win32" && "DPAPI is Windows-only" }, () => {
  const dir = tempDir();
  const legacy = path.join(dir, "secrets.json");
  fs.writeFileSync(legacy, JSON.stringify({ geminiApiKey: "test-key-123", ignoreEnvironmentApiKey: false }));
  const store = new SecretStore(dir);
  assert.equal(store.migrateLegacyPlaintext(legacy, "geminiApiKey", "provider:gemini"), true);
  const onDisk = fs.readFileSync(path.join(dir, "secrets.v2.json"), "utf-8");
  assert.equal(onDisk.includes("test-key-123"), false, "plaintext key must not be stored");
  assert.equal(JSON.parse(fs.readFileSync(legacy, "utf-8")).geminiApiKey, undefined);
  const reloaded = new SecretStore(dir);
  assert.equal(reloaded.get("provider:gemini"), "test-key-123");
  reloaded.delete("provider:gemini");
  assert.equal(new SecretStore(dir).get("provider:gemini"), undefined);
});

test("computeHiDpiCanvasMetrics scales backing dimensions and clamps DPR safely", () => {
  assert.deepEqual(computeHiDpiCanvasMetrics(1366, 768, 1), {
    logicalWidth: 1366,
    logicalHeight: 768,
    dpr: 1,
    backingWidth: 1366,
    backingHeight: 768,
  });
  assert.deepEqual(computeHiDpiCanvasMetrics(1366, 768, 1.25), {
    logicalWidth: 1366,
    logicalHeight: 768,
    dpr: 1.25,
    backingWidth: 1708,
    backingHeight: 960,
  });
  assert.deepEqual(computeHiDpiCanvasMetrics(1280, 720, 3), {
    logicalWidth: 1280,
    logicalHeight: 720,
    dpr: 2,
    backingWidth: 2560,
    backingHeight: 1440,
  });
  assert.deepEqual(computeHiDpiCanvasMetrics(0, -10, Number.NaN), {
    logicalWidth: 1,
    logicalHeight: 1,
    dpr: 1,
    backingWidth: 1,
    backingHeight: 1,
  });
});

test("filePickerSpecs allows only allowlisted Whisper dialog kinds and handles cancellations", () => {
  const req = createRequire(import.meta.url);
  const { getFilePickerSpec, resolvePickedPath } = req("../electron/filePickerSpecs.cjs") as {
    getFilePickerSpec: (kind: string, platform?: string) => { title: string; filters: Array<{ name: string; extensions: string[] }> } | null;
    resolvePickedPath: (result: { canceled?: boolean; filePaths?: string[] } | null | undefined) => string | null;
  };

  assert.deepEqual(getFilePickerSpec("whisper-cli", "win32")?.filters, [{ name: "Executable (.exe)", extensions: ["exe"] }]);
  assert.deepEqual(getFilePickerSpec("whisper-cli", "linux")?.filters, [{ name: "All files", extensions: ["*"] }]);
  assert.deepEqual(getFilePickerSpec("whisper-model")?.filters, [{ name: "Whisper GGML model (.bin, .gguf)", extensions: ["bin", "gguf"] }]);
  assert.equal(getFilePickerSpec("arbitrary-system-file"), null);

  assert.equal(resolvePickedPath({ canceled: true, filePaths: ["C:\\x.exe"] }), null);
  assert.equal(resolvePickedPath({ canceled: false, filePaths: [] }), null);
  assert.equal(resolvePickedPath({ canceled: false, filePaths: ["C:\\tools\\whisper-cli.exe"] }), "C:\\tools\\whisper-cli.exe");
});

test("Electron background voice worker wires offline STT/TTS fallback and settings sync IPC", () => {
  const preloadSrc = fs.readFileSync(path.join(process.cwd(), "electron", "preload.cjs"), "utf8");
  const bgPreloadSrc = fs.readFileSync(path.join(process.cwd(), "electron", "backgroundVoicePreload.cjs"), "utf8");
  const bgHtmlSrc = fs.readFileSync(path.join(process.cwd(), "electron", "backgroundVoice.html"), "utf8");

  assert.match(preloadSrc, /syncVoiceSettings:/);
  assert.match(preloadSrc, /'voice:sync-settings'/);
  assert.match(bgPreloadSrc, /'voice:set-enabled'/);
  assert.match(bgPreloadSrc, /'voice:set-sensitivity'/);
  assert.match(bgHtmlSrc, /\/api\/voice\/local\/stt-test/);
  assert.match(bgHtmlSrc, /\/api\/voice\/local\/test/);
  assert.match(bgHtmlSrc, /MAX_PREROLL_BYTES/);
  assert.match(bgHtmlSrc, /offlineFallbackActive/);
  assert.match(bgHtmlSrc, /isElectronRuntime/);
});

test("DownloadManager and sanitizeFilename enforce size limits, executable flags, and clean partial cleanup", async () => {
  assert.equal(sanitizeFilename("malware.exe."), "malware.exe");
  assert.equal(sanitizeFilename("../tool.url "), "_tool.url");
  assert.match(sanitizeFilename("CON."), /^download_\d+$/);

  const dir = tempDir();
  const originalFetch = globalThis.fetch;
  try {
    const manager = new DownloadManager(dir, async () => dir);
    await manager.initialize();

    globalThis.fetch = (async () => new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: { "Content-Length": "4096" },
    })) as typeof fetch;

    await assert.rejects(
      () => manager.start("http://93.184.216.34/big.bin", { maxBytes: 1024 }),
      /exceeds maximum allowed size/i,
    );

    const chunk = new Uint8Array(600);
    globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    }), { status: 200 })) as typeof fetch;

    await assert.rejects(
      () => manager.start("http://93.184.216.34/stream.bin", { maxBytes: 1000 }),
      /exceeded maximum allowed size/i,
    );
    const lingeringParts = fs.readdirSync(dir).filter((f) => f.endsWith(".part"));
    assert.deepEqual(lingeringParts, []);

    globalThis.fetch = (async () => new Response("url", { status: 200 })) as typeof fetch;
    const ok = await manager.start("http://93.184.216.34/link.url.", { maxBytes: 1024 });
    assert.equal(ok.filename, "link.url");
    assert.equal(ok.executable, true);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ResourceScheduler and InputArbiter reject non-finite timeouts and corrupt timestamps", async () => {
  const scheduler = new ResourceScheduler();
  const lease = await scheduler.acquire("holder", ["mouse"]);
  try {
    await assert.rejects(
      () => scheduler.acquire("waiter", ["mouse"], { timeoutMs: Number.NaN }),
      /positive finite/i,
    );
    await assert.rejects(
      () => scheduler.acquire("waiter", ["mouse"], { timeoutMs: 0 }),
      /positive finite/i,
    );
  } finally {
    lease.release();
  }

  let clock = 5_000;
  const arbiter = new InputArbiter(() => clock);
  arbiter.recordPhysicalInput({ kind: "mouse", at: 4_500, distance: 50 });
  arbiter.recordPhysicalInput({ kind: "mouse", at: Number.NaN, distance: Number.NaN });
  assert.equal(arbiter.lastPhysicalInputAt, 4_500);
  const verdict = await arbiter.userActivity(Number.NaN);
  assert.equal(verdict.active, true);
});
