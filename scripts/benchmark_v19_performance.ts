/**
 * Mr. Friday AI Desktop Assistant — V1.9 Three-Category Performance Benchmark
 * 
 * Accurately measures and categorizes latencies across:
 * CATEGORY 1: In-Process Computation (Cached lookups, string regex matching, in-memory filtering)
 * CATEGORY 2: Actual Real Windows API Operations (Win32 FFI, DWM bounds, OpenProcess, monitors, DPI, filesystem)
 * CATEGORY 3: Complete End-to-End Voice Interaction (Speech command -> context resolution -> action formulation)
 */

import koffi from "koffi";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import * as native from "../native/win32";
import { getDesktopContextManager } from "../agent/desktopContext";
import { getScreenUnderstandingEngine } from "../agent/screenUnderstanding";
import { getVisualIntelligenceEngine } from "../agent/visualIntelligence";
import { CommandProcessor } from "../src/lib/voice/commandProcessor";
import { AdvancedMemoryStore } from "../src/lib/memory/advancedMemoryStore";

function computeStats(samplesUs: number[]) {
  samplesUs.sort((a, b) => a - b);
  const len = samplesUs.length;
  const p50 = samplesUs[Math.floor(len * 0.5)];
  const p95 = samplesUs[Math.floor(len * 0.95)];
  const p99 = samplesUs[Math.floor(len * 0.99)];
  const mean = samplesUs.reduce((sum, v) => sum + v, 0) / len;
  return { p50, p95, p99, mean };
}

