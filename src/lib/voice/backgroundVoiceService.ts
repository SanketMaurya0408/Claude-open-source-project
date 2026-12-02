/**
 * Mr. Friday — Background Voice Service & Audio Stream Manager
 * 
 * Orchestrates:
 * 1. Background microphone streaming via Web Audio API (16kHz).
 * 2. Voice Activity Detection (VAD) with pre-roll buffering.
 * 3. Replaceable wake-word detection (Porcupine / openWakeWord / Local VAD).
 * 4. 11-State voice lifecycle state machine.
 * 5. Automatic microphone disconnection / reconnection resilience.
 * 6. Non-blocking operation: consumes < 1% CPU while idling in background.
 */

import { VoiceActivityDetector } from "./vad";
import { WakeWordManager } from "./wakeWordEngine";
import { VoiceStateMachine } from "./voiceStateMachine";
import { CommandProcessor } from "./commandProcessor";
import { playJarvisSound } from "../jarvisSounds";
import type {
  VoiceState,
  VoiceStateEvent,
  VoiceSystemConfig,
  AudioDevice,
  WakeWordEngineStatus
} from "./types";

export class BackgroundVoiceService {
  private static instance: BackgroundVoiceService | null = null;

  private config: VoiceSystemConfig;
  private stateMachine: VoiceStateMachine;
  private wakeManager: WakeWordManager;
  private vad: VoiceActivityDetector;
  private commandProcessor: CommandProcessor;

  private audioContext: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private processorNode: ScriptProcessorNode | null = null;

  private availableMics: AudioDevice[] = [];
  private isInitializing = false;
  private isReconnecting = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  // Speech recognition engine for capturing natural language commands
  private recognition: any = null;
  private isRecognitionActive = false;

  private onStateChangeCallbacks = new Set<(event: VoiceStateEvent) => void>();
  private onMicsChangedCallbacks = new Set<(mics: AudioDevice[]) => void>();

  public static getInstance(config?: Partial<VoiceSystemConfig>): BackgroundVoiceService {
    if (!BackgroundVoiceService.instance) {
      BackgroundVoiceService.instance = new BackgroundVoiceService(config);
    }
    return BackgroundVoiceService.instance;
  }

  constructor(config?: Partial<VoiceSystemConfig>) {
    this.config = {
      enabled: config?.enabled ?? true,
      alwaysListen: config?.alwaysListen ?? true,
      autoStartOnBoot: config?.autoStartOnBoot ?? false,
      wakeConfig: {
        engine: config?.wakeConfig?.engine ?? "local_vad_keyword",
        wakePhrase: config?.wakeConfig?.wakePhrase ?? "Hey Friday",
        sensitivity: config?.wakeConfig?.sensitivity ?? 0.65,
        porcupineAccessKey: config?.wakeConfig?.porcupineAccessKey,
        porcupineModelPath: config?.wakeConfig?.porcupineModelPath,
        openWakeWordModelPath: config?.wakeConfig?.openWakeWordModelPath
      },
      selectedMicId: config?.selectedMicId ?? "",
      silenceTimeoutMs: config?.silenceTimeoutMs ?? 950,
      maxCommandDurationMs: config?.maxCommandDurationMs ?? 15000,
      followUpTimeoutMs: config?.followUpTimeoutMs ?? 6000,
      enableVoiceResponse: config?.enableVoiceResponse ?? true
    };

    this.wakeManager = new WakeWordManager(this.config.wakeConfig);

    this.commandProcessor = new CommandProcessor({
      speakFn: async (text: string) => this.speak(text)
    });

    this.stateMachine = new VoiceStateMachine({
      onStateChange: (event) => this.handleStateTransition(event),
      onAcknowledgeWake: async (phrase, hasEmbedded) => {
        playJarvisSound("startup");
        if (!hasEmbedded) {
          const personality = this.commandProcessor.getPersonality();
          const isUnfiltered = personality.mode === "unfiltered_companion";
          const ackSpeech = isUnfiltered ? "Yes, boss. I'm listening." : "Yes, sir. I'm listening.";
          await this.speak(ackSpeech);
        }
      },
      onExecuteCommand: async (cmd) => this.commandProcessor.executeCommand(cmd),
      onSpeakResponse: async (text) => this.speak(text),
      playChime: (type) => {
        if (type === "wake") playJarvisSound("startup");
        else if (type === "complete") playJarvisSound("standby");
      }
    });

    this.vad = new VoiceActivityDetector({
      sampleRate: 16000,
      frameSize: 512,
      silenceDurationMs: this.config.silenceTimeoutMs,
      maxSpeechDurationMs: this.config.maxCommandDurationMs,
      onSpeechStart: () => {
        // Barge-in: if currently speaking, interrupt output immediately
        if (this.stateMachine.getState() === "SPEAKING_RESPONSE" || this.stateMachine.getState() === "ACKNOWLEDGING") {
          console.log("[BackgroundVoiceService] VAD detected speech during response. Interruping TTS.");
          if (typeof window !== "undefined" && window.speechSynthesis) {
            window.speechSynthesis.cancel();
          }
          this.stateMachine.handleBargeIn();
        }
      },
      onSpeechEnd: (_audioBuffer, durationMs) => {
        // When capturing command, speech ended -> process command
        if (this.stateMachine.getState() === "CAPTURING_COMMAND" || this.stateMachine.getState() === "FOLLOW_UP_LISTENING") {
          console.log(`[BackgroundVoiceService] Speech ended after ${durationMs}ms`);
        }
      }
    });

    this.initSpeechRecognition();
    this.setupDeviceChangeListener();
  }

