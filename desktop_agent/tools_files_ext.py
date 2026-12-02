"""File-system perception and safe file actions for the autonomous agent.

knownFolder   resolve Pictures/Downloads/… through SHGetKnownFolderPath, so a
              OneDrive-redirected Pictures folder is found where it really is.
recentFiles   newest files of a kind (image, video, document, …) under the
              user's folders, bounded by depth, count and time.
statPath      existence/size/mtime/kind of one path (download verification).
copyFile      copy without overwriting unless explicitly asked.
openPath      open a file/folder with its default app. Executables, scripts
              and installers are refused unless the backend passes
              `allow_executable` after an explicit user confirmation.
"""

from __future__ import annotations

import ctypes
import math
import os
import platform
import shutil
import time
import uuid
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional

from .registry import ToolError, register
from .tools_files import SAFE_ROOTS, _ensure_safe, _reject_unsafe_path_syntax, _resolve_file

KNOWN_FOLDER_IDS = {
    "desktop": "{B4BFCC3A-DB2C-424C-B029-7FE99A87C641}",
    "documents": "{FDD39AD0-238F-46AF-ADB4-6C85480369C7}",
    "downloads": "{374DE290-123F-4565-9164-39C4925E467B}",
    "pictures": "{33E28130-4E1E-4676-835A-98395C3BC3BB}",
    "music": "{4BD8D571-6D19-48D3-BE97-422220080E43}",
    "videos": "{18989B1D-99B5-455B-841C-AB7C74E4DDFC}",
    "screenshots": "{B7BEDE81-DF94-4682-A7D8-57A52620B86F}",
    "camera_roll": "{AB5FB87B-7CE2-4F83-915D-550846C9537B}",
}
ALIASES = {"photos": "pictures", "images": "pictures", "download": "downloads", "docs": "documents", "video": "videos"}

KINDS = {
    "image": {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".heic", ".tif", ".tiff", ".svg"},
    "video": {".mp4", ".mkv", ".mov", ".avi", ".webm", ".wmv", ".m4v"},
    "audio": {".mp3", ".wav", ".m4a", ".flac", ".aac", ".ogg", ".opus"},
    "document": {".pdf", ".doc", ".docx", ".txt", ".md", ".rtf", ".odt", ".ppt", ".pptx", ".xls", ".xlsx", ".csv"},
    "archive": {".zip", ".rar", ".7z", ".tar", ".gz", ".tgz"},
    "executable": {
        ".exe", ".msi", ".msix", ".appx", ".bat", ".cmd", ".ps1", ".ps2", ".psm1", ".psd1",
        ".vbs", ".vbe", ".js", ".jse", ".ws", ".wsf", ".wsh", ".scr", ".com", ".jar", ".reg",
        ".lnk", ".url", ".pif", ".scf", ".msc", ".hta", ".cpl", ".msp", ".py", ".pyw", ".rb",
        ".sh", ".vb", ".library-ms", ".searchconnector-ms",
    },
    "design": {".psd", ".blend", ".fbx", ".obj", ".pmx", ".ai", ".xcf", ".kra"},
}
MEDIA_EXTS = KINDS["video"] | KINDS["audio"] | {".flv"}
_BLOCKED_APP_LAUNCHERS = {
    "cmd", "powershell", "pwsh", "wscript", "cscript", "mshta", "rundll32", "regsvr32",
    "bash", "sh", "zsh", "wsl", "python", "pythonw", "python3", "node", "conhost",
    "bitsadmin", "certutil", "msiexec", "forfiles", "pcalua", "control", "explorer",
}
PARTIAL_SUFFIXES = {".crdownload", ".part", ".partial", ".tmp", ".download"}


def _finite_float(value: Any, name: str, *, default: Optional[float] = None, minimum: Optional[float] = None) -> float:
    if value is None and default is not None:
        return default
    if isinstance(value, bool):
        raise ToolError(f"Parameter '{name}' must be a finite number.")
    try:
        parsed = float(value)
    except (TypeError, ValueError) as e:
        raise ToolError(f"Parameter '{name}' must be a finite number.") from e
    if not math.isfinite(parsed):
        raise ToolError(f"Parameter '{name}' must be a finite number.")
    if minimum is not None and parsed < minimum:
        raise ToolError(f"Parameter '{name}' must be >= {minimum}.")
    return parsed


def _bounded_int(value: Any, name: str, *, default: int, minimum: int, maximum: int) -> int:
    if value is None:
        return default
    parsed = _finite_float(value, name)
    return max(minimum, min(maximum, int(parsed)))


