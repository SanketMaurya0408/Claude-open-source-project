"""
File management: create / read / rename / delete / move / open / search.

Safety model:
  * All paths are resolved with expanduser and normalized to absolute.
  * Deletion sends files/folders to the Recycle Bin via `send2trash` when
    available (preferred), and otherwise refuses to delete rather than
    permanently removing data.
  * Operations are confined to a set of SAFE_ROOTS by default; paths that
    escape these roots (e.g. C:\\Windows) are rejected unless explicitly
    marked `allow_anywhere` by the caller.
"""

from __future__ import annotations

import fnmatch
import os
import platform
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

from .registry import ToolError, register

HOME = Path(os.path.expanduser("~"))

# Sensitive subtrees inside HOME that must remain off-limits unless explicitly
# overridden (credential stores, browser profiles, startup persistence, shell keys).
_SENSITIVE_HOME_PREFIXES: tuple[str, ...] = tuple(
    os.path.normcase(str((HOME / rel).resolve()))
    for rel in (
        ".ssh",
        ".aws",
        ".gnupg",
        ".kube",
        ".docker",
        ".azure",
        ".gemini",
        "AppData/Roaming",
        "AppData/LocalLow",
        "AppData/Local/Google",
        "AppData/Local/Microsoft",
        "AppData/Local/Packages",
    )
)
_SYSTEM_TEMP_PREFIX = os.path.normcase(str(Path(tempfile.gettempdir()).resolve()))

# Roots under which file operations are freely permitted.
SAFE_ROOTS: List[Path] = [
    HOME,
    HOME / "Desktop",
    HOME / "Documents",
    HOME / "Downloads",
    HOME / "Pictures",
    HOME / "Music",
    HOME / "Videos",
    Path(os.getcwd()),  # project root
]

# Friendly folder aliases -> resolved path.
FOLDER_ALIASES: Dict[str, Path] = {
    "desktop": HOME / "Desktop",
    "documents": HOME / "Documents",
    "downloads": HOME / "Downloads",
    "pictures": HOME / "Pictures",
    "photos": HOME / "Pictures",
    "music": HOME / "Music",
    "videos": HOME / "Videos",
    "home": HOME,
    "this pc": Path("C:\\"),
    "c drive": Path("C:\\"),
}


def _reject_unsafe_path_syntax(value: Any) -> str:
    """Reject empty, UNC/network share, null-byte, or NTFS Alternate Data Stream paths before resolving."""
    raw = str(value or "").strip()
    if not raw or "\x00" in raw:
        raise ToolError("Path is empty or contains invalid characters.")
    expanded = os.path.expandvars(os.path.expanduser(raw)).strip()
    lowered = expanded.lower()
    if (
        expanded.startswith("\\\\")
        or expanded.startswith("//")
        or lowered.startswith("\\\\?\\unc\\")
    ):
        raise ToolError(f"Network/UNC paths are not permitted: {raw}")
    tail = expanded[2:] if len(expanded) >= 2 and expanded[1] == ":" else expanded
    if ":" in tail:
        raise ToolError(f"Alternate Data Streams or invalid ':' syntax are not permitted: {raw}")
    return expanded


def _resolve_folder(name_or_path: Optional[str]) -> Path:
    if not name_or_path:
        raise ToolError("Parameter 'name' or 'path' is required.")
    key = str(name_or_path).strip().lower()
    if key in FOLDER_ALIASES:
        return FOLDER_ALIASES[key]
    expanded = _reject_unsafe_path_syntax(name_or_path)
    p = Path(expanded).resolve()
    return p


def _resolve_file(path: Optional[str], *, must_exist: bool = False) -> Path:
    if not path:
        raise ToolError("Parameter 'path' is required.")
    expanded = _reject_unsafe_path_syntax(path)
    p = Path(expanded).resolve()
    if must_exist and not p.exists():
        raise ToolError(f"File does not exist: {p}")
    return p


def _is_sensitive_path(real: str) -> bool:
    temp_prefix = _SYSTEM_TEMP_PREFIX if _SYSTEM_TEMP_PREFIX.endswith(os.sep) else _SYSTEM_TEMP_PREFIX + os.sep
    if real == _SYSTEM_TEMP_PREFIX or real.startswith(temp_prefix):
        return False
    if os.path.basename(real).startswith("ntuser.dat"):
        return True
    for blocked in _SENSITIVE_HOME_PREFIXES:
        prefix = blocked if blocked.endswith(os.sep) else blocked + os.sep
        if real == blocked or real.startswith(prefix):
            return True
    return False


