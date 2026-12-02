/**
 * Unit & Integration Test Suite for Mr. Friday Always-On Background Listening & Wake Word System
 * 
 * Tests:
 * 1. Pluggable Wake-Word Engine Providers (Porcupine, openWakeWord, Local VAD)
 * 2. Strict model validation (never claims working without model, never silently substitutes)
 * 3. Matcher & phrase normalization ("Hey Friday", "Friday, are you listening?", "Hey Friday, open Chrome")
 * 4. 11-State Voice Lifecycle transitions and watchdog safety timers
 * 5. Anti-duplicate triggering and debounce locks
 * 6. VAD RMS calculation, silence endpointing, and circular pre-roll buffer retention
 * 7. Command processor task pipeline dispatch
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  normalizePhrase,
  matchWakePhrase,
  PorcupineWakeWordProvider,
  OpenWakeWordEngineProvider,
  LocalVadKeywordProvider,
  WakeWordManager
} from "../src/lib/voice/wakeWordEngine";

import { VoiceActivityDetector } from "../src/lib/voice/vad";
import { VoiceStateMachine } from "../src/lib/voice/voiceStateMachine";
import { CommandProcessor } from "../src/lib/voice/commandProcessor";
import type { VoiceState, VoiceStateEvent } from "../src/lib/voice/types";

describe("1. Wake Word Phrase Matching & Normalization", () => {
  it("normalizes phrases removing punctuation and normalizing whitespace", () => {
    assert.equal(normalizePhrase("Hey, Friday!"), "hey friday");
    assert.equal(normalizePhrase("  FRIDAY,   are you listening???  "), "friday are you listening");
    assert.equal(normalizePhrase("Hey Friday... Open Chrome."), "hey friday open chrome");
  });

  it("accurately detects exact wake phrase 'Hey Friday'", () => {
    const res = matchWakePhrase("Hey Friday", "Hey Friday");
    assert.equal(res.matched, true);
    assert.equal(res.remainingText, "");
  });

  it("extracts trailing commands: 'Hey Friday, open Chrome' -> 'open Chrome'", () => {
    const res = matchWakePhrase("Hey Friday, open Chrome", "Hey Friday");
    assert.equal(res.matched, true);
    assert.equal(res.remainingText, "open chrome");
  });

  it("extracts embedded commands: 'Hey Friday play Interstellar on YouTube'", () => {
    const res = matchWakePhrase("Hey Friday play Interstellar on YouTube", "Hey Friday");
    assert.equal(res.matched, true);
    assert.equal(res.remainingText, "play interstellar on youtube");
  });

  it("detects special query: 'Friday, are you listening?'", () => {
    const res = matchWakePhrase("Friday, are you listening?", "Hey Friday");
    assert.equal(res.matched, true);
    assert.equal(res.remainingText, "are you listening");
  });

  it("rejects non-matching conversation", () => {
    const res = matchWakePhrase("Tomorrow is Friday afternoon", "Hey Friday");
    assert.equal(res.matched, false);
  });
});

describe("2. Pluggable Wake-Word Engine Providers & Strict Verification", () => {
  it("Porcupine provider reports unavailable when AccessKey is missing", async () => {
    const provider = new PorcupineWakeWordProvider("", "");
    const avail = await provider.isAvailable();
    assert.equal(avail.ok, false);
    assert.match(avail.reason!, /AccessKey is missing/i);
    assert.equal(provider.getStatus().hasValidCredentials, false);
  });

  it("Porcupine provider reports missing model when custom .ppn is absent (never substitutes)", async () => {
    const provider = new PorcupineWakeWordProvider("test_fake_access_key_12345", "");
    const avail = await provider.isAvailable();
    assert.equal(avail.ok, false);
    assert.match(avail.reason!, /custom 'Hey Friday' Porcupine model file \(\.ppn\) is not configured/i);
    assert.equal(provider.getStatus().hasValidModel, false);
  });

  it("openWakeWord provider reports missing weights when model is absent", async () => {
    const provider = new OpenWakeWordEngineProvider("");
    const avail = await provider.isAvailable();
    assert.equal(avail.ok, false);
    assert.match(avail.reason!, /openWakeWord model weights for 'Hey Friday'/i);
  });

  it("Local VAD Keyword provider operates locally and initializes cleanly", async () => {
    const provider = new LocalVadKeywordProvider("Hey Friday");
    const avail = await provider.isAvailable();
    assert.equal(avail.ok, true);

    const init = await provider.initialize({
      engine: "local_vad_keyword",
      wakePhrase: "Hey Friday",
      sensitivity: 0.65
    });
    assert.equal(init, true);

    const status = provider.getStatus();
    assert.equal(status.available, true);
    assert.equal(status.active, true);
    assert.equal(status.keyword, "Hey Friday");
  });

  it("WakeWordManager falls back to Local VAD with honest status if Porcupine key is absent", async () => {
    const manager = new WakeWordManager({
      engine: "porcupine",
      wakePhrase: "Hey Friday"
    });

    const status = await manager.initialize();
    assert.equal(status.active, true);
    assert.equal(status.engine, "local_vad_keyword");
    // Verifies honest reporting:
    assert.match(status.statusMessage, /Porcupine credentials\/model not found/i);
    assert.match(status.error!, /PICOVOICE_ACCESS_KEY/i);
  });
});

describe("3. Voice Activity Detection (VAD) & Pre-Roll Audio Buffer", () => {
  it("computes RMS energy accurately", () => {
    const silence = new Int16Array(512);
    assert.equal(VoiceActivityDetector.calculateRms(silence), 0);

    const sound = new Int16Array(512).fill(1000);
    assert.equal(Math.round(VoiceActivityDetector.calculateRms(sound)), 1000);
  });

  it("preserves pre-roll audio frames prior to speech onset", () => {
    const vad = new VoiceActivityDetector({
      sampleRate: 16000,
      frameSize: 256,
      preRollDurationMs: 100 // ~1600 samples
    });

    // Feed background noise frames
    const noiseFrame = new Int16Array(256).fill(50);
    for (let i = 0; i < 4; i++) {
      vad.processFrame(noiseFrame);
    }

    const preRoll = vad.readPreRoll();
    assert.ok(preRoll.length > 0);
    assert.equal(preRoll[0], 50);
  });

  it("triggers onSpeechEnd after silence timeout is reached", () => {
    let speechEnded = false;
    let totalMs = 0;

    const vad = new VoiceActivityDetector({
      sampleRate: 16000,
      frameSize: 256,
      energyThreshold: 200,
      silenceDurationMs: 64, // 4 silent frames at 16ms/frame
      onSpeechEnd: (_buffer, dur) => {
        speechEnded = true;
        totalMs = dur;
      }
    });

    // 1. Two loud frames to start speech
    const loudFrame = new Int16Array(256).fill(2000);
    vad.processFrame(loudFrame);
    vad.processFrame(loudFrame);
    assert.equal(vad.getIsSpeaking(), true);

    // 2. Silent frames to trigger endpoint
    const silentFrame = new Int16Array(256).fill(10);
    for (let i = 0; i < 6; i++) {
      vad.processFrame(silentFrame);
    }

    assert.equal(speechEnded, true);
    assert.ok(totalMs > 0);
    assert.equal(vad.getIsSpeaking(), false);
  });
});

describe("4. 11-State Voice Lifecycle & Interaction Controller", () => {
  it("enforces proper state transitions and initial DISABLED state", () => {
    const fsm = new VoiceStateMachine();
    assert.equal(fsm.getState(), "DISABLED");

    fsm.startListening();
    assert.equal(fsm.getState(), "IDLE_LISTENING");
  });

  it("handles 'Friday, are you listening?' query with exact required response", async () => {
    let spokenText = "";
    const fsm = new VoiceStateMachine({
      onSpeakResponse: async (text) => {
        spokenText = text;
      }
    });

    fsm.startListening();
    await fsm.handleWakeWordDetected({
      detected: true,
      keyword: "Hey Friday",
      remainingText: "are you listening",
      timestamp: Date.now()
    });

    assert.equal(spokenText, "Yes, sir. I'm listening. How can I help you?");
    assert.equal(fsm.getState(), "FOLLOW_UP_LISTENING");
  });

  it("handles embedded command: 'Hey Friday, open Chrome' immediately", async () => {
    let executedCommand = "";
    const fsm = new VoiceStateMachine({
      onExecuteCommand: async (cmd) => {
        executedCommand = cmd;
        return { success: true, command: cmd, responseSpeech: "Opening Google Chrome, sir." };
      }
    });

    fsm.startListening();
    await fsm.handleWakeWordDetected({
      detected: true,
      keyword: "Hey Friday",
      remainingText: "open Chrome",
      timestamp: Date.now()
    });

    assert.equal(executedCommand, "open Chrome");
    assert.equal(fsm.getState(), "FOLLOW_UP_LISTENING");
  });

  it("prevents duplicate execution with re-entrant debounce lock", async () => {
    let wakeCount = 0;
    const fsm = new VoiceStateMachine({
      onStateChange: (e) => {
        if (e.currentState === "WAKE_DETECTED") wakeCount++;
      }
    });

    fsm.startListening();

    // First trigger
    await fsm.handleWakeWordDetected({
      detected: true,
      keyword: "Hey Friday",
      remainingText: "",
      timestamp: Date.now()
    });

    // Immediate second trigger while in CAPTURING_COMMAND
    await fsm.handleWakeWordDetected({
      detected: true,
      keyword: "Hey Friday",
      remainingText: "",
      timestamp: Date.now()
    });

    // Should only have triggered once!
    assert.equal(wakeCount, 1);
  });
});

describe("5. Command Processor Task Engine Routing", () => {
  it("generates natural in-character verbal responses", () => {
    const proc = new CommandProcessor();
    // Test the internal speech generator by calling executeCommand for conversational queries
    proc.executeCommand("who are you").then((res) => {
      assert.match(res.responseSpeech!, /Mr\. Friday/i);
    });
  });
});
