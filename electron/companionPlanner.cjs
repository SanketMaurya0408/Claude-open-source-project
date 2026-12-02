'use strict';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

const weightedPick = (weighted, randFn = Math.random) => {
  const positive = weighted.filter(([, w]) => w > 0);
  if (!positive.length) return null;
  const total = positive.reduce((sum, [, w]) => sum + w, 0);
  let roll = randFn() * total;
  for (const [value, w] of positive) {
    roll -= w;
    if (roll <= 0) return value;
  }
  return positive[positive.length - 1][0];
};

/** Is point (x, y) on window `index` hidden by a window above it? */
function isCovered(windows, index, x, y) {
  for (let i = 0; i < index; i += 1) {
    const r = windows[i]?.rect;
    if (!r) continue;
    if (x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) return true;
  }
  return false;
}

/**
 * Decide whether the companion should auto-hide for the current foreground app.
 * Ordinary maximized productivity windows (even with auto-hide taskbar) return
 * `fullscreen: false` from Win32 and keep the companion visible.
 */
function shouldHideForFullscreen(behaviour, info) {
  const mode = behaviour || 'game_aware';
  if (mode === 'always' || mode === 'notifications_only') return false;
  if (!info || !info.fullscreen) return false;
  if (mode === 'hide') return true;
  if (mode === 'game_aware') {
    return info.gameOrMedia !== false;
  }
  return false;
}

/**
 * Pick an intentional destination X along the current horizontal surface (taskbar or wide window edge).
 * Biases away from walls and avoids sub-pixel non-walks.
 */
function pickTaskbarWalkTarget({ currentX, width, minX, maxX, randFn = Math.random }) {
  const span = maxX - minX;
  if (!Number.isFinite(span) || span < 40) return null;
  const x = clamp(currentX, minX, maxX);
  const leftRoom = x - minX;
  const rightRoom = maxX - x;
  const minStep = Math.min(160, Math.max(36, span * 0.32));
  const canLeft = leftRoom >= minStep;
  const canRight = rightRoom >= minStep;
  let dir = 0;
  if (canLeft && canRight) {
    dir = randFn() < rightRoom / (leftRoom + rightRoom) ? 1 : -1;
  } else if (canRight) {
    dir = 1;
  } else if (canLeft) {
    dir = -1;
  } else {
    return null;
  }
  const available = dir > 0 ? rightRoom : leftRoom;
  const maxStep = Math.min(available, Math.max(minStep + 60, width * 2.4, 520));
  const step = minStep + (maxStep - minStep) * randFn();
  return clamp(Math.round(x + dir * step), minX, maxX);
}

/**
 * Find visible, unoccluded open app window top ledges on screen that the companion can sit on.
 */
function findAvailableLedges({
  windows = [],
  area,
  heightPx = 500,
  companionWidth = 300,
  sideMargin = 0,
  selfHwnd = 0,
}) {
  if (!area) return [];
  const H = heightPx || 500;
  const minTop = area.y + Math.max(24, H * 0.2);
  const maxTop = area.y + area.height - 45;
  const minGoalX = area.x - sideMargin;
  const maxGoalX = area.x + area.width - companionWidth + sideMargin;
  const out = [];

  for (let index = 0; index < windows.length; index += 1) {
    const w = windows[index];
    if (!w || !w.rect || (selfHwnd && w.hwnd === selfHwnd)) continue;
    const r = w.rect;
    const top = r.y;
    if (top < minTop || top > maxTop) continue;
    if (r.width < Math.max(120, companionWidth * 0.5) || r.height < 60) continue;

    const edgePad = Math.min(48, Math.max(22, r.width * 0.08));
    const spanMinCentre = Math.max(r.x + edgePad, area.x + 28);
    const spanMaxCentre = Math.min(r.x + r.width - edgePad, area.x + area.width - 28);
    if (spanMaxCentre - spanMinCentre < 30) continue;

    // Sample horizontally to find unoccluded horizontal segments along the window's top edge.
    const step = 32;
    const spans = [];
    let current = null;
    for (let cx = spanMinCentre; cx <= spanMaxCentre; cx += step) {
      const gx = clamp(cx - companionWidth / 2, minGoalX, maxGoalX);
      const alignedCentre = gx + companionWidth / 2;
      const visible = !isCovered(windows, index, alignedCentre, top + 3);
      if (visible) {
        if (!current) current = { left: alignedCentre, right: alignedCentre };
        else current.right = alignedCentre;
      } else if (current) {
        spans.push(current);
        current = null;
      }
    }
    if (current) spans.push(current);
    if (!spans.length) continue;

    // Choose the widest contiguous open span on this window's top bar.
    const bestSpan = spans.reduce((best, s) => (s.right - s.left > best.right - best.left ? s : best), spans[0]);
    const roomAbove = top - area.y;
    out.push({
      hwnd: w.hwnd,
      title: String(w.title || 'Window'),
      rect: { ...r },
      index,
      roomAbove,
      canSit: roomAbove >= H * 0.45,
      canStand: roomAbove >= H * 0.88,
      spans,
      bestSpan,
      spanWidth: bestSpan.right - bestSpan.left,
    });
  }

  return out;
}

