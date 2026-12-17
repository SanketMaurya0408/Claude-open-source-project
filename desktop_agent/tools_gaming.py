"""
Gaming integrations for Unknown AI:
Scan installed games across Steam, Epic Games, and Windows Start Menu shortcuts,
and launch games cleanly on voice or text command.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

from .registry import ToolError, register


def _get_steam_path() -> Optional[Path]:
    """Find Steam root installation directory via registry or standard paths."""
    if sys.platform == "win32":
        try:
            import winreg

            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Valve\Steam") as key:
                val, _ = winreg.QueryValueEx(key, "SteamPath")
                if val and os.path.exists(val):
                    return Path(val)
        except Exception:
            pass

    for candidate in [
        r"C:\Program Files (x86)\Steam",
        r"C:\Program Files\Steam",
        r"D:\Steam",
        r"D:\SteamLibrary",
        r"E:\SteamLibrary",
    ]:
        p = Path(candidate)
        if p.exists():
            return p
    return None


def _parse_steam_library_folders(steam_root: Path) -> List[Path]:
    """Parse libraryfolders.vdf to find all Steam library paths across all drives."""
    libraries = [steam_root]
    vdf = steam_root / "steamapps" / "libraryfolders.vdf"
    if not vdf.exists():
        return libraries

    try:
        content = vdf.read_text(encoding="utf-8", errors="ignore")
        # Match lines like "path" "D:\\SteamLibrary"
        matches = re.findall(r'"path"\s+"([^"]+)"', content, re.IGNORECASE)
        for m in matches:
            cleaned = Path(m.replace("\\\\", "\\"))
            if cleaned.exists() and cleaned not in libraries:
                libraries.append(cleaned)
    except Exception:
        pass
    return libraries


def _scan_steam_games() -> List[Dict[str, Any]]:
    """Scan all installed Steam games from appmanifest_*.acf files."""
    games: List[Dict[str, Any]] = []
    root = _get_steam_path()
    if not root:
        return games

    libraries = _parse_steam_library_folders(root)
    for lib in libraries:
        steamapps = lib / "steamapps"
        if not steamapps.exists():
            continue
        for acf in steamapps.glob("appmanifest_*.acf"):
            try:
                text = acf.read_text(encoding="utf-8", errors="ignore")
                appid_m = re.search(r'"appid"\s+"(\d+)"', text, re.IGNORECASE)
                name_m = re.search(r'"name"\s+"([^"]+)"', text, re.IGNORECASE)
                install_m = re.search(r'"installdir"\s+"([^"]+)"', text, re.IGNORECASE)

                if appid_m and name_m:
                    appid = appid_m.group(1)
                    name = name_m.group(1).strip()
                    # Skip Steamworks Common Redistributables, proton, runtime tools
                    if any(skip in name.lower() for skip in [
                        "steamworks common", "steam linux runtime", "proton", "soundtrack"
                    ]):
                        continue

                    install_dir = ""
                    if install_m:
                        install_dir = str(steamapps / "common" / install_m.group(1))

                    games.append({
                        "name": name,
                        "id": appid,
                        "platform": "Steam",
                        "launch_cmd": f"steam://rungameid/{appid}",
                        "install_dir": install_dir,
                    })
            except Exception:
                continue
    return games


def _scan_epic_games() -> List[Dict[str, Any]]:
    """Scan installed Epic Games Launcher titles from manifest directory."""
    games: List[Dict[str, Any]] = []
    manifest_dir = Path(r"C:\ProgramData\Epic\EpicGamesLauncher\Data\Manifests")
    if not manifest_dir.exists():
        return games

    import json

    for item in manifest_dir.glob("*.item"):
        try:
            data = json.loads(item.read_text(encoding="utf-8", errors="ignore"))
            display_name = data.get("DisplayName")
            app_name = data.get("AppName")
            install_loc = data.get("InstallLocation", "")

            if display_name and app_name and re.fullmatch(r"[A-Za-z0-9._:-]{1,200}", str(app_name)):
                games.append({
                    "name": display_name,
                    "id": app_name,
                    "platform": "Epic Games",
                    "launch_cmd": f"com.epicgames.launcher://apps/{app_name}?action=launch&silent=true",
                    "install_dir": install_loc,
                })
        except Exception:
            continue
    return games


def _scan_start_menu_games() -> List[Dict[str, Any]]:
    """Scan Start Menu Programs for game shortcuts."""
    games: List[Dict[str, Any]] = []
    paths_to_check = [
        Path(os.environ.get("APPDATA", "")) / r"Microsoft\Windows\Start Menu\Programs",
        Path(os.environ.get("PROGRAMDATA", "")) / r"Microsoft\Windows\Start Menu\Programs",
    ]

    game_keywords = ["game", "games", "riot games", "ubisoft", "gog galaxy", "battle.net", "ea games"]

    for base in paths_to_check:
        if not base.exists():
            continue
        for lnk in base.rglob("*.lnk"):
            try:
                name = lnk.stem
                parent = lnk.parent.name.lower()
                if any(kw in parent for kw in game_keywords) or any(kw in name.lower() for kw in game_keywords):
                    games.append({
                        "name": name,
                        "id": name,
                        "platform": "Windows Shortcut",
                        "launch_cmd": str(lnk),
                        "install_dir": str(lnk.parent),
                    })
            except Exception:
                continue
    return games


def _all_games() -> List[Dict[str, Any]]:
    seen_names = set()
    all_g: List[Dict[str, Any]] = []
    for g in _scan_steam_games() + _scan_epic_games() + _scan_start_menu_games():
        norm = g["name"].lower().strip()
        if norm not in seen_names:
            seen_names.add(norm)
            all_g.append(g)
    return all_g


@register("listInstalledGames")
def list_installed_games(args: Dict[str, Any]) -> Dict[str, Any]:
    """Scan and list all detected installed PC games."""
    games = _all_games()
    summary = f"Detected {len(games)} installed game(s)."
    if games:
        titles = ", ".join(g["name"] for g in games[:15])
        if len(games) > 15:
            titles += f" and {len(games) - 15} more"
        summary += f" Games: {titles}."

    return {
        "result": summary,
        "count": len(games),
        "games": games,
    }


_BLOCKED_GAME_EXES = {"cmd", "powershell", "pwsh", "wscript", "cscript", "mshta", "rundll32", "regsvr32", "python", "bash", "sh"}


@register("launchGame")
def launch_game(args: Dict[str, Any]) -> Dict[str, Any]:
    """Launch a detected game by title or ID."""
    query = str(args.get("name") or args.get("title") or args.get("game") or "").strip().lower()
    game_id = str(args.get("game_id") or args.get("id") or "").strip()

    if any(ord(ch) < 32 for ch in query) or any(ord(ch) < 32 for ch in game_id):
        raise ToolError("Game name and ID cannot contain control characters.")
    if not query and not game_id:
        raise ToolError("Please specify a game name to launch.")

    games = _all_games()
    matched: Optional[Dict[str, Any]] = None

    if game_id:
        for g in games:
            if g.get("id") == game_id:
                matched = g
                break

    if not matched and query:
        # 1. Exact match
        for g in games:
            if g["name"].lower() == query:
                matched = g
                break

    if not matched and query:
        # 2. Substring match
        for g in games:
            if query in g["name"].lower():
                matched = g
                break

    if not matched:
        # Fallback: if user specified a Steam AppID directly
        if query.isdigit():
            launch_cmd = f"steam://rungameid/{query}"
            os.startfile(launch_cmd)
            return {
                "result": f"Launching Steam game ID {query}.",
                "platform": "Steam",
                "game_id": query,
            }
        known = ", ".join(g["name"] for g in games[:8])
        raise ToolError(f"Could not find game '{query}'. Detected installed games include: {known}")

    launch_cmd = str(matched["launch_cmd"] or "").strip()
    if any(ord(ch) < 32 for ch in launch_cmd) or launch_cmd.startswith("\\\\") or launch_cmd.startswith("//"):
        raise ToolError(f"Unsafe launch command blocked for '{matched['name']}'.")
    try:
        if launch_cmd.startswith("steam://") or launch_cmd.startswith("com.epicgames.launcher://"):
            if re.search(r"\s", launch_cmd):
                raise ToolError(f"Invalid game launcher URI for '{matched['name']}'.")
            os.startfile(launch_cmd)
        elif (launch_cmd.endswith(".lnk") or os.path.exists(launch_cmd)) and Path(launch_cmd).stem.lower() not in _BLOCKED_GAME_EXES:
            os.startfile(launch_cmd)
        else:
            import shlex
            import shutil

            parts = shlex.split(launch_cmd, posix=False)
            if not parts:
                raise ToolError(f"Empty launch command for '{matched['name']}'.")
            exe = parts[0].strip('"')
            if exe.startswith("\\\\") or exe.startswith("//") or Path(exe).stem.lower() in _BLOCKED_GAME_EXES:
                raise ToolError(f"Unsafe executable blocked for '{matched['name']}'.")
            resolved_exe = exe if Path(exe).is_file() else shutil.which(exe)
            if not resolved_exe or Path(resolved_exe).stem.lower() in _BLOCKED_GAME_EXES:
                raise ToolError(f"Could not resolve safe executable for '{matched['name']}'.")
            subprocess.Popen([resolved_exe, *[p.strip('"') for p in parts[1:]]], shell=False)

        return {
            "result": f"Launched '{matched['name']}' via {matched['platform']}.",
            "game": matched["name"],
            "platform": matched["platform"],
        }
    except ToolError:
        raise
    except Exception as err:
        raise ToolError(f"Failed to launch '{matched['name']}': {err}")