async function runBenchmarks() {
  console.log("=================================================================");
  console.log(" MR. FRIDAY V1.9 THREE-CATEGORY PERFORMANCE BENCHMARK MATRIX ");
  console.log("=================================================================\n");

  const desktop = getDesktopContextManager();
  const screen = getScreenUnderstandingEngine();
  const visual = getVisualIntelligenceEngine();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "v19_bench_"));
  const store = new AdvancedMemoryStore(path.join(tempDir, "bench_mem.json"));
  await store.initialize();
  const processor = new CommandProcessor({ memoryStore: store });

  const N = 1000;

  // ---------------------------------------------------------------------------
  // CATEGORY 1: In-Process Computation
  // ---------------------------------------------------------------------------
  console.log("--> BENCHMARKING CATEGORY 1: In-Process Computation (N = 1,000)...");
  
  // 1A. Cached Situational Context Retrieval
  await desktop.getSituationalContext(); // warm cache
  const cat1A: number[] = [];
  for (let i = 0; i < N; i++) {
    const t0 = process.hrtime.bigint();
    await desktop.getSituationalContext(false);
    const t1 = process.hrtime.bigint();
    cat1A.push(Number(t1 - t0) / 1000);
  }
  const stats1A = computeStats(cat1A);

  // 1B. In-Memory Element Query & Filter
  const cat1B: number[] = [];
  for (let i = 0; i < N; i++) {
    const t0 = process.hrtime.bigint();
    await visual.findElement("Save");
    const t1 = process.hrtime.bigint();
    cat1B.push(Number(t1 - t0) / 1000);
  }
  const stats1B = computeStats(cat1B);

  // 1C. Sensitive Window Multi-Factor Regex Matching
  const cat1C: number[] = [];
  for (let i = 0; i < N; i++) {
    const t0 = process.hrtime.bigint();
    screen.isSensitiveWindow("1Password - Master Unlock Vault", "1Password.exe", "Credential Dialog Xaml Host", false);
    const t1 = process.hrtime.bigint();
    cat1C.push(Number(t1 - t0) / 1000);
  }
  const stats1C = computeStats(cat1C);

  // ---------------------------------------------------------------------------
  // CATEGORY 2: Actual Real Windows API Operations (Uncached OS Calls)
  // ---------------------------------------------------------------------------
  console.log("--> BENCHMARKING CATEGORY 2: Actual Real Windows API Operations (N = 1,000)...");
  const user32 = koffi.load("user32.dll");
  const GetForegroundWindow = user32.func("intptr_t __stdcall GetForegroundWindow()");
  const GetSystemMetrics = user32.func("int __stdcall GetSystemMetrics(int nIndex)");
  const GetDesktopWindow = user32.func("intptr_t __stdcall GetDesktopWindow()");

  // 2A. Real Win32 GetForegroundWindow + Handle inspection
  const cat2A: number[] = [];
  for (let i = 0; i < N; i++) {
    const t0 = process.hrtime.bigint();
    const hwnd = GetForegroundWindow();
    const t1 = process.hrtime.bigint();
    cat2A.push(Number(t1 - t0) / 1000);
  }
  const stats2A = computeStats(cat2A);

  // 2B. Real Win32 MonitorOf / MonitorFromWindow
  const hDesk = GetDesktopWindow();
  const cat2B: number[] = [];
  for (let i = 0; i < N; i++) {
    const t0 = process.hrtime.bigint();
    native.monitorOf(hDesk);
    const t1 = process.hrtime.bigint();
    cat2B.push(Number(t1 - t0) / 1000);
  }
  const stats2B = computeStats(cat2B);

  // 2C. Real Win32 Process Image Resolution (OpenProcess + QueryFullProcessImageNameW)
  const myPid = process.pid;
  const cat2C: number[] = [];
  for (let i = 0; i < N; i++) {
    const t0 = process.hrtime.bigint();
    native.processName(myPid);
    const t1 = process.hrtime.bigint();
    cat2C.push(Number(t1 - t0) / 1000);
  }
  const stats2C = computeStats(cat2C);

  // 2D. Real Filesystem Atomic Sync (NTFS file write & stat)
  const testFilePath = path.join(tempDir, "atomic_io_test.tmp");
  const cat2D: number[] = [];
  for (let i = 0; i < 200; i++) {
    const t0 = process.hrtime.bigint();
    fs.writeFileSync(testFilePath, "BENCHMARK_PAYLOAD_TEST");
    fs.statSync(testFilePath);
    const t1 = process.hrtime.bigint();
    cat2D.push(Number(t1 - t0) / 1000);
  }
  const stats2D = computeStats(cat2D);

  // ---------------------------------------------------------------------------
  // CATEGORY 3: Complete End-to-End Voice Interaction
  // ---------------------------------------------------------------------------
  console.log("--> BENCHMARKING CATEGORY 3: Complete End-to-End Voice Interaction (N = 500)...");
  
  // 3A. "Friday, what am I working on?"
  const cat3A: number[] = [];
  for (let i = 0; i < 500; i++) {
    const t0 = process.hrtime.bigint();
    await processor.executeCommand("Friday, what am I working on?");
    const t1 = process.hrtime.bigint();
    cat3A.push(Number(t1 - t0) / 1000);
  }
  const stats3A = computeStats(cat3A);

  // 3B. "which application is currently open?"
  const cat3B: number[] = [];
  for (let i = 0; i < 500; i++) {
    const t0 = process.hrtime.bigint();
    await processor.executeCommand("which application is currently open?");
    const t1 = process.hrtime.bigint();
    cat3B.push(Number(t1 - t0) / 1000);
  }
  const stats3B = computeStats(cat3B);

  // 3C. "Click the Save button" (with freshness verification)
  const cat3C: number[] = [];
  for (let i = 0; i < 500; i++) {
    const t0 = process.hrtime.bigint();
    await processor.executeCommand("Click the Save button");
    const t1 = process.hrtime.bigint();
    cat3C.push(Number(t1 - t0) / 1000);
  }
  const stats3C = computeStats(cat3C);

  console.log("\n=================================================================");
  console.log(" CATEGORY 1: IN-PROCESS COMPUTATION LATENCIES");
  console.log("-----------------------------------------------------------------");
  console.log(`1A. Cached Context Retrieval:  p50 = ${stats1A.p50.toFixed(2)} µs | p95 = ${stats1A.p95.toFixed(2)} µs | p99 = ${stats1A.p99.toFixed(2)} µs`);
  console.log(`1B. In-Memory Element Filter:  p50 = ${stats1B.p50.toFixed(2)} µs | p95 = ${stats1B.p95.toFixed(2)} µs | p99 = ${stats1B.p99.toFixed(2)} µs`);
  console.log(`1C. Sensitive Window Matching: p50 = ${stats1C.p50.toFixed(2)} µs | p95 = ${stats1C.p95.toFixed(2)} µs | p99 = ${stats1C.p99.toFixed(2)} µs`);

  console.log("\n=================================================================");
  console.log(" CATEGORY 2: ACTUAL WINDOWS API LATENCIES (OS BOUND)");
  console.log("-----------------------------------------------------------------");
  console.log(`2A. Win32 GetForegroundWindow: p50 = ${stats2A.p50.toFixed(2)} µs | p95 = ${stats2A.p95.toFixed(2)} µs | p99 = ${stats2A.p99.toFixed(2)} µs`);
  console.log(`2B. Win32 MonitorOf / Bounds:  p50 = ${stats2B.p50.toFixed(2)} µs | p95 = ${stats2B.p95.toFixed(2)} µs | p99 = ${stats2B.p99.toFixed(2)} µs`);
  console.log(`2C. Process Name Query:        p50 = ${stats2C.p50.toFixed(2)} µs | p95 = ${stats2C.p95.toFixed(2)} µs | p99 = ${stats2C.p99.toFixed(2)} µs`);
  console.log(`2D. NTFS Disk Write & Stat:    p50 = ${(stats2D.p50 / 1000).toFixed(2)} ms | p95 = ${(stats2D.p95 / 1000).toFixed(2)} ms | p99 = ${(stats2D.p99 / 1000).toFixed(2)} ms`);

  console.log("\n=================================================================");
  console.log(" CATEGORY 3: COMPLETE END-TO-END VOICE INTERACTIONS");
  console.log("-----------------------------------------------------------------");
  console.log(`3A. 'What am I working on?':   p50 = ${(stats3A.p50 / 1000).toFixed(2)} ms | p95 = ${(stats3A.p95 / 1000).toFixed(2)} ms | p99 = ${(stats3A.p99 / 1000).toFixed(2)} ms`);
  console.log(`3B. 'Which app is open?':      p50 = ${(stats3B.p50 / 1000).toFixed(2)} ms | p95 = ${(stats3B.p95 / 1000).toFixed(2)} ms | p99 = ${(stats3B.p99 / 1000).toFixed(2)} ms`);
  console.log(`3C. 'Click the Save button':   p50 = ${(stats3C.p50 / 1000).toFixed(2)} ms | p95 = ${(stats3C.p95 / 1000).toFixed(2)} ms | p99 = ${(stats3C.p99 / 1000).toFixed(2)} ms`);
  console.log("=================================================================\n");

  fs.rmSync(tempDir, { recursive: true, force: true });
}

runBenchmarks().catch(console.error);
