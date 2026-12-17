"""
Coding assistance: create code files, run Python scripts, scaffold projects.

  createPythonFile   -> write a .py file (uses createFile semantics w/ safety)
  writeCodeFile      -> write an arbitrary-language file with proper extension
  createProjectFolder-> make a folder structure (with optional subfolders)
  runPythonScript    -> execute a .py file with the known-good interpreter,
                        capturing stdout/stderr and exit code.

The Python interpreter used for running scripts is auto-detected so it works
even when the bare `python` shim is broken (common on this machine).
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

from .registry import ToolError, register
from .tools_files import _ensure_safe, _reject_unsafe_path_syntax


# Extension map for writeCodeFile.
LANG_EXT: Dict[str, str] = {
    "python": "py",
    "py": "py",
    "javascript": "js",
    "js": "js",
    "typescript": "ts",
    "ts": "ts",
    "html": "html",
    "css": "css",
    "json": "json",
    "markdown": "md",
    "md": "md",
    "java": "java",
    "c": "c",
    "cpp": "cpp",
    "csharp": "cs",
    "cs": "cs",
    "go": "go",
    "rust": "rs",
    "rs": "rs",
    "ruby": "rb",
    "rb": "rb",
    "php": "php",
    "shell": "sh",
    "bash": "sh",
    "sh": "sh",
    "sql": "sql",
    "yaml": "yaml",
    "yml": "yaml",
    "xml": "xml",
    "text": "txt",
    "txt": "txt",
}


def _is_usable_python(candidate: Optional[str | Path]) -> Optional[str]:
    """Return a resolved Python executable path if *candidate* is a real interpreter.

    Excludes frozen agent binaries (e.g., ``unknown-ai-agent.exe``) and Windows Store
    ``WindowsApps`` zero-byte execution aliases.
    """
    if not candidate:
        return None
    raw = str(candidate).strip()
    if not raw:
        return None
    if os.path.sep in raw or (os.path.altsep and os.path.altsep in raw) or Path(raw).is_absolute():
        resolved = raw
    else:
        resolved = shutil.which(raw) or ""
    if not resolved:
        return None
    p = Path(resolved)
    if not p.exists() or not p.is_file():
        return None
    if "windowsapps" in [part.lower() for part in p.parts]:
        return None
    if "unknown-ai-agent" in p.stem.lower():
        return None
    if getattr(sys, "frozen", False) and sys.executable:
        try:
            if os.path.normcase(str(p.resolve())) == os.path.normcase(str(Path(sys.executable).resolve())):
                return None
        except OSError:
            pass
    return str(p)


def _iter_windows_python_installs() -> List[Path]:
    """Return standard Windows Python executable candidates sorted newest-first."""
    roots: List[Path] = []
    local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app_data:
        roots.append(Path(local_app_data) / "Programs" / "Python")
    program_files = os.environ.get("ProgramFiles", "").strip()
    if program_files:
        roots.append(Path(program_files))
    roots.append(Path("C:/"))

    found: List[Path] = []
    for root in roots:
        if not root.is_dir():
            continue
        try:
            dirs = sorted(root.glob("Python3*"), reverse=True)
        except OSError:
            continue
        for d in dirs:
            exe = d / "python.exe"
            if exe.is_file():
                found.append(exe)
    return found


def _venv_python_candidates() -> List[Path]:
    """Return local virtualenv Python candidates relative to the module or cwd."""
    module_dir = Path(__file__).resolve().parent
    venv_subpath = Path("Scripts") / "python.exe" if os.name == "nt" else Path("bin") / "python"
    return [
        module_dir / ".venv" / venv_subpath,
        Path.cwd() / "desktop_agent" / ".venv" / venv_subpath,
    ]


def _detect_python() -> str:
    """Return a working Python interpreter path.

    In source/venv runs, prefers ``sys.executable``. When running inside a frozen
    PyInstaller bundle (where ``sys.executable`` is ``unknown-ai-agent.exe``), searches
    explicit overrides, virtualenvs, ``PATH``, standard install locations, and
    the Windows ``py`` launcher instead.
    """
    override = os.environ.get("UNKNOWN_AI_PYTHON_EXECUTABLE")
    usable = _is_usable_python(override)
    if usable:
        return usable

    if not getattr(sys, "frozen", False):
        usable = _is_usable_python(sys.executable)
        if usable:
            return usable

    for candidate in _venv_python_candidates():
        usable = _is_usable_python(candidate)
        if usable:
            return usable

    for cmd in ("python3", "python"):
        usable = _is_usable_python(cmd)
        if usable:
            return usable

    if os.name == "nt":
        for exe in _iter_windows_python_installs():
            usable = _is_usable_python(exe)
            if usable:
                return usable
        py_launcher = shutil.which("py")
        if py_launcher:
            try:
                proc = subprocess.run(
                    [py_launcher, "-3", "-c", "import sys; print(sys.executable)"],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    stdin=subprocess.DEVNULL,
                    timeout=5,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
                if proc.returncode == 0:
                    usable = _is_usable_python(proc.stdout.strip())
                    if usable:
                        return usable
            except (OSError, subprocess.SubprocessError):
                pass
    else:
        for unix_path in ("/usr/bin/python3", "/usr/local/bin/python3", "/opt/homebrew/bin/python3"):
            usable = _is_usable_python(unix_path)
            if usable:
                return usable

    raise ToolError("No usable Python interpreter found on this system.")


@register("createPythonFile")
def create_python_file(args: Dict[str, Any]) -> Dict[str, Any]:
    path = args.get("path")
    content = args.get("content", "")
    if not path:
        raise ToolError("Parameter 'path' is required.")
    p = Path(_reject_unsafe_path_syntax(path)).resolve()
    if p.suffix.lower() != ".py":
        p = p.with_suffix(".py")
    _ensure_safe(p)
    if p.exists() and not args.get("overwrite"):
        raise ToolError(f"File already exists: {p}. Pass overwrite=true to replace.")
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(str(content) + ("" if str(content).endswith("\n") else "\n"), encoding="utf-8")
    return {"result": f"Created Python file: {p}", "path": str(p)}


@register("writeCodeFile")
def write_code_file(args: Dict[str, Any]) -> Dict[str, Any]:
    path = args.get("path")
    content = args.get("content", "")
    language = (args.get("language") or "txt").strip().lower()
    if not path:
        raise ToolError("Parameter 'path' is required.")
    p = Path(_reject_unsafe_path_syntax(path)).resolve()
    # If the caller gave a basename without extension, append the language's.
    ext = LANG_EXT.get(language)
    if ext and p.suffix == "":
        p = p.with_suffix("." + ext)
    _ensure_safe(p)
    if p.exists() and not args.get("overwrite"):
        raise ToolError(f"File already exists: {p}. Pass overwrite=true to replace.")
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(str(content), encoding="utf-8")
    return {"result": f"Wrote {language} file: {p}", "path": str(p)}


@register("createProjectFolder")
def create_project_folder(args: Dict[str, Any]) -> Dict[str, Any]:
    path = args.get("path") or args.get("name")
    if not path:
        raise ToolError("Parameter 'path' (project root) is required.")
    root = Path(_reject_unsafe_path_syntax(path)).resolve()
    _ensure_safe(root)
    root.mkdir(parents=True, exist_ok=True)

    subfolders: List[str] = args.get("subfolders") or args.get("structure") or []
    created = [str(root)]
    default_scaffold = {
        "src": None,
        "tests": None,
        "docs": None,
    }
    if args.get("scaffold_standard", False):
        for sub in default_scaffold:
            (root / sub).mkdir(exist_ok=True)
            created.append(str(root / sub))
    if subfolders:
        for sub in subfolders:
            sp = (root / str(sub)).resolve()
            _ensure_safe(sp)
            sp.mkdir(parents=True, exist_ok=True)
            created.append(str(sp))

    # Optional starter files.
    files: Dict[str, str] = args.get("files") or {}
    for rel, content in files.items():
        fp = (root / str(rel)).resolve()
        _ensure_safe(fp)
        fp.parent.mkdir(parents=True, exist_ok=True)
        fp.write_text(str(content), encoding="utf-8")
        created.append(str(fp))

    return {"result": f"Project folder created at {root}.", "path": str(root), "created": created}


@register("runPythonScript")
def run_python_script(args: Dict[str, Any]) -> Dict[str, Any]:
    path = args.get("path")
    if not path:
        raise ToolError("Parameter 'path' (script path) is required.")
    p = Path(os.path.expandvars(os.path.expanduser(str(path)))).resolve()
    if p.suffix.lower() != ".py" and not p.exists() and not p.suffix:
        p = p.with_suffix(".py").resolve()
    _ensure_safe(p)
    if not p.exists() or not p.is_file():
        raise ToolError(f"Script does not exist: {p}")
    if p.suffix.lower() != ".py":
        raise ToolError(f"Refusing to run non-Python file: {p.name}")

    interpreter = _detect_python()
    script_args: List[str] = args.get("args") or []
    if isinstance(script_args, str):
        script_args = [script_args]
    raw_timeout = args.get("timeout", 30)
    try:
        timeout = max(1, min(int(raw_timeout), 300))
    except (TypeError, ValueError) as exc:
        raise ToolError(f"Invalid timeout value: {raw_timeout!r}") from exc

    cmd = [interpreter, str(p)] + [str(a) for a in script_args]
    run_kwargs: Dict[str, Any] = {
        "capture_output": True,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "stdin": subprocess.DEVNULL,
        "timeout": timeout,
        "cwd": str(p.parent),
        "env": {**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"},
    }
    if os.name == "nt":
        run_kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        proc = subprocess.run(cmd, **run_kwargs)
    except subprocess.TimeoutExpired:
        return {
            "result": f"Script timed out after {timeout}s.",
            "stdout": "",
            "stderr": f"Execution exceeded {timeout}s and was terminated.",
            "exit_code": None,
            "timed_out": True,
        }
    out = (proc.stdout or "")
    err = (proc.stderr or "")
    # Trim large outputs.
    if len(out) > 8000:
        out = out[:8000] + "…[truncated]"
    if len(err) > 4000:
        err = err[:4000] + "…[truncated]"
    status = "completed successfully" if proc.returncode == 0 else f"exited with code {proc.returncode}"
    return {
        "result": f"Ran {p.name}: {status}.",
        "stdout": out,
        "stderr": err,
        "exit_code": proc.returncode,
    }


__all__ = [
    "create_python_file",
    "write_code_file",
    "create_project_folder",
    "run_python_script",
]
