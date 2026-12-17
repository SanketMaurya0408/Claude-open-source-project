/**
 * Desktop companion behavior, Win32 fullscreen classification, window sitting,
 * taskbar walking, Hide & Peek recovery, and context menu tests.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { classifyFullscreen } from "../native/win32";

const require = createRequire(import.meta.url);
const planner = require("../electron/companionPlanner.cjs");
const { CompanionManager } = require("../electron/companion.cjs");

interface MockWindowRect {
  hwnd: number;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  pid?: number;
}

function createCompanionHarness({ windows = [], autoRespond = true }: { windows?: MockWindowRect[]; autoRespond?: boolean } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-ai-companion-test-"));
  const sentToRenderer: Array<{ channel: string; payload: any }> = [];
  const sentToBackend: any[] = [];
  const savedPatches: any[] = [];
  const ipcListeners = new Map<string, Array<(event: any, ...args: any[]) => void>>();
  let nextHwnd = 9001;

  class MockBrowserWindow {
    _bounds: { x: number; y: number; width: number; height: number };
    _visible = true;
    _opacity = 1;
    _destroyed = false;
    _hwnd = nextHwnd++;
    _ignoreMouse = false;
    _listeners = new Map<string, Array<(...args: any[]) => void>>();
    webContents: {
      setWindowOpenHandler: () => void;
      on: (ev: string, fn: (...args: any[]) => void) => void;
      reload: () => void;
      send: (channel: string, payload: any) => void;
    };

    constructor(opts: { x: number; y: number; width: number; height: number }) {
      this._bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
      this.webContents = {
        setWindowOpenHandler: () => undefined,
        on: (ev: string, fn: (...args: any[]) => void) => {
          const list = this._listeners.get(ev) || [];
          list.push(fn);
          this._listeners.set(ev, list);
        },
        reload: () => undefined,
        send: (channel: string, payload: any) => {
          sentToRenderer.push({ channel, payload });
          if (autoRespond && channel === "companion:command") {
            const act = payload?.act;
            setTimeout(() => {
              if (this._destroyed) return;
              if (act === "walk") {
                this.trigger("companion:metrics", { walkSpeed: 900, heightPx: 350, halfWidthPx: 45, floorY: 384 });
              } else if (act === "peek") {
                if (payload?.phase === "out") {
                  this.trigger("companion:done", "stand");
                } else {
                  this.trigger("companion:metrics", { handX: 110, handY: 80, headX: 130, floorY: 384 });
                  this.trigger("companion:done", "peek");
                }
              } else if (act === "sit" || act === "stand" || act === "lie" || act === "hang" || act === "reach" || act === "tug") {
                this.trigger("companion:done", act);
              }
            }, 5);
          }
        },
      };
    }
    trigger(channel: string, ...args: any[]) {
      for (const fn of ipcListeners.get(channel) || []) {
        fn({ sender: this.webContents }, ...args);
      }
    }
    loadURL() {}
    on(ev: string, fn: (...args: any[]) => void) {
      const list = this._listeners.get(ev) || [];
      list.push(fn);
      this._listeners.set(ev, list);
    }
    isDestroyed() { return this._destroyed; }
    destroy() { this._destroyed = true; }
    isVisible() { return this._visible && !this._destroyed; }
    hide() { this._visible = false; }
    show() { this._visible = true; }
    showInactive() { this._visible = true; }
    setOpacity(v: number) { this._opacity = v; }
    getOpacity() { return this._opacity; }
    setAlwaysOnTop() {}
    setIgnoreMouseEvents(v: boolean) { this._ignoreMouse = v; }
    getPosition() { return [this._bounds.x, this._bounds.y]; }
    setPosition(x: number, y: number) { this._bounds.x = x; this._bounds.y = y; }
    getSize() { return [this._bounds.width, this._bounds.height]; }
    getBounds() { return { ...this._bounds }; }
    setBounds(b: Partial<{ x: number; y: number; width: number; height: number }>) { this._bounds = { ...this._bounds, ...b }; }
    getNativeWindowHandle() {
      const buf = Buffer.alloc(8);
      buf.writeBigUInt64LE(BigInt(this._hwnd), 0);
      return buf;
    }
  }

  const display = {
    bounds: { x: 0, y: 0, width: 1536, height: 864 },
    workArea: { x: 0, y: 0, width: 1536, height: 816 },
    scaleFactor: 1,
  };

  const mockElectron = {
    BrowserWindow: MockBrowserWindow,
    screen: {
      getPrimaryDisplay: () => display,
      getAllDisplays: () => [display],
      getDisplayNearestPoint: () => display,
      getCursorScreenPoint: () => ({ x: 500, y: 500 }),
      screenToDipRect: (_w: any, r: any) => ({ ...r }),
      screenToDipPoint: (p: any) => ({ ...p }),
      dipToScreenPoint: (p: any) => ({ ...p }),
    },
    Menu: {
      buildFromTemplate: (tpl: any[]) => ({
        template: tpl,
        popup: () => undefined,
      }),
    },
    ipcMain: {
      on: (channel: string, fn: (event: any, ...args: any[]) => void) => {
        const list = ipcListeners.get(channel) || [];
        list.push(fn);
        ipcListeners.set(channel, list);
      },
    },
  };

  let dynamicWindows: MockWindowRect[] = windows;
  const mockWin32 = {
    available: () => true,
    listWindows: () => dynamicWindows.map((w) => ({
      hwnd: w.hwnd,
      pid: w.pid ?? 5555,
      title: w.title,
      rect: { left: w.x, top: w.y, right: w.x + w.width, bottom: w.y + w.height },
    })),
    windowRect: (hwnd: number) => {
      const found = dynamicWindows.find((w) => w.hwnd === hwnd);
      return found ? { left: found.x, top: found.y, right: found.x + found.width, bottom: found.y + found.height } : null;
    },
    hwndOf: (win: MockBrowserWindow) => Number(win.getNativeWindowHandle().readBigUInt64LE(0)),
  };

  const manager = new CompanionManager({
    origin: "http://127.0.0.1:47130",
    preload: "preload.cjs",
    dataDir,
    sendToBackend: (m: any) => sentToBackend.push(m),
    backend: async () => ({ items: [] }),
    saveSettings: (patch: any) => savedPatches.push(patch),
    openMain: () => undefined,
    openStudio: () => undefined,
    emergencyStop: () => undefined,
    ownPids: () => [process.pid],
    electron: mockElectron,
    win32: mockWin32,
  });

  manager.applySettings({
    identity: { assistantName: "Edith" },
    graphics: { quality: "high", autoStep: 0 },
    companion: {
      enabled: true,
      scale: 0.7,
      interactionLevel: "playful",
      fullscreenBehavior: "game_aware",
      walkAround: true,
      hideAndPeek: true,
      iconPlay: true,
    },
  });
  manager.interrupt();
  for (const t of manager.timers) clearTimeout(t);
  manager.timers.clear();
  manager.metrics = { walkSpeed: 900, heightPx: 350, halfWidthPx: 45, floorY: 384 };
  manager.contactY = 384;
  manager.anchor = { kind: "ground", hwnd: 0, rect: null };
  manager.mode = "standing";
  manager.place(400, 816 - 384);

  return {
    manager,
    sentToRenderer,
    sentToBackend,
    savedPatches,
    setWindows: (next: MockWindowRect[]) => { dynamicWindows = next; },
    cleanup: () => {
      manager.destroy();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test("classifyFullscreen distinguishes D3D games / F11 video from normal maximized productivity apps on auto-hide taskbar", () => {
  const monitor = { left: 0, top: 0, right: 1536, bottom: 864 };
  const normalMaximized = classifyFullscreen({
    windowRect: { left: -8, top: -8, right: 1544, bottom: 872 },
    monitorRect: monitor,
    workRect: monitor,
    maximized: true,
    hasCaption: true,
    processName: "chrome.exe",
    quns: 5,
  });
  assert.equal(normalMaximized.fullscreen, false);
  assert.equal(normalMaximized.gameOrMedia, false);

  const customTitlebarMaximized = classifyFullscreen({
    windowRect: { left: 0, top: 0, right: 1536, bottom: 864 },
    monitorRect: monitor,
    workRect: monitor,
    maximized: true,
    hasCaption: false,
    processName: "Code.exe",
    quns: 5,
  });
  assert.equal(customTitlebarMaximized.fullscreen, false);

  const d3dGame = classifyFullscreen({
    windowRect: monitor,
    monitorRect: monitor,
    workRect: { left: 0, top: 0, right: 1536, bottom: 816 },
    maximized: false,
    hasCaption: false,
    processName: "Valorant.exe",
    quns: 3,
  });
  assert.equal(d3dGame.fullscreen, true);
  assert.equal(d3dGame.gameOrMedia, true);

  const f11Video = classifyFullscreen({
    windowRect: monitor,
    monitorRect: monitor,
    workRect: { left: 0, top: 0, right: 1536, bottom: 816 },
    maximized: false,
    hasCaption: false,
    processName: "chrome.exe",
    quns: 2,
  });
  assert.equal(f11Video.fullscreen, true);
  assert.equal(f11Video.gameOrMedia, true);
});

test("planner handles shouldHideForFullscreen, taskbar walk targets, unoccluded window ledges, and balanced autonomous choices", () => {
  assert.equal(planner.shouldHideForFullscreen("game_aware", { fullscreen: true, gameOrMedia: false }), false);
  assert.equal(planner.shouldHideForFullscreen("game_aware", { fullscreen: true, gameOrMedia: true }), true);
  assert.equal(planner.shouldHideForFullscreen("hide", { fullscreen: true, gameOrMedia: false }), true);
  assert.equal(planner.shouldHideForFullscreen("always", { fullscreen: true, gameOrMedia: true }), false);

  const target = planner.pickTaskbarWalkTarget({ currentX: 5, width: 210, minX: 0, maxX: 1326, randFn: () => 0.1 });
  assert.ok(target !== null && target >= 150, `Expected substantial step from corner, got ${target}`);

  const area = { x: 0, y: 0, width: 1536, height: 816 };
  const ledges = planner.findAvailableLedges({
    windows: [
      { hwnd: 101, title: "Top", rect: { x: 100, y: 120, width: 420, height: 350 } },
      { hwnd: 102, title: "Under & Wider", rect: { x: 200, y: 300, width: 900, height: 400 } },
    ],
    area,
    heightPx: 350,
    companionWidth: 210,
    selfHwnd: 999,
  });
  const lower = ledges.find((l: any) => l.hwnd === 102);
  assert.ok(lower, "Partially uncovered lower window should remain reachable on its exposed side");
  assert.ok(lower.bestSpan.left >= 520, `Exposed span should clear upper window (got ${lower.bestSpan.left})`);

  for (let i = 0; i < 25; i += 1) {
    const res = planner.pickNextThought({
      mode: "standing",
      anchorKind: "ground",
      area,
      metrics: { heightPx: 350 },
      companionWidth: 210,
      companionSettings: { interactionLevel: "playful", walkAround: true, hideAndPeek: false },
      windows: [{ hwnd: 101, title: "Chrome", rect: { x: 200, y: 260, width: 800, height: 480 } }],
      randFn: () => i / 25,
    });
    assert.notEqual(res.choice, "hide");
    assert.notEqual(res.choice, "peek");
  }
});

test("CompanionManager visits an open app window, sits on it, hops down cleanly, and recovers safely if peekIn is interrupted", async () => {
  const h = createCompanionHarness({
    windows: [
      { hwnd: 5001, title: "Visual Studio & Code", x: 300, y: 260, width: 760, height: 460 },
    ],
  });
  try {
    h.manager.onForeground({ fullscreen: false, gameOrMedia: false, process: "chrome" });
    assert.equal(h.manager.hiddenForFullscreen, false);
    assert.equal(h.manager.win.isVisible(), true);

    h.manager.onForeground({ fullscreen: true, gameOrMedia: true, process: "Valorant" });
    assert.equal(h.manager.hiddenForFullscreen, true);
    assert.equal(h.manager.win.isVisible(), false);
    h.manager.onForeground({ fullscreen: false, gameOrMedia: false, process: "explorer" });
    assert.equal(h.manager.hiddenForFullscreen, false);
    assert.equal(h.manager.win.isVisible(), true);

    h.manager.mode = "sitting";
    const menu: any[] = h.manager.buildMenuTemplate();
    const hideMenu = menu.find((m: any) => m.label === "Hide and peek");
    assert.equal(hideMenu?.enabled, true, "Hide and peek must remain enabled while sitting");
    const sitWinMenu = menu.find((m: any) => m.label === "Sit on app window");
    assert.ok(Array.isArray(sitWinMenu?.submenu) && sitWinMenu.submenu.length === 1);
    assert.equal(sitWinMenu.submenu[0].label, "Visual Studio && Code");
    assert.ok(menu.some((m: any) => m.label === "Open Edith"), "Menu should reflect active assistant name");

    h.manager.mode = "standing";
    const visited = await h.manager.visitWindow(5001, "perch");
    assert.equal(visited, true);
    assert.equal(h.manager.anchor.kind, "window");
    assert.equal(h.manager.anchor.hwnd, 5001);
    assert.equal(h.manager.mode, "sitting");

    const hid = await h.manager.hide({ pauseMs: 100 });
    assert.equal(hid, true);
    assert.equal(h.manager.mode, "hidden");

    h.manager.mode = "peeking";
    h.manager.hiddenSide = "left";
    h.manager.place(-260, 432);
    h.manager.summon();
    assert.equal(h.manager.mode, "standing");
    const [recoveredX] = h.manager.win.getPosition();
    assert.ok(recoveredX >= -h.manager.sideMargin(), `Companion must be pulled onscreen after peek interruption (x=${recoveredX})`);

    h.setWindows([]);
    const aborted = await h.manager.visitWindow(5001);
    assert.equal(aborted, false);
    assert.equal(h.manager.anchor.kind, "ground");
  } finally {
    h.cleanup();
  }
});

test("CompanionManager walkTaskbar steps off window cleanly, drag-drop catches high ledges, and auto-peek finishes onstage", async () => {
  const h = createCompanionHarness({
    windows: [
      { hwnd: 6001, title: "Chrome", x: 250, y: 85, width: 900, height: 600 },
    ],
  });
  try {
    h.manager.beginDrag();
    h.manager.place(500, 85 - 384 + 90);
    h.manager.samples = [{ t: Date.now() - 30, x: 500, y: -209 }, { t: Date.now(), x: 500, y: -209 }];
    const detected = h.manager.ledgeUnderSeat();
    assert.ok(detected && detected.hwnd === 6001, "High window top=85 should be detected as a valid ledge");
    h.manager.endDrag();
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(h.manager.anchor.kind, "window");
    assert.equal(h.manager.anchor.hwnd, 6001);

    const [xBefore] = h.manager.win.getPosition();
    const walked = await h.manager.walkTaskbar();
    assert.equal(walked, true);
    assert.equal(h.manager.anchor.kind, "ground");
    assert.equal(h.manager.mode, "standing");
    const [xAfter] = h.manager.win.getPosition();
    assert.ok(Math.abs(xAfter - xBefore) >= 30, `Expected visible walk along taskbar (before=${xBefore}, after=${xAfter})`);

    const hid = await h.manager.hide({ pauseMs: 60 });
    assert.equal(hid, true);
    const deadline = Date.now() + 7000;
    while (Date.now() < deadline && h.manager.mode !== "standing") {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(h.manager.mode, "standing");
    assert.equal(h.manager.hiddenSide, null);
    const [finalX] = h.manager.win.getPosition();
    assert.ok(finalX >= -h.manager.sideMargin() && finalX <= 1536, `Expected returned onscreen x=${finalX}`);
  } finally {
    h.cleanup();
  }
});