def _validate_app_launcher(app_name: Any) -> str:
    target = str(app_name or "").strip()
    if not target or any(ord(ch) < 32 for ch in target):
        raise ToolError("Invalid application name.")
    if "/" in target or "\\" in target or ":" in target or ".." in target:
        raise ToolError("Parameter 'app' must be a plain application name without paths.")
    stem = Path(target).stem.lower()
    if stem in _BLOCKED_APP_LAUNCHERS or target.lower() in _BLOCKED_APP_LAUNCHERS:
        raise ToolError(f"Application '{target}' is not permitted for launching files.")
    return target


class _GUID(ctypes.Structure):
    _fields_ = [("Data1", ctypes.c_uint32), ("Data2", ctypes.c_uint16), ("Data3", ctypes.c_uint16), ("Data4", ctypes.c_ubyte * 8)]


def known_folder(name: str) -> Optional[Path]:
    key = ALIASES.get(name.strip().lower(), name.strip().lower())
    folder_id = KNOWN_FOLDER_IDS.get(key)
    if folder_id and platform.system() == "Windows":
        value = uuid.UUID(folder_id)
        guid = _GUID(value.fields[0], value.fields[1], value.fields[2], (ctypes.c_ubyte * 8)(*value.bytes[8:]))
        pointer = ctypes.c_wchar_p()
        try:
            if ctypes.windll.shell32.SHGetKnownFolderPath(ctypes.byref(guid), 0, None, ctypes.byref(pointer)) == 0 and pointer.value:
                return Path(pointer.value)
        finally:
            if pointer:
                ctypes.windll.ole32.CoTaskMemFree(pointer)
    fallback = Path.home() / key.capitalize()
    return fallback if fallback.exists() else None


def kind_of(path: Path) -> str:
    suffix = path.suffix.lower()
    for kind, suffixes in KINDS.items():
        if suffix in suffixes:
            return kind
    return "other"


# Redirected known folders (OneDrive etc.) are legitimate user folders.
for _name in ("desktop", "documents", "downloads", "pictures", "music", "videos", "screenshots"):
    _path = known_folder(_name)
    if _path and _path not in SAFE_ROOTS:
        SAFE_ROOTS.append(_path)


def _walk(roots: Iterable[Path], max_depth: int, deadline: float, max_entries: int) -> Iterable[os.DirEntry]:
    visited = 0
    stack = [(root, 0) for root in roots if root and root.exists()]
    while stack:
        folder, depth = stack.pop()
        try:
            with os.scandir(folder) as entries:
                for entry in entries:
                    visited += 1
                    if visited > max_entries or time.monotonic() > deadline:
                        return
                    name = entry.name
                    if name.startswith(".") or name.lower() in {"node_modules", "$recycle.bin", "appdata", "__pycache__"}:
                        continue
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            if depth < max_depth:
                                stack.append((Path(entry.path), depth + 1))
                        elif entry.is_file(follow_symlinks=False):
                            yield entry
                    except OSError:
                        continue
        except OSError:
            continue


def _describe(path: Path, stat: Optional[os.stat_result] = None) -> Dict[str, Any]:
    stat = stat or path.stat()
    return {
        "path": str(path),
        "name": path.name,
        "kind": kind_of(path),
        "size": int(stat.st_size),
        "modified": time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(stat.st_mtime)),
        "modified_epoch": stat.st_mtime,
    }


@register("knownFolder")
def known_folder_tool(args: Dict[str, Any]) -> Dict[str, Any]:
    name = str(args.get("name") or "").strip()
    if not name:
        return {"result": "Known folders.", "folders": {key: str(known_folder(key) or "") for key in KNOWN_FOLDER_IDS}}
    path = known_folder(name)
    if not path:
        raise ToolError(f"Unknown or missing known folder '{name}'.")
    return {"result": f"{name} is {path}.", "path": str(path), "exists": path.exists()}