function pickLandingXOnLedge(ledge, preferredCentreX, companionWidth, area, sideMargin, randFn = Math.random) {
  if (!ledge || !ledge.bestSpan) return null;
  const span = ledge.bestSpan;
  const minGoalX = area.x - sideMargin;
  const maxGoalX = area.x + area.width - companionWidth + sideMargin;
  let centreX;
  if (Number.isFinite(preferredCentreX) && span.right - span.left > 24) {
    // Land cleanly inside the widest open span with natural horizontal variety.
    const t = 0.25 + randFn() * 0.5;
    const mixed = preferredCentreX * 0.35 + (span.left + (span.right - span.left) * t) * 0.65;
    centreX = clamp(mixed, span.left, span.right);
  } else {
    centreX = (span.left + span.right) / 2;
  }
  return clamp(Math.round(centreX - companionWidth / 2), minGoalX, maxGoalX);
}

/**
 * Find a window ledge directly under the dragged companion for manual drag-and-drop sitting/hanging.
 */
function detectLedgeUnderSeat({
  windows = [],
  bounds,
  contactY,
  metrics = {},
  area,
  titleBarHeight = 34,
  selfHwnd = 0,
}) {
  if (!bounds || !area) return null;
  const H = metrics.heightPx || 500;
  const half = (metrics.halfWidthPx || 60) * 1.25;
  const feet = bounds.y + contactY;
  const seat = feet - H * 0.35;
  const centre = bounds.x + bounds.width / 2;
  const headY = feet - H * 0.95;
  let best = null;

  windows.forEach((w, index) => {
    if (!w || !w.rect || (selfHwnd && w.hwnd === selfHwnd)) return;
    const r = w.rect;
    const top = r.y;
    if (top > area.y + area.height - 30) return;

    const left = Math.max(centre - half, r.x + 20);
    const right = Math.min(centre + half, r.x + r.width - 20);
    if (right - left < 10) return;
    const probe = clamp(centre, left, right);

    // Very high window title bar: hang if head is up near the title bar.
    if (top < area.y + H * 0.25) {
      const line = top + titleBarHeight;
      if (headY >= line - H * 0.42 && headY <= line + H * 0.35 && !isCovered(windows, index, probe, line - 4)) {
        const score = Math.abs(headY - line) + H * 0.05;
        if (!best || score < best.score) best = { ...w, index, score, probe, kind: 'hang', line };
        return;
      }
      // Also allow lying/sitting on a high restored ledge >= 18px below top of work area.
      if (top < area.y + 18) return;
    }

    if (top < seat - H * 0.48 || top > feet + H * 0.16) return;
    if (isCovered(windows, index, probe, top + 3)) return;
    const score = Math.abs(top - seat);
    if (!best || score < best.score) best = { ...w, index, score, probe, kind: 'sit' };
  });

  return best;
}

/**
 * Balanced, intentional autonomous behavior selector.
 * Never vanishes offscreen for 15-45s; actively walks taskbar lines, visits open
 * app windows to sit on them, performs natural gestures, and peeks cleanly on occasion.
 */
