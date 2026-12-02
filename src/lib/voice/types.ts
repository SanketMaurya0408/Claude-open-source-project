/**
 * Mr. Friday Voice System — Core Types & State Contracts
 * 
 * Defines the complete 11-state voice lifecycle, wake-word provider interfaces,
 * audio capture configurations, and command execution contracts.
 */

export type VoiceState =
  | "DISABLED"
  | "IDLE_LISTENING"
  | "WAKE_DETECTED"
  | "ACKNOWLEDGING"
  | "CAPTURING_COMMAND"
  | "PROCESSING_COMMAND"
  | "EXECUTING_TASK"
  | "SPEAKING_RESPONSE"
  | "FOLLOW_UP_LISTENING"
  | "RETURNING_TO_IDLE"
  | "ERROR_RECOVERY";

export type WakeWordEngineType = "porcupine" | "openwakeword" | "local_vad_keyword" | "webspeech";

export interface WakeWordEngineStatus {
  engine: WakeWordEngineType;
  available: boolean;
  active: boolean;
  keyword: string; // e.g. "Hey Friday"
  modelPath?: string;
  hasValidModel: boolean;
  hasValidCredentials: boolean;
  statusMessage: string;
  error?: string;
}

export interface WakeWordConfig {
  engine: WakeWordEngineType;
  wakePhrase: string; // default "Hey Friday"
  sensitivity: number; // 0.0 .. 1.0 (or 0 .. 100)
  porcupineAccessKey?: string;
  porcupineModelPath?: string;
  openWakeWordModelPath?: string;
}

export interface AudioDevice {
  deviceId: string;
  label: string;
  groupId?: string;
  isDefault?: boolean;
}

export interface VoiceSystemConfig {
  enabled: boolean;
  alwaysListen: boolean; // Continue listening when dashboard is minimized or closed
  autoStartOnBoot: boolean; // Launch on Windows startup
  wakeConfig: WakeWordConfig;
  selectedMicId: string;
  silenceTimeoutMs: number; // e.g. 900ms - 1200ms
  maxCommandDurationMs: number; // e.g. 15000ms
  followUpTimeoutMs: number; // e.g. 6000ms
  enableVoiceResponse: boolean; // whether Mr. Friday speaks replies aloud
}

export interface WakeDetectionResult {
  detected: boolean;
  keyword?: string;
  confidence?: number;
  remainingText?: string; // If user said "Hey Friday, open Chrome", contains "open Chrome"
  timestamp: number;
}

export interface CommandExecutionResult {
  success: boolean;
  command: string;
  taskId?: string;
  responseSpeech?: string;
  error?: string;
}

export interface VoiceStateEvent {
  previousState: VoiceState;
  currentState: VoiceState;
  reason?: string;
  timestamp: number;
  metadata?: Record<string, unknown>;
}
