from __future__ import annotations

import io
import socket
import tempfile
import unittest
import urllib.request
from pathlib import Path
from unittest.mock import patch

from desktop_agent import tools_download
from desktop_agent.registry import ToolError


class DownloadSecurityTests(unittest.TestCase):
    def test_blocks_unsafe_schemes_loopback_private_and_credentials(self) -> None:
        blocked = (
            "ftp://example.com/file.zip",
            "file:///C:/Windows/win.ini",
            "http://127.0.0.1:8765/health",
            "http://localhost/secret",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.1/internal.bin",
            "http://[::1]/secret",
            "http://[::ffff:127.0.0.1]/secret",
            "https://user:pass@example.com/file.zip",
        )
        for url in blocked:
            with self.assertRaises(ToolError, msg=f"Expected rejection for {url}"):
                tools_download.assert_safe_public_http_url(url)

    def test_blocks_dns_resolving_to_private_or_loopback(self) -> None:
        with patch.object(
            tools_download.socket,
            "getaddrinfo",
            return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443))],
        ):
            with self.assertRaises(ToolError):
                tools_download.assert_safe_public_http_url("https://rebind.example.com/payload.exe")

    def test_redirect_handler_rejects_loopback_redirect_target(self) -> None:
        handler = tools_download._SafeRedirectHandler()
        req = urllib.request.Request("https://93.184.216.34/start")
        with self.assertRaises(ToolError):
            handler.redirect_request(req, io.BytesIO(b""), 302, "Found", {}, "http://127.0.0.1:8765/health")

    def test_sanitize_filename_prevents_traversal_and_unique_path_dedupes(self) -> None:
        self.assertEqual(tools_download._sanitize_filename(".."), "downloaded_file")
        self.assertEqual(tools_download._sanitize_filename("."), "downloaded_file")
        self.assertEqual(tools_download._sanitize_filename("../../evil.exe"), "evil.exe")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            existing = root / "report.pdf"
            existing.write_bytes(b"first")
            unique = tools_download._unique_dest_path(root, "report.pdf")
            self.assertEqual(unique.name, "report (1).pdf")

    def test_download_honors_content_disposition_without_overwriting_or_leaving_partials(self) -> None:
        class FakeResponse:
            headers = {"Content-Disposition": 'attachment; filename="report.pdf"'}

            def __init__(self) -> None:
                self._chunks = [b"hello ", b"world", b""]

            def read(self, _size: int) -> bytes:
                return self._chunks.pop(0)

            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

        class FakeOpener:
            def open(self, _req, timeout=60):
                return FakeResponse()

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "report.pdf").write_bytes(b"existing")
            with patch.object(
                tools_download.socket,
                "getaddrinfo",
                return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))],
            ), patch.object(tools_download.urllib.request, "build_opener", return_value=FakeOpener()):
                res = tools_download.download_file(
                    {"url": "https://example.com/download", "destination_folder": str(root)}
                )
            self.assertEqual(res["file_name"], "report (1).pdf")
            self.assertEqual((root / "report.pdf").read_bytes(), b"existing")
            self.assertEqual((root / "report (1).pdf").read_bytes(), b"hello world")
            self.assertEqual(list(root.glob("*.part")), [])

    def test_download_rejects_unsafe_destination_folder(self) -> None:
        for bad_dest in (
            r"C:\Windows\Temp\unknown_ai_test",
            r"\\evil-server\share",
            str(Path.home() / ".ssh"),
        ):
            with self.subTest(destination_folder=bad_dest):
                with patch.object(
                    tools_download.socket,
                    "getaddrinfo",
                    return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))],
                ):
                    with self.assertRaises(ToolError):
                        tools_download.download_file(
                            {"url": "https://example.com/file.txt", "destination_folder": bad_dest}
                        )


if __name__ == "__main__":
    unittest.main()
