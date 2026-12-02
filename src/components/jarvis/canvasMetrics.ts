/**
 * Computes HiDPI backing-store canvas dimensions clamped to [1, 2] DPR
 * so crisp rings and telemetry waveforms render cleanly on scaled displays.
 */
export interface HiDpiCanvasMetrics {
  logicalWidth: number;
  logicalHeight: number;
  dpr: number;
  backingWidth: number;
  backingHeight: number;
}

export function computeHiDpiCanvasMetrics(
  offsetWidth: number,
  offsetHeight: number,
  rawDpr = 1,
): HiDpiCanvasMetrics {
  const logicalWidth = Number.isFinite(offsetWidth) ? Math.max(1, Math.round(offsetWidth)) : 1;
  const logicalHeight = Number.isFinite(offsetHeight) ? Math.max(1, Math.round(offsetHeight)) : 1;
  const dpr = Number.isFinite(rawDpr) && rawDpr > 0 ? Math.min(2, Math.max(1, rawDpr)) : 1;
  return {
    logicalWidth,
    logicalHeight,
    dpr,
    backingWidth: Math.round(logicalWidth * dpr),
    backingHeight: Math.round(logicalHeight * dpr),
  };
}
