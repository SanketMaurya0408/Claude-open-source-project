/* ===========================================================================
 * Desktop companion window — and her brain.
 *
 * A transparent, frameless, always-on-top window that shows only the
 * character. It is click-through everywhere except her silhouette (the
 * renderer hit-tests its own pixels and asks us to toggle mouse capture), so
 * it never blocks the desktop underneath.
 *
 * This module owns everything that needs the SCREEN:
 *   surfaces - she stands and sits only on things you can see: the taskbar
 *              line and the top edges of visible, unoccluded app windows
 *   contact  - the renderer reports which canvas row she rests on (the floor
 *              under her feet, or the seat line when sitting); the window is
 *              placed so that row lies exactly on the surface - no hovering
 *   drag / throw / fall / land, smooth parabolic hops onto window ledges,
 *   riding along with a moving window
 *   brain    - intentional, reliable desktop behavior: walking the taskbar
 *              line, visiting & sitting on open app windows, short crisp
 *              hide-and-peek edge animations, stretches, and optional icon play
 * The renderer (CompanionActor) performs; it never moves the window itself.
 * Coordinates are Electron DIPs unless noted.
 * ========================================================================= */
'use strict';

let electronModule = null;
try {
  electronModule = require('electron');
} catch {
  electronModule = {};
}
const defaultWin32 = require('./win32.cjs');
const planner = require('./companionPlanner.cjs');
const fs = require('fs');
const path = require('path');

const BASE_WIDTH = 300;
const BASE_HEIGHT = 560;
const GRAVITY = 2600; // DIP / s^2
const TICK_MS = 16;
/** Height of a window's title bar / tab strip she hangs from (DIP). */
const TITLE_BAR = 34;

const rand = (a, b) => a + Math.random() * (b - a);
const pick = (weighted) => planner.weightedPick(weighted, Math.random);
const truncateMenuLabel = (text, max = 42) => {
  const clean = String(text || 'Window').replace(/\s+/g, ' ').trim() || 'Window';
  const shortened = clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
  // Electron treats a single "&" as an access-key mnemonic on Windows.
  return shortened.replace(/&/g, '&&');
};

class CompanionManager {
  /**
   * @param {{ origin: string, preload: string, dataDir: string, sendToBackend: (m: object) => void,
   *   backend: (method: string, path: string, body?: object) => Promise<any>,
   *   saveSettings: (patch: object) => void, openMain: () => void, openStudio: () => void,
   *   emergencyStop: () => void, ownPids: () => number[], onMenusChanged?: () => void,
   *   electron?: object, win32?: object }} options
   */
  constructor(options) {
    this.options = options;
    const e = options.electron || electronModule || {};
    this.BrowserWindow = e.BrowserWindow;
    this.screen = e.screen;
    this.Menu = e.Menu;
    this.ipcMain = e.ipcMain;
    this.win32 = options.win32 || defaultWin32;

    /** @type {import('electron').BrowserWindow | null} */
    this.win = null;
    this.settings = null;
    this.interactive = false;
    this.drag = null;
    this.motion = null; // { vx, vy } while thrown/falling
    this.anchor = { kind: 'ground', hwnd: 0, rect: null };
    /** What she is doing, as far as the window is concerned. */
    this.mode = 'standing';
    this.lying = false;
    this.hanging = false;
    this.settlingToSit = false;
    this.transitioning = 0;
    this.fadeToken = 0;
    this.contactY = null; // canvas row she rests on (renderer)
    this.metrics = { walkSpeed: 160, heightPx: 500, halfWidthPx: 60, floorY: BASE_HEIGHT - 1 };
    this.hiddenForFullscreen = false;
    this.hiddenSide = null;
    this.busyToken = 0;
    this.recentChoices = [];
    this.timers = new Set();
    this.cursorTimer = null;
    this.physicsTimer = null;
    this.anchorTimer = null;
    this.brainTimer = null;
    this.moveTimer = null;
    this.settleTimer = null;
    this.nextThought = Date.now() + 6500;
    this.waiters = new Map(); // act -> resolve
    this.lastUserTouch = 0;
    this.droppedByUser = false;
    this.iconFile = path.join(options.dataDir, 'companion', 'icon-positions.json');
    this.samples = [];
    this.registerIpc();
  }

  get assistantName() {
    const name = this.settings?.identity?.assistantName;
    return typeof name === 'string' && name.trim() ? name.trim() : 'Unknown AI';
  }

  selfHwnd() {
    if (!this.win || !this.win32 || typeof this.win32.hwndOf !== 'function') return 0;
    try {
      return this.win32.hwndOf(this.win) || 0;
    } catch {
      return 0;
    }
  }

  registerIpc() {
    const ipc = this.ipcMain;
    if (!ipc || typeof ipc.on !== 'function') return;
    const fromCompanion = (event) => this.win && event.sender === this.win.webContents;
    ipc.on('companion:interactive', (event, value) => {
      if (!fromCompanion(event)) return;
      this.setInteractive(Boolean(value));
      if (value) this.lastUserTouch = Date.now();
    });
    ipc.on('companion:drag-start', (event) => {
      if (!fromCompanion(event)) return;
      this.beginDrag();
    });
    ipc.on('companion:drag-end', (event) => {
      if (!fromCompanion(event)) return;
      this.endDrag();
    });
    ipc.on('companion:poke', (event, kind) => {
      if (!fromCompanion(event)) return;
      this.lastUserTouch = Date.now();
      this.options.sendToBackend({ type: 'companion.interaction', kind: kind === 'head_pat' ? 'head_pat' : 'poke' });
    });
    ipc.on('companion:seat', () => undefined);
    ipc.on('companion:contact', (event, y, durationMs) => {
      if (!fromCompanion(event)) return;
      const row = Number(y);
      if (!Number.isFinite(row)) return;
      this.contactY = Math.max(0, Math.min(this.size().height, row));
      if (['standing', 'sitting', 'walking', 'busy', 'hanging'].includes(this.mode)) {
        this.settleOnSurface(Math.max(0, Math.min(3000, Number(durationMs) || 0)));
      }
    });
    ipc.on('companion:metrics', (event, metrics) => {
      if (!fromCompanion(event) || !metrics) return;
      this.metrics = { ...this.metrics, ...metrics };
      this.resolveWaiter('metrics');
    });
    ipc.on('companion:done', (event, act) => {
      if (!fromCompanion(event)) return;
      this.resolveWaiter(String(act));
    });
    ipc.on('companion:summon', (event) => {
      if (!fromCompanion(event)) return;
      this.summon();
    });
    ipc.on('companion:context-menu', (event) => {
      if (!fromCompanion(event)) return;
      this.showMenu();
    });
  }

  // ---- lifecycle -----------------------------------------------------------

  applySettings(settings) {
    const graphics = JSON.stringify({ q: settings?.graphics?.quality, s: settings?.graphics?.autoStep });
    if (this.win && !this.win.isDestroyed() && this.graphicsKey && graphics !== this.graphicsKey) {
      this.win.webContents.reload();
    }
    this.graphicsKey = graphics;
    this.settings = settings;
    const enabled = Boolean(settings?.companion?.enabled);
    if (enabled && !this.win) {
      this.create();
    } else if (!enabled && this.win) {
      this.destroy();
    } else if (this.win) {
      this.resize();
      if (settings?.companion?.walkAround === false && (this.mode === 'walking' || this.mode === 'jumping')) {
        this.interrupt();
        this.command({ act: 'stop' });
        this.mode = 'standing';
        this.keepOnScreen();
      }
      if (settings?.companion?.hideAndPeek === false && (this.mode === 'hidden' || this.mode === 'peeking')) {
        this.summon();
      }
    }
  }

  get level() {
    return this.settings?.companion?.interactionLevel || 'normal';
  }

  size() {
    const scale = Math.max(0.4, Math.min(2.5, Number(this.settings?.companion?.scale) || 1));
    if (this.lying) return { width: Math.round(BASE_HEIGHT * scale * 1.02), height: Math.round(BASE_HEIGHT * scale * 0.46) };
    return { width: Math.round(BASE_WIDTH * scale), height: Math.round(BASE_HEIGHT * scale) };
  }

  /** Room above a window ledge (px) and how she fits there. */
  ledgeFit(rect) {
    const H = this.metrics.heightPx || 500;
    const room = rect.y - this.area().y;
    return room >= H * 0.88 ? 'stand' : room >= H * 0.5 ? 'sit' : 'lie';
  }

