import React, { useEffect, useRef, useState } from "react";
import { LiveState } from "../../lib/audio";
import { Activity, Cpu, Radio, Zap, Volume2, Sparkles, Orbit } from "lucide-react";
import ultronMatrixImg from "../../assets/jarvis/ultron_core_transparent.png";
import { computeHiDpiCanvasMetrics } from "./canvasMetrics";

interface JarvisArcReactorProps {
  state: LiveState;
  characterState: "idle" | "thinking" | "talking";
  outputAnalyser: AnalyserNode | null;
  inputAnalyser: AnalyserNode | null;
  themeColor?: string;
  brainLabel?: string;
  onImportClick?: () => void;
  showImportPrompt?: boolean;
}

export const JarvisArcReactor: React.FC<JarvisArcReactorProps> = ({
  state,
  characterState,
  outputAnalyser,
  inputAnalyser,
  themeColor = "gold",
  brainLabel = "AUTO",
  onImportClick,
  showImportPrompt = false,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const animFrameRef = useRef<number | null>(null);
  const imageRef = useRef<HTMLCanvasElement | HTMLImageElement | null>(null);
  const [imageLoaded, setImageLoaded] = useState(false);

  const anglesRef = useRef({
    ring1: 0,
    ring2: 0,
    ring3: 0,
    ring4: 0,
    corePulse: 0,
    speedMultiplier: 1,
    undulationPhase: 0,
  });

  const mousePosRef = useRef({ x: 0, y: 0, targetX: 0, targetY: 0 });
  const [hudStats, setHudStats] = useState({
    fps: 60,
    volPercent: 0,
    freqHz: 0,
    statusText: "SYNAPSE NOMINAL",
  });

  const [telemetry, setTelemetry] = useState<{
    cpuPercent: number;
    coresLabel: string;
    ramPercent: number;
    ramUsed: string;
    ramTotal: string;
    diskPercent: number;
    diskMount: string;
    online: boolean;
  }>({
    cpuPercent: 0,
    coresLabel: "--",
    ramPercent: 0,
    ramUsed: "--",
    ramTotal: "--",
    diskPercent: 0,
    diskMount: "C:",
    online: false,
  });

  const [desktopContext, setDesktopContext] = useState<{
    appName: string;
    windowTitle: string;
    projectName: string;
    gitBranch?: string;
    captureStatus: "idle" | "capturing" | "analyzing";
    privacyMode: boolean;
  }>({
    appName: "Desktop",
    windowTitle: "Ready",
    projectName: "Unknown-AI-source-1.5.2",
    gitBranch: "main",
    captureStatus: "idle",
    privacyMode: true,
  });

  useEffect(() => {
    let mounted = true;
    const fetchContext = async () => {
      try {
        const [resCtx, resOrch] = await Promise.all([
          fetch("/api/desktop/context").catch(() => null),
          fetch("/api/orchestration/telemetry").catch(() => null),
        ]);
        if (mounted && resCtx && resCtx.ok) {
          const data = await resCtx.json();
          if (data?.context) {
            const ctx = data.context;
            setDesktopContext((prev) => ({
              ...prev,
              appName: ctx.activeWindow?.appName || prev.appName,
              windowTitle: ctx.activeWindow?.title || prev.windowTitle,
              projectName: ctx.activeProject?.projectName || prev.projectName,
              gitBranch: ctx.activeProject?.gitBranch || prev.gitBranch,
              captureStatus: ctx.captureStatus || prev.captureStatus,
              privacyMode: ctx.privacyMode ?? prev.privacyMode,
            }));
          }
        }
        if (mounted && resOrch && resOrch.ok) {
          const orchData = await resOrch.json();
          if (orchData?.telemetry) {
            const tel = orchData.telemetry;
            setDesktopContext((prev) => ({
              ...prev,
              appName: tel.activeApp || prev.appName,
              projectName: tel.activeProject || prev.projectName,
              privacyMode: tel.screenShieldActive ?? prev.privacyMode,
            }));
          }
        }
      } catch {
        // Fallback
      }
    };
    fetchContext();
    const interval = setInterval(fetchContext, 3000);
    return () => {
      mounted = false;
      clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    let mounted = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const fetchTelemetry = async () => {
      let nextDelay = 3500;
      try {
        const res = await fetch("/api/system-telemetry", { cache: "no-store" });
        if (res.ok) {
          const raw = await res.json();
          const data = raw && typeof raw.result === "object" && raw.result !== null ? raw.result : raw;
          if (mounted && data && (data.cpu || data.ram || data.disks)) {
            const cpu = data.cpu || {};
            const ram = data.ram || {};
            const disks = data.disks || {};
            const firstDiskKey = Object.keys(disks)[0] || "C:";
            const firstDisk = disks[firstDiskKey] || { percent: 0 };
            const phys = Number(cpu.physical_cores) || 0;
            const logical = Number(cpu.logical_cores) || 0;
            const coresLabel = phys && logical && phys !== logical
              ? `${phys}C / ${logical}T`
              : `${logical || phys || "--"} CORES`;

            setTelemetry({
              cpuPercent: Math.round(Number(cpu.percent) || 0),
              coresLabel,
              ramPercent: Math.round(Number(ram.percent) || 0),
              ramUsed: String(ram.used || "--"),
              ramTotal: String(ram.total || "--"),
              diskPercent: Math.round(Number(firstDisk.percent) || 0),
              diskMount: firstDiskKey.replace(/[\\/]/g, ""),
              online: true,
            });
          } else {
            nextDelay = 1200;
          }
        } else {
          nextDelay = 1200;
        }
      } catch {
        nextDelay = 1500;
      }
      if (mounted) timer = setTimeout(fetchTelemetry, nextDelay);
    };

    void fetchTelemetry();
    return () => {
      mounted = false;
      if (timer) clearTimeout(timer);
    };
  }, []);

  // Preload cleaned centered holographic matrix sprite with a gentle outer radial fade
  useEffect(() => {
    const img = new Image();
    img.src = ultronMatrixImg;
    img.onload = () => {
      const size = 640;
      const offscreen = document.createElement("canvas");
      offscreen.width = size;
      offscreen.height = size;
      const octx = offscreen.getContext("2d");
      if (octx) {
        octx.drawImage(img, 0, 0, img.naturalWidth, img.naturalHeight, 0, 0, size, size);
        octx.globalCompositeOperation = "destination-in";
        const mask = octx.createRadialGradient(size / 2, size / 2, size * 0.42, size / 2, size / 2, size * 0.5);
        mask.addColorStop(0, "rgba(0,0,0,1)");
        mask.addColorStop(0.7, "rgba(0,0,0,0.85)");
        mask.addColorStop(1, "rgba(0,0,0,0)");
        octx.fillStyle = mask;
        octx.fillRect(0, 0, size, size);
        imageRef.current = offscreen;
      } else {
        imageRef.current = img;
      }
      setImageLoaded(true);
    };
  }, []);

  // Theme palettes: default to the authentic Age of Ultron Amber/Gold
  const getThemePalette = () => {
    switch (themeColor) {
      case "celestial":
        return {
          primary: "#38bdf8",
          primaryRgb: "56, 189, 248",
          secondary: "#0284c7",
          secondaryRgb: "2, 132, 199",
          glow: "rgba(14, 165, 233, 0.45)",
          accent: "#67e8f9",
          coreRgb: "220, 245, 255",
        };
      case "violet":
        return {
          primary: "#c084fc",
          primaryRgb: "192, 132, 252",
          secondary: "#a855f7",
          secondaryRgb: "168, 85, 247",
          glow: "rgba(168, 85, 247, 0.4)",
          accent: "#f472b6",
          coreRgb: "250, 232, 255",
        };
      case "crimson":
        return {
          primary: "#fb7185",
          primaryRgb: "251, 113, 133",
          secondary: "#e11d48",
          secondaryRgb: "225, 29, 72",
          glow: "rgba(225, 29, 72, 0.4)",
          accent: "#f97316",
          coreRgb: "255, 228, 230",
        };
      case "emerald":
        return {
          primary: "#34d399",
          primaryRgb: "52, 211, 153",
          secondary: "#059669",
          secondaryRgb: "5, 150, 105",
          glow: "rgba(5, 150, 105, 0.4)",
          accent: "#2dd4bf",
          coreRgb: "209, 250, 229",
        };
      default: // Authentic Avengers: Age of Ultron Amber / Gold JARVIS matrix
        return {
          primary: "#f59e0b",
          primaryRgb: "245, 158, 11",
          secondary: "#d97706",
          secondaryRgb: "217, 119, 6",
          glow: "rgba(245, 158, 11, 0.45)",
          accent: "#fbbf24",
          coreRgb: "255, 243, 205",
        };
    }
  };

  // Mouse parallax interaction
  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      const { innerWidth, innerHeight } = window;
      mousePosRef.current.targetX = (e.clientX / innerWidth - 0.5) * 35;
      mousePosRef.current.targetY = (e.clientY / innerHeight - 0.5) * 35;
    };
    window.addEventListener("mousemove", handleMouseMove);
    return () => window.removeEventListener("mousemove", handleMouseMove);
  }, []);

  // Main visualizer animation loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let width = 1;
    let height = 1;
    let dpr = 1;

    const handleResize = () => {
      if (!canvas) return;
      const metrics = computeHiDpiCanvasMetrics(
        canvas.offsetWidth,
        canvas.offsetHeight,
        window.devicePixelRatio || 1,
      );
      width = metrics.logicalWidth;
      height = metrics.logicalHeight;
      dpr = metrics.dpr;
      if (canvas.width !== metrics.backingWidth || canvas.height !== metrics.backingHeight) {
        canvas.width = metrics.backingWidth;
        canvas.height = metrics.backingHeight;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    handleResize();
    window.addEventListener("resize", handleResize);
    const resizeObserver = typeof ResizeObserver !== "undefined" ? new ResizeObserver(handleResize) : null;
    resizeObserver?.observe(canvas);

    const freqArray = new Uint8Array(128);
    const timeArray = new Uint8Array(128);
    let lastFrameTime = performance.now();
    let frameCount = 0;
    let fpsTimer = 0;
    let currentFps = 60;
    let lastHudSyncAt = 0;
    let lastStatusSynced = "";

    // Sparks / synaptic flares particles
    const sparks: Array<{
      x: number;
      y: number;
      vx: number;
      vy: number;
      life: number;
      maxLife: number;
      size: number;
    }> = [];

    const render = (now: number) => {
      const safeNow = Number.isFinite(now) ? now : performance.now();
      const rawDt = (safeNow - lastFrameTime) / 1000;
      const dt = Number.isFinite(rawDt) ? Math.max(0.001, Math.min(0.1, rawDt)) : 1 / 60;
      lastFrameTime = safeNow;

      frameCount++;
      fpsTimer += dt;
      if (fpsTimer >= 0.5) {
        const computed = Math.round(frameCount / fpsTimer);
        if (Number.isFinite(computed) && computed > 0) {
          currentFps = Math.min(240, computed);
        }
        frameCount = 0;
        fpsTimer = 0;
      }

      // Smooth mouse parallax
      mousePosRef.current.x += (mousePosRef.current.targetX - mousePosRef.current.x) * 0.05;
      mousePosRef.current.y += (mousePosRef.current.targetY - mousePosRef.current.y) * 0.05;

      // Audio analysis
      const activeAnalyser =
        state === "speaking" || characterState === "talking"
          ? outputAnalyser
          : state === "listening"
            ? inputAnalyser
            : null;

      let volume = 0;
      let dominantFreq = 0;

      if (activeAnalyser) {
        try {
          activeAnalyser.getByteFrequencyData(freqArray);
          activeAnalyser.getByteTimeDomainData(timeArray);

          let sum = 0;
          let maxVal = 0;
          let maxIdx = 0;
          for (let i = 0; i < freqArray.length; i++) {
            sum += freqArray[i];
            if (freqArray[i] > maxVal) {
              maxVal = freqArray[i];
              maxIdx = i;
            }
          }
          volume = sum / freqArray.length / 255;
          dominantFreq = Math.round(maxIdx * (24000 / freqArray.length));
        } catch {
          // Analyser temporary disconnect
        }
      }

      const isTalking = state === "speaking" || characterState === "talking";
      const isListening = state === "listening";
      const isThinking = characterState === "thinking";

      const currentStatus = isTalking
        ? "TRANSMITTING // SPEECH SYNTHESIS"
        : isListening
          ? "RECEIVING // ACOUSTIC SCAN"
          : isThinking
            ? "COGNITIVE SYNAPSE PROCESSING"
            : "STANDBY // NEURAL MATRIX OPTIMAL";

      if (safeNow - lastHudSyncAt >= 200 || currentStatus !== lastStatusSynced) {
        lastHudSyncAt = safeNow;
        lastStatusSynced = currentStatus;
        setHudStats({
          fps: currentFps,
          volPercent: Math.round(volume * 100),
          freqHz: dominantFreq,
          statusText: currentStatus,
        });
      }

      // Rotation & undulation speed factors
      const targetSpeed = isThinking
        ? 3.4
        : isTalking
          ? 1.8 + volume * 3.0
          : isListening
            ? 1.2 + volume * 2.2
            : 0.75;

      anglesRef.current.speedMultiplier +=
        (targetSpeed - anglesRef.current.speedMultiplier) * 0.08;

      const spd = anglesRef.current.speedMultiplier;
      anglesRef.current.ring1 += 0.004 * spd;
      anglesRef.current.ring2 -= 0.007 * spd;
      anglesRef.current.ring3 += 0.003 * spd;
      anglesRef.current.ring4 -= 0.011 * spd;
      anglesRef.current.corePulse += (0.05 + volume * 0.15) * spd;
      anglesRef.current.undulationPhase += (0.08 + volume * 0.3) * spd;

      // Reset HiDPI transform and clear logical canvas bounds
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const theme = getThemePalette();
      // Anchor the reactor slightly higher than geometric center so bottom captions,
      // chat input bar, and mic/power node sit below the outer ring without overlap.
      const centerX = width / 2 + mousePosRef.current.x * 0.65;
      const centerY = height * 0.40 + mousePosRef.current.y * 0.65;
      const baseRadius = Math.max(72, Math.min(width * 0.16, height * 0.155));

      ctx.save();
      ctx.translate(centerX, centerY);

      // -----------------------------------------------------------------------
      // 1. Cinematic Ambient Backlight Glow
      // -----------------------------------------------------------------------
      const pulseEnergy = Math.sin(anglesRef.current.corePulse) * 0.06 + volume * 0.35;
      const glowRadius = baseRadius * (1.9 + pulseEnergy);
      const glowGrad = ctx.createRadialGradient(0, 0, baseRadius * 0.15, 0, 0, glowRadius);
      glowGrad.addColorStop(0, `rgba(${theme.primaryRgb}, ${0.35 + volume * 0.45})`);
      glowGrad.addColorStop(0.35, `rgba(${theme.secondaryRgb}, ${0.16 + volume * 0.2})`);
      glowGrad.addColorStop(0.7, `rgba(${theme.primaryRgb}, 0.04)`);
      glowGrad.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = glowGrad;
      ctx.beginPath();
      ctx.arc(0, 0, glowRadius, 0, Math.PI * 2);
      ctx.fill();

      // -----------------------------------------------------------------------
      // 2. Outer Holographic Orbit HUD Rings & Degree Calibrations
      // -----------------------------------------------------------------------
      ctx.save();
      ctx.rotate(anglesRef.current.ring1);
      const outerR = baseRadius * 1.55;
      ctx.strokeStyle = `rgba(${theme.primaryRgb}, 0.35)`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(0, 0, outerR, 0, Math.PI * 2);
      ctx.stroke();

      // Degree ticks
      for (let deg = 0; deg < 360; deg += 10) {
        const rad = (deg * Math.PI) / 180;
        const isMajor = deg % 30 === 0;
        const tickLength = isMajor ? 12 : 5;

        const x1 = Math.cos(rad) * (outerR - tickLength);
        const y1 = Math.sin(rad) * (outerR - tickLength);
        const x2 = Math.cos(rad) * outerR;
        const y2 = Math.sin(rad) * outerR;

        ctx.strokeStyle = isMajor
          ? `rgba(${theme.primaryRgb}, 0.8)`
          : `rgba(${theme.primaryRgb}, 0.25)`;
        ctx.lineWidth = isMajor ? 1.5 : 1;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
      }
      ctx.restore();

      // -----------------------------------------------------------------------
      // 3. Segmented Counter-Rotating Sci-Fi Rotor Arcs
      // -----------------------------------------------------------------------
      ctx.save();
      ctx.rotate(anglesRef.current.ring2);
      const rotorR = baseRadius * 1.25;
      ctx.strokeStyle = `rgba(${theme.primaryRgb}, 0.75)`;
      ctx.lineWidth = 3.5;
      ctx.setLineDash([40, 25, 12, 25]);
      ctx.beginPath();
      ctx.arc(0, 0, rotorR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();

      ctx.save();
      ctx.rotate(anglesRef.current.ring3);
      const trackR = baseRadius * 1.08;
      ctx.strokeStyle = `rgba(${theme.secondaryRgb}, 0.55)`;
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 10]);
      ctx.beginPath();
      ctx.arc(0, 0, trackR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();

      // -----------------------------------------------------------------------
      // 4. 64-Node Circular Acoustic Equalizer Rays (Radiating Outward)
      // -----------------------------------------------------------------------
      const numRays = 64;
      const rayRadius = baseRadius * 1.32;
      for (let i = 0; i < numRays; i++) {
        const rad = (i / numRays) * Math.PI * 2;
        const freqIdx = Math.floor((i / numRays) * freqArray.length);
        const barEnergy = freqArray[freqIdx] / 255;
        const barLen = 5 + barEnergy * 42 * (1 + volume * 1.5);

        const x1 = Math.cos(rad) * rayRadius;
        const y1 = Math.sin(rad) * rayRadius;
        const x2 = Math.cos(rad) * (rayRadius + barLen);
        const y2 = Math.sin(rad) * (rayRadius + barLen);

        ctx.strokeStyle =
          barEnergy > 0.45
            ? `rgba(255, 255, 255, 0.95)`
            : `rgba(${theme.primaryRgb}, ${0.3 + barEnergy * 0.5})`;
        ctx.lineWidth = barEnergy > 0.5 ? 2.2 : 1.5;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
      }

      // -----------------------------------------------------------------------
      // 5. THE AVENGERS ULTRON JARVIS NEURAL CONSCIOUSNESS MATRIX (User's Image)
      //    Dynamic vertical oscillation: moving parts up and down when talking
      // -----------------------------------------------------------------------
      const img = imageRef.current;
      const srcW = img instanceof HTMLCanvasElement ? img.width : img?.naturalWidth || 0;
      const srcH = img instanceof HTMLCanvasElement ? img.height : img?.naturalHeight || 0;
      if (img && srcW > 0 && srcH > 0) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(0, 0, baseRadius * 1.18, 0, Math.PI * 2);
        ctx.clip();
        ctx.globalCompositeOperation = "screen"; // pure glowing holographic blending

        const imgSize = baseRadius * 2.15;
        const phase = anglesRef.current.undulationPhase;

        // Number of horizontal multi-slice audio wave bands
        // When talking, each slice undulates up and down in an organic acoustic wave
        const slices = 28;
        const sliceHeightSrc = srcH / slices;
        const sliceHeightDst = imgSize / slices;

        // Base breathing vertical displacement
        const baseBreath = Math.sin(phase * 0.8) * 4;

        for (let s = 0; s < slices; s++) {
          const sy = s * sliceHeightSrc;
          const sh = sliceHeightSrc;

          // Normalize slice position from -1 (top) to +1 (bottom)
          const normY = (s / (slices - 1)) * 2 - 1;

          // Acoustic wave displacement:
          // Center stays relatively anchored; upper moves up, lower moves down with voice!
          // Symmetrical and fluid like the movie
          const freqSliceIdx = Math.min(
            freqArray.length - 1,
            Math.floor(Math.abs(normY) * freqArray.length * 0.7)
          );
          const energy = freqArray[freqSliceIdx] / 255;

          // Undulation wave calculation (moving parts up and down when talking/replying)
          let vOffset = 0;
          if (isTalking) {
            // Pronounced upward movement for top half, downward for bottom half
            const wave = Math.sin(phase * 2.5 + s * 0.35) * 8 * (volume + 0.2);
            const directionalPush = normY * (volume * 38 + energy * 22);
            vOffset = directionalPush + wave;
          } else if (isListening) {
            // Subtle rhythmic ripple
            vOffset = Math.sin(phase * 1.5 + s * 0.4) * 6 * (volume + 0.15) + normY * (volume * 16);
          } else if (isThinking) {
            // Swirling turbulence
            vOffset = Math.sin(phase * 3.0 + s * 0.5) * 8;
          } else {
            // Resting gentle pulse
            vOffset = Math.sin(phase * 1.2 + s * 0.3) * 3;
          }

          // Horizontal expansion/contraction pulse
          const hScale = 1 + Math.sin(phase * 2.0 + s * 0.25) * 0.03 * (1 + volume * 1.2);
          const currentDstW = imgSize * hScale;
          const currentDstX = -currentDstW / 2;
          const currentDstY = -imgSize / 2 + s * sliceHeightDst + vOffset + baseBreath;

          // Draw the undulating holographic slice
          ctx.globalAlpha = 0.88 + volume * 0.12;
          ctx.drawImage(
            img,
            0,
            sy,
            srcW,
            sh,
            currentDstX,
            currentDstY,
            currentDstW,
            sliceHeightDst + 1.2 // slight overlap to prevent seam gaps during displacement
          );
        }

        // Overlay a second vibrant pass of the central glowing vortex for depth
        const coreScale = 1 + Math.sin(anglesRef.current.corePulse) * 0.05 + volume * 0.3;
        const vortexSize = imgSize * 0.65 * coreScale;
        ctx.globalAlpha = 0.45 + volume * 0.55;
        ctx.drawImage(
          img,
          srcW * 0.25,
          srcH * 0.25,
          srcW * 0.5,
          srcH * 0.5,
          -vortexSize / 2,
          -vortexSize / 2 + (isTalking ? Math.sin(phase * 3) * 6 * volume : 0),
          vortexSize,
          vortexSize
        );

        ctx.restore();
      }

      // -----------------------------------------------------------------------
      // 6. Center Energy Nucleus & Core Holographic Flare
      // -----------------------------------------------------------------------
      const coreR = baseRadius * 0.32 * (1 + volume * 0.45 + Math.sin(anglesRef.current.corePulse) * 0.07);
      const coreGrad = ctx.createRadialGradient(0, 0, 0, 0, 0, coreR);
      coreGrad.addColorStop(0, "#ffffff");
      coreGrad.addColorStop(0.25, `rgba(${theme.coreRgb}, 0.95)`);
      coreGrad.addColorStop(0.55, `rgba(${theme.primaryRgb}, 0.7)`);
      coreGrad.addColorStop(0.85, `rgba(${theme.secondaryRgb}, 0.25)`);
      coreGrad.addColorStop(1, "rgba(0,0,0,0)");

      ctx.save();
      ctx.fillStyle = coreGrad;
      ctx.beginPath();
      ctx.arc(0, 0, coreR, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      // -----------------------------------------------------------------------
      // 7. Central Oscilloscope Speech Waveform
      // -----------------------------------------------------------------------
      if (activeAnalyser) {
        ctx.save();
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 2.5;
        ctx.shadowColor = theme.accent;
        ctx.shadowBlur = 12;
        ctx.beginPath();

        const waveWidth = baseRadius * 0.75;
        const step = (waveWidth * 2) / timeArray.length;

        for (let i = 0; i < timeArray.length; i++) {
          const v = timeArray[i] / 128 - 1;
          const x = -waveWidth + i * step;
          const y = v * (baseRadius * 0.4) * (1 + volume * 2.2);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
      }

      // -----------------------------------------------------------------------
      // 8. Synaptic Electric Sparks / Arc Discharges
      // -----------------------------------------------------------------------
      if (isTalking || isThinking || Math.random() < 0.25) {
        if (sparks.length < 35 && Math.random() < 0.5) {
          const angle = Math.random() * Math.PI * 2;
          const dist = (Math.random() * 0.6 + 0.2) * baseRadius;
          sparks.push({
            x: Math.cos(angle) * dist,
            y: Math.sin(angle) * dist,
            vx: (Math.random() - 0.5) * 60,
            vy: (Math.random() - 0.5) * 60 - 20, // drift slightly upward
            life: 0,
            maxLife: 0.4 + Math.random() * 0.6,
            size: 1.5 + Math.random() * 2.5,
          });
        }
      }

      for (let i = sparks.length - 1; i >= 0; i--) {
        const p = sparks[i];
        p.life += dt;
        if (p.life >= p.maxLife) {
          sparks.splice(i, 1);
          continue;
        }
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        const progress = p.life / p.maxLife;
        const alpha = (1 - progress) * 0.9;

        ctx.fillStyle = `rgba(${theme.primaryRgb}, ${alpha})`;
        ctx.shadowColor = theme.accent;
        ctx.shadowBlur = 6;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size * (1 - progress * 0.5), 0, Math.PI * 2);
        ctx.fill();
        ctx.shadowBlur = 0;
      }

      ctx.restore(); // Restore context origin
      animFrameRef.current = requestAnimationFrame(render);
    };

    animFrameRef.current = requestAnimationFrame(render);

    return () => {
      window.removeEventListener("resize", handleResize);
      resizeObserver?.disconnect();
      if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
    };
  }, [state, characterState, themeColor, outputAnalyser, inputAnalyser]);

  const theme = getThemePalette();

  return (
    <div className="relative w-full h-full flex items-center justify-center select-none overflow-hidden font-mono">
      {/* 1. Main Canvas */}
      <canvas
        ref={canvasRef}
        className="absolute inset-0 w-full h-full pointer-events-none z-10"
      />

      {/* 2. Top-Left Telemetry Bracket (Drops below awareness pill on narrow viewports) */}
      <div className="hidden sm:flex absolute top-[94px] xl:top-20 left-6 z-20 pointer-events-none flex-col gap-1 text-[10px] tracking-widest text-amber-400/90 uppercase">
        <div className="flex items-center gap-2 font-bold text-[11px] text-amber-300 drop-shadow-[0_0_10px_rgba(245,158,11,0.7)]">
          <Orbit size={14} className="text-amber-400 animate-spin" style={{ animationDuration: "12s" }} />
          <span>NEURAL MATRIX // ID: S-734</span>
        </div>
        <div className="text-slate-300 text-[9px] flex items-center gap-1.5 pt-0.5">
          <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-ping" />
          <span>{hudStats.statusText}</span>
        </div>
        <div className="text-amber-500/75 text-[9px]">
          REFRESH: {Number.isFinite(hudStats.fps) ? hudStats.fps : 60} FPS · SYNAPSE ARRAY: OPTIMAL
        </div>
      </div>

      {/* 3. Top-Right Telemetry Bracket */}
      <div className="hidden sm:flex absolute top-[94px] xl:top-20 right-6 z-20 pointer-events-none flex-col items-end gap-1 text-[10px] tracking-widest text-amber-400/90 uppercase">
        <div className="flex items-center gap-2 font-bold text-[11px] text-amber-300 drop-shadow-[0_0_10px_rgba(245,158,11,0.7)]">
          <span>ACOUSTIC RESONANCE</span>
          <Radio size={14} className="text-amber-400 animate-pulse" />
        </div>
        <div className="text-slate-300 text-[9px]">
          MODULATION: {hudStats.volPercent}% · PEAK: {hudStats.freqHz} HZ
        </div>
        <div className="text-amber-500/75 text-[9px]">
          SPEECH COHERENCE: {state === "listening" || state === "speaking" ? "ACTIVE" : "LOCKED"}
        </div>
      </div>

      {/* 4. Bottom-Left System Hardware Status & Live Telemetry */}
      <div className="hidden md:flex absolute bottom-6 left-6 z-20 flex-col gap-1.5 text-[9px] tracking-wider text-slate-400 font-mono">
        <div className="flex items-center gap-2 text-amber-400/90 font-bold uppercase drop-shadow-[0_0_8px_rgba(245,158,11,0.5)]">
          <Cpu size={13} className="text-amber-400" />
          <span>CPU: {telemetry.cpuPercent}% ({telemetry.coresLabel})</span>
        </div>
        <div className="flex gap-1.5 items-center">
          <span className="text-slate-500 w-8">LOAD:</span>
          <div className="w-28 h-1.5 bg-black/50 border border-white/10 rounded-full overflow-hidden flex">
            <div
              className="h-full bg-gradient-to-r from-amber-500 to-amber-300 transition-all duration-500"
              style={{ width: `${Math.min(100, Math.max(4, telemetry.cpuPercent))}%` }}
            />
          </div>
        </div>
        <div className="flex gap-1.5 items-center">
          <span className="text-slate-500 w-8">RAM:</span>
          <div className="w-28 h-1.5 bg-black/50 border border-white/10 rounded-full overflow-hidden flex">
            <div
              className="h-full bg-gradient-to-r from-amber-500 to-cyan-400 transition-all duration-500"
              style={{ width: `${Math.min(100, Math.max(4, telemetry.ramPercent))}%` }}
            />
          </div>
          <span className="text-[8px] text-slate-300">{telemetry.ramUsed}/{telemetry.ramTotal}</span>
        </div>
        <div className="flex gap-1.5 items-center">
          <span className="text-slate-500 w-8">DISK:</span>
          <div className="w-28 h-1.5 bg-black/50 border border-white/10 rounded-full overflow-hidden flex">
            <div
              className="h-full bg-gradient-to-r from-amber-500 to-emerald-400 transition-all duration-500"
              style={{ width: `${Math.min(100, Math.max(4, telemetry.diskPercent))}%` }}
            />
          </div>
          <span className="text-[8px] text-slate-300">{telemetry.diskMount} {telemetry.diskPercent}%</span>
        </div>
      </div>

      {/* 5. Bottom-Right Subsystem Link */}
      <div className="hidden md:flex absolute bottom-6 right-6 z-20 flex-col items-end gap-1 text-[9px] tracking-wider text-slate-400 font-mono">
        <div className="flex items-center gap-2 text-amber-400/90 font-bold uppercase drop-shadow-[0_0_8px_rgba(245,158,11,0.5)]">
          <span>AI PROTOCOL // UNKNOWN AI</span>
          <Zap size={13} className="text-amber-400 animate-pulse" />
        </div>
        <div className="flex items-center gap-1.5 text-slate-300 text-[8px]">
          <span className={`w-1.5 h-1.5 rounded-full ${telemetry.online ? "bg-emerald-400 animate-pulse" : "bg-amber-400"}`} />
          <span>{telemetry.online ? "TELEMETRY LINK ACTIVE" : "TELEMETRY SYNCING..."}</span>
        </div>
        <div className="text-slate-400 text-[8px] uppercase">
          BRAIN: {brainLabel} · V2.0 CORE
        </div>
      </div>

      {/* 6. V1.9 Desktop Situational Awareness HUD & Screen Privacy Indicator */}
      <div className="absolute top-14 z-20 flex flex-col items-center gap-1.5 pointer-events-none">
        <div className="flex items-center gap-2.5 px-3.5 py-1.5 rounded-full border border-amber-500/30 bg-black/70 backdrop-blur-md text-[10px] text-amber-300 shadow-[0_0_20px_rgba(245,158,11,0.2)]">
          <Activity size={12} className="text-amber-400" />
          <span className="font-bold text-amber-200">
            {desktopContext.appName}
          </span>
          <span className="text-amber-500/50">|</span>
          <span className="text-slate-300">
            {desktopContext.projectName}{desktopContext.gitBranch ? ` (${desktopContext.gitBranch})` : ""}
          </span>
          <span className="text-amber-500/50">|</span>
          <div className="flex items-center gap-1">
            <span
              className={`w-2 h-2 rounded-full ${
                desktopContext.captureStatus !== "idle"
                  ? "bg-amber-400 animate-ping"
                  : "bg-emerald-400"
              }`}
            />
            <span
              className={`text-[9px] uppercase tracking-wider font-semibold ${
                desktopContext.captureStatus !== "idle"
                  ? "text-amber-300 animate-pulse"
                  : "text-emerald-400"
              }`}
            >
              {desktopContext.captureStatus !== "idle"
                ? `VISION: ${desktopContext.captureStatus.toUpperCase()}`
                : "SCREEN SHIELD: LOCAL"}
            </span>
          </div>
        </div>
      </div>

      {/* 7. Mode Switch Pill (If showImportPrompt is enabled) */}
      {showImportPrompt && (
        <div className="absolute top-20 z-30 flex items-center gap-2 px-3 py-1.5 rounded-full border border-amber-500/30 bg-black/60 backdrop-blur-md text-[10px] text-amber-300 shadow-[0_0_15px_rgba(245,158,11,0.25)]">
          <Sparkles size={12} className="text-amber-400 animate-pulse" />
          <span>Unknown AI Neural Matrix Active</span>
          <button
            type="button"
            onClick={onImportClick}
            className="ml-1 px-2 py-0.5 rounded border border-amber-400/40 bg-amber-500/20 hover:bg-amber-500/30 text-white text-[9px] uppercase tracking-wider cursor-pointer transition"
          >
            Switch to 3D Model
          </button>
        </div>
      )}
    </div>
  );
};