  /**
   * Initializes local Web Speech API instance for continuous candidate matching & command recognition.
   */
  private initSpeechRecognition(): void {
    if (typeof window === "undefined") return;

    const SpeechRec = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRec) return;

    try {
      this.recognition = new SpeechRec();
      this.recognition.continuous = true;
      this.recognition.interimResults = true;
      this.recognition.maxAlternatives = 3;
      // en-IN recognizes English, Hindi loan words, and Hinglish slang ("bhai", "yaar", "kholo") seamlessly
      this.recognition.lang = "en-IN";

      this.recognition.onresult = (event: any) => {
        this.handleRecognitionResult(event);
      };

      this.recognition.onerror = (event: any) => {
        // Ignored non-fatal errors like "no-speech"
        if (event.error !== "no-speech" && event.error !== "aborted") {
          console.warn("[BackgroundVoiceService] SpeechRecognition error:", event.error);
        }
      };

      this.recognition.onend = () => {
        this.isRecognitionActive = false;
        // Auto-restart if listening is intended
        if (this.stateMachine.isListening() && this.config.enabled) {
          setTimeout(() => {
            this.startRecognitionSafe();
          }, 300);
        }
      };
    } catch (e) {
      console.warn("[BackgroundVoiceService] SpeechRecognition init failed:", e);
    }
  }

  private startRecognitionSafe(): void {
    if (!this.recognition || this.isRecognitionActive) return;
    try {
      this.recognition.start();
      this.isRecognitionActive = true;
    } catch {
      // already started or transitioning
    }
  }

  private stopRecognitionSafe(): void {
    if (!this.recognition || !this.isRecognitionActive) return;
    try {
      this.recognition.stop();
      this.isRecognitionActive = false;
    } catch {
      // ignore
    }
  }

  /**
   * Processes interim and final speech recognition transcripts against the wake word and state machine.
   */
  private handleRecognitionResult(event: any): void {
    const currentState = this.stateMachine.getState();

    for (let i = event.resultIndex; i < event.results.length; ++i) {
      const res = event.results[i];
      const transcript = res[0]?.transcript?.trim() || "";
      if (!transcript) continue;

      if (currentState === "IDLE_LISTENING") {
        // Check for wake word in idle state
        const wakeResult = this.wakeManager.processText(transcript);
        if (wakeResult && wakeResult.detected) {
          console.log(`[BackgroundVoiceService] Wake phrase matched: "${wakeResult.keyword}" in: "${transcript}"`);
          this.stateMachine.handleWakeWordDetected(wakeResult);
          return;
        }
      } else if (currentState === "CAPTURING_COMMAND" || currentState === "FOLLOW_UP_LISTENING") {
        // If user re-triggered wake phrase with embedded command during follow-up
        const wakeResult = this.wakeManager.processText(transcript);
        if (wakeResult && wakeResult.detected && wakeResult.remainingText) {
          this.stateMachine.handleCommandCaptured(wakeResult.remainingText);
          return;
        }
        // If final result received during command capture or follow-up, dispatch it!
        if (res.isFinal) {
          console.log(`[BackgroundVoiceService] Command captured: "${transcript}"`);
          this.stateMachine.handleCommandCaptured(transcript);
          return;
        }
      }
    }
  }

  /**
   * Starts background listening lifecycle.
   */
  public async start(): Promise<boolean> {
    if (this.isInitializing) return false;
    this.isInitializing = true;

    try {
      await this.refreshMicrophones();
      await this.wakeManager.initialize(this.config.wakeConfig);
      await this.startMicrophoneStream();

      this.startRecognitionSafe();
      this.stateMachine.startListening();

      console.log(`[BackgroundVoiceService] Background listening active for "${this.config.wakeConfig.wakePhrase}"`);
      return true;
    } catch (err: any) {
      console.error("[BackgroundVoiceService] Failed to start voice service:", err);
      this.stateMachine.triggerErrorRecovery(`Mic start failed: ${err?.message}`);
      return false;
    } finally {
      this.isInitializing = false;
    }
  }

  /**
   * Stops background listening and releases audio resources.
   */
  public async stop(): Promise<void> {
    this.stateMachine.stopListening();
    this.stopRecognitionSafe();
    this.stopMicrophoneStream();
    await this.wakeManager.stop();
    console.log("[BackgroundVoiceService] Background listening stopped.");
  }

  public pause(): void {
    this.stateMachine.pause();
    this.stopRecognitionSafe();
  }

  public resume(): void {
    this.stateMachine.resume();
    this.startRecognitionSafe();
  }

  /**
   * Attaches to the selected microphone device and configures the Web Audio graph.
   */
  private async startMicrophoneStream(): Promise<void> {
    this.stopMicrophoneStream();

    if (typeof window === "undefined" || !navigator.mediaDevices) return;

    const constraints: MediaStreamConstraints = {
      audio: {
        deviceId: this.config.selectedMicId ? { exact: this.config.selectedMicId } : undefined,
        channelCount: 1,
        sampleRate: 16000,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      },
      video: false
    };

    this.mediaStream = await navigator.mediaDevices.getUserMedia(constraints);

    const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
    this.audioContext = new AudioContextClass({ sampleRate: 16000 });

    this.sourceNode = this.audioContext.createMediaStreamSource(this.mediaStream);

    // 512 frame buffer = 32ms frames at 16kHz
    this.processorNode = this.audioContext.createScriptProcessor(512, 1, 1);
    this.processorNode.onaudioprocess = (e) => this.handleAudioFrame(e);

    this.sourceNode.connect(this.processorNode);
    this.processorNode.connect(this.audioContext.destination);
  }

  private stopMicrophoneStream(): void {
    if (this.processorNode) {
      this.processorNode.disconnect();
      this.processorNode = null;
    }
    if (this.sourceNode) {
      this.sourceNode.disconnect();
      this.sourceNode = null;
    }
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((track) => track.stop());
      this.mediaStream = null;
    }
    if (this.audioContext && this.audioContext.state !== "closed") {
      this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }
  }

  /**
   * Processes real-time 16kHz PCM audio frame through VAD & Wake Word detector.
   */
  private handleAudioFrame(event: AudioProcessingEvent): void {
    const inputFloat = event.inputBuffer.getChannelData(0);
    const int16Frame = new Int16Array(inputFloat.length);

    for (let i = 0; i < inputFloat.length; i++) {
      const s = Math.max(-1, Math.min(1, inputFloat[i]));
      int16Frame[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }

    // Process through VAD
    this.vad.processFrame(int16Frame);

    // Process through active Wake Word engine
    this.wakeManager.processAudioChunk(int16Frame);
  }

  /**
   * Resilient automatic microphone reconnection when a device is plugged/unplugged.
   */
  private setupDeviceChangeListener(): void {
    if (typeof window === "undefined" || !navigator.mediaDevices) return;

    navigator.mediaDevices.ondevicechange = async () => {
      console.log("[BackgroundVoiceService] Audio device change detected. Re-evaluating microphones...");
      if (this.isReconnecting) return;
      this.isReconnecting = true;

      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(async () => {
        try {
          await this.refreshMicrophones();
          if (this.stateMachine.isListening()) {
            await this.startMicrophoneStream();
          }
        } catch (e) {
          console.warn("[BackgroundVoiceService] Auto-reconnect failed:", e);
        } finally {
          this.isReconnecting = false;
        }
      }, 1000);
    };
  }

  public async refreshMicrophones(): Promise<AudioDevice[]> {
    if (typeof window === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
      return [];
    }

    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const audioInputs = devices
        .filter((d) => d.kind === "audioinput")
        .map((d, index) => ({
          deviceId: d.deviceId,
          label: d.label || `Microphone ${index + 1}`,
          groupId: d.groupId,
          isDefault: d.deviceId === "default" || index === 0
        }));

      this.availableMics = audioInputs;
      for (const cb of this.onMicsChangedCallbacks) {
        cb(this.availableMics);
      }
      return audioInputs;
    } catch {
      return [];
    }
  }

  public async setMicrophone(deviceId: string): Promise<boolean> {
    this.config.selectedMicId = deviceId;
    if (this.stateMachine.isListening()) {
      await this.startMicrophoneStream();
    }
    return true;
  }

  public async setWakePhrase(phrase: string): Promise<void> {
    this.config.wakeConfig.wakePhrase = phrase;
    await this.wakeManager.initialize(this.config.wakeConfig);
  }

  public async setEngine(engine: "porcupine" | "openwakeword" | "local_vad_keyword"): Promise<WakeWordEngineStatus> {
    this.config.wakeConfig.engine = engine;
    return await this.wakeManager.switchEngine(engine);
  }

  public setAlwaysListen(enabled: boolean): void {
    this.config.alwaysListen = enabled;
  }

  /**
   * Speaks verbal responses using SpeechSynthesis with Mr. Friday natural pitch/rate.
   */
  public async speak(text: string): Promise<void> {
    if (!this.config.enableVoiceResponse || typeof window === "undefined" || !window.speechSynthesis) {
      return;
    }

    return new Promise((resolve) => {
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.rate = 1.05;
      utterance.pitch = 0.95;

      // Select an English or natural system voice
      const voices = window.speechSynthesis.getVoices();
      const preferred = voices.find((v) => /natural|david|george|zira/i.test(v.name)) || voices[0];
      if (preferred) utterance.voice = preferred;

      utterance.onend = () => resolve();
      utterance.onerror = () => resolve();

      window.speechSynthesis.speak(utterance);
    });
  }

  private handleStateTransition(event: VoiceStateEvent): void {
    console.log(`[BackgroundVoiceService] State: ${event.previousState} -> ${event.currentState} (${event.reason || "normal"})`);
    for (const cb of this.onStateChangeCallbacks) {
      cb(event);
    }
  }

  public onStateChange(callback: (event: VoiceStateEvent) => void): () => void {
    this.onStateChangeCallbacks.add(callback);
    return () => this.onStateChangeCallbacks.delete(callback);
  }

  public onMicrophonesChange(callback: (mics: AudioDevice[]) => void): () => void {
    this.onMicsChangedCallbacks.add(callback);
    return () => this.onMicsChangedCallbacks.delete(callback);
  }

  public getState(): VoiceState {
    return this.stateMachine.getState();
  }

  public getConfig(): VoiceSystemConfig {
    return { ...this.config };
  }

  public getWakeStatus(): WakeWordEngineStatus {
    return this.wakeManager.getStatus();
  }

  public getAvailableMicrophones(): AudioDevice[] {
    return [...this.availableMics];
  }
}