  /** Fade the window out, run `work`, fade back in: hides a shape change. */
  async fade(work) {
    if (!this.win) return;
    this.transitioning += 1;
    const myFade = ++this.fadeToken;
    const step = (from, to, ms) => new Promise((resolve) => {
      const started = Date.now();
      const t = setInterval(() => {
        if (myFade !== this.fadeToken || !this.win || this.win.isDestroyed()) {
          clearInterval(t);
          resolve();
          return;
        }
        const k = Math.min(1, (Date.now() - started) / ms);
        this.win.setOpacity(from + (to - from) * k);
        if (k >= 1) { clearInterval(t); resolve(); }
      }, 16);
    });
    try {
      await step(this.win.getOpacity ? this.win.getOpacity() : 1, 0, 140);
      if (myFade === this.fadeToken) await work();
    } finally {
      try {
        if (myFade === this.fadeToken) await step(0, 1, 220);
      } finally {
        this.transitioning = Math.max(0, this.transitioning - 1);
      }
    }
  }

  /** Opacity back to 1 over `ms` (after a hidden re-pose). */
  fadeIn(ms) {
    if (!this.win || this.win.isDestroyed()) return;
    const from = this.win.getOpacity();
    if (from >= 1) return;
    if (ms <= 0) {
      this.win.setOpacity(1);
      return;
    }
    const started = Date.now();
    const t = setInterval(() => {
      const k = Math.min(1, (Date.now() - started) / ms);
      if (this.win && !this.win.isDestroyed()) this.win.setOpacity(from + (1 - from) * k);
      if (k >= 1 || !this.win) clearInterval(t);
    }, 16);
  }
  /** Hang from a high window's title bar by both hands, legs dangling. */
  async hangOn(ledge) {
    if (!this.win) return;
    this.anchor = { kind: 'window', hwnd: ledge.hwnd, rect: { ...ledge.rect } };
    this.hanging = true;
    this.mode = 'hanging';
    const { x: wx } = this.pos();
    const half = this.size().width / 2;
    const cx = Math.min(Math.max(wx + half, ledge.rect.x + 40), ledge.rect.x + ledge.rect.width - 40);
    if (Math.abs(cx - (wx + half)) > 1) void this.slideTo(cx - half, 180);
    this.command({ act: 'hang' });
    this.log(`hang from "${String(ledge.title).slice(0, 40)}" line=${ledge.line}`);
    const token = this.busyToken;
    this.later(rand(18000, 32000), () => {
      if (this.hanging && token === this.busyToken) this.letGo();
    });
  }

  letGo() {
    if (!this.hanging) return;
    this.hanging = false;
    this.anchor = { kind: 'none', hwnd: 0, rect: null };
    this.startFall(0, 60);
  }

  /** Lie down along the ledge she is on (no room above it to sit). */
  async lieDown() {
    if (!this.win || this.lying) return;
    const side = Math.random() < 0.5 ? 1 : -1;
    await this.fade(async () => {
      const before = this.win.getBounds();
      const centre = before.x + before.width / 2;
      this.lying = true;
      this.mode = 'lying';
      const { width, height } = this.size();
      const surface = this.surfaceY();
      this.win.setBounds({ x: Math.round(centre - width / 2), y: Math.round(surface - height + 6), width, height });
      this.command({ act: 'lie', side });
      await this.waitFor('lie', 2500);
      this.settleOnSurface(0);
    });
    this.log(`lie down on ${this.anchor.kind}${this.anchor.rect ? ` top=${this.anchor.rect.y}` : ''}`);
  }

  /** Back to the upright window shape (standing). */
  async getUp() {
    if (!this.win || !this.lying) return;
    await this.fade(async () => {
      const before = this.win.getBounds();
      const centre = before.x + before.width / 2;
      this.lying = false;
      const { width, height } = this.size();
      const surface = this.surfaceY();
      this.win.setBounds({ x: Math.round(centre - width / 2), y: Math.round(surface - height), width, height });
      this.mode = 'standing';
      this.command({ act: 'stand' });
      await this.waitFor('stand', 2500);
      this.settleOnSurface(0);
    });
  }

