from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from desktop_agent import tools_coding
from desktop_agent.registry import ToolError


class CodingToolsTests(unittest.TestCase):
    def test_detect_python_skips_frozen_agent_and_windowsapps_alias(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fake_agent = root / "unknown-ai-agent.exe"
            fake_agent.write_bytes(b"frozen")
            winapps_dir = root / "Microsoft" / "WindowsApps"
            winapps_dir.mkdir(parents=True)
            winapps_shim = winapps_dir / "python.exe"
            winapps_shim.write_bytes(b"")
            real_python = root / "real" / "python.exe"
            real_python.parent.mkdir(parents=True)
            real_python.write_bytes(b"py")

            def fake_which(cmd: str) -> str | None:
                if cmd == "python3":
                    return str(winapps_shim)
                if cmd == "python":
                    return str(real_python)
                return None

            with patch.object(sys, "frozen", True, create=True), \
                 patch.object(sys, "executable", str(fake_agent)), \
                 patch.dict(os.environ, {}, clear=False), \
                 patch.object(tools_coding, "_venv_python_candidates", return_value=[]), \
                 patch.object(tools_coding.shutil, "which", side_effect=fake_which):
                os.environ.pop("UNKNOWN_AI_PYTHON_EXECUTABLE", None)
                self.assertIsNone(tools_coding._is_usable_python(fake_agent))
                self.assertIsNone(tools_coding._is_usable_python(winapps_shim))
                detected = tools_coding._detect_python()
            self.assertEqual(detected, str(real_python))

    def test_detect_python_raises_when_only_frozen_binary_exists(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fake_agent = Path(tmp) / "unknown-ai-agent.exe"
            fake_agent.write_bytes(b"frozen")
            with patch.object(sys, "frozen", True, create=True), \
                 patch.object(sys, "executable", str(fake_agent)), \
                 patch.dict(os.environ, {}, clear=False), \
                 patch.object(tools_coding, "_venv_python_candidates", return_value=[]), \
                 patch.object(tools_coding.shutil, "which", return_value=None), \
                 patch.object(tools_coding, "_iter_windows_python_installs", return_value=[]):
                os.environ.pop("UNKNOWN_AI_PYTHON_EXECUTABLE", None)
                with self.assertRaises(ToolError):
                    tools_coding._detect_python()

    def test_run_python_script_executes_and_validates_extension_and_timeout(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            script = root / "hello.py"
            script.write_text("import sys\nprint('hi ' + sys.argv[1])\n", encoding="utf-8")
            non_py = root / "notes.txt"
            non_py.write_text("not python", encoding="utf-8")

            with patch.object(tools_coding, "_ensure_safe", return_value=None):
                res = tools_coding.run_python_script({
                    "path": str(root / "hello"),
                    "args": ["world"],
                    "timeout": 10,
                })
                self.assertEqual(res["exit_code"], 0)
                self.assertIn("hi world", res["stdout"])

                with self.assertRaises(ToolError):
                    tools_coding.run_python_script({"path": str(non_py)})

                with self.assertRaises(ToolError):
                    tools_coding.run_python_script({"path": str(script), "timeout": "abc"})


if __name__ == "__main__":
    unittest.main()
