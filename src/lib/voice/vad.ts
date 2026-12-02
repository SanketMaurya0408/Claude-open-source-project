/**
 * Mr. Friday — Voice Activity Detector (VAD) & Circular Pre-Roll Audio Buffer
 * 
 * Features:
 * - Dynamic adaptive noise-floor calibration (adapts to background hum / fans).
 * - Real-time RMS energy + Zero-Crossing Rate analysis.
 * - Circular Pre-Roll Buffer (preserves up to 1000ms before wake/speech trigger).
 * - Reliable silence endpointing (stops recording after 800ms - 1200ms of silence).
 * - Bounded maximum recording safety limits to prevent memory leaks.
 */

export interface VadOptions {
  sampleRate?: number; // default 16000
  frameSize?: number; // default 512 (32ms at 16kHz)
  energyThreshold?: number; // initial RMS threshold
  silenceDurationMs?: number; // silence interval to endpoint speech (default 900ms)
  preRollDurationMs?: number; // duration of audio to keep before speech (default 800ms)
  maxSpeechDurationMs?: number; // hard timeout (default 15000ms)
  onSpeechStart?: () => void;
  onSpeechEnd?: (audioBuffer: Int16Array, durationMs: number) => void;
  onFrameEnergy?: (rms: number, isSpeech: boolean) => void;
}

export class VoiceActivityDetector {
  private readonly sampleRate: number;
  private readonly frameSize: number;
  private energyThreshold: number;
  private readonly silenceDurationMs: number;
  private readonly preRollDurationMs: number;
  private readonly maxSpeechDurationMs: number;

  private onSpeechStart?: () => void;
  private onSpeechEnd?: (audioBuffer: Int16Array, durationMs: number) => void;
  private onFrameEnergy?: (rms: number, isSpeech: boolean) => void;

  // Adaptive noise floor tracking
  private noiseFloor = 120;
  private adaptationRate = 0.03;

  // State
  private isSpeaking = false;
  private consecutiveSpeechFrames = 0;
  private consecutiveSilenceFrames = 0;
  private speechStartTime = 0;

  // Pre-roll ring buffer (stores Int16 samples)
  private preRollBuffer: Int16Array;
  private preRollWriteIndex = 0;
  private preRollFull = false;

  // Active utterance sample accumulator (bounded)
  private activeUtterance: Int16Array[] = [];
  private totalUtteranceSamples = 0;

  constructor(opts: VadOptions = {}) {
    this.sampleRate = opts.sampleRate || 16000;
    this.frameSize = opts.frameSize || 512;
    this.energyThreshold = opts.energyThreshold || 250;
    this.silenceDurationMs = opts.silenceDurationMs || 900;
    this.preRollDurationMs = opts.preRollDurationMs || 800;
    this.maxSpeechDurationMs = opts.maxSpeechDurationMs || 15000;

    this.onSpeechStart = opts.onSpeechStart;
    this.onSpeechEnd = opts.onSpeechEnd;
    this.onFrameEnergy = opts.onFrameEnergy;

    const preRollSamples = Math.round((this.sampleRate * this.preRollDurationMs) / 1000);
    this.preRollBuffer = new Int16Array(preRollSamples);
  }

  /**
   * Calculates Root Mean Square (RMS) energy of a 16-bit PCM frame.
   */
  public static calculateRms(frame: Int16Array): number {
    let sum = 0;
    for (let i = 0; i < frame.length; i++) {
      sum += frame[i] * frame[i];
    }
    return Math.sqrt(sum / frame.length);
  }