@register("recentFiles")
def recent_files(args: Dict[str, Any]) -> Dict[str, Any]:
    kinds = {str(kind).lower() for kind in (args.get("kinds") or [])}
    folders = args.get("folders") or ["pictures", "downloads", "desktop", "documents", "videos", "screenshots"]
    roots: List[Path] = []
    for folder in folders:
        folder_text = str(folder)
        known = known_folder(folder_text)
        resolved = known if known else Path(_reject_unsafe_path_syntax(folder_text))
        if resolved and resolved.exists():
            _ensure_safe(resolved.resolve(), bool(args.get("allow_anywhere")))
            roots.append(resolved)
    # Drop roots nested inside other roots (e.g. Pictures\Screenshots).
    resolved_roots = sorted({root.resolve() for root in roots}, key=lambda item: len(str(item)))
    roots = [root for index, root in enumerate(resolved_roots)
             if not any(str(root).lower().startswith(str(parent).lower() + os.sep) for parent in resolved_roots[:index])]
    since_hours = _finite_float(args.get("since_hours"), "since_hours", default=24 * 30.0, minimum=0.01)
    cutoff = time.time() - since_hours * 3600
    name_contains = str(args.get("name_contains") or "").lower()
    limit = _bounded_int(args.get("limit"), "limit", default=20, minimum=1, maximum=100)
    time_budget = min(6.0, _finite_float(args.get("time_budget"), "time_budget", default=3.0, minimum=0.5))
    deadline = time.monotonic() + time_budget
    found: List[Dict[str, Any]] = []
    max_depth = _bounded_int(args.get("max_depth"), "max_depth", default=3, minimum=0, maximum=6)
    for entry in _walk(roots, max_depth, deadline, 60_000):
        path = Path(entry.path)
        if kinds and kind_of(path) not in kinds:
            continue
        if name_contains and name_contains not in path.name.lower():
            continue
        try:
            stat = entry.stat()
        except OSError:
            continue
        if stat.st_mtime < cutoff:
            continue
        found.append(_describe(path, stat))
    found.sort(key=lambda item: item["modified_epoch"], reverse=True)
    return {
        "result": f"Found {len(found)} matching file(s); returning {min(limit, len(found))}.",
        "files": found[:limit],
        "roots": [str(root) for root in roots],
        "searched_until_deadline": time.monotonic() > deadline,
    }


@register("statPath")
def stat_path(args: Dict[str, Any]) -> Dict[str, Any]:
    path = _resolve_file(args.get("path"))
    if not path.exists():
        partials = [str(path) + suffix for suffix in PARTIAL_SUFFIXES if Path(str(path) + suffix).exists()]
        return {"result": f"{path} does not exist.", "exists": False, "path": str(path), "partial_download": partials[0] if partials else None}
    info = _describe(path) if path.is_file() else {"path": str(path), "name": path.name, "kind": "folder"}
    return {"result": f"{path.name} exists.", "exists": True, "is_dir": path.is_dir(), **info}


@register("copyFile")
def copy_file(args: Dict[str, Any]) -> Dict[str, Any]:
    source = _resolve_file(args.get("path"), must_exist=True)
    destination = _resolve_file(args.get("destination"))
    _ensure_safe(source, bool(args.get("allow_anywhere")))
    _ensure_safe(destination, bool(args.get("allow_anywhere")))
    if destination.is_dir():
        destination = destination / source.name
    src_real = source.resolve()
    dst_real = destination.resolve()
    if src_real == dst_real:
        raise ToolError(f"Source and destination refer to the same path: {destination}")
    if source.is_dir() and dst_real.is_relative_to(src_real):
        raise ToolError(f"Cannot copy folder '{source}' inside itself ('{destination}').")
    if destination.exists() and not args.get("overwrite"):
        raise ToolError(f"Destination already exists: {destination}. Pass overwrite=true to replace it.")
    destination.parent.mkdir(parents=True, exist_ok=True)
    if source.is_dir():
        shutil.copytree(source, destination, dirs_exist_ok=bool(args.get("overwrite")))
    else:
        shutil.copy2(source, destination)
    return {"result": f"Copied to {destination}.", "path": str(destination), "exists": destination.exists()}


@register("openPath")
def open_path(args: Dict[str, Any]) -> Dict[str, Any]:
    path = _resolve_file(args.get("path"), must_exist=True)
    if path.is_file() and kind_of(path) == "executable" and not args.get("allow_executable"):
        raise ToolError(
            "CONFIRMATION_REQUIRED: this is an executable, installer or script. "
            "It will only be opened after the user explicitly confirms."
        )
    if args.get("select") and path.exists():
        import subprocess

        subprocess.Popen(["explorer.exe", "/select,", str(path)])
        return {"result": f"Showed {path.name} in File Explorer.", "path": str(path), "method": "explorer_select"}
    if platform.system() != "Windows":
        raise ToolError("openPath is implemented for Windows.")

    app_name = args.get("app") or args.get("with_app")
    if app_name:
        import subprocess, shutil
        target_app = _validate_app_launcher(app_name)
        exe_path = shutil.which(target_app)
        if not exe_path and not target_app.lower().endswith(".exe"):
            exe_path = shutil.which(f"{target_app}.exe")

        if not exe_path:
            lower_app = target_app.lower()
            candidates = [
                r"C:\Program Files\VideoLAN\VLC\vlc.exe",
                r"C:\Program Files (x86)\VideoLAN\VLC\vlc.exe",
                r"C:\Program Files\Windows Media Player\wmplayer.exe",
                r"C:\Program Files (x86)\Windows Media Player\wmplayer.exe",
                r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                r"C:\Program Files\Mozilla Firefox\firefox.exe",
            ]
            for c in candidates:
                if lower_app in c.lower() and Path(c).exists():
                    exe_path = c
                    break

        if exe_path:
            if Path(exe_path).stem.lower() in _BLOCKED_APP_LAUNCHERS:
                raise ToolError(f"Application '{target_app}' is not permitted for launching files.")
            subprocess.Popen([exe_path, str(path)])
            return {"result": f"Opened {path.name} in {target_app}.", "path": str(path), "app": target_app}
        raise ToolError(f"Could not locate executable for application '{target_app}'.")

    try:
        os.startfile(str(path))  # type: ignore[attr-defined]
    except Exception as err:
        raise ToolError(f"Failed to open {path.name}: {err}") from err
    return {"result": f"Opened {path.name}.", "path": str(path), "kind": kind_of(path) if path.is_file() else "folder"}


