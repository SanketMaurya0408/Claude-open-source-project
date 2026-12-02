"""
Website control: open named sites or arbitrary URLs in the default browser.

Uses the OS default-browser handler so the user's real Chrome/Edge/Firefox
opens at the requested destination.
"""

from __future__ import annotations

import re
import webbrowser
import platform
import time
from typing import Any, Dict
from urllib.parse import quote, urlparse

from .registry import ToolError, register

# Named shortcuts the model can request by friendly name.
SITE_URLS: Dict[str, str] = {
    "youtube": "https://www.youtube.com",
    "gmail": "https://mail.google.com",
    "chatgpt": "https://chatgpt.com",
    "openai": "https://chat.openai.com",
    "google": "https://www.google.com",
    "github": "https://github.com",
    "wikipedia": "https://www.wikipedia.org",
    "reddit": "https://www.reddit.com",
    "twitter": "https://twitter.com",
    "x": "https://x.com",
    "instagram": "https://www.instagram.com",
    "facebook": "https://www.facebook.com",
    "linkedin": "https://www.linkedin.com",
    "maps": "https://maps.google.com",
    "translate": "https://translate.google.com",
    "drive": "https://drive.google.com",
    "calendar": "https://calendar.google.com",
    "amazon": "https://www.amazon.com",
    "netflix": "https://www.netflix.com",
    "spotify": "https://open.spotify.com",
    "stack overflow": "https://stackoverflow.com",
    "stackoverflow": "https://stackoverflow.com",
    "huggingface": "https://huggingface.co",
}

_LAST_BROWSER_OPEN_AT = 0.0


