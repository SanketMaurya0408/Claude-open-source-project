from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from desktop_agent import main as agent_main
from desktop_agent import tools_explorer, tools_files, tools_files_ext, tools_input_ext
from desktop_agent.registry import ToolError


class FileToolsSecurityTests(unittest.TestCase):
    def test_read_file_bounds_large_files_and_detects_binary(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            text_file = root / "big.txt"
            text_file.write_text("A" * 5000, encoding="utf-8")
            bin_file = root / "blob.bin"
            bin_file.write_bytes(b"\x00\x01\x02\x03")

            with patch.object(tools_files, "_ensure_safe", return_value=None):
                res = tools_files.read_file({"path": str(text_file), "max_chars": 100})
                self.assertTrue(res["result"].startswith("A" * 100))
                self.assertIn("[truncated]", res["result"])

                bin_res = tools_files.read_file({"path": str(bin_file)})
                self.assertIn("Binary file", bin_res["result"])

    def test_rename_file_rejects_path_separators_and_dot_segments(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / "note.txt"
            target.write_text("hi", encoding="utf-8")

            with patch.object(tools_files, "_ensure_safe", return_value=None):
                for bad in ("../escape.txt", r"sub\note.txt", "sub/note.txt", "..", "."):
                    with self.assertRaises(ToolError):
                        tools_files.rename_file({"path": str(target), "new_name": bad})

                ok = tools_files.rename_file({"path": str(target), "new_name": "renamed.txt"})
                self.assertEqual(Path(ok["path"]).name, "renamed.txt")
                self.assertTrue((root / "renamed.txt").exists())

    def test_copy_files_to_clipboard_enforces_safe_roots_and_case_insensitive_drive(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            safe_file = root / "doc.txt"
            safe_file.write_text("ok", encoding="utf-8")
            with patch.object(tools_files, "SAFE_ROOTS", [Path(str(root).lower())]):
                tools_files._ensure_safe(Path(str(safe_file).upper()))
            with self.assertRaises(ToolError):
                tools_input_ext.copy_files_to_clipboard({"paths": [r"C:\Windows\System32\drivers\etc\hosts"]})

    def test_ensure_safe_blocks_sensitive_home_subdirectories(self) -> None:
        home = tools_files.HOME
        for sensitive in (
            home / ".ssh" / "id_rsa",
            home / ".aws" / "credentials",
            home / ".gemini" / "settings.json",
            home / "AppData" / "Roaming" / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup" / "evil.bat",
            home / "NTUSER.DAT",
        ):
            with self.subTest(path=str(sensitive)):
                with self.assertRaises(ToolError):
                    tools_files._ensure_safe(sensitive)

    def test_rejects_unc_paths_ads_and_bad_app_launchers(self) -> None:
        for bad in (r"\\evil-server\share\doc.txt", "//evil-server/share/doc.txt", r"C:\Temp\file.txt:stream", "bad\x00path"):
            with self.subTest(path=bad):
                with self.assertRaises(ToolError):
                    tools_files._resolve_file(bad)
                with self.assertRaises(ToolError):
                    tools_explorer._resolve(bad)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            note = root / "note.txt"
            note.write_text("hello", encoding="utf-8")
            for script_name in ("link.url", "helper.py", "drop.vbe"):
                script = root / script_name
                script.write_text("x", encoding="utf-8")
                with self.assertRaises(ToolError) as caught:
                    tools_files_ext.open_path({"path": str(script)})
                self.assertIn("CONFIRMATION_REQUIRED", caught.exception.message)

            for bad_app in ("cmd", "powershell", "powershell.exe", r"C:\evil\tool.exe", "mshta\ncalc"):
                with self.subTest(app=bad_app):
                    with self.assertRaises(ToolError):
                        tools_files_ext.open_path({"path": str(note), "app": bad_app})

    def test_play_media_blocks_non_media_files_and_shell_apps(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            exe = root / "payload.exe"
            exe.write_bytes(b"MZ")
            txt = root / "notes.txt"
            txt.write_text("not video", encoding="utf-8")
            vid = root / "clip.mp4"
            vid.write_bytes(b"mp4")

            with self.assertRaises(ToolError):
                tools_files_ext.play_media({"path": str(exe)})
            with self.assertRaises(ToolError):
                tools_files_ext.play_media({"path": str(txt)})
            with self.assertRaises(ToolError):
                tools_files_ext.play_media({"path": str(vid), "app": "powershell"})
            with self.assertRaises(ToolError):
                tools_files_ext.play_media({"path": r"\\evil-server\share\clip.mp4"})

    def test_copy_file_and_recent_files_reject_cycles_and_non_finite_args(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            file_a = root / "a.txt"
            file_a.write_text("one", encoding="utf-8")
            folder_a = root / "dir_a"
            folder_a.mkdir()

            with patch.object(tools_files_ext, "_ensure_safe", return_value=None):
                with self.assertRaises(ToolError):
                    tools_files_ext.copy_file({"path": str(file_a), "destination": str(file_a), "overwrite": True})
                with self.assertRaises(ToolError):
                    tools_files_ext.copy_file({"path": str(file_a), "destination": str(root), "overwrite": True})
                with self.assertRaises(ToolError):
                    tools_files_ext.copy_file({"path": str(folder_a), "destination": str(folder_a / "nested")})

                for bad_args in (
                    {"folders": [str(root)], "since_hours": float("nan")},
                    {"folders": [str(root)], "limit": "bad"},
                    {"folders": [str(root)], "time_budget": float("inf")},
                    {"folders": [str(root)], "max_depth": True},
                ):
                    with self.assertRaises(ToolError):
                        tools_files_ext.recent_files(bad_args)

    def test_main_token_digest_handles_non_ascii_and_execute_redacts_secrets(self) -> None:
        from fastapi import HTTPException
        from types import SimpleNamespace

        req = SimpleNamespace(
            client=SimpleNamespace(host="127.0.0.1"),
            headers={"x-unknown-ai-token": "tökén-não-ascii"},
        )
        with patch.dict("os.environ", {"UNKNOWN_AI_INTERNAL_TOKEN": "expected-secret"}):
            with self.assertRaises(HTTPException) as caught:
                agent_main._verify_internal_request(req)  # type: ignore[arg-type]
            self.assertEqual(caught.exception.status_code, 401)

        with patch.dict(agent_main.TOOLS, {"boom": lambda _args: (_ for _ in ()).throw(RuntimeError("failed with sk-proj-1234567890abcdef123456 and hf_1234567890abcdef12"))}):
            res = agent_main.execute(agent_main.ExecuteRequest(tool="boom", args={}))
            self.assertFalse(res.ok)
            self.assertNotIn("sk-proj-", res.error or "")
            self.assertNotIn("hf_123456", res.error or "")
            self.assertIn("[REDACTED_API_KEY]", res.error or "")
            self.assertIn("[REDACTED_HF_KEY]", res.error or "")


if __name__ == "__main__":
    unittest.main()