@register("playMedia")
def play_media(args: Dict[str, Any]) -> Dict[str, Any]:
    """
    Play a movie, video, or song file with VLC, Windows Media Player, or the default media player.
    Supports file paths, folder + title, or searching for the movie.
    """
    import subprocess
    import shutil

    path_str = str(args.get("path") or args.get("file") or "").strip()
    title = str(args.get("title") or args.get("name") or "").strip()
    preferred_raw = str(args.get("app") or args.get("with_app") or "vlc").strip()
    preferred_app = preferred_raw.lower()
    if preferred_app != "default":
        _validate_app_launcher(preferred_raw)

    target_path: Optional[Path] = None

    if path_str:
        p = _resolve_file(path_str, must_exist=True)
        if p.is_file():
            if p.suffix.lower() not in MEDIA_EXTS or kind_of(p) == "executable":
                raise ToolError(f"Refusing non-media file '{p.name}'. Use openPath for other file types.")
            target_path = p
        elif p.is_dir():
            # Search within this directory for media files
            candidates = [f for f in p.iterdir() if f.is_file() and f.suffix.lower() in MEDIA_EXTS]
            if title:
                for c in candidates:
                    if title.lower() in c.name.lower():
                        target_path = c
                        break
            if not target_path and candidates:
                target_path = candidates[0]

    if not target_path and title:
        # Check standard locations (D:\, D:\movies, Videos, Downloads)
        search_dirs = [
            Path(r"D:\movie"), Path(r"D:\movies"), Path(r"D:\Videos"), Path(r"D:\Video"), Path("D:\\"),
            Path.home() / "Videos", Path.home() / "Downloads",
        ]
        deadline = time.monotonic() + 3.0
        for s_dir in search_dirs:
            for entry in _walk([s_dir], max_depth=3, deadline=deadline, max_entries=20_000):
                f = Path(entry.path)
                if f.suffix.lower() in MEDIA_EXTS and title.lower() in f.stem.lower():
                    target_path = f
                    break
            if target_path:
                break

    if not target_path or not target_path.exists():
        raise ToolError(f"Could not find media file for path='{path_str}' title='{title}'.")
    if target_path.suffix.lower() not in MEDIA_EXTS or kind_of(target_path) == "executable":
        raise ToolError(f"Refusing non-media file '{target_path.name}'.")

    # Locate VLC or target player
    vlc_candidates = [
        r"C:\Program Files\VideoLAN\VLC\vlc.exe",
        r"C:\Program Files (x86)\VideoLAN\VLC\vlc.exe",
    ]
    player_exe: Optional[str] = None

    if "vlc" in preferred_app:
        for c in vlc_candidates:
            if Path(c).exists():
                player_exe = c
                break
        if not player_exe:
            player_exe = shutil.which("vlc.exe") or shutil.which("vlc")

    if not player_exe and preferred_app not in ("default", "vlc"):
        player_exe = shutil.which(preferred_app)
    if player_exe and Path(player_exe).stem.lower() in _BLOCKED_APP_LAUNCHERS:
        raise ToolError(f"Media player '{preferred_raw}' is not permitted.")

    try:
        if player_exe:
            subprocess.Popen([player_exe, str(target_path)])
            player_name = "VLC media player" if "vlc" in player_exe.lower() else preferred_app
        else:
            os.startfile(str(target_path))
            player_name = "default media player"

        return {
            "result": f"Now playing '{target_path.name}' in {player_name}.",
            "path": str(target_path),
            "file_name": target_path.name,
            "player": player_name,
            "status": "playing",
        }
    except Exception as err:
        raise ToolError(f"Failed to play '{target_path.name}': {err}")


__all__ = ["known_folder", "kind_of", "recent_files", "stat_path", "copy_file", "open_path", "play_media"]
