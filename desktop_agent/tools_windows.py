"""
Window management: minimize / maximize / close the active window or switch apps.

Uses win32gui for the foreground window and pygetwindow for title-based lookups,
with graceful degradation if a backend isn't present.
"""

from __future__ import annotations

import platform
import subprocess
import time
from typing import Any, Dict, Optional

from .registry import ToolError, register

SW_MINIMIZE = 6
SW_MAXIMIZE = 3
SW_RESTORE = 9
SW_HIDE = 0


def _get_foreground_window():
    if platform.system() != "Windows":
        return None
    try:
        import win32gui

        hwnd = win32gui.GetForegroundWindow()
        if not hwnd:
            return None
        return hwnd
    except Exception:
        return None


def _window_title(hwnd) -> str:
    try:
        import win32gui

        return win32gui.GetWindowText(hwnd)
    except Exception:
        return ""


def _show_window(hwnd, cmd) -> None:
    try:
        import win32gui

        win32gui.ShowWindow(hwnd, cmd)
    except Exception as e:  # noqa: BLE001
        raise ToolError(f"Could not change window state: {e}")


def _close_window_hwnd(hwnd) -> None:
    try:
        import win32con
        import win32gui

        win32gui.PostMessage(hwnd, win32con.WM_CLOSE, 0, 0)
    except Exception as e:  # noqa: BLE001
        raise ToolError(f"Could not close window: {e}")


def _find_window_by_title(query: str):
    """Return the hwnd of the first window whose title or process contains query."""
    if platform.system() != "Windows":
        return None
    try:
        import re
        import win32gui
        import win32process
        import psutil

        raw_q = query.strip()
        if not raw_q:
            return None

        # Clean common generic suffixes appended by LLM planners:
        # e.g. "Microsoft Edge window" -> "Microsoft Edge"
        # e.g. "VLC media player window" -> "VLC media player"
        clean_q = re.sub(r"\s+(?:window|application|app|browser|screen|tab)$", "", raw_q, flags=re.IGNORECASE).strip()
        tokens = [t.lower() for t in clean_q.split() if len(t) > 2]

        is_browser_query = any(b in clean_q.lower() for b in ["edge", "chrome", "browser", "firefox", "brave", "opera", "youtube"])
        browser_exes = {"msedge.exe", "chrome.exe", "firefox.exe", "brave.exe", "opera.exe", "vivaldi.exe"}

        windows: list[dict] = []

        def cb(hwnd, _):
            if win32gui.IsWindowVisible(hwnd):
                title = win32gui.GetWindowText(hwnd).strip()
                if title:
                    proc_name = ""
                    try:
                        _, pid = win32process.GetWindowThreadProcessId(hwnd)
                        if pid > 0:
                            proc_name = psutil.Process(pid).name().lower()
                    except Exception:
                        pass
                    windows.append({"hwnd": hwnd, "title": title, "proc": proc_name})
            return True

        win32gui.EnumWindows(cb, None)

        # 1. Exact or substring match in window title
        for w in windows:
            t_low = w["title"].lower()
            if raw_q.lower() in t_low or (clean_q and clean_q.lower() in t_low):
                return w["hwnd"]

        # 2. Process name match (e.g. clean_q "Microsoft Edge" matches "msedge.exe", "VLC" matches "vlc.exe")
        for w in windows:
            p_low = w["proc"].lower()
            if (clean_q and clean_q.lower() in p_low) or (p_low and any(tok in p_low for tok in tokens)):
                return w["hwnd"]

        # 3. Token match: if any significant token is in the title
        if tokens:
            for w in windows:
                t_low = w["title"].lower()
                if any(tok in t_low for tok in tokens):
                    return w["hwnd"]

        # 4. If looking for a browser and no exact match, return the first visible browser window
        if is_browser_query:
            for w in windows:
                if w["proc"] in browser_exes:
                    return w["hwnd"]

        return None
    except Exception:
        return None


