from __future__ import annotations

import unittest
from unittest.mock import patch

from desktop_agent import tools_websites


class SingleTabNavigationTests(unittest.TestCase):
    @patch.object(tools_websites.webbrowser, "open")
    @patch.object(tools_websites, "_navigate_active_browser", return_value=True)
    def test_active_browser_reuses_current_tab(self, _navigate, browser_open) -> None:
        result = tools_websites.open_url("https://www.youtube.com/results?search_query=Unknown AI")
        self.assertIn("youtube.com/results", result)
        browser_open.assert_not_called()

    @patch.object(tools_websites.time, "sleep")
    @patch.object(tools_websites.webbrowser, "open", return_value=True)
    @patch.object(tools_websites, "_navigate_active_browser", return_value=False)
    def test_inactive_browser_receives_exactly_one_open_request(self, _navigate, browser_open, _sleep) -> None:
        tools_websites.open_url("youtube.com")
        browser_open.assert_called_once_with("https://youtube.com", new=2)

    def test_rejects_dangerous_schemes_and_credentials(self) -> None:
        for bad in (
            "file:///C:/Windows/System32/calc.exe",
            "javascript:alert(1)",
            "ms-msdt:/id PCWDiagnostic",
            "ftp://example.com/file.zip",
            "https://user:pass@example.com/",
        ):
            with self.assertRaises(tools_websites.ToolError):
                tools_websites.open_url(bad)
        self.assertEqual(tools_websites._normalize_url("localhost:3000"), "https://localhost:3000")

    def test_fetch_top_youtube_video_id_uses_safe_redirect_opener_and_bounded_read(self) -> None:
        from desktop_agent import tools_download

        class FakeResp:
            def read(self, limit: int = -1) -> bytes:
                assert limit == 1_048_576
                return b'{"videoId":"dQw4w9WgXcQ"}'

            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

        class FakeOpener:
            def open(self, _req, timeout: float = 4.0):
                assert timeout == 4.0
                return FakeResp()

        with patch.object(tools_download, "assert_safe_public_http_url", return_value="https://www.youtube.com/"), \
             patch("urllib.request.build_opener", return_value=FakeOpener()) as build_opener:
            vid = tools_websites._fetch_top_youtube_video_id("play never gonna give you up")
        self.assertEqual(vid, "dQw4w9WgXcQ")
        self.assertIsInstance(build_opener.call_args.args[0], tools_download._SafeRedirectHandler)


if __name__ == "__main__":
    unittest.main()
