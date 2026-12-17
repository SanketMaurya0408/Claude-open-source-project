"""
Automated file and media downloader for Unknown AI:
Download files from web URLs directly into the user's Downloads or specified
folder with progress tracking, file verification, and sanitized naming.
"""

from __future__ import annotations

import ipaddress
import os
import re
import socket
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict

from .registry import ToolError, register
from .tools_files import _ensure_safe, _reject_unsafe_path_syntax


def _get_downloads_folder() -> Path:
    """Get the user's standard Downloads directory."""
    if os.name == "nt":
        import winreg

        try:
            sub_key = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\Shell Folders"
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, sub_key) as key:
                val, _ = winreg.QueryValueEx(key, "{374DE290-123F-4565-9164-39C4925E467B}")
                if val and os.path.exists(val):
                    return Path(val)
        except Exception:
            pass

    home = Path.home()
    dl = home / "Downloads"
    if dl.exists():
        return dl
    return home


def _sanitize_filename(name: str) -> str:
    """Strip directory traversal segments and illegal Windows filename characters."""
    cleaned = name.replace("\x00", "").strip()
    cleaned = cleaned.replace("\\", "/")
    cleaned = cleaned.split("/")[-1]
    cleaned = re.sub(r'[/*?:"<>|]', "_", cleaned).strip(" .")
    if not cleaned or cleaned in (".", ".."):
        return "downloaded_file"
    return cleaned


def _unique_dest_path(target_dir: Path, filename: str) -> Path:
    """Return a non-colliding file path inside target_dir."""
    safe_name = _sanitize_filename(filename)
    candidate = target_dir / safe_name
    base_stem = candidate.stem
    base_suffix = candidate.suffix
    counter = 1
    while candidate.exists():
        candidate = target_dir / f"{base_stem} ({counter}){base_suffix}"
        counter += 1
    return candidate


def _is_disallowed_ip(ip_str: str) -> bool:
    """Reject loopback, private, link-local, multicast, reserved, or unspecified IPs."""
    ip = ipaddress.ip_address(ip_str)
    targets = [ip]
    mapped = getattr(ip, "ipv4_mapped", None)
    if mapped is not None:
        targets.append(mapped)
    return any(
        addr.is_private
        or addr.is_loopback
        or addr.is_link_local
        or addr.is_multicast
        or addr.is_reserved
        or addr.is_unspecified
        for addr in targets
    )


def assert_safe_public_http_url(url: str) -> str:
    """Allow only public http/https URLs without embedded credentials."""
    parsed = urllib.parse.urlparse(url)
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        raise ToolError(f"Unsupported URL scheme '{scheme or 'unknown'}': only http and https are allowed.")
    if parsed.username or parsed.password:
        raise ToolError("URLs containing embedded credentials are not allowed.")
    hostname = parsed.hostname
    if not hostname:
        raise ToolError("URL must include a valid hostname.")
    if hostname.lower() in ("localhost", "localhost.localdomain") or hostname.lower().endswith(".localhost"):
        raise ToolError(f"Private or loopback host '{hostname}' is not allowed.")
    try:
        ipaddress.ip_address(hostname)
    except ValueError:
        pass
    else:
        if _is_disallowed_ip(hostname):
            raise ToolError(f"Private, loopback, or link-local destination '{hostname}' is not allowed.")
        return url

    try:
        infos = socket.getaddrinfo(hostname, parsed.port or (443 if scheme == "https" else 80), type=socket.SOCK_STREAM)
    except socket.gaierror as err:
        raise ToolError(f"Could not resolve host '{hostname}': {err}") from err
    if not infos:
        raise ToolError(f"Could not resolve host '{hostname}'.")
    for info in infos:
        addr = info[4][0].split("%")[0]
        if _is_disallowed_ip(addr):
            raise ToolError(f"Private, loopback, or link-local destination '{hostname}' is not allowed.")
    return url


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Validate every HTTP redirect destination before following it."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        resolved = urllib.parse.urljoin(req.full_url, newurl)
        assert_safe_public_http_url(resolved)
        return super().redirect_request(req, fp, code, msg, headers, resolved)


@register("downloadFile")
def download_file(args: Dict[str, Any]) -> Dict[str, Any]:
    """
    Download a file from a URL.
    Args:
      url: Direct URL to the file or media.
      destination_folder: Target directory (defaults to user's Downloads).
      filename: Custom filename (optional; extracted from URL or header if omitted).
    """
    url = (args.get("url") or "").strip()
    if not url:
        raise ToolError("URL is required to download a file.")

    if not re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*://", url) and not re.match(r"^(?:file|ftp|javascript|data|vbscript|smb|ms-[a-z0-9-]+):", url, re.IGNORECASE):
        url = "https://" + url

    assert_safe_public_http_url(url)

    target_dir_str = (args.get("destination_folder") or "").strip()
    if target_dir_str:
        expanded_dir = _reject_unsafe_path_syntax(target_dir_str)
        target_dir = Path(expanded_dir).resolve()
        _ensure_safe(target_dir, allow_anywhere=bool(args.get("allow_anywhere", False)))
        target_dir.mkdir(parents=True, exist_ok=True)
    else:
        target_dir = _get_downloads_folder()

    parsed = urllib.parse.urlparse(url)
    custom_name = (args.get("filename") or "").strip()

    if custom_name:
        initial_name = _sanitize_filename(custom_name)
    else:
        candidate = os.path.basename(parsed.path)
        if candidate and "." in candidate:
            initial_name = _sanitize_filename(candidate)
        else:
            initial_name = "downloaded_resource"

    dest_path = _unique_dest_path(target_dir, initial_name)

    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) "
            "Chrome/124.0.0.0 Safari/537.36 UnknownAI/2.1.0"
        )
    }

    req = urllib.request.Request(url, headers=headers)
    opener = urllib.request.build_opener(_SafeRedirectHandler())
    partial_path: Path | None = None

    try:
        with opener.open(req, timeout=60) as response:
            cd = response.headers.get("Content-Disposition")
            if cd and not custom_name:
                cd_match = re.search(r'filename\*?=(?:UTF-8\'\')?"?([^";]+)"?', cd, re.IGNORECASE)
                if cd_match:
                    new_name = _sanitize_filename(urllib.parse.unquote(cd_match.group(1).strip()))
                    if new_name:
                        dest_path = _unique_dest_path(target_dir, new_name)

            partial_path = Path(f"{dest_path}.part")
            total_bytes = 0
            block_size = 65536
            with open(partial_path, "wb") as f_out:
                while True:
                    chunk = response.read(block_size)
                    if not chunk:
                        break
                    f_out.write(chunk)
                    total_bytes += len(chunk)
            partial_path.replace(dest_path)
            partial_path = None

        size_mb = round(total_bytes / (1024 * 1024), 2)
        return {
            "result": f"Successfully downloaded '{dest_path.name}' ({size_mb} MB) to '{dest_path.parent}'.",
            "file_path": str(dest_path),
            "file_name": dest_path.name,
            "size_bytes": total_bytes,
            "size_mb": size_mb,
            "success": True,
        }
    except ToolError:
        raise
    except Exception as err:
        raise ToolError(f"Download failed for '{url}': {err}") from err
    finally:
        if partial_path is not None and partial_path.exists():
            try:
                partial_path.unlink()
            except Exception:
                pass