function pickNextThought({
  mode,
  anchorKind,
  anchorRect,
  area,
  metrics = {},
  companionWidth = 300,
  companionSettings = {},
  windows = [],
  lying = false,
  hanging = false,
  recentChoices = [],
  selfHwnd = 0,
  randFn = Math.random,
}) {
  const level = companionSettings.interactionLevel || 'normal';
  const pace = level === 'minimal' ? 2.2 : level === 'playful' ? 0.72 : 1;
  const lively = level !== 'minimal';
  const walkAround = companionSettings.walkAround !== false;
  const hideAndPeek = companionSettings.hideAndPeek !== false;
  const iconPlay = Boolean(companionSettings.iconPlay);
  const H = metrics.heightPx || 500;

  if (hanging) {
    return {
      choice: weightedPick([['lookAround', 2], ['happyFace', 1], ['effortFace', 1]], randFn),
      delayMs: Math.round((6500 + randFn() * 5500) * pace),
    };
  }

  if (lying) {
    return {
      choice: weightedPick([
        ['lookAround', 2],
        ['yawnFace', 1],
        ['happyFace', 1],
        ['hopDown', anchorKind === 'window' && walkAround && lively ? 1.5 : 0],
      ], randFn),
      delayMs: Math.round((10000 + randFn() * 10000) * pace),
    };
  }

  const downWeight = (list) => {
    const last = recentChoices[recentChoices.length - 1];
    return list.map(([name, w]) => [name, name === last ? w * 0.35 : w]);
  };

  const ledges = walkAround
    ? findAvailableLedges({ windows, area, heightPx: H, companionWidth, sideMargin: 0, selfHwnd }).filter((l) => l.canSit)
    : [];

  if (mode === 'sitting') {
    const roomAbove = anchorKind === 'window' && anchorRect ? anchorRect.y - area.y : Infinity;
    const canStandHere = roomAbove >= H * 0.88;
    const weighted = downWeight([
      ['switch', 2.4],
      ['stretchUp', 2],
      ['yawn', 1.8],
      ['lookAround', 1.8],
      ['think', 2],
      ['stand', anchorKind === 'ground' ? (lively ? 3.2 : 1.4) : canStandHere ? (lively ? 2.0 : 0.9) : 0],
      ['hopDown', anchorKind === 'window' ? (lively ? 2.2 : 1.1) : 0],
    ]);
    return {
      choice: weightedPick(weighted, randFn),
      delayMs: Math.round((8500 + randFn() * 10500) * pace),
    };
  }

  if (mode !== 'standing') return { choice: null, delayMs: 5000 };

  if (anchorKind === 'window') {
    const wideEnough = Boolean(anchorRect && anchorRect.width >= Math.max(200, companionWidth * 0.9));
    const roomAbove = anchorRect ? anchorRect.y - area.y : 0;
    const canWalkLedge = walkAround && wideEnough && roomAbove >= H * 0.88;
    const weighted = downWeight([
      ['sit', 3.4],
      ['walk', canWalkLedge ? 2.6 : 0],
      ['hopDown', lively ? 2.2 : 1.0],
      ['stretchUp', 1.4],
      ['yawn', 1.2],
      ['fixHair', 1.2],
      ['lookAround', 1.4],
    ]);
    return {
      choice: weightedPick(weighted, randFn),
      delayMs: Math.round((6500 + randFn() * 8000) * pace),
    };
  }

  // On the taskbar / ground line
  const visitWeight = walkAround && ledges.length > 0
    ? (level === 'playful' ? 4.2 : level === 'normal' ? 3.0 : 1.1)
    : 0;
  const walkWeight = walkAround ? (level === 'playful' ? 5.2 : level === 'normal' ? 4.2 : 1.6) : 0;
  const peekWeight = hideAndPeek && lively ? (level === 'playful' ? 0.75 : 0.45) : 0;
  const iconWeight = iconPlay && lively ? (level === 'playful' ? 1.8 : 1.0) : 0;

  const weighted = downWeight([
    ['walk', walkWeight],
    ['visitWindow', visitWeight],
    ['sit', 3.0],
    ['stretchUp', 2.0],
    ['yawn', 1.5],
    ['handsBehind', 1.5],
    ['fixHair', 1.5],
    ['lookAround', 1.7],
    ['giggle', 0.8],
    ['icon', iconWeight],
    ['peek', peekWeight],
  ]);

  return {
    choice: weightedPick(weighted, randFn),
    delayMs: Math.round((6500 + randFn() * 7500) * pace),
  };
}

/** Parabolic ease trajectory between ground and an app window ledge. */
function computeJumpPoint(start, end, arcBoost, t) {
  const clampedT = clamp(t, 0, 1);
  const easeX = clampedT * clampedT * (3 - 2 * clampedT);
  const apexY = Math.min(start.y, end.y) - Math.max(16, arcBoost);
  const oneMinus = 1 - clampedT;
  const y = oneMinus * oneMinus * start.y + 2 * oneMinus * clampedT * apexY + clampedT * clampedT * end.y;
  return {
    x: start.x + (end.x - start.x) * easeX,
    y,
  };
}

module.exports = {
  clamp,
  weightedPick,
  isCovered,
  shouldHideForFullscreen,
  pickTaskbarWalkTarget,
  findAvailableLedges,
  pickLandingXOnLedge,
  detectLedgeUnderSeat,
  pickNextThought,
  computeJumpPoint,
};