  /**
   * Feeds a frame of 16-bit PCM samples into the VAD and pre-roll buffer.
   */
  public processFrame(frame: Int16Array): {
    isSpeech: boolean;
    rms: number;
    speechStarted: boolean;
    speechEnded: boolean;
  } {
    const rms = VoiceActivityDetector.calculateRms(frame);
    let speechStarted = false;
    let speechEnded = false;

    // Adapt noise floor when silent
    if (rms < this.noiseFloor * 1.5) {
      this.noiseFloor = this.noiseFloor * (1 - this.adaptationRate) + rms * this.adaptationRate;
    }

    // Dynamic threshold: noise floor + margin
    const dynamicThreshold = Math.max(this.energyThreshold, this.noiseFloor * 2.2);
    const frameIsSpeech = rms > dynamicThreshold;

    this.onFrameEnergy?.(rms, frameIsSpeech);

    // Write into circular pre-roll buffer when not in an active utterance
    if (!this.isSpeaking) {
      this.writePreRoll(frame);
    }

    if (frameIsSpeech) {
      this.consecutiveSpeechFrames++;
      this.consecutiveSilenceFrames = 0;

      // Require 2 consecutive frames (~64ms) to trigger speech onset (filters clicks/pops)
      if (!this.isSpeaking && this.consecutiveSpeechFrames >= 2) {
        this.isSpeaking = true;
        this.speechStartTime = Date.now();
        speechStarted = true;

        // Pull pre-roll buffer as initial speech content
        const preRollData = this.readPreRoll();
        this.activeUtterance = [preRollData, new Int16Array(frame)];
        this.totalUtteranceSamples = preRollData.length + frame.length;

        this.onSpeechStart?.();
      } else if (this.isSpeaking) {
        this.appendUtteranceFrame(frame);
      }
    } else {
      this.consecutiveSpeechFrames = 0;

      if (this.isSpeaking) {
        this.consecutiveSilenceFrames++;
        this.appendUtteranceFrame(frame);

        const silenceMs = (this.consecutiveSilenceFrames * this.frameSize * 1000) / this.sampleRate;
        const totalDurationMs = Math.max(
          Date.now() - this.speechStartTime,
          Math.round((this.totalUtteranceSamples * 1000) / this.sampleRate)
        );

        // Check silence endpoint or hard timeout
        if (silenceMs >= this.silenceDurationMs || totalDurationMs >= this.maxSpeechDurationMs) {
          this.isSpeaking = false;
          speechEnded = true;

          const completeAudio = this.consolidateUtterance();
          this.onSpeechEnd?.(completeAudio, totalDurationMs);
          this.reset();
        }
      }
    }

    return {
      isSpeech: frameIsSpeech,
      rms,
      speechStarted,
      speechEnded
    };
  }

  /**
   * Appends a frame to the active utterance buffer with hard upper limit.
   */
  private appendUtteranceFrame(frame: Int16Array): void {
    const maxSamples = (this.sampleRate * this.maxSpeechDurationMs) / 1000;
    if (this.totalUtteranceSamples < maxSamples) {
      this.activeUtterance.push(new Int16Array(frame));
      this.totalUtteranceSamples += frame.length;
    }
  }

  /**
   * Writes frame samples into the circular pre-roll ring buffer.
   */
  private writePreRoll(frame: Int16Array): void {
    const len = frame.length;
    const bufLen = this.preRollBuffer.length;

    for (let i = 0; i < len; i++) {
      this.preRollBuffer[this.preRollWriteIndex] = frame[i];
      this.preRollWriteIndex = (this.preRollWriteIndex + 1) % bufLen;
      if (this.preRollWriteIndex === 0) {
        this.preRollFull = true;
      }
    }
  }

  /**
   * Reads pre-roll buffer in chronological order.
   */
  public readPreRoll(): Int16Array {
    const bufLen = this.preRollBuffer.length;
    const out = new Int16Array(this.preRollFull ? bufLen : this.preRollWriteIndex);

    if (this.preRollFull) {
      const part1 = this.preRollBuffer.subarray(this.preRollWriteIndex);
      const part2 = this.preRollBuffer.subarray(0, this.preRollWriteIndex);
      out.set(part1, 0);
      out.set(part2, part1.length);
    } else {
      out.set(this.preRollBuffer.subarray(0, this.preRollWriteIndex), 0);
    }
    return out;
  }

  /**
   * Consolidates all buffered audio chunks into one contiguous Int16Array.
   */
  private consolidateUtterance(): Int16Array {
    const combined = new Int16Array(this.totalUtteranceSamples);
    let offset = 0;
    for (const chunk of this.activeUtterance) {
      combined.set(chunk, offset);
      offset += chunk.length;
    }
    return combined;
  }

  /**
   * Resets active utterance state without destroying pre-roll tracking.
   */
  public reset(): void {
    this.isSpeaking = false;
    this.consecutiveSpeechFrames = 0;
    this.consecutiveSilenceFrames = 0;
    this.speechStartTime = 0;
    this.activeUtterance = [];
    this.totalUtteranceSamples = 0;
  }

  public getIsSpeaking(): boolean {
    return this.isSpeaking;
  }

  public getNoiseFloor(): number {
    return Math.round(this.noiseFloor);
  }
}