def _focus(hwnd) -> None:
    """Bring a window to the foreground and verify it.

    Windows only lets the foreground process hand focus to another window.
    Unknown AI's helper is a background process, so a lone SetForegroundWindow is
    often ignored (the taskbar just flashes). A synthetic ALT tap marks this
    process as having received input, which is the documented condition for
    SetForegroundWindow to be honoured; we then verify the result.
    """
    import ctypes

    import win32gui

    if win32gui.IsIconic(hwnd):
        _show_window(hwnd, SW_RESTORE)
        time.sleep(0.12)
    for attempt in range(3):
        try:
            win32gui.SetForegroundWindow(hwnd)
        except Exception:
            pass
        time.sleep(0.06)
        if int(win32gui.GetForegroundWindow()) == int(hwnd):
            return
        VK_MENU, KEYEVENTF_KEYUP = 0x12, 0x0002
        ctypes.windll.user32.keybd_event(VK_MENU, 0, 0, 0)
        ctypes.windll.user32.keybd_event(VK_MENU, 0, KEYEVENTF_KEYUP, 0)
        time.sleep(0.05)
        try:
            win32gui.BringWindowToTop(hwnd)
        except Exception:
            pass
    try:
        win32gui.SetForegroundWindow(hwnd)
    except Exception:
        pass
    time.sleep(0.08)
    if int(win32gui.GetForegroundWindow()) != int(hwnd):
        raise ToolError("Could not focus window: Windows refused to switch the foreground window.")


def _resolve_target(args: Dict[str, Any]):
    """Pick the hwnd to operate on: explicit title, or the foreground window."""
    title: Optional[str] = args.get("title") or args.get("application")
    if title:
        hwnd = _find_window_by_title(str(title))
        if not hwnd:
            raise ToolError(f"No visible window with title containing '{title}'.")
        return hwnd, str(title)
    hwnd = _get_foreground_window()
    if not hwnd:
        raise ToolError("No active window found.")
    return hwnd, _window_title(hwnd)


@register("minimizeWindow")
def minimize_window(args: Dict[str, Any]) -> Dict[str, Any]:
    hwnd, title = _resolve_target(args)
    _show_window(hwnd, SW_MINIMIZE)
    return {"result": f"Minimized window: {title or 'active window'}."}


@register("maximizeWindow")
def maximize_window(args: Dict[str, Any]) -> Dict[str, Any]:
    hwnd, title = _resolve_target(args)
    _show_window(hwnd, SW_MAXIMIZE)
    return {"result": f"Maximized window: {title or 'active window'}."}


@register("closeWindow")
def close_window(args: Dict[str, Any]) -> Dict[str, Any]:
    hwnd, title = _resolve_target(args)
    _close_window_hwnd(hwnd)
    return {"result": f"Closed window: {title or 'active window'}."}


@register("switchApplication")
def switch_application(args: Dict[str, Any]) -> Dict[str, Any]:
    """Focus a window by title, or cycle windows (Alt+Tab) if no title given."""
    title = args.get("title") or args.get("application")
    if title:
        hwnd = _find_window_by_title(str(title))
        if not hwnd:
            raise ToolError(f"No visible window matching '{title}'.")
        _show_window(hwnd, SW_RESTORE)
        _focus(hwnd)
        return {"result": f"Switched to: {str(title)}."}

    # No specific title -> Alt+Tab cycle.
    try:
        import pyautogui

        pyautogui.hotkey("alt", "tab")
        return {"result": "Cycled to the next window."}
    except Exception:
        # Fallback: cycle by enumerating windows and focusing the next one.
        if platform.system() == "Windows":
            try:
                import win32gui

                order = []

                def cb(hwnd, _):
                    if win32gui.IsWindowVisible(hwnd) and win32gui.GetWindowText(hwnd):
                        order.append(hwnd)
                    return True

                win32gui.EnumWindows(cb, None)
                fg = win32gui.GetForegroundWindow()
                if order:
                    idx = order.index(fg) if fg in order else -1
                    nxt = order[(idx + 1) % len(order)]
                    _focus(nxt)
                    return {"result": f"Switched to: {win32gui.GetWindowText(nxt)}."}
            except Exception:
                pass
        raise ToolError("Could not switch applications.")


__all__ = [
    "minimize_window",
    "maximize_window",
    "close_window",
    "switch_application",
]