def _ensure_safe(p: Path, allow_anywhere: bool = False) -> None:
    if allow_anywhere:
        return
    real = os.path.normcase(str(p.resolve()))
    if _is_sensitive_path(real):
        raise ToolError(
            f"Path '{p}' targets a protected user configuration, credential, or startup directory."
        )
    for root in SAFE_ROOTS:
        try:
            root_real = os.path.normcase(str(root.resolve()))
        except Exception:
            continue
        prefix = root_real if root_real.endswith(os.sep) else root_real + os.sep
        if real == root_real or real.startswith(prefix):
            return
    raise ToolError(
        f"Path '{p}' is outside Unknown AI's safe folders (Desktop, Documents, "
        f"Downloads, Pictures, Music, Videos, home, and the project folder). "
        f"Pass allow_anywhere=true only if you really mean it."
    )


@register("createFile")
def create_file(args: Dict[str, Any]) -> Dict[str, Any]:
    path = args.get("path")
    content = args.get("content", "")
    overwrite = bool(args.get("overwrite", False))
    p = _resolve_file(path)
    _ensure_safe(p)

    if p.exists() and not overwrite:
        raise ToolError(
            f"File already exists: {p}. Pass overwrite=true to replace it."
        )
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(str(content), encoding="utf-8")
    return {"result": f"Created file: {p}", "path": str(p)}


@register("readFile")
def read_file(args: Dict[str, Any]) -> Dict[str, Any]:
    path = args.get("path")
    max_chars = max(1, min(int(args.get("max_chars", 8000)), 100_000))
    p = _resolve_file(path, must_exist=True)
    _ensure_safe(p)
    file_size = p.stat().st_size
    read_limit = (max_chars + 1) * 4
    with p.open("rb") as fh:
        raw = fh.read(read_limit)
    if b"\x00" in raw[:8192]:
        return {"result": f"(Binary file, {file_size} bytes): {p}"}
    text = raw.decode("utf-8", errors="replace")
    truncated_bytes = file_size > len(raw)
    if len(text) > max_chars:
        text = text[:max_chars] + "\n…[truncated]"
    elif truncated_bytes:
        text = text + "\n…[truncated]"
    return {"result": text, "path": str(p)}


@register("renameFile")
def rename_file(args: Dict[str, Any]) -> Dict[str, Any]:
    path = args.get("path")
    new_name = str(args.get("new_name") or "").strip()
    if not new_name:
        raise ToolError("Parameter 'new_name' is required.")
    if new_name in (".", "..") or "/" in new_name or "\\" in new_name or "\x00" in new_name:
        raise ToolError("Parameter 'new_name' must be a plain filename without path separators.")
    p = _resolve_file(path, must_exist=True)
    _ensure_safe(p)
    target = (p.parent / new_name).resolve()
    _ensure_safe(target)
    if target.exists():
        raise ToolError(f"A file already exists at the target name: {target}")
    p.rename(target)
    return {"result": f"Renamed {p.name} -> {target.name}", "path": str(target)}


@register("deleteFile")
def delete_file(args: Dict[str, Any]) -> Dict[str, Any]:
    path = args.get("path")
    permanent = bool(args.get("permanent", False))
    p = _resolve_file(path, must_exist=True)
    _ensure_safe(p)

    if permanent:
        if p.is_dir():
            import shutil

            shutil.rmtree(p)
        else:
            p.unlink()
        return {"result": f"Permanently deleted: {p}"}

    # Prefer recycle bin.
    try:
        import send2trash  # type: ignore

        send2trash.send2trash(str(p))
        return {"result": f"Moved to Recycle Bin: {p}"}
    except ImportError:
        raise ToolError(
            "Safe deletion requires the 'send2trash' package. Install it or pass "
            "permanent=true (use with care)."
        )
    except Exception as e:  # noqa: BLE001
        raise ToolError(f"Could not move to Recycle Bin: {e}")


