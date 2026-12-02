from __future__ import annotations

import unittest
from unittest.mock import patch

from desktop_agent import tools_clipboard
from desktop_agent.perception import collect_snapshot
from desktop_agent.tools_confirmation import consume_token, request_power_action
from desktop_agent.registry import ToolError


class PerceptionTests(unittest.TestCase):
    def test_snapshot_has_privacy_limited_shape(self) -> None:
        snapshot = collect_snapshot()
        self.assertEqual(
            set(snapshot),
            {"timestamp", "activeWindow", "applications", "disk", "downloads", "userIdleSeconds"},
        )
        self.assertNotIn("screenshot", snapshot)
        self.assertNotIn("clipboard", snapshot)
        self.assertNotIn("audio", snapshot)

    def test_power_confirmation_is_action_bound_and_single_use(self) -> None:
        pending = request_power_action({"action": "restart"})
        token = pending["token"]
        self.assertGreaterEqual(len(token), 20)
        with self.assertRaises(ToolError):
            consume_token("shutdown", token)
        consume_token("restart", token)
        with self.assertRaises(ToolError):
            consume_token("restart", token)

    def test_clipboard_tools_clamp_wait_and_max_chars(self) -> None:
        with patch.object(tools_clipboard, "_press_copy"), \
             patch.object(tools_clipboard.time, "sleep") as sleep_mock, \
             patch.object(tools_clipboard, "_read_clipboard", return_value="hello world"):
            tools_clipboard.copy_selected({"wait": 99})
            sleep_mock.assert_called_once_with(5.0)
            res = tools_clipboard.get_clipboard({"max_chars": 5})
            self.assertEqual(res["text"], "hello…")
            with self.assertRaises(ToolError):
                tools_clipboard.get_clipboard({"max_chars": "bad"})


if __name__ == "__main__":
    unittest.main()
