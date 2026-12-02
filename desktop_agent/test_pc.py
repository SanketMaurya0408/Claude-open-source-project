from __future__ import annotations

import unittest
from unittest.mock import patch

from desktop_agent import tools_pc
from desktop_agent.registry import ToolError


class PcToolsTests(unittest.TestCase):
    def test_volume_rejects_non_finite_non_numeric_bool_and_negative_steps(self) -> None:
        with patch.object(tools_pc, "_current_volume", return_value=0.5), \
             patch.object(tools_pc, "_set_volume_scalar") as mock_set:
            for bad in (float("nan"), float("inf"), float("-inf"), "not-a-number", True, -0.1):
                with self.subTest(tool="volume_up", bad=bad):
                    with self.assertRaises(ToolError):
                        tools_pc.volume_up({"amount": bad})
                with self.subTest(tool="volume_down", bad=bad):
                    with self.assertRaises(ToolError):
                        tools_pc.volume_down({"amount": bad})

            for bad_pct in (float("nan"), float("inf"), float("-inf"), "abc", False):
                with self.subTest(tool="set_volume", bad_pct=bad_pct):
                    with self.assertRaises(ToolError):
                        tools_pc.set_volume({"percent": bad_pct})

            mock_set.assert_not_called()

            res_default = tools_pc.volume_up({"amount": None})
            self.assertEqual(res_default["result"], "Volume increased to 60%.")
            mock_set.assert_called_with(0.6)

            res_clamp = tools_pc.set_volume({"percent": 150})
            self.assertEqual(res_clamp["result"], "Volume set to 100%.")
            mock_set.assert_called_with(1.0)

    def test_brightness_rejects_non_finite_and_negative_steps(self) -> None:
        with patch.object(tools_pc, "_current_brightness", return_value=40), \
             patch.object(tools_pc, "_set_brightness", wraps=tools_pc._set_brightness) as mock_set, \
             patch.object(tools_pc, "_brightness_backend") as mock_backend:
            fake_sbc = type("FakeSbc", (), {"set_brightness": staticmethod(lambda _v: None)})()
            mock_backend.return_value = fake_sbc

            for bad in (float("nan"), float("inf"), "bad", True, -5):
                with self.subTest(tool="brightness_up", bad=bad):
                    with self.assertRaises(ToolError):
                        tools_pc.brightness_up({"amount": bad})
                with self.subTest(tool="brightness_down", bad=bad):
                    with self.assertRaises(ToolError):
                        tools_pc.brightness_down({"amount": bad})

            for bad_pct in (float("nan"), float("inf"), "bad", True):
                with self.subTest(tool="set_brightness", bad_pct=bad_pct):
                    with self.assertRaises(ToolError):
                        tools_pc.set_brightness({"percent": bad_pct})

            mock_set.assert_not_called()

            res = tools_pc.brightness_up({"amount": None})
            self.assertEqual(res["brightness"], 50)

    def test_windows_subprocesses_pass_create_no_window(self) -> None:
        with patch.object(tools_pc.os, "name", "nt"), \
             patch.object(tools_pc.platform, "system", return_value="Windows"), \
             patch.object(tools_pc.subprocess, "CREATE_NO_WINDOW", 0x08000000, create=True), \
             patch.object(tools_pc, "_brightness_backend", return_value=None), \
             patch.object(tools_pc.subprocess, "check_output", return_value="75\n") as mock_co, \
             patch.object(tools_pc.subprocess, "run") as mock_run:
            cur = tools_pc._current_brightness()
            self.assertEqual(cur, 75)
            self.assertEqual(mock_co.call_args.kwargs.get("creationflags"), 0x08000000)

            tools_pc._set_brightness(60)
            self.assertEqual(mock_run.call_args.kwargs.get("creationflags"), 0x08000000)

            tools_pc._run_power("restart")
            self.assertEqual(mock_run.call_args.kwargs.get("creationflags"), 0x08000000)

            tools_pc._cancel({})
            self.assertEqual(mock_run.call_args.kwargs.get("creationflags"), 0x08000000)


if __name__ == "__main__":
    unittest.main()