def _normalize_url(raw: str) -> str:
    url = raw.strip()
    if not url:
        raise ToolError("Empty URL.")
    if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:(?!//|\d)", url):
        raise ToolError("Only http and https URLs are allowed.")
    if "://" not in url:
        # Treat bare "youtube.com" or "localhost:3000" as https://...
        url = "https://" + url
    parsed = urlparse(url)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        raise ToolError(f"Unsupported URL scheme '{parsed.scheme or 'unknown'}': only http and https are allowed.")
    if parsed.username or parsed.password:
        raise ToolError("URLs containing embedded credentials are not allowed.")
    return url


def _navigate_active_browser(url: str, wait_seconds: float = 0.0) -> bool:
    """Reuse the current real-browser tab, like a human using the address bar."""
    if platform.system() != "Windows":
        return False
    try:
        import psutil
        import pyautogui
        import pyperclip
        import win32gui
        import win32process

        browsers = {"chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "opera.exe", "vivaldi.exe"}
        deadline = time.monotonic() + max(0.0, min(1.5, wait_seconds))
        while True:
            hwnd = win32gui.GetForegroundWindow()
            if hwnd:
                _, pid = win32process.GetWindowThreadProcessId(hwnd)
                process = psutil.Process(pid).name().casefold()
                if process in browsers:
                    break
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.08)
        pyautogui.FAILSAFE = True
        previous_clipboard = pyperclip.paste()
        pyautogui.hotkey("ctrl", "l")
        pyperclip.copy(url)
        pyautogui.hotkey("ctrl", "v")
        pyautogui.press("enter")
        time.sleep(0.05)
        pyperclip.copy(previous_clipboard)
        return True
    except Exception:
        return False


def open_url(url: str, *, reuse_current_tab: bool = True) -> str:
    """Open one destination, reusing an active browser tab when possible."""
    global _LAST_BROWSER_OPEN_AT
    url = _normalize_url(url)
    follow_up = (time.monotonic() - _LAST_BROWSER_OPEN_AT) <= 6.0
    if reuse_current_tab and _navigate_active_browser(url, wait_seconds=1.0 if follow_up else 0.0):
        _LAST_BROWSER_OPEN_AT = time.monotonic()
        return url
    # Exactly one ShellExecute request. A follow-up search will reuse this tab
    # through _navigate_active_browser instead of producing a second blank tab.
    ok = webbrowser.open(url, new=2)
    if not ok:
        raise ToolError(f"Failed to open default browser for {url}.")
    _LAST_BROWSER_OPEN_AT = time.monotonic()
    time.sleep(0.15)
    return url


@register("openWebsite")
def open_website(args: Dict[str, Any]) -> Dict[str, Any]:
    name = args.get("name")
    url = args.get("url")
    if name and not url:
        key = str(name).strip().lower()
        if key in SITE_URLS:
            url = SITE_URLS[key]
        else:
            # Treat the name itself as a domain if it looks like one.
            url = str(name)
    if not url and not name:
        raise ToolError("Provide 'name' (e.g. 'youtube') or 'url'.")
    resolved = open_url(url or str(name))
    return {"result": f"Opened {resolved} in the default browser."}


def _fetch_top_youtube_video_id(query: str) -> Optional[str]:
    """Extract top YouTube video ID using search query."""
    try:
        import urllib.request
        from .tools_download import _SafeRedirectHandler, assert_safe_public_http_url

        clean_query = re.sub(r"^(?:play|baja|sunao)\s+", "", query, flags=re.IGNORECASE).strip()
        search_url = f"https://www.youtube.com/results?search_query={quote(clean_query)}&hl=en&sp=EgIQAQ%253D%253D"
        assert_safe_public_http_url(search_url)
        req = urllib.request.Request(
            search_url,
            headers={
                "User-Agent": (
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                    "AppleWebKit/537.36 (KHTML, like Gecko) "
                    "Chrome/124.0.0.0 Safari/537.36"
                )
            },
        )
        opener = urllib.request.build_opener(_SafeRedirectHandler())
        with opener.open(req, timeout=4.0) as resp:
            html = resp.read(1_048_576).decode("utf-8", errors="ignore")

        # 1. Check for videoId in json
        m = re.search(r'"videoId":"([a-zA-Z0-9_-]{11})"', html)
        if m:
            return m.group(1)

        # 2. Check for watch?v=
        m2 = re.search(r'/watch\?v=([a-zA-Z0-9_-]{11})', html)
        if m2:
            return m2.group(1)
    except Exception:
        pass
    return None


@register("playYouTube")
def play_youtube(args: Dict[str, Any]) -> Dict[str, Any]:
    """Search YouTube and directly PLAY the top matching video in the browser with autoplay."""
    raw_query = str(args.get("query") or args.get("q") or "").strip()
    if not raw_query:
        raise ToolError("Parameter 'query' is required to play on YouTube.")

    video_id = _fetch_top_youtube_video_id(raw_query)
    if video_id:
        direct_url = f"https://www.youtube.com/watch?v={video_id}&autoplay=1"
        resolved = open_url(direct_url)
        return {
            "result": f"Now playing '{raw_query}' on YouTube directly (Video ID: {video_id}).",
            "url": resolved,
            "video_id": video_id,
            "status": "playing",
        }
    else:
        # Fallback to search results page
        fallback_url = _build_search_url("youtube", raw_query)
        resolved = open_url(fallback_url)
        return {
            "result": f"Opened YouTube search for '{raw_query}'.",
            "url": resolved,
            "status": "searching",
        }


# Expose for sibling modules (tools_search).
def _build_search_url(engine: str, query: str) -> str:
    q = quote(query)
    base = {
        "google": f"https://www.google.com/search?q={q}",
        "youtube": f"https://www.youtube.com/results?search_query={q}",
        "github": f"https://github.com/search?q={q}&type=repositories",
        "chatgpt": f"https://www.google.com/search?q={q}",  # no search API
        "duckduckgo": f"https://duckduckgo.com/?q={q}",
        "bing": f"https://www.bing.com/search?q={q}",
        "amazon": f"https://www.amazon.com/s?k={q}",
        "wikipedia": f"https://en.wikipedia.org/w/index.php?search={q}",
    }
    if engine not in base:
        raise ToolError(
            f"Unsupported search engine '{engine}'. Choose from "
            f"{', '.join(sorted(base))}."
        )
    return base[engine]


__all__ = ["open_website", "open_url", "SITE_URLS", "_build_search_url"]