@register("moveFile")
def move_file(args: Dict[str, Any]) -> Dict[str, Any]:
    path = args.get("path")
    destination = args.get("destination")
    p = _resolve_file(path, must_exist=True)
    _ensure_safe(p)
    dest = _resolve_file(destination)
    # If destination is an existing directory, keep the filename.
    if dest.is_dir():
        dest = dest / p.name
    _ensure_safe(dest)
    if dest.exists():
        raise ToolError(f"Destination already exists: {dest}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    p.rename(dest)
    return {"result": f"Moved {p.name} -> {dest}", "path": str(dest)}


@register("openFolder")
def open_folder(args: Dict[str, Any]) -> Dict[str, Any]:
    folder = _resolve_folder(args.get("name") or args.get("path"))
    if not folder.exists():
        raise ToolError(f"Folder does not exist: {folder}")
    # Explorer on Windows, open elsewhere.
    if platform.system() == "Windows":
        subprocess.Popen(["explorer.exe", str(folder)], close_fds=True)
    elif platform.system() == "Darwin":
        subprocess.Popen(["open", str(folder)], close_fds=True)
    else:
        subprocess.Popen(["xdg-open", str(folder)], close_fds=True)
    return {"result": f"Opened folder: {folder}", "path": str(folder)}


@register("listFiles")
def list_files(args: Dict[str, Any]) -> Dict[str, Any]:
    folder = _resolve_folder(args.get("name") or args.get("path"))
    if not folder.exists():
        raise ToolError(f"Folder does not exist: {folder}")
    pattern = args.get("pattern") or "*"
    try:
        names = sorted(
            [p.name + ("/" if p.is_dir() else "") for p in folder.glob(pattern)]
        )
    except Exception as e:  # noqa: BLE001
        raise ToolError(f"Could not list folder: {e}")
    return {
        "result": f"{len(names)} item(s) in {folder}",
        "items": names[:500],
        "count": len(names),
    }


@register("searchFiles")
def search_files(args: Dict[str, Any]) -> Dict[str, Any]:
    """Find files by name glob or extension under a folder.

    Examples:
      name="*.py" under "Documents"          -> all python files
      extension="py"                          -> same as name="*.py"
      name="report*" under "Desktop"
    """
    folder = _resolve_folder(args.get("folder") or args.get("under") or "home")
    name = args.get("name") or args.get("pattern")
    extension = args.get("extension")
    limit = int(args.get("limit", 100))

    if extension:
        if not str(extension).startswith("."):
            extension = "." + str(extension)
        pattern = "*" + str(extension)
    elif name:
        pattern = str(name)
    else:
        raise ToolError("Provide 'name' glob or 'extension'.")

    if not folder.exists():
        raise ToolError(f"Folder does not exist: {folder}")

    # Bounded walk: folders like Downloads often hold extracted projects with
    # tens of thousands of files. Skip dependency/cache trees, cap the depth,
    # and stop after a time budget rather than timing the caller out.
    recursive = bool(args.get("recursive", True))
    max_depth = int(args.get("max_depth", 4))
    deadline = time.time() + float(args.get("time_budget", 8))
    skip = {"node_modules", ".git", "__pycache__", ".venv", "venv", "site-packages", "$recycle.bin", "appdata"}
    matches: List[str] = []
    truncated = False
    base_depth = len(folder.parts)
    for root, dirs, files in os.walk(folder):
        depth = len(Path(root).parts) - base_depth
        dirs[:] = [] if not recursive or depth >= max_depth else [d for d in dirs if d.lower() not in skip and not d.startswith(".")]
        for fname in files:
            if fnmatch.fnmatch(fname.lower(), pattern.lower()):
                matches.append(os.path.join(root, fname))
                if len(matches) >= limit:
                    break
        if len(matches) >= limit:
            break
        if time.time() > deadline:
            truncated = True
            break

    return {
        "truncated": truncated,
        "result": f"Found {len(matches)} file(s) matching '{pattern}' under {folder}" + (" (stopped early: the folder is very large)" if truncated else ""),
        "matches": matches,
        "count": len(matches),
    }


__all__ = [
    "create_file",
    "read_file",
    "rename_file",
    "delete_file",
    "move_file",
    "open_folder",
    "list_files",
    "search_files",
]
