from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from desktop_agent import tools_startup


class StartupTests(unittest.TestCase):
    def test_packaged_runtime_uses_the_real_executable_without_python_or_npm(self):
        with tempfile.TemporaryDirectory() as directory:
            executable = Path(directory) / "Unknown AI runtime.exe"
            executable.write_bytes(b"test")
            with patch.dict(os.environ, {"UNKNOWN_AI_EXECUTABLE": str(executable)}, clear=False):
                command, target = tools_startup._startup_command()
        self.assertEqual(command, f'"{executable}"')
        self.assertEqual(target, str(executable))
        self.assertNotIn("python", command.lower())
        self.assertNotIn("npm", command.lower())

    def test_source_launcher_uses_detected_python_without_hardcoded_user_path(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(tools_startup, "_project_root", return_value=directory), \
                 patch.object(tools_startup, "_resolve_dev_python", return_value=r"C:\Python313\python.exe"):
                launcher = tools_startup._ensure_launcher_exists()
            content = Path(launcher).read_text(encoding="utf-8")
        self.assertIn(r'set "PYTHON_EXE=C:\Python313\python.exe"', content)
        self.assertNotIn("Users\\MSI", content)


if __name__ == "__main__":
    unittest.main()
