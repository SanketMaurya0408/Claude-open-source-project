/**
 * JARVIS Sound Effects System — Synthesized via Web Audio API.
 * 
 * Generates futuristic Iron Man / Ultron cybernetic sound effects in real-time
 * with zero external asset dependencies (cannot fail from missing files, CORS,
 * or broken paths).
 */

export type JarvisSoundType =
  | "startup"
  | "wake"
  | "task_start"
  | "task_success"
  | "question"
  | "standby"
  | "error"
  | "telemetry_pulse";

class JarvisSoundEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private soundEnabled = true;

  constructor() {
    // Check if muted in local storage
    if (typeof window !== "undefined") {
      const stored = localStorage.getItem("unknown_ai_sound_enabled");
      if (stored !== null) {
        this.soundEnabled = stored === "true";
      }
    }
  }

  private initContext(): AudioContext | null {
    if (typeof window === "undefined") return null;
    try {
      const Ctx = (window as any).AudioContext || (window as any).webkitAudioContext;
      if (!Ctx) return null;
      if (!this.ctx || this.ctx.state === "closed") {
        const ctx = new Ctx() as AudioContext;
        this.ctx = ctx;
        const gain = ctx.createGain();
        gain.gain.setValueAtTime(0.25, ctx.currentTime); // Safe master volume
        gain.connect(ctx.destination);
        this.masterGain = gain;
      }
      if (this.ctx.state === "suspended") {
        void this.ctx.resume().catch(() => {});
      }
      return this.ctx;
    } catch {
      return null;
    }
  }

  public setSoundEnabled(enabled: boolean): void {
    this.soundEnabled = enabled;
    if (typeof window !== "undefined") {
      localStorage.setItem("unknown_ai_sound_enabled", String(enabled));
    }
  }

  public isSoundEnabled(): boolean {
    return this.soundEnabled;
  }

  public play(type: JarvisSoundType, customVolume = 1.0): void {
    if (!this.soundEnabled) return;
    const ctx = this.initContext();
    if (!ctx || !this.masterGain) return;

    try {
      const now = ctx.currentTime;
      switch (type) {
        case "startup":
          this.playStartup(ctx, now, customVolume);
          break;
        case "wake":
          this.playWake(ctx, now, customVolume);
          break;
        case "task_start":
          this.playTaskStart(ctx, now, customVolume);
          break;
        case "task_success":
          this.playTaskSuccess(ctx, now, customVolume);
          break;
        case "question":
          this.playQuestion(ctx, now, customVolume);
          break;
        case "standby":
          this.playStandby(ctx, now, customVolume);
          break;
        case "error":
          this.playError(ctx, now, customVolume);
          break;
        case "telemetry_pulse":
          this.playTelemetryPulse(ctx, now, customVolume);
          break;
      }
    } catch (err) {
      console.warn("[JarvisSound] Audio playback failed:", err);
    }
  }

  /**
   * Arc Reactor power-on resonance:
   * Sub-bass swell rising from 65Hz to 260Hz, accompanied by a resonant sweep,
   * culminating in a high harmonic crystalline ping.
   */
  private playStartup(ctx: AudioContext, now: number, vol: number): void {
    const gain = ctx.createGain();
    gain.connect(this.masterGain!);

    // Sub-bass reactor spool
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    osc.type = "sawtooth";
    filter.type = "lowpass";

    osc.frequency.setValueAtTime(65, now);
    osc.frequency.exponentialRampToValueAtTime(260, now + 0.45);

    filter.frequency.setValueAtTime(150, now);
    filter.frequency.exponentialRampToValueAtTime(1600, now + 0.45);
    filter.Q.setValueAtTime(4.0, now);

    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(0.28 * vol, now + 0.35);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.55);

    osc.connect(filter);
    filter.connect(gain);
    osc.start(now);
    osc.stop(now + 0.6);

    // Harmonic chime burst at peak
    const chime = ctx.createOscillator();
    const chimeGain = ctx.createGain();
    chime.type = "sine";
    chime.frequency.setValueAtTime(1046.5, now + 0.32); // C6
    chime.frequency.exponentialRampToValueAtTime(1318.5, now + 0.45); // E6

    chimeGain.gain.setValueAtTime(0.001, now + 0.32);
    chimeGain.gain.exponentialRampToValueAtTime(0.22 * vol, now + 0.36);
    chimeGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.85);

    chime.connect(chimeGain);
    chimeGain.connect(this.masterGain!);
    chime.start(now + 0.32);
    chime.stop(now + 0.9);
  }

  /**
   * Futuristic activation chirp:
   * Dual-frequency upward laser sweep (587Hz -> 880Hz -> 1320Hz).
   */
  private playWake(ctx: AudioContext, now: number, vol: number): void {
    const tones = [
      { startFreq: 587, endFreq: 880, start: 0, dur: 0.09 },
      { startFreq: 880, endFreq: 1320, start: 0.08, dur: 0.12 },
    ];

    tones.forEach(({ startFreq, endFreq, start, dur }) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(startFreq, now + start);
      osc.frequency.exponentialRampToValueAtTime(endFreq, now + start + dur);

      gain.gain.setValueAtTime(0.001, now + start);
      gain.gain.exponentialRampToValueAtTime(0.24 * vol, now + start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + start + dur);

      osc.connect(gain);
      gain.connect(this.masterGain!);
      osc.start(now + start);
      osc.stop(now + start + dur + 0.02);
    });
  }

  /**
   * Tactical cybernetic engagement pulse:
   * Staccato twin tech pulses.
   */
  private playTaskStart(ctx: AudioContext, now: number, vol: number): void {
    const pulses = [
      { freq: 740, start: 0, dur: 0.06 },
      { freq: 1108, start: 0.07, dur: 0.08 },
    ];

    pulses.forEach(({ freq, start, dur }) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(freq, now + start);

      gain.gain.setValueAtTime(0.001, now + start);
      gain.gain.exponentialRampToValueAtTime(0.18 * vol, now + start + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + start + dur);

      osc.connect(gain);
      gain.connect(this.masterGain!);
      osc.start(now + start);
      osc.stop(now + start + dur);
    });
  }

  /**
   * Affirmative 4-tone ascending crystalline arpeggio:
   * C5 (523Hz) -> E5 (659Hz) -> G5 (784Hz) -> C6 (1046Hz).
   */
  private playTaskSuccess(ctx: AudioContext, now: number, vol: number): void {
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((freq, idx) => {
      const delay = idx * 0.075;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + delay);

      const decay = idx === notes.length - 1 ? 0.45 : 0.2;
      gain.gain.setValueAtTime(0.001, now + delay);
      gain.gain.exponentialRampToValueAtTime(0.2 * vol, now + delay + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + delay + decay);

      osc.connect(gain);
      gain.connect(this.masterGain!);
      osc.start(now + delay);
      osc.stop(now + delay + decay + 0.05);
    });
  }

  /**
   * Attention alert ping (question / permission prompt):
   * Dual harmonic bell (F5 698Hz + A5 880Hz).
   */
  private playQuestion(ctx: AudioContext, now: number, vol: number): void {
    [698.46, 880.0].forEach((freq) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now);

      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.22 * vol, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.38);

      osc.connect(gain);
      gain.connect(this.masterGain!);
      osc.start(now);
      osc.stop(now + 0.4);
    });
  }

  /**
   * Standby / power-down resonance:
   * Smooth downward frequency sweep from 660Hz down to 80Hz.
   */
  private playStandby(ctx: AudioContext, now: number, vol: number): void {
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(660, now);
    osc.frequency.exponentialRampToValueAtTime(80, now + 0.45);

    filter.type = "lowpass";
    filter.frequency.setValueAtTime(1400, now);
    filter.frequency.exponentialRampToValueAtTime(120, now + 0.45);

    gain.gain.setValueAtTime(0.22 * vol, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.48);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(this.masterGain!);

    osc.start(now);
    osc.stop(now + 0.5);
  }

  /**
   * Warning / error buzz:
   * Cyber dissonant double buzz (220Hz + 207Hz).
   */
  private playError(ctx: AudioContext, now: number, vol: number): void {
    [0, 0.12].forEach((offset) => {
      [220, 207].forEach((freq) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sawtooth";
        osc.frequency.setValueAtTime(freq, now + offset);

        gain.gain.setValueAtTime(0.001, now + offset);
        gain.gain.exponentialRampToValueAtTime(0.15 * vol, now + offset + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.001, now + offset + 0.08);

        osc.connect(gain);
        gain.connect(this.masterGain!);
        osc.start(now + offset);
        osc.stop(now + offset + 0.09);
      });
    });
  }

  /**
   * Subtle telemetry click:
   * High micro-click (1760Hz, 0.03s).
   */
  private playTelemetryPulse(ctx: AudioContext, now: number, vol: number): void {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(1760, now);

    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(0.09 * vol, now + 0.005);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.035);

    osc.connect(gain);
    gain.connect(this.masterGain!);
    osc.start(now);
    osc.stop(now + 0.04);
  }
}

export const jarvisSounds = new JarvisSoundEngine();

export function playJarvisSound(type: JarvisSoundType, customVolume = 1.0): void {
  jarvisSounds.play(type, customVolume);
}