  create() {
    const { width, height } = this.size();
    const display = this.screen.getPrimaryDisplay();
    const saved = this.settings?.companion?.position;
    const work = display.workArea;
    const rawX = saved && Number.isFinite(saved.x) ? saved.x : work.x + work.width - width - 60;
    const rawY = saved && Number.isFinite(saved.y) ? saved.y : work.y + work.height - height;
    const x = Math.round(planner.clamp(rawX, work.x, work.x + Math.max(0, work.width - width)));
    const y = Math.round(planner.clamp(rawY, work.y, work.y + Math.max(0, work.height - height)));
    this.win = new this.BrowserWindow({
      x, y, width, height,
      transparent: true,
      frame: false,
      resizable: false,
      movable: false,
      skipTaskbar: true,
      hasShadow: false,
      focusable: false,
      alwaysOnTop: true,
      fullscreenable: false,
      backgroundColor: '#00000000',
      title: `${this.assistantName} companion`,
      webPreferences: {
        preload: this.options.preload,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    // Restrict companion window strictly to the local Unknown AI origin.
    this.win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    this.win.webContents.on('will-navigate', (event, url) => {
      try {
        if (new URL(String(url || '')).origin !== new URL(this.options.origin).origin) {
          event.preventDefault();
        }
      } catch {
        event.preventDefault();
      }
    });
    this.win.setAlwaysOnTop(true, 'screen-saver');
    this.win.setIgnoreMouseEvents(true, { forward: true });
    this.interactive = false;
    this.mode = 'standing';
    this.lying = false;
    this.hanging = false;
    this.hiddenSide = null;
    this.contactY = null;
    this.win.loadURL(`${this.options.origin}/?mode=companion`);
    this.win.on('closed', () => {
      this.win = null;
      this.stopTimers();
    });
    this.win.webContents.on('did-finish-load', () => {
      this.mode = 'standing';
      this.contactY = null;
    });
    this.startCursorFeed();
    this.anchorTimer = setInterval(() => {
      try {
        this.followAnchor();
      } catch (error) {
        console.warn('[companion] follow:', error && error.message);
      }
    }, TICK_MS);
    this.brainTimer = setInterval(() => this.think(), 1000);
    this.later(600, () => {
      this.keepOnScreen();
      this.startFall(0, 0);
    });
  }

  destroy() {
    this.stopTimers();
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }

  resize() {
    if (!this.win) return;
    const { width, height } = this.size();
    const [w, h] = this.win.getSize();
    if (w === width && h === height) return;
    const [x, y] = this.win.getPosition();
    this.win.setBounds({ x, y: y + h - height, width, height });
  }

  stopTimers() {
    clearInterval(this.cursorTimer);
    clearInterval(this.physicsTimer);
    clearInterval(this.anchorTimer);
    clearInterval(this.brainTimer);
    clearInterval(this.moveTimer);
    clearInterval(this.settleTimer);
    clearInterval(this.drag?.timer);
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.cursorTimer = this.physicsTimer = this.anchorTimer = this.brainTimer = this.moveTimer = this.settleTimer = null;
    this.drag = null;
    for (const resolve of this.waiters.values()) resolve(false);
    this.waiters.clear();
  }

  later(ms, run) {
    const t = setTimeout(() => {
      this.timers.delete(t);
      try {
        run();
      } catch (error) {
        console.warn('[companion]', error && error.message);
      }
    }, ms);
    this.timers.add(t);
    return t;
  }

  sleep(ms) {
    return new Promise((resolve) => this.later(ms, resolve));
  }

  /** Move the window; never with a non-number (that throws inside a timer and freezes her). */
  place(x, y) {
    if (!this.win || this.win.isDestroyed() || !Number.isFinite(x) || !Number.isFinite(y)) return;
    this.fpos = { x, y };
    this.win.setPosition(Math.round(x), Math.round(y));
  }

  /** Window position keeping the fraction of a pixel. */
  pos() {
    const [x, y] = this.win.getPosition();
    const f = this.fpos;
    if (f && Math.abs(Math.round(f.x) - x) <= 1 && Math.abs(Math.round(f.y) - y) <= 1) return { x: f.x, y: f.y };
    return { x, y };
  }

  /** setInterval whose callback can't throw forever: an error stops that timer and settles her. */
  every(fn, ms) {
    const timer = setInterval(() => {
      try {
        fn();
      } catch (error) {
        clearInterval(timer);
        console.warn('[companion] timer stopped:', error && error.message);
        if (this.mode === 'walking' || this.mode === 'busy' || this.mode === 'jumping') {
          this.command({ act: 'stop' });
          this.mode = 'standing';
          this.settlingToSit = false;
        }
      }
    }, ms);
    return timer;
  }

  setInteractive(value) {
    if (!this.win || this.interactive === value || this.drag) return;
    this.interactive = value;
    this.win.setIgnoreMouseEvents(!value, { forward: true });
  }

  send(channel, payload) {
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send(channel, payload);
  }

  command(payload) {
    this.send('companion:command', payload);
  }

  /** Wait for the renderer to report `act` done (or time out). */
  waitFor(act, timeoutMs = 4000) {
    return new Promise((resolve) => {
      const previous = this.waiters.get(act);
      if (previous) previous(false);
      const timer = this.later(timeoutMs, () => {
        if (this.waiters.get(act) === done) this.waiters.delete(act);
        resolve(false);
      });
      const done = (ok = true) => {
        clearTimeout(timer);
        this.timers.delete(timer);
        resolve(ok);
      };
      this.waiters.set(act, done);
    });
  }

  resolveWaiter(act) {
    const resolve = this.waiters.get(act);
    if (resolve) {
      this.waiters.delete(act);
      resolve(true);
    }
  }

  /** Hide only for genuine fullscreen apps/games according to the user's setting (never ordinary maximized windows). */
  onForeground(info) {
    if (!this.win) return;
    const behaviour = this.settings?.companion?.fullscreenBehavior ?? 'game_aware';
    const hide = planner.shouldHideForFullscreen(behaviour, info);
    if (hide && !this.hiddenForFullscreen) {
      this.hiddenForFullscreen = true;
      this.win.hide();
    } else if (!hide && this.hiddenForFullscreen) {
      this.hiddenForFullscreen = false;
      this.win.showInactive();
      if (this.mode !== 'hidden' && this.mode !== 'peeking') this.keepOnScreen();
    }
  }

  // ---- geometry ----------------------------------------------------------------

  /** Work area of the display she is on. */
  area() {
    const b = this.win.getBounds();
    const display = this.screen.getDisplayNearestPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
    return display.workArea;
  }

  /** Canvas row of her contact line (feet or seat). */
  contact() {
    return this.contactY ?? this.metrics.floorY ?? this.size().height - 1;
  }

  /** Screen y of the surface she is on. */
  surfaceY() {
    if (this.anchor.kind === 'window' && this.anchor.rect) return this.anchor.rect.y + (this.hanging ? TITLE_BAR : 0);
    const area = this.area();
    return area.y + area.height;
  }

  /** How far the window may hang past the screen edge while her body stays on screen. */
  sideMargin() {
    return Math.max(0, this.size().width / 2 - (this.metrics.halfWidthPx || 60) * 1.15);
  }

  clampX(x) {
    const area = this.area();
    const m = this.sideMargin();
    const { width } = this.size();
    return Math.max(area.x - m, Math.min(area.x + area.width - width + m, x));
  }

  /** Never accidentally off screen: pull the window back inside. */
  keepOnScreen() {
    if (!this.win || this.mode === 'hidden' || this.mode === 'peeking') return;
    const [x, y] = this.win.getPosition();
    const area = this.area();
    const { height } = this.size();
    const nx = this.clampX(x);
    const ny = Math.max(area.y - height * 0.2, Math.min(area.y + area.height - this.contact(), y));
    if (nx !== x || ny !== y) this.place(Math.round(nx), Math.round(ny));
  }

  /** Window top edges she could sit or stand on, in z-order (top first), in DIPs. */
  windowsInZOrder() {
    if (!this.win32 || !this.win32.available()) return [];
    const self = this.selfHwnd();
    return this.win32
      .listWindows()
      .filter((w) => {
        if (self && w.hwnd === self) return false;
        if (w.title === 'Unknown AI companion' || String(w.title || '').endsWith(' companion')) return false;
        return true;
      })
      .map((w) => {
        const rect = this.screen.screenToDipRect(null, {
          x: w.rect.left,
          y: w.rect.top,
          width: w.rect.right - w.rect.left,
          height: w.rect.bottom - w.rect.top,
        });
        return { hwnd: w.hwnd, title: w.title, rect };
      });
  }

  /** Is point (x, y) on window `index` hidden by a window above it? */
  static covered(windows, index, x, y) {
    return planner.isCovered(windows, index, x, y);
  }

  /** Visible top edges not occluded by windows above them. */
  surfaces(probeX) {
    const windows = this.windowsInZOrder();
    const area = this.win ? this.area() : this.screen.getPrimaryDisplay().workArea;
    const headroom = (this.metrics.heightPx || 500) * 0.25;
    const out = [];
    windows.forEach((w, i) => {
      const top = w.rect.y;
      if (top < area.y + headroom || top > area.y + area.height - 40) return;
      if (probeX !== undefined && CompanionManager.covered(windows, i, probeX, top + 3)) return;
      out.push({ ...w, index: i });
    });
    return { list: out, windows };
  }

  availableWindowLedges() {
    const windows = this.windowsInZOrder();
    const area = this.win ? this.area() : this.screen.getPrimaryDisplay().workArea;
    const { width } = this.size();
    return planner.findAvailableLedges({
      windows,
      area,
      heightPx: this.metrics.heightPx || 500,
      companionWidth: width,
      sideMargin: this.sideMargin(),
      selfHwnd: this.selfHwnd(),
    });
  }
  // ---- placing the window on her surface ---------------------------------------------

  /** Ease the window vertically so her contact row lies on the surface. */
  settleOnSurface(durationMs) {
    if (!this.win) return;
    const targetY = Math.round(this.surfaceY() - this.contact());
    const y0 = this.pos().y;
    if (Math.abs(targetY - y0) < 1) return;
    clearInterval(this.settleTimer);
    const started = Date.now();
    const ease = (t) => t * t * (3 - 2 * t);
    if (durationMs <= 0) {
      this.place(this.pos().x, targetY);
      return;
    }
    this.settleTimer = this.every(() => {
      if (!this.win) return clearInterval(this.settleTimer);
      const t = Math.min(1, (Date.now() - started) / durationMs);
      this.place(this.pos().x, y0 + (targetY - y0) * ease(t));
      if (t >= 1) clearInterval(this.settleTimer);
    }, TICK_MS);
  }

  // ---- cursor awareness ----------------------------------------------------

  startCursorFeed() {
    let last = '';
    this.cursorTimer = setInterval(() => {
      if (!this.win || !this.win.isVisible()) return;
      const p = this.screen.getCursorScreenPoint();
      const b = this.win.getBounds();
      const msg = { x: p.x - b.x, y: p.y - b.y, width: b.width, height: b.height };
      const key = `${msg.x},${msg.y}`;
      if (key === last) return;
      last = key;
      this.send('companion:cursor', msg);
    }, 50);
  }

  // ---- drag, throw, fall, land ---------------------------------------------

  interrupt(bumpToken = true) {
    clearInterval(this.moveTimer);
    this.moveTimer = null;
    clearInterval(this.settleTimer);
    this.settleTimer = null;
    this.settlingToSit = false;
    if (bumpToken) this.busyToken = (this.busyToken || 0) + 1;
    for (const resolve of this.waiters.values()) resolve(false);
    this.waiters.clear();
  }

  beginDrag() {
    if (!this.win) return;
    this.interrupt();
    this.hanging = false;
    this.hiddenSide = null;
    if (this.lying) {
      const cursor = this.screen.getCursorScreenPoint();
      this.lying = false;
      const { width, height } = this.size();
      this.win.setOpacity(0);
      this.win.setBounds({ x: Math.round(cursor.x - width / 2), y: Math.round(cursor.y - height * 0.3), width, height });
      this.command({ act: 'stand' });
      void this.waitFor('stand', 900).then(() => this.fadeIn(140));
    } else {
      this.fadeIn(80);
    }
    clearInterval(this.physicsTimer);
    this.physicsTimer = null;
    this.motion = null;
    this.mode = 'held';
    this.anchor = { kind: 'none', hwnd: 0, rect: null };
    const cursor = this.screen.getCursorScreenPoint();
    const [x, y] = this.win.getPosition();
    this.samples = [{ t: Date.now(), x, y }];
    this.win.setIgnoreMouseEvents(false);
    this.drag = {
      offsetX: cursor.x - x,
      offsetY: cursor.y - y,
      timer: setInterval(() => this.dragTick(), TICK_MS),
    };
    this.send('companion:state', { state: 'held' });
  }

  dragTick() {
    if (!this.win || !this.drag) return;
    const cursor = this.screen.getCursorScreenPoint();
    const [x, y] = this.win.getPosition();
    const nx = cursor.x - this.drag.offsetX;
    const ny = cursor.y - this.drag.offsetY;
    if (nx === x && ny === y) {
      this.samples.push({ t: Date.now(), x, y });
      return;
    }
    this.place(Math.round(nx), Math.round(ny));
    this.send('companion:moved', { dx: nx - x, dy: ny - y, kind: 'drag' });
    this.samples.push({ t: Date.now(), x: nx, y: ny });
    if (this.samples.length > 12) this.samples.shift();
    const now = Date.now();
    if (now - (this.drag.ledgeCheckedAt || 0) > 120) {
      this.drag.ledgeCheckedAt = now;
      const found = this.ledgeUnderSeat();
      const over = found ? found.kind : '';
      if (over !== this.drag.overLedge) {
        this.drag.overLedge = over;
        this.command({ act: 'ledge', near: Boolean(found), kind: found ? found.kind : 'sit' });
      }
    }
  }

  /** Small diagnostic log of placement decisions (logs/companion.log). */
  log(message) {
    try {
      const dir = path.join(this.options.dataDir, 'logs');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'companion.log');
      try {
        if (fs.statSync(file).size > 256 * 1024) fs.renameSync(file, `${file}.old`);
      } catch {
        /* no file yet */
      }
      fs.appendFileSync(file, `[${new Date().toISOString()}] ${message}\n`);
    } catch {
      /* best effort */
    }
  }

  endDrag() {
    if (!this.drag) return;
    clearInterval(this.drag.timer);
    this.drag = null;
    this.lastUserTouch = Date.now();
    const now = Date.now();
    const recent = this.samples.filter((s) => now - s.t < 90);
    let vx = 0;
    let vy = 0;
    if (recent.length >= 2) {
      const a = recent[0];
      const b = recent[recent.length - 1];
      const dt = Math.max(0.016, (b.t - a.t) / 1000);
      vx = (b.x - a.x) / dt;
      vy = (b.y - a.y) / dt;
    }
    const clampV = (v) => Math.max(-2600, Math.min(2600, v));
    this.interactive = true;
    const ledge = Math.hypot(vx, vy) < 1800 ? this.ledgeUnderSeat() : null;
    this.log(`release v=${Math.round(Math.hypot(vx, vy))} ledge=${ledge ? `"${ledge.title.slice(0, 40)}" top=${ledge.rect.y}` : 'none'}`);
    if (ledge && ledge.kind === 'hang') {
      void this.hangOn(ledge);
      return;
    }
    if (ledge) {
      const { x: wx } = this.pos();
      const half = this.size().width / 2;
      const cx = Math.min(Math.max(wx + half, ledge.rect.x + 40), ledge.rect.x + ledge.rect.width - 40);
      this.mode = 'standing';
      this.anchor = { kind: 'window', hwnd: ledge.hwnd, rect: { ...ledge.rect } };
      this.settlingToSit = true;
      this.send('companion:state', { state: 'standing', anchor: 'window', title: ledge.title });
      this.nextThought = Date.now() + rand(12000, 20000);
      const style = pick([['perch', 3], ['handsOnKnees', 3], ['ankles', 2], ['crossed', 1.5], ['leanBack', 1]]);
      const token = this.busyToken;
      void (async () => {
        try {
          if (Math.abs(cx - (wx + half)) > 1) await this.slideTo(cx - half, 160);
          if (token === this.busyToken && this.mode === 'standing') await this.sitDown(style);
        } finally {
          this.settlingToSit = false;
        }
      })();
      return;
    }
    this.startFall(clampV(vx), clampV(vy), { fromUser: true });
  }

  /** A visible window top edge around where her seat is right now. */
  ledgeUnderSeat() {
    if (!this.win) return null;
    return planner.detectLedgeUnderSeat({
      windows: this.windowsInZOrder(),
      bounds: this.win.getBounds(),
      contactY: this.contact(),
      metrics: this.metrics,
      area: this.area(),
      titleBarHeight: TITLE_BAR,
      selfHwnd: this.selfHwnd(),
    });
  }

  startFall(vx, vy, { fromUser = false, autoSitOnLand = undefined, onLand = null, preserveToken = false, onlyGround = false } = {}) {
    if (!this.win) return;
    if (preserveToken) {
      clearInterval(this.moveTimer);
      this.moveTimer = null;
      clearInterval(this.settleTimer);
      this.settleTimer = null;
      this.settlingToSit = false;
    } else {
      this.interrupt(true);
    }
    this.droppedByUser = fromUser;
    clearInterval(this.physicsTimer);
    this.mode = 'falling';
    this.motion = { vx, vy, last: Date.now() };
    this.send('companion:state', { state: 'falling' });
    let found = this.surfaces();
    let refresh = 0;
    const finishLanding = (anchor, landedOn) => {
      if (onLand) {
        try { onLand(anchor, landedOn); } catch { /* ignore */ }
      }
    };
    this.physicsTimer = this.every(() => {
      if (!this.win || !this.motion) return;
      const now = Date.now();
      const dt = Math.min(0.05, (now - this.motion.last) / 1000);
      this.motion.last = now;
      if ((refresh += dt) > 0.5) {
        found = this.surfaces();
        refresh = 0;
      }
      const m = this.motion;
      const area = this.area();
      const p = this.pos();
      const b = { ...this.win.getBounds(), x: p.x, y: p.y };
      const margin = this.sideMargin();
      const feetRow = this.contact();
      m.vy += GRAVITY * dt;
      m.vx *= Math.pow(0.35, dt);
      let x = b.x + m.vx * dt;
      let y = b.y + m.vy * dt;
      if (x < area.x - margin) { x = area.x - margin; m.vx = -m.vx * 0.35; }
      if (x + b.width > area.x + area.width + margin) { x = area.x + area.width + margin - b.width; m.vx = -m.vx * 0.35; }
      if (y < area.y - b.height * 0.5) { y = area.y - b.height * 0.5; m.vy = Math.max(0, m.vy); }
      const feetBefore = b.y + feetRow;
      const feetAfter = y + feetRow;
      let ground = area.y + area.height;
      let landedOn = null;
      if (m.vy > 0 && !onlyGround) {
        const centre = x + b.width / 2;
        for (const s of found.list) {
          const top = s.rect.y;
          if (centre > s.rect.x + 24 && centre < s.rect.x + s.rect.width - 24 && top >= feetBefore - 2 && top <= feetAfter && top < ground
            && !CompanionManager.covered(found.windows, s.index, centre, top + 3)) {
            ground = top;
            landedOn = s;
          }
        }
      }
      if (feetAfter >= ground && m.vy >= 0) {
        y = ground - feetRow;
        const impact = m.vy;
        this.motion = null;
        clearInterval(this.physicsTimer);
        this.physicsTimer = null;
        this.anchor = landedOn ? { kind: 'window', hwnd: landedOn.hwnd, rect: { ...landedOn.rect } } : { kind: 'ground', hwnd: 0, rect: null };
        this.place(Math.round(x), Math.round(y));
        this.mode = 'standing';
        this.send('companion:moved', { dx: x - b.x, dy: y - b.y, kind: 'land', impact });
        this.send('companion:state', { state: 'standing', anchor: this.anchor.kind, title: landedOn?.title ?? null });
        this.options.saveSettings({ companion: { position: { x: Math.round(x), y: Math.round(y) } } });
        this.nextThought = Date.now() + rand(3500, 7000);
        const cramped = landedOn && landedOn.rect.y - area.y < (this.metrics.heightPx || 500) * 0.88;
        const shouldSit = autoSitOnLand !== undefined
          ? autoSitOnLand
          : ((this.droppedByUser && (landedOn || Math.random() < 0.45) && impact < 2200) || cramped);
        if (shouldSit) {
          const style = pick([['perch', 3], ['handsOnKnees', 3], ['ankles', 2], ['crossed', 1.5], ['leanBack', 1]]);
          this.nextThought = Date.now() + rand(12000, 20000);
          const token = this.busyToken;
          this.later(340, () => {
            if (token === this.busyToken && this.mode === 'standing') void this.sitDown(style);
          });
        }
        this.droppedByUser = false;
        finishLanding(this.anchor, landedOn);
        return;
      }
      this.place(x, y);
      this.send('companion:moved', { dx: x - b.x, dy: y - b.y, kind: 'fall' });
    }, TICK_MS);
  }

  /** Ride along with the window she stands on. */
  followAnchor() {
    if (!this.win || this.drag || this.motion || this.transitioning || this.anchor.kind !== 'window') return;
    if (this.mode === 'hidden' || this.mode === 'peeking' || this.mode === 'jumping') return;
    const { x, y } = this.pos();
    const { width } = this.size();
    const centre = x + width / 2;
    const now = Date.now();
    let rect;
    if (now - (this.anchorCheckedAt || 0) >= 250) {
      this.anchorCheckedAt = now;
      const found = this.surfaces();
      const current = found.windows.find((s) => s.hwnd === this.anchor.hwnd);
      const index = current ? found.windows.indexOf(current) : -1;
      const area = this.area();
      const minRoomRatio = this.lying ? 0.02 : (this.mode === 'sitting' || this.settlingToSit) ? 0.15 : 0.4;
      const lost = !current
        || (!this.hanging && current.rect.y < area.y + (this.metrics.heightPx || 500) * minRoomRatio)
        || CompanionManager.covered(found.windows, index, centre, current.rect.y + 3)
        || centre < current.rect.x + 10 || centre > current.rect.x + current.rect.width - 10;
      if (lost) {
        this.lying = false;
        this.hanging = false;
        this.settlingToSit = false;
        this.anchor = { kind: 'none', hwnd: 0, rect: null };
        this.startFall(0, 0);
        return;
      }
      rect = current.rect;
    } else {
      const raw = this.win32 && this.win32.windowRect ? this.win32.windowRect(this.anchor.hwnd) : null;
      if (!raw) return;
      rect = this.screen.screenToDipRect(null, { x: raw.left, y: raw.top, width: raw.right - raw.left, height: raw.bottom - raw.top });
    }
    const prev = this.anchor.rect;
    const dx = rect.x - prev.x;
    const dy = rect.y - prev.y;
    if (dx === 0 && dy === 0) return;
    this.anchor.rect = { ...rect };
    const nx = this.clampX(x + dx);
    if (Math.abs(dx) > 400 || Math.abs(dy) > 400) {
      this.place(nx, y + dy);
      this.send('companion:moved', { dx: 0, dy: 0, kind: 'teleport' });
      return;
    }
    this.place(nx, y + dy);
    this.send('companion:moved', { dx, dy, kind: 'carried' });
  }
  // ---- walking ---------------------------------------------------------------------

  /** Walk along her surface to window-x `targetX` (clamped unless `offscreen`). */
  async walkTo(targetX, { offscreen = false, sneak = false } = {}) {
    if (!this.win) return false;
    const token = this.busyToken;
    if (this.hanging) {
      await this.hopDownToGround();
      if (token !== this.busyToken || !this.win) return false;
    }
    if (this.lying) {
      await this.getUp();
      if (token !== this.busyToken || !this.win) return false;
    }
    if (this.mode === 'sitting') {
      await this.standUp();
      if (token !== this.busyToken || !this.win) return false;
    }
    const [x0] = this.win.getPosition();
    let goal = offscreen ? targetX : this.clampX(targetX);
    if (this.anchor.kind === 'window' && this.anchor.rect && !offscreen) {
      const { width } = this.size();
      const r = this.anchor.rect;
      goal = Math.max(r.x + 30 - width / 2, Math.min(r.x + r.width - 30 - width / 2, goal));
    }
    if (!Number.isFinite(goal)) return false;
    const dir = goal >= x0 ? 1 : -1;
    if (Math.abs(goal - x0) < 8) return true;
    this.mode = 'walking';
    this.command({ act: 'walk', dir, ...(sneak ? { sneak: true } : {}) });
    await this.waitFor('metrics', 600);
    if (token !== this.busyToken || !this.win) return false;
    return new Promise((resolve) => {
      let last = Date.now();
      let speed = 0;
      clearInterval(this.moveTimer);
      this.moveTimer = this.every(() => {
        if (!this.win || token !== this.busyToken) {
          clearInterval(this.moveTimer);
          this.moveTimer = null;
          return resolve(false);
        }
        const now = Date.now();
        const dt = Math.min(0.05, (now - last) / 1000);
        last = now;
        speed += ((this.metrics.walkSpeed || 160) - speed) * (1 - Math.exp(-6 * dt));
        const { x, y } = this.pos();
        const remaining = (goal - x) * dir;
        const step = Math.min(remaining, speed * dt);
        const nx = x + dir * Math.max(0, step);
        if (remaining <= 1 || (Math.abs(nx - x) < 0.01 && speed > 20)) {
          clearInterval(this.moveTimer);
          this.moveTimer = null;
          this.command({ act: 'stop' });
          this.mode = 'standing';
          if (!offscreen) {
            this.options.saveSettings({ companion: { position: { x: Math.round(nx), y: Math.round(y) } } });
          }
          return resolve(true);
        }
        this.place(nx, y);
        this.send('companion:moved', { dx: nx - x, dy: 0, kind: 'walk' });
        if (this.anchor.kind === 'window' && this.anchor.rect && !offscreen) {
          const { width } = this.size();
          const c = nx + width / 2;
          if (c < this.anchor.rect.x + 20 || c > this.anchor.rect.x + this.anchor.rect.width - 20) goal = nx;
        }
      }, TICK_MS);
    });
  }

  /** Walk smoothly along the taskbar line (steps down first if currently on an app window). */
  async walkTaskbar() {
    if (!this.win) return false;
    this.interrupt();
    const token = this.busyToken;
    if (this.anchor.kind === 'window') {
      const landed = await this.hopDownToGround();
      if (!landed || token !== this.busyToken || !this.win) return false;
    }
    const area = this.area();
    const { width } = this.size();
    const m = this.sideMargin();
    const [x] = this.win.getPosition();
    const goal = planner.pickTaskbarWalkTarget({
      currentX: x,
      width,
      minX: area.x - m,
      maxX: area.x + area.width - width + m,
      randFn: Math.random,
    });
    if (goal === null) return false;
    return this.walkTo(goal);
  }

  // ---- jumping onto / off app window ledges ------------------------------------------

  /** Smooth parabolic arc from current position onto an open app window's top edge. */
  jumpToLedge(ledge, goalX) {
    return new Promise((resolve) => {
      if (!this.win || !ledge?.rect) return resolve(false);
      const token = this.busyToken;
      const start = this.pos();
      const endY = Math.round(ledge.rect.y - this.contact());
      const end = { x: Math.round(goalX), y: endY };
      const verticalDist = Math.abs(start.y - end.y);
      const durationMs = Math.round(Math.max(420, Math.min(820, 380 + verticalDist * 0.72)));
      const arcBoost = Math.min(68, Math.max(24, verticalDist * 0.18 + 24));
      const started = Date.now();
      this.settlingToSit = true;
      this.mode = 'jumping';
      this.anchor = { kind: 'none', hwnd: 0, rect: null };
      this.send('companion:state', { state: 'falling' });
      clearInterval(this.moveTimer);
      this.moveTimer = this.every(() => {
        if (!this.win || token !== this.busyToken) {
          clearInterval(this.moveTimer);
          this.moveTimer = null;
          this.settlingToSit = false;
          return resolve(false);
        }
        const t = Math.min(1, (Date.now() - started) / durationMs);
        const prev = this.pos();
        const next = planner.computeJumpPoint(start, end, arcBoost, t);
        this.place(next.x, next.y);
        this.send('companion:moved', { dx: next.x - prev.x, dy: next.y - prev.y, kind: 'fall' });
        if (t >= 1) {
          clearInterval(this.moveTimer);
          this.moveTimer = null;
          this.anchor = { kind: 'window', hwnd: ledge.hwnd, rect: { ...ledge.rect } };
          this.place(end.x, end.y);
          this.mode = 'standing';
          this.send('companion:moved', { dx: 0, dy: 0, kind: 'land', impact: 900 });
          this.send('companion:state', { state: 'standing', anchor: 'window', title: ledge.title });
          this.options.saveSettings({ companion: { position: { x: end.x, y: end.y } } });
          resolve(true);
        }
      }, TICK_MS);
    });
  }

  /** Walk along the taskbar, hop gracefully onto a visible app window, and sit on its edge. */
  async visitWindow(preferredHwnd = null, sitStyle = undefined) {
    if (!this.win) return false;
    this.interrupt();
    const token = this.busyToken;
    if (this.mode === 'hidden' || this.mode === 'peeking') {
      await this.peekIn({ quick: true });
      if (token !== this.busyToken || !this.win) return false;
    }
    if (this.anchor.kind === 'window' && (!preferredHwnd || this.anchor.hwnd !== preferredHwnd)) {
      const landed = await this.hopDownToGround();
      if (!landed || token !== this.busyToken || !this.win) return false;
    }
    if (this.lying) {
      await this.getUp();
      if (token !== this.busyToken || !this.win) return false;
    }
    if (this.mode === 'sitting') {
      await this.standUp();
      if (token !== this.busyToken || !this.win) return false;
    }

    const pickTargetLedge = () => {
      const all = this.availableWindowLedges();
      if (!all.length) return null;
      if (preferredHwnd) return all.find((l) => l.hwnd === preferredHwnd) || null;
      const sitFriendly = all.filter((l) => l.canSit);
      const pool = sitFriendly.length ? sitFriendly : all;
      const topChoices = pool.slice(0, 3);
      return topChoices[Math.floor(Math.random() * topChoices.length)] || pool[0];
    };

    const initial = pickTargetLedge();
    if (!initial) return false;

    const area = this.area();
    const { width } = this.size();
    const m = this.sideMargin();
    const [curX] = this.win.getPosition();
    const goalX = planner.pickLandingXOnLedge(initial, curX + width / 2, width, area, m, Math.random);
    if (goalX === null) return false;

    const walked = await this.walkTo(goalX);
    if (!walked || token !== this.busyToken || !this.win) return false;

    const latestAll = this.availableWindowLedges();
    const fresh = latestAll.find((l) => l.hwnd === initial.hwnd)
      || (preferredHwnd ? null : latestAll.find((l) => l.canSit))
      || null;
    if (!fresh) return false;

    const [nowX] = this.win.getPosition();
    const freshGoalX = planner.pickLandingXOnLedge(fresh, nowX + width / 2, width, this.area(), this.sideMargin(), Math.random);
    if (freshGoalX === null) return false;

    const jumped = await this.jumpToLedge(fresh, freshGoalX);
    if (!jumped || token !== this.busyToken || !this.win) {
      this.settlingToSit = false;
      return false;
    }

    await this.sleep(280);
    if (token !== this.busyToken || !this.win || this.mode !== 'standing') {
      this.settlingToSit = false;
      return false;
    }
    const style = sitStyle || pick([['perch', 3], ['handsOnKnees', 3], ['ankles', 2], ['crossed', 1.5], ['leanBack', 1]]);
    try {
      await this.sitDown(style);
    } finally {
      this.settlingToSit = false;
    }
    this.log(`visit window "${String(fresh.title).slice(0, 40)}" top=${fresh.rect.y}`);
    return true;
  }

  /** Step / hop smoothly down from any app window back onto the taskbar line. */
  async hopDownToGround() {
    if (!this.win) return true;
    if (this.anchor.kind === 'ground') {
      if (this.lying) await this.getUp();
      else if (this.mode === 'sitting') await this.standUp();
      return this.mode === 'standing';
    }
    const token = this.busyToken;
    if (this.lying) await this.getUp();
    else if (this.mode === 'sitting') await this.standUp();
    if (token !== this.busyToken || !this.win) return false;

    this.hanging = false;
    const area = this.area();
    const [x] = this.win.getPosition();
    const { width } = this.size();
    const centre = x + width / 2;
    const dir = centre < area.x + area.width / 2 ? 1 : -1;
    this.anchor = { kind: 'none', hwnd: 0, rect: null };

    this.startFall(dir * rand(90, 170), -220, {
      fromUser: false,
      autoSitOnLand: false,
      preserveToken: true,
      onlyGround: true,
      onLand: () => this.resolveWaiter('fall'),
    });
    const ok = await this.waitFor('fall', 4000);
    return ok && token === this.busyToken && this.anchor.kind === 'ground';
  }

  // ---- sitting ----------------------------------------------------------------------

  async sitDown(style) {
    if (!this.win || this.lying) return;
    if (this.mode === 'sitting' && !style) return;
    if (this.anchor.kind === 'window' && this.anchor.rect && this.ledgeFit(this.anchor.rect) === 'lie') {
      await this.lieDown();
      return;
    }
    this.mode = 'sitting';
    this.command({ act: 'sit', ...(style ? { style } : {}) });
    await this.waitFor('sit', 2500);
  }

  async standUp(forceFromHigh = false) {
    if (this.lying) {
      if (!forceFromHigh && this.anchor.kind === 'window' && this.anchor.rect && this.ledgeFit(this.anchor.rect) === 'lie') {
        await this.hopDownToGround();
        return;
      }
      await this.getUp();
      return;
    }
    if (this.hanging) {
      await this.hopDownToGround();
      return;
    }
    if (this.mode !== 'sitting') return;
    this.command({ act: 'stand' });
    this.mode = 'standing';
    await this.waitFor('stand', 2000);
  }
  // ---- hide and peek ------------------------------------------------------------------

  /** A screen edge with no neighbouring display (so off-screen is truly hidden). */
  freeSide() {
    const area = this.area();
    const displays = this.screen.getAllDisplays();
    const blocked = (side) => displays.some((d) => {
      const b = d.bounds;
      if (b.y >= area.y + area.height || b.y + b.height <= area.y) return false;
      return side === 'left' ? Math.abs(b.x + b.width - area.x) < 4 : Math.abs(b.x - (area.x + area.width)) < 4;
    });
    const [x] = this.win.getPosition();
    const nearLeft = x + this.size().width / 2 < area.x + area.width / 2;
    const order = nearLeft ? ['left', 'right'] : ['right', 'left'];
    return order.find((side) => !blocked(side)) || null;
  }

  async hide({ pauseMs = undefined } = {}) {
    if (!this.win || this.mode === 'hidden' || this.mode === 'peeking') return false;
    this.interrupt();
    const token = this.busyToken;
    if (this.anchor.kind === 'window' || this.lying || this.hanging) {
      const okGround = await this.hopDownToGround();
      if (!okGround || token !== this.busyToken || !this.win) return false;
    } else if (this.mode === 'sitting') {
      await this.standUp(true);
      if (token !== this.busyToken || !this.win) return false;
    }

    const free = this.freeSide();
    const area = this.area();
    const { width } = this.size();
    const [curX] = this.win.getPosition();
    const nearLeft = curX + width / 2 < area.x + area.width / 2;
    const side = free || (nearLeft ? 'left' : 'right');
    const target = side === 'left' ? area.x - width - 10 : area.x + area.width + 10;

    const ok = await this.walkTo(target, { offscreen: true, sneak: true });
    if (!ok || !this.win || token !== this.busyToken) {
      if (this.win && !this.drag && !this.motion && token === this.busyToken) {
        this.command({ act: 'stand' });
        this.mode = 'standing';
        this.keepOnScreen();
      }
      return false;
    }
    this.mode = 'hidden';
    this.hiddenSide = side;
    if (!free && !this.win.isDestroyed()) {
      this.win.setOpacity(0);
    }
    const hideDuration = Number.isFinite(pauseMs) ? pauseMs : rand(2400, 3800);
    this.later(hideDuration, () => {
      if (this.mode === 'hidden' && token === this.busyToken) void this.peekIn();
    });
    return true;
  }

  /** Hands first, then her head, then the rest of her: peeking in from the edge. */
  async peekIn({ quick = false } = {}) {
    if (!this.win || (this.mode !== 'hidden' && this.mode !== 'peeking')) return;
    const side = this.hiddenSide || 'right';
    const token = this.busyToken;
    this.mode = 'peeking';
    const area = this.area();
    const { width } = this.size();
    const edge = side === 'left' ? area.x : area.x + area.width;
    const s = side === 'left' ? 1 : -1;
    const ground = area.y + area.height;
    const hiddenX = side === 'left' ? area.x - width - 10 : area.x + area.width + 10;
    this.anchor = { kind: 'ground', hwnd: 0, rect: null };
    this.place(Math.round(hiddenX), Math.round(ground - this.contact()));
    if (!this.win.isDestroyed()) this.win.setOpacity(1);

    let completed = false;
    try {
      this.command({ act: 'peek', side, phase: 'hands' });
      await this.waitFor('metrics', 1500);
      await this.waitFor('peek', 1500);
      if (token !== this.busyToken || !this.win) return;
      const handX = this.metrics.handX ?? width / 2 + s * 70;
      await this.slideTo(edge - handX, quick ? 300 : 520);
      await this.sleep(quick ? 250 : rand(650, 950));
      if (token !== this.busyToken || !this.win) return;

      this.command({ act: 'peek', side, phase: 'head' });
      await this.waitFor('metrics', 1500);
      if (token !== this.busyToken || !this.win) return;
      const holdX = this.metrics.handX ?? handX;
      await this.slideTo(edge - holdX, quick ? 240 : 380);
      await this.sleep(quick ? 550 : rand(1200, 1800));
      if (token !== this.busyToken || !this.win) return;

      this.command({ act: 'peek', side, phase: 'out' });
      await this.waitFor('stand', 1500);
      if (token !== this.busyToken || !this.win) return;
      this.mode = 'standing';
      this.hiddenSide = null;
      const into = side === 'left' ? area.x + rand(120, 260) : area.x + area.width - width - rand(120, 260);
      await this.walkTo(into);
      if (token !== this.busyToken || !this.win) return;
      this.command({ act: 'perform', name: 'wave' });
      this.nextThought = Date.now() + rand(6000, 10000);
      completed = true;
    } finally {
      if (!completed && this.win && !this.win.isDestroyed() && !this.drag && !this.motion && this.mode === 'peeking') {
        this.win.setOpacity(1);
        this.hiddenSide = null;
        this.mode = 'standing';
        this.command({ act: 'stand' });
        this.keepOnScreen();
      }
    }
  }

  /** Horizontal slide (peeking), eased; no clamping. */
  slideTo(x, durationMs) {
    return new Promise((resolve) => {
      if (!this.win || !Number.isFinite(x)) return resolve(false);
      const { x: x0, y } = this.pos();
      const started = Date.now();
      const token = this.busyToken;
      clearInterval(this.moveTimer);
      this.moveTimer = this.every(() => {
        if (!this.win || token !== this.busyToken) {
          clearInterval(this.moveTimer);
          this.moveTimer = null;
          return resolve(false);
        }
        const t = Math.min(1, (Date.now() - started) / durationMs);
        const e = t * t * (3 - 2 * t);
        const px = this.pos().x;
        const nx = x0 + (x - x0) * e;
        this.place(nx, y);
        this.send('companion:moved', { dx: nx - px, dy: 0, kind: 'walk' });
        if (t >= 1) {
          clearInterval(this.moveTimer);
          this.moveTimer = null;
          resolve(true);
        }
      }, TICK_MS);
    });
  }

  /** She was called (spoken to, "come here", or clicked Peek back out): come out and say hi. */
  summon() {
    if (!this.win) return;
    if (this.hiddenForFullscreen) {
      this.hiddenForFullscreen = false;
      this.win.showInactive();
    }
    if (this.mode === 'hidden') {
      this.interrupt();
      this.mode = 'hidden';
      void this.peekIn({ quick: true });
      return;
    }
    if (this.mode === 'peeking') {
      this.interrupt();
      this.hiddenSide = null;
      if (!this.win.isDestroyed()) this.win.setOpacity(1);
      this.mode = 'standing';
      this.command({ act: 'stand' });
      this.keepOnScreen();
      this.command({ act: 'perform', name: 'wave' });
      this.nextThought = Date.now() + 9000;
      return;
    }
    if (this.mode === 'standing' || this.mode === 'sitting') {
      this.nextThought = Date.now() + 10000;
      void (async () => {
        if (this.mode === 'sitting') await this.standUp();
        this.command({ act: 'perform', name: 'wave' });
      })();
    }
  }

  // ---- desktop icons ----------------------------------------------------------------------

  readMovedIcons() {
    try {
      const data = JSON.parse(fs.readFileSync(this.iconFile, 'utf-8'));
      return data && typeof data === 'object' && data.icons && typeof data.icons === 'object' ? data.icons : {};
    } catch {
      return {};
    }
  }

  writeMovedIcons(icons) {
    try {
      fs.mkdirSync(path.dirname(this.iconFile), { recursive: true });
      if (!Object.keys(icons).length) {
        fs.rmSync(this.iconFile, { force: true });
        return;
      }
      fs.writeFileSync(this.iconFile, JSON.stringify({ version: 1, icons }, null, 2));
    } catch (error) {
      console.warn('[companion] could not save icon positions:', error && error.message);
    }
  }

  /** Icons in DIPs, with the list-view origin at the virtual screen's top-left. */
  async icons() {
    const data = await this.options.backend('GET', '/api/companion/icons');
    if (!data || !Array.isArray(data.items) || data.auto_arrange) return null;
    const displays = this.screen.getAllDisplays();
    const originDip = { x: Math.min(...displays.map((d) => d.bounds.x)), y: Math.min(...displays.map((d) => d.bounds.y)) };
    const origin = process.platform === 'win32' ? this.screen.dipToScreenPoint(originDip) : originDip;
    const scale = this.screen.getPrimaryDisplay().scaleFactor || 1;
    return data.items.map((item) => {
      const dip = process.platform === 'win32' ? this.screen.screenToDipPoint({ x: item.x + origin.x, y: item.y + origin.y }) : { x: item.x, y: item.y };
      return { name: String(item.name), x: item.x, y: item.y, dx: dip.x, dy: dip.y, w: 76 / scale, h: 76 / scale };
    });
  }

  async moveIcon(name, physicalX, physicalY) {
    return this.options.backend('POST', '/api/companion/icons/move', { name, x: Math.round(physicalX), y: Math.round(physicalY) });
  }

  /** Walk to a bottom-row desktop icon, grab it and tug it out of place. */
  async playWithIcon() {
    if (!this.win || this.anchor.kind !== 'ground' || this.mode !== 'standing') return false;
    if (!this.settings?.companion?.iconPlay) return false;
    const token = this.busyToken;
    const icons = await this.icons();
    if (!icons || token !== this.busyToken) return false;
    const area = this.area();
    const ground = area.y + area.height;
    const H = this.metrics.heightPx || 500;
    const windows = this.windowsInZOrder();
    const reachable = icons.filter((icon) => {
      const cy = icon.dy + icon.h / 2;
      const cx = icon.dx + icon.w / 2;
      const above = ground - cy;
      if (above < H * 0.3 || above > H * 0.56) return false;
      if (cx < area.x || cx > area.x + area.width - 200) return false;
      return !windows.some((w) => cx >= w.rect.x && cx <= w.rect.x + w.rect.width && cy >= w.rect.y && cy <= w.rect.y + w.rect.height);
    });
    if (!reachable.length) return false;
    const icon = reachable[Math.floor(Math.random() * reachable.length)];
    const { width } = this.size();
    const iconCx = icon.dx + icon.w / 2;
    const iconCy = icon.dy + icon.h * 0.4;
    const standX = iconCx + H * 0.2 - width / 2;
    const arrived = await this.walkTo(standX);
    if (!arrived || token !== this.busyToken || !this.win) return false;
    this.mode = 'busy';
    try {
      const [wx, wy] = this.win.getPosition();
      this.command({ act: 'reach', x: iconCx - wx, y: iconCy - wy });
      await this.waitFor('reach', 2000);
      if (token !== this.busyToken || !this.win) return false;

      const moved = this.readMovedIcons();
      if (!moved[icon.name]) {
        moved[icon.name] = { x: icon.x, y: icon.y, at: new Date().toISOString() };
        this.writeMovedIcons(moved);
      }
      const scale = this.screen.getPrimaryDisplay().scaleFactor || 1;
      const tugs = Math.round(rand(4, 7));
      let total = 0;
      for (let i = 0; i < tugs; i += 1) {
        if (token !== this.busyToken || !this.win) break;
        this.command({ act: 'tug' });
        const step = rand(26, 44);
        await this.slideTo(this.win.getPosition()[0] + step, 420);
        total += step;
        void this.moveIcon(icon.name, icon.x + total * scale, icon.y);
        await this.waitFor('tug', 1000);
      }
      this.command({ act: 'release' });
      await this.waitFor('stand', 1500);
      this.updateMenus();
      return true;
    } finally {
      if (this.mode === 'busy') this.mode = 'standing';
    }
  }

  /** Put every icon she moved back where it was. */
  async restoreIcons() {
    const moved = this.readMovedIcons();
    const names = Object.keys(moved);
    if (!names.length) {
      if (this.win) this.command({ act: 'perform', name: 'giggle' });
      return 0;
    }
    if (this.win) {
      if (this.mode === 'hidden' || this.mode === 'peeking') await this.peekIn({ quick: true });
      if (this.mode === 'sitting') await this.standUp(true);
      this.command({ act: 'perform', name: 'fixHair' });
    }
    const current = (await this.options.backend('GET', '/api/companion/icons'))?.items || [];
    let restored = 0;
    for (const name of names) {
      const target = moved[name];
      const now = current.find((item) => item.name === name);
      const from = now ? { x: now.x, y: now.y } : target;
      for (let i = 1; i <= 5; i += 1) {
        const t = i / 5;
        await this.moveIcon(name, from.x + (target.x - from.x) * t, from.y + (target.y - from.y) * t);
        await this.sleep(70);
      }
      restored += 1;
      delete moved[name];
    }
    this.writeMovedIcons(moved);
    this.updateMenus();
    if (this.win) this.later(900, () => this.command({ act: 'perform', name: 'happyFace' }));
    return restored;
  }

  // ---- the brain ------------------------------------------------------------------------------

  /** Called every second; decides what she does next when she's left alone. */
  think() {
    if (!this.win || this.hiddenForFullscreen || this.drag || this.motion) return;
    if (!['hidden', 'peeking', 'held', 'falling', 'jumping'].includes(this.mode)) {
      this.keepOnScreen();
    }
    if (!this.hanging && !this.lying && !['standing', 'sitting'].includes(this.mode)) return;

    const now = Date.now();
    if (now < this.nextThought) return;
    if (this.interactive || now - this.lastUserTouch < 6000) {
      this.nextThought = now + 3000;
      return;
    }

    const companion = this.settings?.companion || {};
    const area = this.area();
    const { width } = this.size();
    const decision = planner.pickNextThought({
      mode: this.mode,
      anchorKind: this.anchor.kind,
      anchorRect: this.anchor.rect,
      area,
      metrics: this.metrics,
      companionWidth: width,
      companionSettings: companion,
      windows: this.windowsInZOrder(),
      lying: this.lying,
      hanging: this.hanging,
      recentChoices: this.recentChoices,
      selfHwnd: this.selfHwnd(),
      randFn: Math.random,
    });

    this.nextThought = now + decision.delayMs;
    const choice = decision.choice;
    if (!choice) return;

    this.recentChoices.push(choice);
    if (this.recentChoices.length > 4) this.recentChoices.shift();

    const run = (work) => {
      void Promise.resolve()
        .then(work)
        .catch((error) => console.warn('[companion] behaviour failed:', error && error.message))
        .finally(() => {
          if (this.mode === 'busy') this.mode = 'standing';
        });
    };

    switch (choice) {
      case 'sit':
        run(() => this.sitDown());
        break;
      case 'stand':
        run(() => this.standUp());
        break;
      case 'walk':
        run(async () => {
          if (this.anchor.kind === 'window' && this.anchor.rect) {
            const r = this.anchor.rect;
            const minX = Math.max(area.x - this.sideMargin(), r.x + 30 - width / 2);
            const maxX = Math.min(area.x + area.width - width + this.sideMargin(), r.x + r.width - 30 - width / 2);
            const goal = planner.pickTaskbarWalkTarget({ currentX: this.pos().x, width, minX, maxX, randFn: Math.random });
            if (goal !== null) {
              await this.walkTo(goal);
              if (Math.random() < 0.45 && this.mode === 'standing') await this.sitDown();
            }
          } else {
            const moved = await this.walkTaskbar();
            if (moved && Math.random() < 0.3 && this.mode === 'standing') await this.sitDown();
          }
        });
        break;
      case 'visitWindow':
        run(async () => {
          const ok = await this.visitWindow();
          if (!ok && this.mode === 'standing') await this.walkTaskbar();
        });
        break;
      case 'hopDown':
        run(() => this.hopDownToGround());
        break;
      case 'icon':
        run(async () => {
          const played = await this.playWithIcon();
          if (!played) this.command({ act: 'perform', name: 'lookAround' });
        });
        break;
      case 'peek':
        run(() => this.hide({ pauseMs: rand(2200, 3400) }));
        break;
      default:
        this.command({ act: 'perform', name: choice });
        break;
    }
  }

  /** Commands from the backend / tray / context menu. */
  handleCommand(command, payload = {}) {
    switch (command) {
      case 'come_here':
        this.summon();
        break;
      case 'restore_icons':
        void this.restoreIcons();
        break;
      case 'sit':
        if (this.mode === 'standing') void this.sitDown(payload.style);
        break;
      case 'stand':
        void this.standUp(true);
        break;
      case 'stretch':
        this.command({ act: 'perform', name: 'stretchUp' });
        break;
      case 'wave':
        this.command({ act: 'perform', name: 'wave' });
        break;
      case 'hide':
        this.interrupt();
        void this.hide();
        break;
      case 'walk_taskbar':
        this.interrupt();
        void this.walkTaskbar();
        break;
      case 'sit_on_window':
        this.interrupt();
        void this.visitWindow(payload.hwnd || null, payload.style);
        break;
      case 'return_to_taskbar':
        this.interrupt();
        void this.hopDownToGround();
        break;
      case 'play_with_icons':
        if (this.mode === 'standing') void this.playWithIcon();
        break;
      default:
        break;
    }
  }

  // ---- menus ----------------------------------------------------------------------------------

  updateMenus() {
    this.options.onMenusChanged?.();
  }

  get hasMovedIcons() {
    return Object.keys(this.readMovedIcons()).length > 0;
  }

  buildMenuTemplate() {
    const sitting = this.mode === 'sitting' || this.lying || this.hanging;
    const isHiddenOrPeeking = this.mode === 'hidden' || this.mode === 'peeking';
    const styles = [
      ['perch', 'Knees together'],
      ['handsOnKnees', 'Hands on her knees'],
      ['ankles', 'Ankles crossed'],
      ['leanBack', 'Leaning back'],
      ['crossed', 'Legs crossed'],
    ];
    const companion = this.settings?.companion || {};
    const ledges = this.availableWindowLedges();
    const sitWindowItem = ledges.length > 0
      ? {
          label: 'Sit on app window',
          submenu: ledges.slice(0, 8).map((ledge) => ({
            label: truncateMenuLabel(ledge.title),
            click: () => {
              this.nextThought = Date.now() + 18000;
              this.handleCommand('sit_on_window', { hwnd: ledge.hwnd });
            },
          })),
        }
      : { label: 'Sit on app window (no open windows)', enabled: false };

    const performSubmenu = (this.mode === 'sitting'
      ? [['think', 'Think (chin on her hand)'], ['stretchUp', 'Stretch'], ['yawn', 'Yawn'], ['lookAround', 'Look around'], ['switch', 'Sit another way']]
      : [['stretchUp', 'Stretch'], ['yawn', 'Yawn'], ['handsBehind', 'Hands behind her back'], ['fixHair', 'Fix her hair'], ['giggle', 'Giggle']]
    ).map(([name, label]) => ({
      label,
      click: () => {
        this.nextThought = Date.now() + 15000;
        this.command({ act: 'perform', name });
      },
    }));

    const name = this.assistantName;
    return [
      sitting
        ? { label: 'Stand up', click: () => { this.nextThought = Date.now() + 12000; void this.standUp(true); } }
        : {
            label: 'Sit here',
            submenu: styles.map(([style, label]) => ({
              label,
              click: () => {
                this.nextThought = Date.now() + 15000;
                this.interrupt();
                this.mode = 'standing';
                void this.sitDown(style);
              },
            })),
          },
      { label: 'Walk along taskbar', click: () => { this.nextThought = Date.now() + 15000; this.handleCommand('walk_taskbar'); } },
      sitWindowItem,
      ...(this.anchor.kind === 'window'
        ? [{ label: 'Step down to taskbar', click: () => { this.nextThought = Date.now() + 12000; this.handleCommand('return_to_taskbar'); } }]
        : []),
      { type: 'separator' },
      { label: 'Do something', submenu: performSubmenu },
      { label: 'Wave', click: () => this.command({ act: 'perform', name: 'wave' }) },
      isHiddenOrPeeking
        ? { label: 'Peek back out', click: () => this.summon() }
        : { label: 'Hide and peek', enabled: true, click: () => { this.nextThought = Date.now() + 16000; this.handleCommand('hide'); } },
      { type: 'separator' },
      { label: 'Put the desktop icons back', enabled: this.hasMovedIcons, click: () => void this.restoreIcons() },
      { label: 'Play with a desktop icon', type: 'checkbox', checked: Boolean(companion.iconPlay), click: (item) => this.options.saveSettings({ companion: { iconPlay: item.checked } }) },
      { label: 'Walk around', type: 'checkbox', checked: companion.walkAround !== false, click: (item) => this.options.saveSettings({ companion: { walkAround: item.checked } }) },
      { label: 'Peek on her own', type: 'checkbox', checked: companion.hideAndPeek !== false, click: (item) => this.options.saveSettings({ companion: { hideAndPeek: item.checked } }) },
      { type: 'separator' },
      { label: `Open ${name}`, click: () => this.options.openMain() },
      { label: 'Character Studio…', click: () => this.options.openStudio() },
      { label: `Stop all ${name} tasks`, click: () => this.options.emergencyStop() },
      { type: 'separator' },
      { label: 'Hide companion', click: () => this.options.saveSettings({ companion: { enabled: false } }) },
    ];
  }

  showMenu() {
    if (!this.win) return;
    const menu = this.Menu.buildFromTemplate(this.buildMenuTemplate());
    menu.popup({ window: this.win });
  }
}

module.exports = { CompanionManager };
